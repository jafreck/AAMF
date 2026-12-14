import { describe, expect, it } from 'vitest';
import {
  TASK_STATE_ORDER,
  TASK_STATE_STYLES,
  UNIT_STATE_ORDER,
  UNIT_STATE_STYLES,
  computeTaskGraphLayout,
  computeUnitGraphLayout,
  inferUnitExecutionModes,
  resolveEffectiveTaskStates,
  type ProgressSnapshot,
  type TaskProgressEntry,
} from '../../src/observability/index.js';

function makeSnapshot(overrides: Partial<ProgressSnapshot> = {}): ProgressSnapshot {
  return {
    projectName: 'layout-demo',
    runId: 'run-layout-1',
    currentStage: 3,
    stageLabel: 'Stage 3: Unit-Scoped DAG Build & Certification',
    startedAt: '2026-12-12T10:00:00.000Z',
    updatedAt: '2026-12-12T10:05:00.000Z',
    wallTimeMs: 300_000,
    activeWorkers: 1,
    tasksTotal: 0,
    tasksCompleted: 0,
    tasksFailed: 0,
    tasksRunning: 0,
    unitsTotal: 0,
    unitsCertified: 0,
    unitsProvisional: 0,
    effectiveParallelWidth: 2,
    serializationRatio: 0.3,
    invocations: 4,
    inputTokens: 4000,
    cachedTokens: 2000,
    cacheWriteTokens: 0,
    usageCoverage: { complete: 4, partial: 0, unavailable: 0, unknown: 0 },
    costBasis: 'estimated',
    outputTokens: 800,
    cacheHitRate: 0.5,
    costUsd: 0.08,
    mergeQueueWaitMs: 12,
    rebaseRetries: 0,
    discardedCandidates: 0,
    safePoints: [],
    units: [],
    tasks: [],
    ...overrides,
  };
}

describe('observability/graph-layout', () => {
  it('resolves effective task states including ready and transitive blocked states', () => {
    const tasks: TaskProgressEntry[] = [
      { taskId: 't-root-ok', unitId: 'u1', name: 'Root OK', dependsOn: [], status: 'integrated' },
      { taskId: 't-root-fail', unitId: 'u1', name: 'Root Fail', dependsOn: [], status: 'failed', lastError: 'compile error' },
      { taskId: 't-ready', unitId: 'u1', name: 'Ready Task', dependsOn: ['t-root-ok'], status: 'pending' },
      { taskId: 't-running', unitId: 'u1', name: 'Running Task', dependsOn: ['t-root-ok'], status: 'running' },
      { taskId: 't-pending', unitId: 'u2', name: 'Pending Task', dependsOn: ['t-running'], status: 'pending' },
      { taskId: 't-blocked-1', unitId: 'u2', name: 'Blocked Direct', dependsOn: ['t-root-fail'], status: 'pending' },
      { taskId: 't-blocked-2', unitId: 'u2', name: 'Blocked Transitive', dependsOn: ['t-blocked-1', 't-root-ok'], status: 'pending' },
    ];

    const states = resolveEffectiveTaskStates(tasks);
    expect(states.get('t-root-ok')).toBe('integrated');
    expect(states.get('t-root-fail')).toBe('failed');
    expect(states.get('t-ready')).toBe('ready');
    expect(states.get('t-running')).toBe('running');
    expect(states.get('t-pending')).toBe('pending');
    expect(states.get('t-blocked-1')).toBe('blocked');
    expect(states.get('t-blocked-2')).toBe('blocked');
  });

  it('handles defensive cycles without throwing or infinite recursion', async () => {
    const tasks: TaskProgressEntry[] = [
      { taskId: 'a', unitId: 'u1', name: 'A', dependsOn: ['b'], status: 'pending' },
      { taskId: 'b', unitId: 'u1', name: 'B', dependsOn: ['a'], status: 'pending' },
    ];
    const states = resolveEffectiveTaskStates(tasks);
    expect(states.get('a')).toBe('pending');
    expect(states.get('b')).toBe('pending');

    const layout = await computeTaskGraphLayout(makeSnapshot({ tasks, tasksTotal: 2 }));
    expect(layout.nodes).toHaveLength(2);
    expect(layout.edges).toHaveLength(2);
  });

  it('places every dependency strictly to the left of its dependent and routes unit edges cleanly outside boxes', async () => {
    const snapshot = makeSnapshot({
      units: [
        { unitId: 'core', name: 'Core', targetPath: 'crates/core', dependsOn: [], status: 'certified', totalTasks: 2, completedTasks: 2 },
        { unitId: 'codec', name: 'Codec', targetPath: 'crates/codec', dependsOn: ['core'], status: 'in-progress', totalTasks: 3, completedTasks: 1 },
        { unitId: 'cli', name: 'CLI', targetPath: 'crates/cli', dependsOn: ['codec', 'core'], status: 'pending', totalTasks: 1, completedTasks: 0 },
      ],
      tasks: [
        { taskId: 'core-types', unitId: 'core', name: 'Core Types', dependsOn: [], difficulty: 'low', estimatedLines: 120, status: 'integrated' },
        { taskId: 'core-io', unitId: 'core', name: 'Core IO', dependsOn: ['core-types'], difficulty: 'medium', estimatedLines: 240, status: 'integrated' },
        { taskId: 'codec-enc', unitId: 'codec', name: 'Encoder', dependsOn: ['core-io'], difficulty: 'high', estimatedLines: 500, status: 'running' },
        { taskId: 'codec-dec', unitId: 'codec', name: 'Decoder', dependsOn: ['core-io'], difficulty: 'high', estimatedLines: 480, status: 'pending' },
        { taskId: 'codec-fail', unitId: 'codec', name: 'Frame Check', dependsOn: ['core-types'], difficulty: 'medium', estimatedLines: 190, status: 'failed', lastError: 'test failed' },
        { taskId: 'cli-main', unitId: 'cli', name: 'CLI Entry', dependsOn: ['core-types', 'codec-enc', 'codec-dec', 'codec-fail'], difficulty: 'low', estimatedLines: 90, status: 'pending' },
      ],
      tasksTotal: 6,
      tasksCompleted: 2,
      tasksRunning: 1,
      tasksFailed: 1,
      unitsTotal: 3,
      unitsCertified: 1,
    });

    const layout = await computeTaskGraphLayout(snapshot);
    expect(layout.columnCount).toBe(4);
    expect(layout.nodes).toHaveLength(6);
    expect(layout.groups).toHaveLength(3);
    // 1 intra-unit direct edge (core-types -> core-io) + 2 direct inter-unit edges (core -> codec, codec -> cli);
    // transitive unit edge core -> cli is pruned.
    expect(layout.edges).toHaveLength(3);
    expect(layout.stateCounts).toEqual({
      integrated: 2,
      running: 1,
      ready: 0,
      pending: 1,
      blocked: 1,
      failed: 1,
    });

    const byId = new Map(layout.nodes.map((n) => [n.id, n]));
    const groupByUnit = new Map(layout.groups.map((g) => [g.unitId, g]));
    // Every task sits strictly inside its compilation unit's visual group box
    for (const node of layout.nodes) {
      const grp = groupByUnit.get(node.unitId)!;
      expect(grp).toBeDefined();
      expect(node.x).toBeGreaterThanOrEqual(grp.x);
      expect(node.x + node.width).toBeLessThanOrEqual(grp.x + grp.width);
      expect(node.y).toBeGreaterThanOrEqual(grp.y + grp.headerHeight);
      expect(node.y + node.height).toBeLessThanOrEqual(grp.y + grp.height);
    }
    // No two unit group boxes overlap
    for (let i = 0; i < layout.groups.length; i += 1) {
      for (let j = i + 1; j < layout.groups.length; j += 1) {
        const a = layout.groups[i]!;
        const b = layout.groups[j]!;
        const separated =
          a.x + a.width <= b.x
          || b.x + b.width <= a.x
          || a.y + a.height <= b.y
          || b.y + b.height <= a.y;
        expect(separated).toBe(true);
      }
    }

    // codec-dec waits on sequential unit branch codec while codec-enc is running
    expect(byId.get('codec-dec')?.state).toBe('pending');
    expect(byId.get('codec-dec')?.waitReason).toContain('sequential unit branch (codec)');
    for (const edge of layout.edges) {
      expect(edge.path).toMatch(/^M \d+/);
      if (edge.kind === 'task') {
        const src = byId.get(edge.from)!;
        const dst = byId.get(edge.to)!;
        expect(src.column).toBeLessThan(dst.column);
        expect(src.x + src.width).toBeLessThan(dst.x);
      } else {
        const src = groupByUnit.get(edge.from)!;
        const dst = groupByUnit.get(edge.to)!;
        expect(src.x + src.width).toBeLessThan(dst.x);
      }
    }

    // Transitive unit edge core -> cli is omitted (direct edges only)
    expect(layout.edges.find((e) => e.from === 'core' && e.to === 'cli')).toBeUndefined();
    expect(layout.edges.find((e) => e.from === 'core' && e.to === 'codec')?.state).toBe('active');
    expect(layout.edges.find((e) => e.from === 'core-types' && e.to === 'core-io')?.state).toBe('satisfied');
  });

  it('computes unit dependency layouts and handles empty snapshots gracefully', async () => {
    const empty = makeSnapshot();
    const emptyTaskLayout = await computeTaskGraphLayout(empty);
    expect(emptyTaskLayout.columnCount).toBe(0);
    expect(emptyTaskLayout.nodes).toEqual([]);
    expect(emptyTaskLayout.edges).toEqual([]);

    const unitSnapshot = makeSnapshot({
      units: [
        { unitId: 'u-base', name: 'Base', targetPath: 'crates/base', dependsOn: [], status: 'certified', totalTasks: 2, completedTasks: 2 },
        { unitId: 'u-mid', name: 'Mid', targetPath: 'crates/mid', dependsOn: ['u-base'], status: 'provisional', totalTasks: 2, completedTasks: 2 },
        { unitId: 'u-app', name: 'App', targetPath: 'crates/app', dependsOn: ['u-mid'], status: 'in-progress', totalTasks: 3, completedTasks: 1 },
        { unitId: 'u-bad', name: 'Bad', targetPath: 'crates/bad', dependsOn: ['u-base'], status: 'failed', totalTasks: 1, completedTasks: 0 },
      ],
      unitsTotal: 4,
      unitsCertified: 1,
      unitsProvisional: 1,
    });

    const unitLayout = await computeUnitGraphLayout(unitSnapshot);
    expect(unitLayout.columnCount).toBe(3);
    expect(unitLayout.stateCounts).toEqual({
      certified: 1,
      provisional: 1,
      'in-progress': 1,
      pending: 0,
      failed: 1,
    });
    const byId = new Map(unitLayout.nodes.map((n) => [n.id, n]));
    expect(byId.get('u-base')!.column).toBe(0);
    expect(byId.get('u-mid')!.column).toBe(1);
    expect(byId.get('u-app')!.column).toBe(2);

    // Every legend state has a complete visual style entry
    for (const st of TASK_STATE_ORDER) {
      expect(TASK_STATE_STYLES[st].label).toBeTruthy();
      expect(TASK_STATE_STYLES[st].accent).toMatch(/^#/);
    }
    for (const st of UNIT_STATE_ORDER) {
      expect(UNIT_STATE_STYLES[st].label).toBeTruthy();
      expect(UNIT_STATE_STYLES[st].accent).toMatch(/^#/);
    }
  });

  it('enforces unit-DAG publication gates, column floors, failed-unit blocking, and wide-unit parallel readiness', async () => {
    const snapshot = makeSnapshot({
      units: [
        { unitId: 'vfs', name: 'VFS', dependsOn: [], status: 'in-progress', totalTasks: 2, completedTasks: 0 },
        { unitId: 'storage', name: 'Storage', dependsOn: ['vfs'], status: 'pending', totalTasks: 1, completedTasks: 0 },
        { unitId: 'vm', name: 'VM', dependsOn: ['storage'], status: 'pending', totalTasks: 1, completedTasks: 0 },
        { unitId: 'wide', name: 'Wide Engine', dependsOn: [], status: 'in-progress', totalTasks: 3, completedTasks: 0 },
        { unitId: 'bad', name: 'Bad Base', dependsOn: [], status: 'failed', totalTasks: 1, completedTasks: 0 },
        { unitId: 'after-bad', name: 'After Bad', dependsOn: ['bad'], status: 'pending', totalTasks: 1, completedTasks: 0 },
      ],
      tasks: [
        { taskId: 'vfs-1', unitId: 'vfs', name: 'VFS 1', dependsOn: [], estimatedLines: 500, status: 'running' },
        { taskId: 'vfs-2', unitId: 'vfs', name: 'VFS 2', dependsOn: [], estimatedLines: 500, status: 'pending' },
        { taskId: 'storage-1', unitId: 'storage', name: 'Storage 1', dependsOn: [], estimatedLines: 800, status: 'pending' },
        { taskId: 'vm-1', unitId: 'vm', name: 'VM 1', dependsOn: [], estimatedLines: 900, status: 'pending' },
        { taskId: 'wide-1', unitId: 'wide', name: 'Wide 1', dependsOn: [], estimatedLines: 4000, status: 'running' },
        { taskId: 'wide-2', unitId: 'wide', name: 'Wide 2', dependsOn: [], estimatedLines: 4000, status: 'pending' },
        { taskId: 'wide-3', unitId: 'wide', name: 'Wide 3', dependsOn: [], estimatedLines: 4000, status: 'pending' },
        { taskId: 'bad-1', unitId: 'bad', name: 'Bad 1', dependsOn: [], estimatedLines: 200, status: 'pending' },
        { taskId: 'after-bad-1', unitId: 'after-bad', name: 'After Bad 1', dependsOn: [], estimatedLines: 200, status: 'pending' },
      ],
      tasksTotal: 9,
      tasksRunning: 2,
      unitsTotal: 6,
    });

    const modes = inferUnitExecutionModes(snapshot.tasks, snapshot.units);
    expect(modes.get('vfs')).toBe('stateful-unit-branch');
    expect(modes.get('wide')).toBe('wide-unit');

    const taskLayout = await computeTaskGraphLayout(snapshot);
    const byId = new Map(taskLayout.nodes.map((n) => [n.id, n]));

    // Sequential unit branch serializes vfs-2 behind vfs-1
    expect(byId.get('vfs-2')?.state).toBe('pending');
    expect(byId.get('vfs-2')?.waitReason).toContain('sequential unit branch (vfs)');

    // Unit-gated tasks with dependsOn: [] are NOT ready and sit strictly right of upstream units
    expect(byId.get('storage-1')?.state).toBe('pending');
    expect(byId.get('storage-1')?.waitReason).toContain('Waiting on upstream unit(s): vfs');
    expect(byId.get('vm-1')?.state).toBe('pending');
    expect(byId.get('vm-1')?.waitReason).toContain('Waiting on upstream unit(s): storage');
    expect(byId.get('vfs-1')!.column).toBeLessThan(byId.get('storage-1')!.column);
    expect(byId.get('storage-1')!.column).toBeLessThan(byId.get('vm-1')!.column);

    // Wide-unit allows sibling tasks to be ready concurrently once spine has finished
    expect(byId.get('spine:wide')?.state).toBe('integrated');
    expect(byId.get('wide-2')?.state).toBe('ready');
    expect(byId.get('wide-3')?.state).toBe('ready');
    expect(byId.get('integrate:wide')?.state).toBe('pending');
    expect(byId.get('integrate:wide')?.dependsOn).toEqual(['wide-1', 'wide-2', 'wide-3']);

    // Failed unit blocks own pending tasks and downstream unit tasks
    expect(byId.get('bad-1')?.state).toBe('blocked');
    expect(byId.get('after-bad-1')?.state).toBe('blocked');
    expect(byId.get('after-bad-1')?.waitReason).toContain('Blocked by failed upstream unit(s): bad');

    const unitLayout = await computeUnitGraphLayout(snapshot);
    expect(unitLayout.nodes.find((u) => u.unitId === 'wide')?.executionMode).toBe('wide-unit');
    expect(unitLayout.nodes.find((u) => u.unitId === 'vfs')?.executionMode).toBe('stateful-unit-branch');
  });

  it('wires wide-unit spine and integration dependencies so leaf tasks are not ready while spine is running', async () => {
    const snapshot = makeSnapshot({
      units: [
        { unitId: 'serial-root', name: 'Serial Root', dependsOn: [], status: 'certified', totalTasks: 2, completedTasks: 2 },
        { unitId: 'base', name: 'Base', dependsOn: ['serial-root'], status: 'certified', totalTasks: 3, completedTasks: 3 },
        { unitId: 'gc', name: 'GC', dependsOn: ['base', 'serial-root'], status: 'in-progress', totalTasks: 3, completedTasks: 0 },
        { unitId: 'app', name: 'App', dependsOn: ['gc', 'base'], status: 'pending', totalTasks: 1, completedTasks: 0 },
        { unitId: 'idle-wide', name: 'Idle Wide', dependsOn: ['serial-root'], status: 'pending', totalTasks: 3, completedTasks: 0 },
      ],
      tasks: [
        { taskId: 'sr-1', unitId: 'serial-root', name: 'SR 1', dependsOn: [], estimatedLines: 300, status: 'integrated' },
        { taskId: 'sr-2', unitId: 'serial-root', name: 'SR 2', dependsOn: ['sr-1'], estimatedLines: 300, status: 'integrated' },
        { taskId: 'base-1', unitId: 'base', name: 'Base 1', dependsOn: ['sr-2'], estimatedLines: 4000, status: 'integrated' },
        { taskId: 'base-2', unitId: 'base', name: 'Base 2', dependsOn: [], estimatedLines: 4000, status: 'integrated' },
        { taskId: 'base-3', unitId: 'base', name: 'Base 3', dependsOn: [], estimatedLines: 4000, status: 'integrated' },
        { taskId: 'spine:gc', unitId: 'gc', name: 'spine:gc', dependsOn: [], difficulty: 'high', estimatedLines: 200, status: 'running' },
        { taskId: 'gc-1', unitId: 'gc', name: 'GC 1', dependsOn: ['base-1'], estimatedLines: 4000, status: 'pending' },
        { taskId: 'gc-2', unitId: 'gc', name: 'GC 2', dependsOn: [], estimatedLines: 4000, status: 'pending' },
        { taskId: 'gc-3', unitId: 'gc', name: 'GC 3', dependsOn: ['gc-2'], estimatedLines: 4000, status: 'pending' },
        { taskId: 'integrate:gc', unitId: 'gc', name: 'Final Unit Integration: GC', dependsOn: [], difficulty: 'medium', estimatedLines: 150, status: 'pending' },
        { taskId: 'app-1', unitId: 'app', name: 'App 1', dependsOn: ['base-1', 'gc-3'], estimatedLines: 500, status: 'pending' },
        { taskId: 'iw-1', unitId: 'idle-wide', name: 'IW 1', dependsOn: [], estimatedLines: 4000, status: 'pending' },
        { taskId: 'iw-2', unitId: 'idle-wide', name: 'IW 2', dependsOn: [], estimatedLines: 4000, status: 'pending' },
        { taskId: 'iw-3', unitId: 'idle-wide', name: 'IW 3', dependsOn: [], estimatedLines: 4000, status: 'pending' },
      ],
      tasksTotal: 14,
      tasksCompleted: 5,
      tasksRunning: 1,
      unitsTotal: 5,
      unitsCertified: 2,
    });

    const layout = await computeTaskGraphLayout(snapshot);
    const byId = new Map(layout.nodes.map((n) => [n.id, n]));

    // Certified upstream wide unit synthesizes integrated spine and integrate nodes
    expect(byId.get('spine:base')?.state).toBe('integrated');
    expect(byId.get('integrate:base')?.state).toBe('integrated');
    // Idle wide unit depending on certified serial-root has ready spine and pending leaves
    expect(byId.get('spine:idle-wide')?.state).toBe('ready');
    expect(byId.get('spine:idle-wide')?.dependsOn).toContain('sr-2');
    expect(byId.get('iw-1')?.state).toBe('pending');
    expect(byId.get('iw-1')?.waitReason).toContain('spine:idle-wide');

    // Running spine blocks all GC leaf tasks from appearing ready
    expect(byId.get('spine:gc')?.state).toBe('running');
    expect(byId.get('spine:gc')?.taskKind).toBe('spine');
    expect(byId.get('spine:gc')?.dependsOn).toContain('integrate:base');
    expect(byId.get('gc-1')?.state).toBe('pending');
    expect(byId.get('gc-1')?.waitReason).toContain('spine:gc');
    expect(byId.get('gc-2')?.state).toBe('pending');
    expect(byId.get('gc-2')?.waitReason).toContain('spine:gc');
    expect(byId.get('gc-3')?.state).toBe('pending');
    expect(layout.stateCounts.ready).toBe(1); // only spine:idle-wide

    // Integration node sits to the right of all GC leaves and gates downstream app-1
    expect(byId.get('integrate:gc')?.taskKind).toBe('integrate');
    expect(byId.get('integrate:gc')?.name).toBe('Final Unit Integration: GC');
    expect(byId.get('integrate:gc')?.dependsOn).toEqual(['gc-1', 'gc-2', 'gc-3']);
    expect(byId.get('app-1')?.dependsOn).toContain('integrate:gc');
    expect(byId.get('spine:gc')!.column).toBeLessThan(byId.get('gc-1')!.column);
    expect(byId.get('gc-3')!.column).toBeLessThan(byId.get('integrate:gc')!.column);
    expect(byId.get('integrate:gc')!.column).toBeLessThan(byId.get('app-1')!.column);

    // Intra-unit direct edges connect spine:gc -> gc-1, gc-2 (skip edge spine:gc -> gc-3 pruned)
    expect(layout.edges.some((e) => e.kind === 'task' && e.from === 'spine:gc' && e.to === 'gc-1')).toBe(true);
    expect(layout.edges.some((e) => e.kind === 'task' && e.from === 'spine:gc' && e.to === 'gc-2')).toBe(true);
    expect(layout.edges.some((e) => e.kind === 'task' && e.from === 'spine:gc' && e.to === 'gc-3')).toBe(false);
    // Inter-unit direct edges route between unit boxes (transitive unit edges pruned)
    expect(layout.edges.some((e) => e.kind === 'unit' && e.from === 'serial-root' && e.to === 'base')).toBe(true);
    expect(layout.edges.some((e) => e.kind === 'unit' && e.from === 'serial-root' && e.to === 'idle-wide')).toBe(true);
    expect(layout.edges.some((e) => e.kind === 'unit' && e.from === 'base' && e.to === 'gc')).toBe(true);
    expect(layout.edges.some((e) => e.kind === 'unit' && e.from === 'gc' && e.to === 'app')).toBe(true);
    expect(layout.edges.some((e) => e.kind === 'unit' && e.from === 'serial-root' && e.to === 'gc')).toBe(false);
    expect(layout.edges.some((e) => e.kind === 'unit' && e.from === 'base' && e.to === 'app')).toBe(false);

    // Second call with changed task status reuses cached ELK geometry cleanly
    const cachedLayout = await computeTaskGraphLayout({
      ...snapshot,
      tasks: snapshot.tasks.map((t) => (t.taskId === 'spine:gc' ? { ...t, status: 'integrated' as const } : t)),
    });
    expect(cachedLayout.stateCounts.ready).toBe(3); // spine:idle-wide + gc-1 + gc-2

    // Unit graph also emits direct edges only
    const unitLayout = await computeUnitGraphLayout(snapshot);
    expect(unitLayout.edges.some((e) => e.from === 'base' && e.to === 'gc')).toBe(true);
    expect(unitLayout.edges.some((e) => e.from === 'gc' && e.to === 'app')).toBe(true);
    expect(unitLayout.edges.some((e) => e.from === 'base' && e.to === 'app')).toBe(false);
    expect(unitLayout.edges.some((e) => e.from === 'serial-root' && e.to === 'gc')).toBe(false);
  });
});
