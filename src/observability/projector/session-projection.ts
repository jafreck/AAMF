/**
 * Session timeline projection, pause-gap computation, active-line safe-point
 * classification, live agent discovery, and span overlap math.
 *
 * @module observability/projector/session-projection
 */

import type { SafePointRecord } from "../../spec/contracts.js";
import { fileExists } from "../../util/fs.js";
import type {
  ActivitySpanRow,
  GateResultSummaryRow,
  InvocationLedgerRow,
  RunMetaRow,
  RunSessionRow,
  UnitRow,
} from "../../workspace/run-ledger.js";
import type { RunLockInspection } from "../../workspace/run-lock.js";
import {
  computeInvocationStartedAt,
  isAgentMetaLive,
  parseStageNumber,
  type AgentMetaFileEntry,
  type AgentMetaLivenessContext,
} from "../node-inspector.js";
import type {
  ActiveAgentSummary,
  SafePointSummary,
  SessionSummary,
} from "../progress-types.js";
import { AGENT_SPAN_ROLES, roundNum } from "./ledger-health.js";
import type { TimelinePauseGap } from "./types.js";

export function projectSessions(params: {
  readonly rawSessions: readonly RunSessionRow[];
  readonly lock: RunLockInspection;
  readonly meta: RunMetaRow;
  readonly invocations: readonly InvocationLedgerRow[];
  readonly gates: readonly GateResultSummaryRow[];
  readonly safePoints: readonly SafePointRecord[];
  readonly nowMs: number;
  readonly localHostname: string;
  readonly checkPidAlive: (pid: number) => boolean;
}): {
  readonly sessions: readonly SessionSummary[];
  readonly activeSession?: SessionSummary;
  readonly activeWallTimeMs: number;
  readonly calendarSpanMs: number;
  readonly pausedTimeMs: number;
  readonly pauseGaps: readonly TimelinePauseGap[];
} {
  const {
    rawSessions,
    lock,
    meta,
    invocations,
    gates,
    safePoints,
    nowMs,
    localHostname,
    checkPidAlive,
  } = params;

  const invWithStart = invocations.map((inv) => ({
    inv,
    startMs: Date.parse(computeInvocationStartedAt(inv.createdAt, inv.durationMs, inv.startedAt)),
    endMs: Date.parse(inv.createdAt),
  }));

  const summaries: SessionSummary[] = [];
  const pauseGaps: TimelinePauseGap[] = [];
  let activeSession: SessionSummary | undefined;

  const sorted = [...rawSessions].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  let prevEndedMs: number | undefined;
  let prevEndedIso: string | undefined;

  for (let idx = 0; idx < sorted.length; idx += 1) {
    const row = sorted[idx]!;
    const startMs = Date.parse(row.startedAt);
    let exitStatus: SessionSummary['exitStatus'] = row.exitStatus;
    let endedAt = row.endedAt;
    let exitReason = row.exitReason;

    if (row.exitStatus === 'running') {
      const isRemote = row.hostname.length > 0 && row.hostname !== localHostname;
      const pidAlive = isRemote || checkPidAlive(row.pid);
      const lockMatches =
        lock.state === 'active'
        && (isRemote || typeof lock.metadata.pid !== 'number' || lock.metadata.pid === row.pid);
      if (pidAlive && lockMatches) {
        exitStatus = 'running';
        endedAt = undefined;
      } else {
        exitStatus = 'crashed';
        endedAt = row.lastHeartbeatAt || row.startedAt;
        exitReason = row.exitReason ?? 'Process exited unexpectedly';
      }
    } else {
      endedAt = row.endedAt ?? row.lastHeartbeatAt;
    }

    const endMs = endedAt ? Date.parse(endedAt) : nowMs;
    const durationMs =
      Number.isFinite(startMs) && Number.isFinite(endMs)
        ? Math.max(0, endMs - startMs)
        : 0;

    let pauseBeforeMs: number | undefined;
    if (idx > 0 && prevEndedMs !== undefined && Number.isFinite(startMs) && startMs > prevEndedMs) {
      pauseBeforeMs = startMs - prevEndedMs;
      if (prevEndedIso) {
        pauseGaps.push({
          startedAt: prevEndedIso,
          endedAt: row.startedAt,
          durationMs: pauseBeforeMs,
          beforeSessionIndex: idx,
          afterSessionIndex: idx + 1,
        });
      }
    }

    // Attribute invocations by explicit sessionId or timestamp overlap
    let invCount = 0;
    let invCost = 0;
    for (const item of invWithStart) {
      const matches =
        item.inv.sessionId !== undefined
          ? item.inv.sessionId === row.sessionId
          : Number.isFinite(item.endMs)
            && Number.isFinite(startMs)
            && item.endMs >= startMs - 2_000
            && item.endMs <= endMs + 2_000;
      if (matches) {
        invCount += 1;
        invCost += item.inv.costUsd;
      }
    }

    const summary: SessionSummary = {
      sessionId: row.sessionId,
      index: idx + 1,
      generation: row.generation,
      pid: row.pid,
      hostname: row.hostname,
      command: row.command,
      ...(row.fromSafePoint !== undefined ? { fromSafePoint: row.fromSafePoint } : {}),
      startedAt: row.startedAt,
      lastHeartbeatAt: row.lastHeartbeatAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
      durationMs,
      exitStatus,
      ...(exitReason !== undefined ? { exitReason } : {}),
      ...(pauseBeforeMs !== undefined && pauseBeforeMs > 0 ? { pauseBeforeMs } : {}),
      invocations: invCount,
      costUsd: roundNum(invCost, 6),
    };
    summaries.push(summary);
    if (exitStatus === 'running') {
      activeSession = summary;
    }
    if (Number.isFinite(endMs)) {
      prevEndedMs = endMs;
      prevEndedIso = endedAt ?? new Date(endMs).toISOString();
    }
  }

  const activeWallTimeMs = summaries.reduce((sum, s) => sum + s.durationMs, 0);

  const startCandidates: number[] = [];
  const endCandidates: number[] = [];
  const mc = Date.parse(meta.createdAt);
  const mu = Date.parse(meta.updatedAt);
  if (Number.isFinite(mc)) startCandidates.push(mc);
  if (Number.isFinite(mu)) endCandidates.push(mu);
  for (const s of summaries) {
    const sm = Date.parse(s.startedAt);
    const em = s.endedAt ? Date.parse(s.endedAt) : nowMs;
    if (Number.isFinite(sm)) startCandidates.push(sm);
    if (Number.isFinite(em)) endCandidates.push(em);
  }
  for (const item of invWithStart) {
    if (Number.isFinite(item.startMs)) startCandidates.push(item.startMs);
    if (Number.isFinite(item.endMs)) endCandidates.push(item.endMs);
  }
  for (const g of gates) {
    const gm = Date.parse(g.createdAt);
    if (Number.isFinite(gm)) endCandidates.push(gm);
  }
  for (const sp of safePoints) {
    const spm = Date.parse(sp.createdAt);
    if (Number.isFinite(spm)) endCandidates.push(spm);
  }

  const earliestMs = startCandidates.length > 0 ? Math.min(...startCandidates) : 0;
  const latestMs = endCandidates.length > 0 ? Math.max(...endCandidates) : earliestMs;
  const calendarSpanMs = Math.max(activeWallTimeMs, Math.max(0, latestMs - earliestMs));
  const pausedTimeMs = Math.max(0, calendarSpanMs - activeWallTimeMs);

  return {
    sessions: summaries,
    ...(activeSession !== undefined ? { activeSession } : {}),
    activeWallTimeMs,
    calendarSpanMs,
    pausedTimeMs,
    pauseGaps,
  };
}


export function projectSafePoints(params: {
  readonly safePoints: readonly SafePointRecord[];
  readonly currentGeneration: number;
  readonly unitRows: readonly UnitRow[];
  readonly sessions: readonly RunSessionRow[];
  readonly hasUnits: boolean;
  readonly hasTasks: boolean;
}): readonly SafePointSummary[] {
  const { safePoints, currentGeneration, unitRows, sessions, hasUnits, hasTasks } = params;
  const unitById = new Map<string, (typeof unitRows)[number]>(unitRows.map((u) => [u.unitId, u]));
  const currentGenNames = new Set(
    safePoints.filter((s) => s.generation === currentGeneration).map((s) => s.name),
  );
  const rewindFrom =
    currentGeneration > 0
      ? sessions.find((s) => s.generation === currentGeneration && s.fromSafePoint !== undefined)?.fromSafePoint
      : undefined;

  return safePoints.map((sp): SafePointSummary => {
    let activeLine = false;
    if (sp.generation === currentGeneration) {
      activeLine = true;
    } else if (sp.generation < currentGeneration) {
      if (sp.name === 'final' || sp.name === 'verified' || sp.name === 'oracle') {
        activeLine = false;
      } else if (sp.kind === 'cut') {
        activeLine =
          sp.unitCerts.length > 0
          && sp.unitCerts.every((cert) => {
            const currentUnit = unitById.get(cert.unitId);
            if (!currentUnit) return false;
            return (
              (currentUnit.cert?.commitOid !== undefined && currentUnit.cert.commitOid === cert.commitOid)
              || (currentUnit.certTree !== undefined && currentUnit.certTree === cert.treeOid)
            );
          });
      } else if (sp.name === 'init') {
        activeLine = !currentGenNames.has('init');
      } else if (sp.name === 'plan') {
        activeLine = hasUnits && !currentGenNames.has('plan') && rewindFrom !== 'init';
      } else if (sp.name === 'skeleton') {
        activeLine =
          hasTasks
          && !currentGenNames.has('skeleton')
          && rewindFrom !== 'init'
          && rewindFrom !== 'plan';
      }
    }

    return {
      name: sp.name,
      kind: sp.kind,
      recordedAt: sp.createdAt,
      generation: sp.generation,
      commitOid: sp.commitOid,
      treeOid: sp.treeOid,
      activeLine,
    };
  });
}


function formatActiveAgentLabel(agent: {
  readonly stage: number;
  readonly role: string;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly attempt?: number;
  readonly spanLabel?: string;
}): string {
  if (agent.spanLabel && agent.spanLabel.trim().length > 0) return agent.spanLabel.trim();
  if (agent.taskId) return `${agent.role} · ${agent.taskId}`;
  if (agent.unitId) {
    return agent.attempt && agent.attempt > 1
      ? `${agent.role} · ${agent.unitId} #${agent.attempt}`
      : `${agent.role} · ${agent.unitId}`;
  }
  return agent.attempt && agent.attempt > 1
    ? `${agent.role} · Stage ${agent.stage} #${agent.attempt}`
    : `${agent.role} (Stage ${agent.stage})`;
}


export async function projectActiveAgents(params: {
  readonly lock: RunLockInspection;
  readonly currentGeneration: number;
  readonly activeSession?: SessionSummary;
  readonly spans: readonly ActivitySpanRow[];
  readonly recentMeta: readonly AgentMetaFileEntry[];
  readonly completedIds: ReadonlySet<string>;
  readonly livePending?: readonly InvocationLedgerRow[];
  readonly nowMs: number;
  readonly localHostname: string;
  readonly checkPidAlive: (pid: number) => boolean;
}): Promise<{
  readonly activeAgents: readonly ActiveAgentSummary[];
  readonly liveSpans: readonly ActivitySpanRow[];
}> {
  const {
    lock,
    currentGeneration,
    activeSession,
    spans,
    recentMeta,
    completedIds,
    nowMs,
    localHostname,
    checkPidAlive,
  } = params;

  if (lock.state !== 'active') {
    return { activeAgents: [], liveSpans: [] };
  }

  const liveSpans = spans.filter(
    (s) =>
      s.status === 'running'
      && s.generation === currentGeneration
      && !(s.invocationId && completedIds.has(s.invocationId))
      && (!activeSession || !s.sessionId || s.sessionId === activeSession.sessionId),
  );

  const livenessCtx: AgentMetaLivenessContext = {
    lock,
    ...(activeSession !== undefined ? { activeSessionId: activeSession.sessionId } : {}),
    currentGeneration,
    completedIds,
    localHostname,
    isPidAlive: checkPidAlive,
  };

  const liveMetaEntries: Array<{ readonly entry: AgentMetaFileEntry; readonly hasLog: boolean }> = [];
  for (const entry of recentMeta) {
    if (!isAgentMetaLive(entry.meta, livenessCtx)) continue;
    const hasLog = await fileExists(entry.logPath);
    liveMetaEntries.push({ entry, hasLog });
  }

  const byKey = new Map<string, ActiveAgentSummary>();
  const spanByInvocationId = new Map<string, ActivitySpanRow>();
  const liveWaveWorkerSpans: ActivitySpanRow[] = [];
  for (const span of liveSpans) {
    if (span.invocationId) spanByInvocationId.set(span.invocationId, span);
    if (span.kind === 'stage4-wave-worker') liveWaveWorkerSpans.push(span);
  }
  const claimedWaveSpanIds = new Set<string>();

  // 1. Add verified-live `.meta.json` agents first (richest model/attempt/log info)
  for (const { entry, hasLog } of liveMetaEntries) {
    const { meta } = entry;
    const stage = parseStageNumber(meta.stage);
    let matchingSpan = spanByInvocationId.get(meta.id);
    if (!matchingSpan && stage === 4 && meta.role === 'resolver') {
      matchingSpan = liveWaveWorkerSpans.find((s) => !claimedWaveSpanIds.has(s.spanId));
    }
    if (matchingSpan) claimedWaveSpanIds.add(matchingSpan.spanId);
    const startedMs = Date.parse(meta.startedAt);
    const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0;
    const dedupKey = meta.id || `${stage}:${meta.role}:${meta.unitId ?? ''}:${meta.taskId ?? ''}`;
    byKey.set(dedupKey, {
      id: meta.id,
      stage,
      role: meta.role,
      ...(meta.unitId !== undefined ? { unitId: meta.unitId } : {}),
      ...(meta.taskId !== undefined ? { taskId: meta.taskId } : {}),
      attempt: meta.attempt,
      ...(meta.model ? { model: meta.model } : {}),
      startedAt: meta.startedAt,
      elapsedMs,
      label: formatActiveAgentLabel({
        stage,
        role: meta.role,
        unitId: meta.unitId,
        taskId: meta.taskId,
        attempt: meta.attempt,
        spanLabel: matchingSpan?.label,
      }),
      hasLogFile: hasLog,
      ...(meta.sessionId ?? activeSession?.sessionId ? { sessionId: meta.sessionId ?? activeSession?.sessionId } : {}),
    });
  }

  // Dispatch is durable before subprocess metadata/logs are created.
  for (const inv of params.livePending ?? []) {
    if (byKey.has(inv.id)) continue;
    const startedAt = inv.startedAt ?? inv.createdAt;
    let matchingSpan = spanByInvocationId.get(inv.id);
    if (!matchingSpan && inv.stage === 4 && inv.role === 'resolver') {
      matchingSpan = liveWaveWorkerSpans.find((s) => !claimedWaveSpanIds.has(s.spanId));
    }
    if (matchingSpan) claimedWaveSpanIds.add(matchingSpan.spanId);
    byKey.set(inv.id, {
      id: inv.id, stage: inv.stage, role: inv.role, model: inv.model, attempt: inv.attempt,
      unitId: inv.unitId, taskId: inv.taskId, sessionId: inv.sessionId, startedAt,
      elapsedMs: Math.max(0, nowMs - Date.parse(startedAt)),
      label: formatActiveAgentLabel({ ...inv, spanLabel: matchingSpan?.label }), hasLogFile: false,
    });
  }

  // 2. Add live single-agent `activity_spans` not already represented by a dispatch or `.meta.json`
  for (const span of liveSpans) {
    const role = AGENT_SPAN_ROLES[span.kind];
    if (!role) continue;
    if (span.invocationId && byKey.has(span.invocationId)) continue;
    if (claimedWaveSpanIds.has(span.spanId)) continue;
    const alreadyCovered =
      span.kind !== 'stage4-wave-worker'
      && [...byKey.values()].some(
        (a) =>
          a.stage === span.stage
          && (span.taskId ? a.taskId === span.taskId : a.unitId === span.unitId && a.role === role),
      );
    if (alreadyCovered) continue;

    const startedMs = Date.parse(span.startedAt);
    const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0;
    const key = span.invocationId ?? `span:${span.spanId}`;
    byKey.set(key, {
      ...(span.invocationId !== undefined ? { id: span.invocationId } : {}),
      stage: span.stage,
      role,
      ...(span.unitId !== undefined ? { unitId: span.unitId } : {}),
      ...(span.taskId !== undefined ? { taskId: span.taskId } : {}),
      startedAt: span.startedAt,
      elapsedMs,
      label: formatActiveAgentLabel({
        stage: span.stage,
        role,
        unitId: span.unitId,
        taskId: span.taskId,
        spanLabel: span.label,
      }),
      hasLogFile: false,
      ...(span.sessionId ?? activeSession?.sessionId ? { sessionId: span.sessionId ?? activeSession?.sessionId } : {}),
    });
  }

  const activeAgents = [...byKey.values()].sort(
    (a, b) => a.stage - b.stage || a.startedAt.localeCompare(b.startedAt) || a.label.localeCompare(b.label),
  );
  return { activeAgents, liveSpans };
}


export function computeActiveOverlapMs(
  startMs: number,
  endMs: number,
  sessions: readonly SessionSummary[],
  nowMs: number,
): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  if (sessions.length === 0) return endMs - startMs;
  let total = 0;
  for (const s of sessions) {
    const sStart = Date.parse(s.startedAt);
    const sEnd = s.endedAt ? Date.parse(s.endedAt) : nowMs;
    if (!Number.isFinite(sStart) || !Number.isFinite(sEnd)) continue;
    const oStart = Math.max(startMs, sStart);
    const oEnd = Math.min(endMs, sEnd);
    if (oEnd > oStart) total += oEnd - oStart;
  }
  return total;
}


export function isSpanLive(
  sp: ActivitySpanRow,
  lockActive: boolean,
  currentGeneration: number,
  activeSession?: SessionSummary,
): boolean {
  return (
    sp.status === 'running'
    && lockActive
    && sp.generation === currentGeneration
    && (!activeSession || !sp.sessionId || sp.sessionId === activeSession.sessionId)
  );
}


export function computeSpanBoundedEndMs(
  sp: ActivitySpanRow,
  live: boolean,
  sessions: readonly SessionSummary[],
  nowMs: number,
): number {
  const s = Date.parse(sp.startedAt);
  if (sp.endedAt) {
    const e = Date.parse(sp.endedAt);
    return Number.isFinite(e) ? e : s;
  }
  if (live) return nowMs;
  if (sp.status === 'running') {
    if (sp.sessionId) {
      const owner = sessions.find((ses) => ses.sessionId === sp.sessionId);
      if (owner) {
        const ownerEnd = Date.parse(owner.endedAt ?? owner.lastHeartbeatAt);
        if (Number.isFinite(ownerEnd)) return Math.max(s, Math.min(nowMs, ownerEnd));
      }
    }
    let latestClosed = s;
    for (const ses of sessions) {
      const sesEnd = ses.endedAt ? Date.parse(ses.endedAt) : Number.NaN;
      if (Number.isFinite(sesEnd) && sesEnd > latestClosed) latestClosed = sesEnd;
    }
    return Math.min(nowMs, latestClosed);
  }
  return s;
}


export function computeSpanDurationMs(
  sp: ActivitySpanRow,
  live: boolean,
  sessions: readonly SessionSummary[],
  nowMs: number,
): number {
  if (sp.durationMs !== undefined && sp.status !== 'running') {
    return Math.max(0, sp.durationMs);
  }
  const s = Date.parse(sp.startedAt);
  if (!Number.isFinite(s)) return 0;
  if (sp.endedAt) {
    const e = Date.parse(sp.endedAt);
    return Number.isFinite(e) && e > s ? e - s : 0;
  }
  if (live) {
    return Math.max(0, nowMs - s);
  }
  if (sp.status === 'running') {
    const boundedEnd = computeSpanBoundedEndMs(sp, false, sessions, nowMs);
    if (sp.sessionId) {
      const owner = sessions.find((ses) => ses.sessionId === sp.sessionId);
      if (owner) {
        return computeActiveOverlapMs(s, boundedEnd, [owner], nowMs);
      }
    }
    return computeActiveOverlapMs(s, boundedEnd, sessions, nowMs);
  }
  return 0;
}


export function parseFiniteTs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

