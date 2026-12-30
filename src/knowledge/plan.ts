import { dirname as posixDirname, matchesGlob } from 'node:path/posix';
import { planDag } from '@cadre-dev/framework/graph';
import type { Spec } from '../config.ts';
import {
  architecturePlanSchema,
  compareText,
  deduplicateSkippedSymbols,
  inScope,
  pathsOverlap,
  planSchema,
  skippedSymbolKey,
  unitTaskPlanSchema,
  type ArchitecturePlan,
  type CrossFileEdge,
  type DependencyBreak,
  type Plan,
  type PlanPatch,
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
  type UnitTaskPlan,
} from '../contracts.ts';
import { isIgnoredPath, language } from '../languages/index.ts';

const GLOB_META = /[*?[{!]/;
const CONTAINER_SYMBOL_KINDS = new Set(['class', 'interface', 'struct', 'enum', 'module', 'namespace']);
const UNCOVERED_LIST_LIMIT = 25;
const UNCOVERED_DIR_LIMIT = 20;

export interface MergePlanPatchOptions {
  readonly allFiles?: readonly string[];
  readonly fileLines?: ReadonlyMap<string, number>;
}

export interface PartitionResult {
  readonly plan: Plan;
  readonly atomicUnitIds: ReadonlySet<string>;
}

export type SymbolResolutionResult =
  | { readonly ok: true; readonly matched: SourceDeclaration; readonly leaves: readonly SourceDeclaration[] }
  | { readonly ok: false; readonly reason: 'not-found' }
  | { readonly ok: false; readonly reason: 'ambiguous'; readonly candidates: readonly SourceDeclaration[] };

interface ResolvedSkippedFileSymbols {
  readonly leafIds: ReadonlySet<string>;
  readonly ranges: readonly { readonly start: number; readonly end: number }[];
  readonly names: ReadonlySet<string>;
}

interface FileDeclarationIndex {
  readonly leaves: readonly SourceDeclaration[];
  readonly selectable: readonly SourceDeclaration[];
  readonly leavesByDeclId: ReadonlyMap<string, readonly SourceDeclaration[]>;
}

function matchesPattern(file: string, pattern: string): boolean {
  return GLOB_META.test(pattern) ? matchesGlob(file, pattern) : file === pattern;
}

function matchesPrefixGlob(file: string, prefix: string): boolean {
  return file.startsWith(prefix) && file.charCodeAt(prefix.length) !== 46 && !file.includes('/.', prefix.length);
}

function collectPatternMatches(
  allFiles: readonly string[],
  patterns: readonly string[],
  knownFileSet?: ReadonlySet<string>,
): Set<string> {
  const matched = new Set<string>();
  const prefixes: string[] = [];
  const globs: string[] = [];
  let known = knownFileSet;
  for (const pattern of patterns) {
    if (!GLOB_META.test(pattern)) {
      known ??= new Set(allFiles);
      if (known.has(pattern)) matched.add(pattern);
    } else if (pattern.endsWith('/**') && pattern.length > 3 && !GLOB_META.test(pattern.slice(0, -3))) {
      prefixes.push(`${pattern.slice(0, -3)}/`);
    } else {
      globs.push(pattern);
    }
  }
  if (prefixes.length || globs.length) {
    for (const file of allFiles) {
      if (prefixes.some(p => matchesPrefixGlob(file, p)) || globs.some(g => matchesGlob(file, g))) {
        matched.add(file);
      }
    }
  }
  return matched;
}

export function expandUnitScopes(
  allFiles: readonly string[],
  scopes: readonly SourceScope[],
  knownFileSet?: ReadonlySet<string>,
): string[] {
  const matched = new Set<string>();
  for (const scope of scopes) {
    const included = collectPatternMatches(allFiles, scope.include, knownFileSet);
    for (const file of included) {
      if (!scope.exclude.some(pattern => matchesPattern(file, pattern))) {
        matched.add(file);
      }
    }
  }
  return [...matched].sort(compareText);
}

export function expandSkippedScopes(
  allFiles: readonly string[],
  skippedScopes: readonly SkippedScope[],
  knownFileSet?: ReadonlySet<string>,
): { readonly byFile: Map<string, SkippedScope>; readonly unmatched: string[] } {
  const byFile = new Map<string, SkippedScope>();
  const unmatched: string[] = [];
  for (const item of skippedScopes) {
    const hits = collectPatternMatches(allFiles, [item.pattern], knownFileSet);
    if (!hits.size) {
      unmatched.push(item.pattern);
      continue;
    }
    for (const file of hits) {
      if (!byFile.has(file)) byFile.set(file, item);
    }
  }
  return { byFile, unmatched };
}

export function isOversizedUnit(
  budgets: Pick<Spec['budgets'], 'maxUnitFiles' | 'maxUnitLines'>,
  unit: Pick<Unit, 'id' | 'sources' | 'sourceLines'>,
  atomicUnitIds?: ReadonlySet<string>,
): boolean {
  if (atomicUnitIds?.has(unit.id) || unit.sources.length <= 1) return false;
  return unit.sources.length > budgets.maxUnitFiles || unit.sourceLines > budgets.maxUnitLines;
}

export function computeUnitSourceLines(
  sources: readonly string[],
  fileLines: ReadonlyMap<string, number>,
): number {
  let total = 0;
  for (const file of sources) total += fileLines.get(file) ?? 0;
  return total;
}

export function assertUnique(values: readonly string[], label: string, problems: string[]): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) problems.push(`Duplicate ${label}: ${value}`);
    seen.add(value);
  }
  return seen;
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

export function buildFileOwnerMap(units: readonly Pick<Unit, 'id' | 'sources'>[]): Map<string, string> {
  const ownerByFile = new Map<string, string>();
  for (const unit of units) {
    for (const file of unit.sources) ownerByFile.set(file, unit.id);
  }
  return ownerByFile;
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
    .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
    .slice(0, UNCOVERED_DIR_LIMIT)
    .map(([dir, count]) => `${dir} (${count} files)`)
    .join(', ');
  return `Uncovered source files (${uncovered.length} total): ${top}`;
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
  for (const match of [
    (decl: SourceDeclaration) => decl.id === selector,
    (decl: SourceDeclaration) => decl.qualifiedName !== undefined && decl.qualifiedName === selector,
    (decl: SourceDeclaration) => decl.name === selector,
  ]) {
    const hits = selectable.filter(match);
    if (hits.length === 1) {
      return { ok: true, matched: hits[0]!, leaves: leavesByDeclId.get(hits[0]!.id) ?? [] };
    }
    if (hits.length > 1) return { ok: false, reason: 'ambiguous', candidates: hits };
  }
  return { ok: false, reason: 'not-found' };
}

function formatSymbolResolutionError(
  file: string,
  selector: string,
  result: Extract<SymbolResolutionResult, { readonly ok: false }>,
): string {
  if (result.reason === 'not-found') return `Unknown symbol "${selector}" in ${file}`;
  const hints = result.candidates
    .map(candidate => (candidate.qualifiedName ? `${candidate.qualifiedName} (${candidate.id})` : candidate.id))
    .join(', ');
  return `Ambiguous symbol "${selector}" in ${file}; disambiguate with qualifiedName or id: ${hints}`;
}

function mergeLineSpans(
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

function rangesContainSpan(
  ranges: readonly Pick<SourceRange, 'start' | 'end'>[],
  start: number,
  end: number,
): boolean {
  return mergeLineSpans(ranges).some(span => span.start <= start && end <= span.end);
}

function resolveSkippedSymbolsByFile(
  declsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>,
  skippedSymbols: readonly SkippedSymbol[],
): Map<string, ResolvedSkippedFileSymbols> {
  const byFile = new Map<string, SkippedSymbol[]>();
  for (const sym of skippedSymbols) {
    const list = byFile.get(sym.path);
    if (list) list.push(sym);
    else byFile.set(sym.path, [sym]);
  }
  const result = new Map<string, ResolvedSkippedFileSymbols>();
  for (const [file, items] of byFile) {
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
    result.set(file, { leafIds, ranges: mergeLineSpans(rawSpans), names });
  }
  return result;
}

function edgeOriginatesInSkipped(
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
    if (targetLeaves?.length) return targetLeaves.every(leaf => resolved.leafIds.has(leaf.id));
    if (targetDecls.some(decl => decl.id === edge.targetId)) return false;
  }
  return resolved.names.has(edge.name);
}

export function validateUnitGraphStructure(
  units: readonly Pick<Unit, 'id' | 'root' | 'dependsOn'>[],
  problems: string[],
  label = 'Units',
): void {
  assertUnique(units.map(unit => unit.id), 'unit ID', problems);
  const roots: string[] = [];
  for (const unit of units) {
    if (roots.some(other => pathsOverlap(unit.root, other))) {
      problems.push(`Overlapping unit root: ${unit.root}`);
    }
    roots.push(unit.root);
    assertUnique(unit.dependsOn, `dependency in unit ${unit.id}`, problems);
  }
  try {
    planDag({ nodes: units, label });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
}

export function validateWholeFileCoverage(params: {
  readonly units: readonly Pick<Unit, 'id' | 'sources'>[];
  readonly candidateFiles: readonly string[];
  readonly skippedFiles: ReadonlySet<string>;
  readonly problems: string[];
  readonly uncoveredPrefix?: string;
}): void {
  const { units, candidateFiles, skippedFiles, problems, uncoveredPrefix } = params;
  const knownFiles = new Set(candidateFiles);
  const ownerByFile = new Map<string, string>();
  for (const unit of units) {
    for (const file of unit.sources) {
      if (!knownFiles.has(file)) {
        problems.push(`Unknown source in unit ${unit.id}: ${file}`);
        continue;
      }
      if (skippedFiles.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to unit ${unit.id}`);
        continue;
      }
      const previousOwner = ownerByFile.get(file);
      if (previousOwner) {
        problems.push(`Source ${file} is assigned to multiple units: ${previousOwner} and ${unit.id}`);
        continue;
      }
      ownerByFile.set(file, unit.id);
    }
  }
  const uncovered = candidateFiles.filter(file => !ownerByFile.has(file) && !skippedFiles.has(file));
  if (uncovered.length) {
    const summary = rollupUncoveredFiles(uncovered);
    problems.push(uncoveredPrefix ? `${uncoveredPrefix} left ${summary}` : summary);
  }
}

function validateSkippedSymbolsInScope(params: {
  readonly skippedSymbols: readonly SkippedSymbol[];
  readonly allowedFiles: ReadonlySet<string>;
  readonly unknownFileMessage: (path: string) => string;
  readonly skippedFiles?: ReadonlySet<string>;
  readonly entryPoints: ReadonlySet<string>;
  readonly declsByFile: ReadonlyMap<string, readonly SourceDeclaration[]>;
  readonly problems: string[];
}): {
  readonly skippedByFile: Map<string, SkippedSymbol[]>;
  readonly skippedLeafIdsByFile: Map<string, Set<string>>;
} {
  const { skippedSymbols, allowedFiles, unknownFileMessage, skippedFiles, entryPoints, declsByFile, problems } = params;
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

    const resolved = resolveSymbolSelector(declsByFile.get(sym.path) ?? [], sym.symbol);
    if (!resolved.ok) {
      problems.push(formatSymbolResolutionError(sym.path, sym.symbol, resolved));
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

export async function validateInboundRefsForSkips(params: {
  readonly subjectLabel: string;
  readonly otherUnits: readonly Pick<Unit, 'id' | 'sources'>[];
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

  const ownerByFile = buildFileOwnerMap(otherUnits);
  const skippedSymsByFile = new Map<string, SkippedSymbol[]>();
  for (const sym of skippedSymbols) {
    const list = skippedSymsByFile.get(sym.path);
    if (list) list.push(sym);
    else skippedSymsByFile.set(sym.path, [sym]);
  }
  const declFiles = new Set<string>([
    ...skippedSymsByFile.keys(),
    ...existingSkippedSymbols.map(item => item.path),
  ]);
  const declsByFile = declFiles.size
    ? await source.declarationsFor([...declFiles].sort(compareText))
    : new Map<string, readonly SourceDeclaration[]>();

  const targetFiles = [...new Set([...skippedFiles, ...skippedSymsByFile.keys()])];
  const edges = await source.incidentEdgesFor(targetFiles);
  const existingResolvedSkipped = resolveSkippedSymbolsByFile(declsByFile, existingSkippedSymbols);

  const resolvedCandidateByFile = new Map<string, Array<{ readonly sym: SkippedSymbol; readonly resolved: ResolvedSkippedFileSymbols }>>();
  for (const [file, syms] of skippedSymsByFile) {
    const fileDecls = declsByFile.get(file) ?? [];
    resolvedCandidateByFile.set(
      file,
      syms.map(sym => ({
        sym,
        resolved: resolveSkippedSymbolsByFile(new Map([[file, fileDecls]]), [sym]).get(file)
          ?? { leafIds: new Set<string>(), ranges: [], names: new Set<string>([sym.symbol]) },
      })),
    );
  }

  for (const edge of edges) {
    if (edgeOriginatesInSkipped(edge, existingSkippedFiles, existingResolvedSkipped)) continue;
    const fromUnit = ownerByFile.get(edge.from);
    if (!fromUnit) continue;
    if (skippedFiles.has(edge.to)) {
      problems.push(`${subjectLabel} cannot skip ${edge.to}: referenced by unit ${fromUnit} (${edge.name})`);
    }
    const candidates = resolvedCandidateByFile.get(edge.to);
    if (candidates?.length) {
      const targetDecls = declsByFile.get(edge.to) ?? [];
      for (const { sym, resolved } of candidates) {
        if (edgeMatchesResolvedSkip(edge, resolved, targetDecls)) {
          problems.push(`${subjectLabel} cannot skip symbol ${sym.symbol} in ${sym.path}: referenced by unit ${fromUnit}`);
        }
      }
    }
  }
}

async function validateCrossUnitEdges(params: {
  readonly units: readonly Pick<Unit, 'id' | 'dependsOn' | 'sources'>[];
  readonly dependencyBreaks: readonly DependencyBreak[];
  readonly skippedFiles: ReadonlySet<string>;
  readonly skippedSymbols: readonly SkippedSymbol[];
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

  const fileEdges = await source.fileGraph();
  if (!fileEdges.length) return;

  const ownerByFile = buildFileOwnerMap(units);
  const ancestors = buildAncestorsMap(units);
  const skippedSymFiles = new Set(skippedSymbols.map(sym => sym.path));

  const violations = new Map<string, number>();
  const symbolCheckPairs: Array<{ readonly from: string; readonly to: string; readonly pairKey: string }> = [];
  const filesNeedingIncidentEdges = new Set<string>();

  for (const edge of fileEdges) {
    if (skippedFiles.has(edge.from) || skippedFiles.has(edge.to)) continue;
    const fromUnit = ownerByFile.get(edge.from);
    const toUnit = ownerByFile.get(edge.to);
    if (!fromUnit || !toUnit || fromUnit === toUnit) continue;
    if (ancestors.get(fromUnit)?.has(toUnit)) continue;
    const pairKey = `${fromUnit}->${toUnit}`;
    if (breakSet.has(pairKey)) continue;
    if (skippedSymFiles.has(edge.from) || skippedSymFiles.has(edge.to)) {
      symbolCheckPairs.push({ from: edge.from, to: edge.to, pairKey });
      filesNeedingIncidentEdges.add(skippedSymFiles.has(edge.from) ? edge.from : edge.to);
    } else {
      violations.set(pairKey, (violations.get(pairKey) ?? 0) + edge.weight);
    }
  }

  if (symbolCheckPairs.length) {
    const missingDeclFiles = [...skippedSymFiles].filter(file => !preloadedDecls.has(file));
    const extraDecls = missingDeclFiles.length
      ? await source.declarationsFor(missingDeclFiles.sort(compareText))
      : new Map<string, readonly SourceDeclaration[]>();
    const declsByFile = new Map<string, readonly SourceDeclaration[]>([...preloadedDecls, ...extraDecls]);
    const resolvedSkippedByFile = resolveSkippedSymbolsByFile(declsByFile, skippedSymbols);
    const pairLookup = new Map(symbolCheckPairs.map(item => [`${item.from}\0${item.to}`, item.pairKey]));
    const incident = await source.incidentEdgesFor([...filesNeedingIncidentEdges].sort(compareText));
    for (const edge of incident) {
      const pairKey = pairLookup.get(`${edge.from}\0${edge.to}`);
      if (!pairKey) continue;
      if (edgeOriginatesInSkipped(edge, skippedFiles, resolvedSkippedByFile)) continue;
      const targetSkipped = resolvedSkippedByFile.get(edge.to);
      if (targetSkipped && edgeMatchesResolvedSkip(edge, targetSkipped, declsByFile.get(edge.to) ?? [])) continue;
      violations.set(pairKey, (violations.get(pairKey) ?? 0) + 1);
    }
  }

  if (violations.size > 0) {
    const entries = [...violations.entries()]
      .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
      .slice(0, 15)
      .map(([pair, count]) => `${pair} (${count} refs)`)
      .join('; ');
    problems.push(`Unacknowledged cross-unit Lore edges not covered by unit.dependsOn or dependencyBreaks: ${entries}`);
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

export function materializeUnitFromPartition(
  spec: Spec,
  source: Source,
  partition: Pick<UnitPartition, 'id' | 'root' | 'packageName' | 'contract' | 'dependsOn' | 'sourceScopes' | 'atomicReason' | 'tasks'>,
  candidateFiles: readonly string[],
  problems: string[],
  knownFileSet?: ReadonlySet<string>,
): { readonly unit: Unit; readonly atomic: boolean } {
  const sources = expandUnitScopes(candidateFiles, partition.sourceScopes, knownFileSet);
  if (!sources.length) {
    problems.push(`Unit ${partition.id} sourceScopes matched zero source files`);
  }
  const sourceLines = computeUnitSourceLines(sources, source.lines);
  const atomic = Boolean(partition.atomicReason);
  const atomicSet = atomic ? new Set([partition.id]) : undefined;
  const unit: Unit = {
    id: partition.id,
    root: partition.root,
    contract: partition.contract,
    dependsOn: [...partition.dependsOn],
    ...(partition.packageName ? { packageName: partition.packageName } : {}),
    sources,
    sourceLines,
    tasks: partition.tasks ? [...partition.tasks] : [],
  };
  if (unit.tasks.length && isOversizedUnit(spec.budgets, unit, atomicSet)) {
    problems.push(
      `Oversized unit ${partition.id} (${sources.length} files, ${sourceLines} lines) cannot include inline tasks; omit tasks to split first`,
    );
  }
  return { unit, atomic };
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
    if (existingIds.has(taskId)) problems.push(`Duplicate work ID: ${taskId}`);
  }

  checkUnitTaskDagAndPaths(spec, unit, parsed.tasks, problems);

  const unitSourceSet = new Set(unit.sources);
  const otherUnits = plan.units.filter(candidate => candidate.id !== unit.id);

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
    skippedFiles.add(skipped.path);
  }

  const filesNeedingDecls = new Set<string>();
  for (const sym of parsed.skippedSymbols) {
    if (unitSourceSet.has(sym.path)) filesNeedingDecls.add(sym.path);
  }
  for (const task of parsed.tasks) {
    for (const range of task.ranges ?? []) {
      if (unitSourceSet.has(range.path)) filesNeedingDecls.add(range.path);
    }
  }
  const declsByFile = filesNeedingDecls.size
    ? await source.declarationsFor([...filesNeedingDecls].sort(compareText))
    : new Map<string, readonly SourceDeclaration[]>();

  const { skippedByFile: skippedSymsByFile, skippedLeafIdsByFile } = validateSkippedSymbolsInScope({
    skippedSymbols: parsed.skippedSymbols,
    allowedFiles: unitSourceSet,
    unknownFileMessage: filePath => `Skipped symbol file ${filePath} is not owned by unit ${unit.id}`,
    skippedFiles,
    entryPoints,
    declsByFile,
    problems,
  });

  const assignedFiles = new Set<string>();
  const taskRangesByFile = new Map<string, SourceRange[]>();
  const filesNeedingSymbolCheck = new Set<string>(skippedSymsByFile.keys());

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
      const list = localRangesByFile.get(range.path);
      if (list) list.push(range);
      else localRangesByFile.set(range.path, [range]);
      filesNeedingSymbolCheck.add(range.path);
    }

    for (const file of task.sources) {
      if (!unitSourceSet.has(file)) {
        problems.push(`Task ${task.id} references source ${file} not owned by unit ${unit.id}`);
        continue;
      }
      if (skippedFiles.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to task ${task.id}`);
        continue;
      }
      assignedFiles.add(file);
      const localRanges = localRangesByFile.get(file);
      if (localRanges?.length) {
        const list = taskRangesByFile.get(file) ?? [];
        for (const r of localRanges) list.push(r);
        taskRangesByFile.set(file, list);
      } else {
        const lineCount = source.lines.get(file) ?? 1;
        const list = taskRangesByFile.get(file) ?? [];
        list.push({ path: file, start: 1, end: Math.max(1, lineCount) });
        taskRangesByFile.set(file, list);
      }
    }
  }

  const uncovered = unit.sources.filter(file => !assignedFiles.has(file) && !skippedFiles.has(file));
  if (uncovered.length) {
    problems.push(`Unit ${unit.id} tasks left ${rollupUncoveredFiles(uncovered)}`);
  }

  await validateInboundRefsForSkips({
    subjectLabel: `Unit ${unit.id}`,
    otherUnits,
    skippedFiles,
    skippedSymbols: parsed.skippedSymbols,
    existingSkippedFiles: new Set(plan.skippedSources.map(item => item.path)),
    existingSkippedSymbols: plan.skippedSymbols,
    source,
    problems,
  });

  const checkableFiles = [...filesNeedingSymbolCheck].filter(file => unitSourceSet.has(file) && !skippedFiles.has(file));
  if (checkableFiles.length) {
    const missingDecls = checkableFiles.filter(file => !declsByFile.has(file));
    const extra = missingDecls.length
      ? await source.declarationsFor(missingDecls.sort(compareText))
      : new Map<string, readonly SourceDeclaration[]>();
    const fullDecls = extra.size ? new Map([...declsByFile, ...extra]) : declsByFile;
    for (const file of checkableFiles) {
      const targetLeaves = leafDeclarations(fullDecls.get(file) ?? []);
      const coveredRanges = taskRangesByFile.get(file) ?? [];
      const skippedIds = skippedLeafIdsByFile.get(file) ?? new Set<string>();
      for (const leaf of targetLeaves) {
        const covered = rangesContainSpan(coveredRanges, leaf.startLine, leaf.endLine);
        const skipped = skippedIds.has(leaf.id);
        const label = leaf.qualifiedName ?? leaf.name;
        if (covered && skipped) {
          problems.push(`Symbol ${label} in ${file}:${leaf.startLine}-${leaf.endLine} is both covered by tasks and listed in skippedSymbols`);
        } else if (!covered && !skipped) {
          problems.push(`Unit ${unit.id} tasks do not cover symbol ${label} (${leaf.kind}) in ${file}:${leaf.startLine}-${leaf.endLine}`);
        }
      }
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return parsed;
}

export async function validatePlanCore(
  spec: Spec,
  source: Source,
  plan: Plan,
  problems: string[],
): Promise<void> {
  const entryPoints = new Set(spec.source.entryPoints);
  const knownFiles = new Set(source.files);

  validateUnitGraphStructure(plan.units, problems);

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

  validateWholeFileCoverage({
    units: plan.units,
    candidateFiles: source.files,
    skippedFiles,
    problems,
  });

  const skippedSymFiles = [...new Set(plan.skippedSymbols.map(s => s.path).filter(f => knownFiles.has(f)))].sort(compareText);
  const preloadedDecls = skippedSymFiles.length
    ? await source.declarationsFor(skippedSymFiles)
    : new Map<string, readonly SourceDeclaration[]>();

  validateSkippedSymbolsInScope({
    skippedSymbols: plan.skippedSymbols,
    allowedFiles: knownFiles,
    unknownFileMessage: filePath => `Unknown file in skippedSymbols: ${filePath}`,
    skippedFiles,
    entryPoints,
    declsByFile: preloadedDecls,
    problems,
  });

  if (!problems.length) {
    await validateCrossUnitEdges({
      units: plan.units,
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
      const unitSourceSet = new Set(unit.sources);
      const unitSkippedSymbols = plan.skippedSymbols.filter(s => unitSourceSet.has(s.path));
      try {
        await validateUnitTasks(spec, source, plan, unit, {
          tasks: unit.tasks,
          skippedSources: [],
          skippedSymbols: unitSkippedSymbols,
        });
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }
  }
}

export async function validateUnitPartition(
  spec: Spec,
  source: Source,
  input: ArchitecturePlan,
): Promise<PartitionResult> {
  const parsed = architecturePlanSchema.parse(input);
  const problems: string[] = [];
  const allFileSet = new Set(source.files);
  const atomicUnitIds = new Set<string>();

  const units = parsed.units.map(partition => {
    const { unit, atomic } = materializeUnitFromPartition(spec, source, partition, source.files, problems, allFileSet);
    if (atomic) atomicUnitIds.add(unit.id);
    return unit;
  });

  const { byFile: skippedByFile, unmatched } = expandSkippedScopes(source.files, parsed.skippedScopes, allFileSet);
  for (const pattern of unmatched) {
    problems.push(`Skipped scope matched zero source files: ${pattern}`);
  }

  const skippedSources: SkippedSource[] = [...skippedByFile.entries()]
    .map(([file, scope]) => ({ path: file, reason: scope.reason }))
    .sort((a, b) => compareText(a.path, b.path));

  const plan: Plan = {
    architecture: parsed.architecture,
    units,
    skippedSources,
    skippedSymbols: [...parsed.skippedSymbols],
    dependencyBreaks: [...parsed.dependencyBreaks],
  };

  await validatePlanCore(spec, source, plan, problems);
  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return { plan, atomicUnitIds };
}

export async function validate(spec: Spec, source: Source, input: Plan): Promise<Plan> {
  const parsed = planSchema.parse(input);
  const normalizedUnits = parsed.units.map(unit => {
    const sources = unit.sources.length
      ? [...new Set(unit.sources)].sort(compareText)
      : [...new Set(unit.tasks.flatMap(t => t.sources))].sort(compareText);
    const sourceLines = unit.sourceLines > 0
      ? unit.sourceLines
      : computeUnitSourceLines(sources, source.lines);
    return { ...unit, sources, sourceLines };
  });
  const plan: Plan = {
    architecture: parsed.architecture,
    units: normalizedUnits,
    skippedSources: parsed.skippedSources,
    skippedSymbols: parsed.skippedSymbols,
    dependencyBreaks: parsed.dependencyBreaks,
  };
  const problems: string[] = [];
  await validatePlanCore(spec, source, plan, problems);
  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return plan;
}

function dependencyBreakKey(item: Pick<DependencyBreak, 'fromUnit' | 'toUnit'>): string {
  return `${item.fromUnit}->${item.toUnit}`;
}

export function mergePlanPatch(current: Plan, patch: PlanPatch, options?: MergePlanPatchOptions): Plan {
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
  for (const replacement of patch.units) {
    const index = next.units.findIndex(unit => unit.id === replacement.id);
    const prev = index >= 0 ? next.units[index] : undefined;
    let sources: string[];
    if (replacement.sourceScopes?.length) {
      if (!options?.allFiles) {
        throw new Error(`Unit ${replacement.id} uses sourceScopes but source file list was not provided`);
      }
      const expanded = expandUnitScopes(options.allFiles, replacement.sourceScopes);
      if (!expanded.length) {
        throw new Error(`Unit ${replacement.id} sourceScopes matched zero source files`);
      }
      sources = replacement.sources?.length
        ? [...new Set([...expanded, ...replacement.sources])].sort(compareText)
        : expanded;
    } else if (replacement.sources?.length) {
      sources = [...new Set(replacement.sources)].sort(compareText);
    } else if (replacement.tasks.length) {
      sources = [...new Set(replacement.tasks.flatMap(t => t.sources))].sort(compareText);
    } else if (prev) {
      sources = [...prev.sources];
    } else {
      sources = [];
    }

    const sourceLines = options?.fileLines
      ? computeUnitSourceLines(sources, options.fileLines)
      : (prev?.sourceLines ?? 0);
    const normalized: Unit = {
      id: replacement.id,
      root: replacement.root,
      contract: replacement.contract,
      dependsOn: [...replacement.dependsOn],
      tasks: structuredClone(replacement.tasks),
      ...(replacement.packageName ? { packageName: replacement.packageName } : {}),
      sources,
      sourceLines,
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
  for (const removedPath of removedSkipped) skippedByPath.delete(removedPath);
  for (const item of patch.skippedSources) skippedByPath.set(item.path, item);
  next.skippedSources = [...skippedByPath.values()].sort((a, b) => compareText(a.path, b.path));

  const skippedSymByKey = new Map(next.skippedSymbols.map(item => [skippedSymbolKey(item), item]));
  const removedSymKeys = new Set<string>();
  for (const target of patch.removeSkippedSymbols) {
    const key = skippedSymbolKey(target);
    if (!skippedSymByKey.has(key)) {
      throw new Error(`Cannot remove unknown skipped symbol: ${target.path}:${target.symbol}`);
    }
    removedSymKeys.add(key);
  }
  for (const item of patch.skippedSymbols) {
    if (removedSymKeys.has(skippedSymbolKey(item))) {
      throw new Error(`Skipped symbol cannot be both removed and updated: ${item.path}:${item.symbol}`);
    }
  }
  for (const key of removedSymKeys) skippedSymByKey.delete(key);
  for (const item of patch.skippedSymbols) skippedSymByKey.set(skippedSymbolKey(item), item);
  next.skippedSymbols = deduplicateSkippedSymbols([...skippedSymByKey.values()]);

  const breakByKey = new Map(next.dependencyBreaks.map(item => [dependencyBreakKey(item), item]));
  const removedBreakKeys = new Set<string>();
  for (const target of patch.removeDependencyBreaks) {
    const key = dependencyBreakKey(target);
    if (!breakByKey.has(key)) {
      throw new Error(`Cannot remove unknown dependencyBreak: ${key}`);
    }
    removedBreakKeys.add(key);
  }
  for (const item of patch.dependencyBreaks) {
    if (removedBreakKeys.has(dependencyBreakKey(item))) {
      throw new Error(`Dependency break cannot be both removed and updated: ${dependencyBreakKey(item)}`);
    }
  }
  for (const key of removedBreakKeys) breakByKey.delete(key);
  if (removed.size) {
    for (const [key, item] of breakByKey) {
      if (removed.has(item.fromUnit) || removed.has(item.toUnit)) breakByKey.delete(key);
    }
  }
  for (const item of patch.dependencyBreaks) breakByKey.set(dependencyBreakKey(item), item);
  next.dependencyBreaks = [...breakByKey.values()].sort((a, b) =>
    compareText(a.fromUnit, b.fromUnit) || compareText(a.toUnit, b.toUnit),
  );

  return next;
}
