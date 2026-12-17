/**
 * Gate-to-round clustering, session-round counting, resolver pairing, and
 * Stage 5 work-package attachment for convergence progress projection.
 *
 * @module observability/convergence/round-builder
 */

import type {
  RunProcessStatus,
  SessionSummary,
  Stage4GateStatus,
  Stage4InvocationSummary,
  Stage4RoundView,
  Stage5WorkPackageSummary,
} from "../progress-types.js";
import { compareInvocations } from "./active-metas.js";
import {
  ROUND_CLUSTER_WINDOW_MS,
  ROUND_SPAN_TOLERANCE_MS,
  asNumber,
  asOptionalNumber,
  asOptionalString,
  canonicalGateRank,
  isAuditGateName,
  isDiffAuditGateName,
  type ConvergenceGateRoundInput,
  type InternalConvergenceSpan,
  type InternalGateEntry,
  type MutableRound,
} from "./progress-types.js";

export function groupGatesIntoRounds(entries: readonly InternalGateEntry[]): MutableRound[] {
  const rounds: MutableRound[] = [];

  for (const entry of entries) {
    const gate = entry.status;
    if (isDiffAuditGateName(gate.gateName)) continue;
    const current = rounds[rounds.length - 1];
    const gateMs = Date.parse(gate.createdAt);
    const prevMs = current ? Date.parse(current.lastGateAt) : Number.NaN;
    const withinWindow =
      Number.isFinite(gateMs)
      && Number.isFinite(prevMs)
      && Math.abs(gateMs - prevMs) <= ROUND_CLUSTER_WINDOW_MS;

    const sameTreeAndScope =
      current !== undefined
      && current.treeOid === gate.treeOid
      && current.scopeId === gate.scopeId;

    const canMergeIntoCurrent =
      sameTreeAndScope
      && !current.gateNames.has(gate.gateName)
      && (withinWindow || isAuditGateName(gate.gateName));

    const canReplaceColdCertGate =
      sameTreeAndScope
      && (current.scopeId === 'oracle'
        || current.scopeId === 'verified'
        || current.scopeId === 'final'
        || current.scopeId.startsWith('final-'))
      && !isAuditGateName(gate.gateName)
      && current.gateNames.has(gate.gateName)
      && current.sessionId === entry.sessionId
      && (current.replacedGateNames !== undefined
        ? !current.replacedGateNames.has(gate.gateName)
        : current.gates.length > 0 && current.gates.every((g) => g.passed));

    if (canMergeIntoCurrent) {
      current.gates.push(gate);
      current.gateNames.add(gate.gateName);
      current.verifyDurationMs += entry.durationMs;
      if (!current.sessionId && entry.sessionId) {
        current.sessionId = entry.sessionId;
      }
      if (gate.createdAt > current.lastGateAt) {
        current.lastGateAt = gate.createdAt;
      }
    } else if (canReplaceColdCertGate) {
      const existingIdx = current.gates.findIndex((g) => g.gateName === gate.gateName);
      if (existingIdx >= 0) current.gates[existingIdx] = gate;
      else current.gates.push(gate);
      current.replacedGateNames ??= new Set<string>();
      current.replacedGateNames.add(gate.gateName);
      current.verifyDurationMs += entry.durationMs;
      if (gate.createdAt > current.lastGateAt) {
        current.lastGateAt = gate.createdAt;
      }
    } else {
      rounds.push({
        scopeId: gate.scopeId,
        treeOid: gate.treeOid,
        startedAt: gate.createdAt,
        lastGateAt: gate.createdAt,
        gates: [gate],
        gateNames: new Set([gate.gateName]),
        verifyDurationMs: entry.durationMs,
        ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
        resolverAttempts: 0,
      });
    }
  }

  for (const round of rounds) {
    round.gates.sort(
      (a, b) => canonicalGateRank(a.gateName) - canonicalGateRank(b.gateName) || a.gateName.localeCompare(b.gateName),
    );
  }

  return rounds;
}

/**
 * Count distinct convergence rounds for `scopeId` (`'oracle'` in Stage 4,
 * `'verified'` in Stage 5) using the exact same round-grouping rules as the
 * convergence progress projector.
 */

export function countConvergenceRounds(
  gates: readonly ConvergenceGateRoundInput[],
  scopeId = 'oracle',
): number {
  const entries: InternalGateEntry[] = gates
    .filter((g) => g.scopeId === scopeId)
    .map((g) => ({
      status: {
        gateName: g.gateName,
        scopeId: g.scopeId,
        passed: g.passed,
        findingCount: 0,
        findings: [],
        treeOid: g.treeOid,
        createdAt: g.createdAt,
      },
      durationMs: 0,
      ...(g.sessionId !== undefined ? { sessionId: g.sessionId } : {}),
    }));
  return groupGatesIntoRounds(entries).length;
}


export function findCoveringRoundSpan(
  round: Pick<MutableRound, 'scopeId' | 'startedAt' | 'sessionId'>,
  primaryScope: string,
  roundSpans: readonly InternalConvergenceSpan[],
): InternalConvergenceSpan | undefined {
  if (round.scopeId !== primaryScope || roundSpans.length === 0) return undefined;

  const spansToSearch =
    round.sessionId !== undefined
      ? roundSpans.filter((sp) => sp.sessionId === undefined || sp.sessionId === round.sessionId)
      : roundSpans;
  if (spansToSearch.length === 0) return undefined;

  const roundStartMs = Date.parse(round.startedAt);
  let strictMatch: InternalConvergenceSpan | undefined;
  let strictWidth = Number.POSITIVE_INFINITY;
  let strictStartDelta = Number.POSITIVE_INFINITY;
  for (const sp of spansToSearch) {
    const spStartMs = Date.parse(sp.startedAt);
    const spEndMs = sp.endedAt ? Date.parse(sp.endedAt) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(roundStartMs) && Number.isFinite(spStartMs)) {
      if (roundStartMs >= spStartMs && roundStartMs <= spEndMs) {
        const width = Number.isFinite(spEndMs) ? Math.max(0, spEndMs - spStartMs) : Number.POSITIVE_INFINITY;
        const startDelta = roundStartMs - spStartMs;
        const isBetter =
          strictMatch === undefined
          || width < strictWidth
          || (width === Number.POSITIVE_INFINITY && strictWidth === Number.POSITIVE_INFINITY && startDelta < strictStartDelta);
        if (isBetter) {
          strictMatch = sp;
          strictWidth = width;
          strictStartDelta = startDelta;
        }
      }
    } else if (sp.startedAt <= round.startedAt && (!sp.endedAt || round.startedAt <= sp.endedAt)) {
      if (strictMatch === undefined) strictMatch = sp;
    }
  }
  if (strictMatch !== undefined) return strictMatch;

  if (!Number.isFinite(roundStartMs)) return undefined;
  let nearestMatch: InternalConvergenceSpan | undefined;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const sp of spansToSearch) {
    const spStartMs = Date.parse(sp.startedAt);
    if (!Number.isFinite(spStartMs)) continue;
    const spEndMs = sp.endedAt ? Date.parse(sp.endedAt) : Number.POSITIVE_INFINITY;
    const distance =
      roundStartMs < spStartMs
        ? spStartMs - roundStartMs
        : roundStartMs > spEndMs
          ? roundStartMs - spEndMs
          : 0;
    if (distance <= ROUND_SPAN_TOLERANCE_MS && distance < nearestDistance) {
      nearestMatch = sp;
      nearestDistance = distance;
    }
  }
  return nearestMatch;
}


function findLastAttemptResetIndex(
  primaryRounds: readonly Stage4RoundView[],
  primaryRoundSpans: readonly (InternalConvergenceSpan | undefined)[],
): number {
  let lastAttempt: number | undefined;
  let lastResetIdx = 0;
  for (let i = 0; i < primaryRounds.length; i += 1) {
    const round = primaryRounds[i]!;
    const span = primaryRoundSpans[i];
    const spanAttempt =
      asOptionalNumber(span?.meta?.['sessionAttempt'])
      ?? asOptionalNumber(span?.meta?.['attempt']);
    const attempt = spanAttempt ?? round.resolver?.attempt;
    if (attempt === undefined) continue;
    if (lastAttempt !== undefined && (attempt < lastAttempt || (attempt === 1 && lastAttempt === 1))) {
      lastResetIdx = i;
    }
    lastAttempt = attempt;
  }
  return lastResetIdx;
}


export function computeCurrentSessionRound(params: {
  readonly primaryRounds: readonly Stage4RoundView[];
  readonly primaryRoundSpans: readonly (InternalConvergenceSpan | undefined)[];
  readonly roundSpans: readonly InternalConvergenceSpan[];
  readonly activeSessionId?: string;
  readonly sessions?: readonly SessionSummary[];
  readonly lockAcquiredAt?: string;
  readonly runStatus: RunProcessStatus;
}): number {
  const {
    primaryRounds,
    primaryRoundSpans,
    roundSpans,
    activeSessionId,
    sessions,
    lockAcquiredAt,
    runStatus,
  } = params;
  const total = primaryRounds.length;
  if (total === 0) return 0;

  const latestRound = primaryRounds[total - 1]!;
  const latestSpan = primaryRoundSpans[total - 1];
  const latestSessionId =
    activeSessionId
    ?? latestRound.sessionId
    ?? sessions?.[sessions.length - 1]?.sessionId;

  const latestSpanSessionAttempt = asOptionalNumber(latestSpan?.meta?.['sessionAttempt']);
  if (latestSpanSessionAttempt !== undefined && latestSpanSessionAttempt >= 1) {
    const spanSessionId = latestSpan?.sessionId ?? latestRound.sessionId;
    if (activeSessionId && spanSessionId && spanSessionId !== activeSessionId) {
      return 0;
    }
    return Math.floor(latestSpanSessionAttempt);
  }

  if (latestSessionId) {
    const inLatestSession: Stage4RoundView[] = [];
    const inLatestSessionSpans: (InternalConvergenceSpan | undefined)[] = [];
    for (let i = 0; i < total; i += 1) {
      if (primaryRounds[i]!.sessionId === latestSessionId) {
        inLatestSession.push(primaryRounds[i]!);
        inLatestSessionSpans.push(primaryRoundSpans[i]);
      }
    }
    if (inLatestSession.length < total) {
      if (inLatestSession.length === 0) return 0;
      const resetIdx = findLastAttemptResetIndex(inLatestSession, inLatestSessionSpans);
      return inLatestSession.length - resetIdx;
    }
  }

  const resetIdx = findLastAttemptResetIndex(primaryRounds, primaryRoundSpans);
  if (resetIdx > 0) return total - resetIdx;

  if (runStatus === 'running' && lockAcquiredAt !== undefined) {
    const lockMs = Date.parse(lockAcquiredAt);
    if (Number.isFinite(lockMs)) {
      const sinceLock = primaryRounds.filter((r) => {
        const ts = Date.parse(r.startedAt);
        return Number.isFinite(ts) && ts >= lockMs - 2_000;
      }).length;
      if (sinceLock > 0 && sinceLock < total) return sinceLock;
      if (sinceLock === 0) {
        const hasLiveRoundSpanSinceLock = roundSpans.some((sp) => {
          const ts = Date.parse(sp.startedAt);
          return Number.isFinite(ts) && ts >= lockMs - 2_000;
        });
        if (hasLiveRoundSpanSinceLock) return 0;
      }
    }
  }

  return total;
}


export function pairResolversWithRounds(
  rounds: MutableRound[],
  completedResolvers: readonly Stage4InvocationSummary[],
): void {
  if (rounds.length === 0 || completedResolvers.length === 0) return;

  for (const inv of completedResolvers) {
    const invTs = inv.createdAt;
    let matchedIdx = -1;
    for (let i = 0; i < rounds.length; i += 1) {
      const round = rounds[i]!;
      const nextRound = rounds[i + 1];
      if (round.startedAt <= invTs && (!nextRound || invTs <= nextRound.startedAt)) {
        matchedIdx = i;
      }
    }
    if (matchedIdx < 0) continue;
    const target = rounds[matchedIdx]!;
    target.resolver = inv;
    target.resolverAttempts += 1;
  }
}


export function attachStage5WorkPackages(
  rounds: MutableRound[],
  spans: readonly InternalConvergenceSpan[],
  invocations: readonly Stage4InvocationSummary[],
  activeInvocations: readonly Stage4InvocationSummary[],
): void {
  const packagesByBatch = new Map<MutableRound, Map<number, Map<string, Stage5WorkPackageSummary>>>();
  const candidates = [...invocations, ...activeInvocations];
  const invocationsById = new Map(
    candidates.flatMap((inv) => (inv.id ? [[inv.id, inv] as const] : [])),
  );
  const invocationsByTask = new Map<string, Stage4InvocationSummary[]>();
  for (const inv of candidates) {
    if (!inv.taskId) continue;
    const list = invocationsByTask.get(inv.taskId) ?? [];
    list.push(inv);
    invocationsByTask.set(inv.taskId, list);
  }

  for (const span of spans) {
    if (span.kind !== 'stage5-resolver') continue;
    const roundIndex = rounds.findLastIndex((round) => round.startedAt <= span.startedAt);
    if (roundIndex < 0) continue;

    const meta = span.meta ?? {};
    const workPackageId = asOptionalString(meta['workPackageId']);
    if (!workPackageId) continue;
    const index = Math.max(0, asNumber(meta['workPackageIndex']));
    const total = Math.max(index + 1, asNumber(meta['totalWorkPackages']));
    const roundNumber = asOptionalNumber(meta['round']);
    const taskId =
      span.taskId
      ?? (roundNumber !== undefined
        ? `stage5-wp-${workPackageId}-r${roundNumber}`
        : undefined);
    const matchingInvocations = taskId ? invocationsByTask.get(taskId) ?? [] : [];
    const invocation =
      (span.invocationId ? invocationsById.get(span.invocationId) : undefined)
      ?? [...matchingInvocations].sort(compareInvocations).at(-1);
    const status: Stage5WorkPackageSummary['status'] =
      span.status === 'running'
        ? 'running'
        : span.status === 'failed'
          ? 'failed'
          : span.status === 'cancelled'
            ? 'cancelled'
            : 'completed';
    const title = asOptionalString(meta['title']) ?? span.label ?? workPackageId;
    const workPackage: Stage5WorkPackageSummary = {
      workPackageId,
      index,
      total,
      title,
      status,
      startedAt: span.startedAt,
      ...(invocation?.id !== undefined ? { invocationId: invocation.id } : {}),
      ...(invocation?.status !== undefined ? { resolverStatus: invocation.status } : {}),
      ...(invocation?.model !== undefined ? { model: invocation.model } : {}),
      ...(span.durationMs !== undefined ? { durationMs: span.durationMs } : {}),
      ...(invocation?.costUsd !== undefined ? { costUsd: invocation.costUsd } : {}),
      ...(invocation?.error ?? asOptionalString(meta['error'])
        ? { error: invocation?.error ?? asOptionalString(meta['error']) }
        : {}),
    };
    const target = rounds[roundIndex]!;
    const batchAttempt = roundNumber ?? 0;
    const byAttempt =
      packagesByBatch.get(target) ?? new Map<number, Map<string, Stage5WorkPackageSummary>>();
    const workPackages = byAttempt.get(batchAttempt) ?? new Map<string, Stage5WorkPackageSummary>();
    const existing = workPackages.get(workPackageId);
    if (!existing || existing.startedAt <= workPackage.startedAt) {
      workPackages.set(workPackageId, workPackage);
    }
    byAttempt.set(batchAttempt, workPackages);
    packagesByBatch.set(target, byAttempt);
  }

  for (const [round, byAttempt] of packagesByBatch) {
    round.workPackageBatches = [...byAttempt.entries()]
      .sort(([a], [b]) => a - b)
      .map(([attempt, packagesById]) => ({
        attempt,
        workPackages: [...packagesById.values()].sort(
          (a, b) => a.index - b.index || a.workPackageId.localeCompare(b.workPackageId),
        ),
      }));
  }
}


export function buildLatestGates(rounds: readonly MutableRound[]): readonly Stage4GateStatus[] {
  if (rounds.length === 0) return [];
  const latestRound = rounds[rounds.length - 1]!;
  const byName = new Map<string, Stage4GateStatus>();
  for (const gate of latestRound.gates) byName.set(gate.gateName, gate);

  const isAuditOnlyLatest =
    latestRound.gates.length > 0 && latestRound.gates.every((g) => isAuditGateName(g.gateName));
  if (isAuditOnlyLatest && rounds.length >= 2) {
    const prevRound = rounds[rounds.length - 2]!;
    if (prevRound.treeOid === latestRound.treeOid) {
      for (const gate of prevRound.gates) {
        if (!isAuditGateName(gate.gateName) && !byName.has(gate.gateName)) {
          byName.set(gate.gateName, gate);
        }
      }
    }
  }
  return [...byName.values()].sort(
    (a, b) => canonicalGateRank(a.gateName) - canonicalGateRank(b.gateName) || a.gateName.localeCompare(b.gateName),
  );
}


export function matchRoundSession(
  explicitSessionId: string | undefined,
  startedAt: string,
  sessions: readonly SessionSummary[] | undefined,
): { readonly sessionId?: string; readonly sessionIndex?: number } {
  if (!sessions || sessions.length === 0) {
    return explicitSessionId !== undefined ? { sessionId: explicitSessionId } : {};
  }
  if (explicitSessionId) {
    const exact = sessions.find((s) => s.sessionId === explicitSessionId);
    if (exact) return { sessionId: exact.sessionId, sessionIndex: exact.index };
  }
  const tsMs = Date.parse(startedAt);
  if (!Number.isFinite(tsMs)) {
    return explicitSessionId !== undefined ? { sessionId: explicitSessionId } : {};
  }
  for (const s of sessions) {
    const startMs = Date.parse(s.startedAt);
    const endMs = s.endedAt ? Date.parse(s.endedAt) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(startMs) && tsMs >= startMs - 2_000 && tsMs <= endMs + 2_000) {
      return { sessionId: s.sessionId, sessionIndex: s.index };
    }
  }
  return explicitSessionId !== undefined ? { sessionId: explicitSessionId } : {};
}

