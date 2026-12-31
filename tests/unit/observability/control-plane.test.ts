import { describe, expect, it } from 'vitest';
import { previewUndo } from '../../../src/migration/recovery.ts';
import {
  formatCheckpointHuman,
  formatGuidanceHuman,
  formatLiveSummaryLine,
  formatPreflightHuman,
  formatSnapshotHuman,
} from '../../../src/observability/cli-format.ts';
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
    expect(formatCheckpointHuman({ name: 'final', stage: 4, commit: 'a'.repeat(40), tree: 'b'.repeat(40), unitId: null, createdAt: 1 }, 'run'))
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
});
