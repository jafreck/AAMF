import { describe, it, expect } from 'vitest';
import { FlowCycleError } from '@cadre-dev/framework/flow';
import type { TaskSpec } from '../../src/spec/index.js';
import { makePlan, makeTask } from '../helpers/migration-scheduling.js';
import {
  classifyUnitExecutionMode,
  compareWorkPriority,
  computeEffectiveParallelWidth,
  computeStage3SchedulePriorities,
  computeTaskDurationWeight,
  computeUnitPriorities,
  topologicalOrderOrThrow,
} from '../../src/analysis/index.js';

describe('analysis/migration-scheduling', () => {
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

  it('keeps the longest serial-step tail separate from the heaviest unit path', () => {
    const plan = makePlan(
      [
        { id: 'root', name: 'Root', targetPath: 'root', sourceFiles: [], dependsOn: [] },
        { id: 'heavy', name: 'Heavy', targetPath: 'heavy', sourceFiles: [], dependsOn: ['root'] },
        { id: 'mid', name: 'Mid', targetPath: 'mid', sourceFiles: [], dependsOn: ['root'] },
        { id: 'tip', name: 'Tip', targetPath: 'tip', sourceFiles: [], dependsOn: ['mid'] },
      ],
      [
        makeTask({ id: 'heavy-task', unitId: 'heavy', estimatedLines: 5_000 }),
        makeTask({ id: 'mid-task', unitId: 'mid', estimatedLines: 1 }),
        makeTask({ id: 'tip-task', unitId: 'tip', estimatedLines: 1 }),
      ],
    );
    const schedule = computeStage3SchedulePriorities(plan);
    const root = schedule.getUnitGatePriority('root');
    expect(root.remainingSerialSteps).toBe(5);
    expect(root.criticalPathTail).toBe(root.selfWeight + schedule.unitsById.get('heavy')!.unitCriticalPathTail);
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

  it('uses the lexically first ready node and deduplicates dependencies', () => {
    const tasks = [
      makeTask({ id: 'a', unitId: 'u', dependsOn: ['b', 'b'] }),
      makeTask({ id: 'z', unitId: 'u' }),
      makeTask({ id: 'b', unitId: 'u' }),
      makeTask({ id: 'c', unitId: 'u', dependsOn: ['a', 'z'] }),
    ];
    const deps = new Map(tasks.map((task) => [task.id, task.dependsOn]));
    expect(topologicalOrderOrThrow(tasks.map((task) => task.id), deps, 'Test DAG')).toEqual(['b', 'a', 'z', 'c']);
    expect(computeEffectiveParallelWidth(tasks)).toEqual({
      totalTasks: 4, maxConcurrentTasks: 2, criticalPathLength: 3, effectiveParallelWidth: 1.333, serializationRatio: 0.667,
    });
    expect(() => topologicalOrderOrThrow(['a', 'a'], new Map(), 'Test DAG')).toThrow('Test DAG: duplicate node "a"');
    expect(() => computeEffectiveParallelWidth(tasks.slice(0, 1))).toThrow('Task DAG: node "a" depends on unknown node "b"');
  });

  it('computes topology and width for a 10,000-task chain', () => {
    const tasks = Array.from({ length: 10_000 }, (_, i) =>
      makeTask({ id: `t${i}`, unitId: 'u', dependsOn: i === 0 ? [] : [`t${i - 1}`] }),
    );
    const ids = tasks.map((task) => task.id);
    const deps = new Map(tasks.map((task) => [task.id, task.dependsOn]));
    expect(topologicalOrderOrThrow(ids.toReversed(), deps, 'Chain')).toEqual(ids);
    expect(computeEffectiveParallelWidth(tasks)).toEqual({
      totalTasks: 10_000, maxConcurrentTasks: 1, criticalPathLength: 10_000, effectiveParallelWidth: 1, serializationRatio: 1,
    });
    expect(classifyUnitExecutionMode(tasks).mode).toBe('stateful-unit-branch');
  });

  it('classifies stateful-unit-branch vs wide-unit execution modes', () => {
    expect(classifyUnitExecutionMode([makeTask({ id: 'x', unitId: 'u', estimatedLines: 500 })]).mode).toBe(
      'stateful-unit-branch',
    );
    expect(classifyUnitExecutionMode([
      makeTask({ id: 'w1', unitId: 'u', estimatedLines: 4000 }),
      makeTask({ id: 'w2', unitId: 'u', estimatedLines: 4000 }),
      makeTask({ id: 'w3', unitId: 'u', estimatedLines: 4000 }),
    ]).mode).toBe('wide-unit');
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
    const schedule = computeStage3SchedulePriorities(makePlan(
      [{ id: 'u', name: 'U', targetPath: 'crates/u', sourceFiles: [], dependsOn: [] }],
      chainAndLeaves,
    ));
    const head = schedule.getWideLeafPriority('u', 'z-head');
    expect(head.remainingSerialSteps - 2).toBe(4);
    expect(head.downstreamTransitiveWork).toBe(3);

    const ordered = schedule.unitsById.get('u')!.orderedTasks;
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
    const smallChainOrder = computeStage3SchedulePriorities(makePlan(
      [{ id: 'u', name: 'U', targetPath: 'crates/u', sourceFiles: [], dependsOn: [] }],
      fiveSmallVsOneLarge,
    )).unitsById.get('u')!.orderedTasks;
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
    const intraDiamond = computeStage3SchedulePriorities(makePlan(
      [{ id: 'u', name: 'U', targetPath: 'crates/u', sourceFiles: [], dependsOn: [] }],
      intraDiamondTasks,
    ));
    expect(intraDiamond.getWideLeafPriority('u', 'd-root').downstreamTransitiveWork).toBe(3);
    expect(intraDiamond.getWideLeafPriority('u', 'd-left').downstreamTransitiveWork).toBe(1);
    expect(intraDiamond.getWideLeafPriority('u', 'd-right').downstreamTransitiveWork).toBe(1);
    expect(intraDiamond.getWideLeafPriority('u', 'd-join').downstreamTransitiveWork).toBe(0);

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
