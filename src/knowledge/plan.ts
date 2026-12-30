import { dirname as posixDirname, matchesGlob } from 'node:path/posix';
import { planDag } from '@cadre-dev/framework/graph';
import type { Spec } from '../config.ts';
import {
  compareText,
  inScope,
  pathsOverlap,
  planSchema,
  unitTaskPlanSchema,
  type Plan,
  type PlanPatch,
  type SkippedSource,
  type Source,
  type Task,
  type Unit,
  type UnitTaskPlan,
} from '../contracts.ts';
import { isIgnoredPath, language } from '../languages/index.ts';
import { findStronglyConnectedCycles } from './graph.ts';

const GLOB_META = /[*?[{!]/;
const UNCOVERED_LIST_LIMIT = 25;
const DIR_ROLLUP_LIMIT = 20;

export interface MergePlanPatchOptions {
  readonly allFiles?: readonly string[];
  readonly fileLines?: ReadonlyMap<string, number>;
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
): { readonly matched: Set<string>; readonly unknownLiterals: string[]; readonly unmatchedGlobs: string[] } {
  const matched = new Set<string>();
  const unknownLiterals: string[] = [];
  const unmatchedGlobs: string[] = [];
  const known = knownFileSet ?? new Set(allFiles);

  for (const pattern of patterns) {
    if (!GLOB_META.test(pattern)) {
      if (known.has(pattern)) matched.add(pattern);
      else unknownLiterals.push(pattern);
      continue;
    }
    let hitCount = 0;
    if (pattern.endsWith('/**') && pattern.length > 3 && !GLOB_META.test(pattern.slice(0, -3))) {
      const prefix = `${pattern.slice(0, -3)}/`;
      for (const file of allFiles) {
        if (matchesPrefixGlob(file, prefix)) {
          matched.add(file);
          hitCount++;
        }
      }
    } else {
      for (const file of allFiles) {
        if (matchesGlob(file, pattern)) {
          matched.add(file);
          hitCount++;
        }
      }
    }
    if (hitCount === 0) unmatchedGlobs.push(pattern);
  }

  return { matched, unknownLiterals, unmatchedGlobs };
}

export function expandUnitSources(
  allFiles: readonly string[],
  include: readonly string[],
  exclude: readonly string[] = [],
  knownFileSet?: ReadonlySet<string>,
): { readonly files: string[]; readonly unknownLiterals: string[]; readonly unmatchedGlobs: string[] } {
  const { matched, unknownLiterals, unmatchedGlobs } = collectPatternMatches(allFiles, include, knownFileSet);
  const files: string[] = [];
  for (const file of matched) {
    if (!exclude.some(pattern => matchesPattern(file, pattern))) {
      files.push(file);
    }
  }
  return { files: files.sort(compareText), unknownLiterals, unmatchedGlobs };
}

export function expandSkippedSources(
  allFiles: readonly string[],
  skippedSources: readonly SkippedSource[],
  knownFileSet?: ReadonlySet<string>,
): { readonly entries: SkippedSource[]; readonly problems: string[] } {
  const byFile = new Map<string, SkippedSource>();
  const problems: string[] = [];
  const known = knownFileSet ?? new Set(allFiles);

  for (const item of skippedSources) {
    if (!GLOB_META.test(item.path)) {
      if (!known.has(item.path)) {
        problems.push(`Unknown skipped source: ${item.path}`);
        continue;
      }
      if (byFile.has(item.path)) {
        problems.push(`Duplicate skipped source: ${item.path}`);
        continue;
      }
      byFile.set(item.path, item);
      continue;
    }
    const { matched } = collectPatternMatches(allFiles, [item.path], known);
    if (!matched.size) {
      problems.push(`Skipped source glob matched zero files: ${item.path}`);
      continue;
    }
    for (const file of matched) {
      if (!byFile.has(file)) byFile.set(file, { path: file, reason: item.reason });
    }
  }

  const entries = [...byFile.values()].sort((a, b) => compareText(a.path, b.path));
  return { entries, problems };
}

export function computeUnitSourceLines(
  sources: readonly string[],
  fileLines: ReadonlyMap<string, number>,
): number {
  let total = 0;
  for (const file of sources) total += fileLines.get(file) ?? 0;
  return total;
}

function summarizeDirs(files: readonly string[]): string {
  const byDir = new Map<string, number>();
  for (const file of files) {
    const dir = posixDirname(file);
    byDir.set(dir, (byDir.get(dir) ?? 0) + 1);
  }
  return [...byDir.entries()]
    .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
    .slice(0, DIR_ROLLUP_LIMIT)
    .map(([dir, count]) => `${dir} (${count} files)`)
    .join(', ');
}

function rollupUncoveredFiles(uncovered: readonly string[]): string {
  if (uncovered.length <= UNCOVERED_LIST_LIMIT) {
    return `Uncovered source files: ${uncovered.join(', ')}`;
  }
  return `Uncovered source files (${uncovered.length} total): ${summarizeDirs(uncovered)}`;
}

function assertUnique(values: readonly string[], label: string, problems: string[]): Set<string> {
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

async function deriveLoreDependencies(
  units: Unit[],
  skippedFiles: ReadonlySet<string>,
  source: Source,
): Promise<Unit[]> {
  const fileEdges = await source.fileGraph();
  if (!fileEdges.length || units.length < 2) return units;

  const ownerByFile = new Map<string, string>();
  for (const unit of units) {
    for (const file of unit.sources ?? []) ownerByFile.set(file, unit.id);
  }

  const indexById = new Map(units.map((unit, idx) => [unit.id, idx]));
  const inducedAdj: Set<number>[] = units.map(() => new Set<number>());
  for (const edge of fileEdges) {
    if (skippedFiles.has(edge.from) || skippedFiles.has(edge.to)) continue;
    const fromUnit = ownerByFile.get(edge.from);
    const toUnit = ownerByFile.get(edge.to);
    if (!fromUnit || !toUnit || fromUnit === toUnit) continue;
    const fromIdx = indexById.get(fromUnit);
    const toIdx = indexById.get(toUnit);
    if (fromIdx !== undefined && toIdx !== undefined) inducedAdj[fromIdx]!.add(toIdx);
  }

  const sccByUnit = new Map<number, number>();
  const cycles = findStronglyConnectedCycles(inducedAdj.map(set => [...set].sort((a, b) => a - b)));
  cycles.forEach((component, sccId) => {
    for (const idx of component) sccByUnit.set(idx, sccId);
  });

  const augmented = units.map(unit => ({ ...unit, dependsOn: [...unit.dependsOn] }));
  let ancestors = buildAncestorsMap(augmented);
  for (let fromIdx = 0; fromIdx < augmented.length; fromIdx++) {
    const fromUnit = augmented[fromIdx]!;
    const fromScc = sccByUnit.get(fromIdx);
    const sortedTargets = [...inducedAdj[fromIdx]!].sort((a, b) => compareText(augmented[a]!.id, augmented[b]!.id));
    for (const toIdx of sortedTargets) {
      if (fromScc !== undefined && fromScc === sccByUnit.get(toIdx)) continue;
      const toUnit = augmented[toIdx]!;
      if (ancestors.get(fromUnit.id)?.has(toUnit.id)) continue;
      if (ancestors.get(toUnit.id)?.has(fromUnit.id)) continue;
      fromUnit.dependsOn = [...new Set([...fromUnit.dependsOn, toUnit.id])].sort(compareText);
      ancestors = buildAncestorsMap(augmented);
    }
  }
  return augmented;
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
  const unitSources = unit.sources ?? [];
  const unitSourceSet = new Set(unitSources);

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

  const expandedSkips = expandSkippedSources(unitSources, parsed.skippedSources, unitSourceSet);
  for (const problem of expandedSkips.problems) problems.push(problem);
  const skippedFiles = new Set<string>();
  for (const skipped of expandedSkips.entries) {
    if (entryPoints.has(skipped.path)) {
      problems.push(`Entry point cannot be skipped: ${skipped.path}`);
    }
    skippedFiles.add(skipped.path);
  }

  const assignedFiles = new Set<string>();
  for (const task of parsed.tasks) {
    const taskSourceSet = new Set(task.sources);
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
    }
    for (const range of task.ranges ?? []) {
      if (!taskSourceSet.has(range.path)) {
        problems.push(`Range in task ${task.id} references unassigned source ${range.path}`);
      }
      const totalLines = source.lines.get(range.path);
      if (totalLines !== undefined && range.end > totalLines) {
        problems.push(`Range in task ${task.id} exceeds line count (${totalLines}) of ${range.path}`);
      }
    }
  }

  const uncovered = unitSources.filter(file => !assignedFiles.has(file) && !skippedFiles.has(file));
  if (uncovered.length) {
    problems.push(`Unit ${unit.id} tasks left ${rollupUncoveredFiles(uncovered)}`);
  }

  if (skippedFiles.size) {
    const otherOwnerByFile = new Map<string, string>();
    for (const other of plan.units) {
      if (other.id === unit.id) continue;
      for (const file of other.sources ?? []) otherOwnerByFile.set(file, other.id);
    }
    const existingSkipped = new Set(plan.skippedSources.map(item => item.path));
    const incident = await source.incidentEdgesFor([...skippedFiles].sort(compareText));
    for (const edge of incident) {
      if (!skippedFiles.has(edge.to) || existingSkipped.has(edge.from)) continue;
      const fromUnit = otherOwnerByFile.get(edge.from);
      if (fromUnit) {
        problems.push(`Unit ${unit.id} cannot skip ${edge.to}: referenced by unit ${fromUnit} (${edge.name})`);
      }
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return {
    tasks: parsed.tasks,
    skippedSources: expandedSkips.entries,
  };
}

export async function validate(spec: Spec, source: Source, input: Plan): Promise<Plan> {
  const parsed = planSchema.parse(input);
  const problems: string[] = [];
  const knownFiles = new Set(source.files);
  const entryPoints = new Set(spec.source.entryPoints);

  assertUnique(parsed.units.map(unit => unit.id), 'unit ID', problems);
  assertUnique(
    parsed.units.flatMap(unit => [unit.id, ...unit.tasks.map(task => task.id)]),
    'work ID',
    problems,
  );

  const roots: string[] = [];
  const normalizedUnits: Unit[] = [];
  for (const unit of parsed.units) {
    if (roots.some(other => pathsOverlap(unit.root, other))) {
      problems.push(`Overlapping unit root: ${unit.root}`);
    }
    roots.push(unit.root);
    assertUnique(unit.dependsOn, `dependency in unit ${unit.id}`, problems);

    let sources: string[];
    if (unit.clusters?.length || unit.sources?.length) {
      const combined = new Set<string>();
      for (const clusterId of unit.clusters ?? []) {
        const clusterFiles = await source.clusterFiles(clusterId);
        if (!clusterFiles) {
          problems.push(`Unknown cluster ID in unit ${unit.id}: ${clusterId}`);
          continue;
        }
        for (const file of clusterFiles) combined.add(file);
      }
      if (unit.sources?.length) {
        const expanded = expandUnitSources(source.files, unit.sources, undefined, knownFiles);
        for (const file of expanded.unknownLiterals) {
          problems.push(`Unknown source in unit ${unit.id}: ${file}`);
        }
        for (const glob of expanded.unmatchedGlobs) {
          problems.push(`Source glob in unit ${unit.id} matched zero files: ${glob}`);
        }
        for (const file of expanded.files) combined.add(file);
      }
      const exclude = unit.excludeSources ?? [];
      sources = [...combined]
        .filter(file => !exclude.some(pattern => matchesPattern(file, pattern)))
        .sort(compareText);
      if (!sources.length && !problems.length) {
        problems.push(`Unit ${unit.id} sources matched zero files after exclusions`);
      }
    } else if (unit.tasks.length) {
      const taskFiles = [...new Set(unit.tasks.flatMap(t => t.sources))].sort(compareText);
      sources = [];
      for (const file of taskFiles) {
        if (!knownFiles.has(file)) problems.push(`Unknown source in unit ${unit.id}: ${file}`);
        else sources.push(file);
      }
    } else {
      problems.push(`Unit ${unit.id} must declare clusters, sources, or tasks`);
      sources = [];
    }

    const sourceLines = computeUnitSourceLines(sources, source.lines);
    if (sources.length > 1 && (sources.length > spec.budgets.maxUnitFiles || sourceLines > spec.budgets.maxUnitLines)) {
      problems.push(
        `Unit ${unit.id} exceeds budget (${sources.length} files / ${sourceLines} lines; max ${spec.budgets.maxUnitFiles} files / ${spec.budgets.maxUnitLines} lines). Split into smaller units across: ${summarizeDirs(sources)}`,
      );
    }

    normalizedUnits.push({
      id: unit.id,
      root: unit.root,
      contract: unit.contract,
      dependsOn: [...unit.dependsOn],
      tasks: unit.tasks,
      ...(unit.packageName ? { packageName: unit.packageName } : {}),
      sources,
      sourceLines,
    });
  }

  try {
    planDag({ nodes: normalizedUnits, label: 'Units' });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const expandedSkips = expandSkippedSources(source.files, parsed.skippedSources, knownFiles);
  for (const problem of expandedSkips.problems) problems.push(problem);
  const skippedFiles = new Set<string>();
  for (const skipped of expandedSkips.entries) {
    if (entryPoints.has(skipped.path)) {
      problems.push(`Entry point cannot be skipped: ${skipped.path}`);
    }
    skippedFiles.add(skipped.path);
  }

  const ownerByFile = new Map<string, string>();
  for (const unit of normalizedUnits) {
    for (const file of unit.sources ?? []) {
      if (skippedFiles.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to unit ${unit.id}`);
        continue;
      }
      const prior = ownerByFile.get(file);
      if (prior) {
        problems.push(`Source ${file} is assigned to multiple units: ${prior} and ${unit.id}`);
        continue;
      }
      ownerByFile.set(file, unit.id);
    }
  }
  const uncovered = source.files.filter(file => !ownerByFile.has(file) && !skippedFiles.has(file));
  if (uncovered.length) problems.push(rollupUncoveredFiles(uncovered));

  const finalUnits = problems.length
    ? normalizedUnits
    : await deriveLoreDependencies(normalizedUnits, skippedFiles, source);

  const plan: Plan = {
    architecture: parsed.architecture,
    units: finalUnits,
    skippedSources: expandedSkips.entries,
  };

  for (const unit of plan.units) {
    if (!unit.tasks.length) continue;
    checkUnitTaskDagAndPaths(spec, unit, unit.tasks, problems);
    const unitSourceSet = new Set(unit.sources ?? []);
    const assigned = new Set<string>();
    for (const task of unit.tasks) {
      const taskSources = new Set(task.sources);
      for (const file of task.sources) {
        if (!knownFiles.has(file)) {
          problems.push(`Unknown source in task ${task.id}: ${file}`);
          continue;
        }
        if (skippedFiles.has(file)) {
          problems.push(`Source ${file} is both skipped and assigned to task ${task.id}`);
          continue;
        }
        if (!unitSourceSet.has(file)) {
          problems.push(`Task ${task.id} references source ${file} not owned by unit ${unit.id}`);
          continue;
        }
        assigned.add(file);
      }
      for (const range of task.ranges ?? []) {
        if (!taskSources.has(range.path)) {
          problems.push(`Range in task ${task.id} references unassigned source ${range.path}`);
        }
        const totalLines = source.lines.get(range.path);
        if (totalLines !== undefined && range.end > totalLines) {
          problems.push(`Range in task ${task.id} exceeds line count (${totalLines}) of ${range.path}`);
        }
      }
    }
    const unitUncovered = (unit.sources ?? []).filter(file => !assigned.has(file));
    if (unitUncovered.length) {
      problems.push(`Unit ${unit.id} tasks left ${rollupUncoveredFiles(unitUncovered)}`);
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return plan;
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
    let sources: string[] | undefined = replacement.sources ? [...replacement.sources] : undefined;
    if (sources?.length && options?.allFiles) {
      const expanded = expandUnitSources(options.allFiles, sources, replacement.excludeSources);
      if (expanded.unknownLiterals.length) {
        throw new Error(`Unknown source in unit ${replacement.id}: ${expanded.unknownLiterals[0]}`);
      }
      if (expanded.unmatchedGlobs.length) {
        throw new Error(`Source glob in unit ${replacement.id} matched zero files: ${expanded.unmatchedGlobs[0]}`);
      }
      sources = expanded.files;
    } else if (!sources?.length) {
      if (replacement.tasks.length) {
        sources = [...new Set(replacement.tasks.flatMap(t => t.sources))].sort(compareText);
      } else if (prev?.sources?.length) {
        sources = [...prev.sources];
      }
    }
    const sourceLines = options?.fileLines && sources
      ? computeUnitSourceLines(sources, options.fileLines)
      : (replacement.sourceLines ?? prev?.sourceLines);
    const normalized: Unit = {
      id: replacement.id,
      root: replacement.root,
      contract: replacement.contract,
      dependsOn: [...replacement.dependsOn],
      tasks: structuredClone(replacement.tasks),
      ...(replacement.packageName ? { packageName: replacement.packageName } : {}),
      ...(replacement.clusters?.length ? { clusters: [...replacement.clusters] } : {}),
      ...(replacement.excludeSources?.length && replacement.clusters?.length ? { excludeSources: [...replacement.excludeSources] } : {}),
      ...(sources ? { sources } : {}),
      ...(sourceLines !== undefined ? { sourceLines } : {}),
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
  const incomingSkips = options?.allFiles
    ? expandSkippedSources(options.allFiles, patch.skippedSources).entries
    : patch.skippedSources;
  for (const item of incomingSkips) {
    if (removedSkipped.has(item.path)) {
      throw new Error(`Skipped source cannot be both removed and updated: ${item.path}`);
    }
  }
  for (const removedPath of removedSkipped) skippedByPath.delete(removedPath);
  for (const item of incomingSkips) skippedByPath.set(item.path, item);
  next.skippedSources = [...skippedByPath.values()].sort((a, b) => compareText(a.path, b.path));
  return next;
}
