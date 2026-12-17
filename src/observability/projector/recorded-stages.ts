import type { ActivitySpanRow, InvocationLedgerRow } from '../../workspace/ledger/types.js';
import { z } from 'zod';
import type {
  Stage4InvocationSummary, Stage4ProgressView, Stage4RoundView, Stage4WaveSummary, Stage4WaveWorkerStatus,
  Stage4GateStatus, Stage5WorkPackageBatchSummary, Stage5WorkPackageSummary, StageProgressSummary,
} from '../progress-types.js';
import { STAGE_META, SUBSTEP_LABELS, type LedgerDataset } from './ledger-health.js';

function sum<T>(rows: readonly T[], metric: (row: T) => number): number {
  return rows.reduce((total, row) => total + metric(row), 0);
}

export function projectRecordedStages(dataset: LedgerDataset): readonly StageProgressSummary[] {
  return STAGE_META.map(({ stage, shortLabel, title }): StageProgressSummary => {
    const spans = dataset.spans.filter(span => span.stage === stage);
    const entries = spans.filter(span => span.kind === 'stage');
    const current = entries.findLast(span => span.generation === dataset.meta.generation);
    const status = current?.status === 'ok' ? 'done'
      : current?.status === 'cancelled' ? 'stopped'
        : current?.status === 'running' ? 'unknown' : current?.status ?? 'pending';
    const substeps = new Map<string, { label: string; status: string; durationMs: number; count: number }>();
    for (const span of spans) {
      if (span.kind === 'stage') continue;
      const step = substeps.get(span.kind) ?? {
        label: SUBSTEP_LABELS[span.kind] ?? span.label ?? span.kind, status: span.status, durationMs: 0, count: 0,
      };
      step.durationMs += span.durationMs ?? 0;
      step.count++;
      step.status = span.status === 'running' ? 'unknown' : span.status === 'ok' ? 'done' : span.status;
      substeps.set(span.kind, step);
    }
    const cost = dataset.cost.byStage[stage];
    return {
      stage, shortLabel, title, status,
      startedAt: current?.startedAt,
      endedAt: current?.endedAt,
      activeDurationMs: sum(entries, entry => entry.durationMs ?? 0),
      computeMs: cost?.durationMs ?? 0,
      gateMs: sum(dataset.gates.filter(gate => gate.stage === stage), gate => gate.durationMs),
      costUsd: cost?.costUsd ?? 0,
      invocations: cost?.invocations ?? 0,
      substeps: [...substeps].map(([kind, step]) => ({ kind, ...step })),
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

function waveSummary(wave: ActivitySpanRow, spans: readonly ActivitySpanRow[], invocations: readonly InvocationLedgerRow[]): Stage4WaveSummary {
  const children = spans.filter(span => span.parentSpanId === wave.spanId);
  const merge = children.findLast(span => span.kind === 'stage4-wave-merge');
  const outcomes = new Map(merge?.meta?.['outcomes'] !== undefined
    ? mergeOutcomesSchema.parse(merge.meta['outcomes']).map(outcome => [outcome.clusterId, outcome.status])
    : []);
  const workers = children.filter(span => span.kind === 'stage4-wave-worker').map(worker => {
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
  });
  return {
    id: wave.spanId,
    clusterCount: workers.length, runningCount: 0,
    promotedCount: merge ? numberField(merge, 'promotedCount') ?? 0 : 0,
    skippedCount: merge ? numberField(merge, 'skippedCount') ?? 0 : 0,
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

function projectRounds(dataset: LedgerDataset, stage: 4 | 5, spans: readonly ActivitySpanRow[]): Stage4RoundView[] {
  const byId = new Map(spans.map(span => [span.spanId, span]));
  const roundKind = `stage${stage}-round`;
  const owningRound = (spanId?: string): string | undefined => {
    let span = spanId === undefined ? undefined : byId.get(spanId);
    while (span) {
      if (span.kind === roundKind) return span.spanId;
      if (span.previousSpanId !== undefined) {
        const previousRound = owningRound(span.previousSpanId);
        if (previousRound !== undefined) return previousRound;
      }
      span = span.parentSpanId === undefined ? undefined : byId.get(span.parentSpanId);
    }
    return undefined;
  };
  const stageInvocations = dataset.invocations.filter(inv => inv.stage === stage);
  return spans.filter(span => span.kind === roundKind).map((round, index) => {
    const verifications = dataset.verifications.filter(v => v.stage === stage && owningRound(v.spanId) === round.spanId);
    const verificationIds = new Set(verifications.map(v => v.id));
    const verification = verifications.at(-1);
    const gates = dataset.gateDetails.filter(gate => gate.stage === stage &&
      (gate.verificationId === undefined ? owningRound(gate.spanId) === round.spanId : verificationIds.has(gate.verificationId)));
    const resolvers = stageInvocations.filter(inv => inv.role === 'resolver' && owningRound(inv.spanId) === round.spanId);
    const lastResolver = resolvers.at(-1);
    const wave = spans.findLast(span => span.kind === 'stage4-wave' && owningRound(span.spanId) === round.spanId);
    const batches = spans.filter(span => span.kind === `stage${stage}-repair-wave` && owningRound(span.spanId) === round.spanId);
    return {
      id: round.spanId,
      verificationIds: [...verificationIds],
      generation: round.generation,
      superseded: round.generation !== dataset.meta.generation,
      round: numberField(round, 'round') ?? index + 1,
      scopeId: verification?.scopeId ?? stringField(round, 'scopeLabel') ?? '',
      treeOid: verification?.treeOid ?? '',
      startedAt: round.startedAt,
      passed: verification?.status === 'passed' ? true : verification?.status === 'failed' ? false : undefined,
      findingCount: sum(gates, gate => gate.findings.length),
      gates: gates.map(gateView),
      resolver: lastResolver && invocationSummary(lastResolver),
      resolverAttempts: resolvers.length,
      wave: wave && waveSummary(wave, spans, stageInvocations),
      workPackageBatches: batches.map(batch => workPackageBatch(batch, spans, stageInvocations)),
      sessionId: round.sessionId,
      verifyDurationMs: verification?.endedAt === undefined ? undefined
        : Math.max(0, Date.parse(verification.endedAt) - Date.parse(verification.startedAt)),
    };
  });
}

function gateView(gate: LedgerDataset['gateDetails'][number]): Stage4GateStatus {
  return {
    id: gate.id, verificationId: gate.verificationId, gateName: gate.gateName, scopeId: gate.scopeId,
    passed: gate.passed, deferred: gate.deferred, deferralReason: gate.deferralReason,
    treeOid: gate.treeOid, createdAt: gate.createdAt, findings: gate.findings,
    findingCount: gate.findings.length,
  };
}

export function projectRecordedConvergence(dataset: LedgerDataset, stage: 4 | 5): Stage4ProgressView | undefined {
  const spans = dataset.spans.filter(span => span.stage === stage);
  const lifecycle = spans.findLast(span => span.kind === 'stage' && span.generation === dataset.meta.generation);
  const rounds = projectRounds(dataset, stage, spans);
  const gates = dataset.gateDetails.filter(gate => gate.stage === stage && gate.generation === dataset.meta.generation);
  if (!lifecycle && rounds.length === 0 && gates.length === 0) return undefined;
  const latestGates = new Map(gates.map(gate => [JSON.stringify([gate.scopeId, gate.gateName]), gate]));
  const open = dataset.obligations.filter(row => row.status === 'open' || row.status === 'unverified');
  const byKind: Record<string, number> = {};
  const byUnit = new Map<string, { unitId: string; count: number; byKind: Record<string, number> }>();
  for (const row of open) {
    const unitId = row.unitId ?? '(unassigned)';
    const bucket = byUnit.get(unitId) ?? { unitId, count: 0, byKind: {} };
    bucket.count++;
    bucket.byKind[row.kind] = (bucket.byKind[row.kind] ?? 0) + 1;
    byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
    byUnit.set(unitId, bucket);
  }
  const cost = dataset.cost.byStage[stage];
  const lastRound = spans.findLast(span => span.kind === `stage${stage}-round` && span.generation === dataset.meta.generation);
  return {
    status: lifecycle?.status === 'ok' ? 'passed' : lifecycle?.status === 'failed' ? 'failed' : 'unknown',
    currentRound: rounds.findLast(round => !round.superseded)?.round ?? 0,
    currentSessionRound: lastRound ? numberField(lastRound, 'sessionAttempt') : undefined,
    maxRounds: lastRound ? numberField(lastRound, 'maxAttempts') : undefined,
    totalCostUsd: cost?.costUsd ?? 0,
    totalDurationMs: cost?.durationMs ?? 0,
    elapsedMs: lifecycle?.durationMs ?? 0,
    startedAt: lifecycle?.startedAt,
    updatedAt: lifecycle?.endedAt,
    latestGates: [...latestGates.values()].map(gateView),
    rounds,
    activeInvocations: [],
    openObligations: {
      total: open.length, byUnit: [...byUnit.values()], byKind,
      items: open.map(row => ({ id: row.id, kind: row.kind, unitId: row.unitId ?? '(unassigned)', subject: row.subject })),
    },
    finalizationInvocations: stage === 5 ? dataset.invocations.filter(inv =>
      inv.stage === 5 && inv.generation === dataset.meta.generation && (inv.role === 'doc-writer' || inv.role === 'e2e-tester'))
      .map(invocationSummary) : undefined,
  };
}
