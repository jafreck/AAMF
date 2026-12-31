import { dirname as posixDirname, matchesGlob } from 'node:path/posix';
import { planDag } from '@cadre-dev/framework/graph';
import { CommunityNotFoundError } from '@jafreck/lore';
import { z } from 'zod';
import type { Spec } from '../config.ts';
import {
  countScopedLines,
  deriveUnitScopeFromTasks,
  findOverlappingPaths,
  inScope,
  isGlobPath,
  lineRangeCoveredBy,
  lineRangesOverlap,
  mergeLineRanges,
  pathsOverlap,
  planSchema,
  skippedSourceSchema,
  sumLineRanges,
  taskSchema,
  type LineRange,
  type Plan,
  type PlanPatch,
  type SkippedSource,
  type Source,
  type SourceRange,
  type Task,
  type Unit,
} from '../contracts.ts';
import { isIgnoredPath, language } from '../languages/index.ts';

export interface Evidence {
  readonly lines: ReadonlyMap<string, number>;
}

export interface ValidateOptions {
  readonly lockedUnitIds?: ReadonlySet<string>;
}

export interface ResolvedUnitScope {
  readonly unit: Unit;
  readonly hasExplicitScope: boolean;
  readonly wholeFiles: Set<string>;
  readonly partialRanges: Map<string, LineRange[]>;
  readonly ownedFiles: string[];
  readonly ownedRanges: SourceRange[];
  readonly sourceLines: number;
}

export function expandPattern(
  pattern: string,
  allFiles: readonly string[],
  knownFiles: ReadonlySet<string>,
  label: string,
  problems: string[],
): string[] {
  if (knownFiles.has(pattern)) return [pattern];
  if (!isGlobPath(pattern)) {
    problems.push(`Unknown ${label}: ${pattern}`);
    return [];
  }
  const matches = allFiles.filter(file => matchesGlob(file, pattern));
  if (!matches.length) {
    problems.push(`${label} glob matched zero files: ${pattern}`);
  }
  return matches;
}

function expandSkippedSources(
  entries: readonly SkippedSource[],
  allFiles: readonly string[],
  knownFiles: ReadonlySet<string>,
): { readonly expanded: Map<string, SkippedSource>; readonly problems: string[] } {
  const expanded = new Map<string, SkippedSource>();
  const problems: string[] = [];
  const exactEntries: SkippedSource[] = [];
  const globEntries: SkippedSource[] = [];
  for (const entry of entries) {
    if (knownFiles.has(entry.path) || !isGlobPath(entry.path)) exactEntries.push(entry);
    else globEntries.push(entry);
  }
  for (const entry of exactEntries) {
    if (!knownFiles.has(entry.path)) {
      problems.push(`Unknown skipped source: ${entry.path}`);
      continue;
    }
    if (expanded.has(entry.path)) {
      problems.push(`Duplicate skipped source: ${entry.path}`);
      continue;
    }
    expanded.set(entry.path, { path: entry.path, reason: entry.reason });
  }
  for (const entry of globEntries) {
    const matches = allFiles.filter(file => matchesGlob(file, entry.path));
    if (!matches.length) {
      problems.push(`Skipped source glob matched zero files: ${entry.path}`);
      continue;
    }
    for (const file of matches) {
      if (!expanded.has(file)) {
        expanded.set(file, { path: file, reason: entry.reason });
      }
    }
  }
  return { expanded, problems };
}

function checkSkippedSources(
  spec: Spec,
  source: Source,
  skippedFiles: ReadonlySet<string>,
  problems: string[],
): void {
  if (!skippedFiles.size) return;
  for (const file of skippedFiles) {
    if (spec.source.entryPoints.includes(file)) {
      problems.push(`Entry point cannot be skipped: ${file}`);
    }
  }
  for (const edge of source.fileGraph()) {
    if (skippedFiles.has(edge.targetFile) && !skippedFiles.has(edge.sourceFile)) {
      problems.push(`Cannot skip ${edge.targetFile}: referenced by non-skipped source ${edge.sourceFile}`);
    }
  }
}

export function assertUnique(values: readonly string[], label: string, problems: string[]): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) problems.push(`Duplicate ${label}: ${value}`);
    seen.add(value);
  }
  return seen;
}

export function checkTaskDagAndPaths(
  spec: Spec,
  unitId: string,
  unitRoot: string,
  tasks: readonly Task[],
  problems: string[],
  languageId = spec.target.language,
): void {
  if (!tasks.length) return;
  let dag: ReturnType<typeof planDag>;
  try {
    dag = planDag({ nodes: tasks, label: `Tasks in ${unitId}` });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
    return;
  }
  const adapter = language(spec, languageId);
  const deliverablePaths = spec.source.assets
    .filter(asset => asset.role === 'deliverable' && asset.targetPath)
    .map(asset => asset.targetPath!);
  const seenTasks: Task[] = [];
  for (const task of tasks) {
    assertUnique(task.paths, `path in task ${task.id}`, problems);
    assertUnique(task.dependsOn, `dependency in task ${task.id}`, problems);
    assertUnique(task.sources, `source in task ${task.id}`, problems);
    for (const file of task.paths) {
      if (!inScope([unitRoot], file)) {
        problems.push(`Task ${task.id} path ${file} is outside unit root ${unitRoot}`);
      }
      if (isIgnoredPath(adapter, file)) {
        problems.push(`Task ${task.id} targets ignored build artifact path: ${file}`);
      }
      if (deliverablePaths.some(asset => pathsOverlap(file, asset))) {
        problems.push(`Task ${task.id} path ${file} overlaps deliverable asset`);
      }
    }
    for (const prior of seenTasks) {
      const overlaps = task.paths.some(file => prior.paths.some(other => pathsOverlap(file, other)));
      if (!overlaps) continue;
      const ordered = dag.nodes.get(prior.id)!.downstreamIds.includes(task.id)
        || dag.nodes.get(task.id)!.downstreamIds.includes(prior.id);
      if (!ordered) {
        problems.push(`Concurrent tasks ${prior.id} and ${task.id} have overlapping paths; add dependsOn or split paths`);
      }
    }
    seenTasks.push(task);
  }
}

function lineCountFor(source: Source, evidence: Evidence | undefined, file: string): number | undefined {
  return evidence?.lines.get(file) ?? source.lines.get(file);
}

function checkWholeFileCoverage(
  source: Source,
  evidence: Evidence | undefined,
  file: string,
  union: readonly LineRange[],
  messages: {
    readonly onUncoveredSymbol: (name: string, start: number, end: number) => string;
    readonly onIncompleteLines: (totalLines: number) => string;
  },
  problems: string[],
): void {
  const decls = source.unitGraph([file], undefined, {
    maxDeclarationBytes: Number.POSITIVE_INFINITY,
    includeEdges: false,
  }).files[0]?.declarations;
  if (decls?.length) {
    for (const decl of decls) {
      if (!lineRangeCoveredBy({ start: decl.startLine, end: decl.endLine }, union)) {
        problems.push(messages.onUncoveredSymbol(decl.name, decl.startLine, decl.endLine));
      }
    }
    return;
  }
  const totalLines = lineCountFor(source, evidence, file);
  if (totalLines !== undefined && totalLines > 0 && !lineRangeCoveredBy({ start: 1, end: totalLines }, union)) {
    problems.push(messages.onIncompleteLines(totalLines));
  }
}

export function resolveUnitScope(
  unit: Unit,
  source: Source,
  knownFiles: ReadonlySet<string>,
  evidence: Evidence | undefined,
  problems: string[],
): ResolvedUnitScope {
  let wholeFiles = new Set<string>();
  let partialRanges = new Map<string, LineRange[]>();
  const addPartial = (file: string, ranges: readonly LineRange[]) => {
    partialRanges.set(file, mergeLineRanges([...(partialRanges.get(file) ?? []), ...ranges]));
  };

  const hasExplicitScope = Boolean(
    unit.clusters?.length || unit.sources?.length || unit.ranges?.length,
  );

  if (hasExplicitScope) {
    for (const clusterId of unit.clusters ?? []) {
      try {
        const resolved = source.resolveCommunity(clusterId, { includeSymbols: false });
        for (const file of resolved.wholeFiles) {
          if (knownFiles.has(file)) {
            wholeFiles.add(file);
            partialRanges.delete(file);
          }
        }
        for (const partial of resolved.partialFiles) {
          if (!knownFiles.has(partial.filePath) || wholeFiles.has(partial.filePath)) continue;
          addPartial(partial.filePath, partial.ranges);
        }
      } catch (error) {
        if (error instanceof CommunityNotFoundError) {
          problems.push(`Unknown cluster ${clusterId} in unit ${unit.id}`);
        } else {
          throw error;
        }
      }
    }

    for (const pattern of unit.sources ?? []) {
      const matched = expandPattern(pattern, source.files, knownFiles, `source in unit ${unit.id}`, problems);
      for (const file of matched) {
        wholeFiles.add(file);
        partialRanges.delete(file);
      }
    }

    if (unit.ranges?.length) {
      const rangesByFile = new Map<string, LineRange[]>();
      for (const range of unit.ranges) {
        if (!knownFiles.has(range.path)) {
          problems.push(`Unknown source in range of unit ${unit.id}: ${range.path}`);
          continue;
        }
        const total = lineCountFor(source, evidence, range.path);
        if (total !== undefined && range.end > total) {
          problems.push(`Range in unit ${unit.id} exceeds line count (${total}) of ${range.path}`);
        }
        const list = rangesByFile.get(range.path) ?? [];
        list.push({ start: range.start, end: range.end });
        rangesByFile.set(range.path, list);
      }
      for (const [file, list] of rangesByFile) {
        if (wholeFiles.has(file)) {
          wholeFiles.delete(file);
          partialRanges.set(file, mergeLineRanges(list));
        } else {
          addPartial(file, list);
        }
      }
    }

    for (const pattern of unit.excludeSources ?? []) {
      const excluded = expandPattern(pattern, source.files, knownFiles, `excludeSources in unit ${unit.id}`, problems);
      for (const file of excluded) {
        wholeFiles.delete(file);
        partialRanges.delete(file);
      }
    }
  } else {
    if (unit.excludeSources?.length) {
      problems.push(`Unit ${unit.id} specifies excludeSources without clusters, sources, or ranges`);
    }
    const derived = deriveUnitScopeFromTasks(unit.tasks, knownFiles);
    wholeFiles = derived.wholeFiles;
    partialRanges = derived.partialRanges;
  }

  const ownedFiles = [...new Set([...wholeFiles, ...partialRanges.keys()])].sort();
  const ownedRanges: SourceRange[] = [];
  let sourceLines = 0;
  for (const file of ownedFiles) {
    if (wholeFiles.has(file)) {
      sourceLines += lineCountFor(source, evidence, file) ?? 0;
    } else {
      const merged = partialRanges.get(file) ?? [];
      sourceLines += sumLineRanges(merged);
      for (const interval of merged) {
        ownedRanges.push({ path: file, start: interval.start, end: interval.end });
      }
    }
  }

  if (!ownedFiles.length) {
    problems.push(`Unit ${unit.id} owns no source files`);
  }

  return { unit, hasExplicitScope, wholeFiles, partialRanges, ownedFiles, ownedRanges, sourceLines };
}

function summarizeOversizedUnit(scope: ResolvedUnitScope, source: Source, evidence: Evidence | undefined): string {
  const byDir = new Map<string, { files: number; lines: number }>();
  for (const file of scope.ownedFiles) {
    const dir = posixDirname(file);
    const entry = byDir.get(dir) ?? { files: 0, lines: 0 };
    entry.files += 1;
    entry.lines += scope.wholeFiles.has(file)
      ? (lineCountFor(source, evidence, file) ?? 0)
      : sumLineRanges(scope.partialRanges.get(file) ?? []);
    byDir.set(dir, entry);
  }
  const topDirs = [...byDir.entries()]
    .sort((a, b) => b[1].lines - a[1].lines || b[1].files - a[1].files || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([dir, stat]) => `${dir} (${stat.files} files, ${stat.lines} lines)`)
    .join(', ');
  return topDirs ? `Top directories: ${topDirs}` : '';
}

function validateTasksAgainstUnitScope(
  scope: ResolvedUnitScope,
  source: Source,
  knownFiles: ReadonlySet<string>,
  skippedFiles: ReadonlySet<string>,
  evidence: Evidence | undefined,
  tasks: readonly Task[],
  problems: string[],
): void {
  const ownedWhole = scope.wholeFiles;
  const ownedPartial = scope.partialRanges;
  const ownedSet = new Set(scope.ownedFiles);
  const coveredWhole = new Set<string>();
  const coveredWholePartial = new Map<string, LineRange[]>();
  const coveredPartial = new Map<string, LineRange[]>();

  for (const task of tasks) {
    const taskSources = new Set(task.sources);
    const taskRangesByFile = new Map<string, LineRange[]>();
    for (const range of task.ranges ?? []) {
      if (!taskSources.has(range.path)) {
        problems.push(`Range in task ${task.id} references unassigned source ${range.path}`);
        continue;
      }
      const total = lineCountFor(source, evidence, range.path);
      if (total !== undefined && range.end > total) {
        problems.push(`Range in task ${task.id} exceeds line count (${total}) of ${range.path}`);
      }
      const list = taskRangesByFile.get(range.path) ?? [];
      list.push({ start: range.start, end: range.end });
      taskRangesByFile.set(range.path, list);
    }

    for (const file of task.sources) {
      if (!knownFiles.has(file)) {
        problems.push(`Unknown source in task ${task.id}: ${file}`);
        continue;
      }
      if (skippedFiles.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to task ${task.id}`);
        continue;
      }
      if (!ownedSet.has(file)) {
        problems.push(`Task ${task.id} references source ${file} outside unit ${scope.unit.id}`);
        continue;
      }
      if (ownedWhole.has(file)) {
        const assigned = taskRangesByFile.get(file);
        if (!assigned?.length) {
          coveredWhole.add(file);
        } else {
          const prev = coveredWholePartial.get(file) ?? [];
          coveredWholePartial.set(file, [...prev, ...assigned]);
        }
      } else {
        const unitSlice = ownedPartial.get(file)!;
        const assigned = taskRangesByFile.get(file);
        if (!assigned?.length) {
          problems.push(`Task ${task.id} must specify ranges for split source ${file}`);
          continue;
        }
        for (const range of assigned) {
          if (!lineRangeCoveredBy(range, unitSlice)) {
            problems.push(`Range ${range.start}-${range.end} in task ${task.id} falls outside unit ${scope.unit.id} ownership of ${file}`);
          }
        }
        const prev = coveredPartial.get(file) ?? [];
        coveredPartial.set(file, [...prev, ...assigned]);
      }
    }
  }

  for (const file of ownedWhole) {
    if (skippedFiles.has(file) || coveredWhole.has(file)) continue;
    const assignedRaw = coveredWholePartial.get(file);
    if (!assignedRaw?.length) {
      problems.push(`Unit ${scope.unit.id} task plan does not cover owned source ${file}`);
      continue;
    }
    checkWholeFileCoverage(
      source,
      evidence,
      file,
      mergeLineRanges(assignedRaw),
      {
        onUncoveredSymbol: (name, start, end) =>
          `Unit ${scope.unit.id} task plan leaves symbol ${name} (${start}-${end}) uncovered in ${file}`,
        onIncompleteLines: totalLines =>
          `Unit ${scope.unit.id} task plan does not cover all lines (1-${totalLines}) of owned source ${file}`,
      },
      problems,
    );
  }
  for (const [file, unitSlice] of ownedPartial) {
    if (skippedFiles.has(file)) continue;
    const assigned = mergeLineRanges(coveredPartial.get(file) ?? []);
    if (!unitSlice.every(interval => lineRangeCoveredBy(interval, assigned))) {
      problems.push(`Unit ${scope.unit.id} task plan does not cover all owned ranges of split source ${file}`);
    }
  }
}

function buildReachability(deps: ReadonlyMap<string, ReadonlySet<string>>): {
  readonly descendants: Map<string, Set<string>>;
  readonly ancestors: Map<string, Set<string>>;
} {
  const descendants = new Map<string, Set<string>>();
  const ancestors = new Map<string, Set<string>>();
  for (const node of deps.keys()) {
    descendants.set(node, new Set([node]));
    ancestors.set(node, new Set([node]));
  }
  for (const start of deps.keys()) {
    const visited = descendants.get(start)!;
    const stack = [...(deps.get(start) ?? [])];
    while (stack.length) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      ancestors.get(cur)?.add(start);
      for (const next of deps.get(cur) ?? []) {
        if (!visited.has(next)) stack.push(next);
      }
    }
  }
  return { descendants, ancestors };
}

function deriveLoreDependencies(
  units: readonly Unit[],
  wholeOwners: ReadonlyMap<string, string>,
  partialOwners: ReadonlyMap<string, readonly { readonly unitId: string; readonly ranges: readonly LineRange[] }[]>,
  source: Source,
  lockedUnitIds: ReadonlySet<string> = new Set(),
): void {
  const splitFiles = new Set<string>(partialOwners.keys());
  const pairWeights = new Map<string, { from: string; to: string; weight: number }>();
  const addEdge = (from: string, to: string, weight: number) => {
    if (from === to) return;
    const key = `${from}\0${to}`;
    const existing = pairWeights.get(key);
    if (existing) existing.weight += weight;
    else pairWeights.set(key, { from, to, weight });
  };

  for (const edge of source.fileGraph()) {
    if (splitFiles.has(edge.sourceFile) || splitFiles.has(edge.targetFile)) continue;
    const fromUnit = wholeOwners.get(edge.sourceFile);
    const toUnit = wholeOwners.get(edge.targetFile);
    if (fromUnit && toUnit && fromUnit !== toUnit) {
      addEdge(fromUnit, toUnit, edge.weight);
    }
  }

  if (splitFiles.size) {
    const resolveOwnerAt = (file: string, start: number, end: number): string | undefined => {
      const whole = wholeOwners.get(file);
      if (whole) return whole;
      const slices = partialOwners.get(file);
      if (!slices) return undefined;
      return slices.find(entry => lineRangesOverlap(entry.ranges, [{ start, end }]))?.unitId;
    };
    for (const edge of source.symbolEdgesFor([...splitFiles])) {
      const fromUnit = resolveOwnerAt(edge.fromFile, edge.fromLine, edge.fromLine);
      const toUnit = resolveOwnerAt(edge.toFile, edge.toStartLine, edge.toEndLine);
      if (fromUnit && toUnit && fromUnit !== toUnit) {
        addEdge(fromUnit, toUnit, 1);
      }
    }
  }

  const deps = new Map<string, Set<string>>(units.map(unit => [unit.id, new Set(unit.dependsOn)]));
  const { descendants, ancestors } = buildReachability(deps);
  const candidates = [...pairWeights.values()].sort(
    (a, b) => b.weight - a.weight || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  );

  for (const { from, to } of candidates) {
    if (lockedUnitIds.has(from)) continue;
    const current = deps.get(from);
    if (!current || current.has(to)) continue;
    if (descendants.get(to)?.has(from)) continue;
    current.add(to);
    const toDesc = descendants.get(to)!;
    const fromAnc = ancestors.get(from)!;
    for (const anc of fromAnc) {
      const ancDesc = descendants.get(anc)!;
      for (const desc of toDesc) {
        if (!ancDesc.has(desc)) {
          ancDesc.add(desc);
          ancestors.get(desc)!.add(anc);
        }
      }
    }
  }

  for (const unit of units) {
    if (lockedUnitIds.has(unit.id)) continue;
    unit.dependsOn = [...deps.get(unit.id)!].sort();
  }
}

export function validate(
  spec: Spec,
  source: Source,
  input: Plan,
  evidence?: Evidence,
  options: ValidateOptions = {},
): Plan {
  const plan = planSchema.parse(input);
  const problems: string[] = [];

  assertUnique(
    plan.units.flatMap(unit => [unit.id, ...unit.tasks.map(task => task.id)]),
    'work ID',
    problems,
  );

  for (const overlap of findOverlappingPaths(plan.units.map(unit => unit.root))) {
    problems.push(`Overlapping unit root: ${overlap}`);
  }
  for (const unit of plan.units) {
    assertUnique(unit.dependsOn, `dependency in unit ${unit.id}`, problems);
    checkTaskDagAndPaths(spec, unit.id, unit.root, unit.tasks, problems);
  }

  try {
    planDag({ nodes: plan.units, label: 'Units' });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const knownFiles = new Set(source.files);
  const { expanded: skippedMap, problems: skipProblems } = expandSkippedSources(
    plan.skippedSources,
    source.files,
    knownFiles,
  );
  problems.push(...skipProblems);
  const skippedFiles = new Set(skippedMap.keys());
  checkSkippedSources(spec, source, skippedFiles, problems);

  const scopes = plan.units.map(unit => resolveUnitScope(unit, source, knownFiles, evidence, problems));

  const wholeOwnersList = new Map<string, string[]>();
  const partialOwners = new Map<string, Array<{ unitId: string; ranges: readonly LineRange[] }>>();
  for (const scope of scopes) {
    for (const file of scope.ownedFiles) {
      if (skippedFiles.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to unit ${scope.unit.id}`);
      }
    }
    for (const file of scope.wholeFiles) {
      const list = wholeOwnersList.get(file) ?? [];
      list.push(scope.unit.id);
      wholeOwnersList.set(file, list);
    }
    for (const [file, ranges] of scope.partialRanges) {
      const list = partialOwners.get(file) ?? [];
      list.push({ unitId: scope.unit.id, ranges });
      partialOwners.set(file, list);
    }
  }

  for (const [file, owners] of wholeOwnersList) {
    if (owners.length > 1) {
      problems.push(`Source ${file} is owned by multiple units without disjoint ranges: ${owners.join(', ')}`);
    }
    if (partialOwners.has(file)) {
      const splitUnits = partialOwners.get(file)!.map(entry => entry.unitId);
      problems.push(`Source ${file} has conflicting whole-file (${owners.join(', ')}) and split-range (${splitUnits.join(', ')}) ownership`);
    }
  }

  for (const [file, entries] of partialOwners) {
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        if (lineRangesOverlap(entries[i]!.ranges, entries[j]!.ranges)) {
          problems.push(`Overlapping source ranges on ${file} between ${entries[i]!.unitId} and ${entries[j]!.unitId}`);
        }
      }
    }
    if (!wholeOwnersList.has(file)) {
      checkWholeFileCoverage(
        source,
        evidence,
        file,
        mergeLineRanges(entries.flatMap(entry => entry.ranges)),
        {
          onUncoveredSymbol: (name, start, end) =>
            `Uncovered symbol ${name} (${start}-${end}) in split source ${file}`,
          onIncompleteLines: totalLines =>
            `Incomplete range coverage for split source ${file} (expected 1-${totalLines})`,
        },
        problems,
      );
    }
  }

  const coveredFiles = new Set<string>([...wholeOwnersList.keys(), ...partialOwners.keys()]);
  const uncovered = source.files.filter(file => !coveredFiles.has(file) && !skippedFiles.has(file));
  if (uncovered.length) {
    const preview = uncovered.length > 20
      ? `${uncovered.slice(0, 20).join(', ')} (+${uncovered.length - 20} more)`
      : uncovered.join(', ');
    problems.push(`Uncovered source files: ${preview}`);
  }

  for (const scope of scopes) {
    if (scope.ownedFiles.length > 1) {
      if (scope.ownedFiles.length > spec.planning.maxUnitFiles) {
        const rollup = summarizeOversizedUnit(scope, source, evidence);
        problems.push(
          `Unit ${scope.unit.id} exceeds maxUnitFiles (${scope.ownedFiles.length} > ${spec.planning.maxUnitFiles}). Split into smaller units. ${rollup}`.trim(),
        );
      }
      if (scope.sourceLines > spec.planning.maxUnitLines) {
        const rollup = summarizeOversizedUnit(scope, source, evidence);
        problems.push(
          `Unit ${scope.unit.id} exceeds maxUnitLines (${scope.sourceLines} > ${spec.planning.maxUnitLines}). Split into smaller units. ${rollup}`.trim(),
        );
      }
    }
    if (scope.unit.tasks.length) {
      validateTasksAgainstUnitScope(scope, source, knownFiles, skippedFiles, evidence, scope.unit.tasks, problems);
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));

  const scopeByUnitId = new Map(scopes.map(scope => [scope.unit.id, scope]));
  const wholeOwners = new Map<string, string>(
    [...wholeOwnersList.entries()].map(([file, owners]) => [file, owners[0]!]),
  );
  const effectivePartialOwners = new Map(partialOwners);
  const promotedByUnit = new Map<string, Set<string>>();
  for (const [file, entries] of partialOwners) {
    if (entries.length !== 1) continue;
    const owner = scopeByUnitId.get(entries[0]!.unitId);
    if (!owner || owner.hasExplicitScope) continue;
    effectivePartialOwners.delete(file);
    wholeOwners.set(file, owner.unit.id);
    const files = promotedByUnit.get(owner.unit.id) ?? new Set<string>();
    files.add(file);
    promotedByUnit.set(owner.unit.id, files);
  }

  const normalizedUnits: Unit[] = scopes.map(scope => {
    const promoted = promotedByUnit.get(scope.unit.id);
    const ownedRanges = promoted
      ? scope.ownedRanges.filter(range => !promoted.has(range.path))
      : scope.ownedRanges;
    let sourceLines = scope.sourceLines;
    if (promoted) {
      for (const file of promoted) {
        sourceLines += (lineCountFor(source, evidence, file) ?? 0)
          - sumLineRanges(scope.partialRanges.get(file) ?? []);
      }
    }
    return {
      id: scope.unit.id,
      root: scope.unit.root,
      contract: scope.unit.contract,
      dependsOn: [...scope.unit.dependsOn],
      tasks: scope.unit.tasks,
      sources: scope.ownedFiles,
      ...(ownedRanges.length ? { ranges: ownedRanges } : {}),
      sourceLines,
      ...(scope.unit.packageName ? { packageName: scope.unit.packageName } : {}),
    };
  });

  deriveLoreDependencies(normalizedUnits, wholeOwners, effectivePartialOwners, source, options.lockedUnitIds);

  return {
    architecture: plan.architecture,
    units: normalizedUnits,
    skippedSources: [...skippedMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
}

const unitTasksInputSchema = z.strictObject({
  tasks: z.array(taskSchema).min(1),
  skippedSources: z.array(skippedSourceSchema).default([]),
});

export interface ValidatedUnitTaskPlan {
  readonly tasks: Task[];
  readonly skippedSources: SkippedSource[];
  readonly remainingSources: string[];
  readonly remainingSourceLines: number;
}

export function validateUnitTasks(
  spec: Spec,
  source: Source,
  plan: Plan,
  unit: Unit,
  input: { readonly tasks: readonly Task[]; readonly skippedSources?: readonly SkippedSource[] },
  existingIds: ReadonlySet<string>,
  evidence?: Evidence,
): ValidatedUnitTaskPlan {
  const parsed = unitTasksInputSchema.parse({
    tasks: input.tasks,
    skippedSources: input.skippedSources ?? [],
  });
  const problems: string[] = [];
  const knownFiles = new Set(source.files);

  assertUnique(parsed.tasks.map(t => t.id), `task ID in unit ${unit.id}`, problems);
  for (const task of parsed.tasks) {
    if (existingIds.has(task.id)) {
      problems.push(`Task ID ${task.id} collides with an existing unit or task ID`);
    }
  }
  checkTaskDagAndPaths(spec, unit.id, unit.root, parsed.tasks, problems);

  const scope = resolveUnitScope(unit, source, knownFiles, evidence, problems);
  const { expanded: newlySkippedMap, problems: skipProblems } = expandSkippedSources(
    parsed.skippedSources,
    source.files,
    knownFiles,
  );
  problems.push(...skipProblems);

  for (const file of newlySkippedMap.keys()) {
    if (!scope.wholeFiles.has(file)) {
      problems.push(`Unit ${unit.id} cannot skip ${file}: not an owned whole file of this unit`);
    }
  }

  const allSkipped = new Set<string>(plan.skippedSources.map(item => item.path));
  for (const file of newlySkippedMap.keys()) allSkipped.add(file);
  checkSkippedSources(spec, source, allSkipped, problems);

  validateTasksAgainstUnitScope(scope, source, knownFiles, allSkipped, evidence, parsed.tasks, problems);

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  const remainingSources = scope.ownedFiles.filter(file => !newlySkippedMap.has(file));
  const lineMap = evidence?.lines ?? source.lines;
  return {
    tasks: parsed.tasks,
    skippedSources: [...newlySkippedMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
    remainingSources,
    remainingSourceLines: countScopedLines(remainingSources, scope.ownedRanges, lineMap),
  };
}

export function mergePlanPatch(current: Plan, patch: PlanPatch, source: Source): Plan {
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
    const cloned = structuredClone(replacement);
    if (index >= 0) next.units[index] = cloned;
    else next.units.push(cloned);
  }

  const skippedByPath = new Map(next.skippedSources.map(item => [item.path, item]));
  const existingSkippedPaths = [...skippedByPath.keys()];
  const existingSkippedSet = new Set(existingSkippedPaths);
  const removedPaths = new Set<string>();
  const removeProblems: string[] = [];
  for (const pattern of patch.removeSkippedSources) {
    for (const file of expandPattern(pattern, existingSkippedPaths, existingSkippedSet, 'skipped source', removeProblems)) {
      removedPaths.add(file);
    }
  }
  if (removeProblems.length) {
    throw new Error(`Cannot remove unknown skipped source: ${patch.removeSkippedSources.join(', ')}`);
  }

  const incomingSkipped: SkippedSource[] = [];
  if (patch.skippedSources.length) {
    const knownFiles = new Set(source.files);
    const { expanded, problems } = expandSkippedSources(patch.skippedSources, source.files, knownFiles);
    if (problems.length) throw new Error([...new Set(problems)].join('\n'));
    incomingSkipped.push(...expanded.values());
  }

  for (const item of incomingSkipped) {
    if (removedPaths.has(item.path)) {
      throw new Error(`Skipped source cannot be both removed and updated: ${item.path}`);
    }
  }
  for (const removedPath of removedPaths) {
    skippedByPath.delete(removedPath);
  }
  for (const item of incomingSkipped) {
    skippedByPath.set(item.path, item);
  }
  next.skippedSources = [...skippedByPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  return next;
}
