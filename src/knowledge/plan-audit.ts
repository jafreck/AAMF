import { dirname as posixDirname } from 'node:path/posix';
import { planDag } from '@cadre-dev/framework/graph';
import type { Spec } from '../config.ts';
import {
  compareText,
  deduplicateSkippedSymbols,
  inScope,
  mergeSkippedSources,
  pathsOverlap,
  skippedSymbolKey,
  type CrossFileEdge,
  type DependencyBreak,
  type SkippedSymbol,
  type Source,
  type SourceDeclaration,
  type SourceRange,
  type Task,
  type Unit,
} from '../contracts.ts';
import { isIgnoredPath, language } from '../languages/index.ts';

export { deduplicateSkippedSymbols, mergeSkippedSources };

const CONTAINER_SYMBOL_KINDS = new Set(['class', 'interface', 'struct', 'enum', 'module', 'namespace']);
const UNCOVERED_LIST_LIMIT = 25;
const UNCOVERED_DIR_LIMIT = 20;

export function leafDeclarations(declarations: readonly SourceDeclaration[]): SourceDeclaration[] {
  const byId = new Map(declarations.map(decl => [decl.id, decl]));
  const childrenByParent = new Map<string, SourceDeclaration[]>();
  for (const decl of declarations) {
    if (!decl.parentId || !byId.has(decl.parentId)) continue;
    const list = childrenByParent.get(decl.parentId);
    if (list) list.push(decl);
    else childrenByParent.set(decl.parentId, [decl]);
  }
  const leaves: SourceDeclaration[] = [];
  const visited = new Set<string>();
  function markDescendants(parentId: string): void {
    for (const child of childrenByParent.get(parentId) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      markDescendants(child.id);
    }
  }
  function collect(decl: SourceDeclaration): void {
    if (visited.has(decl.id)) return;
    visited.add(decl.id);
    const children = childrenByParent.get(decl.id);
    if (CONTAINER_SYMBOL_KINDS.has(decl.kind) && children && children.length > 0) {
      for (const child of children) collect(child);
      return;
    }
    markDescendants(decl.id);
    leaves.push(decl);
  }
  for (const decl of declarations) {
    if (!decl.parentId || !byId.has(decl.parentId)) collect(decl);
  }
  for (const decl of declarations) {
    if (!visited.has(decl.id)) collect(decl);
  }
  return leaves;
}

export function isOversizedUnit(
  budgets: Pick<Spec['budgets'], 'maxUnitFiles' | 'maxUnitLines'>,
  unit: Pick<Unit, 'atomicReason' | 'sources' | 'sourceLines'>,
): boolean {
  if (unit.atomicReason || unit.sources.length <= 1) return false;
  return unit.sources.length > budgets.maxUnitFiles || unit.sourceLines > budgets.maxUnitLines;
}

export function rollupUncoveredFiles(uncovered: readonly string[]): string {
  if (uncovered.length <= UNCOVERED_LIST_LIMIT) {
    return `Uncovered source files: ${uncovered.join(', ')}`;
  }
  const byDir = new Map<string, number>();
  for (const file of uncovered) {
    const dir = posixDirname(file);
    byDir.set(dir, (byDir.get(dir) ?? 0) + 1);
  }
  const top = [...byDir.entries()]
    .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
    .slice(0, UNCOVERED_DIR_LIMIT)
    .map(([dir, count]) => `${dir} (${count} files)`)
    .join(', ');
  return `Uncovered source files (${uncovered.length} total): ${top}`;
}

export function assertUnique(values: readonly string[], label: string, problems: string[]): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) problems.push(`Duplicate ${label}: ${value}`);
    seen.add(value);
  }
  return seen;
}

export function computeUnitSourceLines(
  sources: readonly string[],
  sourceRanges: readonly SourceRange[] | undefined,
  fileLines: ReadonlyMap<string, number>,
): number {
  const rangesByFile = new Map<string, SourceRange[]>();
  for (const range of sourceRanges ?? []) {
    const list = rangesByFile.get(range.path);
    if (list) list.push(range);
    else rangesByFile.set(range.path, [range]);
  }
  let total = 0;
  for (const file of sources) {
    const fileTotal = fileLines.get(file) ?? 0;
    const ranges = rangesByFile.get(file);
    if (!ranges?.length) {
      total += fileTotal;
      continue;
    }
    const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
    let cursor = 0;
    for (const range of sorted) {
      const start = Math.max(1, range.start);
      const end = fileTotal > 0 ? Math.min(fileTotal, range.end) : range.end;
      if (end < start) continue;
      if (start > cursor) {
        total += end - start + 1;
        cursor = end;
      } else if (end > cursor) {
        total += end - cursor;
        cursor = end;
      }
    }
  }
  return total;
}

export function mergeLineSpans(
  ranges: readonly Pick<SourceRange, 'start' | 'end'>[],
): Array<{ start: number; end: number }> {
  if (!ranges.length) return [];
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [{ start: sorted[0]!.start, end: sorted[0]!.end }];
  for (let i = 1; i < sorted.length; i++) {
    const current = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (current.start <= last.end + 1) {
      if (current.end > last.end) last.end = current.end;
    } else {
      merged.push({ start: current.start, end: current.end });
    }
  }
  return merged;
}

export function rangesContainSpan(
  ranges: readonly Pick<SourceRange, 'start' | 'end'>[],
  start: number,
  end: number,
): boolean {
  return mergeLineSpans(ranges).some(span => span.start <= start && end <= span.end);
}

export function groupSkippedSymbolsByFile(symbols: readonly SkippedSymbol[]): Map<string, SkippedSymbol[]> {
  const byFile = new Map<string, SkippedSymbol[]>();
  for (const sym of symbols) {
    const list = byFile.get(sym.path);
    if (list) list.push(sym);
    else byFile.set(sym.path, [sym]);
  }
  return byFile;
}

export function skippedSymbolMatchesDecl(
  skipped: SkippedSymbol,
  decl: Pick<SourceDeclaration, 'name' | 'startLine' | 'endLine'>,
): boolean {
  return skipped.name === decl.name
    && skipped.startLine <= decl.startLine
    && decl.endLine <= skipped.endLine;
}

export function edgeOriginatesInSkipped(
  edge: CrossFileEdge,
  skippedFiles: ReadonlySet<string>,
  skippedSymbolsByFile: ReadonlyMap<string, readonly SkippedSymbol[]>,
): boolean {
  if (skippedFiles.has(edge.from)) return true;
  const syms = skippedSymbolsByFile.get(edge.from);
  return Boolean(syms?.some(sym => sym.startLine <= edge.line && edge.line <= sym.endLine));
}

function edgeMatchesSkippedSymbol(
  edge: CrossFileEdge,
  sym: SkippedSymbol,
  matchedDecl: SourceDeclaration | undefined,
): boolean {
  if (matchedDecl) return skippedSymbolMatchesDecl(sym, matchedDecl);
  return edge.name === sym.name;
}

export function edgeTargetsSkipped(
  edge: CrossFileEdge,
  skippedFiles: ReadonlySet<string>,
  skippedSymbolsByFile: ReadonlyMap<string, readonly SkippedSymbol[]>,
  declsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>,
): boolean {
  if (skippedFiles.has(edge.to)) return true;
  const syms = skippedSymbolsByFile.get(edge.to);
  if (!syms?.length) return false;
  const decls = declsByFile.get(edge.to) ?? [];
  const matchedDecl = edge.targetId ? decls.find(decl => decl.id === edge.targetId) : undefined;
  return syms.some(sym => edgeMatchesSkippedSymbol(edge, sym, matchedDecl));
}

export function buildAncestorsMap(units: readonly Pick<Unit, 'id' | 'dependsOn'>[]): Map<string, Set<string>> {
  const byId = new Map(units.map(unit => [unit.id, unit]));
  const memo = new Map<string, Set<string>>();
  function ancestorsOf(unitId: string, visiting: Set<string>): Set<string> {
    const cached = memo.get(unitId);
    if (cached) return cached;
    const result = new Set<string>();
    if (visiting.has(unitId)) return result;
    visiting.add(unitId);
    const unit = byId.get(unitId);
    if (unit) {
      for (const dep of unit.dependsOn) {
        result.add(dep);
        for (const anc of ancestorsOf(dep, visiting)) result.add(anc);
      }
    }
    visiting.delete(unitId);
    memo.set(unitId, result);
    return result;
  }
  for (const unit of units) ancestorsOf(unit.id, new Set());
  return memo;
}

export function buildOwnershipIndex(units: readonly Pick<Unit, 'id' | 'sources' | 'sourceRanges'>[]) {
  const ownersByFile = new Map<string, Pick<Unit, 'id' | 'sources' | 'sourceRanges'>[]>();
  for (const unit of units) {
    for (const file of unit.sources) {
      const list = ownersByFile.get(file);
      if (list) list.push(unit);
      else ownersByFile.set(file, [unit]);
    }
  }
  const wholeOwners = new Map<string, string>();
  const slicedOwners = new Map<string, Array<{ readonly unitId: string; readonly ranges: readonly SourceRange[] }>>();
  for (const [file, owners] of ownersByFile) {
    const hasExplicitRange = owners.some(owner => owner.sourceRanges?.some(r => r.path === file));
    if (owners.length === 1 && !hasExplicitRange) {
      wholeOwners.set(file, owners[0]!.id);
    } else {
      slicedOwners.set(
        file,
        owners.map(owner => ({
          unitId: owner.id,
          ranges: (owner.sourceRanges ?? []).filter(r => r.path === file),
        })),
      );
    }
  }
  return { ownersByFile, wholeOwners, slicedOwners };
}

export function resolveEdgeTargetUnits(
  edge: CrossFileEdge,
  wholeOwners: ReadonlyMap<string, string>,
  slicedOwners: ReadonlyMap<string, readonly { readonly unitId: string; readonly ranges: readonly SourceRange[] }[]>,
  declarationsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>,
): string[] {
  const whole = wholeOwners.get(edge.to);
  if (whole) return [whole];
  const owners = slicedOwners.get(edge.to);
  if (!owners?.length) return [];
  const decls = declarationsByFile.get(edge.to) ?? [];
  if (edge.targetId) {
    const matched = decls.find(decl => decl.id === edge.targetId);
    if (matched) {
      return owners
        .filter(owner => owner.ranges.some(r => r.start <= matched.endLine && matched.startLine <= r.end))
        .map(owner => owner.unitId);
    }
  }
  const named = decls.filter(decl => decl.name === edge.name);
  if (named.length > 0) {
    const matchedUnits = new Set<string>();
    for (const decl of named) {
      for (const owner of owners) {
        if (owner.ranges.some(r => r.start <= decl.endLine && decl.startLine <= r.end)) {
          matchedUnits.add(owner.unitId);
        }
      }
    }
    return [...matchedUnits];
  }
  return [];
}

export function resolveEdgeSourceUnits(
  edge: CrossFileEdge,
  wholeOwners: ReadonlyMap<string, string>,
  slicedOwners: ReadonlyMap<string, readonly { readonly unitId: string; readonly ranges: readonly SourceRange[] }[]>,
): string[] {
  const whole = wholeOwners.get(edge.from);
  if (whole) return [whole];
  const owners = slicedOwners.get(edge.from);
  if (!owners?.length) return [];
  return owners
    .filter(owner => owner.ranges.some(r => r.start <= edge.line && edge.line <= r.end))
    .map(owner => owner.unitId);
}

export function validateSkippedSymbolsInScope(params: {
  readonly skippedSymbols: readonly SkippedSymbol[];
  readonly allowedFiles: ReadonlySet<string>;
  readonly unknownFileMessage: (path: string) => string;
  readonly skippedFiles?: ReadonlySet<string>;
  readonly entryPoints: ReadonlySet<string>;
  readonly fileLines: ReadonlyMap<string, number>;
  readonly restrictedOwnedRanges?: ReadonlyMap<string, readonly SourceRange[]>;
  readonly rangeExceedsMessage: (sym: SkippedSymbol) => string;
  readonly problems: string[];
}): Map<string, SkippedSymbol[]> {
  const {
    skippedSymbols,
    allowedFiles,
    unknownFileMessage,
    skippedFiles,
    entryPoints,
    fileLines,
    restrictedOwnedRanges,
    rangeExceedsMessage,
    problems,
  } = params;
  const seenSkippedSym = new Set<string>();
  const skippedByFile = new Map<string, SkippedSymbol[]>();
  for (const sym of skippedSymbols) {
    if (!allowedFiles.has(sym.path)) {
      problems.push(unknownFileMessage(sym.path));
      continue;
    }
    if (skippedFiles?.has(sym.path)) {
      problems.push(`Skipped symbol ${sym.name} in ${sym.path} references a file already skipped as a whole`);
      continue;
    }
    if (entryPoints.has(sym.path)) {
      problems.push(`Entry point symbol cannot be skipped: ${sym.path}:${sym.name}`);
    }
    const maxLine = fileLines.get(sym.path);
    if (maxLine !== undefined && sym.endLine > maxLine) {
      problems.push(`Skipped symbol ${sym.name} exceeds line count (${maxLine}) of ${sym.path}`);
    }
    const parentRanges = restrictedOwnedRanges?.get(sym.path);
    if (parentRanges?.length && !rangesContainSpan(parentRanges, sym.startLine, sym.endLine)) {
      problems.push(rangeExceedsMessage(sym));
    }
    const key = skippedSymbolKey(sym);
    if (seenSkippedSym.has(key)) {
      problems.push(`Duplicate skipped symbol: ${sym.path}:${sym.name}:${sym.startLine}-${sym.endLine}`);
      continue;
    }
    seenSkippedSym.add(key);
    const list = skippedByFile.get(sym.path);
    if (list) list.push(sym);
    else skippedByFile.set(sym.path, [sym]);
  }
  return skippedByFile;
}

export function validateLeafCoverageInRanges(params: {
  readonly declarations: readonly SourceDeclaration[];
  readonly ownerRangeSets: readonly (readonly Pick<SourceRange, 'start' | 'end'>[])[];
  readonly skippedSymbols: readonly SkippedSymbol[];
  readonly restrictedRanges?: readonly SourceRange[];
  readonly bothMessage: (leaf: SourceDeclaration) => string;
  readonly uncoveredMessage: (leaf: SourceDeclaration) => string;
  readonly problems: string[];
}): void {
  const { declarations, ownerRangeSets, skippedSymbols, restrictedRanges, bothMessage, uncoveredMessage, problems } = params;
  const leaves = leafDeclarations(declarations);
  const ownedLeaves = restrictedRanges?.length
    ? leaves.filter(leaf => rangesContainSpan(restrictedRanges, leaf.startLine, leaf.endLine))
    : leaves;
  for (const leaf of ownedLeaves) {
    const covered = ownerRangeSets.some(ranges => rangesContainSpan(ranges, leaf.startLine, leaf.endLine));
    const skipped = skippedSymbols.some(sym => skippedSymbolMatchesDecl(sym, leaf));
    if (covered && skipped) {
      problems.push(bothMessage(leaf));
    } else if (!covered && !skipped) {
      problems.push(uncoveredMessage(leaf));
    }
  }
}

export async function validateSharedFileSymbolCoverage(params: {
  readonly units: readonly Pick<Unit, 'id' | 'sources' | 'sourceRanges'>[];
  readonly skippedSymbols: readonly SkippedSymbol[];
  readonly source: Source;
  readonly entryPoints: ReadonlySet<string>;
  readonly allowedFiles?: ReadonlySet<string>;
  readonly skippedFiles?: ReadonlySet<string>;
  readonly restrictedOwnedRanges?: ReadonlyMap<string, readonly SourceRange[]>;
  readonly problems: string[];
}): Promise<ReadonlyMap<string, readonly SourceDeclaration[]>> {
  const { units, skippedSymbols, source, entryPoints, allowedFiles, skippedFiles, restrictedOwnedRanges, problems } = params;
  const knownFiles = allowedFiles ?? new Set(source.files);
  const { ownersByFile } = buildOwnershipIndex(units);

  const skippedByFile = validateSkippedSymbolsInScope({
    skippedSymbols,
    allowedFiles: knownFiles,
    unknownFileMessage: filePath => `Unknown file in skippedSymbols: ${filePath}`,
    skippedFiles,
    entryPoints,
    fileLines: source.lines,
    restrictedOwnedRanges,
    rangeExceedsMessage: sym => `Skipped symbol ${sym.name} in ${sym.path} exceeds parent owned sourceRanges`,
    problems,
  });

  const filesNeedingCheck = new Set<string>(skippedByFile.keys());
  for (const unit of units) {
    const unitSourceSet = new Set(unit.sources);
    for (const range of unit.sourceRanges ?? []) {
      if (!unitSourceSet.has(range.path)) {
        problems.push(`Unit ${unit.id} sourceRange references unassigned file ${range.path}`);
        continue;
      }
      const maxLine = source.lines.get(range.path);
      if (maxLine !== undefined && range.end > maxLine) {
        problems.push(`Unit ${unit.id} sourceRange exceeds line count (${maxLine}) of ${range.path}`);
      }
      filesNeedingCheck.add(range.path);
    }
  }

  for (const [file, owners] of ownersByFile) {
    if (owners.length >= 2) {
      filesNeedingCheck.add(file);
      for (const owner of owners) {
        const hasRange = owner.sourceRanges?.some(r => r.path === file) ?? false;
        if (!hasRange) {
          problems.push(`Shared file ${file} matched by multiple units requires explicit sourceRanges on unit ${owner.id}`);
        }
      }
    }
  }

  if (restrictedOwnedRanges) {
    for (const file of restrictedOwnedRanges.keys()) filesNeedingCheck.add(file);
  }

  if (!filesNeedingCheck.size) return new Map();

  const sortedFiles = [...filesNeedingCheck].sort(compareText);
  const declsByFile = await source.declarationsFor(sortedFiles);
  for (const file of sortedFiles) {
    if (skippedFiles?.has(file)) continue;
    const owners = ownersByFile.get(file) ?? [];
    const ownerRangeSets: Array<{ readonly unitId: string; readonly ranges: readonly { start: number; end: number }[] }> = [];
    for (const owner of owners) {
      const explicit = (owner.sourceRanges ?? []).filter(r => r.path === file);
      if (explicit.length) {
        ownerRangeSets.push({ unitId: owner.id, ranges: mergeLineSpans(explicit) });
      } else if (owners.length === 1) {
        const lineCount = source.lines.get(file) ?? 0;
        if (lineCount > 0) {
          ownerRangeSets.push({ unitId: owner.id, ranges: [{ start: 1, end: lineCount }] });
        }
      }
    }

    for (let i = 0; i < ownerRangeSets.length; i++) {
      const left = ownerRangeSets[i]!;
      for (let j = i + 1; j < ownerRangeSets.length; j++) {
        const right = ownerRangeSets[j]!;
        let reported = false;
        for (const a of left.ranges) {
          for (const b of right.ranges) {
            if (a.start <= b.end && b.start <= a.end) {
              problems.push(
                `Overlapping sourceRanges on shared file ${file} between units ${left.unitId} (${a.start}-${a.end}) and ${right.unitId} (${b.start}-${b.end})`,
              );
              reported = true;
              break;
            }
          }
          if (reported) break;
        }
      }
    }

    validateLeafCoverageInRanges({
      declarations: declsByFile.get(file) ?? [],
      ownerRangeSets: ownerRangeSets.map(owner => owner.ranges),
      skippedSymbols: skippedByFile.get(file) ?? [],
      restrictedRanges: restrictedOwnedRanges?.get(file),
      bothMessage: leaf =>
        `Symbol ${leaf.name} in ${file}:${leaf.startLine}-${leaf.endLine} is both mapped to a unit and listed in skippedSymbols`,
      uncoveredMessage: leaf =>
        `Uncovered symbol ${leaf.name} (${leaf.kind}) in ${file}:${leaf.startLine}-${leaf.endLine}`,
      problems,
    });
  }
  return declsByFile;
}

export async function validateInboundRefsForSkips(params: {
  readonly subjectLabel: string;
  readonly otherUnits: readonly Pick<Unit, 'id' | 'sources' | 'sourceRanges'>[];
  readonly skippedFiles: ReadonlySet<string>;
  readonly skippedSymsByFile: ReadonlyMap<string, readonly SkippedSymbol[]>;
  readonly existingSkippedFiles: ReadonlySet<string>;
  readonly existingSkippedSymbols: readonly SkippedSymbol[];
  readonly source: Source;
  readonly problems: string[];
}): Promise<void> {
  const {
    subjectLabel,
    otherUnits,
    skippedFiles,
    skippedSymsByFile,
    existingSkippedFiles,
    existingSkippedSymbols,
    source,
    problems,
  } = params;
  if (!skippedFiles.size && !skippedSymsByFile.size) return;

  const { wholeOwners, slicedOwners } = buildOwnershipIndex(otherUnits);
  const targetFiles = [...new Set([...skippedFiles, ...skippedSymsByFile.keys()])];
  const sameFileTargets = [...skippedSymsByFile.keys()].filter(file => wholeOwners.has(file) || slicedOwners.has(file));
  const crossEdges = await source.incidentEdgesFor(targetFiles);
  const sameFileEdges = sameFileTargets.length ? await source.sameFileEdgesFor(sameFileTargets) : [];
  const edges = sameFileEdges.length ? [...crossEdges, ...sameFileEdges] : crossEdges;

  const existingSkippedSymsByFile = groupSkippedSymbolsByFile(existingSkippedSymbols);
  const declsForSkipped = skippedSymsByFile.size
    ? await source.declarationsFor([...skippedSymsByFile.keys()].sort(compareText))
    : new Map<string, readonly SourceDeclaration[]>();

  for (const edge of edges) {
    if (edgeOriginatesInSkipped(edge, existingSkippedFiles, existingSkippedSymsByFile)) continue;
    const fromOtherUnits = resolveEdgeSourceUnits(edge, wholeOwners, slicedOwners);
    if (!fromOtherUnits.length) continue;
    if (skippedFiles.has(edge.to)) {
      problems.push(
        `${subjectLabel} cannot skip ${edge.to}: referenced by unit ${fromOtherUnits[0]!} (${edge.name})`,
      );
    }
    const skippedSyms = skippedSymsByFile.get(edge.to);
    if (skippedSyms?.length) {
      const targetDecls = declsForSkipped.get(edge.to) ?? [];
      const matchedDecl = edge.targetId
        ? targetDecls.find(decl => decl.id === edge.targetId)
        : undefined;
      for (const sym of skippedSyms) {
        if (edgeMatchesSkippedSymbol(edge, sym, matchedDecl)) {
          problems.push(
            `${subjectLabel} cannot skip symbol ${sym.name} in ${sym.path}: referenced by unit ${fromOtherUnits[0]!}`,
          );
        }
      }
    }
  }
}

export async function validateCrossUnitEdges(params: {
  readonly units: readonly Pick<Unit, 'id' | 'dependsOn' | 'sources' | 'sourceRanges'>[];
  readonly dependencyBreaks: readonly DependencyBreak[];
  readonly skippedFiles?: ReadonlySet<string>;
  readonly skippedSymbols?: readonly SkippedSymbol[];
  readonly source: Source;
  readonly preloadedDecls: ReadonlyMap<string, readonly SourceDeclaration[]>;
  readonly problems: string[];
}): Promise<void> {
  const { units, dependencyBreaks, skippedFiles, skippedSymbols, source, preloadedDecls, problems } = params;
  const unitIds = new Set(units.map(u => u.id));
  const breakSet = new Set<string>();
  for (const item of dependencyBreaks) {
    if (!unitIds.has(item.fromUnit)) {
      problems.push(`Unknown fromUnit in dependencyBreaks: ${item.fromUnit}`);
      continue;
    }
    if (!unitIds.has(item.toUnit)) {
      problems.push(`Unknown toUnit in dependencyBreaks: ${item.toUnit}`);
      continue;
    }
    const key = `${item.fromUnit}->${item.toUnit}`;
    if (breakSet.has(key)) {
      problems.push(`Duplicate dependencyBreak: ${key}`);
      continue;
    }
    breakSet.add(key);
  }

  const { wholeOwners, slicedOwners } = buildOwnershipIndex(units);
  const slicedFiles = [...slicedOwners.keys()];
  const crossEdges = await source.crossFileEdges();
  const sameFileEdges = slicedFiles.length ? await source.sameFileEdgesFor(slicedFiles) : [];
  if (!crossEdges.length && !sameFileEdges.length) return;
  const edges = sameFileEdges.length ? [...crossEdges, ...sameFileEdges] : crossEdges;

  const activeSkippedFiles = skippedFiles ?? new Set<string>();
  const activeSkippedSymsByFile = groupSkippedSymbolsByFile(skippedSymbols ?? []);

  const missingDeclFiles: string[] = [];
  for (const file of slicedFiles) {
    if (!preloadedDecls.has(file)) missingDeclFiles.push(file);
  }
  for (const file of activeSkippedSymsByFile.keys()) {
    if (!preloadedDecls.has(file) && !missingDeclFiles.includes(file)) missingDeclFiles.push(file);
  }
  const extraDecls = missingDeclFiles.length
    ? await source.declarationsFor(missingDeclFiles)
    : new Map<string, readonly SourceDeclaration[]>();
  const declsByFile = new Map<string, readonly SourceDeclaration[]>([...preloadedDecls, ...extraDecls]);

  const ancestors = buildAncestorsMap(units);
  const violations = new Map<string, { count: number; symbols: Set<string> }>();
  for (const edge of edges) {
    if (edgeOriginatesInSkipped(edge, activeSkippedFiles, activeSkippedSymsByFile)) continue;
    if (edgeTargetsSkipped(edge, activeSkippedFiles, activeSkippedSymsByFile, declsByFile)) continue;
    const fromUnits = resolveEdgeSourceUnits(edge, wholeOwners, slicedOwners);
    if (!fromUnits.length) continue;
    const toUnits = resolveEdgeTargetUnits(edge, wholeOwners, slicedOwners, declsByFile);
    if (!toUnits.length) continue;
    for (const fromUnit of fromUnits) {
      const allowedDeps = ancestors.get(fromUnit);
      for (const toUnit of toUnits) {
        if (fromUnit === toUnit) continue;
        if (allowedDeps?.has(toUnit)) continue;
        const pairKey = `${fromUnit}->${toUnit}`;
        if (breakSet.has(pairKey)) continue;
        let bucket = violations.get(pairKey);
        if (!bucket) {
          bucket = { count: 0, symbols: new Set() };
          violations.set(pairKey, bucket);
        }
        bucket.count += 1;
        if (bucket.symbols.size < 5) bucket.symbols.add(edge.name);
      }
    }
  }

  if (violations.size > 0) {
    const entries = [...violations.entries()]
      .sort((a, b) => b[1].count - a[1].count || compareText(a[0], b[0]))
      .slice(0, 15)
      .map(([pair, info]) => `${pair} (${info.count} refs: ${[...info.symbols].sort(compareText).join(', ')})`)
      .join('; ');
    problems.push(
      `Unacknowledged cross-unit Lore edges not covered by unit.dependsOn or dependencyBreaks: ${entries}`,
    );
  }
}

export function checkUnitTaskDagAndPaths(
  spec: Spec,
  unit: Pick<Unit, 'id' | 'root'>,
  tasks: readonly Task[],
  problems: string[],
): void {
  let dag: ReturnType<typeof planDag>;
  try {
    dag = planDag({ nodes: tasks, label: `Tasks in ${unit.id}` });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
    return;
  }
  const adapter = language(spec, spec.target.language);
  const deliverablePaths = spec.source.assets
    .filter(asset => asset.role === 'deliverable' && asset.targetPath)
    .map(asset => asset.targetPath!);
  const downstreamSets = new Map<string, ReadonlySet<string>>();
  for (const [taskId, node] of dag.nodes) {
    downstreamSets.set(taskId, new Set(node.downstreamIds));
  }

  const seenTasks: Task[] = [];
  for (const task of tasks) {
    assertUnique(task.paths, `path in task ${task.id}`, problems);
    assertUnique(task.dependsOn, `dependency in task ${task.id}`, problems);
    assertUnique(task.sources, `source in task ${task.id}`, problems);
    for (const file of task.paths) {
      if (!inScope([unit.root], file)) {
        problems.push(`Task ${task.id} path ${file} is outside unit root ${unit.root}`);
      }
      if (isIgnoredPath(adapter, file)) {
        problems.push(`Task ${task.id} targets ignored build artifact path: ${file}`);
      }
      if (deliverablePaths.some(asset => pathsOverlap(file, asset))) {
        problems.push(`Task ${task.id} path ${file} overlaps deliverable asset`);
      }
    }
    const taskDownstream = downstreamSets.get(task.id);
    for (const prior of seenTasks) {
      const overlaps = task.paths.some(file => prior.paths.some(other => pathsOverlap(file, other)));
      if (!overlaps) continue;
      const ordered = Boolean(downstreamSets.get(prior.id)?.has(task.id) || taskDownstream?.has(prior.id));
      if (!ordered) {
        problems.push(`Concurrent tasks ${prior.id} and ${task.id} have overlapping paths; add dependsOn or split paths`);
      }
    }
    seenTasks.push(task);
  }
}
