import { describe, it, expect } from 'vitest';
import { FlowCycleError } from '@cadre-dev/framework/flow';
import type { FrozenPlan, TaskSpec } from '../../src/spec/index.js';
import {
  classifyUnitExecutionMode,
  computeEffectiveParallelWidth,
  computeUnitPriorities,
  runUnitDagStage3,
  topologicalOrderOrThrow,
} from '../../src/analysis/index.js';

function makeTask(partial: Partial<TaskSpec> & Pick<TaskSpec, 'id' | 'unitId'>): TaskSpec {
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

function makePlan(units: FrozenPlan['units'], tasks: TaskSpec[]): FrozenPlan {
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

describe('analysis/dag-scheduler', () => {
  it('orders units by weighted critical-path tail DESC, unblockedDependents DESC, totalTasks ASC', () => {
    const plan = makePlan(
      [
        { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: ['a.c', 'b.c'], dependsOn: [] },
        { id: 'small-leaf', name: 'Small', targetPath: 'crates/small', sourceFiles: ['c.c'], dependsOn: ['base'] },
        { id: 'big-leaf', name: 'Big', targetPath: 'crates/big', sourceFiles: ['d.c', 'e.c', 'f.c'], dependsOn: ['base'] },
      ],
      [
        makeTask({ id: 'base-short', unitId: 'base' }),
        makeTask({ id: 'base-crit', unitId: 'base' }),
        makeTask({ id: 'small-1', unitId: 'small-leaf', dependsOn: ['base-crit'] }),
        makeTask({ id: 'big-1', unitId: 'big-leaf', dependsOn: ['base-crit'], difficulty: 'high' }),
        makeTask({ id: 'big-2', unitId: 'big-leaf', dependsOn: ['big-1'], difficulty: 'medium' }),
        makeTask({ id: 'big-3', unitId: 'big-leaf', dependsOn: ['big-2'], difficulty: 'low' }),
      ],
    );

    const priorities = computeUnitPriorities(plan);
    expect(priorities.map((p) => p.unitId)).toEqual(['base', 'big-leaf', 'small-leaf']);
    expect(priorities[0]!.downstreamUnitCount).toBe(2);
    expect(priorities[0]!.criticalPathWeight).toBeGreaterThan(priorities[1]!.criticalPathWeight);
  });

  it('computes effective parallel width and rejects cyclic DAGs upfront', () => {
    const parallelTasks = [
      makeTask({ id: 't1', unitId: 'u' }),
      makeTask({ id: 't2', unitId: 'u' }),
      makeTask({ id: 't3', unitId: 'u' }),
      makeTask({ id: 't4', unitId: 'u' }),
    ];
    const wide = computeEffectiveParallelWidth(parallelTasks);
    expect(wide).toEqual({
      totalTasks: 4,
      maxConcurrentTasks: 4,
      criticalPathLength: 1,
      effectiveParallelWidth: 4,
      serializationRatio: 0,
    });

    const serialTasks = [
      makeTask({ id: 's1', unitId: 'u' }),
      makeTask({ id: 's2', unitId: 'u', dependsOn: ['s1'] }),
      makeTask({ id: 's3', unitId: 'u', dependsOn: ['s2'] }),
      makeTask({ id: 's4', unitId: 'u', dependsOn: ['s3'] }),
    ];
    const serial = computeEffectiveParallelWidth(serialTasks);
    expect(serial.criticalPathLength).toBe(4);
    expect(serial.maxConcurrentTasks).toBe(1);
    expect(serial.effectiveParallelWidth).toBe(1);
    expect(serial.serializationRatio).toBe(0.75);

    expect(computeEffectiveParallelWidth([])).toEqual({
      totalTasks: 0,
      maxConcurrentTasks: 0,
      criticalPathLength: 0,
      effectiveParallelWidth: 0,
      serializationRatio: 0,
    });

    expect(() =>
      topologicalOrderOrThrow(
        ['c1', 'c2'],
        new Map([
          ['c1', ['c2']],
          ['c2', ['c1']],
        ]),
        'Unit DAG',
      ),
    ).toThrow(FlowCycleError);
  });

  it('classifies stateful-unit-branch vs wide-unit execution modes and runs independent units concurrently', async () => {
    const plan = makePlan(
      [
        { id: 'u1', name: 'Unit 1', targetPath: 'crates/u1', sourceFiles: ['a.c'], dependsOn: [] },
        { id: 'u2', name: 'Unit 2', targetPath: 'crates/u2', sourceFiles: ['b.c'], dependsOn: [] },
        { id: 'u3', name: 'Unit 3', targetPath: 'crates/u3', sourceFiles: ['c.c'], dependsOn: ['u1', 'u2'] },
      ],
      [
        makeTask({ id: 't1', unitId: 'u1' }),
        makeTask({ id: 't2', unitId: 'u2' }),
        makeTask({ id: 't3', unitId: 'u3', dependsOn: ['t1', 't2'] }),
      ],
    );

    let activeRoots = 0;
    let maxConcurrentRoots = 0;
    let releasePair!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      releasePair = resolve;
    });
    const order: string[] = [];

    const outputs = await runUnitDagStage3(
      plan,
      async (unit) => {
        if (unit.id === 'u1' || unit.id === 'u2') {
          activeRoots += 1;
          maxConcurrentRoots = Math.max(maxConcurrentRoots, activeRoots);
          if (activeRoots === 2) releasePair();
          await Promise.race([bothEntered, new Promise((r) => setTimeout(r, 200))]);
          activeRoots -= 1;
        }
        order.push(unit.id);
        return `certified:${unit.id}`;
      },
      { concurrency: 2 },
    );

    expect(maxConcurrentRoots).toBe(2);
    expect(order[2]).toBe('u3');
    expect(outputs.get('u3')).toBe('certified:u3');

    expect(classifyUnitExecutionMode([makeTask({ id: 'x', unitId: 'u', estimatedLines: 500 })]).mode).toBe(
      'stateful-unit-branch',
    );
    expect(
      classifyUnitExecutionMode([
        makeTask({ id: 'w1', unitId: 'u', estimatedLines: 4000 }),
        makeTask({ id: 'w2', unitId: 'u', estimatedLines: 4000 }),
        makeTask({ id: 'w3', unitId: 'u', estimatedLines: 4000 }),
      ]).mode,
    ).toBe('wide-unit');
  });
});
