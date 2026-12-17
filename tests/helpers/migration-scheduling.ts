import { computeEffectiveParallelWidth } from '../../src/analysis/migration-scheduling.js';
import type { FrozenPlan, TaskSpec } from '../../src/spec/index.js';

export function makeTask(partial: Partial<TaskSpec> & Pick<TaskSpec, 'id' | 'unitId'>): TaskSpec {
  return {
    name: partial.id,
    description: `Task ${partial.id}`,
    sourceFiles: [`src/${partial.id}.c`],
    symbolNames: [partial.id],
    ownedPaths: [`crates/${partial.unitId}/src/${partial.id}.rs`],
    dependsOn: [],
    difficulty: 'low',
    estimatedLines: 50,
    acceptanceCriteria: ['Pass'],
    ...partial,
  };
}

export function makePlan(units: FrozenPlan['units'], tasks: TaskSpec[]): FrozenPlan {
  const width = computeEffectiveParallelWidth(tasks);
  return {
    planHash: 'a'.repeat(64),
    units,
    tasks,
    effectiveParallelWidth: width.effectiveParallelWidth,
    serializationRatio: width.serializationRatio,
    createdAt: '2026-12-08T00:00:00.000Z',
  };
}
