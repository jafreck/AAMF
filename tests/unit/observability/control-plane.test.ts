import { describe, expect, it } from 'vitest';
import { DomainError } from '../../../src/contracts.ts';
import { previewUndo } from '../../../src/migration/recovery.ts';
import {
  formatAttemptHuman,
  formatCheckpointHuman,
  formatDryRunHuman,
  formatGuidanceChangeHuman,
  formatGuidanceHuman,
  formatInspectViewHuman,
  formatLiveSummaryLine,
  formatPreflightHuman,
  formatReplanHuman,
  formatRewindHuman,
  formatSnapshotHuman,
  formatUndoHuman,
  formatUndoPreviewHuman,
} from '../../../src/observability/cli-format.ts';
import {
  createProcessControlPlane,
  parseChildError,
  redactEnvMap,
  summarizeConfig,
  summarizePreflight,
  type ControlPlaneBackend,
} from '../../../src/observability/control.ts';
import {
  activeWorkers,
  computeRunTelemetry,
  formatElapsed,
} from '../../../src/observability/client/stages.ts';
import { formatCost } from '../../../src/observability/model.ts';
import { projectFacts } from '../../../src/observability/projection.ts';
import {
  readAttemptsPage,
  readFacts,
  readFailedAttempts,
  readRunSummary,
  readUnitsPage,
} from '../../../src/state/read-model.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';
import {
  finishAttempt,
  recordCheckpoint,
  savePlan,
  setRunHead,
  startAttempt,
  updateTask,
  updateUnit,
} from '../../../src/state/store.ts';
import { makeMultiUnitPlan, makeSpec } from '../../shared/fixtures.ts';

describe('previewUndo blast radius calculation', () => {
  it('computes invalidated and preserved units and tasks for unit and task retries', () => {
    const spec = makeSpec('/tmp/unit-retry-preview');
    using db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, makeMultiUnitPlan());
    updateUnit(writer, 'alpha', { status: 'done' });
    updateUnit(writer, 'beta', { status: 'done' });
    updateUnit(writer, 'app', { status: 'done' });
    updateTask(writer, 'alpha-a', { status: 'done' });
    updateTask(writer, 'alpha-b', { status: 'done' });
    updateTask(writer, 'beta-c', { status: 'done' });
    updateTask(writer, 'app-main', { status: 'done' });
    expect(() => previewUndo(db, 'unit:alpha')).toThrow('Run has no recorded head commit');
    setRunHead(writer, { commit: '1'.repeat(40), tree: '2'.repeat(40) }, 'paused');
    finish(writer, 'paused');

    const unitPreview = previewUndo(db, 'unit:alpha');
    expect(unitPreview.targetKind).toBe('unit');
    expect(unitPreview.unitId).toBe('alpha');
    expect(unitPreview.invalidatedUnits).toEqual(['alpha', 'app']);
    expect(unitPreview.invalidatedTasks).toEqual(['alpha-a', 'alpha-b', 'app-main']);
    expect(unitPreview.preservedUnits).toEqual(['beta']);
    expect(unitPreview.preservedTasks).toEqual(['beta-c']);

    const taskPreview = previewUndo(db, 'task:alpha-b');
    expect(taskPreview.targetKind).toBe('task');
    expect(taskPreview.unitId).toBe('alpha');
    expect(taskPreview.taskId).toBe('alpha-b');
    expect(taskPreview.invalidatedUnits).toEqual(['alpha', 'app']);
    expect(taskPreview.invalidatedTasks).toEqual(['alpha-b', 'app-main']);
    expect(taskPreview.preservedUnits).toEqual(['beta']);
    expect(taskPreview.preservedTasks).toEqual(['alpha-a', 'beta-c']);
  });
});

describe('telemetry, live workers, unpriced cost, and CLI formatters', () => {
  it('projects live workers, elapsed time, burn rate, and CLI output', () => {
    const spec = makeSpec('/tmp/obs-stages', {
      target: { path: '/tmp/obs-stages/target', language: 'rust', oracle: { command: 'echo ok' } },
    });
    using db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, makeMultiUnitPlan());
    const rev = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
    setRunHead(writer, rev, 'running');
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev });
    recordCheckpoint(writer, { name: 'plan', stage: 1, revision: rev });
    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: rev });
    updateUnit(writer, 'alpha', { status: 'done' });
    updateUnit(writer, 'beta', { status: 'running' });
    updateTask(writer, 'alpha-a', { status: 'done' });
    updateTask(writer, 'alpha-b', { status: 'done' });
    updateTask(writer, 'beta-c', { status: 'running' });

    const doneId = startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-a', kind: 'task', role: 'worker', model: 'sonnet' });
    finishAttempt(writer, doneId, { status: 'passed', usage: { input: 1000, output: 500, cost: 0.12 } });
    const liveId = startAttempt(writer, { unitId: 'beta', taskId: 'beta-c', kind: 'task', role: 'worker', model: 'sonnet' });

    const facts = readFacts(db)!;
    const snap = projectFacts(
      facts,
      {
        active: true,
        status: {
          runId: facts.run.id,
          session: writer.session,
          phase: 'executing',
          detail: 'unit beta',
          started: facts.run.createdAt,
          updated: facts.run.createdAt + 60_000,
          pid: 1234,
        },
      },
      { hasOracle: true, reviewMode: 'unit' },
    );

    const workers = activeWorkers(snap);
    expect(workers.map(w => w.id)).toEqual([liveId]);

    const telemetry = computeRunTelemetry(snap, facts.run.createdAt + 120_000);
    expect(telemetry.elapsedMs).toBeGreaterThanOrEqual(120_000);
    expect(telemetry.burnRatePerMin).toBeGreaterThan(0);
    expect(formatElapsed(telemetry.elapsedMs)).toMatch(/^\d+m \d\ds$/);

    expect(formatPreflightHuman({ ok: true, node: 'v26.0.0', gitVersion: 'git 2.45', files: 12, indexers: ['ts'], commands: ['cargo'], confinement: 'sandbox-exec', agentRuntime: 'copilot' }))
      .toContain('✓ Preflight passed');
    expect(formatPreflightHuman({ ok: false, error: 'Missing git' })).toContain('✗ Preflight failed: Missing git');
    expect(formatSnapshotHuman(snap)).toContain('Units:        1/3 done');
    const summary = readRunSummary(db)!;
    expect(formatLiveSummaryLine({ availability: 'ready', live: snap.live, summary }, 'http://127.0.0.1:4173'))
      .toContain('1 active');
    expect(formatGuidanceHuman([])).toBe('No guidance recorded.');
    expect(formatCheckpointHuman({ name: 'final', stage: 5, repo: 'target', commit: 'a'.repeat(40), tree: 'b'.repeat(40), unitId: null, createdAt: 1 }, 'run'))
      .toContain('✓ run reached checkpoint final');
  });

  it('keeps cost explicitly null when no attempts report dollar pricing', () => {
    const spec = makeSpec('/tmp/obs-unpriced');
    using db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, makeMultiUnitPlan());
    const attemptId = startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-a', kind: 'task', role: 'worker', model: 'gemini' });
    finishAttempt(writer, attemptId, { status: 'passed', usage: { input: 2000, output: 400 } });
    finish(writer, 'paused');

    const facts = readFacts(db)!;
    const snap = projectFacts(facts);
    expect(snap.totals.cost).toBeNull();
    expect(snap.units.find(u => u.id === 'alpha')?.cost).toBeNull();
    expect(formatCost(snap.totals.cost)).toBe('-');
    expect(computeRunTelemetry(snap, facts.run.createdAt + 60_000).burnRatePerMin).toBeNull();
    expect(formatSnapshotHuman(snap)).not.toContain('$0');
  });

  it('ignores stale running attempts when live session lock is inactive', () => {
    const spec = makeSpec('/tmp/obs-crashed');
    using db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, makeMultiUnitPlan());
    startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-a', kind: 'task', role: 'worker', model: 'sonnet' });

    const facts = readFacts(db)!;
    const crashedSnap = projectFacts(facts, { active: false, status: null });
    expect(activeWorkers(crashedSnap)).toEqual([]);
    const t1 = computeRunTelemetry(crashedSnap, facts.run.createdAt + 60_000);
    const t2 = computeRunTelemetry(crashedSnap, facts.run.createdAt + 600_000);
    expect(t1.elapsedMs).toBe(t2.elapsedMs);
  });

  it('reads paginated units, paginated attempts, failed attempts, and run summary accurately', () => {
    const spec = makeSpec('/tmp/obs-read-model');
    using db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, makeMultiUnitPlan());
    const rev = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
    setRunHead(writer, rev, 'running');
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev });
    updateUnit(writer, 'alpha', { status: 'done' });
    updateUnit(writer, 'beta', { status: 'failed' });
    updateTask(writer, 'alpha-a', { status: 'done' });
    updateTask(writer, 'beta-c', { status: 'failed' });

    const passedId = startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-a', kind: 'task', role: 'worker', model: 'sonnet' });
    finishAttempt(writer, passedId, { status: 'passed', summary: 'alpha ok', usage: { input: 100, output: 50, cost: 0.01 } });
    const failedId = startAttempt(writer, { unitId: 'beta', taskId: 'beta-c', kind: 'task', role: 'worker', model: 'sonnet' });
    finishAttempt(writer, failedId, { status: 'failed', summary: 'beta err', diagnostics: 'compile failed', usage: { input: 200, output: 75, cost: 0.02 } });
    const pausedId = startAttempt(writer, { unitId: 'beta', taskId: 'beta-c', kind: 'repair', role: 'worker', model: 'sonnet' });
    finishAttempt(writer, pausedId, { status: 'paused', summary: 'budget reached' });
    const activeId = startAttempt(writer, { unitId: 'app', taskId: 'app-main', kind: 'task', role: 'worker', model: 'sonnet' });

    const summary = readRunSummary(db)!;
    expect(summary.units).toEqual({ total: 3, done: 1, inProgress: 0, paused: 0, failed: 1, pending: 1 });
    expect(summary.tasks).toEqual({ total: 4, done: 1, inProgress: 0, paused: 0, failed: 1, pending: 2 });
    expect(summary.totals.calls).toBe(4);
    expect(summary.totals.inputTokens).toBe(300);
    expect(summary.totals.outputTokens).toBe(125);
    expect(summary.totals.cost).toBeCloseTo(0.03);
    expect(summary.activeCount).toBe(1);
    expect(summary.checkpoints).toHaveLength(1);

    const unitsPage1 = readUnitsPage(db, { limit: 2, offset: 0 });
    expect(unitsPage1.total).toBe(3);
    expect(unitsPage1.hasMore).toBe(true);
    expect(unitsPage1.items.map(u => u.id)).toEqual(['alpha', 'beta']);

    const unitsPage2 = readUnitsPage(db, { limit: 2, offset: 2 });
    expect(unitsPage2.total).toBe(3);
    expect(unitsPage2.hasMore).toBe(false);
    expect(unitsPage2.items.map(u => u.id)).toEqual(['app']);
    expect(unitsPage2.items[0]!.dependsOn).toEqual(['alpha', 'beta']);

    const failedUnits = readUnitsPage(db, { status: 'failed' });
    expect(failedUnits.total).toBe(1);
    expect(failedUnits.hasMore).toBe(false);
    expect(failedUnits.items.map(u => u.id)).toEqual(['beta']);

    const attemptsPage1 = readAttemptsPage(db, { limit: 2, offset: 0 });
    expect(attemptsPage1.total).toBe(4);
    expect(attemptsPage1.hasMore).toBe(true);
    expect(attemptsPage1.items.map(a => a.id)).toEqual([activeId, pausedId]);

    const attemptsPage2 = readAttemptsPage(db, { limit: 2, offset: 2 });
    expect(attemptsPage2.total).toBe(4);
    expect(attemptsPage2.hasMore).toBe(false);
    expect(attemptsPage2.items.map(a => a.id)).toEqual([failedId, passedId]);

    const betaAttempts = readAttemptsPage(db, { unitId: 'beta', status: 'failed' });
    expect(betaAttempts.total).toBe(1);
    expect(betaAttempts.hasMore).toBe(false);
    expect(betaAttempts.items.map(a => a.id)).toEqual([failedId]);

    const failed = readFailedAttempts(db);
    expect(failed.map(a => a.id)).toEqual([failedId, pausedId]);
    expect(failed[0]!.diagnostics).toBe('compile failed');
  });

  it('formats undo, rewind, replan, guidance changes, attempts, and all inspect views for human output', () => {
    const plan = makeMultiUnitPlan();
    const spec = makeSpec('/tmp/obs-cli-format');
    using db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, plan);
    const rev = { commit: 'a'.repeat(40), tree: 'b'.repeat(40) };
    setRunHead(writer, rev, 'paused');
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev });
    updateUnit(writer, 'alpha', { status: 'done', mergedCommit: rev.commit, repairAttempts: 1, reviewRounds: 1, needsReverify: true });
    updateTask(writer, 'alpha-a', { status: 'done', commitSha: rev.commit, attempts: 2 });
    const passId = startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-a', kind: 'task', role: 'worker', model: 'sonnet' });
    finishAttempt(writer, passId, {
      status: 'passed',
      resultCommit: rev.commit,
      summary: 'Ported alpha-a',
      checks: [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 120, output: 'ok' }],
      usage: { input: 1200, output: 300, cacheRead: 400, cacheWrite: 100, cost: 0.025 },
      durationMs: 2500,
    });
    const failId = startAttempt(writer, { unitId: 'beta', kind: 'check', role: null, model: null });
    finishAttempt(writer, failId, {
      status: 'failed',
      summary: 'Test failed',
      diagnostics: 'AssertionError',
      durationMs: 800,
    });
    finish(writer, 'paused');

    const facts = readFacts(db)!;
    const undoText = formatUndoHuman({
      targetKind: 'task',
      unitId: 'alpha',
      taskId: 'alpha-b',
      invalidatedUnits: ['alpha', 'app'],
      invalidatedTasks: ['alpha-b', 'app-main'],
      preservedUnits: ['beta'],
      preservedTasks: ['alpha-a', 'beta-c'],
      conflictResolved: ['beta-c'],
      archiveRef: 'refs/raa/r1/archive/undo-1',
      head: rev,
    });
    expect(undoText).toContain('✓ Undid task:alpha-b');
    expect(undoText).toContain('Reset:      2 unit(s), 2 task(s)');
    expect(undoText).toContain('Preserved:  1 unit(s), 2 task(s)');
    expect(undoText).toContain('Conflicts:  1 resolved');
    expect(undoText).toContain('Archived:   refs/raa/r1/archive/undo-1');

    const rewindText = formatRewindHuman({
      target: 'skeleton',
      fromCommit: '1'.repeat(40),
      toCommit: '2'.repeat(40),
      archiveRef: 'refs/raa/r1/archive/rewind-1',
      discardedCheckpoints: ['unit:alpha', 'final'],
    });
    expect(rewindText).toContain('✓ Rewound head to skeleton');
    expect(rewindText).toContain('Discarded:  unit:alpha, final');
    expect(rewindText).toContain('Archived:   refs/raa/r1/archive/rewind-1');

    const replanText = formatReplanHuman(plan, 'alpha');
    expect(replanText).toContain('✓ Replanned unit alpha');
    expect(replanText).toContain('3 unit(s), 4 task(s)');
    expect(replanText).toContain('alpha: 2 task(s)');

    const guidanceRec = {
      id: 7,
      scope: 'unit' as const,
      targetId: 'alpha',
      body: 'Keep zero dependencies',
      active: true,
      origin: 'operator' as const,
      createdAt: 1,
    };
    expect(formatGuidanceChangeHuman(guidanceRec, 'added')).toBe('✓ Guidance #7 added (unit:alpha): Keep zero dependencies');
    expect(formatGuidanceChangeHuman({ ...guidanceRec, active: false }, 'disabled'))
      .toBe('✓ Guidance #7 disabled (unit:alpha): Keep zero dependencies');
    expect(formatGuidanceChangeHuman({ ...guidanceRec, scope: 'global', targetId: null }, 'enabled'))
      .toBe('✓ Guidance #7 enabled (global): Keep zero dependencies');

    const attemptText = formatAttemptHuman(facts.attempts[0]!);
    expect(attemptText).toContain('Attempt #1 · task [passed]');
    expect(attemptText).toContain('Target:   task:alpha-a');
    expect(attemptText).toContain('Checks:   build:pass');

    expect(formatInspectViewHuman({ view: 'units', data: facts.units })).toContain('alpha [done]');
    expect(formatInspectViewHuman({ view: 'units', data: facts.units })).toContain('(needs-reverify)');
    expect(formatInspectViewHuman({ view: 'units', data: [] })).toBe('No units recorded.');
    expect(formatInspectViewHuman({ view: 'tasks', data: facts.tasks })).toContain('alpha-a [done] (alpha)');
    expect(formatInspectViewHuman({ view: 'tasks', data: [] })).toBe('No tasks recorded.');
    expect(formatInspectViewHuman({ view: 'guidance', data: [guidanceRec] })).toContain('#7 [active] (unit:alpha)');
    expect(formatInspectViewHuman({ view: 'checkpoints', data: facts.checkpoints })).toContain('init (stage 0)');
    expect(formatInspectViewHuman({ view: 'checkpoints', data: [] })).toBe('No checkpoints recorded.');
    expect(formatInspectViewHuman({ view: 'cost', data: facts.totals })).toContain('Calls:   1');
    expect(formatInspectViewHuman({ view: 'cost', data: facts.totals })).toContain('$0.0250');
    expect(formatInspectViewHuman({ view: 'failures', data: facts.attempts.filter(a => a.status === 'failed') }))
      .toContain('#2 [failed] check unit:beta');
    expect(formatInspectViewHuman({ view: 'failures', data: [] })).toBe('No failed or paused attempts.');
    expect(formatInspectViewHuman({ view: 'attempts', data: facts.attempts })).toContain('#1 [passed] task task:alpha-a');
    expect(formatInspectViewHuman({ view: 'attempts', data: [] })).toBe('No attempts recorded.');
    expect(formatInspectViewHuman({ view: 'events', data: facts.events })).toContain('checkpoint init');
    expect(formatInspectViewHuman({ view: 'events', data: [] })).toBe('No events recorded.');
  });

  it('summarizes config, preflight, redacted env maps, and child stderr errors', () => {
    const spec = makeSpec('/tmp/obs-ctrl-helpers');
    const summary = summarizeConfig(spec);
    expect(summary.name).toBe(spec.name);
    expect(summary.hasOracle).toBe(false);
    expect(redactEnvMap({ B: '2', A: '1' })).toEqual({ A: '[redacted]', B: '[redacted]' });
    expect(summarizePreflight({
      ok: true,
      node: 'v26.0.0',
      git: { version: 'git 2.45', initializationRequired: false },
      files: 4,
      indexers: ['ts'],
      commands: ['node'],
      confinement: { mechanism: 'seatbelt' },
      agent: { runtime: 'copilot', version: '1.0.0' },
    })).toMatchObject({
      ok: true,
      gitVersion: 'git 2.45',
      confinement: 'seatbelt',
      agentRuntime: 'copilot',
      agentVersion: '1.0.0',
    });
    expect(parseChildError('noise\n{"error":"Run locked"}\n', 1)).toBe('Run locked');
    expect(parseChildError('plain failure\n', 1)).toBe('plain failure');
    expect(parseChildError('', 2)).toBe('Process exited with code 2');
  });

  it('guards live conflicts, summarizes preflight errors, and manages subscriptions in createProcessControlPlane', async () => {
    const spec = makeSpec('/tmp/obs-ctrl-plane');
    let inspectedTarget = '';
    const fakeBackend: ControlPlaneBackend = {
      async preflight() {
        throw new Error('git unavailable');
      },
      open() {
        throw new Error('unexpected open');
      },
      inspect(target) {
        inspectedTarget = target;
        return { invalidation: () => ({ liveActive: true }) };
      },
    };
    const control = createProcessControlPlane('/tmp/obs-ctrl-plane/migration.config.json', spec, fakeBackend, '/tmp/cli.js');
    expect(control.status()).toEqual({
      writable: true,
      managedActive: false,
      activeAction: null,
      lastError: null,
    });
    expect(await control.preflight()).toEqual({ ok: false, error: 'git unavailable' });

    await expect(control.start({})).rejects.toThrow(DomainError);
    await expect(control.resume({})).rejects.toThrow(DomainError);
    await expect(control.retry('unit:alpha', {})).rejects.toThrow(DomainError);
    expect(inspectedTarget).toMatch(/run\.db$/);

    const unsubscribe = control.subscribe?.(() => {});
    unsubscribe?.();
    expect(await control.cancel()).toEqual({
      writable: true,
      managedActive: false,
      activeAction: null,
      lastError: null,
    });
    control.dispose?.();
  });

  it('formats undo previews and dry-run previews with blast radius details', () => {
    const taskPreview = {
      targetKind: 'task' as const,
      unitId: 'alpha',
      taskId: 'alpha-b',
      invalidatedUnits: ['alpha', 'app'],
      invalidatedTasks: ['alpha-b', 'app-main'],
      preservedUnits: ['beta'],
      preservedTasks: ['alpha-a', 'beta-c'],
    };
    const taskPreviewText = formatUndoPreviewHuman(taskPreview);
    expect(taskPreviewText).toBe([
      'Undo preview (task:alpha-b)',
      '  Invalidated units (2): alpha, app',
      '  Invalidated tasks (2): alpha-b, app-main',
      '  Preserved units   (1): beta',
      '  Preserved tasks   (2): alpha-a, beta-c',
    ].join('\n'));

    const unitPreviewText = formatUndoPreviewHuman({
      targetKind: 'unit',
      unitId: 'app',
      taskId: null,
      invalidatedUnits: ['app'],
      invalidatedTasks: ['app-main'],
      preservedUnits: [],
      preservedTasks: [],
    });
    expect(unitPreviewText).toBe([
      'Undo preview (unit:app)',
      '  Invalidated units (1): app',
      '  Invalidated tasks (1): app-main',
      '  Preserved units   (0): none',
      '  Preserved tasks   (0): none',
    ].join('\n'));

    const plainDryRun = formatDryRunHuman({
      until: 'plan',
      target: '/tmp/target',
      selectedFiles: 4,
      runtime: 'copilot',
      concurrency: 2,
    });
    expect(plainDryRun).toBe([
      'Dry-run preview (until: plan)',
      '  Target:      /tmp/target',
      '  Files:       4',
      '  Runtime:     copilot (concurrency 2)',
    ].join('\n'));

    const retryDryRun = formatDryRunHuman({
      until: 'final',
      target: '/tmp/target',
      selectedFiles: 4,
      runtime: 'copilot',
      concurrency: 2,
      status: 'paused',
      undoPreview: taskPreview,
    });
    expect(retryDryRun).toBe([
      'Dry-run preview (until: final)',
      '  Target:      /tmp/target',
      '  Files:       4',
      '  Runtime:     copilot (concurrency 2)',
      '  Run status:  paused',
      '',
      taskPreviewText,
    ].join('\n'));
  });
});
