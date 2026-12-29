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
  type SourceSymbolSelection,
  type Task,
  type Unit,
} from '../contracts.ts';
import { isIgnoredPath, language } from '../languages/index.ts';

export { deduplicateSkippedSymbols, mergeSkippedSources };

const CONTAINER_SYMBOL_KINDS = new Set(['class', 'interface', 'struct', 'enum', 'module', 'namespace']);
const UNCOVERED_LIST_LIMIT = 25;
const UNCOVERED_DIR_LIMIT = 20;

export type SymbolResolutionResult =
  | { readonly ok: true; readonly matched: SourceDeclaration; readonly leaves: readonly SourceDeclaration[] }
  | { readonly ok: false; readonly reason: 'not-found' }
  | { readonly ok: false; readonly reason: 'ambiguous'; readonly candidates: readonly SourceDeclaration[] };

export interface ResolvedSkippedFileSymbols {
  readonly leafIds: ReadonlySet<string>;
  readonly ranges: readonly { readonly start: number; readonly end: number }[];
  readonly names: ReadonlySet<string>;
}

export interface SlicedFileOwner {
  readonly unitId: string;
  readonly leafIds: ReadonlySet<string>;
  readonly ranges: readonly SourceRange[];
}

interface FileDeclarationIndex {
  readonly leaves: readonly SourceDeclaration[];
  readonly selectable: readonly SourceDeclaration[];
  readonly leavesByDeclId: ReadonlyMap<string, readonly SourceDeclaration[]>;
}

function indexFileDeclarations(declarations: readonly SourceDeclaration[]): FileDeclarationIndex {
  const byId = new Map(declarations.map(decl => [decl.id, decl]));
  const childrenByParent = new Map<string, SourceDeclaration[]>();
  for (const decl of declarations) {
    if (!decl.parentId || !byId.has(decl.parentId)) continue;
    const list = childrenByParent.get(decl.parentId);
    if (list) list.push(decl);
    else childrenByParent.set(decl.parentId, [decl]);
  }
  const leaves: SourceDeclaration[] = [];
  const selectable: SourceDeclaration[] = [];
  const leavesByDeclId = new Map<string, SourceDeclaration[]>();
  const visited = new Set<string>();

  function markDescendants(parentId: string): void {
    for (const child of childrenByParent.get(parentId) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      markDescendants(child.id);
    }
  }

  function collect(decl: SourceDeclaration): SourceDeclaration[] {
    if (visited.has(decl.id)) return leavesByDeclId.get(decl.id) ?? [];
    visited.add(decl.id);
    const children = childrenByParent.get(decl.id);
    if (CONTAINER_SYMBOL_KINDS.has(decl.kind) && children && children.length > 0) {
      const subLeaves: SourceDeclaration[] = [];
      for (const child of children) {
        for (const leaf of collect(child)) subLeaves.push(leaf);
      }
      selectable.push(decl);
      leavesByDeclId.set(decl.id, subLeaves);
      return subLeaves;
    }
    markDescendants(decl.id);
    leaves.push(decl);
    selectable.push(decl);
    const single = [decl];
    leavesByDeclId.set(decl.id, single);
    return single;
  }

  for (const decl of declarations) {
    if (!decl.parentId || !byId.has(decl.parentId)) collect(decl);
  }
  for (const decl of declarations) {
    if (!visited.has(decl.id)) collect(decl);
  }
  return { leaves, selectable, leavesByDeclId };
}

export function leafDeclarations(declarations: readonly SourceDeclaration[]): SourceDeclaration[] {
  return [...indexFileDeclarations(declarations).leaves];
}

export function resolveSymbolSelector(
  fileDecls: readonly SourceDeclaration[],
  selector: string,
): SymbolResolutionResult {
  const { selectable, leavesByDeclId } = indexFileDeclarations(fileDecls);
  const byId = selectable.filter(decl => decl.id === selector);
  if (byId.length === 1) {
    return { ok: true, matched: byId[0]!, leaves: leavesByDeclId.get(byId[0]!.id) ?? [] };
  }
  if (byId.length > 1) return { ok: false, reason: 'ambiguous', candidates: byId };

  const byQualified = selectable.filter(decl => decl.qualifiedName !== undefined && decl.qualifiedName === selector);
  if (byQualified.length === 1) {
    return { ok: true, matched: byQualified[0]!, leaves: leavesByDeclId.get(byQualified[0]!.id) ?? [] };
  }
  if (byQualified.length > 1) return { ok: false, reason: 'ambiguous', candidates: byQualified };

  const byName = selectable.filter(decl => decl.name === selector);
  if (byName.length === 1) {
    return { ok: true, matched: byName[0]!, leaves: leavesByDeclId.get(byName[0]!.id) ?? [] };
  }
  if (byName.length > 1) return { ok: false, reason: 'ambiguous', candidates: byName };

  return { ok: false, reason: 'not-found' };
}

export function formatSymbolResolutionError(
  file: string,
  selector: string,
  result: Extract<SymbolResolutionResult, { readonly ok: false }>,
): string {
  if (result.reason === 'not-found') {
    return `Unknown symbol "${selector}" in ${file}`;
  }
  const hints = result.candidates
    .map(candidate => (candidate.qualifiedName ? `${candidate.qualifiedName} (${candidate.id})` : candidate.id))
    .join(', ');
  return `Ambiguous symbol "${selector}" in ${file}; disambiguate with qualifiedName or id: ${hints}`;
}

export function resolveUnitSymbolRanges(
  fileDeclsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>,
  sourceSymbols: readonly SourceSymbolSelection[] | undefined,
): SourceRange[] {
  if (!sourceSymbols?.length) return [];
  const spansByFile = new Map<string, Array<{ start: number; end: number }>>();
  for (const selection of sourceSymbols) {
    const fileDecls = fileDeclsByFile.get(selection.path) ?? [];
    for (const selector of selection.symbols) {
      const resolved = resolveSymbolSelector(fileDecls, selector);
      if (!resolved.ok) continue;
      let list = spansByFile.get(selection.path);
      if (!list) {
        list = [];
        spansByFile.set(selection.path, list);
      }
      for (const leaf of resolved.leaves) {
        list.push({ start: leaf.startLine, end: leaf.endLine });
      }
    }
  }
  const ranges: SourceRange[] = [];
  for (const file of [...spansByFile.keys()].sort(compareText)) {
    for (const span of mergeLineSpans(spansByFile.get(file)!)) {
      ranges.push({ path: file, start: span.start, end: span.end });
    }
  }
  return ranges;
}

export async function resolveUnitSymbolRangesForSource(
  source: Source,
  sourceSymbols: readonly SourceSymbolSelection[] | undefined,
): Promise<SourceRange[] | undefined> {
  if (!sourceSymbols?.length) return undefined;
  const files = [...new Set(sourceSymbols.map(selection => selection.path))].sort(compareText);
  const declsByFile = await source.declarationsFor(files);
  const ranges = resolveUnitSymbolRanges(declsByFile, sourceSymbols);
  return ranges.length ? ranges : undefined;
}

export async function resolveTaskSourceRanges(
  source: Source,
  unit: Pick<Unit, 'sourceSymbols'> | undefined,
  task: Pick<Task, 'sources' | 'ranges'>,
): Promise<SourceRange[] | undefined> {
  const relevantUnitSymbols = unit?.sourceSymbols?.filter(selection => task.sources.includes(selection.path));
  const hasTaskRanges = Boolean(task.ranges?.length);
  if (!hasTaskRanges && !relevantUnitSymbols?.length) return undefined;
  const unitRanges = relevantUnitSymbols?.length
    ? await resolveUnitSymbolRangesForSource(source, relevantUnitSymbols)
    : undefined;
  const taskRangesByFile = new Map<string, SourceRange[]>();
  for (const range of task.ranges ?? []) {
    const list = taskRangesByFile.get(range.path);
    if (list) list.push(range);
    else taskRangesByFile.set(range.path, [range]);
  }
  const unitRangesByFile = new Map<string, SourceRange[]>();
  for (const range of unitRanges ?? []) {
    const list = unitRangesByFile.get(range.path);
    if (list) list.push(range);
    else unitRangesByFile.set(range.path, [range]);
  }
  const resolved: SourceRange[] = [];
  for (const file of task.sources) {
    const explicit = taskRangesByFile.get(file);
    if (explicit?.length) {
      for (const range of explicit) resolved.push(range);
      continue;
    }
    const owned = unitRangesByFile.get(file);
    if (owned?.length) {
      for (const range of owned) resolved.push(range);
      continue;
    }
    const count = source.lines.get(file) ?? 0;
    if (count > 0) resolved.push({ path: file, start: 1, end: count });
  }
  return resolved.length ? resolved : undefined;
}

export function resolveUnitOwnedLeafIds(
  fileDeclsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>,
  sourceSymbols: readonly SourceSymbolSelection[] | undefined,
): Map<string, Set<string>> {
  const byFile = new Map<string, Set<string>>();
  for (const selection of sourceSymbols ?? []) {
    const fileDecls = fileDeclsByFile.get(selection.path) ?? [];
    let set = byFile.get(selection.path);
    if (!set) {
      set = new Set<string>();
      byFile.set(selection.path, set);
    }
    for (const selector of selection.symbols) {
      const resolved = resolveSymbolSelector(fileDecls, selector);
      if (!resolved.ok) continue;
      for (const leaf of resolved.leaves) set.add(leaf.id);
    }
  }
  return byFile;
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

export function resolveSkippedSymbolsByFile(
  declsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>,
  skippedSymbols: readonly SkippedSymbol[],
): Map<string, ResolvedSkippedFileSymbols> {
  const grouped = groupSkippedSymbolsByFile(skippedSymbols);
  const result = new Map<string, ResolvedSkippedFileSymbols>();
  for (const [file, items] of grouped) {
    const fileDecls = declsByFile.get(file) ?? [];
    const leafIds = new Set<string>();
    const rawSpans: Array<{ start: number; end: number }> = [];
    const names = new Set<string>();
    for (const item of items) {
      names.add(item.symbol);
      const resolved = resolveSymbolSelector(fileDecls, item.symbol);
      if (!resolved.ok) continue;
      for (const leaf of resolved.leaves) {
        leafIds.add(leaf.id);
        rawSpans.push({ start: leaf.startLine, end: leaf.endLine });
        names.add(leaf.name);
        if (leaf.qualifiedName) names.add(leaf.qualifiedName);
      }
    }
    result.set(file, {
      leafIds,
      ranges: mergeLineSpans(rawSpans),
      names,
    });
  }
  return result;
}

export function edgeOriginatesInSkipped(
  edge: CrossFileEdge,
  skippedFiles: ReadonlySet<string>,
  resolvedSkippedByFile: ReadonlyMap<string, ResolvedSkippedFileSymbols>,
): boolean {
  if (skippedFiles.has(edge.from)) return true;
  const skipped = resolvedSkippedByFile.get(edge.from);
  return Boolean(skipped?.ranges.some(range => range.start <= edge.line && edge.line <= range.end));
}

function edgeMatchesResolvedSkip(
  edge: CrossFileEdge,
  resolved: ResolvedSkippedFileSymbols,
  targetDecls: readonly SourceDeclaration[],
): boolean {
  if (edge.targetId) {
    if (resolved.leafIds.has(edge.targetId)) return true;
    const { leavesByDeclId } = indexFileDeclarations(targetDecls);
    const targetLeaves = leavesByDeclId.get(edge.targetId);
    if (targetLeaves?.length) {
      return targetLeaves.every(leaf => resolved.leafIds.has(leaf.id));
    }
    if (targetDecls.some(decl => decl.id === edge.targetId)) return false;
  }
  return resolved.names.has(edge.name);
}

export function edgeTargetsSkipped(
  edge: CrossFileEdge,
  skippedFiles: ReadonlySet<string>,
  resolvedSkippedByFile: ReadonlyMap<string, ResolvedSkippedFileSymbols>,
  declsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>,
): boolean {
  if (skippedFiles.has(edge.to)) return true;
  const resolved = resolvedSkippedByFile.get(edge.to);
  if (!resolved) return false;
  return edgeMatchesResolvedSkip(edge, resolved, declsByFile.get(edge.to) ?? []);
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

export function collectSlicedFiles(units: readonly Pick<Unit, 'id' | 'sources' | 'sourceSymbols'>[]): string[] {
  const counts = new Map<string, number>();
  const sliced = new Set<string>();
  for (const unit of units) {
    for (const file of unit.sources) {
      const next = (counts.get(file) ?? 0) + 1;
      counts.set(file, next);
      if (next >= 2) sliced.add(file);
    }
    for (const selection of unit.sourceSymbols ?? []) {
      sliced.add(selection.path);
    }
  }
  return [...sliced].sort(compareText);
}

export function buildOwnershipIndex(
  units: readonly Pick<Unit, 'id' | 'sources' | 'sourceSymbols'>[],
  declsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>,
) {
  const ownersByFile = new Map<string, Pick<Unit, 'id' | 'sources' | 'sourceSymbols'>[]>();
  for (const unit of units) {
    for (const file of unit.sources) {
      const list = ownersByFile.get(file);
      if (list) list.push(unit);
      else ownersByFile.set(file, [unit]);
    }
  }
  const wholeOwners = new Map<string, string>();
  const slicedOwners = new Map<string, SlicedFileOwner[]>();
  for (const [file, owners] of ownersByFile) {
    const hasExplicitSelection = owners.some(owner => owner.sourceSymbols?.some(sel => sel.path === file));
    if (owners.length === 1 && !hasExplicitSelection) {
      wholeOwners.set(file, owners[0]!.id);
    } else {
      const fileDecls = declsByFile.get(file) ?? [];
      slicedOwners.set(
        file,
        owners.map(owner => {
          const selections = (owner.sourceSymbols ?? []).filter(sel => sel.path === file);
          const leafIds = new Set<string>();
          const spans: Array<{ start: number; end: number }> = [];
          for (const sel of selections) {
            for (const selector of sel.symbols) {
              const resolved = resolveSymbolSelector(fileDecls, selector);
              if (!resolved.ok) continue;
              for (const leaf of resolved.leaves) {
                leafIds.add(leaf.id);
                spans.push({ start: leaf.startLine, end: leaf.endLine });
              }
            }
          }
          const ranges: SourceRange[] = mergeLineSpans(spans).map(span => ({
            path: file,
            start: span.start,
            end: span.end,
          }));
          return { unitId: owner.id, leafIds, ranges };
        }),
      );
    }
  }
  return { ownersByFile, wholeOwners, slicedOwners };
}

export function resolveEdgeTargetUnits(
  edge: CrossFileEdge,
  wholeOwners: ReadonlyMap<string, string>,
  slicedOwners: ReadonlyMap<string, readonly SlicedFileOwner[]>,
  declarationsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>,
): string[] {
  const whole = wholeOwners.get(edge.to);
  if (whole) return [whole];
  const owners = slicedOwners.get(edge.to);
  if (!owners?.length) return [];
  const decls = declarationsByFile.get(edge.to) ?? [];
  const { leavesByDeclId } = indexFileDeclarations(decls);

  if (edge.targetId) {
    const direct = owners.filter(owner => owner.leafIds.has(edge.targetId!)).map(owner => owner.unitId);
    if (direct.length) return direct;
    const expanded = leavesByDeclId.get(edge.targetId);
    if (expanded?.length) {
      const viaLeaves = owners
        .filter(owner => expanded.some(leaf => owner.leafIds.has(leaf.id)))
        .map(owner => owner.unitId);
      if (viaLeaves.length) return viaLeaves;
    }
    const matched = decls.find(decl => decl.id === edge.targetId);
    if (matched) {
      return owners
        .filter(owner => owner.ranges.some(r => r.start <= matched.endLine && matched.startLine <= r.end))
        .map(owner => owner.unitId);
    }
  }

  const named = decls.filter(decl => decl.name === edge.name || decl.qualifiedName === edge.name);
  if (named.length > 0) {
    const matchedUnits = new Set<string>();
    for (const decl of named) {
      const expanded = leavesByDeclId.get(decl.id) ?? [decl];
      for (const owner of owners) {
        if (
          expanded.some(leaf => owner.leafIds.has(leaf.id))
          || owner.ranges.some(r => r.start <= decl.endLine && decl.startLine <= r.end)
        ) {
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
  slicedOwners: ReadonlyMap<string, readonly SlicedFileOwner[]>,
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
  readonly declsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>;
  readonly restrictedOwnedLeafIds?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly exceedsMessage: (sym: SkippedSymbol) => string;
  readonly problems: string[];
}): {
  readonly skippedByFile: Map<string, SkippedSymbol[]>;
  readonly skippedLeafIdsByFile: Map<string, Set<string>>;
} {
  const {
    skippedSymbols,
    allowedFiles,
    unknownFileMessage,
    skippedFiles,
    entryPoints,
    declsByFile,
    restrictedOwnedLeafIds,
    exceedsMessage,
    problems,
  } = params;
  const seenSkippedSym = new Set<string>();
  const skippedByFile = new Map<string, SkippedSymbol[]>();
  const skippedLeafIdsByFile = new Map<string, Set<string>>();
  for (const sym of skippedSymbols) {
    if (!allowedFiles.has(sym.path)) {
      problems.push(unknownFileMessage(sym.path));
      continue;
    }
    if (skippedFiles?.has(sym.path)) {
      problems.push(`Skipped symbol ${sym.symbol} in ${sym.path} references a file already skipped as a whole`);
      continue;
    }
    if (entryPoints.has(sym.path)) {
      problems.push(`Entry point symbol cannot be skipped: ${sym.path}:${sym.symbol}`);
    }
    const key = skippedSymbolKey(sym);
    if (seenSkippedSym.has(key)) {
      problems.push(`Duplicate skipped symbol: ${sym.path}:${sym.symbol}`);
      continue;
    }
    seenSkippedSym.add(key);

    const fileDecls = declsByFile.get(sym.path) ?? [];
    const resolved = resolveSymbolSelector(fileDecls, sym.symbol);
    if (!resolved.ok) {
      problems.push(formatSymbolResolutionError(sym.path, sym.symbol, resolved));
      continue;
    }
    const allowedLeaves = restrictedOwnedLeafIds?.get(sym.path);
    if (allowedLeaves && resolved.leaves.some(leaf => !allowedLeaves.has(leaf.id))) {
      problems.push(exceedsMessage(sym));
      continue;
    }
    const list = skippedByFile.get(sym.path);
    if (list) list.push(sym);
    else skippedByFile.set(sym.path, [sym]);

    let leafSet = skippedLeafIdsByFile.get(sym.path);
    if (!leafSet) {
      leafSet = new Set<string>();
      skippedLeafIdsByFile.set(sym.path, leafSet);
    }
    for (const leaf of resolved.leaves) leafSet.add(leaf.id);
  }
  return { skippedByFile, skippedLeafIdsByFile };
}

export async function validateSharedFileSymbolCoverage(params: {
  readonly units: readonly Pick<Unit, 'id' | 'sources' | 'sourceSymbols'>[];
  readonly skippedSymbols: readonly SkippedSymbol[];
  readonly source: Source;
  readonly entryPoints: ReadonlySet<string>;
  readonly allowedFiles?: ReadonlySet<string>;
  readonly skippedFiles?: ReadonlySet<string>;
  readonly restrictedOwnedLeafIds?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly effectiveTaskRangesByUnit?: ReadonlyMap<string, ReadonlyMap<string, readonly SourceRange[]>>;
  readonly problems: string[];
}): Promise<ReadonlyMap<string, readonly SourceDeclaration[]>> {
  const {
    units,
    skippedSymbols,
    source,
    entryPoints,
    allowedFiles,
    skippedFiles,
    restrictedOwnedLeafIds,
    effectiveTaskRangesByUnit,
    problems,
  } = params;
  const knownFiles = allowedFiles ?? new Set(source.files);

  const ownersByFile = new Map<string, Pick<Unit, 'id' | 'sources' | 'sourceSymbols'>[]>();
  for (const unit of units) {
    for (const file of unit.sources) {
      const list = ownersByFile.get(file);
      if (list) list.push(unit);
      else ownersByFile.set(file, [unit]);
    }
  }

  const filesNeedingCheck = new Set<string>();
  for (const sym of skippedSymbols) {
    if (knownFiles.has(sym.path)) filesNeedingCheck.add(sym.path);
  }
  for (const unit of units) {
    const unitSourceSet = new Set(unit.sources);
    for (const selection of unit.sourceSymbols ?? []) {
      if (!unitSourceSet.has(selection.path)) {
        problems.push(`Unit ${unit.id} sourceSymbols references unassigned file ${selection.path}`);
        continue;
      }
      filesNeedingCheck.add(selection.path);
    }
  }
  for (const [file, owners] of ownersByFile) {
    if (owners.length >= 2) {
      filesNeedingCheck.add(file);
      for (const owner of owners) {
        const hasSelection = owner.sourceSymbols?.some(sel => sel.path === file) ?? false;
        if (!hasSelection) {
          problems.push(`Shared file ${file} matched by multiple units requires explicit sourceSymbols on unit ${owner.id}`);
        }
      }
    }
  }
  if (restrictedOwnedLeafIds) {
    for (const file of restrictedOwnedLeafIds.keys()) filesNeedingCheck.add(file);
  }
  if (effectiveTaskRangesByUnit) {
    for (const fileMap of effectiveTaskRangesByUnit.values()) {
      for (const file of fileMap.keys()) filesNeedingCheck.add(file);
    }
  }

  const sortedFiles = [...filesNeedingCheck].sort(compareText);
  const declsByFile = sortedFiles.length
    ? await source.declarationsFor(sortedFiles)
    : new Map<string, readonly SourceDeclaration[]>();

  const { skippedLeafIdsByFile } = validateSkippedSymbolsInScope({
    skippedSymbols,
    allowedFiles: knownFiles,
    unknownFileMessage: filePath => `Unknown file in skippedSymbols: ${filePath}`,
    skippedFiles,
    entryPoints,
    declsByFile,
    restrictedOwnedLeafIds,
    exceedsMessage: sym => `Skipped symbol ${sym.symbol} in ${sym.path} exceeds parent owned sourceSymbols`,
    problems,
  });

  if (!sortedFiles.length) return declsByFile;

  for (const file of sortedFiles) {
    if (skippedFiles?.has(file)) continue;
    const fileDecls = declsByFile.get(file) ?? [];
    const allLeaves = leafDeclarations(fileDecls);
    const leafById = new Map(allLeaves.map(leaf => [leaf.id, leaf]));
    const owners = ownersByFile.get(file) ?? [];
    const restricted = restrictedOwnedLeafIds?.get(file);
    const claimedBy = new Map<string, string>();

    for (const owner of owners) {
      const explicitSelections = (owner.sourceSymbols ?? []).filter(sel => sel.path === file);
      const taskRanges = effectiveTaskRangesByUnit?.get(owner.id)?.get(file);
      const ownerLeafIds = new Set<string>();

      if (explicitSelections.length) {
        for (const selection of explicitSelections) {
          for (const selector of selection.symbols) {
            const resolved = resolveSymbolSelector(fileDecls, selector);
            if (!resolved.ok) {
              problems.push(`Unit ${owner.id}: ${formatSymbolResolutionError(file, selector, resolved)}`);
              continue;
            }
            for (const leaf of resolved.leaves) {
              if (!taskRanges?.length || rangesContainSpan(taskRanges, leaf.startLine, leaf.endLine)) {
                ownerLeafIds.add(leaf.id);
              }
            }
          }
        }
      } else if (taskRanges?.length) {
        for (const leaf of allLeaves) {
          if (rangesContainSpan(taskRanges, leaf.startLine, leaf.endLine)) {
            ownerLeafIds.add(leaf.id);
          }
        }
      } else if (owners.length === 1) {
        for (const leaf of allLeaves) {
          if (!restricted || restricted.has(leaf.id)) {
            ownerLeafIds.add(leaf.id);
          }
        }
      }

      for (const leafId of ownerLeafIds) {
        const previousOwner = claimedBy.get(leafId);
        if (previousOwner) {
          const leaf = leafById.get(leafId);
          const label = leaf ? (leaf.qualifiedName ?? leaf.name) : leafId;
          problems.push(
            `Duplicate symbol ownership for ${label} in ${file}: claimed by units ${previousOwner} and ${owner.id}`,
          );
        } else {
          claimedBy.set(leafId, owner.id);
        }
      }
    }

    const targetLeaves = restricted
      ? allLeaves.filter(leaf => restricted.has(leaf.id))
      : allLeaves;
    const skippedLeafIds = skippedLeafIdsByFile.get(file) ?? new Set<string>();

    for (const leaf of targetLeaves) {
      const isClaimed = claimedBy.has(leaf.id);
      const isSkipped = skippedLeafIds.has(leaf.id);
      const label = leaf.qualifiedName ?? leaf.name;
      if (isClaimed && isSkipped) {
        problems.push(
          `Symbol ${label} in ${file}:${leaf.startLine}-${leaf.endLine} is both mapped to a unit and listed in skippedSymbols`,
        );
      } else if (!isClaimed && !isSkipped) {
        problems.push(`Uncovered symbol ${label} (${leaf.kind}) in ${file}:${leaf.startLine}-${leaf.endLine}`);
      }
    }
  }
  return declsByFile;
}

export async function validateInboundRefsForSkips(params: {
  readonly subjectLabel: string;
  readonly otherUnits: readonly Pick<Unit, 'id' | 'sources' | 'sourceSymbols'>[];
  readonly skippedFiles: ReadonlySet<string>;
  readonly skippedSymbols: readonly SkippedSymbol[];
  readonly existingSkippedFiles: ReadonlySet<string>;
  readonly existingSkippedSymbols: readonly SkippedSymbol[];
  readonly source: Source;
  readonly problems: string[];
}): Promise<void> {
  const {
    subjectLabel,
    otherUnits,
    skippedFiles,
    skippedSymbols,
    existingSkippedFiles,
    existingSkippedSymbols,
    source,
    problems,
  } = params;
  if (!skippedFiles.size && !skippedSymbols.length) return;

  const skippedSymsByFile = groupSkippedSymbolsByFile(skippedSymbols);
  const declFiles = new Set<string>([
    ...collectSlicedFiles(otherUnits),
    ...skippedSymsByFile.keys(),
    ...existingSkippedSymbols.map(item => item.path),
  ]);
  const declsByFile = declFiles.size
    ? await source.declarationsFor([...declFiles].sort(compareText))
    : new Map<string, readonly SourceDeclaration[]>();

  const { wholeOwners, slicedOwners } = buildOwnershipIndex(otherUnits, declsByFile);
  const targetFiles = [...new Set([...skippedFiles, ...skippedSymsByFile.keys()])];
  const sameFileTargets = [...skippedSymsByFile.keys()].filter(file => wholeOwners.has(file) || slicedOwners.has(file));
  const crossEdges = await source.incidentEdgesFor(targetFiles);
  const sameFileEdges = sameFileTargets.length ? await source.sameFileEdgesFor(sameFileTargets) : [];
  const edges = sameFileEdges.length ? [...crossEdges, ...sameFileEdges] : crossEdges;

  const existingResolvedSkipped = resolveSkippedSymbolsByFile(declsByFile, existingSkippedSymbols);
  const resolvedCandidateByFile = new Map<string, Array<{ readonly sym: SkippedSymbol; readonly resolved: ResolvedSkippedFileSymbols }>>();
  for (const [file, syms] of skippedSymsByFile) {
    const fileDecls = declsByFile.get(file) ?? [];
    resolvedCandidateByFile.set(
      file,
      syms.map(sym => {
        const single = resolveSkippedSymbolsByFile(new Map([[file, fileDecls]]), [sym]).get(file)
          ?? { leafIds: new Set<string>(), ranges: [], names: new Set<string>([sym.symbol]) };
        return { sym, resolved: single };
      }),
    );
  }

  for (const edge of edges) {
    if (edgeOriginatesInSkipped(edge, existingSkippedFiles, existingResolvedSkipped)) continue;
    const fromOtherUnits = resolveEdgeSourceUnits(edge, wholeOwners, slicedOwners);
    if (!fromOtherUnits.length) continue;
    if (skippedFiles.has(edge.to)) {
      problems.push(
        `${subjectLabel} cannot skip ${edge.to}: referenced by unit ${fromOtherUnits[0]!} (${edge.name})`,
      );
    }
    const candidates = resolvedCandidateByFile.get(edge.to);
    if (candidates?.length) {
      const targetDecls = declsByFile.get(edge.to) ?? [];
      for (const { sym, resolved } of candidates) {
        if (edgeMatchesResolvedSkip(edge, resolved, targetDecls)) {
          problems.push(
            `${subjectLabel} cannot skip symbol ${sym.symbol} in ${sym.path}: referenced by unit ${fromOtherUnits[0]!}`,
          );
        }
      }
    }
  }
}

export interface CrossUnitSeamSample {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly name: string;
  readonly line: number;
}

export type CrossUnitSeamRelation = 'direct-dep' | 'transitive-dep' | 'dependency-break' | 'unacknowledged';

export interface CrossUnitSeam {
  readonly fromUnit: string;
  readonly toUnit: string;
  readonly relation: CrossUnitSeamRelation;
  readonly edgeCount: number;
  readonly topSymbols: readonly string[];
  readonly sampleEdges: readonly CrossUnitSeamSample[];
}

export interface CrossUnitSeamAnalysis {
  readonly seams: readonly CrossUnitSeam[];
  readonly referencedSkippedFiles: ReadonlyMap<string, number>;
}

function compareSampleEdge(a: CrossUnitSeamSample, b: CrossUnitSeamSample): number {
  return compareText(a.from, b.from)
    || a.line - b.line
    || compareText(a.to, b.to)
    || compareText(a.kind, b.kind)
    || compareText(a.name, b.name);
}

export async function collectCrossUnitSeams(params: {
  readonly units: readonly Pick<Unit, 'id' | 'dependsOn' | 'sources' | 'sourceSymbols'>[];
  readonly dependencyBreaks: readonly DependencyBreak[];
  readonly skippedFiles?: ReadonlySet<string>;
  readonly skippedSymbols?: readonly SkippedSymbol[];
  readonly source: Source;
  readonly preloadedDecls?: ReadonlyMap<string, readonly SourceDeclaration[]>;
  readonly maxTopSymbols?: number;
  readonly maxSampleEdges?: number;
}): Promise<CrossUnitSeamAnalysis> {
  const {
    units,
    dependencyBreaks,
    skippedFiles,
    skippedSymbols,
    source,
    preloadedDecls = new Map<string, readonly SourceDeclaration[]>(),
    maxTopSymbols = 5,
    maxSampleEdges = 5,
  } = params;

  const slicedFiles = collectSlicedFiles(units);
  const crossEdges = await source.crossFileEdges();
  const sameFileEdges = slicedFiles.length ? await source.sameFileEdgesFor(slicedFiles) : [];
  const referencedSkippedFiles = new Map<string, number>();
  if (!crossEdges.length && !sameFileEdges.length) {
    return { seams: [], referencedSkippedFiles };
  }
  const edges = sameFileEdges.length ? [...crossEdges, ...sameFileEdges] : crossEdges;

  const activeSkippedFiles = skippedFiles ?? new Set<string>();
  const activeSkippedSymbols = skippedSymbols ?? [];

  const missingDeclSet = new Set<string>();
  for (const file of slicedFiles) {
    if (!preloadedDecls.has(file)) missingDeclSet.add(file);
  }
  for (const sym of activeSkippedSymbols) {
    if (!preloadedDecls.has(sym.path)) missingDeclSet.add(sym.path);
  }
  const missingDeclFiles = [...missingDeclSet].sort(compareText);
  const extraDecls = missingDeclFiles.length
    ? await source.declarationsFor(missingDeclFiles)
    : new Map<string, readonly SourceDeclaration[]>();
  const declsByFile = new Map<string, readonly SourceDeclaration[]>([...preloadedDecls, ...extraDecls]);

  const { wholeOwners, slicedOwners } = buildOwnershipIndex(units, declsByFile);
  const resolvedSkippedByFile = resolveSkippedSymbolsByFile(declsByFile, activeSkippedSymbols);

  const directDeps = new Map(units.map(unit => [unit.id, new Set(unit.dependsOn)]));
  const ancestors = buildAncestorsMap(units);
  const breakSet = new Set(dependencyBreaks.map(item => `${item.fromUnit}->${item.toUnit}`));

  const buckets = new Map<string, {
    fromUnit: string;
    toUnit: string;
    relation: CrossUnitSeamRelation;
    count: number;
    symbols: Map<string, number>;
    earliestBySymbol: Map<string, CrossUnitSeamSample>;
  }>();

  for (const edge of edges) {
    if (edgeOriginatesInSkipped(edge, activeSkippedFiles, resolvedSkippedByFile)) continue;
    const fromUnits = resolveEdgeSourceUnits(edge, wholeOwners, slicedOwners);
    if (!fromUnits.length) continue;
    if (activeSkippedFiles.has(edge.to)) {
      referencedSkippedFiles.set(edge.to, (referencedSkippedFiles.get(edge.to) ?? 0) + 1);
      continue;
    }
    if (edgeTargetsSkipped(edge, activeSkippedFiles, resolvedSkippedByFile, declsByFile)) continue;
    const toUnits = resolveEdgeTargetUnits(edge, wholeOwners, slicedOwners, declsByFile);
    if (!toUnits.length) continue;
    const candidateSample: CrossUnitSeamSample = {
      from: edge.from,
      to: edge.to,
      kind: edge.kind,
      name: edge.name,
      line: edge.line,
    };
    for (const fromUnit of fromUnits) {
      const direct = directDeps.get(fromUnit);
      const allowedDeps = ancestors.get(fromUnit);
      for (const toUnit of toUnits) {
        if (fromUnit === toUnit) continue;
        const pairKey = `${fromUnit}->${toUnit}`;
        let bucket = buckets.get(pairKey);
        if (!bucket) {
          const relation: CrossUnitSeamRelation = direct?.has(toUnit)
            ? 'direct-dep'
            : allowedDeps?.has(toUnit)
              ? 'transitive-dep'
              : breakSet.has(pairKey)
                ? 'dependency-break'
                : 'unacknowledged';
          bucket = {
            fromUnit,
            toUnit,
            relation,
            count: 0,
            symbols: new Map(),
            earliestBySymbol: new Map(),
          };
          buckets.set(pairKey, bucket);
        }
        bucket.count += 1;
        bucket.symbols.set(edge.name, (bucket.symbols.get(edge.name) ?? 0) + 1);
        if (maxSampleEdges > 0) {
          const prior = bucket.earliestBySymbol.get(edge.name);
          if (!prior || compareSampleEdge(candidateSample, prior) < 0) {
            bucket.earliestBySymbol.set(edge.name, candidateSample);
          }
        }
      }
    }
  }

  const seams = [...buckets.values()]
    .map(bucket => {
      const rankedSymbols = [...bucket.symbols.entries()]
        .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
        .map(([name]) => name);
      const topSymbols = rankedSymbols.slice(0, maxTopSymbols);
      const sampleEdges: CrossUnitSeamSample[] = [];
      for (const symbol of rankedSymbols) {
        if (sampleEdges.length >= maxSampleEdges) break;
        const sample = bucket.earliestBySymbol.get(symbol);
        if (sample) sampleEdges.push(sample);
      }
      return {
        fromUnit: bucket.fromUnit,
        toUnit: bucket.toUnit,
        relation: bucket.relation,
        edgeCount: bucket.count,
        topSymbols,
        sampleEdges,
      };
    })
    .sort((a, b) => b.edgeCount - a.edgeCount || compareText(a.fromUnit, b.fromUnit) || compareText(a.toUnit, b.toUnit));

  return { seams, referencedSkippedFiles };
}

export async function validateCrossUnitEdges(params: {
  readonly units: readonly Pick<Unit, 'id' | 'dependsOn' | 'sources' | 'sourceSymbols'>[];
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

  const { seams } = await collectCrossUnitSeams({
    units,
    dependencyBreaks,
    skippedFiles,
    skippedSymbols,
    source,
    preloadedDecls,
    maxTopSymbols: 5,
    maxSampleEdges: 0,
  });
  const violations = seams.filter(seam => seam.relation === 'unacknowledged');
  if (violations.length > 0) {
    const entries = violations
      .slice(0, 15)
      .map(seam => `${seam.fromUnit}->${seam.toUnit} (${seam.edgeCount} refs: ${[...seam.topSymbols].sort(compareText).join(', ')})`)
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
