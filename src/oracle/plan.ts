import { planDag } from '@cadre-dev/framework/graph';
import { z } from 'zod';
import { isManagedOracle, type Spec } from '../config.ts';
import {
  countScopedLines,
  findOverlappingPaths,
  planSchema,
  skippedSourceSchema,
  taskSchema,
  type Plan,
  type SkippedSource,
  type Source,
  type Task,
  type Unit,
} from '../contracts.ts';
import {
  assertUnique,
  checkTaskDagAndPaths,
  expandPattern,
  resolveUnitScope,
  type Evidence,
  type ValidatedUnitTaskPlan,
} from '../knowledge/plan.ts';

function oracleLanguageOf(spec: Spec): string {
  return isManagedOracle(spec.target.oracle) ? spec.target.oracle.language : 'typescript';
}

export function smokeSuiteIdOf(plan: Plan): string {
  const explicit = plan.units.find(unit => unit.id === 'smoke');
  if (explicit) return explicit.id;
  const root = plan.units.find(unit => unit.dependsOn.length === 0);
  return root ? root.id : plan.units[0]!.id;
}

export function validateOraclePlan(
  spec: Spec,
  source: Source,
  input: Plan,
  evidence?: Evidence,
  options: { readonly reservedIds?: ReadonlySet<string> } = {},
): Plan {
  const plan = planSchema.parse(input);
  const problems: string[] = [];
  const oracleLanguage = oracleLanguageOf(spec);

  const allIds = plan.units.flatMap(unit => [unit.id, ...unit.tasks.map(task => task.id)]);
  assertUnique(allIds, 'oracle work ID', problems);
  if (options.reservedIds?.size) {
    for (const workId of allIds) {
      if (options.reservedIds.has(workId)) {
        problems.push(`Oracle work ID ${workId} collides with an existing work ID`);
      }
    }
  }

  for (const overlap of findOverlappingPaths(plan.units.map(unit => unit.root))) {
    problems.push(`Overlapping oracle suite root: ${overlap}`);
  }

  for (const unit of plan.units) {
    assertUnique(unit.dependsOn, `dependency in oracle suite ${unit.id}`, problems);
    checkTaskDagAndPaths(spec, unit.id, unit.root, unit.tasks, problems, oracleLanguage);
  }

  try {
    planDag({ nodes: plan.units, label: 'Oracle suites' });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  if (!plan.units.some(unit => unit.dependsOn.length === 0)) {
    problems.push('Oracle plan requires at least one root/smoke suite with no dependencies');
  }

  const knownFiles = new Set(source.files);
  const skippedFiles = new Set<string>();
  const normalizedSkipped: SkippedSource[] = [];
  for (const entry of plan.skippedSources) {
    const matched = expandPattern(entry.path, source.files, knownFiles, 'skipped source', problems);
    for (const file of matched) {
      if (!skippedFiles.has(file)) {
        skippedFiles.add(file);
        normalizedSkipped.push({ path: file, reason: entry.reason });
      }
    }
  }

  const scopes = plan.units.map(unit => resolveUnitScope(unit, source, knownFiles, evidence, problems));
  const coveredFiles = new Set<string>();
  for (const scope of scopes) {
    for (const file of scope.ownedFiles) coveredFiles.add(file);
    for (const task of scope.unit.tasks) {
      for (const file of task.sources) {
        if (!knownFiles.has(file)) {
          problems.push(`Unknown source in oracle task ${task.id}: ${file}`);
        } else if (!scope.ownedFiles.includes(file)) {
          problems.push(`Oracle task ${task.id} references source ${file} outside suite ${scope.unit.id}`);
        }
      }
    }
  }

  for (const entryPoint of spec.source.entryPoints) {
    if (!coveredFiles.has(entryPoint) && !skippedFiles.has(entryPoint)) {
      problems.push(`Entry point ${entryPoint} must be covered by an oracle suite or justified in skippedSources`);
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));

  const normalizedUnits: Unit[] = scopes.map(scope => ({
    id: scope.unit.id,
    root: scope.unit.root,
    contract: scope.unit.contract,
    dependsOn: [...scope.unit.dependsOn],
    tasks: scope.unit.tasks,
    sources: scope.ownedFiles,
    ...(scope.ownedRanges.length ? { ranges: scope.ownedRanges } : {}),
    sourceLines: scope.sourceLines,
    ...(scope.unit.packageName ? { packageName: scope.unit.packageName } : {}),
  }));

  return {
    architecture: plan.architecture,
    units: normalizedUnits,
    skippedSources: normalizedSkipped.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

const oracleUnitTasksInputSchema = z.strictObject({
  tasks: z.array(taskSchema).min(1),
  skippedSources: z.array(skippedSourceSchema).default([]),
});

export function validateOracleUnitTasks(
  spec: Spec,
  source: Source,
  unit: Unit,
  input: { readonly tasks: readonly Task[]; readonly skippedSources?: readonly SkippedSource[] },
  existingIds: ReadonlySet<string>,
  evidence?: Evidence,
): ValidatedUnitTaskPlan {
  const parsed = oracleUnitTasksInputSchema.parse({
    tasks: input.tasks,
    skippedSources: input.skippedSources ?? [],
  });
  const problems: string[] = [];
  const knownFiles = new Set(source.files);
  const oracleLanguage = oracleLanguageOf(spec);

  assertUnique(parsed.tasks.map(t => t.id), `task ID in oracle suite ${unit.id}`, problems);
  for (const task of parsed.tasks) {
    if (existingIds.has(task.id)) {
      problems.push(`Oracle task ID ${task.id} collides with an existing work ID`);
    }
  }
  checkTaskDagAndPaths(spec, unit.id, unit.root, parsed.tasks, problems, oracleLanguage);

  const scope = resolveUnitScope(unit, source, knownFiles, evidence, problems);
  const ownedSet = new Set(scope.ownedFiles);
  const skipped = new Map<string, SkippedSource>();
  for (const entry of parsed.skippedSources) {
    const matched = expandPattern(entry.path, source.files, knownFiles, 'skipped source', problems);
    for (const file of matched) {
      if (!ownedSet.has(file)) {
        problems.push(`Oracle suite ${unit.id} cannot skip ${file}: outside suite scope`);
        continue;
      }
      if (!skipped.has(file)) skipped.set(file, { path: file, reason: entry.reason });
    }
  }

  const covered = new Set<string>();
  for (const task of parsed.tasks) {
    for (const file of task.sources) {
      if (!knownFiles.has(file)) {
        problems.push(`Unknown source in oracle task ${task.id}: ${file}`);
      } else if (!ownedSet.has(file)) {
        problems.push(`Oracle task ${task.id} references source ${file} outside suite ${unit.id}`);
      } else if (skipped.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to oracle task ${task.id}`);
      } else {
        covered.add(file);
      }
    }
  }

  for (const file of scope.ownedFiles) {
    if (!covered.has(file) && !skipped.has(file)) {
      problems.push(`Oracle suite ${unit.id} task plan does not cover source ${file}`);
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));

  const remainingSources = scope.ownedFiles.filter(file => !skipped.has(file));
  const lineMap = evidence?.lines ?? source.lines;
  return {
    tasks: parsed.tasks,
    skippedSources: [...skipped.values()].sort((a, b) => a.path.localeCompare(b.path)),
    remainingSources,
    remainingSourceLines: countScopedLines(remainingSources, scope.ownedRanges, lineMap),
  };
}
