import { describe, expect, it } from 'vitest';
import {
  TASK_STATE_ORDER,
  TASK_STATE_STYLES,
  UNIT_STATE_ORDER,
  UNIT_STATE_STYLES,
  computeTaskGraphLayout,
  computeUnitGraphLayout,
  computeUnitScopedTaskGraphLayout,
  createEmptyTaskGraphLayout,
  disambiguateTaskLabel,
  disambiguateUnitTaskLabels,
  inferUnitExecutionModes,
  resolveEffectiveTaskStates,
  type GraphLayoutTelemetry,
  type ProgressSnapshot,
  type TaskNodeTelemetry,
  type TaskProgressEntry,
  type UnitNodeTelemetry,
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
      prepared: 0,
      unknown: 0,
      interrupted: 0,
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
      lifecycleTasks: { 'spine:wide': 'integrated' },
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
      lifecycleTasks: { 'spine:base': 'integrated', 'integrate:base': 'integrated' },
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

  it('disambiguates single task labels against unit names and ownedPaths fallbacks', () => {
    expect(disambiguateTaskLabel('Core: Types and Constants', 'Core', 't1')).toBe('Types and Constants');
    expect(disambiguateTaskLabel('Core — Arena Allocator', 'Core', 't2')).toBe('Arena Allocator');
    expect(disambiguateTaskLabel('Core / Parser', 'Core', 't3')).toBe('Parser');
    expect(disambiguateTaskLabel('Core Library - Storage Engine', 'Core Library', 't4')).toBe('Storage Engine');
    expect(disambiguateTaskLabel('CLR ABI: Type Marshaling', 'clr-abi', 't5')).toBe('Type Marshaling');
    expect(disambiguateTaskLabel('Core: Parser', 'Core Library', 't6')).toBe('Parser');

    // Meaningful remainder guard (< 4 chars) and word-boundary protection
    expect(disambiguateTaskLabel('Core IO', 'Core', 't7')).toBe('Core IO');
    expect(disambiguateTaskLabel('Coreless Engine', 'Core', 't8')).toBe('Coreless Engine');
    expect(disambiguateTaskLabel('The Parser', 'The Core', 't9')).toBe('The Parser');
    expect(disambiguateTaskLabel('Plain Label', '   ', 't10')).toBe('Plain Label');

    // Blank taskName falls back to primary owned file stem (preferring non-lib/mod/index) or taskId
    expect(
      disambiguateTaskLabel('   ', 'Core', 't11', ['crates/core/src/lib.rs', 'crates/core/src/vdbe_exec.rs']),
    ).toBe('vdbe_exec');
    expect(disambiguateTaskLabel('', 'Core', 't12', ['crates/core/src/mod.rs'])).toBe('mod');
    expect(disambiguateTaskLabel('', 'Core', 't13')).toBe('t13');
  });

  it('batch-disambiguates shared long prefixes and resolves collisions via ownedPaths or taskId', () => {
    expect(disambiguateUnitTaskLabels([], 'core').size).toBe(0);

    // Real-world sqlite-to-rust case: 6 adjacent cards share "Shared SQLite semantic ..."
    const sqliteLabels = disambiguateUnitTaskLabels(
      [
        { taskId: 'core-01', name: 'Shared SQLite semantic value conversion', ownedPaths: ['crates/core/src/value.rs'] },
        { taskId: 'core-02', name: 'Shared SQLite semantic error handling', ownedPaths: ['crates/core/src/error.rs'] },
        { taskId: 'core-03', name: 'Shared SQLite semantic pager cache', ownedPaths: ['crates/core/src/pager.rs'] },
        { taskId: 'core-04', name: 'Shared SQLite semantic btree cursor', ownedPaths: ['crates/core/src/btree.rs'] },
        { taskId: 'core-05', name: 'Shared SQLite semantic vdbe execution', ownedPaths: ['crates/core/src/vdbe_exec.rs'] },
        { taskId: 'core-06', name: 'Shared SQLite semantic schema loader', ownedPaths: ['crates/core/src/schema.rs'] },
        { taskId: 'core-07', name: 'Bootstrap runtime' },
      ],
      'core',
    );
    expect(sqliteLabels.get('core-01')).toBe('value conversion');
    expect(sqliteLabels.get('core-02')).toBe('error handling');
    expect(sqliteLabels.get('core-03')).toBe('pager cache');
    expect(sqliteLabels.get('core-04')).toBe('btree cursor');
    expect(sqliteLabels.get('core-05')).toBe('vdbe execution');
    expect(sqliteLabels.get('core-06')).toBe('schema loader');
    expect(sqliteLabels.get('core-07')).toBe('Bootstrap runtime');

    // Nested subgroup prefix (>= 12 chars under a < 12-char root) + numbered suffix preservation
    const nestedLabels = disambiguateUnitTaskLabels(
      [
        { taskId: 'm1', name: 'Migrate SQLite VFS file locking' },
        { taskId: 'm2', name: 'Migrate SQLite VFS shared memory' },
        { taskId: 'm3', name: 'Migrate unrelated tool' },
        { taskId: 'p1', name: 'Shared SQLite semantic part 1' },
        { taskId: 'p2', name: 'Shared SQLite semantic part 2' },
      ],
      'vfs',
    );
    expect(nestedLabels.get('m1')).toBe('file locking');
    expect(nestedLabels.get('m2')).toBe('shared memory');
    expect(nestedLabels.get('m3')).toBe('Migrate unrelated tool');
    expect(nestedLabels.get('p1')).toBe('part 1');
    expect(nestedLabels.get('p2')).toBe('part 2');

    // Duplicate stripped labels fall back to primary owned file stem, then taskId if stems also collide
    const dupLabels = disambiguateUnitTaskLabels(
      [
        { taskId: 'd1', name: 'Core: Helper', ownedPaths: ['crates/core/src/vdbe_exec.rs'] },
        { taskId: 'd2', name: 'Core - Helper', ownedPaths: ['crates/core/src/pager_io.rs'] },
        { taskId: 'd3', name: 'Core / Helper' },
        { taskId: 'd4', name: 'Core: Duplicate Stem', ownedPaths: ['crates/core/src/same.rs'] },
        { taskId: 'd5', name: 'Core - Duplicate Stem', ownedPaths: ['crates/core/src/same.rs'] },
      ],
      'Core',
    );
    expect(dupLabels.get('d1')).toBe('vdbe_exec');
    expect(dupLabels.get('d2')).toBe('pager_io');
    expect(dupLabels.get('d3')).toBe('d3');
    expect(dupLabels.get('d4')).toBe('d4');
    expect(dupLabels.get('d5')).toBe('d5');
  });

  it('separates plannedStateCounts from lifecycleCount on wide-unit layouts', async () => {
    const empty = createEmptyTaskGraphLayout();
    expect(empty.lifecycleCount).toBe(0);
    expect(empty.plannedStateCounts).toEqual({
      integrated: 0,
      running: 0,
      prepared: 0,
      unknown: 0,
      interrupted: 0,
      ready: 0,
      pending: 0,
      blocked: 0,
      failed: 0,
    });

    const snapshot = makeSnapshot({
      lifecycleTasks: { 'spine:wide': 'integrated' },
      units: [
        { unitId: 'serial', name: 'Serial', dependsOn: [], status: 'certified', totalTasks: 1, completedTasks: 1 },
        { unitId: 'wide', name: 'Wide', dependsOn: ['serial'], status: 'in-progress', totalTasks: 3, completedTasks: 1 },
      ],
      tasks: [
        { taskId: 's1', unitId: 'serial', name: 'Serial Task', dependsOn: [], estimatedLines: 200, status: 'integrated' },
        { taskId: 'w1', unitId: 'wide', name: 'Shared SQLite semantic alpha', dependsOn: ['s1'], estimatedLines: 4000, status: 'integrated' },
        { taskId: 'w2', unitId: 'wide', name: 'Shared SQLite semantic beta', dependsOn: [], estimatedLines: 4000, status: 'running' },
        { taskId: 'w3', unitId: 'wide', name: 'Shared SQLite semantic gamma', dependsOn: [], estimatedLines: 4000, status: 'pending' },
      ],
      tasksTotal: 4,
      tasksCompleted: 2,
      tasksRunning: 1,
      unitsTotal: 2,
      unitsCertified: 1,
    });

    const layout = await computeTaskGraphLayout(snapshot);
    // 4 planned tasks + 2 lifecycle milestones (spine:wide integrated, integrate:wide pending)
    expect(layout.nodes).toHaveLength(6);
    expect(layout.lifecycleCount).toBe(2);
    expect(layout.stateCounts).toEqual({
      integrated: 3, // s1, w1, spine:wide
      running: 1,
      prepared: 0,
      unknown: 0,
      interrupted: 0,    // w2
      ready: 1,      // w3
      pending: 1,    // integrate:wide
      blocked: 0,
      failed: 0,
    });
    expect(layout.plannedStateCounts).toEqual({
      integrated: 2, // s1, w1
      running: 1,
      prepared: 0,
      unknown: 0,
      interrupted: 0,    // w2
      ready: 1,      // w3
      pending: 0,
      blocked: 0,
      failed: 0,
    });

    const w1Node = layout.nodes.find((n) => n.taskId === 'w1')!;
    expect(w1Node.name).toBe('Shared SQLite semantic alpha');
    expect(w1Node.displayName).toBe('alpha');
    expect(layout.nodes.find((n) => n.taskId === 'spine:wide')?.displayName).toBe('JIT Unit Spine');
  });

  it('computes unit-scoped flat ELK layouts for wide and sequential units with accurate waitReason and external deps', async () => {
    const snapshot = makeSnapshot({
      units: [
        { unitId: 'clr-abi', name: 'CLR ABI', dependsOn: [], status: 'in-progress', totalTasks: 2, completedTasks: 0 },
        { unitId: 'storage', name: 'Storage', dependsOn: ['clr-abi'], status: 'pending', totalTasks: 2, completedTasks: 0 },
        { unitId: 'gc', name: 'GC', dependsOn: ['clr-abi'], status: 'in-progress', totalTasks: 3, completedTasks: 0 },
        { unitId: 'app', name: 'App', dependsOn: ['gc'], status: 'pending', totalTasks: 1, completedTasks: 0 },
      ],
      tasks: [
        { taskId: 'abi-1', unitId: 'clr-abi', name: 'CLR ABI: Types', dependsOn: [], estimatedLines: 300, status: 'running' },
        { taskId: 'abi-2', unitId: 'clr-abi', name: 'CLR ABI: Marshaling', dependsOn: [], estimatedLines: 300, status: 'pending' },
        { taskId: 'st-1', unitId: 'storage', name: 'Storage: Page Cache', dependsOn: ['abi-1'], estimatedLines: 500, status: 'pending' },
        { taskId: 'st-2', unitId: 'storage', name: 'Storage: WAL Writer', dependsOn: ['st-1'], estimatedLines: 500, status: 'pending' },
        { taskId: 'spine:gc', unitId: 'gc', name: 'JIT Unit Spine', dependsOn: [], estimatedLines: 200, status: 'running' },
        { taskId: 'gc-1', unitId: 'gc', name: 'Shared GC subsystem allocator', dependsOn: ['abi-2'], estimatedLines: 4000, status: 'pending' },
        { taskId: 'gc-2', unitId: 'gc', name: 'Shared GC subsystem sweeper', dependsOn: [], estimatedLines: 4000, status: 'pending' },
        { taskId: 'gc-3', unitId: 'gc', name: 'Shared GC subsystem compactor', dependsOn: ['gc-2'], estimatedLines: 4000, status: 'pending' },
        { taskId: 'app-1', unitId: 'app', name: 'App Entry', dependsOn: ['gc-3'], estimatedLines: 200, status: 'pending' },
      ],
      tasksTotal: 9,
      tasksRunning: 2,
      unitsTotal: 4,
    });

    // Unknown or empty unit returns an empty layout
    const emptyScoped = await computeUnitScopedTaskGraphLayout(snapshot, 'missing-unit');
    expect(emptyScoped.nodes).toEqual([]);
    expect(emptyScoped.groups).toEqual([]);
    expect(emptyScoped.lifecycleCount).toBe(0);

    // Wide unit scoped view: flat layout (no outer group box), materialized spine + integrate,
    // strict in-graph dependsOn/dependents, preserved cross-unit externalDependsOn/externalDependents
    const gcScoped = await computeUnitScopedTaskGraphLayout(snapshot, 'gc');
    expect(gcScoped.groups).toEqual([]);
    expect(gcScoped.nodes).toHaveLength(5);
    expect(gcScoped.lifecycleCount).toBe(2);
    expect(gcScoped.plannedStateCounts.pending).toBe(3);
    expect(gcScoped.stateCounts.running).toBe(1);

    const gcById = new Map(gcScoped.nodes.map((n) => [n.id, n]));
    const gcIds = new Set(gcScoped.nodes.map((n) => n.id));
    for (const node of gcScoped.nodes) {
      for (const dep of node.dependsOn) expect(gcIds.has(dep)).toBe(true);
      for (const dependent of node.dependents) expect(gcIds.has(dependent)).toBe(true);
    }

    expect(gcById.get('spine:gc')?.externalDependsOn).toEqual(['abi-1', 'abi-2']);
    expect(gcById.get('gc-1')?.dependsOn).toEqual(['spine:gc']);
    expect(gcById.get('gc-1')?.externalDependsOn).toEqual(['abi-2']);
    expect(gcById.get('gc-1')?.displayName).toBe('allocator');
    expect(gcById.get('gc-1')?.waitReason).toContain('Waiting on upstream unit(s): clr-abi (in-progress)');
    expect(gcById.get('integrate:gc')?.dependsOn).toEqual(['gc-1', 'gc-2', 'gc-3']);
    expect(gcById.get('integrate:gc')?.externalDependents).toEqual(['app-1']);
    expect(gcById.get('gc-3')?.externalDependents).toEqual(['app-1']);
    expect(gcById.get('spine:gc')!.x + gcById.get('spine:gc')!.width).toBeLessThan(gcById.get('gc-1')!.x);
    expect(gcById.get('gc-3')!.x + gcById.get('gc-3')!.width).toBeLessThan(gcById.get('integrate:gc')!.x);
    expect(gcScoped.edges.every((e) => e.kind === 'task' && gcIds.has(e.from) && gcIds.has(e.to))).toBe(true);

    // Stateful-unit-branch scoped view preserves upstream unit waitReason and sequential serialization
    const storageScoped = await computeUnitScopedTaskGraphLayout(snapshot, 'storage');
    expect(storageScoped.groups).toEqual([]);
    expect(storageScoped.nodes).toHaveLength(2);
    expect(storageScoped.lifecycleCount).toBe(0);
    const stById = new Map(storageScoped.nodes.map((n) => [n.id, n]));
    expect(stById.get('st-1')?.displayName).toBe('Page Cache');
    expect(stById.get('st-1')?.waitReason).toBe('Waiting on upstream unit(s): clr-abi (in-progress)');
    expect(stById.get('st-1')?.dependsOn).toEqual([]);
    expect(stById.get('st-1')?.externalDependsOn).toEqual(['abi-1']);
    expect(stById.get('st-2')?.dependsOn).toEqual(['st-1']);
    expect(stById.get('st-2')?.externalDependsOn).toBeUndefined();

    const abiScoped = await computeUnitScopedTaskGraphLayout(snapshot, 'clr-abi');
    expect(abiScoped.nodes.find((n) => n.id === 'abi-2')?.waitReason).toContain('sequential unit branch (clr-abi)');
  });

  it('enriches TaskGraphNode, UnitGraphNode, and UnitGroupBox with telemetry while reusing cached ELK geometry', async () => {
    const taskWithWip = {
      taskId: 't1',
      unitId: 'core',
      name: 'Core: Helper',
      dependsOn: [],
      estimatedLines: 120,
      status: 'integrated' as const,
      wipCompleted: true,
    };
    const snapshot = makeSnapshot({
      units: [
        { unitId: 'core', name: 'Core', targetPath: 'crates/core', dependsOn: [], status: 'in-progress', totalTasks: 2, completedTasks: 1 },
        { unitId: 'app', name: 'App', targetPath: 'crates/app', dependsOn: ['core'], status: 'pending', totalTasks: 1, completedTasks: 0 },
      ],
      tasks: [
        taskWithWip,
        { taskId: 't2', unitId: 'core', name: 'Core - Helper', dependsOn: ['t1'], estimatedLines: 200, status: 'running' },
        { taskId: 't3', unitId: 'app', name: 'App: Main', dependsOn: ['t2'], estimatedLines: 150, status: 'pending' },
      ],
      tasksTotal: 3,
      tasksCompleted: 1,
      tasksRunning: 1,
      unitsTotal: 2,
    });

    const telemetryRecord: GraphLayoutTelemetry = {
      tasks: {
        t1: {
          durationMs: 14_200,
          computeMs: 12_800,
          costUsd: 0.14,
          attempts: 1,
          invocations: 2,
          ownedPaths: ['crates/core/src/vdbe_exec.rs'],
        },
        t2: {
          durationMs: 8_500,
          computeMs: 8_100,
          costUsd: 0.09,
          attempts: 2,
          invocations: 3,
          wipCompleted: false,
          ownedPaths: ['crates/core/src/pager_io.rs'],
        },
      },
      units: {
        core: {
          activeWallMs: 25_000,
          computeMs: 20_900,
          gateMs: 4_100,
          costUsd: 0.23,
          invocations: 5,
          activePhase: 'Audit 8/22',
          activeAgentCount: 2,
          wipCompletedTasks: 1,
          publishedTasks: 1,
          openDebtCount: 3,
          openObligationsCount: 4,
        },
      },
    };

    const taskLayout1 = await computeTaskGraphLayout(snapshot, { telemetry: telemetryRecord });
    const t1 = taskLayout1.nodes.find((n) => n.id === 't1')!;
    const t2 = taskLayout1.nodes.find((n) => n.id === 't2')!;
    expect(t1.displayName).toBe('vdbe_exec');
    expect(t2.displayName).toBe('pager_io');
    expect(t1.durationMs).toBe(14_200);
    expect(t1.computeMs).toBe(12_800);
    expect(t1.costUsd).toBe(0.14);
    expect(t1.attempts).toBe(1);
    expect(t1.invocations).toBe(2);
    expect(t1.wipCompleted).toBe(true);
    expect(t2.wipCompleted).toBe(false);

    const coreGroup = taskLayout1.groups.find((g) => g.unitId === 'core')!;
    expect(coreGroup.activeWallMs).toBe(25_000);
    expect(coreGroup.computeMs).toBe(20_900);
    expect(coreGroup.costUsd).toBe(0.23);
    expect(coreGroup.activePhase).toBe('Audit 8/22');
    expect(coreGroup.activeAgentCount).toBe(2);
    expect(coreGroup.wipCompletedTasks).toBe(1);
    expect(coreGroup.publishedTasks).toBe(1);
    expect(coreGroup.openDebtCount).toBe(3);

    const unitLayout1 = await computeUnitGraphLayout(snapshot, { telemetry: telemetryRecord });
    const coreUnit = unitLayout1.nodes.find((u) => u.unitId === 'core')!;
    expect(coreUnit.activeWallMs).toBe(25_000);
    expect(coreUnit.computeMs).toBe(20_900);
    expect(coreUnit.gateMs).toBe(4_100);
    expect(coreUnit.costUsd).toBe(0.23);
    expect(coreUnit.invocations).toBe(5);
    expect(coreUnit.activePhase).toBe('Audit 8/22');
    expect(coreUnit.activeAgentCount).toBe(2);
    expect(coreUnit.wipCompletedTasks).toBe(1);
    expect(coreUnit.publishedTasks).toBe(1);
    expect(coreUnit.openDebtCount).toBe(3);
    expect(coreUnit.openObligationsCount).toBe(4);

    // Second call with Map-based updated telemetry and updated state reuses exact cached ELK geometry
    const updatedTelemetry: GraphLayoutTelemetry = {
      tasks: new Map<string, TaskNodeTelemetry>([
        ['t2', { durationMs: 19_000, costUsd: 0.31, attempts: 3, wipCompleted: true, ownedPaths: ['crates/core/src/pager_io.rs'] }],
      ]),
      units: new Map<string, UnitNodeTelemetry>([
        ['core', { activeWallMs: 42_000, costUsd: 0.45, activePhase: 'Resolver #2', activeAgentCount: 1 }],
      ]),
    };
    const updatedSnapshot: ProgressSnapshot = {
      ...snapshot,
      tasks: snapshot.tasks.map((t) => (t.taskId === 't2' ? { ...t, status: 'integrated' as const } : t)),
    };

    const taskLayout2 = await computeTaskGraphLayout(updatedSnapshot, { telemetry: updatedTelemetry });
    expect(taskLayout2.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, w: n.width, h: n.height }))).toEqual(
      taskLayout1.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, w: n.width, h: n.height })),
    );
    expect(taskLayout2.edges.map((e) => e.path)).toEqual(taskLayout1.edges.map((e) => e.path));
    expect(taskLayout2.nodes.find((n) => n.id === 't2')?.costUsd).toBe(0.31);
    expect(taskLayout2.nodes.find((n) => n.id === 't2')?.state).toBe('integrated');
    expect(taskLayout2.groups.find((g) => g.unitId === 'core')?.activePhase).toBe('Resolver #2');

    const unitLayout2 = await computeUnitGraphLayout(updatedSnapshot, { telemetry: updatedTelemetry });
    expect(unitLayout2.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y }))).toEqual(
      unitLayout1.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
    );
    expect(unitLayout2.nodes.find((u) => u.unitId === 'core')?.activePhase).toBe('Resolver #2');

    const scoped1 = await computeUnitScopedTaskGraphLayout(snapshot, 'core', { telemetry: telemetryRecord });
    const scoped2 = await computeUnitScopedTaskGraphLayout(updatedSnapshot, 'core', { telemetry: updatedTelemetry });
    expect(scoped2.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y }))).toEqual(
      scoped1.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
    );
    expect(scoped2.edges.map((e) => e.path)).toEqual(scoped1.edges.map((e) => e.path));
    expect(scoped2.nodes.find((n) => n.id === 't2')?.attempts).toBe(3);
  });
});
