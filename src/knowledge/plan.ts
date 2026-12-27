import { createHash } from 'node:crypto';
import { planDag } from '@cadre-dev/framework/graph';
import type { Spec } from '../config.ts';
import {
  inScope,
  pathsOverlap,
  planSchema,
  type Plan,
  type PlanPatch,
  type Source,
  type Task,
  type Unit,
} from '../contracts.ts';
import { isIgnoredPath, language } from '../languages/index.ts';

export interface Evidence {
  readonly lines: ReadonlyMap<string, number>;
}

export function symbolId(
  file: string,
  symbol: { readonly kind: string; readonly name: string; readonly signature: string | null; readonly startLine: number },
): string {
  return createHash('sha256')
    .update(JSON.stringify([file, symbol.kind, symbol.name, symbol.signature ?? '', symbol.startLine]))
    .digest('hex')
    .slice(0, 12);
}

export function seamId(
  edge: { readonly from: string; readonly to: string | null; readonly kind: string; readonly name: string },
): string {
  return createHash('sha256')
    .update(JSON.stringify([edge.from, edge.to, edge.kind, edge.name]))
    .digest('hex')
    .slice(0, 12);
}

function assertUnique(values: readonly string[], label: string, problems: string[]): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) problems.push(`Duplicate ${label}: ${value}`);
    seen.add(value);
  }
  return seen;
}

function checkUnitTasks(unit: Unit, problems: string[]): void {
  let dag: ReturnType<typeof planDag>;
  try {
    dag = planDag({ nodes: unit.tasks, label: `Tasks in ${unit.id}` });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
    return;
  }
  const seenTasks: Task[] = [];
  for (const task of unit.tasks) {
    assertUnique(task.paths, `path in task ${task.id}`, problems);
    assertUnique(task.dependsOn, `dependency in task ${task.id}`, problems);
    assertUnique(task.sources, `source in task ${task.id}`, problems);
    for (const file of task.paths) {
      if (!inScope([unit.root], file)) {
        problems.push(`Task ${task.id} path ${file} is outside unit root ${unit.root}`);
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

export function validate(spec: Spec, source: Source, input: Plan, evidence?: Evidence): Plan {
  const plan = planSchema.parse(input);
  const problems: string[] = [];
  const adapter = language(spec, spec.target.language);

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
    checkUnitTasks(unit, problems);
  }

  try {
    planDag({ nodes: plan.units, label: 'Units' });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const deliverablePaths = spec.source.assets
    .filter(asset => asset.role === 'deliverable' && asset.targetPath)
    .map(asset => asset.targetPath!);
  for (const unit of plan.units) {
    for (const task of unit.tasks) {
      for (const file of task.paths) {
        if (isIgnoredPath(adapter, file)) {
          problems.push(`Task ${task.id} targets ignored build artifact path: ${file}`);
        }
        if (deliverablePaths.some(asset => pathsOverlap(file, asset))) {
          problems.push(`Task ${task.id} path ${file} overlaps deliverable asset`);
        }
      }
    }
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
    if (spec.source.entryPoints.includes(skipped.path)) {
      problems.push(`Entry point cannot be skipped: ${skipped.path}`);
    }
    skippedFiles.add(skipped.path);
  }

  const assignedFiles = new Set<string>();
  for (const unit of plan.units) {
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
        assignedFiles.add(file);
      }
      for (const range of task.ranges ?? []) {
        if (!taskSources.has(range.path)) {
          problems.push(`Range in task ${task.id} references unassigned source ${range.path}`);
        }
        const totalLines = evidence?.lines.get(range.path);
        if (totalLines !== undefined && range.end > totalLines) {
          problems.push(`Range in task ${task.id} exceeds line count (${totalLines}) of ${range.path}`);
        }
      }
    }
  }

  const uncovered = source.files.filter(file => !assignedFiles.has(file) && !skippedFiles.has(file));
  if (uncovered.length) {
    problems.push(`Uncovered source files: ${uncovered.join(', ')}`);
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
  for (const replacement of patch.units) {
    const index = next.units.findIndex(unit => unit.id === replacement.id);
    if (index >= 0) next.units[index] = structuredClone(replacement);
    else next.units.push(structuredClone(replacement));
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
  return next;
}
