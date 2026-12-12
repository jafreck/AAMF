import { describe, it, expect } from 'vitest';
import { FlowCycleError, FlowRunner } from '@cadre-dev/framework/flow';
import type { FrozenPlan, TaskSpec } from '../../src/spec/index.js';
import {
  buildStage3Flow,
  computeEffectiveParallelWidth,
  computeTaskPriorities,
  runStage3Flow,
  taskNodeId,
  unitGateNodeId,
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
  it('orders tasks by unitClosingPriority DESC, criticalPath DESC, taskId ASC', () => {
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
        makeTask({ id: 'big-1', unitId: 'big-leaf', dependsOn: ['base-crit'] }),
        makeTask({ id: 'big-2', unitId: 'big-leaf', dependsOn: ['big-1'] }),
        makeTask({ id: 'big-3', unitId: 'big-leaf', dependsOn: ['big-2'] }),
      ],
    );

    const priorities = computeTaskPriorities(plan);

    // Base unit unblocks 2 downstream units -> highest unitClosingPriority.
    // Within base, base-crit has criticalPath 4 (base-crit -> big-1 -> big-2 -> big-3) vs base-short's 1.
    expect(priorities[0]!.taskId).toBe('base-crit');
    expect(priorities[0]!.criticalPath).toBe(4);
    expect(priorities[1]!.taskId).toBe('base-short');
    expect(priorities[1]!.criticalPath).toBe(1);

    // Between sibling leaf units at rank 1, smaller unit (1 task) has higher unitClosingPriority than larger unit (3 tasks).
    expect(priorities[2]!.taskId).toBe('small-1');
    expect(priorities[3]!.taskId).toBe('big-1');
    expect(priorities[4]!.taskId).toBe('big-2');
    expect(priorities[5]!.taskId).toBe('big-3');
  });

  it('weights criticalPath by task difficulty (low=1, medium=2, high=4) so heavy chains launch earliest', () => {
    const plan = makePlan(
      [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['a.c', 'b.c', 'c.c', 'd.c'], dependsOn: [] }],
      [
        makeTask({ id: 'low-root', unitId: 'core', difficulty: 'low' }),
        makeTask({ id: 'low-child', unitId: 'core', difficulty: 'low', dependsOn: ['low-root'] }),
        makeTask({ id: 'med-root', unitId: 'core', difficulty: 'medium' }),
        makeTask({ id: 'high-root', unitId: 'core', difficulty: 'high' }),
        makeTask({ id: 'high-child', unitId: 'core', difficulty: 'medium', dependsOn: ['high-root'] }),
      ],
    );

    const priorities = computeTaskPriorities(plan);
    const byId = new Map(priorities.map((p) => [p.taskId, p]));
    expect(byId.get('high-root')!.criticalPath).toBe(6); // 4 + 2
    expect(byId.get('low-root')!.criticalPath).toBe(2); // 1 + 1
    expect(byId.get('med-root')!.criticalPath).toBe(2); // 2
    expect(priorities[0]!.taskId).toBe('high-root');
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
      sharedPathEdges: 0,
    });

    const serialTasks = [
      makeTask({ id: 's1', unitId: 'u' }),
      makeTask({ id: 's2', unitId: 'u', dependsOn: ['s1'], sequentialAfter: ['s1'] }),
      makeTask({ id: 's3', unitId: 'u', dependsOn: ['s2'], sequentialAfter: ['s2'] }),
      makeTask({ id: 's4', unitId: 'u', dependsOn: ['s3'], sequentialAfter: ['s3'] }),
    ];
    const serial = computeEffectiveParallelWidth(serialTasks);
    expect(serial.criticalPathLength).toBe(4);
    expect(serial.maxConcurrentTasks).toBe(1);
    expect(serial.effectiveParallelWidth).toBe(1);
    expect(serial.serializationRatio).toBe(0.75);
    expect(serial.sharedPathEdges).toBe(3);

    const cyclicPlan: FrozenPlan = {
      planHash: 'b'.repeat(64),
      units: [{ id: 'u', name: 'U', targetPath: 'crates/u', sourceFiles: ['a.c'], dependsOn: [] }],
      tasks: [
        makeTask({ id: 'c1', unitId: 'u', dependsOn: ['c2'] }),
        makeTask({ id: 'c2', unitId: 'u', dependsOn: ['c1'] }),
      ],
      effectiveParallelWidth: 1,
      serializationRatio: 0.5,
      createdAt: '2026-12-08T00:00:00.000Z',
    };
    expect(() =>
      buildStage3Flow(cyclicPlan, {
        runTask: () => 'ok',
        runUnitGate: () => 'ok',
      }),
    ).toThrow(FlowCycleError);
  });

  it('runs disjoint tasks concurrently in Cadre FlowRunner, serializes shared-file edges, and gates unit completion', async () => {
    const plan = makePlan(
      [
        { id: 'u1', name: 'Unit 1', targetPath: 'crates/u1', sourceFiles: ['a.c', 'b.c', 'c.c'], dependsOn: [] },
        { id: 'u2', name: 'Unit 2', targetPath: 'crates/u2', sourceFiles: ['d.c'], dependsOn: ['u1'] },
      ],
      [
        // t1 and t2 are disjoint -> must execute concurrently
        makeTask({ id: 't1', unitId: 'u1' }),
        makeTask({ id: 't2', unitId: 'u1' }),
        // t3 shares a target file with t1 -> serialized strictly after t1
        makeTask({
          id: 't3',
          unitId: 'u1',
          ownedPaths: ['crates/u1/src/t1.rs'],
          dependsOn: ['t1'],
          sequentialAfter: ['t1'],
        }),
        // t4 belongs to u2
        makeTask({ id: 't4', unitId: 'u2', dependsOn: ['t2'] }),
      ],
    );

    const events: string[] = [];
    let activeDisjoint = 0;
    let maxConcurrentDisjoint = 0;
    const finished = new Set<string>();

    // Synchronize t1 and t2 so both are provably active simultaneously under concurrentNodes: true.
    let releasePair!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      releasePair = resolve;
    });

    const flow = buildStage3Flow(plan, {
      runTask: async (task) => {
        events.push(`start:${task.id}`);
        if (task.id === 't1' || task.id === 't2') {
          activeDisjoint += 1;
          maxConcurrentDisjoint = Math.max(maxConcurrentDisjoint, activeDisjoint);
          if (activeDisjoint === 2) releasePair();
          await Promise.race([
            bothEntered,
            new Promise((r) => setTimeout(r, 200)),
          ]);
          activeDisjoint -= 1;
        }
        if (task.id === 't3') {
          expect(finished.has('t1')).toBe(true);
        }
        finished.add(task.id);
        events.push(`end:${task.id}`);
        return task.id;
      },
      runUnitGate: async (unit) => {
        events.push(`gate:${unit.id}`);
        if (unit.id === 'u1') {
          expect(finished.has('t1')).toBe(true);
          expect(finished.has('t2')).toBe(true);
          expect(finished.has('t3')).toBe(true);
        }
        if (unit.id === 'u2') {
          expect(finished.has('t4')).toBe(true);
          expect(events).toContain('gate:u1');
        }
        return `certified:${unit.id}`;
      },
    });

    // Verify expected node IDs, unit-gate priority ordering ahead of task nodes, and dependencies
    const u1GateIdx = flow.nodes.findIndex((n) => n.id === unitGateNodeId('u1'));
    const firstTaskIdx = flow.nodes.findIndex((n) => n.id.startsWith('task:'));
    expect(u1GateIdx).toBeGreaterThanOrEqual(0);
    expect(u1GateIdx).toBeLessThan(firstTaskIdx);
    const u1GateNode = flow.nodes[u1GateIdx]!;
    expect(u1GateNode.dependsOn).toEqual([taskNodeId('t1'), taskNodeId('t2'), taskNodeId('t3')]);
    const u2GateNode = flow.nodes.find((n) => n.id === unitGateNodeId('u2'))!;
    expect(u2GateNode.dependsOn).toEqual([taskNodeId('t4'), unitGateNodeId('u1')]);

    const runner = new FlowRunner();
    const res = await runner.run(flow, {}, { concurrentNodes: true, concurrency: 4 });
    expect(res.status).toBe('completed');
    expect(maxConcurrentDisjoint).toBe(2);
    expect(events.indexOf('end:t1')).toBeLessThan(events.indexOf('start:t3'));
    expect(events.indexOf('end:t3')).toBeLessThan(events.indexOf('gate:u1'));
    expect(events.indexOf('gate:u1')).toBeLessThan(events.indexOf('gate:u2'));

    // Also verify runStage3Flow convenience wrapper and empty width report
    const wrapped = await runStage3Flow(
      plan,
      {},
      { runTask: (t) => t.id, runUnitGate: (u) => u.id },
      { concurrency: 4 },
      { gateUnitTasksOnPrerequisiteGates: true },
    );
    expect(wrapped.status).toBe('completed');
    expect(wrapped.outputs[unitGateNodeId('u2')]).toBe('u2');

    expect(computeEffectiveParallelWidth([])).toEqual({
      totalTasks: 0,
      maxConcurrentTasks: 0,
      criticalPathLength: 0,
      effectiveParallelWidth: 0,
      serializationRatio: 0,
      sharedPathEdges: 0,
    });
  });
});
