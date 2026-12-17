import { describe, it, expect, vi } from 'vitest';
import { FlowCycleError, FlowRunner, PriorityWorkerPool } from '@cadre-dev/framework/flow';
import type { FrozenPlan, TaskSpec } from '../../src/spec/index.js';
import {
  createStage3WorkerPool,
  classifyUnitExecutionMode,
  compareWorkPriority,
  computeEffectiveParallelWidth,
  computeIntraUnitTaskPriorities,
  computeStage3SchedulePriorities,
  computeTaskDurationWeight,
  computeUnitPriorities,
  estimateUnitDagCriticalPath,
  orderUnitTasksByCriticalPath,
  runUnitDagStage3,
  topologicalOrderOrThrow,
  type WorkPriorityKey,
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

  it('delegates weighted ready admission to Cadre and skips completed units without blocking their dependents', async () => {
    const plan = makePlan(
      [
        { id: 'already-done', name: 'Done', targetPath: 'crates/done', sourceFiles: [], dependsOn: [] },
        { id: 'low', name: 'Low', targetPath: 'crates/low', sourceFiles: [], dependsOn: [] },
        { id: 'root', name: 'Root', targetPath: 'crates/root', sourceFiles: [], dependsOn: [] },
        { id: 'newly-ready', name: 'New', targetPath: 'crates/new', sourceFiles: [], dependsOn: ['root', 'already-done'] },
        { id: 'sink', name: 'Sink', targetPath: 'crates/sink', sourceFiles: [], dependsOn: ['newly-ready'] },
      ],
      [
        makeTask({ id: 'low', unitId: 'low', estimatedLines: 100 }),
        makeTask({ id: 'root', unitId: 'root', estimatedLines: 100 }),
        makeTask({ id: 'new', unitId: 'newly-ready', estimatedLines: 4000 }),
        makeTask({ id: 'sink', unitId: 'sink', estimatedLines: 4000 }),
      ],
    );
    const runner = vi.spyOn(FlowRunner.prototype, 'run');
    try {
      const order: string[] = [];
      const results = await runUnitDagStage3(plan, async (unit) => {
        order.push(unit.id);
        return unit.id;
      }, { concurrency: 1, preCompletedUnitIds: new Set(['already-done']) });
      expect(order).toEqual(['root', 'newly-ready', 'sink', 'low']);
      expect([...results.keys()]).toEqual(order);
      expect(runner).toHaveBeenCalledOnce();
      expect(runner.mock.calls[0]?.[2]).toMatchObject({ concurrentNodes: true, concurrency: 1 });
      expect(runner.mock.calls[0]?.[0].nodes).toHaveLength(4);
      expect(createStage3WorkerPool(1)).toBeInstanceOf(PriorityWorkerPool);
    } finally {
      runner.mockRestore();
    }
  });

  it('preserves domain failure and cancellation behavior when Cadre stops a unit DAG', async () => {
    const plan = makePlan(
      [
        { id: 'root', name: 'Root', targetPath: 'crates/root', sourceFiles: [], dependsOn: [] },
        { id: 'child', name: 'Child', targetPath: 'crates/child', sourceFiles: [], dependsOn: ['root'] },
      ],
      [],
    );
    const failed = new Error('migration unit failed');
    await expect(runUnitDagStage3(plan, async () => { throw failed; }, { concurrency: 1 })).rejects.toBe(failed);

    const controller = new AbortController();
    const running = runUnitDagStage3(plan, async () => {
      controller.abort();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      return 'late';
    }, { concurrency: 1, signal: controller.signal });
    await expect(running).rejects.toThrow('Stage 3 unit scheduler aborted');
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

  it('weights serialized stateful units ahead of larger parallel wide units and prioritizes wide units feeding deep downstream chains', () => {
    // Task duration weight includes W_base=400 and difficulty multipliers (0.85 / 1.0 / 1.35)
    expect(computeTaskDurationWeight({ estimatedLines: 100, difficulty: 'low' })).toBe(485);
    expect(computeTaskDurationWeight({ estimatedLines: 100, difficulty: 'medium' })).toBe(500);
    expect(computeTaskDurationWeight({ estimatedLines: 100, difficulty: 'high' })).toBe(535);

    // Scenario A: Serialized stateful unit (6 tasks, 6k LOC total) vs much larger parallel wide unit (12 disjoint leaves, 12k LOC total)
    const statefulTasks = Array.from({ length: 6 }, (_, i) =>
      makeTask({
        id: `ser-${i}`,
        unitId: 'serial-unit',
        estimatedLines: 1000,
        difficulty: 'medium',
        dependsOn: i > 0 ? [`ser-${i - 1}`] : [],
      }),
    );
    const wideTasks = Array.from({ length: 12 }, (_, i) =>
      makeTask({
        id: `wide-${i}`,
        unitId: 'wide-unit',
        estimatedLines: 1000,
        difficulty: 'medium',
      }),
    );
    const planA = makePlan(
      [
        { id: 'wide-unit', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['w.c'], dependsOn: [] },
        { id: 'serial-unit', name: 'Serial', targetPath: 'crates/serial', sourceFiles: ['s.c'], dependsOn: [] },
      ],
      [...wideTasks, ...statefulTasks],
    );

    const priosA = computeUnitPriorities(planA);
    expect(priosA.map((p) => p.unitId)).toEqual(['serial-unit', 'wide-unit']);
    expect(priosA[0]!.mode).toBe('stateful-unit-branch');
    expect(priosA[1]!.mode).toBe('wide-unit');
    expect(priosA[0]!.criticalPathWeight).toBeGreaterThan(priosA[1]!.criticalPathWeight);

    // Scenario B: Wide unit feeding a deep serialized downstream chain beats a standalone stateful unit
    const downstreamChain = Array.from({ length: 5 }, (_, i) =>
      makeTask({
        id: `ds-${i}`,
        unitId: 'downstream-serial',
        estimatedLines: 800,
        difficulty: 'medium',
        dependsOn: i > 0 ? [`ds-${i - 1}`] : [],
      }),
    );
    const standaloneStateful = Array.from({ length: 4 }, (_, i) =>
      makeTask({
        id: `solo-${i}`,
        unitId: 'standalone-serial',
        estimatedLines: 800,
        difficulty: 'medium',
        dependsOn: i > 0 ? [`solo-${i - 1}`] : [],
      }),
    );
    const planB = makePlan(
      [
        { id: 'wide-feeder', name: 'Wide Feeder', targetPath: 'crates/feeder', sourceFiles: ['f.c'], dependsOn: [] },
        { id: 'downstream-serial', name: 'Downstream', targetPath: 'crates/ds', sourceFiles: ['d.c'], dependsOn: ['wide-feeder'] },
        { id: 'standalone-serial', name: 'Standalone', targetPath: 'crates/solo', sourceFiles: ['s.c'], dependsOn: [] },
      ],
      [
        ...Array.from({ length: 10 }, (_, i) =>
          makeTask({ id: `wf-${i}`, unitId: 'wide-feeder', estimatedLines: 1200, difficulty: 'medium' }),
        ),
        ...downstreamChain,
        ...standaloneStateful,
      ],
    );
    const priosB = computeUnitPriorities(planB);
    expect(priosB[0]!.unitId).toBe('wide-feeder');
    expect(priosB[1]!.unitId).toBe('downstream-serial');
    expect(priosB[2]!.unitId).toBe('standalone-serial');
  });

  it('orders intra-unit tasks by critical path (chains ahead of alphabetical leaves, 5 small serial ahead of 1 larger leaf, LPT for heavier/harder leaves)', () => {
    // 4-task chain (z-head -> z-2 -> z-3 -> z-tail) vs alphabetically-earlier isolated leaves (a-leaf, b-leaf)
    const chainAndLeaves = [
      makeTask({ id: 'a-leaf', unitId: 'u', estimatedLines: 200, difficulty: 'low' }),
      makeTask({ id: 'b-leaf', unitId: 'u', estimatedLines: 200, difficulty: 'high' }),
      makeTask({ id: 'z-head', unitId: 'u', estimatedLines: 100, difficulty: 'low' }),
      makeTask({ id: 'z-2', unitId: 'u', estimatedLines: 100, difficulty: 'low', dependsOn: ['z-head'] }),
      makeTask({ id: 'z-3', unitId: 'u', estimatedLines: 100, difficulty: 'low', dependsOn: ['z-2'] }),
      makeTask({ id: 'z-tail', unitId: 'u', estimatedLines: 100, difficulty: 'low', dependsOn: ['z-3'] }),
    ];
    const intra = computeIntraUnitTaskPriorities(chainAndLeaves);
    expect(intra.get('z-head')!.intraSerialSteps).toBe(4);
    expect(intra.get('z-head')!.intraDownstreamCount).toBe(3);

    const ordered = orderUnitTasksByCriticalPath(chainAndLeaves);
    // Multi-step chain prefixes (z-head, z-2, z-3) run ahead of isolated leaves; once down to
    // terminal 1-step leaves, LPT orders them by duration weight: b-leaf (670) > a-leaf (570) > z-tail (485).
    expect(ordered.map((t) => t.id)).toEqual(['z-head', 'z-2', 'z-3', 'b-leaf', 'a-leaf', 'z-tail']);

    // 5 small serialized tasks (5 x 100 LOC, low) outweigh 1 larger standalone leaf (1 x 1200 LOC, medium) because of W_base=400
    const fiveSmallVsOneLarge = [
      makeTask({ id: 'a-large', unitId: 'u', estimatedLines: 1200, difficulty: 'medium' }),
      makeTask({ id: 's1', unitId: 'u', estimatedLines: 100, difficulty: 'low' }),
      makeTask({ id: 's2', unitId: 'u', estimatedLines: 100, difficulty: 'low', dependsOn: ['s1'] }),
      makeTask({ id: 's3', unitId: 'u', estimatedLines: 100, difficulty: 'low', dependsOn: ['s2'] }),
      makeTask({ id: 's4', unitId: 'u', estimatedLines: 100, difficulty: 'low', dependsOn: ['s3'] }),
      makeTask({ id: 's5', unitId: 'u', estimatedLines: 100, difficulty: 'low', dependsOn: ['s4'] }),
    ];
    const smallChainOrder = orderUnitTasksByCriticalPath(fiveSmallVsOneLarge);
    expect(smallChainOrder[0]!.id).toBe('s1');
    expect(smallChainOrder.indexOf(smallChainOrder.find((t) => t.id === 's1')!)).toBeLessThan(
      smallChainOrder.findIndex((t) => t.id === 'a-large'),
    );
  });

  it('decays stateful task priorities monotonically and computes exact remaining serialized tails for all Stage 3 work items', () => {
    const plan = makePlan(
      [
        { id: 'stateful', name: 'Stateful', targetPath: 'crates/st', sourceFiles: ['s.c'], dependsOn: [] },
        { id: 'wide', name: 'Wide', targetPath: 'crates/w', sourceFiles: ['w.c'], dependsOn: [] },
        { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['a.c'], dependsOn: ['stateful', 'wide'] },
      ],
      [
        makeTask({ id: 'st-1', unitId: 'stateful', estimatedLines: 200, difficulty: 'medium' }),
        makeTask({ id: 'st-2', unitId: 'stateful', estimatedLines: 300, difficulty: 'high', dependsOn: ['st-1'] }),
        makeTask({ id: 'st-3', unitId: 'stateful', estimatedLines: 150, difficulty: 'low', dependsOn: ['st-2'] }),
        makeTask({ id: 'w-a', unitId: 'wide', estimatedLines: 3500, difficulty: 'medium' }),
        makeTask({ id: 'w-b', unitId: 'wide', estimatedLines: 3500, difficulty: 'medium' }),
        makeTask({ id: 'w-c', unitId: 'wide', estimatedLines: 3500, difficulty: 'high' }),
        makeTask({ id: 'w-c2', unitId: 'wide', estimatedLines: 500, difficulty: 'low', dependsOn: ['w-c'] }),
        makeTask({ id: 'app-1', unitId: 'app', estimatedLines: 400, difficulty: 'medium', dependsOn: ['st-3', 'w-c2'] }),
      ],
    );

    const schedule = computeStage3SchedulePriorities(plan);

    // Stateful task priorities strictly decay t0 > t1 > t2 > unit gate
    const p1 = schedule.getStatefulTaskPriority('stateful', 'st-1');
    const p2 = schedule.getStatefulTaskPriority('stateful', 'st-2');
    const p3 = schedule.getStatefulTaskPriority('stateful', 'st-3');
    const pGate = schedule.getUnitGatePriority('stateful', 'audit:0');

    expect(compareWorkPriority(p1, p2)).toBeLessThan(0);
    expect(compareWorkPriority(p2, p3)).toBeLessThan(0);
    expect(compareWorkPriority(p3, pGate)).toBeLessThan(0);
    expect(p1.criticalPathTail - p2.criticalPathTail).toBe(p1.selfWeight);
    expect(p2.criticalPathTail - p3.criticalPathTail).toBe(p2.selfWeight);
    expect(p1.remainingSerialSteps).toBe(p2.remainingSerialSteps + 1);
    expect(p2.remainingSerialSteps).toBe(p3.remainingSerialSteps + 1);
    expect(p3.remainingSerialSteps).toBe(pGate.remainingSerialSteps + 1);

    // Wide-unit spine > chain-head leaf (w-c) > isolated leaf (w-a) > integrate > unit gate
    const wSpine = schedule.getWideSpinePriority('wide');
    const wChainHead = schedule.getWideLeafPriority('wide', 'w-c');
    const wIso = schedule.getWideLeafPriority('wide', 'w-a');
    const wInt = schedule.getWideIntegratePriority('wide');
    const wGate = schedule.getUnitGatePriority('wide', 'audit:0');

    expect(compareWorkPriority(wSpine, wChainHead)).toBeLessThan(0);
    expect(compareWorkPriority(wChainHead, wIso)).toBeLessThan(0);
    expect(compareWorkPriority(wIso, wInt)).toBeLessThan(0);
    expect(compareWorkPriority(wInt, wGate)).toBeLessThan(0);
    expect(wChainHead.downstreamTransitiveWork).toBe(1 + 1); // w-c2 + app-1
  });

  it('PriorityWorkerPool dispatches highest-priority waiters ahead of FIFO, enforces capacity, tie-breaks deterministically, and evicts aborted waiters immediately', async () => {
    const pool = createStage3WorkerPool(1);
    const makeKey = (
      workId: string,
      criticalPathTail: number,
      remainingSerialSteps = 1,
      downstreamTransitiveWork = 0,
      selfWeight = 400,
    ): WorkPriorityKey => ({
      criticalPathTail,
      remainingSerialSteps,
      downstreamTransitiveWork,
      selfWeight,
      workId,
    });

    let releaseBlocker!: () => void;
    const blockerDone = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    const order: string[] = [];
    let maxActive = 0;

    const track = (label: string, key: WorkPriorityKey, signal?: AbortSignal) =>
      pool.run(
        key,
        async () => {
          maxActive = Math.max(maxActive, pool.activeCount);
          order.push(label);
          return label;
        },
        signal,
      );

    // Occupy the single slot
    const pBlocker = pool.run(makeKey('blocker', 100), async () => {
      maxActive = Math.max(maxActive, pool.activeCount);
      await blockerDone;
      order.push('blocker');
    });

    // Queue items in intentionally non-priority (FIFO-unfavorable) order
    const abortController = new AbortController();
    const pLow = track('low', makeKey('low', 500));
    const pAborted = track('aborted', makeKey('aborted', 9999), abortController.signal);
    const pTieB = track('tie-b', makeKey('tie-b', 2000, 3, 2, 500));
    const pTieA = track('tie-a', makeKey('tie-a', 2000, 3, 2, 500));
    const pHigh = track('high', makeKey('high', 5000, 5, 4, 600));

    expect(pool.activeCount).toBe(1);
    expect(pool.pendingCount).toBe(5);

    // Abort queued high-priority waiter -> must reject immediately and drop pendingCount without consuming a slot
    abortController.abort(new Error('cancelled while queued'));
    await expect(pAborted).rejects.toThrow('cancelled while queued');
    expect(pool.pendingCount).toBe(4);
    expect(pool.activeCount).toBe(1);

    // Pre-aborted signal rejects immediately before enqueueing
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(track('never', makeKey('never', 10_000), preAborted.signal)).rejects.toThrow(/aborted/i);
    expect(pool.pendingCount).toBe(4);

    // Release blocker and verify strict priority dispatch + deterministic workId ASC tie-break
    releaseBlocker();
    await Promise.all([pBlocker, pLow, pTieB, pTieA, pHigh]);

    expect(maxActive).toBe(1);
    expect(pool.activeCount).toBe(0);
    expect(pool.pendingCount).toBe(0);
    expect(order).toEqual(['blocker', 'high', 'tie-a', 'tie-b', 'low']);
  });

  it('computes consistent zero-spine wide-unit priorities, empty/single-task units, and diamond DAGs without double-counting shared descendants', () => {
    // 1. Zero-spine wide-unit (4 disjoint 1000-LOC leaves = 4k LOC, below 10k full-wide threshold)
    //    feeding a downstream unit `sink` (2 tasks).
    const zeroSpinePlan = makePlan(
      [
        { id: 'zero', name: 'Zero', targetPath: 'crates/zero', sourceFiles: ['z0.c', 'z1.c', 'z2.c', 'z3.c'], dependsOn: [] },
        { id: 'sink', name: 'Sink', targetPath: 'crates/sink', sourceFiles: ['s1.c', 's2.c'], dependsOn: ['zero'] },
      ],
      [
        makeTask({ id: 'z0', unitId: 'zero', estimatedLines: 1000, difficulty: 'medium' }),
        makeTask({ id: 'z1', unitId: 'zero', estimatedLines: 1000, difficulty: 'medium' }),
        makeTask({ id: 'z2', unitId: 'zero', estimatedLines: 1000, difficulty: 'medium' }),
        makeTask({ id: 'z3', unitId: 'zero', estimatedLines: 1000, difficulty: 'medium' }),
        makeTask({ id: 's1', unitId: 'sink', estimatedLines: 300, difficulty: 'medium', dependsOn: ['z0'] }),
        makeTask({ id: 's2', unitId: 'sink', estimatedLines: 300, difficulty: 'medium', dependsOn: ['s1'] }),
      ],
    );
    const zeroSched = computeStage3SchedulePriorities(zeroSpinePlan);
    const zeroInfo = zeroSched.unitsById.get('zero')!;
    const sinkInfo = zeroSched.unitsById.get('sink')!;
    expect(zeroInfo.modeDecision.mode).toBe('wide-unit');
    expect(zeroInfo.modeDecision.zeroSpine).toBe(true);

    const zLeaf = zeroSched.getWideLeafPriority('zero', 'z0');
    const zInt = zeroSched.getWideIntegratePriority('zero');
    const zGate = zeroSched.getUnitGatePriority('zero');

    // Zero-spine Step C integrate retains a non-zero weight (200) and 1 serial step so priorities
    // decay strictly monotonically: Step B leaf > Step C integrate > Unit Gate.
    expect(zInt.selfWeight).toBe(200);
    expect(zInt.remainingSerialSteps).toBe(2 + sinkInfo.unitSerialStepsTail);
    expect(zGate.remainingSerialSteps).toBe(1 + sinkInfo.unitSerialStepsTail);
    expect(zLeaf.remainingSerialSteps).toBe(3 + sinkInfo.unitSerialStepsTail);
    expect(zInt.criticalPathTail).toBe(zGate.criticalPathTail + 200);
    expect(compareWorkPriority(zLeaf, zInt)).toBeLessThan(0);
    expect(compareWorkPriority(zInt, zGate)).toBeLessThan(0);

    // 2. Empty and single-task units
    const edgePlan = makePlan(
      [
        { id: 'empty', name: 'Empty', targetPath: 'crates/empty', sourceFiles: [], dependsOn: [] },
        { id: 'solo', name: 'Solo', targetPath: 'crates/solo', sourceFiles: ['solo.c'], dependsOn: [] },
      ],
      [makeTask({ id: 'solo-1', unitId: 'solo', estimatedLines: 200, difficulty: 'medium' })],
    );
    expect(computeIntraUnitTaskPriorities([]).size).toBe(0);
    expect(orderUnitTasksByCriticalPath([])).toEqual([]);
    const edgeSched = computeStage3SchedulePriorities(edgePlan);
    expect(edgeSched.unitsById.get('empty')!.orderedTasks).toEqual([]);
    expect(edgeSched.unitsById.get('empty')!.unitSerialStepsTail).toBe(1);
    expect(edgeSched.getUnitGatePriority('empty').remainingSerialSteps).toBe(1);
    const soloTaskPrio = edgeSched.getStatefulTaskPriority('solo', 'solo-1');
    const soloGatePrio = edgeSched.getUnitGatePriority('solo');
    expect(soloTaskPrio.remainingSerialSteps).toBe(2);
    expect(soloTaskPrio.downstreamTransitiveWork).toBe(0);
    expect(compareWorkPriority(soloTaskPrio, soloGatePrio)).toBeLessThan(0);

    // 3. Intra-unit and inter-unit diamond DAGs must NOT double-count shared descendants
    const intraDiamondTasks = [
      makeTask({ id: 'd-root', unitId: 'u', estimatedLines: 100 }),
      makeTask({ id: 'd-left', unitId: 'u', estimatedLines: 100, dependsOn: ['d-root'] }),
      makeTask({ id: 'd-right', unitId: 'u', estimatedLines: 100, dependsOn: ['d-root'] }),
      makeTask({ id: 'd-join', unitId: 'u', estimatedLines: 100, dependsOn: ['d-left', 'd-right'] }),
    ];
    const intraDiamond = computeIntraUnitTaskPriorities(intraDiamondTasks);
    expect(intraDiamond.get('d-root')!.intraDownstreamCount).toBe(3);
    expect(intraDiamond.get('d-left')!.intraDownstreamCount).toBe(1);
    expect(intraDiamond.get('d-right')!.intraDownstreamCount).toBe(1);
    expect(intraDiamond.get('d-join')!.intraDownstreamCount).toBe(0);

    const interDiamondPlan = makePlan(
      [
        { id: 'u-root', name: 'Root', targetPath: 'crates/root', sourceFiles: ['r.c'], dependsOn: [] },
        { id: 'u-left', name: 'Left', targetPath: 'crates/left', sourceFiles: ['l.c'], dependsOn: ['u-root'] },
        { id: 'u-right', name: 'Right', targetPath: 'crates/right', sourceFiles: ['ri.c'], dependsOn: ['u-root'] },
        { id: 'u-sink', name: 'Sink', targetPath: 'crates/sink', sourceFiles: ['s1.c', 's2.c'], dependsOn: ['u-left', 'u-right'] },
      ],
      [
        makeTask({ id: 'r1', unitId: 'u-root' }),
        makeTask({ id: 'l1', unitId: 'u-left', dependsOn: ['r1'] }),
        makeTask({ id: 'ri1', unitId: 'u-right', dependsOn: ['r1'] }),
        makeTask({ id: 's1', unitId: 'u-sink', dependsOn: ['l1', 'ri1'] }),
        makeTask({ id: 's2', unitId: 'u-sink', dependsOn: ['s1'] }),
      ],
    );
    const interSched = computeStage3SchedulePriorities(interDiamondPlan);
    const rootUnitPrio = interSched.unitPriorities.find((p) => p.unitId === 'u-root')!;
    expect(rootUnitPrio.downstreamUnitCount).toBe(3);
    expect(rootUnitPrio.downstreamTransitiveTasks).toBe(4);
    expect(interSched.getUnitGatePriority('u-root').downstreamTransitiveWork).toBe(4);
  });

  it('PriorityWorkerPool releases slot on throwing fn and prevents microtask abort race after slot handoff', async () => {
    const makeKey = (workId: string, criticalPathTail: number): WorkPriorityKey => ({
      criticalPathTail,
      remainingSerialSteps: 1,
      downstreamTransitiveWork: 0,
      selfWeight: 400,
      workId,
    });

    // 1. Exception safety: throwing fn releases the slot and dispatches highest-priority waiter next
    const errPool = createStage3WorkerPool(1);
    let triggerFail!: () => void;
    const failGate = new Promise<void>((r) => {
      triggerFail = r;
    });
    const execOrder: string[] = [];

    const pFail = errPool.run(makeKey('failing', 100), async () => {
      await failGate;
      throw new Error('worker boom');
    });
    const pLow = errPool.run(makeKey('low', 200), async () => {
      execOrder.push('low');
      return 'low';
    });
    const pHigh = errPool.run(makeKey('high', 5000), async () => {
      execOrder.push('high');
      return 'high';
    });

    triggerFail();
    await expect(pFail).rejects.toThrow('worker boom');
    await expect(Promise.all([pLow, pHigh])).resolves.toEqual(['low', 'high']);
    expect(execOrder).toEqual(['high', 'low']);
    expect(errPool.activeCount).toBe(0);
    expect(errPool.pendingCount).toBe(0);

    // 2. Microtask abort race: aborting signal AFTER releaseSlot() calls grant() and BEFORE
    //    waiter's microtask executes fn() must skip fn() and release the transferred slot to the next waiter.
    const racePool = createStage3WorkerPool(1);
    const raceAbort = new AbortController();
    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    let racedFnCalled = false;
    let pendingCountAtAbort = -1;

    const pBlocker = racePool.run(makeKey('blocker', 10), async () => {
      await blockerGate;
      // Schedule abort to run AFTER `finally { this.releaseSlot(); }` dequeues & grants `raced`,
      // but BEFORE `raced`'s resumption microtask enters `try { ... }`.
      queueMicrotask(() => {
        queueMicrotask(() => {
          pendingCountAtAbort = racePool.pendingCount;
          raceAbort.abort(new Error('raced after grant'));
        });
      });
    });

    const pRaced = racePool.run(
      makeKey('raced', 5000),
      async () => {
        racedFnCalled = true;
        return 'should-not-run';
      },
      raceAbort.signal,
    );
    const pFallback = racePool.run(makeKey('fallback', 100), async () => 'fallback-ran');

    expect(racePool.pendingCount).toBe(2);
    releaseBlocker();

    await pBlocker;
    await expect(pRaced).rejects.toThrow('raced after grant');
    await expect(pFallback).resolves.toBe('fallback-ran');
    expect(pendingCountAtAbort).toBe(1); // proves `raced` was already dequeued & granted before abort fired
    expect(racedFnCalled).toBe(false);
    expect(racePool.activeCount).toBe(0);
    expect(racePool.pendingCount).toBe(0);
  });

  it('getStatefulTaskPriority excludes already-completed tasks on non-prefix WIP resume', () => {
    const plan = makePlan(
      [
        { id: 'u', name: 'U', targetPath: 'crates/u', sourceFiles: ['t1.c', 't2.c', 't3.c', 't4.c'], dependsOn: [] },
        { id: 'down', name: 'Down', targetPath: 'crates/down', sourceFiles: ['d1.c', 'd2.c'], dependsOn: ['u'] },
      ],
      [
        makeTask({ id: 't1', unitId: 'u', estimatedLines: 500, difficulty: 'high' }),
        makeTask({ id: 't2', unitId: 'u', estimatedLines: 400, difficulty: 'medium' }),
        makeTask({ id: 't3', unitId: 'u', estimatedLines: 300, difficulty: 'medium' }),
        makeTask({ id: 't4', unitId: 'u', estimatedLines: 100, difficulty: 'low' }),
        makeTask({ id: 'd1', unitId: 'down', estimatedLines: 200, difficulty: 'medium', dependsOn: ['t1'] }),
        makeTask({ id: 'd2', unitId: 'down', estimatedLines: 200, difficulty: 'medium', dependsOn: ['d1'] }),
      ],
    );
    const schedule = computeStage3SchedulePriorities(plan);
    expect(schedule.unitsById.get('u')!.orderedTasks.map((t) => t.id)).toEqual(['t1', 't2', 't3', 't4']);

    const w3 = computeTaskDurationWeight({ estimatedLines: 300, difficulty: 'medium' });
    const fullP2 = schedule.getStatefulTaskPriority('u', 't2');
    const prefixP2 = schedule.getStatefulTaskPriority('u', 't2', new Set(['t1']));
    const nonPrefixP2 = schedule.getStatefulTaskPriority('u', 't2', new Set(['t1', 't3']));
    const selfIncludedP2 = schedule.getStatefulTaskPriority('u', 't2', new Set(['t1', 't2', 't3']));

    // Prefix completion matches the O(1) suffix fast path identically
    expect(prefixP2).toEqual(fullP2);

    // Non-prefix resume skips already-completed `t3` in criticalPathTail, remainingSerialSteps, and downstreamTransitiveWork
    expect(nonPrefixP2.criticalPathTail).toBe(fullP2.criticalPathTail - w3);
    expect(nonPrefixP2.remainingSerialSteps).toBe(fullP2.remainingSerialSteps - 1);
    expect(nonPrefixP2.downstreamTransitiveWork).toBe(fullP2.downstreamTransitiveWork - 1);
    expect(nonPrefixP2.selfWeight).toBe(fullP2.selfWeight);

    // Always counts the queried task `t2` itself even if present in completedTaskIds
    expect(selfIncludedP2).toEqual(nonPrefixP2);
  });

  it('PriorityWorkerPool.acquire and yieldTo retain slots with zero gap, preempt cleanly with onBeforeWait, and release safely on abort or error', async () => {
    const makeKey = (workId: string, criticalPathTail: number): WorkPriorityKey => ({
      criticalPathTail,
      remainingSerialSteps: 1,
      downstreamTransitiveWork: 0,
      selfWeight: 400,
      workId,
    });

    const pool = createStage3WorkerPool(1);
    const events: string[] = [];

    const lease = await pool.acquire(makeKey('u1:t1', 3000));
    expect(pool.activeCount).toBe(1);

    // Queue a lower-priority waiter; yieldTo with higher continuation priority retains the slot
    // immediately without invoking onBeforeWait or waking the lower-priority waiter.
    const lowPromise = pool.run(makeKey('low', 1000), async () => {
      events.push('low');
    });
    let onBeforeWaitCalls = 0;
    await lease.yieldTo(makeKey('u1:t2', 2000), undefined, () => {
      onBeforeWaitCalls += 1;
      events.push('unexpected-before-wait');
    });
    expect(onBeforeWaitCalls).toBe(0);
    expect(events).toEqual([]);
    expect(pool.activeCount).toBe(1);
    expect(pool.pendingCount).toBe(1);

    // Queue a strictly higher-priority waiter; yieldTo invokes onBeforeWait BEFORE releasing the
    // slot, lets the high-priority waiter run, and re-acquires ahead of the lower-priority waiter.
    const highPromise = pool.run(makeKey('high', 5000), async () => {
      events.push('high');
    });
    await lease.yieldTo(makeKey('u1:t3', 1500), undefined, () => {
      onBeforeWaitCalls += 1;
      events.push('before-wait');
    });
    events.push('u1:t3-resumed');
    expect(onBeforeWaitCalls).toBe(1);
    expect(events).toEqual(['before-wait', 'high', 'u1:t3-resumed']);
    expect(pool.activeCount).toBe(1);

    // Double release is idempotent and yieldTo after release throws
    lease.release();
    lease.release();
    await expect(lease.yieldTo(makeKey('u1:t4', 1000))).rejects.toThrow(/already been released/i);
    await Promise.all([highPromise, lowPromise]);
    expect(events).toEqual(['before-wait', 'high', 'u1:t3-resumed', 'low']);
    expect(pool.activeCount).toBe(0);
    expect(pool.pendingCount).toBe(0);

    // Pre-aborted yieldTo releases the slot cleanly and dispatches queued waiter
    const lease2 = await pool.acquire(makeKey('holder', 1000));
    const waiterAfterAbort = pool.run(makeKey('after-abort', 500), async () => 'ran-after-abort');
    const abortedCtrl = new AbortController();
    abortedCtrl.abort(new Error('yield aborted'));
    await expect(lease2.yieldTo(makeKey('holder:next', 900), abortedCtrl.signal)).rejects.toThrow(
      'yield aborted',
    );
    await expect(waiterAfterAbort).resolves.toBe('ran-after-abort');
    lease2.release();
    expect(pool.activeCount).toBe(0);

    // Throwing onBeforeWait still releases the slot cleanly and dispatches queued waiter
    const lease3 = await pool.acquire(makeKey('holder3', 1000));
    const waiterAfterErr = pool.run(makeKey('high3', 5000), async () => 'ran-after-err');
    await expect(
      lease3.yieldTo(makeKey('holder3:next', 900), undefined, async () => {
        throw new Error('release lease boom');
      }),
    ).rejects.toThrow('release lease boom');
    await expect(waiterAfterErr).resolves.toBe('ran-after-err');
    lease3.release();
    expect(pool.activeCount).toBe(0);
    expect(pool.pendingCount).toBe(0);
  });

  it('PriorityWorkerPool handles concurrent release/yieldTo without leaking slots and invokes acquire onBeforeWait only when contending', async () => {
    const makeKey = (workId: string, criticalPathTail: number): WorkPriorityKey => ({
      criticalPathTail,
      remainingSerialSteps: 1,
      downstreamTransitiveWork: 0,
      selfWeight: 400,
      workId,
    });

    // 1. release() while yieldTo() is parked in waitForSlot does not leak activeCount and rejects yieldTo()
    {
      const pool = createStage3WorkerPool(1);
      const lease = await pool.acquire(makeKey('holder', 2000));

      let markHighStarted!: () => void;
      const highStarted = new Promise<void>((resolve) => {
        markHighStarted = resolve;
      });
      let finishHigh!: () => void;
      const highDone = new Promise<void>((resolve) => {
        finishHigh = resolve;
      });

      const highPromise = pool.run(makeKey('high', 5000), async () => {
        markHighStarted();
        await highDone;
      });
      const tailPromise = pool.run(makeKey('tail', 500), async () => 'tail-ran');

      const yieldPromise = lease.yieldTo(makeKey('holder:next', 1000));
      await highStarted;
      expect(pool.activeCount).toBe(1);
      expect(pool.pendingCount).toBe(2);

      // Release lease while yieldTo is parked in waitForSlot
      lease.release();
      expect(pool.activeCount).toBe(1);

      finishHigh();
      await expect(yieldPromise).rejects.toThrow(/already been released/i);
      await highPromise;
      await expect(tailPromise).resolves.toBe('tail-ran');
      expect(pool.activeCount).toBe(0);
      expect(pool.pendingCount).toBe(0);
    }

    // 2. Concurrent yieldTo() during onBeforeWait throws without corrupting activeCount
    {
      const pool = createStage3WorkerPool(1);
      const lease = await pool.acquire(makeKey('holder', 2000));
      const events: string[] = [];

      let markBeforeWaitEntered!: () => void;
      const beforeWaitEntered = new Promise<void>((resolve) => {
        markBeforeWaitEntered = resolve;
      });
      let finishBeforeWait!: () => void;
      const beforeWaitGate = new Promise<void>((resolve) => {
        finishBeforeWait = resolve;
      });

      const highPromise = pool.run(makeKey('high', 5000), async () => {
        events.push('high');
      });

      const firstYield = lease.yieldTo(makeKey('holder:next', 1000), undefined, async () => {
        events.push('before-wait');
        markBeforeWaitEntered();
        await beforeWaitGate;
      });

      await beforeWaitEntered;
      await expect(lease.yieldTo(makeKey('holder:concurrent', 1000))).rejects.toThrow(
        /already yielding|not holding/i,
      );
      expect(pool.activeCount).toBe(1);

      finishBeforeWait();
      await firstYield;
      await highPromise;
      expect(events).toEqual(['before-wait', 'high']);
      expect(pool.activeCount).toBe(1);

      lease.release();
      expect(pool.activeCount).toBe(0);
      expect(pool.pendingCount).toBe(0);
    }

    // 3. acquire(..., onBeforeWait) runs onBeforeWait only when waiting (not when immediately available or pre-aborted)
    {
      const pool = createStage3WorkerPool(1);
      let immediateCalls = 0;
      const lease1 = await pool.acquire(makeKey('first', 2000), undefined, () => {
        immediateCalls += 1;
      });
      expect(immediateCalls).toBe(0);
      expect(pool.activeCount).toBe(1);

      let abortedCalls = 0;
      const preAborted = new AbortController();
      preAborted.abort(new Error('pre-aborted acquire'));
      await expect(
        pool.acquire(makeKey('aborted', 1500), preAborted.signal, () => {
          abortedCalls += 1;
        }),
      ).rejects.toThrow('pre-aborted acquire');
      expect(abortedCalls).toBe(0);

      let waitedCalls = 0;
      let markWaitedHookRan!: () => void;
      const waitedHookRan = new Promise<void>((resolve) => {
        markWaitedHookRan = resolve;
      });
      const lease2Promise = pool.acquire(makeKey('second', 1000), undefined, () => {
        waitedCalls += 1;
        markWaitedHookRan();
      });

      await waitedHookRan;
      expect(waitedCalls).toBe(1);
      expect(pool.activeCount).toBe(1);

      lease1.release();
      const lease2 = await lease2Promise;
      expect(pool.activeCount).toBe(1);
      lease2.release();
      expect(pool.activeCount).toBe(0);
      expect(pool.pendingCount).toBe(0);
    }
  });

  it('respects unitModeOverrides in computeStage3SchedulePriorities and always uses explicit wide-unit weights', () => {
    const plan = makePlan(
      [
        {
          id: 'natural-wide',
          name: 'Natural Wide',
          targetPath: 'crates/nw',
          sourceFiles: ['nw1.c', 'nw2.c', 'nw3.c', 'nw4.c'],
          dependsOn: [],
        },
        {
          id: 'natural-stateful',
          name: 'Natural Stateful',
          targetPath: 'crates/ns',
          sourceFiles: ['ns1.c', 'ns2.c', 'ns3.c'],
          dependsOn: [],
        },
      ],
      [
        makeTask({ id: 'nw1', unitId: 'natural-wide', estimatedLines: 1000, difficulty: 'medium' }),
        makeTask({ id: 'nw2', unitId: 'natural-wide', estimatedLines: 1000, difficulty: 'medium' }),
        makeTask({ id: 'nw3', unitId: 'natural-wide', estimatedLines: 1000, difficulty: 'medium' }),
        makeTask({ id: 'nw4', unitId: 'natural-wide', estimatedLines: 1000, difficulty: 'medium' }),
        makeTask({ id: 'ns1', unitId: 'natural-stateful', estimatedLines: 300, difficulty: 'medium' }),
        makeTask({ id: 'ns2', unitId: 'natural-stateful', estimatedLines: 300, difficulty: 'medium' }),
        makeTask({ id: 'ns3', unitId: 'natural-stateful', estimatedLines: 300, difficulty: 'medium' }),
      ],
    );

    // Baseline without overrides: natural-wide is zero-spine wide-unit; natural-stateful is stateful.
    const base = computeStage3SchedulePriorities(plan);
    expect(base.unitsById.get('natural-wide')!.modeDecision.mode).toBe('wide-unit');
    expect(base.unitsById.get('natural-wide')!.modeDecision.zeroSpine).toBe(true);
    expect(base.unitsById.get('natural-stateful')!.modeDecision.mode).toBe('stateful-unit-branch');
    // Wide getters never return selfWeight: 0 even for a stateful unit
    expect(base.getWideSpinePriority('natural-stateful').selfWeight).toBeGreaterThan(0);
    expect(base.getWideIntegratePriority('natural-stateful').selfWeight).toBeGreaterThan(0);

    // Flip both modes via WIP resume overrides: wide->stateful and stateful->wide
    const overrides = new Map<'natural-wide' | 'natural-stateful', 'stateful-unit-branch' | 'wide-unit'>([
      ['natural-wide', 'stateful-unit-branch'],
      ['natural-stateful', 'wide-unit'],
    ]);
    const overridden = computeStage3SchedulePriorities(plan, undefined, overrides);
    const nwInfo = overridden.unitsById.get('natural-wide')!;
    const nsInfo = overridden.unitsById.get('natural-stateful')!;

    expect(nwInfo.modeDecision.mode).toBe('stateful-unit-branch');
    expect(nwInfo.modeDecision.zeroSpine).toBeUndefined();
    expect(nwInfo.unitSerialStepsTail).toBe(5); // 4 serial tasks + 1 gate
    expect(nwInfo.unitCriticalPathTail).toBeGreaterThan(
      base.unitsById.get('natural-wide')!.unitCriticalPathTail,
    );

    expect(nsInfo.modeDecision.mode).toBe('wide-unit');
    expect(nsInfo.modeDecision.zeroSpine).toBeUndefined();
    expect(nsInfo.unitSerialStepsTail).toBe(4); // spine + maxIntraSteps(1) + integrate + gate
    expect(overridden.getWideSpinePriority('natural-stateful').selfWeight).toBe(600);
    expect(overridden.getWideIntegratePriority('natural-stateful').selfWeight).toBe(550);
    expect(
      compareWorkPriority(
        overridden.getWideSpinePriority('natural-stateful'),
        overridden.getWideLeafPriority('natural-stateful', 'ns1'),
      ),
    ).toBeLessThan(0);
    expect(
      compareWorkPriority(
        overridden.getWideLeafPriority('natural-stateful', 'ns1'),
        overridden.getWideIntegratePriority('natural-stateful'),
      ),
    ).toBeLessThan(0);
    expect(
      compareWorkPriority(
        overridden.getWideIntegratePriority('natural-stateful'),
        overridden.getUnitGatePriority('natural-stateful'),
      ),
    ).toBeLessThan(0);
  });
});
