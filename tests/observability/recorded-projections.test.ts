import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { RunLedger, summarizeInvocationCosts } from '../../src/workspace/run-ledger.js';
import { loadEntityInspection, loadHistoryPayload, loadTimelinePayload, projectRunState, projectRunStateWithAvailability } from '../../src/observability/index.js';
import { loadConvergencePayload, loadTimelineUnitSpans } from '../../src/observability/projector/history-projection.js';
import { recordFixtureGate } from '../helpers/gate-receipts.js';
import { buildVisualizerPayload } from '../../src/observability/visualizer-html.js';
import { exportRecordedVisualization } from '../../src/observability/visualizer-export.js';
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

it('materializes only scoped SQL rows for a history-heavy bootstrap and pages at the same revision', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-history-heavy-'));
  const ledger = new RunLedger(join(dir, 'run.db'));
  const db = new DatabaseSync(':memory:');
  const statement: StatementSync = db.prepare('SELECT 1');
  const prototype = Object.getPrototypeOf(statement) as StatementSync;
  const nativeAll = Object.getOwnPropertyDescriptor(prototype, 'all')?.value as StatementSync['all'];
  const materialized = { invocations: 0, spans: 0, gates: 0, obligations: 0 };
  const meter = vi.spyOn(prototype, 'all').mockImplementation(function (this: StatementSync, ...args: Parameters<StatementSync['all']>) {
    const rows = Reflect.apply(nativeAll, this, args) as ReturnType<StatementSync['all']>;
    for (const row of rows) {
      if ('transport_retries' in row) materialized.invocations++;
      if ('meta_json' in row && 'parent_span_id' in row) materialized.spans++;
      if ('findings_json' in row) materialized.gates++;
      if ('obligation_id' in row) materialized.obligations++;
    }
    return rows;
  });
  try {
    ledger.initRun({ runId: 'history', activeCommit: 'commit', planHash: 'hash' });
    ledger.bindFrozenPlan(0, plan, 'fingerprint');
    ledger.upsertUnit(0, { unitId: 'other', targetPath: 'other', status: 'pending' });
    const stillOpen = ledger.startSpan({ generation: 0, stage: 4, kind: 'stage' });
    const roundIds: string[] = [];
    const total = 330;
    for (let i = 0; i < total; i++) {
      const stage = i < 50 ? 4 : 3;
      const spanId = ledger.startSpan(stage === 4
        ? { generation: 0, stage, kind: 'stage4-round', parentSpanId: stillOpen }
        : { generation: 0, stage, kind: 'task', unitId: 'unit', taskId: 'task' });
      if (stage === 4) roundIds.push(spanId);
      recordFixtureGate(ledger, 0, {
        id: `gate-${i}`, stage, spanId, scopeKind: stage === 4 ? 'stage' : 'task', scopeId: stage === 4 ? 'oracle' : 'task',
        gateName: 'build', passed: true, treeOid: 'tree', durationMs: 2, findings: [],
      });
      ledger.recordInvocation({
        id: `historical-${i}`, generation: 0, stage, spanId, role: 'resolver',
        ...(stage === 3 ? { unitId: 'unit', taskId: 'task' } : {}),
        model: 'mixed', attempt: 1, inputTokens: 7, cachedTokens: 1, outputTokens: 5, cacheWriteTokens: 2,
        usageStatus: 'complete', usageByModel: {
          one: { input: 2, output: 3, costUsd: 0.125 },
          two: { input: 5, cachedInput: 1, cacheWriteInput: 2, output: 2, costUsd: 0.125 },
        },
        costUsd: 0.25, durationMs: 5, transportRetries: 0, status: i % 2 === 0 ? 'failed' : 'ok',
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, total - i)).toISOString(),
      });
      ledger.endSpan(spanId, { status: 'ok' });
    }
    const baseCost = summarizeInvocationCosts(ledger.listInvocations());
    expect(ledger.getCostSummary()).toEqual(baseCost);
    ledger.retainObject(undefined, 'baseline:restored', 'restored', 'run');
    ledger.bumpGeneration('restored', 'rewind');
    for (let i = 0; i < total + 5; i++) {
      ledger.upsertObligation(1, {
        id: `obligation-${String(i).padStart(3, '0')}`, kind: 'source-file', subject: `unit/file-${i}`,
        unitId: 'unit', status: i < total ? 'open' : 'unverified',
      });
    }
    const spine = ledger.startSpan({ generation: 1, stage: 3, kind: 'spine', unitId: 'unit' });
    ledger.recordInvocation({
      id: 'spine-call', generation: 1, stage: 3, spanId: spine, unitId: 'unit', role: 'implementer',
      model: 'single', attempt: 1, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 4,
      transportRetries: 0, status: 'ok', createdAt: '2026-01-02T00:00:00.000Z',
    });
    const revision = ledger.getRevision()!.revision;
      const reset = () => Object.assign(materialized, { invocations: 0, spans: 0, gates: 0, obligations: 0 });
    reset();
    const { snapshot } = await projectRunStateWithAvailability(dir);
    expect(snapshot).toMatchObject({
      runId: 'history', revision, generation: 1, invocations: total + 1, inputTokens: total * 7,
      totalComputeMs: total * 5 + 4, totalGateMs: total * 2,
      stage4: { rounds: [], nextRoundCursor: expect.any(String) }, taskTelemetry: { 'spine:unit': { invocations: 1, computeMs: 4 } },
    });
    expect(materialized).toEqual({ invocations: 0, spans: 1, gates: 0, obligations: 0 });

    const newest = await loadHistoryPayload(dir, {}, { limit: 1 });
    reset();
    const history = await loadHistoryPayload(dir, {}, { limit: 3, cursor: newest.nextCursor });
    expect(history).toMatchObject({
      runId: 'history', revision, nextCursor: expect.any(String), totals: { invocations: total + 1, failures: total / 2 },
      invocations: [{ id: 'historical-0' }, { id: 'historical-1' }, { id: 'historical-2' }],
      obligations: {
        counts: { total: total + 5, open: total, unverified: 5 },
        items: [{ id: 'obligation-001' }, { id: 'obligation-002' }, { id: 'obligation-003' }],
      },
    });
    expect(materialized).toEqual({ invocations: 4, spans: 0, gates: 0, obligations: 4 });
    const start = await loadHistoryPayload(dir, {}, { limit: 200 });
    const beforeTail = await loadHistoryPayload(dir, {}, { limit: 131, cursor: start.nextCursor });
    expect(await loadHistoryPayload(dir, {}, { limit: 3, cursor: beforeTail.nextCursor })).toMatchObject({
      revision, invocations: [], nextCursor: expect.any(String), obligations: { items: [
        { id: 'obligation-331' }, { id: 'obligation-332' }, { id: 'obligation-333' },
      ] },
    });

    const recent = await loadConvergencePayload(dir, 4, { limit: 2, cursor: snapshot?.stage4?.nextRoundCursor });
    reset();
    const rounds = await loadConvergencePayload(dir, 4, { limit: 2, cursor: recent.nextRoundCursor });
    expect(rounds).toMatchObject({ revision, totalRounds: 50, nextRoundCursor: expect.any(String), rounds: [
      { id: roundIds[46], round: 47, gates: [{ id: 'gate-46' }] }, { id: roundIds[47], round: 48, gates: [{ id: 'gate-47' }] },
    ] });
    expect(materialized).toEqual({ invocations: 2, spans: 2, gates: 2, obligations: 0 });

    const timelineStart = await loadTimelinePayload(dir, {}, { limit: 1 });
    reset();
    const timeline = await loadTimelinePayload(dir, {}, { limit: 1, cursor: timelineStart.nextCursor });
    expect(timeline).toMatchObject({ revision, totals: { units: 2 }, units: [{ unitId: 'unit', invocations: 1, nextSpanCursor: expect.any(String) }] });
    expect(timeline.breakdownByModel.find(row => row.key === 'one')).toMatchObject({ invocations: total, durationMs: 0 });
    expect(materialized).toEqual({ invocations: 0, spans: 201, gates: 0, obligations: 0 });
    const remaining = await loadTimelineUnitSpans(dir, 'unit', { cursor: timeline.units[0]?.nextSpanCursor, limit: 100 });
    expect(remaining).toMatchObject({ revision, unitId: 'unit' });
    expect(remaining?.spans.at(-1)?.spanId).toBe(spine);

    const first = await loadEntityInspection(dir, 'unit', 'unit', { limit: 2 });
    reset();
    const detail = await loadEntityInspection(dir, 'unit', 'unit', { limit: 2, cursor: first.nextCursor });
    expect(materialized.obligations).toBe(3);
    expect(detail.obligations?.map(row => row.id)).toEqual(['obligation-002', 'obligation-003']);
    const current = await loadEntityInspection(dir, 'unit', 'unit', { limit: 2, includePriorGenerations: false });
    expect(detail).toMatchObject({ revision, nextCursor: expect.any(String) });
    expect(detail.breakdown).toEqual(first.breakdown);
    expect(current).toMatchObject({ revision, invocations: [{ id: 'spine-call' }], gates: [] });
    expect(current.breakdown).toEqual([{ kind: 'spine', label: 'JIT Unit Spine', count: 1, durationMs: 4, costUsd: 0 }]);
    const exported = await exportRecordedVisualization(snapshot!, dir);
    const config = JSON.parse(/<script id="aamf-config" type="application\/json">([^<]+)<\/script>/.exec(exported)![1]!);
    expect(config.offlineViews.inspections[JSON.stringify(['unit', 'unit'])]).toMatchObject({
      revision, evidenceState: 'not-included', obligations: expect.arrayContaining([{ ...history.obligations.items[0] }]),
    });
    expect(config.offlineViews.inspections[JSON.stringify(['unit', 'unit'])].obligations).toHaveLength(total + 5);
    expect(exported).toContain('"id":"historical-329"');
    expect(exported).toContain('"id":"obligation-334"');
    expect(exported).toContain(`"id":"${roundIds[0]}"`);
    expect(exported).toContain(`"parentSpanId":"${roundIds[0]}"`);
    expect(exported).not.toContain('"nextSpanCursor":');

    for (let i = 0; i < 53; i++) {
      recordFixtureGate(ledger, 1, {
        id: `final-gate-${i}`, stage: 5, scopeKind: 'stage', scopeId: 'final', gateName: `check-${i}`,
        passed: true, treeOid: 'final-tree', findings: [],
      });
      ledger.recordInvocation({
        id: `docs-${i}`, generation: 1, stage: 5, role: 'doc-writer', model: 'single',
        attempt: 1, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 1,
        transportRetries: 0, status: 'ok',
      });
    }
    recordFixtureGate(ledger, 1, {
      id: 'unit-final-gate', stage: 5, scopeKind: 'unit', scopeId: 'final', gateName: 'check-52',
      passed: true, treeOid: 'final-tree', findings: [],
    });
    reset();
    const updated = (await projectRunStateWithAvailability(dir)).snapshot!;
    expect(updated).toMatchObject({ revision: ledger.getRevision()!.revision, stage5: {
      latestGateCount: 54, finalizationInvocationCount: 53,
    } });
    expect(materialized).toEqual({ invocations: 50, spans: 1, gates: 50, obligations: 0 });
    expect(renderStage4PanelContentHtml(updated.stage5!, 5)).toContain('Showing 50 of 53 finalization invocations');

    reset();
    const stage5 = await loadEntityInspection(dir, 'stage', '5', { limit: 2, includeEvidence: false });
    expect(stage5.assurance).toBeNull();
    expect(materialized).toEqual({ invocations: 3, spans: 0, gates: 3, obligations: 0 });
  } finally {
    meter.mockRestore();
    db.close();
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('pages the recorded architectural proposal before a frozen plan exists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-proposed-timeline-'));
  const ledger = new RunLedger(join(dir, 'run.db'));
  try {
    ledger.initRun({ runId: 'proposed', activeCommit: 'commit', planHash: 'hash' });
    ledger.recordProposedUnits(0, [plan.units[0]!, { ...plan.units[0]!, id: 'z-later', name: 'Later Unit', targetPath: 'later' }]);
    const revision = ledger.getRevision()!.revision;
    const first = await loadTimelinePayload(dir, {}, { limit: 1 });
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(await loadTimelinePayload(dir, {}, { limit: 1, cursor: first.nextCursor })).toMatchObject({
      runId: 'proposed', revision, totals: { units: 2 },
      units: [{ unitId: 'z-later', name: 'Later Unit', status: 'pending', spans: [], invocations: 0 }],
    });
    expect(await loadEntityInspection(dir, 'unit', 'z-later', { includeEvidence: false })).toMatchObject({
      revision, title: 'Later Unit', invocations: [],
    });
  } finally {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('counts recorded unit work once even when both spans and gate receipts exist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-unit-breakdown-'));
  const ledger = new RunLedger(join(dir, 'run.db'));
  try {
    ledger.initRun({ runId: 'breakdown', activeCommit: 'commit', planHash: 'hash' });
    const activity = { generation: 0, stage: 3, unitId: 'unit', startedAt: '2026-01-01T00:00:00.000Z' };
    const endedAt = '2026-01-01T00:00:00.100Z';
    const deterministic = ledger.startSpan({ ...activity, kind: 'unit-gate-det' });
    recordFixtureGate(ledger, 0, {
      id: 'check', stage: 3, scopeKind: 'unit', scopeId: 'unit', spanId: deterministic,
      gateName: 'build', passed: false, treeOid: 'tree', durationMs: 40, findings: [],
    });
    ledger.recordGateDisposition(0, {
      id: 'defer', stage: 3, scopeKind: 'unit', scopeId: 'unit', spanId: deterministic,
      gateName: 'build', passed: true, deferred: true, treeOid: 'tree', durationMs: 40, findings: [],
      sourceGateId: 'check', decisionKind: 'deferral',
    });
    ledger.endSpan(deterministic, { status: 'ok', endedAt });
    for (const kind of ['unit-wip-health', 'unit-publish']) {
      ledger.endSpan(ledger.startSpan({ ...activity, kind }), { status: 'ok', endedAt });
    }
    const dispatch = {
      ...activity, model: 'test', attempt: 1, durationMs: 25, transportRetries: 0, status: 'ok',
      inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0,
    } as const;
    ledger.recordInvocation({ ...dispatch, id: 'audit-leaf', role: 'auditor', taskId: 'task' });
    ledger.recordInvocation({ ...dispatch, id: 'audit-unit', role: 'auditor' });
    const evolution = ledger.startSpan({ ...activity, kind: 'api-evolution' });
    ledger.recordInvocation({ ...dispatch, id: 'evolve-unit', role: 'resolver', spanId: evolution });
    ledger.endSpan(evolution, { status: 'ok', endedAt });
    const detail = await loadEntityInspection(dir, 'unit', 'unit', { limit: 1, includeEvidence: false });
    expect(detail.breakdown).toEqual([
      { kind: 'unit-publish', label: 'Unit Publish', count: 1, durationMs: 100, costUsd: 0 },
      { kind: 'unit-wip-health', label: 'WIP Health Checks', count: 1, durationMs: 100, costUsd: 0 },
      { kind: 'unit-gate-det', label: 'Unit Deterministic Gates', count: 1, durationMs: 40, costUsd: 0 },
      { kind: 'api-evolution', label: 'API Evolution', count: 1, durationMs: 25, costUsd: 0 },
      { kind: 'task-audit', label: 'Task Audit', count: 1, durationMs: 25, costUsd: 0 },
      { kind: 'unit-gate-audit', label: 'Unit Semantic Audit', count: 1, durationMs: 25, costUsd: 0 },
    ]);
  } finally {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('binds multiple physical retries to one task attempt while rejecting mismatched associations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-recorded-joins-'));
  const ledger = new RunLedger(join(dir, 'run.db'));
  try {
    ledger.startSession({ sessionId: 'owned', generation: 0, pid: process.pid, hostname: 'test', command: 'run' }, 'run');
    ledger.initRun({ runId: 'run', activeCommit: 'commit', planHash: 'hash' });
    ledger.bindFrozenPlan(0, plan, 'fingerprint');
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
    const registeredAt = '2026-01-01T00:00:00.010Z';
    const completedAt = '2026-01-01T00:00:00.035Z';
    ledger.beginInvocation({ ...invoke, id: 'physical-1', createdAt: registeredAt });
    ledger.recordInvocation({ ...invoke, id: 'physical-1', createdAt: completedAt });
    ledger.beginInvocation({ ...invoke, id: 'physical-2', transportRetries: 1 });
    ledger.recordInvocation({ ...invoke, id: 'physical-2', transportRetries: 1, status: 'ok' });
    const revision = ledger.getRevision();
    const detail = await loadEntityInspection(dir, 'task', 'task');
    expect(detail).toMatchObject({
      runId: 'run', revision: revision?.revision, title: 'Recorded Task', status: 'unknown',
      invocations: [{ id: 'physical-2', attemptId }, { id: 'physical-1', attemptId }],
      attempts: [{ attemptId, status: 'unknown' }],
    });
    expect(detail.trace.find(item => item.id === 'physical-1')).toMatchObject({
      parentSpanId: attemptId, timestamp: registeredAt, endedAt: completedAt,
    });
    ledger.endSpan(task, { status: 'ok', endedAt: completedAt });
    expect((await projectRunState(dir))?.tasks).toMatchObject([{ taskId: 'task', status: 'prepared' }]);
    expect(await loadEntityInspection(dir, 'unit', 'unit')).toMatchObject({
      tasks: [{ taskId: 'task', status: 'prepared' }],
    });
    const before = ledger.getRevision();
    expect(() => ledger.beginInvocation({ ...invoke, id: 'invalid', attemptId: 'missing' })).toThrow(/open attempt/);
    expect(ledger.getRevision()).toEqual(before);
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
    ledger.bindFrozenPlan(0, plan, 'fingerprint');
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
    const verify = span(4, 'stage4-verify', round);
    const verification = ledger.beginVerification(0, { stage: 4, scopeKind: 'stage', scopeId: 'oracle', treeOid: 'tree', spanId: verify });
    ledger.endVerification(0, verification, false, [{
      id: 'gate-execution', stage: 4, sessionId: 'owner', scopeKind: 'stage', scopeId: 'oracle', treeOid: 'tree',
      spanId: verify, gateName: 'oracle', passed: false, findings: [],
    }]);
    ledger.endSpan(verify, { status: 'failed' });
    const wave = span(4, 'stage4-wave', round, { clusterCount: 2 });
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
    const repairCheck = ledger.beginVerification(0, { stage: 4, scopeKind: 'stage', scopeId: 'oracle', treeOid: 'candidate', spanId: merge });
    ledger.endVerification(0, repairCheck, true, [{
      id: 'candidate-build', stage: 4, sessionId: 'owner', scopeKind: 'stage', scopeId: 'oracle', treeOid: 'candidate',
      spanId: merge, gateName: 'build', passed: true, findings: [],
    }]);
    expect((await projectRunState(dir))?.stage4?.rounds.at(-1)?.wave?.mergeStatus).toBe('merging');
    ledger.endSpan(merge, { status: 'failed' });
    ledger.endSpan(wave, { status: 'failed' }); // The CAS succeeded before telemetry settlement.
      ledger.recordGateDisposition(0, {
        id: 'gate', stage: 4, sessionId: 'owner', scopeKind: 'stage', scopeId: 'oracle', treeOid: 'tree', spanId: round,
        sourceGateId: 'gate-execution', decisionKind: 'deferral',
        gateName: 'oracle', passed: true, deferred: true, deferralReason: '<not available>', findings: [],
      });
    ledger.endSpan(round, { status: 'ok' });
    ledger.endSpan(stage4, { status: 'ok' });
    const resumedStage = span(4, 'stage');
    const resumedWave = ledger.startSpan({
      sessionId: 'owner', generation: 0, stage: 4, kind: 'stage4-wave', parentSpanId: resumedStage,
      previousSpanId: wave, meta: { clusterCount: 2, outcomes: [{ clusterId: 'cluster', status: 'merged' }] },
    });
    const remaining = span(4, 'stage4-wave-worker', resumedWave, { clusterId: 'remaining', clusterIndex: 1 });
    ledger.endSpan(remaining, { status: 'ok' });
    const resumedMerge = span(4, 'stage4-wave-merge', resumedWave);
    ledger.endSpan(resumedMerge, { status: 'ok', meta: { outcomes: [{ clusterId: 'remaining', status: 'merged' }] } });
    ledger.endSpan(resumedWave, { status: 'ok' });
    ledger.endSpan(resumedStage, { status: 'ok' });
    ledger.recordSafePoint(0, {
      name: 'oracle', kind: 'stage', commitOid: 'commit', treeOid: 'tree', generation: 0,
      unitCerts: [], createdAt: '2026-01-01T00:00:00.000Z',
    });
    const pointId = ledger.listSafePointHistory()[0]!.id;
    ledger.retainObject(undefined, 'baseline:restored', 'restored', 'run');
    ledger.bumpGeneration('restored', 'verified rewind');
    const stage5 = span(5, 'stage', undefined, undefined, 1);
    const audit = span(5, 'stage5-round', stage5, { round: 2, sessionAttempt: 1, scopeLabel: 'verified' }, 1);
    const batch = span(5, 'stage5-repair-wave', audit, { round: 1 }, 1);
    const pkg = span(5, 'stage5-resolver', batch, { workPackageId: 'wp', workPackageIndex: 0, totalWorkPackages: 1 }, 1);
    const failed = { ...result, id: 'failed-package', generation: 1, stage: 5, spanId: pkg, status: 'failed', error: '<worker failed>' } as const;
    ledger.beginInvocation(failed);
    ledger.recordInvocation(failed);
    recordFixtureGate(ledger, 1, {
      id: 'later-result', stage: 5, sessionId: 'owner', scopeKind: 'stage', scopeId: 'verified', spanId: stage5,
      gateName: 'oracle', treeOid: 'tree', passed: true, findings: [],
    });
    ledger.endSpan(pkg, { status: 'failed' });
    ledger.endSpan(batch, { status: 'ok' });
    const snapshot = (await projectRunState(dir))!;
    expect(snapshot.stage4?.rounds).toMatchObject([{
      id: round, superseded: true, verificationIds: [verification, repairCheck], treeOid: 'tree', passed: false,
      gates: [{ id: 'gate-execution', deferred: false }, { id: 'candidate-build', deferred: false }, { id: 'gate', deferred: true }],
      wave: {
        id: resumedWave, clusterCount: 2, promotedCount: 2, runningCount: 0, mergeStatus: 'completed',
        workers: [
          { invocationId: 'wave-dispatch', clusterId: 'cluster', status: 'merged' },
          { clusterId: 'remaining', status: 'merged' },
        ],
      },
    }]);
    expect(snapshot.stage5?.rounds).toMatchObject([{ id: audit, workPackageBatches: [{ id: batch, workPackages: [{ workPackageId: 'wp', status: 'failed' }] }] }]);
    const stage4Html = renderStage4PanelContentHtml(snapshot.stage4!, 4);
    expect(stage4Html).toContain('Verification failed');
    expect(stage4Html).toContain('Superseded (G0)');
    expect(stage4Html).toContain('data-open-output="wave-dispatch"');
    expect(stage4Html).toContain('&lt;not available&gt;');
    const stage5Html = renderStage4PanelContentHtml(snapshot.stage5!, 5);
    expect(stage5Html).toContain('Inspect Stage 5');
    expect(stage5Html).toContain('No terminal verification recorded');
    expect(stage5Html).toContain('Round 2 · session 1');
    expect(stage5Html).toContain('data-open-output="failed-package"');
    expect(stage5Html).toContain('&lt;worker failed&gt;');
    expect((await loadHistoryPayload(dir)).generations).toMatchObject([{ reason: 'verified rewind', previousGeneration: 0, generation: 1 }]);
    const previous = await loadEntityInspection(dir, 'safe-point', pointId, { includeEvidence: false });
    expect(previous.safePoint).toMatchObject({ generation: 0, treeOid: 'tree' });
    expect(previous.gates.map(gate => gate.id)).toEqual(['gate', 'gate-execution']);
    const current = await loadEntityInspection(dir, 'safe-point', pointId, { includePriorGenerations: false, includeEvidence: false });
    expect(current.gates).toEqual([]);
  } finally {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('projects recorded unit execution modes exactly and never infers live readiness', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-recorded-execution-'));
  const ledger = new RunLedger(join(dir, 'run.db'));
  const task = plan.tasks[0]!;
  const siblings: FrozenPlan = {
    ...plan,
    units: [
      ...plan.units,
      { id: 'serial', name: 'Serial', targetPath: 'serial', sourceFiles: [], dependsOn: [] },
      { id: 'idle', name: 'Idle', targetPath: 'idle', sourceFiles: [], dependsOn: [] },
    ],
    tasks: [
      { ...task, id: 'a', ownedPaths: ['pkg/a'] },
      { ...task, id: 'b', ownedPaths: ['pkg/b'] },
      { ...task, id: 'd', unitId: 'serial', ownedPaths: ['serial/d'] },
      { ...task, id: 'e', unitId: 'serial', ownedPaths: ['serial/e'] },
      { ...task, id: 'c', unitId: 'idle', ownedPaths: ['idle/c'] },
    ],
  };
  try {
    ledger.initRun({ runId: 'modes', activeCommit: 'commit', planHash: 'hash' });
    ledger.bindFrozenPlan(0, siblings, 'fingerprint');
    ledger.upsertUnit(0, {
      unitId: 'unit', targetPath: 'pkg', status: 'in_progress',
      execution: { mode: 'wide-unit', maxParallelWidth: 2, zeroSpine: false },
    });
    ledger.upsertUnit(0, { unitId: 'unit', targetPath: 'pkg', status: 'in_progress' });
    ledger.upsertUnit(0, {
      unitId: 'serial', targetPath: 'serial', status: 'in_progress',
      execution: { mode: 'stateful-unit-branch', maxParallelWidth: 1, zeroSpine: false },
    });
    ledger.startSpan({ generation: 0, stage: 3, kind: 'task', unitId: 'unit', taskId: 'a' });
    ledger.startSpan({ generation: 0, stage: 3, kind: 'task', unitId: 'serial', taskId: 'd' });

    const snapshot = (await projectRunState(dir))!;
    expect(snapshot.unitExecutions).toEqual({
      unit: { mode: 'wide-unit', maxParallelWidth: 2 },
      serial: { mode: 'stateful-unit-branch', maxParallelWidth: 1 },
    });
    const { taskLayout, unitLayout } = await buildVisualizerPayload(snapshot);
    const nodes = new Map(taskLayout.nodes.map((n) => [n.taskId, n]));
    expect(nodes.has('spine:unit')).toBe(true);
    expect(nodes.has('integrate:unit')).toBe(true);
    expect(nodes.has('spine:idle')).toBe(false);
    expect(nodes.has('spine:serial')).toBe(false);
    expect(nodes.get('b')).toMatchObject({ state: 'pending', waitReason: 'Waiting on task(s): spine:unit' });
    expect(nodes.get('e')).toMatchObject({ state: 'pending', waitReason: 'Not started; scheduler readiness is not recorded' });
    expect(nodes.get('c')).toMatchObject({ state: 'pending', waitReason: 'Not started; scheduler readiness is not recorded' });
    expect(unitLayout.nodes.find((n) => n.unitId === 'idle')?.executionMode).toBe('unrecorded');
    expect(unitLayout.nodes.find((n) => n.unitId === 'unit')?.executionMode).toBe('wide-unit');
  } finally {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});
