import { describe, it, expect } from 'vitest';
import { FlowCycleError } from '@cadre-dev/framework/flow';
import type { FrozenPlan, TaskSpec } from '../../src/spec/index.js';
import {
  classifyUnitExecutionMode,
  computeEffectiveParallelWidth,
  computeUnitPriorities,
  estimateUnitDagCriticalPath,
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
    expect(serial.serializationRatio).toBe(1);

    // Single task is trivially unserialized
    expect(computeEffectiveParallelWidth([makeTask({ id: 'solo', unitId: 'u' })])).toEqual({
      totalTasks: 1,
      maxConcurrentTasks: 1,
      criticalPathLength: 1,
      effectiveParallelWidth: 1,
      serializationRatio: 0,
    });

    // Two parallel chains of 2 tasks: CP=2, totalTasks=4 => (2-1)/(4-1) = 0.333
    const twoByTwo = computeEffectiveParallelWidth([
      makeTask({ id: 'a1', unitId: 'u' }),
      makeTask({ id: 'a2', unitId: 'u', dependsOn: ['a1'] }),
      makeTask({ id: 'b1', unitId: 'u' }),
      makeTask({ id: 'b2', unitId: 'u', dependsOn: ['b1'] }),
    ]);
    expect(twoByTwo.criticalPathLength).toBe(2);
    expect(twoByTwo.effectiveParallelWidth).toBe(2);
    expect(twoByTwo.serializationRatio).toBe(0.333);

    // Wide DAG (10 parallel chains of 10 = 100 tasks, CP=10) must NOT collapse to 1 - 1/CP (0.9)
    const wideChainTasks: TaskSpec[] = [];
    for (let lane = 0; lane < 10; lane++) {
      for (let step = 0; step < 10; step++) {
        wideChainTasks.push(
          makeTask({
            id: `l${lane}-s${step}`,
            unitId: 'u',
            dependsOn: step > 0 ? [`l${lane}-s${step - 1}`] : [],
          }),
        );
      }
    }
    const wideChains = computeEffectiveParallelWidth(wideChainTasks);
    expect(wideChains.totalTasks).toBe(100);
    expect(wideChains.criticalPathLength).toBe(10);
    expect(wideChains.maxConcurrentTasks).toBe(10);
    expect(wideChains.effectiveParallelWidth).toBe(10);
    expect(wideChains.serializationRatio).toBe(0.091);

    // 10-task pure serial chain has same CP=10 but serializationRatio=1.0
    const serial10 = computeEffectiveParallelWidth(
      Array.from({ length: 10 }, (_, i) =>
        makeTask({ id: `c${i}`, unitId: 'u', dependsOn: i > 0 ? [`c${i - 1}`] : [] }),
      ),
    );
    expect(serial10.criticalPathLength).toBe(10);
    expect(serial10.serializationRatio).toBe(1);
    expect(wideChains.serializationRatio).toBeLessThan(serial10.serializationRatio);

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

  it('estimates execution-aware unit-DAG critical path for stateful vs wide-unit modes and tied longest paths', () => {
    // Unit graph:
    //   core (stateful, 3 tasks => cost 3)
    //     -> left (wide-unit: 12 independent tasks, 12k lines, intraCP=1, concurrency=4 => cost 2 + max(1, ceil(12/4)) = 5)
    //     -> right (stateful, 5 tasks => cost 5)
    //   left, right -> app (stateful, 4 tasks => cost 4)
    // Tied longest paths: [core, left, app] (cost 12) and [core, right, app] (cost 12).
    // Intersection of ALL tied longest paths: ONLY [core, app]!
    const wideLeftTasks = Array.from({ length: 12 }, (_, i) =>
      makeTask({ id: `left-${i}`, unitId: 'left', estimatedLines: 1000 }),
    );
    const rightTasks = Array.from({ length: 5 }, (_, i) =>
      makeTask({
        id: `right-${i}`,
        unitId: 'right',
        estimatedLines: 400,
        dependsOn: i > 0 ? [`right-${i - 1}`] : [],
      }),
    );
    const plan = makePlan(
      [
        { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['a.c'], dependsOn: [] },
        { id: 'left', name: 'Left', targetPath: 'crates/left', sourceFiles: ['b.c'], dependsOn: ['core'] },
        { id: 'right', name: 'Right', targetPath: 'crates/right', sourceFiles: ['c.c'], dependsOn: ['core'] },
        { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['d.c'], dependsOn: ['left', 'right'] },
      ],
      [
        makeTask({ id: 'core-1', unitId: 'core', estimatedLines: 500 }),
        makeTask({ id: 'core-2', unitId: 'core', estimatedLines: 500 }),
        makeTask({ id: 'core-3', unitId: 'core', estimatedLines: 500 }),
        ...wideLeftTasks,
        ...rightTasks,
        makeTask({ id: 'app-1', unitId: 'app', estimatedLines: 250 }),
        makeTask({ id: 'app-2', unitId: 'app', estimatedLines: 250 }),
        makeTask({ id: 'app-3', unitId: 'app', estimatedLines: 250 }),
        makeTask({ id: 'app-4', unitId: 'app', estimatedLines: 250 }),
      ],
    );

    const report = estimateUnitDagCriticalPath(plan, 4);
    expect(report.totalEstimatedCost).toBe(12);
    expect(report.unitsOnAllCriticalPaths).toEqual(['app', 'core']);
    expect(report.criticalPaths).toEqual([
      ['core', 'left', 'app'],
      ['core', 'right', 'app'],
    ]);

    const byId = new Map(report.units.map((u) => [u.unitId, u]));
    expect(byId.get('left')).toMatchObject({
      mode: 'wide-unit',
      estimatedCost: 5,
      taskCount: 12,
      intraUnitCriticalPathLength: 1,
      onAllCriticalPaths: false,
    });
    expect(byId.get('right')).toMatchObject({
      mode: 'stateful-unit-branch',
      estimatedCost: 5,
      taskCount: 5,
      onAllCriticalPaths: false,
    });
    expect(byId.get('core')?.onAllCriticalPaths).toBe(true);
    expect(byId.get('app')?.onAllCriticalPaths).toBe(true);
    expect(byId.get('app')?.cpShare).toBeCloseTo(4 / 12, 6);
    expect(byId.get('left')?.lineShare).toBeCloseTo(12_000 / 16_500, 6);

    // Wide-unit cost also respects intra-unit critical path when deeper than ceil(tasks / concurrency)
    const deepWideTasks = [
      makeTask({ id: 'dw-1', unitId: 'deep', estimatedLines: 2500 }),
      makeTask({ id: 'dw-2', unitId: 'deep', estimatedLines: 2500, dependsOn: ['dw-1'] }),
      makeTask({ id: 'dw-3', unitId: 'deep', estimatedLines: 2500, dependsOn: ['dw-2'] }),
      makeTask({ id: 'dw-4', unitId: 'deep', estimatedLines: 2500, dependsOn: ['dw-3'] }),
      makeTask({ id: 'dw-p1', unitId: 'deep', estimatedLines: 1000 }),
      makeTask({ id: 'dw-p2', unitId: 'deep', estimatedLines: 1000 }),
    ];
    const deepPlan = makePlan(
      [{ id: 'deep', name: 'Deep', targetPath: 'crates/deep', sourceFiles: ['x.c'], dependsOn: [] }],
      deepWideTasks,
    );
    const deepReport = estimateUnitDagCriticalPath(deepPlan, 4);
    // maxWidth=3, lines=12000 => wide-unit; intraCP=4 > ceil(6/4)=2 => cost = 2 + 4 = 6
    expect(deepReport.totalEstimatedCost).toBe(6);
    expect(deepReport.units[0]?.mode).toBe('wide-unit');
    expect(deepReport.units[0]?.onAllCriticalPaths).toBe(true);

    // Disjoint tied chains: neither chain lies on ALL critical paths
    const disjointTied = makePlan(
      [
        { id: 'c1', name: 'C1', targetPath: 'crates/c1', sourceFiles: ['1.c'], dependsOn: [] },
        { id: 'c2', name: 'C2', targetPath: 'crates/c2', sourceFiles: ['2.c'], dependsOn: [] },
      ],
      [
        makeTask({ id: 't1', unitId: 'c1' }),
        makeTask({ id: 't2', unitId: 'c1' }),
        makeTask({ id: 't3', unitId: 'c2' }),
        makeTask({ id: 't4', unitId: 'c2' }),
      ],
    );
    const disjointReport = estimateUnitDagCriticalPath(disjointTied, 4);
    expect(disjointReport.totalEstimatedCost).toBe(2);
    expect(disjointReport.unitsOnAllCriticalPaths).toEqual([]);
    expect(disjointReport.units.every((u) => !u.onAllCriticalPaths)).toBe(true);
  });

  it('selects zero-spine parallel wide-unit mode for mid-sized disjoint parallel units (including with Zod default thresholds) and rejects nested ownedPaths or net-negative deep wide units', () => {
    // 6-task, 6k-LOC unit with 6 independent disjoint leaves -> wide-unit with zeroSpine=true even with explicit default thresholds
    const midParallel = Array.from({ length: 6 }, (_, i) =>
      makeTask({ id: `proto-${i}`, unitId: 'proto', estimatedLines: 1000 }),
    );
    const midDecision = classifyUnitExecutionMode(midParallel, { minParallelWidth: 3, minEstimatedLines: 10_000 });
    expect(midDecision.mode).toBe('wide-unit');
    expect(midDecision.zeroSpine).toBe(true);

    // Nested ownedPaths (ancestor directory + child file across tasks) must NOT qualify for zero-spine parallel mode
    const nestedOwned = [
      makeTask({ id: 'n1', unitId: 'nested', estimatedLines: 1500, ownedPaths: ['crates/nested/src/'] }),
      makeTask({ id: 'n2', unitId: 'nested', estimatedLines: 1500, ownedPaths: ['crates/nested/src/a.rs'] }),
      makeTask({ id: 'n3', unitId: 'nested', estimatedLines: 1500, ownedPaths: ['crates/nested/src/b.rs'] }),
    ];
    expect(classifyUnitExecutionMode(nestedOwned).mode).toBe('stateful-unit-branch');

    // 13-task, 26k-LOC nearly serial chain (depth=12, width=2 -> 2+12=14 > 13) stays stateful-unit-branch
    const nearlySerial = Array.from({ length: 13 }, (_, i) =>
      makeTask({
        id: `st-${i}`,
        unitId: 'storage',
        estimatedLines: 2000,
        dependsOn: i === 0 ? [] : i === 1 ? [] : [`st-${i - 1}`],
      }),
    );
    expect(classifyUnitExecutionMode(nearlySerial).mode).toBe('stateful-unit-branch');
  });
});
