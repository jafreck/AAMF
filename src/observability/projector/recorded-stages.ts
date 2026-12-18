import { join } from 'node:path';
import { convergenceCursorScope, type readBootstrap, type readConvergence } from '../../workspace/ledger/read-queries.js';
import { readCursor } from '../../workspace/ledger/read-cursor.js';
import type { readStageActivity } from '../../workspace/ledger/read-aggregates.js';
import type { ReadPage } from '../../workspace/ledger/read-types.js';
import type { ObligationRecord } from '../../spec/contracts.js';
import type { ActivitySpanRow, CostSummary, GateResultRow, InvocationLedgerRow } from '../../workspace/ledger/types.js';
import { z } from 'zod';
import type {
  Stage4InvocationSummary, Stage4ProgressView, Stage4RoundView, Stage4WaveSummary, Stage4WaveWorkerStatus,
  Stage4GateStatus, Stage5WorkPackageBatchSummary, Stage5WorkPackageSummary, StageProgressSummary,
} from '../progress-types.js';
import { STAGE_META, SUBSTEP_LABELS } from './ledger-health.js';
import { readDashboardLedger, throwIfLedgerFailed } from '../ledger-availability.js';

export async function loadConvergencePayload(stateDir: string, stage: 4 | 5, page: ReadPage, complete = false) {
  const { availability, data } = readDashboardLedger(join(stateDir, 'run.db'), reader => ({
    runId: reader.marker.runId, revision: reader.marker.revision, view: reader.convergence(stage, page, complete),
  }));
  throwIfLedgerFailed(availability);
  if (!data) readCursor(page, undefined, convergenceCursorScope(stage));
  return data ? {
    runId: data.runId, revision: data.revision,
    totalRounds: data.view.totalRounds, rounds: projectRounds(data.view, stage, data.view.generation), nextRoundCursor: data.view.nextCursor,
  } : { rounds: [], totalRounds: 0 };
}

export async function loadConvergenceExportOverview(stateDir: string, stage: 4 | 5, obligations: readonly ObligationRecord[]) {
  const { availability, data } = readDashboardLedger(join(stateDir, 'run.db'), reader => ({
    runId: reader.marker.runId, revision: reader.marker.revision, overview: reader.convergenceOverview(stage),
  }));
  throwIfLedgerFailed(availability);
  const overview = data?.overview;
  return { runId: data?.runId, revision: data?.revision, view: overview && projectRecordedConvergence(
    overview.summary, overview.generation, stage, overview.cost, overview.open, obligations,
  ) };
}

export function projectRecordedStages(dataset: {
  readonly stageActivity: ReturnType<typeof readStageActivity>;
  readonly cost: CostSummary;
}): readonly StageProgressSummary[] {
  return STAGE_META.map(({ stage, shortLabel, title }): StageProgressSummary => {
    const spans = dataset.stageActivity.spans.filter(span => span.stage === stage);
    const current = dataset.stageActivity.lifecycle.get(stage);
    const status = current?.status === 'ok' ? 'done'
      : current?.status === 'cancelled' ? 'stopped'
        : current?.status === 'running' ? 'unknown' : current?.status ?? 'pending';
    const substeps = spans.filter(span => span.kind !== 'stage').map(span => ({
      kind: span.kind, label: SUBSTEP_LABELS[span.kind] ?? span.label ?? span.kind,
      status: span.status === 'running' ? 'unknown' : span.status === 'ok' ? 'done' : span.status,
      durationMs: span.durationMs, count: span.count,
    }));
    const cost = dataset.cost.byStage[stage];
    return {
      stage, shortLabel, title, status,
      startedAt: current?.startedAt,
      endedAt: current?.endedAt,
      activeDurationMs: spans.find(span => span.kind === 'stage')?.durationMs ?? 0,
      computeMs: cost?.durationMs ?? 0,
      gateMs: dataset.stageActivity.gateByStage.get(stage) ?? 0,
      costUsd: cost?.costUsd ?? 0,
      invocations: cost?.invocations ?? 0,
      substeps,
    };
  });
}

function numberField(span: ActivitySpanRow, name: string): number | undefined {
  const field = span.meta?.[name];
  return typeof field === 'number' ? field : undefined;
}

function stringField(span: ActivitySpanRow, name: string): string | undefined {
  const field = span.meta?.[name];
  return typeof field === 'string' ? field : undefined;
}

function stringList(span: ActivitySpanRow, name: string): string[] {
  const field = span.meta?.[name];
  return Array.isArray(field) ? field.filter((value): value is string => typeof value === 'string') : [];
}

function invocationSummary(row: InvocationLedgerRow): Stage4InvocationSummary {
  return {
    id: row.id, taskId: row.taskId, sessionId: row.sessionId, role: row.role, attempt: row.attempt,
    status: row.status === 'pending' ? 'unsettled' : row.status,
    model: row.model, durationMs: row.durationMs, costUsd: row.usageStatus === 'unavailable' ? undefined : row.costUsd,
    error: row.status === 'pending' ? undefined : row.error,
    startedAt: row.startedAt, createdAt: row.createdAt, hasLogFile: row.transcriptPath !== undefined,
  };
}

const mergeOutcomesSchema = z.array(z.object({
  clusterId: z.string(),
  status: z.enum(['merged', 'conflicted', 'regressed', 'no-edits', 'failed', 'completed']),
}));

const wavePackagesSchema = z.array(z.object({
  id: z.string(),
  status: z.enum(['pending', 'promoted', 'failed']),
}));

function waveSummary(wave: ActivitySpanRow, spans: readonly ActivitySpanRow[], invocations: readonly InvocationLedgerRow[]): Stage4WaveSummary {
  const spansById = new Map(spans.map(span => [span.spanId, span]));
  const chain: ActivitySpanRow[] = [];
  for (let attempt: ActivitySpanRow | undefined = wave; attempt; attempt = spansById.get(attempt.previousSpanId ?? '')) {
    chain.unshift(attempt);
  }
  const outcomes = new Map<string, Stage4WaveWorkerStatus>();
  const workerByCluster = new Map<string, ActivitySpanRow>();
  let merge: ActivitySpanRow | undefined;
  for (const attempt of chain) {
    const children = spans.filter(span => span.parentSpanId === attempt.spanId);
    for (const child of children.filter(span => span.kind === 'stage4-wave-worker')) {
      const clusterId = stringField(child, 'clusterId') ?? child.spanId;
      workerByCluster.set(clusterId, child);
      outcomes.delete(clusterId);
    }
    const attemptMerge = children.findLast(span => span.kind === 'stage4-wave-merge');
    if (attemptMerge) {
      merge = attemptMerge;
      for (const entry of mergeOutcomesSchema.parse(attemptMerge.meta?.['outcomes'] ?? [])) {
        outcomes.set(entry.clusterId, entry.status);
      }
    }
    for (const pkg of wavePackagesSchema.parse(attempt.meta?.['packages'] ?? [])) {
      if (pkg.status === 'promoted') outcomes.set(pkg.id, 'merged');
      if (pkg.status === 'failed' && !outcomes.has(pkg.id)) outcomes.set(pkg.id, 'failed');
    }
  }
  const workers = [...workerByCluster.values()].map(worker => {
    const inv = invocations.findLast(row => row.spanId === worker.spanId);
    const clusterId = stringField(worker, 'clusterId') ?? worker.spanId;
    const status: Stage4WaveWorkerStatus = outcomes.get(clusterId)
      ?? (worker.status === 'ok' ? worker.meta?.['workerStatus'] === 'no-edits' ? 'no-edits' : 'completed'
        : worker.status === 'running' ? 'running' : worker.status === 'interrupted' ? 'interrupted' : 'failed');
    return {
      clusterId,
      clusterIndex: numberField(worker, 'clusterIndex') ?? 0,
      label: worker.label ?? 'Wave worker', families: stringList(worker, 'families'),
      itemCount: numberField(worker, 'itemCount') ?? 0, targetUnits: stringList(worker, 'targetUnits'),
      status, invocationId: inv?.id, durationMs: worker.durationMs, model: inv?.model,
      costUsd: inv?.costUsd, startedAt: worker.startedAt, completedAt: worker.endedAt,
      error: inv?.error,
    };
  }).sort((a, b) => a.clusterIndex - b.clusterIndex);
  return {
    id: wave.spanId,
    clusterCount: numberField(wave, 'clusterCount') ?? workers.length,
    runningCount: workers.filter(worker => worker.status === 'running').length,
    promotedCount: [...outcomes.values()].filter(status => status === 'merged').length,
    skippedCount: [...outcomes.values()].filter(status => status === 'conflicted' || status === 'regressed').length,
    mergeStatus: merge?.status === 'ok' ? 'completed' : merge?.status === 'failed' ? 'failed' : 'pending',
    workers,
  };
}

function workPackageBatch(wave: ActivitySpanRow, spans: readonly ActivitySpanRow[], invocations: readonly InvocationLedgerRow[]): Stage5WorkPackageBatchSummary {
  const packages = spans.filter(span => span.parentSpanId === wave.spanId && typeof span.meta?.['workPackageId'] === 'string');
  const workPackages = packages.map((span): Stage5WorkPackageSummary => {
    const inv = invocations.findLast(row => row.spanId === span.spanId);
    return {
      workPackageId: stringField(span, 'workPackageId')!, index: (numberField(span, 'workPackageIndex') ?? 0) + 1,
      total: numberField(span, 'totalWorkPackages') ?? packages.length, title: span.label ?? 'Work package',
      status: span.status === 'ok' ? 'completed' : span.status,
      invocationId: inv?.id, resolverStatus: inv?.status === 'pending' ? 'unsettled' : inv?.status,
      model: inv?.model, startedAt: span.startedAt, durationMs: span.durationMs, costUsd: inv?.costUsd, error: inv?.error,
    };
  });
  return { id: wave.spanId, previousId: wave.previousSpanId, attempt: numberField(wave, 'round') ?? 0, workPackages };
}

export function projectRounds(dataset: ReturnType<typeof readConvergence>, stage: 4 | 5, generation: number): Stage4RoundView[] {
  const { spans } = dataset;
  const roundBySpan = new Map(spans.map(span => [span.spanId, span.roundSpanId]));
  return spans.filter(span => dataset.roundOrdinals.has(span.spanId)).map(round => {
    const roundSpans = spans.filter(span => span.roundSpanId === round.spanId);
    const roundInvocations = dataset.invocations.filter(inv => inv.spanId !== undefined && roundBySpan.get(inv.spanId) === round.spanId);
    const verifications = dataset.verifications.filter(v => v.roundSpanId === round.spanId);
    const verificationIds = new Set(verifications.map(v => v.id));
    const primarySpans = new Set(roundSpans.filter(span =>
      span.parentSpanId === round.spanId && span.kind === `stage${stage}-verify`,
    ).map(span => span.spanId));
    const verification = verifications.findLast(v => v.spanId !== undefined && primarySpans.has(v.spanId));
    const gates = dataset.gateDetails.filter(({ gate }) => gate.roundSpanId === round.spanId);
    const metrics = dataset.gateMetrics.get(round.spanId);
    const resolvers = roundInvocations.filter(inv => inv.role === 'resolver');
    const lastResolver = resolvers.at(-1);
    const wave = roundSpans.findLast(span => span.kind === 'stage4-wave');
    const batches = roundSpans.filter(span => span.kind === `stage${stage}-repair-wave`);
    return {
      id: round.spanId,
      verificationIds: [...verificationIds],
      generation: round.generation,
      superseded: round.generation !== generation,
      round: numberField(round, 'round') ?? dataset.roundOrdinals.get(round.spanId)!,
      scopeId: verification?.scopeId ?? stringField(round, 'scopeLabel') ?? '',
      treeOid: verification?.treeOid ?? '',
      startedAt: round.startedAt,
      passed: verification?.status === 'passed' ? true : verification?.status === 'failed' ? false : undefined,
      findingCount: metrics?.findings ?? 0,
      gateCount: metrics?.gates ?? 0,
      gates: gates.map(({ gate, findingCount }) => gateView(gate, findingCount)),
      resolver: lastResolver && invocationSummary(lastResolver),
      resolverAttempts: dataset.resolverCounts.get(round.spanId) ?? 0,
      wave: wave && waveSummary(wave, roundSpans, roundInvocations),
      workPackageBatches: batches.map(batch => workPackageBatch(batch, roundSpans, roundInvocations)),
      sessionId: round.sessionId,
      verifyDurationMs: verification?.endedAt === undefined ? undefined
        : Math.max(0, Date.parse(verification.endedAt) - Date.parse(verification.startedAt)),
    };
  });
}

function gateView(gate: GateResultRow, findingCount = gate.findings.length): Stage4GateStatus {
  return {
    id: gate.id, verificationId: gate.verificationId, gateName: gate.gateName, scopeId: gate.scopeId,
    decisionKind: gate.decisionKind, sourceGateId: gate.sourceGateId,
    passed: gate.passed, deferred: gate.deferred, deferralReason: gate.deferralReason,
    treeOid: gate.treeOid, createdAt: gate.createdAt, findings: gate.findings,
    findingCount,
  };
}

export function projectRecordedConvergence(
  dataset: NonNullable<ReturnType<typeof readBootstrap>['facts']>['stage4'],
  generation: number,
  stage: 4 | 5,
  runCost: CostSummary,
  open: NonNullable<ReturnType<typeof readBootstrap>['facts']>['openObligationCounts'],
  obligations?: readonly ObligationRecord[],
): Stage4ProgressView | undefined {
  const { lifecycle, latestGates: gates, lastRound } = dataset;
  const rounds = projectRounds(dataset, stage, generation);
  if (!lifecycle && dataset.totalRounds === 0 && gates.length === 0 && !dataset.finalizationInvocations?.length) return undefined;
  const byKind: Record<string, number> = {};
  const byUnit = new Map<string, { unitId: string; count: number; byKind: Record<string, number> }>();
  for (const row of open) {
    const unitId = row.unitId ?? '(unassigned)';
    const bucket = byUnit.get(unitId) ?? { unitId, count: 0, byKind: {} };
    bucket.count += row.count;
    bucket.byKind[row.kind] = (bucket.byKind[row.kind] ?? 0) + row.count;
    byKind[row.kind] = (byKind[row.kind] ?? 0) + row.count;
    byUnit.set(unitId, bucket);
  }
  const cost = runCost.byStage[stage];
  return {
    status: lifecycle?.status === 'ok' ? 'passed' : lifecycle?.status === 'failed' ? 'failed' : 'unknown',
    currentRound: lastRound ? numberField(lastRound, 'round') ?? dataset.lastRoundOrdinal ?? 0 : 0,
    currentSessionRound: lastRound ? numberField(lastRound, 'sessionAttempt') : undefined,
    maxRounds: lastRound ? numberField(lastRound, 'maxAttempts') : undefined,
    totalCostUsd: cost?.costUsd ?? 0,
    totalDurationMs: cost?.durationMs ?? 0,
    elapsedMs: lifecycle?.durationMs ?? 0,
    startedAt: lifecycle?.startedAt,
    updatedAt: lifecycle?.endedAt,
    latestGates: gates.map(({ gate, findingCount }) => gateView(gate, findingCount)),
    latestGateCount: dataset.latestGateCount,
    rounds,
    nextRoundCursor: dataset.nextCursor,
    activeInvocations: [],
    openObligations: {
      total: open.reduce((total, row) => total + row.count, 0), byUnit: [...byUnit.values()], byKind,
      items: obligations?.filter(row => row.status === 'open' || row.status === 'unverified')
        .map(row => ({ id: row.id, kind: row.kind, unitId: row.unitId ?? '(unassigned)', subject: row.subject })),
    },
    finalizationInvocations: dataset.finalizationInvocations?.map(invocationSummary),
    finalizationInvocationCount: dataset.finalizationInvocationCount,
  };
}
