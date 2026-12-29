import { dirname as posixDirname, matchesGlob } from 'node:path/posix';
import { planDag } from '@cadre-dev/framework/graph';
import type { Spec } from '../config.ts';
import {
  architecturePlanSchema,
  inScope,
  pathsOverlap,
  planSchema,
  unitSplitSchema,
  unitTaskPlanSchema,
  type ArchitecturePlan,
  type CrossFileEdge,
  type DependencyBreak,
  type Plan,
  type PlanPatch,
  type PlanState,
  type SkippedScope,
  type SkippedSource,
  type SkippedSymbol,
  type Source,
  type SourceDeclaration,
  type SourceRange,
  type SourceScope,
  type Task,
  type Unit,
  type UnitPartition,
  type UnitSplit,
  type UnitTaskPlan,
} from '../contracts.ts';
import { isIgnoredPath, language } from '../languages/index.ts';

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

export function expandUnitScopes(allFiles: readonly string[], scopes: readonly SourceScope[]): string[] {
  const matched: string[] = [];
  for (const file of allFiles) {
    const included = scopes.some(scope =>
      scope.include.some(pattern => matchesGlob(file, pattern))
      && !scope.exclude.some(pattern => matchesGlob(file, pattern)),
    );
    if (included) matched.push(file);
  }
  return matched.sort();
}

export function expandSkippedScopes(
  allFiles: readonly string[],
  skippedScopes: readonly SkippedScope[],
): { readonly byFile: Map<string, SkippedScope>; readonly unmatched: string[] } {
  const byFile = new Map<string, SkippedScope>();
  const unmatched: string[] = [];
  for (const item of skippedScopes) {
    let hits = 0;
    for (const file of allFiles) {
      if (matchesGlob(file, item.pattern)) {
        hits += 1;
        if (!byFile.has(file)) byFile.set(file, item);
      }
    }
    if (hits === 0) unmatched.push(item.pattern);
  }
  return { byFile, unmatched };
}

function rollupUncoveredFiles(uncovered: readonly string[]): string {
  if (uncovered.length <= UNCOVERED_LIST_LIMIT) {
    return `Uncovered source files: ${uncovered.join(', ')}`;
  }
  const byDir = new Map<string, number>();
  for (const file of uncovered) {
    const dir = posixDirname(file);
    byDir.set(dir, (byDir.get(dir) ?? 0) + 1);
  }
  const top = [...byDir.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, UNCOVERED_DIR_LIMIT)
    .map(([dir, count]) => `${dir} (${count} files)`)
    .join(', ');
  return `Uncovered source files (${uncovered.length} total): ${top}`;
}

function assertUnique(values: readonly string[], label: string, problems: string[]): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) problems.push(`Duplicate ${label}: ${value}`);
    seen.add(value);
  }
  return seen;
}

function computeUnitSourceLines(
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

function mergeLineSpans(ranges: readonly Pick<SourceRange, 'start' | 'end'>[]): Array<{ start: number; end: number }> {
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

function rangesContainSpan(
  ranges: readonly Pick<SourceRange, 'start' | 'end'>[],
  start: number,
  end: number,
): boolean {
  return mergeLineSpans(ranges).some(span => span.start <= start && end <= span.end);
}

function groupSkippedSymbolsByFile(symbols: readonly SkippedSymbol[]): Map<string, SkippedSymbol[]> {
  const byFile = new Map<string, SkippedSymbol[]>();
  for (const sym of symbols) {
    const list = byFile.get(sym.path);
    if (list) list.push(sym);
    else byFile.set(sym.path, [sym]);
  }
  return byFile;
}

function edgeOriginatesInSkipped(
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
  if (edge.targetLine !== undefined) return sym.startLine <= edge.targetLine && edge.targetLine <= sym.endLine;
  return edge.name === sym.name;
}

function edgeTargetsSkipped(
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

function skippedSymbolMatchesDecl(
  skipped: SkippedSymbol,
  decl: Pick<SourceDeclaration, 'name' | 'startLine' | 'endLine'>,
): boolean {
  return skipped.name === decl.name
    && skipped.startLine <= decl.startLine
    && decl.endLine <= skipped.endLine;
}

function skippedSymbolKey(item: SkippedSymbol): string {
  return `${item.path}\0${item.name}\0${item.startLine}\0${item.endLine}`;
}

function buildAncestorsMap(units: readonly Pick<Unit, 'id' | 'dependsOn'>[]): Map<string, Set<string>> {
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

function buildOwnershipIndex(units: readonly Pick<Unit, 'id' | 'sources' | 'sourceRanges'>[]) {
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

function resolveEdgeTargetUnits(
  edge: CrossFileEdge,
  wholeOwners: ReadonlyMap<string, string>,
  slicedOwners: ReadonlyMap<string, readonly { readonly unitId: string; readonly ranges: readonly SourceRange[] }[]>,
  declarationsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>,
): string[] {
  const whole = wholeOwners.get(edge.to);
  if (whole) return [whole];
  const owners = slicedOwners.get(edge.to);
  if (!owners?.length) return [];
  if (edge.targetLine !== undefined) {
    return owners
      .filter(owner => owner.ranges.some(r => r.start <= edge.targetLine! && edge.targetLine! <= r.end))
      .map(owner => owner.unitId);
  }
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

function resolveEdgeSourceUnits(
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

async function validateSharedFileSymbolCoverage(params: {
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

  const seenSkippedSym = new Set<string>();
  const skippedByFile = new Map<string, SkippedSymbol[]>();
  for (const sym of skippedSymbols) {
    if (!knownFiles.has(sym.path)) {
      problems.push(`Unknown file in skippedSymbols: ${sym.path}`);
      continue;
    }
    if (skippedFiles?.has(sym.path)) {
      problems.push(`Skipped symbol ${sym.name} in ${sym.path} references a file already skipped as a whole`);
      continue;
    }
    if (entryPoints.has(sym.path)) {
      problems.push(`Entry point symbol cannot be skipped: ${sym.path}:${sym.name}`);
    }
    const maxLine = source.lines.get(sym.path);
    if (maxLine !== undefined && sym.endLine > maxLine) {
      problems.push(`Skipped symbol ${sym.name} exceeds line count (${maxLine}) of ${sym.path}`);
    }
    const parentRanges = restrictedOwnedRanges?.get(sym.path);
    if (parentRanges?.length && !rangesContainSpan(parentRanges, sym.startLine, sym.endLine)) {
      problems.push(`Skipped symbol ${sym.name} in ${sym.path} exceeds parent owned sourceRanges`);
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

  const declsByFile = await source.declarationsFor([...filesNeedingCheck].sort());
  for (const file of [...filesNeedingCheck].sort()) {
    if (skippedFiles?.has(file)) continue;
    const owners = ownersByFile.get(file) ?? [];
    const fileRanges: SourceRange[] = [];
    for (const owner of owners) {
      const explicit = (owner.sourceRanges ?? []).filter(r => r.path === file);
      if (explicit.length) {
        for (const range of explicit) fileRanges.push(range);
      } else if (owners.length === 1) {
        const lineCount = source.lines.get(file) ?? 0;
        if (lineCount > 0) fileRanges.push({ path: file, start: 1, end: lineCount });
      }
    }
    const fileSkipped = skippedByFile.get(file) ?? [];
    const leaves = leafDeclarations(declsByFile.get(file) ?? []);
    const parentRanges = restrictedOwnedRanges?.get(file);
    const ownedLeaves = parentRanges?.length
      ? leaves.filter(leaf => rangesContainSpan(parentRanges, leaf.startLine, leaf.endLine))
      : leaves;
    for (const leaf of ownedLeaves) {
      const covered = rangesContainSpan(fileRanges, leaf.startLine, leaf.endLine);
      const skipped = fileSkipped.some(sym => skippedSymbolMatchesDecl(sym, leaf));
      if (covered && skipped) {
        problems.push(`Symbol ${leaf.name} in ${file}:${leaf.startLine}-${leaf.endLine} is both mapped to a unit and listed in skippedSymbols`);
      } else if (!covered && !skipped) {
        problems.push(`Uncovered symbol ${leaf.name} (${leaf.kind}) in ${file}:${leaf.startLine}-${leaf.endLine}`);
      }
    }
  }
  return declsByFile;
}

async function validateInboundRefsForSkips(params: {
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

  const edges = await source.crossFileEdges();
  const { wholeOwners, slicedOwners } = buildOwnershipIndex(otherUnits);
  const existingSkippedSymsByFile = groupSkippedSymbolsByFile(existingSkippedSymbols);
  const declsForSkipped = skippedSymsByFile.size
    ? await source.declarationsFor([...skippedSymsByFile.keys()].sort())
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

async function validateCrossUnitEdges(params: {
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

  const edges = await source.crossFileEdges();
  if (!edges.length) return;

  const activeSkippedFiles = skippedFiles ?? new Set<string>();
  const activeSkippedSymsByFile = groupSkippedSymbolsByFile(skippedSymbols ?? []);

  const { wholeOwners, slicedOwners } = buildOwnershipIndex(units);
  const missingDeclFiles: string[] = [];
  for (const file of slicedOwners.keys()) {
    if (!preloadedDecls.has(file)) missingDeclFiles.push(file);
  }
  for (const file of activeSkippedSymsByFile.keys()) {
    if (!preloadedDecls.has(file) && !missingDeclFiles.includes(file)) missingDeclFiles.push(file);
  }
  const extraDecls = missingDeclFiles.length ? await source.declarationsFor(missingDeclFiles) : new Map<string, readonly SourceDeclaration[]>();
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
      .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, 15)
      .map(([pair, info]) => `${pair} (${info.count} refs: ${[...info.symbols].sort().join(', ')})`)
      .join('; ');
    problems.push(
      `Unacknowledged cross-unit Lore edges not covered by unit.dependsOn or dependencyBreaks: ${entries}`,
    );
  }
}

function checkUnitTaskDagAndPaths(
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

export async function validateUnitTasks(
  spec: Spec,
  source: Source,
  plan: Plan,
  unit: Unit,
  input: UnitTaskPlan,
): Promise<UnitTaskPlan> {
  const parsed = unitTaskPlanSchema.parse(input);
  const problems: string[] = [];
  const entryPoints = new Set(spec.source.entryPoints);

  const existingIds = new Set<string>();
  for (const otherUnit of plan.units) {
    existingIds.add(otherUnit.id);
    if (otherUnit.id === unit.id) continue;
    for (const task of otherUnit.tasks) existingIds.add(task.id);
  }
  const localTaskIds = assertUnique(parsed.tasks.map(t => t.id), `task ID in unit ${unit.id}`, problems);
  for (const taskId of localTaskIds) {
    if (existingIds.has(taskId)) {
      problems.push(`Duplicate work ID: ${taskId}`);
    }
  }

  checkUnitTaskDagAndPaths(spec, unit, parsed.tasks, problems);

  const unitSourceSet = new Set(unit.sources);
  const unitRangesByFile = new Map<string, SourceRange[]>();
  for (const range of unit.sourceRanges ?? []) {
    const list = unitRangesByFile.get(range.path);
    if (list) list.push(range);
    else unitRangesByFile.set(range.path, [range]);
  }

  const otherUnits = plan.units.filter(candidate => candidate.id !== unit.id);
  const otherOwnedFiles = new Set(otherUnits.flatMap(other => other.sources));

  const skippedFiles = new Set<string>();
  for (const skipped of parsed.skippedSources) {
    if (!unitSourceSet.has(skipped.path)) {
      problems.push(`Skipped source ${skipped.path} is not owned by unit ${unit.id}`);
      continue;
    }
    if (skippedFiles.has(skipped.path)) {
      problems.push(`Duplicate skipped source in unit ${unit.id}: ${skipped.path}`);
      continue;
    }
    if (entryPoints.has(skipped.path)) {
      problems.push(`Entry point cannot be skipped: ${skipped.path}`);
    }
    if (unitRangesByFile.has(skipped.path) || otherOwnedFiles.has(skipped.path)) {
      problems.push(
        `Shared/sliced file ${skipped.path} in unit ${unit.id} cannot be skipped as a whole file; use skippedSymbols`,
      );
      continue;
    }
    skippedFiles.add(skipped.path);
  }

  const skippedSymsByFile = new Map<string, SkippedSymbol[]>();
  const seenSkippedSym = new Set<string>();
  for (const sym of parsed.skippedSymbols) {
    if (!unitSourceSet.has(sym.path)) {
      problems.push(`Skipped symbol file ${sym.path} is not owned by unit ${unit.id}`);
      continue;
    }
    if (skippedFiles.has(sym.path)) {
      problems.push(`Skipped symbol ${sym.name} in ${sym.path} references a file already skipped as a whole`);
      continue;
    }
    if (entryPoints.has(sym.path)) {
      problems.push(`Entry point symbol cannot be skipped: ${sym.path}:${sym.name}`);
    }
    const maxLine = source.lines.get(sym.path);
    if (maxLine !== undefined && sym.endLine > maxLine) {
      problems.push(`Skipped symbol ${sym.name} exceeds line count (${maxLine}) of ${sym.path}`);
    }
    const ownedRanges = unitRangesByFile.get(sym.path);
    if (ownedRanges?.length && !rangesContainSpan(ownedRanges, sym.startLine, sym.endLine)) {
      problems.push(`Skipped symbol ${sym.name} in ${sym.path} exceeds unit ${unit.id} sourceRanges`);
    }
    const key = skippedSymbolKey(sym);
    if (seenSkippedSym.has(key)) {
      problems.push(`Duplicate skipped symbol: ${sym.path}:${sym.name}:${sym.startLine}-${sym.endLine}`);
      continue;
    }
    seenSkippedSym.add(key);
    const list = skippedSymsByFile.get(sym.path);
    if (list) list.push(sym);
    else skippedSymsByFile.set(sym.path, [sym]);
  }

  const assignedFiles = new Set<string>();
  const taskRangesByFile = new Map<string, SourceRange[]>();
  const filesNeedingSymbolCheck = new Set<string>([...unitRangesByFile.keys(), ...skippedSymsByFile.keys()]);

  for (const task of parsed.tasks) {
    const taskSourceSet = new Set(task.sources);
    const localRangesByFile = new Map<string, SourceRange[]>();
    for (const range of task.ranges ?? []) {
      if (!taskSourceSet.has(range.path)) {
        problems.push(`Range in task ${task.id} references unassigned source ${range.path}`);
        continue;
      }
      const maxLine = source.lines.get(range.path);
      if (maxLine !== undefined && range.end > maxLine) {
        problems.push(`Range in task ${task.id} exceeds line count (${maxLine}) of ${range.path}`);
      }
      const ownedRanges = unitRangesByFile.get(range.path);
      if (ownedRanges?.length && !rangesContainSpan(ownedRanges, range.start, range.end)) {
        problems.push(`Range in task ${task.id} for ${range.path} exceeds unit ${unit.id} sourceRanges`);
      }
      const list = localRangesByFile.get(range.path);
      if (list) list.push(range);
      else localRangesByFile.set(range.path, [range]);
      filesNeedingSymbolCheck.add(range.path);
    }

    for (const file of task.sources) {
      if (!unitSourceSet.has(file)) {
        problems.push(`Source ${file} in task ${task.id} is not owned by unit ${unit.id}`);
        continue;
      }
      if (skippedFiles.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to task ${task.id}`);
        continue;
      }
      assignedFiles.add(file);
      const maxLine = source.lines.get(file) ?? 0;
      const ownedRanges = unitRangesByFile.get(file);
      const explicitForFile = localRangesByFile.get(file);
      if (task.ranges?.length && !explicitForFile && maxLine > 0) {
        problems.push(`Task ${task.id} specifies ranges but omits range for source ${file}`);
      }
      if (ownedRanges?.length && !explicitForFile && maxLine > 0) {
        problems.push(`Task ${task.id} must specify ranges for sliced source ${file}`);
      }
      const effective = explicitForFile
        ?? (maxLine > 0 ? [{ path: file, start: 1, end: maxLine }] : []);
      const bucket = taskRangesByFile.get(file);
      if (bucket) {
        for (const range of effective) bucket.push(range);
      } else {
        taskRangesByFile.set(file, [...effective]);
      }
    }
  }

  const uncoveredFiles = unit.sources.filter(file => !assignedFiles.has(file) && !skippedFiles.has(file));
  if (uncoveredFiles.length) {
    problems.push(`Unit ${unit.id} has uncovered source files: ${uncoveredFiles.join(', ')}`);
  }

  await validateInboundRefsForSkips({
    subjectLabel: `Unit ${unit.id}`,
    otherUnits,
    skippedFiles,
    skippedSymsByFile,
    existingSkippedFiles: new Set(plan.skippedSources.map(item => item.path)),
    existingSkippedSymbols: plan.skippedSymbols,
    source,
    problems,
  });

  const checkableFiles = [...filesNeedingSymbolCheck].filter(file => unitSourceSet.has(file) && !skippedFiles.has(file)).sort();
  if (checkableFiles.length) {
    const declsByFile = await source.declarationsFor(checkableFiles);
    for (const file of checkableFiles) {
      const ownedRanges = unitRangesByFile.get(file);
      const leaves = leafDeclarations(declsByFile.get(file) ?? []);
      const ownedLeaves = ownedRanges?.length
        ? leaves.filter(leaf => rangesContainSpan(ownedRanges, leaf.startLine, leaf.endLine))
        : leaves;
      const coveredRanges = taskRangesByFile.get(file) ?? [];
      const fileSkipped = skippedSymsByFile.get(file) ?? [];
      for (const leaf of ownedLeaves) {
        const covered = rangesContainSpan(coveredRanges, leaf.startLine, leaf.endLine);
        const skipped = fileSkipped.some(sym => skippedSymbolMatchesDecl(sym, leaf));
        if (covered && skipped) {
          problems.push(
            `Symbol ${leaf.name} in ${file}:${leaf.startLine}-${leaf.endLine} is both covered by tasks and listed in skippedSymbols`,
          );
        } else if (!covered && !skipped) {
          problems.push(
            `Unit ${unit.id} tasks do not cover symbol ${leaf.name} (${leaf.kind}) in ${file}:${leaf.startLine}-${leaf.endLine}`,
          );
        }
      }
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return parsed;
}

function materializeUnitFromPartition(
  spec: Spec,
  source: Source,
  partition: UnitPartition,
  candidateFiles: readonly string[],
  problems: string[],
): Unit {
  const sources = expandUnitScopes(candidateFiles, partition.sourceScopes);
  if (!sources.length) {
    problems.push(`Unit ${partition.id} sourceScopes matched zero source files`);
  }
  const sourceLines = computeUnitSourceLines(sources, partition.sourceRanges, source.lines);
  const oversized = sources.length > spec.budgets.maxUnitFiles || sourceLines > spec.budgets.maxUnitLines;
  let planState: PlanState;
  if (partition.tasks?.length) {
    if (oversized) {
      problems.push(
        `Oversized unit ${partition.id} (${sources.length} files, ${sourceLines} lines) cannot include inline tasks; omit tasks to split first`,
      );
      planState = 'coarse';
    } else {
      planState = 'planned';
    }
  } else {
    planState = oversized ? 'coarse' : 'leaf';
  }
  return {
    id: partition.id,
    root: partition.root,
    contract: partition.contract,
    dependsOn: [...partition.dependsOn],
    ...(partition.packageName ? { packageName: partition.packageName } : {}),
    sources,
    ...(partition.sourceRanges ? { sourceRanges: [...partition.sourceRanges] } : {}),
    sourceLines,
    planState,
    ...(partition.atomicReason ? { atomicReason: partition.atomicReason } : {}),
    tasks: partition.tasks ? [...partition.tasks] : [],
  };
}

export async function validateUnitPartition(
  spec: Spec,
  source: Source,
  input: ArchitecturePlan,
): Promise<Plan> {
  const parsed = architecturePlanSchema.parse(input);
  const problems: string[] = [];
  const entryPoints = new Set(spec.source.entryPoints);

  assertUnique(parsed.units.map(unit => unit.id), 'unit ID', problems);
  const roots: string[] = [];
  for (const unit of parsed.units) {
    if (roots.some(other => pathsOverlap(unit.root, other))) {
      problems.push(`Overlapping unit root: ${unit.root}`);
    }
    roots.push(unit.root);
    assertUnique(unit.dependsOn, `dependency in unit ${unit.id}`, problems);
  }

  try {
    planDag({ nodes: parsed.units, label: 'Units' });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const units = parsed.units.map(partition =>
    materializeUnitFromPartition(spec, source, partition, source.files, problems),
  );

  const { byFile: skippedByFile, unmatched } = expandSkippedScopes(source.files, parsed.skippedScopes);
  for (const pattern of unmatched) {
    problems.push(`Skipped scope matched zero source files: ${pattern}`);
  }
  for (const file of skippedByFile.keys()) {
    if (entryPoints.has(file)) {
      problems.push(`Entry point cannot be skipped: ${file}`);
    }
  }

  const assignedFiles = new Set<string>();
  for (const unit of units) {
    for (const file of unit.sources) {
      if (skippedByFile.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to unit ${unit.id}`);
        continue;
      }
      assignedFiles.add(file);
    }
  }

  const uncovered = source.files.filter(file => !assignedFiles.has(file) && !skippedByFile.has(file));
  if (uncovered.length) {
    problems.push(rollupUncoveredFiles(uncovered));
  }

  const skippedFileSet = new Set(skippedByFile.keys());
  const preloadedDecls = await validateSharedFileSymbolCoverage({
    units,
    skippedSymbols: parsed.skippedSymbols,
    source,
    entryPoints,
    skippedFiles: skippedFileSet,
    problems,
  });

  if (!problems.length) {
    await validateCrossUnitEdges({
      units,
      dependencyBreaks: parsed.dependencyBreaks,
      skippedFiles: skippedFileSet,
      skippedSymbols: parsed.skippedSymbols,
      source,
      preloadedDecls,
      problems,
    });
  }

  const skippedSources: SkippedSource[] = [...skippedByFile.entries()]
    .map(([file, scope]) => ({ path: file, reason: scope.reason }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const plan: Plan = {
    architecture: parsed.architecture,
    units,
    skippedSources,
    skippedScopes: [...parsed.skippedScopes],
    skippedSymbols: [...parsed.skippedSymbols],
    dependencyBreaks: [...parsed.dependencyBreaks],
  };

  if (!problems.length) {
    for (const unit of plan.units) {
      if (unit.planState === 'planned' && unit.tasks.length > 0) {
        try {
          await validateUnitTasks(spec, source, plan, unit, {
            tasks: unit.tasks,
            skippedSources: [],
            skippedSymbols: [],
          });
        } catch (error) {
          problems.push(error instanceof Error ? error.message : String(error));
        }
      }
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return plan;
}

export interface SpliceSplitResult {
  readonly children: readonly Unit[];
  readonly rewiredDeps: ReadonlyMap<string, readonly string[]>;
  readonly nextPlan: Plan;
}

export async function validateAndSpliceSplit(
  spec: Spec,
  source: Source,
  currentPlan: Plan,
  parentId: string,
  input: UnitSplit,
): Promise<SpliceSplitResult> {
  const parsed = unitSplitSchema.parse(input);
  const parent = currentPlan.units.find(unit => unit.id === parentId);
  if (!parent) throw new Error(`Unknown parent unit to split: ${parentId}`);

  const problems: string[] = [];
  const entryPoints = new Set(spec.source.entryPoints);
  const otherUnits = currentPlan.units.filter(unit => unit.id !== parentId);
  const existingIds = new Set<string>(currentPlan.units.map(u => u.id));
  for (const unit of otherUnits) {
    for (const task of unit.tasks) existingIds.add(task.id);
  }

  const childIds = assertUnique(parsed.units.map(u => u.id), `child unit ID in split of ${parentId}`, problems);
  for (const childId of childIds) {
    if (existingIds.has(childId)) {
      problems.push(`Child unit ID collides with existing work ID: ${childId}`);
    }
  }

  const parentAncestors = buildAncestorsMap(currentPlan.units).get(parentId) ?? new Set<string>();
  const childRoots: string[] = [];
  for (const child of parsed.units) {
    if (!inScope([parent.root], child.root)) {
      problems.push(`Child unit ${child.id} root ${child.root} is outside parent root ${parent.root}`);
    }
    if (childRoots.some(other => pathsOverlap(child.root, other))) {
      problems.push(`Overlapping child unit root: ${child.root}`);
    }
    if (otherUnits.some(other => pathsOverlap(child.root, other.root))) {
      problems.push(`Child unit ${child.id} root ${child.root} overlaps sibling unit root`);
    }
    childRoots.push(child.root);
    assertUnique(child.dependsOn, `dependency in child unit ${child.id}`, problems);
    for (const dep of child.dependsOn) {
      if (!childIds.has(dep) && !parentAncestors.has(dep)) {
        problems.push(`Child unit ${child.id} depends on ${dep}, which is neither a sibling child nor an ancestor of ${parentId}`);
      }
    }
  }

  try {
    planDag({
      nodes: parsed.units.map(child => ({
        id: child.id,
        dependsOn: child.dependsOn.filter(dep => childIds.has(dep)),
      })),
      label: `Split children of ${parentId}`,
    });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const children = parsed.units.map(partition =>
    materializeUnitFromPartition(spec, source, partition, parent.sources, problems),
  );

  const { byFile: skippedByFile, unmatched } = expandSkippedScopes(parent.sources, parsed.skippedScopes);
  const otherOwnedFiles = new Set(otherUnits.flatMap(other => other.sources));
  for (const pattern of unmatched) {
    problems.push(`Split skippedScope matched zero files in parent ${parentId}: ${pattern}`);
  }
  for (const file of skippedByFile.keys()) {
    if (entryPoints.has(file)) {
      problems.push(`Entry point cannot be skipped: ${file}`);
    }
    if (otherOwnedFiles.has(file)) {
      problems.push(`Shared file ${file} is also owned by another unit and cannot be skipped by split of ${parentId}; use skippedSymbols`);
    }
  }

  if (parsed.units.length < 2 && skippedByFile.size === 0 && !parsed.units.some(u => u.atomicReason)) {
    problems.push(`Split of ${parentId} must produce at least 2 child units, skip files, or provide atomicReason`);
  }

  const parentRangesByFile = new Map<string, SourceRange[]>();
  for (const range of parent.sourceRanges ?? []) {
    const list = parentRangesByFile.get(range.path);
    if (list) list.push(range);
    else parentRangesByFile.set(range.path, [range]);
  }

  const assignedFiles = new Set<string>();
  for (const child of children) {
    for (const file of child.sources) {
      if (skippedByFile.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to child unit ${child.id}`);
        continue;
      }
      assignedFiles.add(file);
    }
    for (const range of child.sourceRanges ?? []) {
      const parentRanges = parentRangesByFile.get(range.path);
      if (parentRanges?.length && !rangesContainSpan(parentRanges, range.start, range.end)) {
        problems.push(`Child unit ${child.id} sourceRange for ${range.path} exceeds parent ${parentId} sourceRanges`);
      }
    }
    for (const [file] of parentRangesByFile) {
      if (child.sources.includes(file) && !(child.sourceRanges?.some(r => r.path === file))) {
        problems.push(`Child unit ${child.id} must specify sourceRanges for parent-sliced file ${file}`);
      }
    }
  }

  const uncovered = parent.sources.filter(file => !assignedFiles.has(file) && !skippedByFile.has(file));
  if (uncovered.length) {
    problems.push(`Split of ${parentId} left ${rollupUncoveredFiles(uncovered)}`);
  }

  const splitSkippedFileSet = new Set(skippedByFile.keys());
  const combinedSkippedSymbols = deduplicateSkippedSymbols([...currentPlan.skippedSymbols, ...parsed.skippedSymbols]);
  const splitDecls = await validateSharedFileSymbolCoverage({
    units: children,
    skippedSymbols: parsed.skippedSymbols,
    source,
    entryPoints,
    allowedFiles: new Set(parent.sources),
    skippedFiles: splitSkippedFileSet,
    restrictedOwnedRanges: parentRangesByFile.size ? parentRangesByFile : undefined,
    problems,
  });

  await validateInboundRefsForSkips({
    subjectLabel: `Split of ${parentId}`,
    otherUnits,
    skippedFiles: splitSkippedFileSet,
    skippedSymsByFile: groupSkippedSymbolsByFile(parsed.skippedSymbols),
    existingSkippedFiles: new Set(currentPlan.skippedSources.map(item => item.path)),
    existingSkippedSymbols: currentPlan.skippedSymbols,
    source,
    problems,
  });

  const childDepSet = new Set(children.flatMap(child => child.dependsOn));
  const terminalChildren = children.filter(child => !childDepSet.has(child.id)).map(child => child.id).sort();
  const fallbackChildren = terminalChildren.length ? terminalChildren : children.map(child => child.id).sort();

  const edges = await source.crossFileEdges();
  const { wholeOwners: childWhole, slicedOwners: childSliced } = buildOwnershipIndex(children);
  const { wholeOwners: otherWhole, slicedOwners: otherSliced } = buildOwnershipIndex(otherUnits);
  const missingOtherDecls = [...otherSliced.keys()].filter(file => !splitDecls.has(file));
  const extraOtherDecls = missingOtherDecls.length
    ? await source.declarationsFor(missingOtherDecls.sort())
    : new Map<string, readonly SourceDeclaration[]>();
  const allDecls = new Map<string, readonly SourceDeclaration[]>([...splitDecls, ...extraOtherDecls]);

  const childrenReferencedByOther = new Map<string, Set<string>>();
  const childrenReferencingOther = new Map<string, Set<string>>();
  for (const edge of edges) {
    const fromOthers = resolveEdgeSourceUnits(edge, otherWhole, otherSliced);
    const toChildren = resolveEdgeTargetUnits(edge, childWhole, childSliced, allDecls);
    for (const otherId of fromOthers) {
      for (const childId of toChildren) {
        const set = childrenReferencedByOther.get(otherId) ?? new Set<string>();
        set.add(childId);
        childrenReferencedByOther.set(otherId, set);
      }
    }
    const fromChildren = resolveEdgeSourceUnits(edge, childWhole, childSliced);
    const toOthers = resolveEdgeTargetUnits(edge, otherWhole, otherSliced, allDecls);
    for (const childId of fromChildren) {
      for (const otherId of toOthers) {
        const set = childrenReferencingOther.get(otherId) ?? new Set<string>();
        set.add(childId);
        childrenReferencingOther.set(otherId, set);
      }
    }
  }

  const rewiredDeps = new Map<string, string[]>();
  const splicedUnits: Unit[] = [];
  for (const unit of currentPlan.units) {
    if (unit.id === parentId) {
      for (const child of children) splicedUnits.push(child);
      continue;
    }
    if (unit.dependsOn.includes(parentId)) {
      const matched = childrenReferencedByOther.get(unit.id);
      const replacement = matched?.size ? [...matched].sort() : fallbackChildren;
      const nextDeps = [...new Set(unit.dependsOn.flatMap(dep => (dep === parentId ? replacement : [dep])))].sort();
      rewiredDeps.set(unit.id, nextDeps);
      splicedUnits.push({ ...unit, dependsOn: nextDeps });
    } else {
      splicedUnits.push(unit);
    }
  }

  try {
    planDag({ nodes: splicedUnits, label: 'Spliced units' });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  assertUnique(
    parsed.dependencyBreaks.map(item => `${item.fromUnit}->${item.toUnit}`),
    `dependencyBreak in split of ${parentId}`,
    problems,
  );

  const nextBreaks = remapDependencyBreaks(
    currentPlan.dependencyBreaks,
    parsed.dependencyBreaks,
    parentId,
    children.map(child => child.id),
    childrenReferencingOther,
    childrenReferencedByOther,
  );

  const mergedSkippedSources = mergeSkippedSources(
    currentPlan.skippedSources,
    [...skippedByFile.entries()].map(([file, scope]) => ({ path: file, reason: scope.reason })),
  );
  const mergedSkippedScopes = deduplicateSkippedScopes([...currentPlan.skippedScopes, ...parsed.skippedScopes]);

  if (!problems.length) {
    await validateCrossUnitEdges({
      units: splicedUnits,
      dependencyBreaks: nextBreaks,
      skippedFiles: new Set(mergedSkippedSources.map(item => item.path)),
      skippedSymbols: combinedSkippedSymbols,
      source,
      preloadedDecls: allDecls,
      problems,
    });
  }

  const nextPlan: Plan = {
    architecture: currentPlan.architecture,
    units: splicedUnits,
    skippedSources: mergedSkippedSources,
    skippedScopes: mergedSkippedScopes,
    skippedSymbols: combinedSkippedSymbols,
    dependencyBreaks: nextBreaks,
  };

  if (!problems.length) {
    for (const child of children) {
      if (child.planState === 'planned' && child.tasks.length > 0) {
        try {
          await validateUnitTasks(spec, source, nextPlan, child, {
            tasks: child.tasks,
            skippedSources: [],
            skippedSymbols: [],
          });
        } catch (error) {
          problems.push(error instanceof Error ? error.message : String(error));
        }
      }
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return { children, rewiredDeps, nextPlan };
}

function remapDependencyBreaks(
  existing: readonly DependencyBreak[],
  added: readonly DependencyBreak[],
  parentId: string,
  childIds: readonly string[],
  childrenReferencingOther: ReadonlyMap<string, ReadonlySet<string>>,
  childrenReferencedByOther: ReadonlyMap<string, ReadonlySet<string>>,
): DependencyBreak[] {
  const byKey = new Map<string, DependencyBreak>();
  const put = (item: DependencyBreak, overwrite = false) => {
    const key = `${item.fromUnit}->${item.toUnit}`;
    if (overwrite || !byKey.has(key)) byKey.set(key, item);
  };
  for (const item of existing) {
    if (item.fromUnit === parentId) {
      const matched = childrenReferencingOther.get(item.toUnit);
      const targets = matched?.size ? [...matched].sort() : [...childIds];
      for (const childId of targets) put({ fromUnit: childId, toUnit: item.toUnit, reason: item.reason });
    } else if (item.toUnit === parentId) {
      const matched = childrenReferencedByOther.get(item.fromUnit);
      const targets = matched?.size ? [...matched].sort() : [...childIds];
      for (const childId of targets) put({ fromUnit: item.fromUnit, toUnit: childId, reason: item.reason });
    } else {
      put(item);
    }
  }
  for (const item of added) put(item, true);
  return [...byKey.values()].sort((a, b) =>
    a.fromUnit < b.fromUnit ? -1 : a.fromUnit > b.fromUnit ? 1 : a.toUnit < b.toUnit ? -1 : a.toUnit > b.toUnit ? 1 : 0,
  );
}

export function mergeSkippedSources(
  existing: readonly SkippedSource[],
  added: readonly SkippedSource[],
): SkippedSource[] {
  const byPath = new Map(existing.map(item => [item.path, item]));
  for (const item of added) byPath.set(item.path, item);
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function deduplicateSkippedScopes(scopes: readonly SkippedScope[]): SkippedScope[] {
  const byPattern = new Map<string, SkippedScope>();
  for (const scope of scopes) byPattern.set(scope.pattern, scope);
  return [...byPattern.values()].sort((a, b) => (a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0));
}

export function deduplicateSkippedSymbols(symbols: readonly SkippedSymbol[]): SkippedSymbol[] {
  const byKey = new Map<string, SkippedSymbol>();
  for (const sym of symbols) byKey.set(skippedSymbolKey(sym), sym);
  return [...byKey.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : a.startLine - b.startLine || a.name.localeCompare(b.name),
  );
}

export async function validate(spec: Spec, source: Source, input: Plan): Promise<Plan> {
  const parsed = planSchema.parse(input);
  const plan: Plan = {
    ...parsed,
    units: parsed.units.map(unit => {
      const sources = unit.sources.length
        ? [...new Set(unit.sources)].sort()
        : [...new Set(unit.tasks.flatMap(task => task.sources))].sort();
      const sourceLines = computeUnitSourceLines(sources, unit.sourceRanges, source.lines);
      const planState: PlanState = unit.tasks.length > 0 ? 'planned' : unit.planState;
      return { ...unit, sources, sourceLines, planState };
    }),
  };

  const problems: string[] = [];
  const entryPoints = new Set(spec.source.entryPoints);

  assertUnique(
    plan.units.flatMap(unit => [unit.id, ...unit.tasks.map(task => task.id)]),
    'work ID',
    problems,
  );

  const roots: string[] = [];
  for (const unit of plan.units) {
    if (roots.some(other => pathsOverlap(unit.root, other))) {
      problems.push(`Overlapping unit root: ${unit.root}`);
    }
    roots.push(unit.root);
    assertUnique(unit.dependsOn, `dependency in unit ${unit.id}`, problems);
    if (unit.planState === 'planned' && unit.tasks.length === 0) {
      problems.push(`Unit ${unit.id} is marked planned but has zero tasks`);
    }
    if (unit.tasks.length) checkUnitTaskDagAndPaths(spec, unit, unit.tasks, problems);
  }

  try {
    planDag({ nodes: plan.units, label: 'Units' });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const knownFiles = new Set(source.files);
  const skippedFiles = new Set<string>();
  for (const skipped of plan.skippedSources) {
    if (!knownFiles.has(skipped.path)) {
      problems.push(`Unknown skipped source: ${skipped.path}`);
      continue;
    }
    if (skippedFiles.has(skipped.path)) {
      problems.push(`Duplicate skipped source: ${skipped.path}`);
      continue;
    }
    if (entryPoints.has(skipped.path)) {
      problems.push(`Entry point cannot be skipped: ${skipped.path}`);
    }
    skippedFiles.add(skipped.path);
  }

  const assignedFiles = new Set<string>();
  for (const unit of plan.units) {
    const unitSourceSet = new Set(unit.sources);
    const taskCoveredFiles = new Set<string>();
    for (const file of unit.sources) {
      if (!knownFiles.has(file)) {
        problems.push(`Unknown source in unit ${unit.id}: ${file}`);
        continue;
      }
      if (skippedFiles.has(file)) {
        if (unit.planState !== 'planned' || unit.tasks.some(task => task.sources.includes(file))) {
          problems.push(`Source ${file} is both skipped and assigned to unit ${unit.id}`);
          continue;
        }
        continue;
      }
      assignedFiles.add(file);
    }
    const unitRangesByFile = new Map<string, SourceRange[]>();
    for (const range of unit.sourceRanges ?? []) {
      const list = unitRangesByFile.get(range.path);
      if (list) list.push(range);
      else unitRangesByFile.set(range.path, [range]);
    }
    for (const task of unit.tasks) {
      const taskSources = new Set(task.sources);
      for (const file of task.sources) {
        if (!knownFiles.has(file)) {
          problems.push(`Unknown source in task ${task.id}: ${file}`);
          continue;
        }
        if (!unitSourceSet.has(file)) {
          problems.push(`Source ${file} in task ${task.id} is not owned by unit ${unit.id}`);
          continue;
        }
        if (skippedFiles.has(file)) {
          problems.push(`Source ${file} is both skipped and assigned to task ${task.id}`);
          continue;
        }
        assignedFiles.add(file);
        taskCoveredFiles.add(file);
      }
      for (const range of task.ranges ?? []) {
        if (!taskSources.has(range.path)) {
          problems.push(`Range in task ${task.id} references unassigned source ${range.path}`);
        }
        const totalLines = source.lines.get(range.path);
        if (totalLines !== undefined && range.end > totalLines) {
          problems.push(`Range in task ${task.id} exceeds line count (${totalLines}) of ${range.path}`);
        }
        const ownedRanges = unitRangesByFile.get(range.path);
        if (ownedRanges?.length && !rangesContainSpan(ownedRanges, range.start, range.end)) {
          problems.push(`Range in task ${task.id} for ${range.path} exceeds unit ${unit.id} sourceRanges`);
        }
      }
    }
    if (unit.tasks.length > 0) {
      const missingInTasks = unit.sources.filter(file => !skippedFiles.has(file) && !taskCoveredFiles.has(file));
      if (missingInTasks.length) {
        problems.push(`Unit ${unit.id} has uncovered source files: ${missingInTasks.join(', ')}`);
      }
    }
  }

  const uncovered = source.files.filter(file => !assignedFiles.has(file) && !skippedFiles.has(file));
  if (uncovered.length) {
    problems.push(rollupUncoveredFiles(uncovered));
  }

  const effectiveUnits = plan.units.map(unit => {
    if (!unit.tasks.length) return unit;
    const taskSources = [...new Set(unit.tasks.flatMap(task => task.sources))].sort();
    const ranges: SourceRange[] = [];
    let hasAnyTaskRange = false;
    for (const file of taskSources) {
      const explicit: SourceRange[] = [];
      let hasWholeTask = false;
      for (const task of unit.tasks) {
        if (!task.sources.includes(file)) continue;
        const matched = (task.ranges ?? []).filter(r => r.path === file);
        if (matched.length) {
          hasAnyTaskRange = true;
          for (const r of matched) explicit.push(r);
        } else {
          hasWholeTask = true;
        }
      }
      if (hasWholeTask) {
        const count = source.lines.get(file) ?? 0;
        if (count > 0) ranges.push({ path: file, start: 1, end: count });
      } else {
        for (const r of explicit) ranges.push(r);
      }
    }
    return {
      ...unit,
      sources: taskSources,
      sourceRanges: hasAnyTaskRange || unit.sourceRanges?.length ? ranges : undefined,
    };
  });

  const preloadedDecls = await validateSharedFileSymbolCoverage({
    units: effectiveUnits,
    skippedSymbols: plan.skippedSymbols,
    source,
    entryPoints,
    skippedFiles,
    problems,
  });

  if (!problems.length) {
    await validateCrossUnitEdges({
      units: effectiveUnits,
      dependencyBreaks: plan.dependencyBreaks,
      skippedFiles,
      skippedSymbols: plan.skippedSymbols,
      source,
      preloadedDecls,
      problems,
    });
  }

  if (!problems.length) {
    for (const unit of plan.units) {
      if (!unit.tasks.length) continue;
      const hasRanges = Boolean(unit.sourceRanges?.length) || unit.tasks.some(t => Boolean(t.ranges?.length));
      if (!hasRanges) continue;
      const unitSourceSet = new Set(unit.sources);
      const unitSkippedSources = plan.skippedSources.filter(s => unitSourceSet.has(s.path));
      const unitSkippedSymbols = plan.skippedSymbols.filter(s => unitSourceSet.has(s.path));
      const effectiveSkippedSymbols = unit.sourceRanges?.length
        ? unitSkippedSymbols.filter(sym => {
            const ranges = unit.sourceRanges!.filter(r => r.path === sym.path);
            return !ranges.length || rangesContainSpan(ranges, sym.startLine, sym.endLine);
          })
        : unitSkippedSymbols;
      try {
        await validateUnitTasks(spec, source, plan, unit, {
          tasks: unit.tasks,
          skippedSources: unitSkippedSources,
          skippedSymbols: effectiveSkippedSymbols,
        });
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return plan;
}

export function mergePlanPatch(current: Plan, patch: PlanPatch): Plan {
  const next = structuredClone(current);
  if (patch.architecture) next.architecture = patch.architecture;
  const removed = new Set(patch.removeUnits);
  for (const unitId of removed) {
    if (!next.units.some(unit => unit.id === unitId)) {
      throw new Error(`Cannot remove unknown unit: ${unitId}`);
    }
  }
  for (const replacement of patch.units) {
    if (removed.has(replacement.id)) {
      throw new Error(`Unit cannot be both removed and updated: ${replacement.id}`);
    }
  }
  next.units = next.units.filter(unit => !removed.has(unit.id));
  if (removed.size) {
    next.dependencyBreaks = next.dependencyBreaks.filter(
      item => !removed.has(item.fromUnit) && !removed.has(item.toUnit),
    );
  }
  for (const replacement of patch.units) {
    const index = next.units.findIndex(unit => unit.id === replacement.id);
    const prev = index >= 0 ? next.units[index] : undefined;
    const sources = replacement.sources.length
      ? [...replacement.sources]
      : replacement.tasks.length
        ? [...new Set(replacement.tasks.flatMap(t => t.sources))].sort()
        : prev
          ? [...prev.sources]
          : [];
    const nextPlanState: PlanState = replacement.tasks.length > 0
      ? 'planned'
      : replacement.planState === 'coarse'
        ? 'coarse'
        : 'leaf';
    const normalized: Unit = {
      ...structuredClone(replacement),
      sources,
      sourceLines: replacement.sourceLines,
      planState: nextPlanState,
    };
    if (index >= 0) next.units[index] = normalized;
    else next.units.push(normalized);
  }
  const skippedByPath = new Map(next.skippedSources.map(item => [item.path, item]));
  const removedSkipped = new Set(patch.removeSkippedSources);
  for (const removedPath of removedSkipped) {
    if (!skippedByPath.has(removedPath)) {
      throw new Error(`Cannot remove unknown skipped source: ${removedPath}`);
    }
  }
  for (const item of patch.skippedSources) {
    if (removedSkipped.has(item.path)) {
      throw new Error(`Skipped source cannot be both removed and updated: ${item.path}`);
    }
  }
  for (const removedPath of removedSkipped) {
    skippedByPath.delete(removedPath);
  }
  for (const item of patch.skippedSources) {
    skippedByPath.set(item.path, item);
  }
  next.skippedSources = [...skippedByPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  if (patch.skippedScopes.length) {
    next.skippedScopes = deduplicateSkippedScopes([...next.skippedScopes, ...patch.skippedScopes]);
  }
  if (patch.skippedSymbols.length) {
    next.skippedSymbols = deduplicateSkippedSymbols([...next.skippedSymbols, ...patch.skippedSymbols]);
  }
  if (patch.dependencyBreaks.length) {
    const byKey = new Map(next.dependencyBreaks.map(item => [`${item.fromUnit}->${item.toUnit}`, item]));
    for (const item of patch.dependencyBreaks) byKey.set(`${item.fromUnit}->${item.toUnit}`, item);
    next.dependencyBreaks = [...byKey.values()];
  }
  return next;
}
