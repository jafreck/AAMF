/**
 * Parallel repair wave span aggregation and round attachment for Stage 4/5
 * convergence progress projection.
 *
 * @module observability/convergence/wave-progress
 */

import type {
  Stage4InvocationSummary,
  Stage4WaveSummary,
  Stage4WaveWorkerStatus,
  Stage4WaveWorkerSummary,
} from "../progress-types.js";
import {
  MAX_ERROR_CHARS,
  asNumber,
  asOptionalNumber,
  asOptionalString,
  asStringArray,
  cleanAndTruncate,
  type ConvergenceStage,
  type InternalConvergenceSpan,
  type MutableRound,
} from "./progress-types.js";

function isTerminalWaveOutcomeStatus(value: unknown): value is Exclude<Stage4WaveWorkerStatus, 'running' | 'completed'> {
  return (
    value === 'merged'
    || value === 'conflicted'
    || value === 'regressed'
    || value === 'no-edits'
    || value === 'failed'
  );
}

export function isConvergenceSpanLive(
  span: InternalConvergenceSpan,
  isRunLive: boolean,
  activeSessionId: string | undefined,
  lockAcquiredAt: string | undefined,
): boolean {
  if (!isRunLive || span.status !== 'running') return false;
  if (span.sessionId && activeSessionId) {
    return span.sessionId === activeSessionId;
  }
  if ((!span.sessionId || !activeSessionId) && lockAcquiredAt) {
    const spanMs = Date.parse(span.startedAt);
    const lockMs = Date.parse(lockAcquiredAt);
    if (Number.isFinite(spanMs) && Number.isFinite(lockMs) && spanMs < lockMs) {
      return false;
    }
  }
  return true;
}


function buildWaveSummaryFromSpans(params: {
  readonly waveSpan: InternalConvergenceSpan;
  readonly workerSpans: readonly InternalConvergenceSpan[];
  readonly mergeSpan?: InternalConvergenceSpan;
  readonly isWaveLive: boolean;
  readonly invocationsById: ReadonlyMap<string, Stage4InvocationSummary>;
  readonly activeResolvers: readonly Stage4InvocationSummary[];
}): Stage4WaveSummary {
  const { waveSpan, workerSpans, mergeSpan, isWaveLive, invocationsById, activeResolvers } = params;

  const outcomeByClusterId = new Map<string, Record<string, unknown>>();
  const outcomeByIndex = new Map<number, Record<string, unknown>>();
  const rawOutcomes = mergeSpan?.meta?.['outcomes'];
  if (Array.isArray(rawOutcomes)) {
    for (const item of rawOutcomes) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const cid = asOptionalString(rec['clusterId']);
      const cidx = asOptionalNumber(rec['clusterIndex']);
      if (cid) outcomeByClusterId.set(cid, rec);
      if (cidx !== undefined) outcomeByIndex.set(cidx, rec);
    }
  }

  const sortedWorkerSpans = [...workerSpans].sort((a, b) => {
    const aIdx = asOptionalNumber(a.meta?.['clusterIndex']) ?? Number.MAX_SAFE_INTEGER;
    const bIdx = asOptionalNumber(b.meta?.['clusterIndex']) ?? Number.MAX_SAFE_INTEGER;
    return aIdx - bIdx || a.startedAt.localeCompare(b.startedAt);
  });

  const claimedActiveIndices = new Set<number>();
  const workers: Stage4WaveWorkerSummary[] = [];

  if (sortedWorkerSpans.length > 0) {
    for (let i = 0; i < sortedWorkerSpans.length; i += 1) {
      const ws = sortedWorkerSpans[i]!;
      const meta = ws.meta ?? {};
      const clusterIndex = asOptionalNumber(meta['clusterIndex']) ?? i;
      const clusterId = asOptionalString(meta['clusterId']) ?? `cluster-${clusterIndex + 1}`;
      const label = asOptionalString(meta['label']) ?? ws.label ?? clusterId;
      const families = asStringArray(meta['families']);
      const itemCount = Math.max(0, asNumber(meta['itemCount']));
      const targetUnits = asStringArray(meta['targetUnits']);
      const mergeOutcome = outcomeByClusterId.get(clusterId) ?? outcomeByIndex.get(clusterIndex);

      let invocationId =
        ws.invocationId
        ?? asOptionalString(meta['invocationId'])
        ?? asOptionalString(mergeOutcome?.['invocationId']);
      let matchedInv = invocationId ? invocationsById.get(invocationId) : undefined;

      if (!matchedInv && ws.status === 'running' && isWaveLive) {
        const candidateIdx = activeResolvers.findIndex(
          (inv, idx) => !claimedActiveIndices.has(idx) && (!inv.id || !invocationId || inv.id === invocationId),
        );
        if (candidateIdx >= 0) {
          claimedActiveIndices.add(candidateIdx);
          matchedInv = activeResolvers[candidateIdx]!;
          invocationId ??= matchedInv.id;
        }
      }

      const rawMergeStatus = mergeOutcome?.['status'];
      const rawWorkerStatus = meta['workerStatus'];
      let status: Stage4WaveWorkerStatus;
      if (isTerminalWaveOutcomeStatus(rawMergeStatus)) status = rawMergeStatus;
      else if (ws.status === 'running') status = isWaveLive ? 'running' : 'failed';
      else if (ws.status === 'failed' || ws.status === 'cancelled' || rawWorkerStatus === 'failed') status = 'failed';
      else if (rawWorkerStatus === 'no-edits') status = 'no-edits';
      else status = 'completed';

      const durationMs =
        asOptionalNumber(mergeOutcome?.['durationMs'])
        ?? asOptionalNumber(meta['durationMs'])
        ?? matchedInv?.durationMs
        ?? ws.durationMs;
      const costUsd =
        asOptionalNumber(mergeOutcome?.['costUsd'])
        ?? asOptionalNumber(meta['costUsd'])
        ?? matchedInv?.costUsd;
      const model =
        asOptionalString(mergeOutcome?.['model'])
        ?? asOptionalString(meta['model'])
        ?? matchedInv?.model;
      const startedAt = matchedInv?.startedAt ?? ws.startedAt;
      const completedAt = ws.endedAt ?? (matchedInv && matchedInv.status !== 'running' ? matchedInv.createdAt : undefined);
      const summary = asOptionalString(mergeOutcome?.['summary']) ?? asOptionalString(meta['summary']);
      const rawError =
        asOptionalString(mergeOutcome?.['error'])
        ?? asOptionalString(meta['error'])
        ?? matchedInv?.error;
      const error = rawError ? cleanAndTruncate(rawError, MAX_ERROR_CHARS) : undefined;

      workers.push({
        clusterId,
        clusterIndex,
        label,
        families,
        itemCount,
        targetUnits,
        status,
        ...(invocationId !== undefined ? { invocationId } : {}),
        ...(durationMs !== undefined ? { durationMs: Math.max(0, durationMs) } : {}),
        ...(costUsd !== undefined ? { costUsd: Math.max(0, costUsd) } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(completedAt !== undefined ? { completedAt } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(error !== undefined ? { error } : {}),
      });
    }
  } else if (Array.isArray(waveSpan.meta?.['clusters'])) {
    const rawClusters = waveSpan.meta['clusters'] as unknown[];
    for (let i = 0; i < rawClusters.length; i += 1) {
      const item = rawClusters[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const clusterIndex = asOptionalNumber(rec['clusterIndex']) ?? i;
      const clusterId = asOptionalString(rec['clusterId']) ?? `cluster-${clusterIndex + 1}`;
      const label = asOptionalString(rec['label']) ?? clusterId;
      const matchedInv = isWaveLive ? activeResolvers[i] : undefined;
      workers.push({
        clusterId,
        clusterIndex,
        label,
        families: asStringArray(rec['families']),
        itemCount: Math.max(0, asNumber(rec['itemCount'])),
        targetUnits: asStringArray(rec['targetUnits']),
        status: waveSpan.status === 'running'
          ? (isWaveLive ? 'running' : 'failed')
          : waveSpan.status === 'ok'
            ? 'completed'
            : 'failed',
        ...(matchedInv?.id !== undefined ? { invocationId: matchedInv.id } : {}),
        ...(matchedInv?.model !== undefined ? { model: matchedInv.model } : {}),
        startedAt: matchedInv?.startedAt ?? waveSpan.startedAt,
      });
    }
  }

  let mergeStatus: Stage4WaveSummary['mergeStatus'];
  if (mergeSpan) {
    if (mergeSpan.status === 'running' && isWaveLive) mergeStatus = 'merging';
    else if (mergeSpan.status === 'ok') mergeStatus = 'completed';
    else mergeStatus = 'failed';
  } else if (waveSpan.status === 'ok') {
    mergeStatus = 'completed';
  } else if (isWaveLive) {
    mergeStatus = 'pending';
  } else {
    mergeStatus = 'failed';
  }

  const runningCount = workers.filter((w) => w.status === 'running').length;
  const promotedCount =
    asOptionalNumber(mergeSpan?.meta?.['promotedCount'])
    ?? workers.filter((w) => w.status === 'merged').length;
  const skippedCount =
    asOptionalNumber(mergeSpan?.meta?.['skippedCount'])
    ?? workers.filter((w) => w.status === 'conflicted' || w.status === 'regressed').length;
  const clusterCount = Math.max(workers.length, asNumber(waveSpan.meta?.['clusterCount']));

  return { clusterCount, runningCount, promotedCount, skippedCount, mergeStatus, workers };
}


export function attachWavesToRounds(params: {
  readonly stage: ConvergenceStage;
  readonly rounds: MutableRound[];
  readonly spans: readonly InternalConvergenceSpan[];
  readonly invocations: readonly Stage4InvocationSummary[];
  readonly activeInvocations: readonly Stage4InvocationSummary[];
  readonly isSpanLive: (span: InternalConvergenceSpan) => boolean;
}): void {
  const { stage, rounds, spans, invocations, activeInvocations, isSpanLive } = params;
  if (stage !== 4 || rounds.length === 0) return;

  const invocationsById = new Map<string, Stage4InvocationSummary>();
  for (const inv of invocations) if (inv.id) invocationsById.set(inv.id, inv);
  for (const inv of activeInvocations) if (inv.id) invocationsById.set(inv.id, inv);
  const activeResolvers = activeInvocations.filter((inv) => inv.role === 'resolver');

  const waveSpans = spans.filter((sp) => sp.kind === 'stage4-wave');
  const workerSpansByParent = new Map<string, InternalConvergenceSpan[]>();
  const mergeSpanByParent = new Map<string, InternalConvergenceSpan>();

  for (const sp of spans) {
    if (!sp.parentSpanId) continue;
    if (sp.kind === 'stage4-wave-worker') {
      const list = workerSpansByParent.get(sp.parentSpanId) ?? [];
      list.push(sp);
      workerSpansByParent.set(sp.parentSpanId, list);
    } else if (sp.kind === 'stage4-wave-merge') {
      mergeSpanByParent.set(sp.parentSpanId, sp);
    }
  }

  for (const waveSpan of waveSpans) {
    const waveTs = waveSpan.startedAt;
    const waveTree = asOptionalString(waveSpan.meta?.['verifiedTree']);
    let matchedIdx = -1;
    for (let i = 0; i < rounds.length; i += 1) {
      const round = rounds[i]!;
      const nextRound = rounds[i + 1];
      if (round.startedAt <= waveTs && (!nextRound || waveTs <= nextRound.startedAt)) {
        matchedIdx = i;
      }
    }
    if (matchedIdx < 0 && waveTree) {
      matchedIdx = rounds.findLastIndex((r) => r.treeOid === waveTree);
    }
    if (matchedIdx < 0) continue;

    const target = rounds[matchedIdx]!;
    const isLatestRound = matchedIdx === rounds.length - 1;
    const isWaveLive = isLatestRound && isSpanLive(waveSpan);
    target.wave = buildWaveSummaryFromSpans({
      waveSpan,
      workerSpans: workerSpansByParent.get(waveSpan.spanId) ?? [],
      mergeSpan: mergeSpanByParent.get(waveSpan.spanId),
      isWaveLive,
      invocationsById,
      activeResolvers: isWaveLive ? activeResolvers : [],
    });
  }

  const latestRound = rounds[rounds.length - 1]!;
  if (!latestRound.wave && activeResolvers.length > 1) {
    const roundActive = activeResolvers.filter(
      (inv) => (inv.startedAt ?? inv.createdAt) >= latestRound.startedAt,
    );
    if (roundActive.length > 1) {
      latestRound.wave = {
        clusterCount: roundActive.length,
        runningCount: roundActive.length,
        promotedCount: 0,
        skippedCount: 0,
        mergeStatus: 'pending',
        workers: roundActive.map((inv, idx) => ({
          clusterId: `worker-${idx + 1}`,
          clusterIndex: idx,
          label: `Worker ${idx + 1}`,
          families: [],
          itemCount: 0,
          targetUnits: [],
          status: 'running',
          ...(inv.id !== undefined ? { invocationId: inv.id } : {}),
          ...(inv.model !== undefined ? { model: inv.model } : {}),
          ...(inv.startedAt !== undefined ? { startedAt: inv.startedAt } : {}),
        })),
      };
    }
  }
}

