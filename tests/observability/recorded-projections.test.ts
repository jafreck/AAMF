import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { RunLedger } from '../../src/workspace/run-ledger.js';
import { loadEntityInspection, loadHistoryPayload, projectRunState } from '../../src/observability/index.js';
import { buildVisualizerPayload } from '../../src/observability/visualizer-html.js';
import { getLayoutComputationCount } from '../../src/observability/layout/elk-graph.js';
import { renderStage4PanelContentHtml } from '../../src/observability/visualizer-ui/html/convergence-html.js';
import type { FrozenPlan } from '../../src/spec/contracts.js';

const plan: FrozenPlan = {
  planHash: 'frozen', units: [{ id: 'unit', name: 'Recorded Name', targetPath: 'pkg', sourceFiles: [], dependsOn: [] }],
  tasks: [{ id: 'task', unitId: 'unit', name: 'Recorded Task', description: 'Port',
    sourceFiles: [], symbolNames: [], ownedPaths: ['pkg/file'], dependsOn: [],
    difficulty: 'low', estimatedLines: 5, acceptanceCriteria: [] }],
  serializationRatio: 1, effectiveParallelWidth: 1, createdAt: '2026-01-01T00:00:00.000Z',
};

it('binds multiple physical retries to one task attempt while rejecting mismatched associations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-recorded-joins-'));
  const ledger = new RunLedger(join(dir, 'run.db'));
  try {
    ledger.startSession({ sessionId: 'owned', generation: 0, pid: process.pid, hostname: 'test', command: 'run' }, 'run');
    ledger.initRun({ runId: 'run', activeCommit: 'commit', planHash: 'hash' });
    ledger.bindFrozenPlan(0, plan);
    const activity = {
      sessionId: 'owned', generation: 0, stage: 3, taskId: 'task', unitId: 'unit',
      startedAt: '2026-01-01T00:00:00.000Z',
    } as const;
    const task = ledger.startSpan({ ...activity, kind: 'task' });
    const attemptId = ledger.startSpan({ ...activity, parentSpanId: task, kind: 'task-attempt', taskAttemptBaseTree: 'base' });
    const invoke = {
      ...activity, spanId: attemptId, attemptId, attempt: 1, role: 'implementer', model: 'test',
      inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 1, transportRetries: 0, status: 'failed',
    } as const;
    ledger.beginInvocation({ ...invoke, id: 'physical-1' });
    ledger.recordInvocation({ ...invoke, id: 'physical-1' });
    ledger.beginInvocation({ ...invoke, id: 'physical-2', transportRetries: 1 });
    ledger.recordInvocation({ ...invoke, id: 'physical-2', transportRetries: 1, status: 'ok' });
    const before = ledger.getRevision();
    expect(() => ledger.beginInvocation({ ...invoke, id: 'invalid', attemptId: 'missing' })).toThrow(/open attempt/);
    expect(ledger.getRevision()).toEqual(before);
    const detail = await loadEntityInspection(dir, 'task', 'task');
    expect(detail).toMatchObject({
      runId: 'run', revision: before?.revision, title: 'Recorded Task', status: 'unknown',
      invocations: [{ id: 'physical-2', attemptId }, { id: 'physical-1', attemptId }],
      attempts: [{ attemptId, status: 'unknown' }],
    });
    expect(detail.trace.find(item => item.id === 'physical-1')?.parentSpanId).toBe(attemptId);
  } finally {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('does not re-layout status-only changes or use conflicting progress/recovery sidecars', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-recorded-layout-'));
  const ledger = new RunLedger(join(dir, 'run.db'));
  try {
    ledger.initRun({ runId: 'real', activeCommit: 'commit', planHash: 'hash' });
    ledger.bindFrozenPlan(0, plan);
    await writeFile(join(dir, 'progress.json'), JSON.stringify({ runId: 'fabricated', runStatus: 'completed' }));
    await writeFile(join(dir, 'run.lock'), 'not even valid lock metadata');
    const original = (await projectRunState(dir))!;
    expect(original).toMatchObject({ runId: 'real', runStatus: 'unknown', units: [{ name: 'Recorded Name' }] });
    await buildVisualizerPayload(original);
    const count = getLayoutComputationCount();
    const prepared = ledger.startSpan({ generation: 0, stage: 3, taskId: 'task', unitId: 'unit', kind: 'task' });
    ledger.endSpan(prepared, { status: 'ok' });
    expect(await projectRunState(dir)).toMatchObject({ tasksCompleted: 0, tasks: [{ status: 'prepared' }] });
    ledger.upsertTask(0, { taskId: 'task', unitId: 'unit', status: 'failed', ownedPaths: ['pkg/file'], dependsOn: [] });
    const changed = await buildVisualizerPayload((await projectRunState(dir))!);
    expect(changed.snapshot.tasks[0]?.status).toBe('failed');
    expect(getLayoutComputationCount()).toBe(count);
    const beforeCheckpoint = ledger.getRevision();
    ledger.saveFlowSnapshot(0, 'not-a-telemetry-input', { status: 'completed' });
    expect(ledger.getRevision()).toEqual(beforeCheckpoint);
    expect(await projectRunState(dir)).toEqual(changed.snapshot);
    expect((await loadHistoryPayload(dir)).runId).toBe('real');
  } finally {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('preserves wave workers, work packages, verification deferrals, and superseded rounds from their recorded relationships', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-convergence-receipts-'));
  const ledger = new RunLedger(join(dir, 'run.db'));
  try {
    ledger.startSession({ sessionId: 'owner', generation: 0, pid: process.pid, hostname: 'test', command: 'run' }, 'run');
    ledger.initRun({ runId: 'run', activeCommit: 'commit', planHash: 'hash' });
    const span = (stage: 4 | 5, kind: string, parentSpanId?: string, meta?: Record<string, unknown>, generation = 0) =>
      ledger.startSpan({ sessionId: 'owner', generation, stage, kind, parentSpanId, meta });
    const stage4 = span(4, 'stage');
    const round = span(4, 'stage4-round', stage4, { round: 1, scopeLabel: 'oracle' });
    const wave = span(4, 'stage4-wave', round);
    const worker = span(4, 'stage4-wave-worker', wave, { clusterId: 'cluster', families: ['symbol'], targetUnits: ['u'], itemCount: 1 });
    const merge = span(4, 'stage4-wave-merge', wave);
    const result = {
      id: 'wave-dispatch', generation: 0, stage: 4, role: 'resolver', model: 'test', sessionId: 'owner',
      spanId: worker, attempt: 1, durationMs: 1, transportRetries: 0, status: 'ok',
      inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0,
    } as const;
    ledger.beginInvocation(result);
    ledger.recordInvocation(result);
    ledger.endSpan(worker, { status: 'ok' });
    ledger.endSpan(merge, { status: 'ok', meta: { promotedCount: 1, outcomes: [{ clusterId: 'cluster', status: 'merged' }] } });
    ledger.endSpan(wave, { status: 'ok' });
    const verification = ledger.beginVerification(0, { stage: 4, scopeKind: 'stage', scopeId: 'oracle', treeOid: 'tree', spanId: round });
    ledger.endVerification(0, verification, true, [{
      id: 'gate', stage: 4, sessionId: 'owner', scopeKind: 'stage', scopeId: 'oracle', treeOid: 'tree',
      gateName: 'oracle', passed: true, deferred: true, deferralReason: '<not available>', findings: [],
    }]);
    ledger.endSpan(round, { status: 'ok' });
    ledger.endSpan(stage4, { status: 'ok' });
    ledger.bumpGeneration('restored', 'verified rewind');
    const stage5 = span(5, 'stage', undefined, undefined, 1);
    const audit = span(5, 'stage5-round', stage5, { round: 1, scopeLabel: 'verified' }, 1);
    const batch = span(5, 'stage5-repair-wave', audit, { round: 1 }, 1);
    const pkg = span(5, 'stage5-resolver', batch, { workPackageId: 'wp', workPackageIndex: 0, totalWorkPackages: 1 }, 1);
    ledger.endSpan(pkg, { status: 'failed' });
    ledger.endSpan(batch, { status: 'ok' });
    const snapshot = (await projectRunState(dir))!;
    expect(snapshot.stage4?.rounds).toMatchObject([{
      id: round, superseded: true, verificationIds: [verification], gates: [{ id: 'gate', deferred: true }],
      wave: { id: wave, workers: [{ invocationId: 'wave-dispatch', clusterId: 'cluster', status: 'merged' }] },
    }]);
    expect(snapshot.stage5?.rounds).toMatchObject([{ id: audit, workPackageBatches: [{ id: batch, workPackages: [{ workPackageId: 'wp', status: 'failed' }] }] }]);
    const stage4Html = renderStage4PanelContentHtml(snapshot.stage4!, 4);
    expect(stage4Html).toContain('Superseded (G0)');
    expect(stage4Html).toContain('data-open-output="wave-dispatch"');
    expect(stage4Html).toContain('&lt;not available&gt;');
    expect(renderStage4PanelContentHtml(snapshot.stage5!, 5)).toContain('No terminal verification recorded');
    expect((await loadHistoryPayload(dir)).generations).toMatchObject([{ reason: 'verified rewind', previousGeneration: 0, generation: 1 }]);
  } finally {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});
