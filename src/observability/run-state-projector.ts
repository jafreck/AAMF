/**
 * Authoritative, strictly read-only run-state projector for the AAMF migration
 * visualizer.
 *
 * Reconciles `<stateDir>/run.db`, `<stateDir>/run.lock`,
 * `<stateDir>/plan/frozen-plan.json`, `<stateDir>/plan/architecture-proposal.json`,
 * `<stateDir>/progress.json`, and `<stateDir>/logs/agents/*.meta.json` into a
 * single consistent `ProgressSnapshot`, plus dedicated `TimelinePayload` and
 * `HistoryPayload` views across Stages 0–4, multi-session resumes, crashes, and
 * generation rewinds.
 *
 * Never acquires locks or mutates `run.db`.
 *
 * @module observability/run-state-projector
 */

import { hostname as osHostname } from 'node:os';
import { join, resolve } from 'node:path';
import type { FrozenPlan, ObligationRecord, SafePointRecord } from '../spec/contracts.js';
import { fileExists, readJson } from '../util/fs.js';
import {
  RunLedger,
  summarizeInvocationCosts,
  type ActivitySpanRow,
  type AttemptRow,
  type CostBreakdown,
  type CostSummary,
  type FlowSnapshotRow,
  type GateResultRow,
  type InvocationLedgerRow,
  type InvocationMetering,
  type MergeMetricsSnapshot,
  type RunMetaRow,
  type RunSessionRow,
  type TaskRow,
  type UnitRow,
} from '../workspace/run-ledger.js';
import {
  inspectRunLock,
  isPidAlive,
  type InspectRunLockOptions,
  type RunLockInspection,
} from '../workspace/run-lock.js';
import type { TaskNodeTelemetry, UnitNodeTelemetry } from './graph-layout.js';
import {
  computeInvocationStartedAt,
  isAgentMetaLive,
  isPendingDispatchLive,
  parseStageNumber,
  readRecentAgentMetaFiles,
  type AgentMetaFileEntry,
  type AgentMetaLivenessContext,
} from './node-inspector.js';
import type {
  ActiveAgentSummary,
  ProgressSnapshot,
  RunProcessStatus,
  SafePointSummary,
  SessionSummary,
  StageProgressSummary,
  StageSubstepSummary,
  TaskProgressEntry,
  TaskProgressStatus,
  UnitProgressEntry,
  UnitProgressStatus,
} from './progress.js';
import { normalizeSnapshotMetering } from './progress.js';
import { STAGE4_LABEL, loadStage4Progress } from './stage4-progress.js';

const PAUSE_GAP_THRESHOLD_MS = 20 * 60 * 1000;
const PROGRESS_JSON_LOCK_GRACE_MS = 2_000;
const PROGRESS_JSON_WIP_GRACE_MS = 5_000;
const RECENT_META_LIMIT = 32;

const STAGE_META: readonly { readonly stage: number; readonly shortLabel: string; readonly title: string; readonly fullLabel: string }[] = Object.freeze([
  { stage: 0, shortLabel: 'Stage 0', title: 'Index & Baseline', fullLabel: 'Stage 0: Index & Baseline' },
  { stage: 1, shortLabel: 'Stage 1', title: 'Architect & Propose', fullLabel: 'Stage 1: Architect & Propose' },
  { stage: 2, shortLabel: 'Stage 2', title: 'Scaffold & Freeze DAG', fullLabel: 'Stage 2: Scaffold & Freeze DAG' },
  { stage: 3, shortLabel: 'Stage 3', title: 'Unit Build & Certify', fullLabel: 'Stage 3: Unit-Scoped DAG Build & Certification' },
  { stage: 4, shortLabel: 'Stage 4', title: 'Finalize & Certify', fullLabel: STAGE4_LABEL },
]);

const SUBSTEP_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'stage0-index': 'Source Indexing',
  'stage0-oracle': 'Baseline Oracle Capture',
  'stage1-architect': 'Architecture Proposal',
  'stage1-refine': 'Boundary Refinement',
  'stage2-scaffold': 'Workspace Scaffolding',
  'stage2-build': 'Scaffold Build Gate',
  'unit': 'Unit Execution',
  'unit-wip-health': 'WIP Health Checks',
  'unit-gate-det': 'Unit Deterministic Gates',
  'unit-gate-audit': 'Unit Semantic Audit',
  'unit-audit-shard': 'Unit Audit Shards',
  'unit-resolver': 'Unit Resolver',
  'unit-publish': 'Unit Publish',
  'api-evolution': 'API Evolution',
  'stage4-round': 'Convergence Rounds',
  'stage4-verify': 'Workspace Verification',
  'stage4-audit': 'Cross-Unit Audit',
  'stage4-resolver': 'Stage 4 Resolver',
  'stage4-wave': 'Parallel Waves',
  'stage4-wave-worker': 'Wave Cluster Workers',
  'stage4-wave-merge': 'Wave 3-Way Merge',
  'stage4-e2e': 'E2E Verification',
  'stage4-docs': 'Documentation',
  'stage4-polish': 'Idiomatic Polish',
});

const CONTAINER_SPAN_KINDS = new Set(['stage', 'unit', 'stage4-round', 'stage4-wave']);

export interface ProjectRunStateOptions extends InspectRunLockOptions {
  readonly fallbackProjectName?: string;
  /** Embedded reporters must never be enriched from stale files or a different run. */
  readonly expectedLedgerRunId?: string;
  readonly maxStage4Rounds?: number;
  readonly embeddedRunStatus?: RunProcessStatus;
  readonly now?: () => number;
}

export interface TimelinePauseGap {
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly beforeSessionIndex: number;
  readonly afterSessionIndex: number;
}

export interface TimelineSpanEntry {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly kind: string;
  readonly label: string;
  readonly stage: number;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly invocationId?: string;
  readonly sessionId?: string;
  readonly generation: number;
  readonly status: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly durationMs: number;
}

export interface TimelineUnitRow {
  readonly unitId: string;
  readonly name: string;
  readonly status: UnitProgressStatus;
  readonly activeWallMs: number;
  readonly computeMs: number;
  readonly gateMs: number;
  readonly costUsd: number;
  readonly invocations: number;
  readonly spans: readonly TimelineSpanEntry[];
}

export interface TimelineBreakdownEntry extends CostBreakdown {
  readonly key: string;
}

export interface TimelinePayload {
  readonly runId: string;
  readonly generation: number;
  readonly activeWallTimeMs: number;
  readonly calendarSpanMs: number;
  readonly pausedTimeMs: number;
  readonly totalComputeMs: number;
  readonly totalGateMs: number;
  readonly sessions: readonly SessionSummary[];
  readonly pauseGaps: readonly TimelinePauseGap[];
  readonly stages: readonly StageProgressSummary[];
  readonly units: readonly TimelineUnitRow[];
  readonly breakdownByRole: readonly TimelineBreakdownEntry[];
  readonly breakdownByModel: readonly TimelineBreakdownEntry[];
  readonly breakdownByStage: readonly TimelineBreakdownEntry[];
}

export interface HistoryInvocationItem extends InvocationMetering {
  readonly id: string;
  readonly generation: number;
  readonly sessionId?: string;
  readonly stage: number;
  readonly role: string;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly model: string;
  readonly attempt: number;
  readonly status: string;
  readonly startedAt: string;
  readonly createdAt: string;
  readonly durationMs?: number;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly error?: string;
  readonly hasLogFile: boolean;
}

export interface HistoryFailureItem {
  readonly kind: 'task' | 'gate' | 'invocation';
  readonly id: string;
  readonly timestamp: string;
  readonly generation?: number;
  readonly stage?: number;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly title: string;
  readonly detail?: string;
}

export interface HistoryPayload {
  readonly runId: string;
  readonly generation: number;
  readonly sessions: readonly SessionSummary[];
  readonly safePoints: readonly SafePointSummary[];
  readonly invocations: readonly HistoryInvocationItem[];
  readonly obligations: {
    readonly counts: {
      readonly open: number;
      readonly discharged: number;
      readonly waived: number;
      readonly unverified: number;
      readonly total: number;
    };
    readonly items: readonly ObligationRecord[];
  };
  readonly failures: readonly HistoryFailureItem[];
}

export interface PlanPreviewFile {
  readonly units?: readonly {
    readonly id: string;
    readonly name?: string;
    readonly targetPath?: string;
    readonly dependsOn?: readonly string[];
  }[];
  readonly tasks?: readonly {
    readonly id: string;
    readonly unitId: string;
    readonly name?: string;
    readonly dependsOn?: readonly string[];
    readonly difficulty?: TaskProgressEntry['difficulty'];
    readonly estimatedLines?: number;
  }[];
  readonly effectiveParallelWidth?: number;
  readonly serializationRatio?: number;
  readonly createdAt?: string;
}

interface LatestFlowStatus {
  readonly status?: string;
  readonly error?: string;
  readonly updatedAt: string;
}

interface LedgerDataset {
  readonly meta: RunMetaRow;
  readonly units: readonly UnitRow[];
  readonly tasks: readonly TaskRow[];
  readonly attempts: readonly AttemptRow[];
  readonly safePoints: readonly SafePointRecord[];
  readonly invocations: readonly InvocationLedgerRow[];
  readonly cost: CostSummary;
  readonly gates: readonly GateResultRow[];
  readonly obligations: readonly ObligationRecord[];
  readonly sessions: readonly RunSessionRow[];
  readonly spans: readonly ActivitySpanRow[];
  readonly flow?: LatestFlowStatus;
  readonly cumulativeMerge: MergeMetricsSnapshot;
}

function isSyntheticLifecycleTaskId(taskId: string): boolean {
  return taskId.startsWith('spine:') || taskId.startsWith('integrate:');
}

function roundNum(value: number, decimals = 6): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

function maxIsoTimestamp(a: string, b?: string): string {
  if (!b) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(tb) && (!Number.isFinite(ta) || tb > ta)) {
    return b;
  }
  return a;
}

function parseFlowError(rawError: unknown): string | undefined {
  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    return rawError.trim();
  }
  if (rawError && typeof rawError === 'object' && !Array.isArray(rawError)) {
    const msg = (rawError as Record<string, unknown>)['message'];
    if (typeof msg === 'string' && msg.trim().length > 0) {
      return msg.trim();
    }
  }
  return undefined;
}

function extractLatestFlowStatus(
  rows: readonly FlowSnapshotRow[],
  generation?: number,
): LatestFlowStatus | undefined {
  if (rows.length === 0) return undefined;
  const matching =
    generation !== undefined ? rows.filter((r) => r.generation === generation) : rows;
  const candidates = matching.length > 0 ? matching : rows;
  const sorted = [...candidates].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const chosen = sorted[0];
  if (!chosen) return undefined;
  const snapObj =
    chosen.snapshot && typeof chosen.snapshot === 'object' && !Array.isArray(chosen.snapshot)
      ? (chosen.snapshot as Record<string, unknown>)
      : undefined;
  const status = typeof snapObj?.['status'] === 'string' ? snapObj['status'] : undefined;
  const error = parseFlowError(snapObj?.['error']);
  return {
    ...(status !== undefined ? { status } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt: chosen.updatedAt,
  };
}

function mapLedgerUnitStatus(status: string, certStatus?: string): UnitProgressStatus {
  if (certStatus === 'provisional' || status === 'provisional') return 'provisional';
  if (certStatus === 'certified' || status === 'certified') return 'certified';
  if (status === 'failed' || status === 'blocked' || certStatus === 'blocked') return 'failed';
  if (status === 'running' || status === 'in-progress') return 'in-progress';
  return 'pending';
}

function readLedgerDataset(dbPath: string): LedgerDataset | undefined {
  let ledger: RunLedger | undefined;
  try {
    ledger = new RunLedger(dbPath, { readOnly: true });
    const meta = ledger.getRunMeta();
    if (!meta) return undefined;
    const invocations = ledger.listInvocations();
    return {
      meta,
      units: ledger.listUnits(),
      tasks: ledger.listTasks(),
      attempts: ledger.listAttempts(),
      safePoints: ledger.listSafePoints(),
      invocations,
      cost: summarizeInvocationCosts(invocations),
      gates: ledger.listGateResults(),
      obligations: ledger.listObligations(),
      sessions: ledger.listSessions(),
      spans: ledger.listSpans(),
      flow: extractLatestFlowStatus(ledger.listFlowSnapshots(), meta.generation),
      cumulativeMerge: ledger.getCumulativeMergeMetrics(),
    };
  } catch {
    return undefined;
  } finally {
    ledger?.close();
  }
}

async function readOptionalJson<T>(filePath: string): Promise<T | undefined> {
  if (!(await fileExists(filePath))) return undefined;
  try {
    return await readJson<T>(filePath);
  } catch {
    return undefined;
  }
}

function projectSessions(params: {
  readonly rawSessions: readonly RunSessionRow[];
  readonly lock: RunLockInspection;
  readonly meta: RunMetaRow;
  readonly invocations: readonly InvocationLedgerRow[];
  readonly gates: readonly GateResultRow[];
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

  if (rawSessions.length > 0) {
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
  } else {
    // Legacy fallback: synthesize pseudo-sessions by clustering activity intervals with >20m gap threshold
    const intervals: Array<[number, number]> = [];
    const metaCreatedMs = Date.parse(meta.createdAt);
    if (Number.isFinite(metaCreatedMs)) intervals.push([metaCreatedMs, metaCreatedMs]);

    for (const item of invWithStart) {
      if (Number.isFinite(item.endMs)) {
        const s = Number.isFinite(item.startMs) ? Math.min(item.startMs, item.endMs) : item.endMs;
        intervals.push([s, item.endMs]);
      }
    }
    for (const g of gates) {
      const endMs = Date.parse(g.createdAt);
      if (Number.isFinite(endMs)) {
        intervals.push([endMs - Math.max(0, g.durationMs), endMs]);
      }
    }
    for (const sp of safePoints) {
      const ts = Date.parse(sp.createdAt);
      if (Number.isFinite(ts)) intervals.push([ts, ts]);
    }
    if (lock.state === 'active' && lock.metadata.acquiredAt) {
      const acq = Date.parse(lock.metadata.acquiredAt);
      if (Number.isFinite(acq)) intervals.push([acq, Math.max(acq, nowMs)]);
    } else if (lock.state === 'stale' && lock.metadata.acquiredAt) {
      const acq = Date.parse(lock.metadata.acquiredAt);
      if (Number.isFinite(acq)) intervals.push([acq, acq]);
    }

    if (intervals.length > 0) {
      intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const clusters: Array<{ startMs: number; endMs: number }> = [];
      for (const [ivStart, ivEnd] of intervals) {
        const last = clusters[clusters.length - 1];
        if (!last || ivStart - last.endMs > PAUSE_GAP_THRESHOLD_MS) {
          clusters.push({ startMs: ivStart, endMs: ivEnd });
        } else if (ivEnd > last.endMs) {
          last.endMs = ivEnd;
        }
      }

      for (let idx = 0; idx < clusters.length; idx += 1) {
        const cluster = clusters[idx]!;
        const isLast = idx === clusters.length - 1;
        const isLive = isLast && lock.state === 'active';
        const startedIso = new Date(cluster.startMs).toISOString();
        const endedIso = isLive ? undefined : new Date(cluster.endMs).toISOString();
        const lastHeartbeatIso = new Date(cluster.endMs).toISOString();
        const durationMs = Math.max(0, (isLive ? Math.max(cluster.endMs, nowMs) : cluster.endMs) - cluster.startMs);

        let pauseBeforeMs: number | undefined;
        if (idx > 0) {
          const prev = clusters[idx - 1]!;
          pauseBeforeMs = Math.max(0, cluster.startMs - prev.endMs);
          if (pauseBeforeMs > 0) {
            pauseGaps.push({
              startedAt: new Date(prev.endMs).toISOString(),
              endedAt: startedIso,
              durationMs: pauseBeforeMs,
              beforeSessionIndex: idx,
              afterSessionIndex: idx + 1,
            });
          }
        }

        let invCount = 0;
        let invCost = 0;
        for (const item of invWithStart) {
          if (
            Number.isFinite(item.endMs)
            && item.endMs >= cluster.startMs - 1_000
            && item.endMs <= cluster.endMs + 1_000
          ) {
            invCount += 1;
            invCost += item.inv.costUsd;
          }
        }

        const exitStatus: SessionSummary['exitStatus'] = isLive
          ? 'running'
          : isLast && meta.status === 'completed'
            ? 'completed'
            : isLast && meta.status === 'failed'
              ? 'failed'
              : isLast && lock.state === 'stale'
                ? 'crashed'
                : 'stopped';

        const summary: SessionSummary = {
          sessionId: `legacy-session-${idx + 1}`,
          index: idx + 1,
          generation: meta.generation,
          pid: isLive && typeof lock.metadata.pid === 'number' ? lock.metadata.pid : 0,
          hostname: (isLive ? lock.metadata.hostname : undefined) ?? localHostname,
          command: idx === 0 ? 'run' : 'resume',
          startedAt: startedIso,
          lastHeartbeatAt: lastHeartbeatIso,
          ...(endedIso !== undefined ? { endedAt: endedIso } : {}),
          durationMs,
          exitStatus,
          ...(pauseBeforeMs !== undefined && pauseBeforeMs > 0 ? { pauseBeforeMs } : {}),
          invocations: invCount,
          costUsd: roundNum(invCost, 6),
        };
        summaries.push(summary);
        if (isLive) activeSession = summary;
      }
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

function projectSafePoints(params: {
  readonly safePoints: readonly SafePointRecord[];
  readonly currentGeneration: number;
  readonly unitRows: readonly UnitRow[];
  readonly sessions: readonly RunSessionRow[];
  readonly hasUnits: boolean;
  readonly hasTasks: boolean;
}): readonly SafePointSummary[] {
  const { safePoints, currentGeneration, unitRows, sessions, hasUnits, hasTasks } = params;
  const unitById = new Map(unitRows.map((u) => [u.unitId, u]));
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
      if (sp.name === 'final' || sp.name === 'verified') {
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

async function projectActiveAgents(params: {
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

  // Add live leaf `activity_spans` not already represented by a dispatch.
  for (const span of liveSpans) {
    if (CONTAINER_SPAN_KINDS.has(span.kind)) continue;
    if (span.invocationId && byKey.has(span.invocationId)) continue;
    if (claimedWaveSpanIds.has(span.spanId)) continue;
    const role = inferRoleFromSpanKind(span.kind);
    const alreadyCovered =
      span.kind !== 'stage4-wave-worker'
      && [...byKey.values()].some(
        (a) =>
          a.stage === span.stage
          && (span.taskId ? a.taskId === span.taskId : span.unitId ? a.unitId === span.unitId && a.role === role : a.role === role),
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

function inferRoleFromSpanKind(kind: string): string {
  if (kind === 'stage1-architect' || kind === 'stage1-refine') return 'architect';
  if (kind === 'stage2-scaffold') return 'scaffolder';
  if (kind === 'unit-audit-shard' || kind === 'unit-gate-audit' || kind === 'stage4-audit') return 'auditor';
  if (kind === 'unit-resolver' || kind === 'stage4-resolver' || kind === 'stage4-wave-worker') return 'resolver';
  if (kind === 'stage4-wave-merge') return 'wave-merge';
  if (kind === 'api-evolution') return 'api-evolver';
  if (kind === 'task') return 'implementer';
  return kind;
}

function inferGateStage(gate: GateResultRow): number {
  if (
    gate.id.startsWith('stage4:')
    || gate.scopeKind === 'workspace'
    || (gate.scopeKind === 'stage' && !['stage0', 'stage1', 'stage2', 'stage3'].includes(gate.scopeId))
  ) {
    return 4;
  }
  if (gate.scopeKind === 'task' || gate.scopeKind === 'unit' || gate.scopeId === 'stage3') {
    return 3;
  }
  const match = /^stage(\d)/.exec(gate.scopeId) ?? /^stage(\d)/.exec(gate.id) ?? /^stage(\d)/.exec(gate.gateName);
  return match?.[1] !== undefined ? Number(match[1]) : 3;
}

function computeActiveOverlapMs(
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

function isSpanLive(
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

function computeSpanBoundedEndMs(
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

function computeSpanDurationMs(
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

function parseFiniteTs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function buildStageSummaries(params: {
  readonly currentStage: number;
  readonly runStatus: RunProcessStatus;
  readonly invocations: readonly InvocationLedgerRow[];
  readonly gates: readonly GateResultRow[];
  readonly spans: readonly ActivitySpanRow[];
  readonly sessions: readonly SessionSummary[];
  readonly nowMs: number;
  readonly metaCreatedAt?: string;
  readonly activeSafePoints?: readonly SafePointSummary[];
  readonly lockActive?: boolean;
  readonly currentGeneration?: number;
  readonly activeSession?: SessionSummary;
}): readonly StageProgressSummary[] {
  const {
    currentStage,
    runStatus,
    invocations,
    gates,
    spans,
    sessions,
    nowMs,
    metaCreatedAt,
    activeSafePoints,
    lockActive = false,
    currentGeneration = 0,
    activeSession,
  } = params;

  const spByName = new Map((activeSafePoints ?? []).map((sp) => [sp.name, sp]));
  const initSpMs = parseFiniteTs(spByName.get('init')?.recordedAt);
  const planSpMs = parseFiniteTs(spByName.get('plan')?.recordedAt);
  const skeletonSpMs = parseFiniteTs(spByName.get('skeleton')?.recordedAt);
  const verifiedSpMs = parseFiniteTs(spByName.get('verified')?.recordedAt);
  const finalSpMs = parseFiniteTs(spByName.get('final')?.recordedAt);
  const cutSpMs = (activeSafePoints ?? [])
    .filter((sp) => sp.kind === 'cut')
    .map((sp) => parseFiniteTs(sp.recordedAt))
    .filter((v): v is number => v !== undefined);
  const metaCreatedMs = parseFiniteTs(metaCreatedAt);

  return STAGE_META.map((sm): StageProgressSummary => {
    const stageInvs = invocations.filter((i) => i.stage === sm.stage);
    const stageGates = gates.filter((g) => inferGateStage(g) === sm.stage);
    const stageSpans = spans.filter((s) => s.stage === sm.stage);

    const computeMs = stageInvs.reduce((s, i) => s + Math.max(0, i.durationMs), 0);
    const gateMs = stageGates.reduce((s, g) => s + Math.max(0, g.durationMs), 0);
    const costUsd = roundNum(stageInvs.reduce((s, i) => s + Math.max(0, i.costUsd), 0), 6);

    const tsStart: number[] = [];
    const tsEnd: number[] = [];
    for (const inv of stageInvs) {
      const s = Date.parse(computeInvocationStartedAt(inv.createdAt, inv.durationMs, inv.startedAt));
      const e = Date.parse(inv.createdAt);
      if (Number.isFinite(s)) tsStart.push(s);
      if (Number.isFinite(e)) tsEnd.push(e);
    }
    for (const g of stageGates) {
      const e = Date.parse(g.createdAt);
      if (Number.isFinite(e)) {
        tsStart.push(e - Math.max(0, g.durationMs));
        tsEnd.push(e);
      }
    }
    for (const sp of stageSpans) {
      const live = isSpanLive(sp, lockActive, currentGeneration, activeSession);
      const s = Date.parse(sp.startedAt);
      const e = computeSpanBoundedEndMs(sp, live, sessions, nowMs);
      if (Number.isFinite(s)) tsStart.push(s);
      if (Number.isFinite(e)) tsEnd.push(e);
    }

    const minTsStart = tsStart.length > 0 ? Math.min(...tsStart) : undefined;
    const maxTsEnd = tsEnd.length > 0 ? Math.max(...tsEnd) : undefined;

    // Active duration: prefer explicit `stage` spans (intersected with sessions),
    // else safe-point-derived stage windows (intersected with sessions), else compute+gate
    const topStageSpans = stageSpans.filter((s) => s.kind === 'stage');
    let activeDurationMs = 0;
    let fallbackStartMs: number | undefined;
    let fallbackEndMs: number | undefined;

    if (topStageSpans.length > 0) {
      for (const sp of topStageSpans) {
        const live = isSpanLive(sp, lockActive, currentGeneration, activeSession);
        if (sp.durationMs !== undefined && sp.status !== 'running') {
          activeDurationMs += Math.max(0, sp.durationMs);
        } else {
          const s = Date.parse(sp.startedAt);
          const e = computeSpanBoundedEndMs(sp, live, sessions, nowMs);
          activeDurationMs += computeActiveOverlapMs(s, e, sessions, nowMs);
        }
      }
    } else {
      if (sm.stage === 0) {
        fallbackStartMs = metaCreatedMs ?? minTsStart;
        fallbackEndMs =
          initSpMs
          ?? maxTsEnd
          ?? (lockActive && currentStage === 0 ? nowMs : undefined);
      } else if (sm.stage === 1) {
        fallbackStartMs = initSpMs ?? minTsStart;
        const endCandidates = [
          planSpMs,
          maxTsEnd,
          lockActive && currentStage === 1 && planSpMs === undefined ? nowMs : undefined,
        ].filter((v): v is number => v !== undefined);
        fallbackEndMs =
          planSpMs !== undefined
            ? planSpMs
            : endCandidates.length > 0
              ? Math.max(...endCandidates)
              : undefined;
      } else if (sm.stage === 2) {
        fallbackStartMs = planSpMs ?? minTsStart;
        const endCandidates = [
          skeletonSpMs,
          maxTsEnd,
          lockActive && currentStage === 2 && skeletonSpMs === undefined ? nowMs : undefined,
        ].filter((v): v is number => v !== undefined);
        fallbackEndMs =
          skeletonSpMs !== undefined
            ? skeletonSpMs
            : endCandidates.length > 0
              ? Math.max(...endCandidates)
              : undefined;
      } else if (sm.stage === 3) {
        fallbackStartMs = skeletonSpMs ?? minTsStart;
        const endCandidates = [
          ...cutSpMs,
          maxTsEnd,
          lockActive && currentStage === 3 ? nowMs : undefined,
        ].filter((v): v is number => v !== undefined);
        fallbackEndMs = endCandidates.length > 0 ? Math.max(...endCandidates) : undefined;
      } else if (sm.stage === 4) {
        fallbackStartMs = minTsStart;
        const endCandidates = [
          verifiedSpMs,
          finalSpMs,
          maxTsEnd,
          lockActive && currentStage >= 4 ? nowMs : undefined,
        ].filter((v): v is number => v !== undefined);
        fallbackEndMs = endCandidates.length > 0 ? Math.max(...endCandidates) : undefined;
      }

      if (fallbackStartMs !== undefined && fallbackEndMs !== undefined && fallbackEndMs > fallbackStartMs) {
        activeDurationMs = computeActiveOverlapMs(fallbackStartMs, fallbackEndMs, sessions, nowMs);
      } else if (minTsStart !== undefined && maxTsEnd !== undefined && maxTsEnd > minTsStart) {
        activeDurationMs = computeActiveOverlapMs(minTsStart, maxTsEnd, sessions, nowMs);
      }
    }

    if (activeDurationMs === 0 && (computeMs > 0 || gateMs > 0)) {
      activeDurationMs = computeMs + gateMs;
    }

    const effectiveStartMs = minTsStart ?? fallbackStartMs;
    const effectiveEndMs = maxTsEnd ?? fallbackEndMs;
    const startedAt = effectiveStartMs !== undefined ? new Date(effectiveStartMs).toISOString() : undefined;
    const endedAt =
      effectiveEndMs !== undefined && !(sm.stage === currentStage && runStatus === 'running')
        ? new Date(effectiveEndMs).toISOString()
        : undefined;

    // Aggregate substeps from non-stage spans
    const substepMap = new Map<string, { label: string; status: string; durationMs: number; count: number }>();
    for (const sp of stageSpans) {
      if (sp.kind === 'stage') continue;
      const live = isSpanLive(sp, lockActive, currentGeneration, activeSession);
      const effectiveStatus = sp.status === 'running' && !live ? 'interrupted' : sp.status;
      const existing = substepMap.get(sp.kind) ?? {
        label: SUBSTEP_LABELS[sp.kind] ?? sp.label ?? sp.kind,
        status: 'done',
        durationMs: 0,
        count: 0,
      };
      existing.count += 1;
      const dur = computeSpanDurationMs(sp, live, sessions, nowMs);
      existing.durationMs += Number.isFinite(dur) ? dur : 0;
      if (effectiveStatus === 'running') {
        existing.status = 'running';
      } else if (effectiveStatus === 'failed' && existing.status !== 'running') {
        existing.status = 'failed';
      } else if (
        effectiveStatus === 'interrupted'
        && existing.status !== 'running'
        && existing.status !== 'failed'
      ) {
        existing.status = 'interrupted';
      }
      substepMap.set(sp.kind, existing);
    }

    const substeps: StageSubstepSummary[] = [...substepMap.entries()].map(([kind, v]) => ({
      kind,
      label: v.label,
      status: v.status,
      durationMs: Math.round(v.durationMs),
      count: v.count,
    }));

    let status: StageProgressSummary['status'];
    if (sm.stage < currentStage) {
      status = 'done';
    } else if (sm.stage === currentStage) {
      if (runStatus === 'completed') status = 'done';
      else if (runStatus === 'failed') status = 'failed';
      else if (runStatus === 'stopped') status = 'stopped';
      else if (runStatus === 'waiting' || runStatus === 'plan-preview') status = 'pending';
      else status = 'active';
    } else {
      status = 'pending';
    }

    return {
      stage: sm.stage,
      shortLabel: sm.shortLabel,
      title: sm.title,
      status,
      activeDurationMs: Math.round(activeDurationMs),
      computeMs: Math.round(computeMs),
      gateMs: Math.round(gateMs),
      costUsd,
      invocations: stageInvs.length,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      substeps,
    };
  });
}

function buildNodeTelemetry(params: {
  readonly units: readonly UnitProgressEntry[];
  readonly tasks: readonly TaskProgressEntry[];
  readonly plan?: FrozenPlan;
  readonly taskRows: readonly TaskRow[];
  readonly invocations: readonly InvocationLedgerRow[];
  readonly attempts: readonly AttemptRow[];
  readonly gates: readonly GateResultRow[];
  readonly spans: readonly ActivitySpanRow[];
  readonly liveSpans: readonly ActivitySpanRow[];
  readonly activeAgents: readonly ActiveAgentSummary[];
  readonly obligations: readonly ObligationRecord[];
  readonly sessions: readonly SessionSummary[];
  readonly activeSession?: SessionSummary;
  readonly currentGeneration: number;
  readonly lockActive: boolean;
  readonly nowMs: number;
}): {
  readonly unitTelemetry: Readonly<Record<string, UnitNodeTelemetry>>;
  readonly taskTelemetry: Readonly<Record<string, TaskNodeTelemetry>>;
} {
  const {
    units,
    tasks,
    plan,
    taskRows,
    invocations,
    attempts,
    gates,
    spans,
    liveSpans,
    activeAgents,
    obligations,
    sessions,
    activeSession,
    currentGeneration,
    lockActive,
    nowMs,
  } = params;

  const planTaskById = new Map(plan?.tasks.map((t) => [t.id, t]) ?? []);
  const taskRowById = new Map(taskRows.map((t) => [t.taskId, t]));
  const taskToUnit = new Map<string, string>();
  for (const t of tasks) taskToUnit.set(t.taskId, t.unitId);

  // Per-task telemetry
  const taskTelemetry: Record<string, TaskNodeTelemetry> = {};
  const invByTask = new Map<string, InvocationLedgerRow[]>();
  const invByUnit = new Map<string, InvocationLedgerRow[]>();
  for (const inv of invocations) {
    if (inv.taskId) {
      const list = invByTask.get(inv.taskId) ?? [];
      list.push(inv);
      invByTask.set(inv.taskId, list);
    }
    const uid = inv.unitId ?? (inv.taskId ? taskToUnit.get(inv.taskId) : undefined);
    if (uid) {
      const list = invByUnit.get(uid) ?? [];
      list.push(inv);
      invByUnit.set(uid, list);
    }
  }

  const attemptsByTask = new Map<string, number>();
  for (const att of attempts) {
    attemptsByTask.set(att.taskId, (attemptsByTask.get(att.taskId) ?? 0) + 1);
  }

  const gateMsByScope = new Map<string, number>();
  for (const g of gates) {
    gateMsByScope.set(g.scopeId, (gateMsByScope.get(g.scopeId) ?? 0) + Math.max(0, g.durationMs));
  }

  const spanDurationByTask = new Map<string, number>();
  const unitSpanMs = new Map<string, number>();
  for (const sp of spans) {
    const live = isSpanLive(sp, lockActive, currentGeneration, activeSession);
    const dur = computeSpanDurationMs(sp, live, sessions, nowMs);
    if (sp.taskId && (sp.kind === 'task' || sp.kind === 'spine' || sp.kind === 'integrate')) {
      spanDurationByTask.set(sp.taskId, (spanDurationByTask.get(sp.taskId) ?? 0) + dur);
    }
    if (sp.unitId && sp.kind === 'unit') {
      unitSpanMs.set(sp.unitId, (unitSpanMs.get(sp.unitId) ?? 0) + dur);
    }
  }

  for (const t of tasks) {
    const tInvs = invByTask.get(t.taskId) ?? [];
    const computeMs = tInvs.reduce((s, i) => s + Math.max(0, i.durationMs), 0);
    const costUsd = roundNum(tInvs.reduce((s, i) => s + Math.max(0, i.costUsd), 0), 6);
    const maxInvAttempt = tInvs.reduce((m, i) => Math.max(m, i.attempt), 0);
    const attemptCount = Math.max(attemptsByTask.get(t.taskId) ?? 0, maxInvAttempt);
    const taskGateMs = gateMsByScope.get(t.taskId) ?? 0;
    const spanDur = spanDurationByTask.get(t.taskId);
    const durationMs = spanDur !== undefined && spanDur > 0 ? Math.round(spanDur) : Math.round(computeMs + taskGateMs);
    const ownedPaths = planTaskById.get(t.taskId)?.ownedPaths ?? taskRowById.get(t.taskId)?.ownedPaths;

    taskTelemetry[t.taskId] = {
      durationMs,
      computeMs: Math.round(computeMs),
      costUsd,
      attempts: attemptCount,
      invocations: tInvs.length,
      ...(t.wipCompleted ? { wipCompleted: true } : {}),
      ...(ownedPaths && ownedPaths.length > 0 ? { ownedPaths } : {}),
    };
  }

  // Also emit telemetry for synthetic wide-unit lifecycle nodes (spine:<unit>, integrate:<unit>)
  const lifecycleTaskIds = new Set<string>();
  for (const key of invByTask.keys()) {
    if (isSyntheticLifecycleTaskId(key)) lifecycleTaskIds.add(key);
  }
  for (const key of spanDurationByTask.keys()) {
    if (isSyntheticLifecycleTaskId(key)) lifecycleTaskIds.add(key);
  }
  for (const key of attemptsByTask.keys()) {
    if (isSyntheticLifecycleTaskId(key)) lifecycleTaskIds.add(key);
  }
  for (const lcId of lifecycleTaskIds) {
    const tInvs = invByTask.get(lcId) ?? [];
    const computeMs = tInvs.reduce((s, i) => s + Math.max(0, i.durationMs), 0);
    const costUsd = roundNum(tInvs.reduce((s, i) => s + Math.max(0, i.costUsd), 0), 6);
    const maxInvAttempt = tInvs.reduce((m, i) => Math.max(m, i.attempt), 0);
    const attemptCount = Math.max(attemptsByTask.get(lcId) ?? 0, maxInvAttempt);
    const taskGateMs = gateMsByScope.get(lcId) ?? 0;
    const spanDur = spanDurationByTask.get(lcId);
    const durationMs = spanDur !== undefined && spanDur > 0 ? Math.round(spanDur) : Math.round(computeMs + taskGateMs);
    taskTelemetry[lcId] = {
      durationMs,
      computeMs: Math.round(computeMs),
      costUsd,
      attempts: attemptCount,
      invocations: tInvs.length,
    };
  }

  // Per-unit telemetry
  const unitTelemetry: Record<string, UnitNodeTelemetry> = {};
  for (const u of units) {
    const uInvs = invByUnit.get(u.unitId) ?? [];
    const uTasks = tasks.filter((t) => t.unitId === u.unitId);
    const computeMs = uInvs.reduce((s, i) => s + Math.max(0, i.durationMs), 0);
    const costUsd = roundNum(uInvs.reduce((s, i) => s + Math.max(0, i.costUsd), 0), 6);
    let gateMs = gateMsByScope.get(u.unitId) ?? 0;
    for (const t of uTasks) {
      gateMs += gateMsByScope.get(t.taskId) ?? 0;
    }
    const explicitUnitWall = unitSpanMs.get(u.unitId);
    const activeWallMs =
      explicitUnitWall !== undefined && explicitUnitWall > 0
        ? Math.round(explicitUnitWall)
        : Math.round(computeMs + gateMs);

    const uActiveAgents = activeAgents.filter((a) => a.unitId === u.unitId);
    const uLiveSpans = liveSpans.filter((s) => s.unitId === u.unitId);
    const activePhase = lockActive
      ? deriveUnitActivePhase(u.unitId, uLiveSpans, spans, uActiveAgents, currentGeneration)
      : undefined;

    const wipCompletedTasks = uTasks.filter((t) => t.status === 'integrated' && t.wipCompleted).length;
    const publishedTasks = uTasks.filter((t) => t.status === 'integrated' && !t.wipCompleted).length;
    const openObs = obligations.filter((o) => o.status === 'open' && o.unitId === u.unitId);
    const openDebtCount = openObs.filter((o) => o.kind === 'audit-debt').length;

    unitTelemetry[u.unitId] = {
      activeWallMs,
      computeMs: Math.round(computeMs),
      gateMs: Math.round(gateMs),
      costUsd,
      invocations: uInvs.length,
      ...(activePhase !== undefined ? { activePhase } : {}),
      activeAgentCount: uActiveAgents.length,
      wipCompletedTasks,
      publishedTasks,
      openDebtCount,
      openObligationsCount: openObs.length,
    };
  }

  return { unitTelemetry, taskTelemetry };
}

function deriveUnitActivePhase(
  unitId: string,
  liveUnitSpans: readonly ActivitySpanRow[],
  allSpans: readonly ActivitySpanRow[],
  liveUnitAgents: readonly ActiveAgentSummary[],
  currentGeneration: number,
): string | undefined {
  const hasKind = (k: string): boolean => liveUnitSpans.some((s) => s.kind === k);
  if (hasKind('unit-audit-shard') || hasKind('unit-gate-audit')) {
    const activeAuditSpan = liveUnitSpans.find((s) => s.kind === 'unit-gate-audit');
    const genShards = allSpans.filter(
      (s) =>
        s.unitId === unitId
        && s.kind === 'unit-audit-shard'
        && s.generation === currentGeneration,
    );
    let roundShards = genShards;
    if (activeAuditSpan) {
      const byParent = genShards.filter((s) => s.parentSpanId === activeAuditSpan.spanId);
      roundShards =
        byParent.length > 0
          ? byParent
          : genShards.filter((s) => s.startedAt >= activeAuditSpan.startedAt);
    }
    if (roundShards.length > 0) {
      const done = roundShards.filter((s) => s.status !== 'running').length;
      return `Audit ${done}/${roundShards.length}`;
    }
    return 'Audit';
  }
  const resolverAgent = liveUnitAgents.find((a) => a.role === 'resolver');
  if (hasKind('unit-resolver') || resolverAgent) {
    return resolverAgent?.attempt ? `Resolver #${resolverAgent.attempt}` : 'Resolver';
  }
  if (hasKind('unit-wip-health')) return 'WIP Health';
  if (hasKind('unit-gate-det')) return 'Unit Gates';
  if (hasKind('unit-publish')) return 'Publishing';
  if (hasKind('api-evolution')) return 'API Evolution';
  if (liveUnitAgents.some((a) => a.taskId === `spine:${unitId}`)) return 'Spine';
  if (liveUnitAgents.some((a) => a.taskId === `integrate:${unitId}`)) return 'Integrate';
  const liveAuditors = liveUnitAgents.filter((a) => a.role === 'auditor');
  if (liveAuditors.length > 0) return `Audit (${liveAuditors.length})`;
  const liveImpls = liveUnitAgents.filter((a) => a.role === 'implementer' || a.taskId !== undefined);
  if (liveImpls.length > 0) return `Implementing ${liveImpls.length}`;
  return undefined;
}

function projectLifecycleTaskStatuses(params: {
  readonly units: readonly UnitProgressEntry[];
  readonly tasks: readonly TaskProgressEntry[];
  readonly activeAgents: readonly ActiveAgentSummary[];
  readonly liveSpans: readonly ActivitySpanRow[];
  readonly spans: readonly ActivitySpanRow[];
  readonly gates: readonly GateResultRow[];
  readonly invocations: readonly InvocationLedgerRow[];
  readonly progressJson?: ProgressSnapshot;
  readonly canSupplementProgress: boolean;
  readonly canTrustProgressRunning: boolean;
  readonly currentGeneration: number;
}): Readonly<Record<string, TaskProgressStatus>> | undefined {
  const {
    units,
    tasks,
    activeAgents,
    liveSpans,
    spans,
    gates,
    invocations,
    progressJson,
    canSupplementProgress,
    canTrustProgressRunning,
    currentGeneration,
  } = params;

  const result: Record<string, TaskProgressStatus> = {};
  const liveAgentIds = new Set(
    activeAgents.map((a) => a.taskId).filter((id): id is string => id !== undefined && isSyntheticLifecycleTaskId(id)),
  );
  const liveSpanIds = new Set(
    liveSpans.map((s) => s.taskId).filter((id): id is string => id !== undefined && isSyntheticLifecycleTaskId(id)),
  );

  // Collect generation-guarded lifecycle statuses from progress.json (both new `lifecycleTasks` and legacy `tasks`)
  const progressLifecycle = new Map<string, TaskProgressStatus>();
  if (canSupplementProgress && progressJson) {
    if (progressJson.lifecycleTasks) {
      for (const [id, st] of Object.entries(progressJson.lifecycleTasks)) {
        if (isSyntheticLifecycleTaskId(id)) {
          if (st !== 'running' || canTrustProgressRunning) {
            progressLifecycle.set(id, st);
          }
        }
      }
    }
    for (const t of progressJson.tasks ?? []) {
      if (isSyntheticLifecycleTaskId(t.taskId) && !progressLifecycle.has(t.taskId)) {
        if (t.status !== 'running' || canTrustProgressRunning) {
          progressLifecycle.set(t.taskId, t.status);
        }
      }
    }
  }

  // Current-generation spans by lifecycle taskId (ordered chronologically)
  const genSpansByLifecycle = new Map<string, ActivitySpanRow[]>();
  for (const sp of spans) {
    if (sp.generation !== currentGeneration) continue;
    if (sp.taskId && isSyntheticLifecycleTaskId(sp.taskId) && (sp.kind === 'spine' || sp.kind === 'integrate')) {
      const list = genSpansByLifecycle.get(sp.taskId) ?? [];
      list.push(sp);
      genSpansByLifecycle.set(sp.taskId, list);
    }
  }

  // Current-generation unit-gate / unit-audit signals indicating Step C (`integrate:<unit>`) already completed
  const unitsInOrPastUnitGate = new Set<string>();
  const latestIntegrateInvAtByUnit = new Map<string, string>();
  for (const inv of invocations) {
    if (inv.generation !== currentGeneration) continue;
    if (inv.taskId?.startsWith('integrate:')) {
      const uid = inv.taskId.slice('integrate:'.length);
      const prev = latestIntegrateInvAtByUnit.get(uid);
      if (!prev || inv.createdAt > prev) {
        latestIntegrateInvAtByUnit.set(uid, inv.createdAt);
      }
    }
  }
  for (const g of gates) {
    if (g.generation !== currentGeneration) continue;
    if (g.scopeKind === 'unit') {
      const integrateAt = latestIntegrateInvAtByUnit.get(g.scopeId);
      if (!integrateAt || g.createdAt >= integrateAt) {
        unitsInOrPastUnitGate.add(g.scopeId);
      }
    }
  }
  for (const inv of invocations) {
    if (inv.generation !== currentGeneration) continue;
    if (inv.unitId && !inv.taskId && (inv.role === 'auditor' || inv.role === 'resolver')) {
      const integrateAt = latestIntegrateInvAtByUnit.get(inv.unitId);
      if (integrateAt && inv.createdAt >= integrateAt) {
        unitsInOrPastUnitGate.add(inv.unitId);
      }
    }
  }
  for (const sp of spans) {
    if (sp.generation !== currentGeneration || !sp.unitId) continue;
    if (
      sp.kind === 'unit-gate-det'
      || sp.kind === 'unit-gate-audit'
      || sp.kind === 'unit-audit-shard'
      || sp.kind === 'unit-publish'
    ) {
      unitsInOrPastUnitGate.add(sp.unitId);
    }
  }
  for (const a of activeAgents) {
    if (a.unitId && !a.taskId && (a.role === 'auditor' || a.role === 'resolver')) {
      const integrateAt = latestIntegrateInvAtByUnit.get(a.unitId);
      if (integrateAt && a.startedAt >= integrateAt) {
        unitsInOrPastUnitGate.add(a.unitId);
      }
    }
  }

  const leavesByUnit = new Map<string, TaskProgressEntry[]>();
  for (const t of tasks) {
    const list = leavesByUnit.get(t.unitId) ?? [];
    list.push(t);
    leavesByUnit.set(t.unitId, list);
  }

  for (const u of units) {
    const unitDone = u.status === 'certified' || u.status === 'provisional';
    const leaves = leavesByUnit.get(u.unitId) ?? [];
    const anyLeafStarted = leaves.some((t) => t.status !== 'pending');
    const allLeavesIntegrated = leaves.length > 0 && leaves.every((t) => t.status === 'integrated');

    for (const prefix of ['spine:', 'integrate:'] as const) {
      const lcId = `${prefix}${u.unitId}`;
      const isSpine = prefix === 'spine:';
      let resolved: TaskProgressStatus | undefined;

      if (unitDone) {
        resolved = 'integrated';
      } else if (liveAgentIds.has(lcId) || liveSpanIds.has(lcId)) {
        resolved = 'running';
      } else {
        const lcSpans = genSpansByLifecycle.get(lcId) ?? [];
        if (lcSpans.some((s) => s.status === 'ok')) {
          resolved = 'integrated';
        } else {
          const progStatus = progressLifecycle.get(lcId);
          if (progStatus === 'integrated') {
            resolved = 'integrated';
          } else if (!isSpine && allLeavesIntegrated && unitsInOrPastUnitGate.has(u.unitId)) {
            resolved = 'integrated';
          } else if (isSpine && anyLeafStarted) {
            resolved = 'integrated';
          } else if (progStatus === 'running') {
            resolved = 'running';
          } else if (progStatus === 'failed' || lcSpans[lcSpans.length - 1]?.status === 'failed') {
            resolved = 'failed';
          }
        }
      }

      if (resolved !== undefined) {
        result[lcId] = resolved;
      }
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

function inferStageFromState(params: {
  readonly activeSafePoints: readonly SafePointSummary[];
  readonly hasPlan: boolean;
  readonly hasTaskProgress: boolean;
  readonly maxCurrentGenStage: number;
  readonly activeAgents: readonly ActiveAgentSummary[];
}): { readonly stage: number; readonly label: string } {
  const spNames = new Set(params.activeSafePoints.map((sp) => sp.name));
  const maxActiveAgentStage = params.activeAgents.reduce((m, a) => Math.max(m, a.stage), -1);
  const highestObserved = Math.max(params.maxCurrentGenStage, maxActiveAgentStage);

  if (spNames.has('final') || spNames.has('verified') || highestObserved >= 4) {
    return { stage: 4, label: STAGE_META[4]!.fullLabel };
  }
  if (
    params.hasTaskProgress
    || params.activeSafePoints.some((sp) => sp.kind === 'cut')
    || highestObserved === 3
  ) {
    return { stage: 3, label: STAGE_META[3]!.fullLabel };
  }
  if (spNames.has('skeleton') || params.hasPlan || highestObserved === 2) {
    return { stage: 2, label: STAGE_META[2]!.fullLabel };
  }
  if (spNames.has('plan') || highestObserved === 1) {
    return { stage: 1, label: STAGE_META[1]!.fullLabel };
  }
  return { stage: 0, label: STAGE_META[0]!.fullLabel };
}

function deriveFailureReason(units: readonly UnitProgressEntry[], tasks: readonly TaskProgressEntry[]): string | undefined {
  const failedUnits = units.filter((u) => u.status === 'failed');
  if (failedUnits.length > 0) {
    const ids = failedUnits.slice(0, 4).map((u) => u.unitId).join(', ');
    const extra = failedUnits.length > 4 ? ` (+${failedUnits.length - 4} more)` : '';
    return `Unit${failedUnits.length > 1 ? 's' : ''} blocked/failed: ${ids}${extra}`;
  }
  const failedTasks = tasks.filter((t) => t.status === 'failed');
  if (failedTasks.length > 0) {
    const firstWithError = failedTasks.find((t) => t.lastError);
    if (firstWithError?.lastError) {
      return `Task "${firstWithError.taskId}" failed: ${firstWithError.lastError}`;
    }
    const ids = failedTasks.slice(0, 4).map((t) => t.taskId).join(', ');
    const extra = failedTasks.length > 4 ? ` (+${failedTasks.length - 4} more)` : '';
    return `Task${failedTasks.length > 1 ? 's' : ''} failed: ${ids}${extra}`;
  }
  return undefined;
}

function resolveRunLivenessStatus(params: {
  readonly lock: RunLockInspection;
  readonly runId: string;
  readonly meta?: RunMetaRow;
  readonly flow?: LatestFlowStatus;
  readonly activeSafePoints: readonly SafePointSummary[];
  readonly units: readonly UnitProgressEntry[];
  readonly tasks: readonly TaskProgressEntry[];
  readonly progressJsonStatus?: RunProcessStatus;
  readonly progressJsonReason?: string;
  readonly baselineUpdatedAt: string;
}): { readonly runStatus: RunProcessStatus; readonly runStatusReason?: string; readonly runPid?: number } {
  const {
    lock,
    runId,
    meta,
    flow,
    activeSafePoints,
    units,
    tasks,
    progressJsonStatus,
    progressJsonReason,
    baselineUpdatedAt,
  } = params;

  if (lock.state === 'active') {
    const pid = typeof lock.metadata.pid === 'number' ? lock.metadata.pid : undefined;
    return {
      runStatus: 'running',
      ...(pid !== undefined ? { runPid: pid } : {}),
    };
  }

  if (runId === 'waiting') return { runStatus: 'waiting' };
  if (runId === 'plan-preview') return { runStatus: 'plan-preview' };

  const baselineMs = Date.parse(baselineUpdatedAt);
  const flowMs = flow ? Date.parse(flow.updatedAt) : Number.NaN;
  const isFlowCurrent =
    flow !== undefined
    && (!Number.isFinite(baselineMs) || (Number.isFinite(flowMs) && flowMs + 5_000 >= baselineMs));

  const hasActiveFinalSafePoint = activeSafePoints.some((sp) => sp.name === 'final');
  const failedReason = deriveFailureReason(units, tasks);

  if (lock.state === 'stale') {
    const pidLabel = typeof lock.metadata.pid === 'number' ? ` (PID ${lock.metadata.pid})` : '';
    const staleMsg = `Migration process${pidLabel} exited unexpectedly (stale run.lock)`;
    if (
      meta?.status === 'failed'
      || (isFlowCurrent && flow?.status === 'failed')
      || progressJsonStatus === 'failed'
    ) {
      return {
        runStatus: 'failed',
        runStatusReason:
          (isFlowCurrent ? flow?.error : undefined)
          ?? progressJsonReason
          ?? failedReason
          ?? staleMsg,
      };
    }
    return { runStatus: 'stopped', runStatusReason: staleMsg };
  }

  if (meta?.status === 'completed' || hasActiveFinalSafePoint || progressJsonStatus === 'completed') {
    return {
      runStatus: 'completed',
      ...(progressJsonReason !== undefined ? { runStatusReason: progressJsonReason } : {}),
    };
  }

  if (
    meta?.status === 'failed'
    || (isFlowCurrent && flow?.status === 'failed')
    || progressJsonStatus === 'failed'
  ) {
    return {
      runStatus: 'failed',
      runStatusReason:
        (isFlowCurrent ? flow?.error : undefined)
        ?? progressJsonReason
        ?? failedReason
        ?? 'Migration exited with failure',
    };
  }

  if (meta?.status === 'cancelled' || (isFlowCurrent && flow?.status === 'cancelled')) {
    return {
      runStatus: 'stopped',
      runStatusReason: progressJsonReason ?? 'Migration run was cancelled',
    };
  }

  if (isFlowCurrent && flow?.status === 'completed') {
    return {
      runStatus: 'stopped',
      runStatusReason: progressJsonReason ?? 'Migration stopped cleanly at configured stage boundary',
    };
  }

  if (failedReason !== undefined) {
    return {
      runStatus: 'failed',
      runStatusReason: progressJsonReason ?? failedReason,
    };
  }

  return {
    runStatus: 'stopped',
    runStatusReason: progressJsonReason ?? 'No active migration process detected (run.lock absent)',
  };
}

export function buildPlanPreviewSnapshot(
  planObj: PlanPreviewFile,
  projectName: string,
  nowIso: string = new Date().toISOString(),
): ProgressSnapshot {
  const rawUnits = Array.isArray(planObj.units) ? planObj.units : [];
  const rawTasks = (Array.isArray(planObj.tasks) ? planObj.tasks : []).filter(
    (t) => !isSyntheticLifecycleTaskId(t.id),
  );

  const unitTaskCounts = new Map<string, number>();
  const tasks: TaskProgressEntry[] = rawTasks
    .map((t) => {
      unitTaskCounts.set(t.unitId, (unitTaskCounts.get(t.unitId) ?? 0) + 1);
      return {
        taskId: t.id,
        unitId: t.unitId,
        name: t.name ?? t.id,
        dependsOn: Array.isArray(t.dependsOn) ? [...t.dependsOn] : [],
        ...(t.difficulty !== undefined ? { difficulty: t.difficulty } : {}),
        ...(t.estimatedLines !== undefined ? { estimatedLines: t.estimatedLines } : {}),
        status: 'pending' as const,
      };
    })
    .sort((a, b) => a.taskId.localeCompare(b.taskId));

  const units: UnitProgressEntry[] = rawUnits
    .map((u) => ({
      unitId: u.id,
      name: u.name ?? u.id,
      ...(u.targetPath !== undefined ? { targetPath: u.targetPath } : {}),
      dependsOn: Array.isArray(u.dependsOn) ? [...u.dependsOn] : [],
      status: 'pending' as const,
      totalTasks: unitTaskCounts.get(u.id) ?? 0,
      completedTasks: 0,
    }))
    .sort((a, b) => a.unitId.localeCompare(b.unitId));

  const hasTasks = tasks.length > 0;
  return {
    projectName,
    runId: 'plan-preview',
    runStatus: 'plan-preview',
    currentStage: hasTasks ? 2 : 1,
    stageLabel: hasTasks
      ? 'Plan Preview — Frozen Task DAG (Ready to Start)'
      : 'Plan Preview — Architecture Proposal',
    startedAt: nowIso,
    updatedAt: planObj.createdAt ?? nowIso,
    wallTimeMs: 0,
    activeWallTimeMs: 0,
    calendarSpanMs: 0,
    pausedTimeMs: 0,
    totalComputeMs: 0,
    totalGateMs: 0,
    sessionCount: 0,
    sessions: [],
    activeAgents: [],
    activeWorkers: 0,
    tasksTotal: tasks.length,
    tasksCompleted: 0,
    tasksPublished: 0,
    tasksWipCompleted: 0,
    tasksFailed: 0,
    tasksRunning: 0,
    unitsTotal: units.length,
    unitsCertified: 0,
    unitsProvisional: 0,
    effectiveParallelWidth: planObj.effectiveParallelWidth ?? 0,
    serializationRatio: planObj.serializationRatio ?? 0,
    invocations: 0,
    ...normalizeSnapshotMetering({ invocations: 0 }),
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    cacheHitRate: 0,
    costUsd: 0,
    mergeQueueWaitMs: 0,
    rebaseRetries: 0,
    discardedCandidates: 0,
    safePoints: [],
    units,
    tasks,
  };
}

interface InternalProjectRunStateResult {
  readonly snapshot?: ProgressSnapshot;
  readonly dataset?: LedgerDataset;
  readonly lock: RunLockInspection;
  readonly sessionProj?: ReturnType<typeof projectSessions>;
  readonly nowMs: number;
}

/**
 * Project the complete, unified, strictly read-only `ProgressSnapshot` from
 * an AAMF state directory (`run.db` + `run.lock` + `plan/` + `progress.json` +
 * `logs/agents/`).
 */
export async function projectRunState(
  stateDir: string,
  options: ProjectRunStateOptions = {},
): Promise<ProgressSnapshot | undefined> {
  const res = await projectRunStateInternal(stateDir, options);
  return res.snapshot;
}

async function projectRunStateInternal(
  stateDir: string,
  options: ProjectRunStateOptions = {},
): Promise<InternalProjectRunStateResult> {
  const resolvedDir = resolve(stateDir);
  const fallbackProjectName = options.fallbackProjectName ?? 'migration';
  const nowMs = (options.now ?? (() => Date.now()))();
  const nowIso = new Date(nowMs).toISOString();
  const localHostname = options.hostname ?? osHostname();
  const checkPidAlive = options.isPidAlive ?? isPidAlive;

  const dbPath = join(resolvedDir, 'run.db');
  const progressPath = join(resolvedDir, 'progress.json');
  const agentsDir = join(resolvedDir, 'logs', 'agents');

  const [plan, proposal, progressJson, lock, recentMeta] = await Promise.all([
    readOptionalJson<FrozenPlan>(join(resolvedDir, 'plan', 'frozen-plan.json')),
    readOptionalJson<PlanPreviewFile>(join(resolvedDir, 'plan', 'architecture-proposal.json')),
    readOptionalJson<ProgressSnapshot>(progressPath),
    inspectRunLock(join(resolvedDir, 'run.lock'), { hostname: localHostname, isPidAlive: checkPidAlive }),
    readRecentAgentMetaFiles(agentsDir, RECENT_META_LIMIT),
  ]);

  const dataset = (await fileExists(dbPath)) ? readLedgerDataset(dbPath) : undefined;
  if (options.expectedLedgerRunId !== undefined && dataset?.meta.runId !== options.expectedLedgerRunId) {
    return { lock, nowMs };
  }

  if (dataset) {
    const { meta } = dataset;
    const currentGeneration = meta.generation;
    const projectName =
      progressJson?.projectName
      || (lock.state === 'active' || lock.state === 'stale' ? lock.metadata.projectName : undefined)
      || fallbackProjectName;

    const sessionProj = projectSessions({
      rawSessions: dataset.sessions,
      lock,
      meta,
      invocations: dataset.invocations,
      gates: dataset.gates,
      safePoints: dataset.safePoints,
      nowMs,
      localHostname,
      checkPidAlive,
    });

    const livePending = dataset.invocations.filter((inv) => inv.pending && inv.generation === currentGeneration
      && lock.state === 'active' && isPendingDispatchLive(
        inv.startedAt ?? inv.createdAt, inv.sessionId, sessionProj.activeSession?.sessionId, lock.metadata.acquiredAt,
      ));
    const pendingIds = new Set(livePending.map((inv) => inv.id));
    const completedIds = new Set(dataset.invocations.filter((i) => !pendingIds.has(i.id)).map((i) => i.id));
    const { activeAgents: rawActiveAgents, liveSpans } = await projectActiveAgents({
      lock,
      currentGeneration,
      activeSession: sessionProj.activeSession,
      spans: dataset.spans,
      recentMeta,
      completedIds,
      livePending,
      nowMs,
      localHostname,
      checkPidAlive,
    });

    // Determine whether progress.json is fresh enough to supplement live running / WIP status
    const progressSameRun = progressJson !== undefined && (progressJson.runId === meta.runId || progressJson.runId === 'waiting');
    const progressGenOk =
      progressJson !== undefined
      && (currentGeneration === 0
        ? progressJson.generation === undefined || progressJson.generation === 0
        : progressJson.generation === currentGeneration);
    const progressUpdatedMs = progressJson ? Date.parse(progressJson.updatedAt) : Number.NaN;
    const metaUpdatedMs = Date.parse(meta.updatedAt);
    const lockAcquiredMs =
      lock.state === 'active' && lock.metadata.acquiredAt
        ? Date.parse(lock.metadata.acquiredAt)
        : Number.NaN;

    const canTrustProgressRunning =
      lock.state === 'active'
      && progressSameRun
      && progressGenOk
      && Number.isFinite(progressUpdatedMs)
      && (!Number.isFinite(lockAcquiredMs) || progressUpdatedMs >= lockAcquiredMs - PROGRESS_JSON_LOCK_GRACE_MS);

    const canSupplementProgressWip =
      progressSameRun
      && progressGenOk
      && (currentGeneration === 0
        || (Number.isFinite(progressUpdatedMs)
          && (!Number.isFinite(metaUpdatedMs) || progressUpdatedMs >= metaUpdatedMs - PROGRESS_JSON_WIP_GRACE_MS)));

    const progressTaskById = new Map(
      (progressJson?.tasks ?? [])
        .filter((t) => !isSyntheticLifecycleTaskId(t.taskId))
        .map((t) => [t.taskId, t]),
    );

    const planTaskById = new Map((plan?.tasks ?? []).filter((t) => !isSyntheticLifecycleTaskId(t.id)).map((t) => [t.id, t]));
    const planUnitById = new Map((plan?.units ?? []).map((u) => [u.id, u]));
    const proposalUnitById = new Map((proposal?.units ?? []).map((u) => [u.id, u]));
    const taskRowById = new Map(dataset.tasks.filter((t) => !isSyntheticLifecycleTaskId(t.taskId)).map((t) => [t.taskId, t]));
    const unitRowById = new Map(dataset.units.map((u) => [u.unitId, u]));

    // Build canonical planned task universe (NEVER synthetic spine:/integrate:)
    const plannedTaskIds = new Set<string>();
    if (plan && plan.tasks.length > 0) {
      for (const t of plan.tasks) {
        if (!isSyntheticLifecycleTaskId(t.id)) plannedTaskIds.add(t.id);
      }
    } else {
      for (const t of dataset.tasks) {
        if (!isSyntheticLifecycleTaskId(t.taskId)) plannedTaskIds.add(t.taskId);
      }
      if (plannedTaskIds.size === 0 && progressJson) {
        for (const t of progressJson.tasks) {
          if (!isSyntheticLifecycleTaskId(t.taskId)) plannedTaskIds.add(t.taskId);
        }
      }
    }

    const liveAgentTaskIds = new Set(
      rawActiveAgents.map((a) => a.taskId).filter((id): id is string => id !== undefined && !isSyntheticLifecycleTaskId(id)),
    );

    // First determine raw unit statuses from run.db (authoritative, never clamped to stale certified!)
    const allUnitIds = new Set<string>([
      ...(plan?.units.map((u) => u.id) ?? []),
      ...dataset.units.map((u) => u.unitId),
      ...(plan === undefined && dataset.units.length === 0 ? (proposal?.units?.map((u) => u.id) ?? []) : []),
    ]);

    const rawUnitStatus = new Map<string, UnitProgressStatus>();
    for (const uid of allUnitIds) {
      const row = unitRowById.get(uid);
      rawUnitStatus.set(uid, row ? mapLedgerUnitStatus(row.status, row.cert?.status) : 'pending');
    }

    const tasks: TaskProgressEntry[] = [...plannedTaskIds]
      .sort((a, b) => a.localeCompare(b))
      .map((taskId) => {
        const pt = planTaskById.get(taskId);
        const row = taskRowById.get(taskId);
        const pTask = progressTaskById.get(taskId);
        const unitId = row?.unitId ?? pt?.unitId ?? pTask?.unitId ?? 'unknown';
        const uStatus = rawUnitStatus.get(unitId) ?? 'pending';

        let status: TaskProgressStatus = 'pending';
        let wipCompleted = false;

        if (row) {
          if (row.status === 'integrated') {
            status = 'integrated';
          } else if (row.status === 'failed') {
            status = 'failed';
          } else if (row.status === 'running' && lock.state === 'active') {
            status = 'running';
          } else if (row.wipCompleted) {
            status = 'integrated';
            wipCompleted = true;
          } else if (
            canSupplementProgressWip
            && pTask?.status === 'integrated'
            && (uStatus === 'in-progress' || uStatus === 'pending')
          ) {
            status = 'integrated';
            wipCompleted = true;
          }
        } else if (canSupplementProgressWip && pTask?.status === 'integrated' && (uStatus === 'in-progress' || uStatus === 'pending')) {
          status = 'integrated';
          wipCompleted = true;
        } else if (pTask?.status === 'failed' && canSupplementProgressWip) {
          status = 'failed';
        }

        if (lock.state === 'active' && status !== 'integrated') {
          if (liveAgentTaskIds.has(taskId)) {
            status = 'running';
          } else if (canTrustProgressRunning && pTask?.status === 'running' && status === 'pending') {
            status = 'running';
          }
        }

        if (lock.state !== 'active' && status === 'running') {
          status = 'pending';
        }

        const difficulty = pt?.difficulty ?? pTask?.difficulty;
        const estimatedLines = pt?.estimatedLines ?? pTask?.estimatedLines;
        const lastError = status === 'failed' ? pTask?.lastError : undefined;

        return {
          taskId,
          unitId,
          name: pt?.name ?? pTask?.name ?? taskId,
          dependsOn: [...(pt?.dependsOn ?? row?.dependsOn ?? pTask?.dependsOn ?? [])],
          ...(difficulty !== undefined ? { difficulty } : {}),
          ...(estimatedLines !== undefined ? { estimatedLines } : {}),
          status,
          ...(wipCompleted ? { wipCompleted: true } : {}),
          ...(lastError !== undefined ? { lastError } : {}),
        };
      });

    // Supplement activeAgents with any running task not already covered by a span/meta
    const activeAgents: ActiveAgentSummary[] = [...rawActiveAgents];
    if (lock.state === 'active') {
      const coveredTasks = new Set(activeAgents.map((a) => a.taskId).filter(Boolean));
      for (const t of tasks) {
        if (t.status === 'running' && !coveredTasks.has(t.taskId)) {
          activeAgents.push({
            stage: 3,
            role: 'implementer',
            unitId: t.unitId,
            taskId: t.taskId,
            startedAt: progressJson?.updatedAt ?? meta.updatedAt,
            elapsedMs: Math.max(0, nowMs - Date.parse(progressJson?.updatedAt ?? meta.updatedAt)),
            label: `implementer · ${t.taskId}`,
            hasLogFile: false,
            ...(sessionProj.activeSession !== undefined ? { sessionId: sessionProj.activeSession.sessionId } : {}),
          });
        }
      }
    }

    const unitTotals = new Map<string, number>();
    const unitCompleted = new Map<string, number>();
    const unitHasActivity = new Set<string>();
    for (const t of tasks) {
      unitTotals.set(t.unitId, (unitTotals.get(t.unitId) ?? 0) + 1);
      if (t.status === 'integrated') {
        unitCompleted.set(t.unitId, (unitCompleted.get(t.unitId) ?? 0) + 1);
        unitHasActivity.add(t.unitId);
      } else if (t.status === 'running') {
        unitHasActivity.add(t.unitId);
      }
    }
    for (const a of activeAgents) {
      if (a.unitId) unitHasActivity.add(a.unitId);
    }

    const units: UnitProgressEntry[] = [...allUnitIds]
      .sort((a, b) => a.localeCompare(b))
      .map((unitId) => {
        const pu = planUnitById.get(unitId);
        const propU = proposalUnitById.get(unitId);
        const row = unitRowById.get(unitId);
        let status = rawUnitStatus.get(unitId) ?? 'pending';
        if (status === 'pending' && unitHasActivity.has(unitId)) {
          status = 'in-progress';
        }
        const targetPath = row?.targetPath ?? pu?.targetPath ?? propU?.targetPath;
        return {
          unitId,
          name: pu?.name ?? propU?.name ?? row?.packageName ?? unitId,
          ...(targetPath !== undefined ? { targetPath } : {}),
          dependsOn: [...(pu?.dependsOn ?? propU?.dependsOn ?? [])],
          status,
          totalTasks: unitTotals.get(unitId) ?? 0,
          completedTasks: unitCompleted.get(unitId) ?? 0,
        };
      });

    const safePoints = projectSafePoints({
      safePoints: dataset.safePoints,
      currentGeneration,
      unitRows: dataset.units,
      sessions: dataset.sessions,
      hasUnits: units.length > 0,
      hasTasks: tasks.length > 0,
    });
    const activeSafePoints = safePoints.filter((sp) => sp.activeLine !== false);

    let maxCurrentGenStage = -1;
    for (const inv of dataset.invocations) {
      if (inv.generation === currentGeneration && inv.stage > maxCurrentGenStage) {
        maxCurrentGenStage = inv.stage;
      }
    }
    for (const gate of dataset.gates) {
      if (gate.generation === currentGeneration) {
        const gs = inferGateStage(gate);
        if (gs > maxCurrentGenStage) maxCurrentGenStage = gs;
      }
    }
    for (const sp of dataset.spans) {
      if (sp.generation === currentGeneration && sp.stage > maxCurrentGenStage) {
        maxCurrentGenStage = sp.stage;
      }
    }

    const tasksPublished = tasks.filter((t) => t.status === 'integrated' && !t.wipCompleted).length;
    const tasksWipCompleted = tasks.filter((t) => t.status === 'integrated' && t.wipCompleted).length;
    const tasksCompleted = tasksPublished + tasksWipCompleted;
    const tasksFailed = tasks.filter((t) => t.status === 'failed').length;
    const tasksRunning = tasks.filter((t) => t.status === 'running').length;
    const unitsCertified = units.filter((u) => u.status === 'certified').length;
    const unitsProvisional = units.filter((u) => u.status === 'provisional').length;

    const inferred = inferStageFromState({
      activeSafePoints,
      hasPlan: plan !== undefined || tasks.length > 0,
      hasTaskProgress:
        tasksCompleted > 0
        || tasksRunning > 0
        || tasksFailed > 0
        || units.some((u) => u.status !== 'pending'),
      maxCurrentGenStage,
      activeAgents,
    });

    const canTrustProgressStatus = canSupplementProgressWip;
    const baselineUpdatedAt = canTrustProgressStatus && progressJson?.updatedAt ? progressJson.updatedAt : meta.updatedAt;
    const liveness = resolveRunLivenessStatus({
      lock,
      runId: meta.runId,
      meta,
      flow: dataset.flow,
      activeSafePoints,
      units,
      tasks,
      progressJsonStatus: canTrustProgressStatus ? progressJson?.runStatus : undefined,
      progressJsonReason: canTrustProgressStatus ? progressJson?.runStatusReason : undefined,
      baselineUpdatedAt,
    });

    const effectiveRunStatus = options.embeddedRunStatus ?? liveness.runStatus;
    const stage4 = await loadStage4Progress({
      stateDir: resolvedDir,
      dbPath,
      currentStage: inferred.stage,
      runStatus: effectiveRunStatus,
      safePoints: activeSafePoints,
      maxStage4Rounds: options.maxStage4Rounds,
      lockAcquiredAt: lock.state === 'active' ? (lock.metadata.acquiredAt ?? null) : null,
      lockPid: lock.state === 'active' && typeof lock.metadata.pid === 'number' ? lock.metadata.pid : undefined,
      activeSessionId: sessionProj.activeSession?.sessionId,
      sessions: sessionProj.sessions,
      hostname: localHostname,
      isPidAlive: checkPidAlive,
      now: options.now,
    });

    const currentStage = stage4 ? Math.max(inferred.stage, 4) : inferred.stage;
    const stageLabel = stage4 && inferred.stage < 4 ? STAGE4_LABEL : inferred.label;

    const stages = buildStageSummaries({
      currentStage,
      runStatus: effectiveRunStatus,
      invocations: dataset.invocations,
      gates: dataset.gates,
      spans: dataset.spans,
      sessions: sessionProj.sessions,
      nowMs,
      metaCreatedAt: meta.createdAt,
      activeSafePoints,
      lockActive: lock.state === 'active' || effectiveRunStatus === 'running',
      currentGeneration,
      activeSession: sessionProj.activeSession,
    });

    const lifecycleTasks = projectLifecycleTaskStatuses({
      units,
      tasks,
      activeAgents,
      liveSpans,
      spans: dataset.spans,
      gates: dataset.gates,
      invocations: dataset.invocations,
      progressJson,
      canSupplementProgress: canSupplementProgressWip,
      canTrustProgressRunning: canTrustProgressRunning && lock.state === 'active',
      currentGeneration,
    });

    const { unitTelemetry, taskTelemetry } = buildNodeTelemetry({
      units,
      tasks,
      plan,
      taskRows: dataset.tasks,
      invocations: dataset.invocations,
      attempts: dataset.attempts,
      gates: dataset.gates,
      spans: dataset.spans,
      liveSpans,
      activeAgents,
      obligations: dataset.obligations,
      sessions: sessionProj.sessions,
      activeSession: sessionProj.activeSession,
      currentGeneration,
      lockActive: lock.state === 'active',
      nowMs,
    });

    const { inputTokens, cachedTokens, outputTokens, durationMs: totalComputeMs } = dataset.cost;
    const totalGateMs = dataset.gates.reduce((s, g) => s + Math.max(0, g.durationMs), 0);
    const costUsd = roundNum(dataset.cost.costUsd, 6);
    const cacheHitRate = inputTokens > 0 ? roundNum(cachedTokens / inputTokens, 4) : 0;

    const hasSessionMerge =
      dataset.sessions.length > 0
      && (dataset.cumulativeMerge.mergeQueueWaitMs > 0
        || dataset.cumulativeMerge.rebaseRetries > 0
        || dataset.cumulativeMerge.discardedCandidates > 0);
    const mergeQueueWaitMs = hasSessionMerge
      ? dataset.cumulativeMerge.mergeQueueWaitMs
      : progressJson?.mergeQueueWaitMs ?? 0;
    const rebaseRetries = hasSessionMerge
      ? dataset.cumulativeMerge.rebaseRetries
      : progressJson?.rebaseRetries ?? 0;
    const discardedCandidates = hasSessionMerge
      ? dataset.cumulativeMerge.discardedCandidates
      : progressJson?.discardedCandidates ?? 0;

    let updatedAt = maxIsoTimestamp(meta.updatedAt, dataset.flow?.updatedAt);
    if (progressJson?.updatedAt) updatedAt = maxIsoTimestamp(updatedAt, progressJson.updatedAt);
    if (stage4?.updatedAt) updatedAt = maxIsoTimestamp(updatedAt, stage4.updatedAt);
    if (lock.state === 'active') updatedAt = maxIsoTimestamp(updatedAt, nowIso);

    const wallTimeMs =
      sessionProj.activeWallTimeMs > 0
        ? sessionProj.activeWallTimeMs
        : sessionProj.calendarSpanMs;

    const maxWorkers = progressJson?.maxWorkers;

    return {
      snapshot: {
        projectName,
        runId: meta.runId,
        generation: currentGeneration,
        runStatus: liveness.runStatus,
        ...(liveness.runStatusReason !== undefined ? { runStatusReason: liveness.runStatusReason } : {}),
        ...(liveness.runPid !== undefined ? { runPid: liveness.runPid } : {}),
        currentStage,
        stageLabel,
        startedAt: meta.createdAt,
        updatedAt,
        wallTimeMs,
        activeWallTimeMs: sessionProj.activeWallTimeMs,
        calendarSpanMs: sessionProj.calendarSpanMs,
        pausedTimeMs: sessionProj.pausedTimeMs,
        totalComputeMs: Math.round(totalComputeMs),
        totalGateMs: Math.round(totalGateMs),
        sessionCount: sessionProj.sessions.length,
        sessions: sessionProj.sessions,
        activeAgents,
        stages,
        activeWorkers: lock.state === 'active' ? activeAgents.length : 0,
        ...(maxWorkers !== undefined ? { maxWorkers } : {}),
        tasksTotal: tasks.length,
        tasksCompleted,
        tasksPublished,
        tasksWipCompleted,
        tasksFailed,
        tasksRunning,
        unitsTotal: units.length,
        unitsCertified,
        unitsProvisional,
        effectiveParallelWidth: plan?.effectiveParallelWidth ?? progressJson?.effectiveParallelWidth ?? 0,
        serializationRatio: plan?.serializationRatio ?? progressJson?.serializationRatio ?? 0,
        invocations: dataset.cost.invocations,
        cacheWriteTokens: dataset.cost.cacheWriteTokens,
        usageCoverage: dataset.cost.usageCoverage,
        costBasis: dataset.cost.costBasis,
        inputTokens,
        cachedTokens,
        outputTokens,
        cacheHitRate,
        costUsd,
        mergeQueueWaitMs,
        rebaseRetries,
        discardedCandidates,
        safePoints,
        units,
        tasks,
        ...(lifecycleTasks !== undefined ? { lifecycleTasks } : {}),
        ...(stage4 !== undefined ? { stage4 } : {}),
        unitTelemetry,
        taskTelemetry,
      },
      dataset,
      lock,
      sessionProj,
      nowMs,
    };
  }

  // Fallback 1: progress.json exists without run.db
  if (progressJson) {
    const planUnitById = new Map((plan?.units ?? []).map((u) => [u.id, u]));
    const planTaskById = new Map((plan?.tasks ?? []).filter((t) => !isSyntheticLifecycleTaskId(t.id)).map((t) => [t.id, t]));

    let rawUnits: readonly UnitProgressEntry[] = progressJson.units ?? [];
    let rawTasks: readonly TaskProgressEntry[] = (progressJson.tasks ?? []).filter(
      (t) => !isSyntheticLifecycleTaskId(t.taskId),
    );
    if (rawUnits.length === 0 && rawTasks.length === 0) {
      const previewSource = plan ?? proposal;
      if (previewSource) {
        const preview = buildPlanPreviewSnapshot(previewSource, progressJson.projectName, nowIso);
        rawUnits = preview.units;
        rawTasks = preview.tasks;
      }
    }

    const lockAcquiredMs =
      lock.state === 'active' && lock.metadata.acquiredAt
        ? Date.parse(lock.metadata.acquiredAt)
        : Number.NaN;
    const progressUpdatedMs = Date.parse(progressJson.updatedAt);
    const canTrustRunning =
      lock.state === 'active'
      && (!Number.isFinite(lockAcquiredMs)
        || !Number.isFinite(progressUpdatedMs)
        || progressUpdatedMs >= lockAcquiredMs - PROGRESS_JSON_LOCK_GRACE_MS);

    const tasks: TaskProgressEntry[] = rawTasks.map((t) => {
      const pt = planTaskById.get(t.taskId);
      const difficulty = t.difficulty ?? pt?.difficulty;
      const estimatedLines = t.estimatedLines ?? pt?.estimatedLines;
      const status: TaskProgressStatus =
        t.status === 'running' && !canTrustRunning ? 'pending' : t.status;
      return {
        taskId: t.taskId,
        unitId: t.unitId,
        name: t.name || pt?.name || t.taskId,
        dependsOn: Array.isArray(t.dependsOn) && t.dependsOn.length > 0 ? [...t.dependsOn] : [...(pt?.dependsOn ?? [])],
        ...(difficulty !== undefined ? { difficulty } : {}),
        ...(estimatedLines !== undefined ? { estimatedLines } : {}),
        status,
        ...(t.wipCompleted !== undefined ? { wipCompleted: t.wipCompleted } : {}),
        ...(t.lastError !== undefined ? { lastError: t.lastError } : {}),
      };
    });

    const units: UnitProgressEntry[] = rawUnits.map((u) => {
      const pu = planUnitById.get(u.unitId);
      const targetPath = u.targetPath ?? pu?.targetPath;
      return {
        unitId: u.unitId,
        name: u.name || pu?.name || u.unitId,
        ...(targetPath !== undefined ? { targetPath } : {}),
        dependsOn: Array.isArray(u.dependsOn) && u.dependsOn.length > 0 ? [...u.dependsOn] : [...(pu?.dependsOn ?? [])],
        status: u.status,
        totalTasks: u.totalTasks,
        completedTasks: u.completedTasks,
      };
    });

    const liveness = resolveRunLivenessStatus({
      lock,
      runId: progressJson.runId,
      activeSafePoints: (progressJson.safePoints ?? []).filter((sp) => sp.activeLine !== false),
      units,
      tasks,
      progressJsonStatus: progressJson.runStatus,
      progressJsonReason: progressJson.runStatusReason,
      baselineUpdatedAt: progressJson.updatedAt,
    });

    const activeAgents: ActiveAgentSummary[] = [];
    if (lock.state === 'active') {
      const { activeAgents: metaAgents } = await projectActiveAgents({
        lock,
        currentGeneration: progressJson.generation ?? 0,
        spans: [],
        recentMeta,
        completedIds: new Set(),
        nowMs,
        localHostname,
        checkPidAlive,
      });
      activeAgents.push(...metaAgents);
      const covered = new Set(activeAgents.map((a) => a.taskId).filter(Boolean));
      for (const t of tasks) {
        if (t.status === 'running' && !covered.has(t.taskId)) {
          activeAgents.push({
            stage: progressJson.currentStage,
            role: 'implementer',
            unitId: t.unitId,
            taskId: t.taskId,
            startedAt: progressJson.updatedAt,
            elapsedMs: Math.max(0, nowMs - (Number.isFinite(progressUpdatedMs) ? progressUpdatedMs : nowMs)),
            label: `implementer · ${t.taskId}`,
            hasLogFile: false,
          });
        }
      }
    }

    const tasksPublished = tasks.filter((t) => t.status === 'integrated' && !t.wipCompleted).length;
    const tasksWipCompleted = tasks.filter((t) => t.status === 'integrated' && t.wipCompleted).length;
    const tasksCompleted = tasksPublished + tasksWipCompleted;
    const tasksFailed = tasks.filter((t) => t.status === 'failed').length;
    const tasksRunning = tasks.filter((t) => t.status === 'running').length;
    const unitsCertified = units.filter((u) => u.status === 'certified').length;
    const unitsProvisional = units.filter((u) => u.status === 'provisional').length;

    const stages = buildStageSummaries({
      currentStage: progressJson.currentStage,
      runStatus: liveness.runStatus,
      invocations: [],
      gates: [],
      spans: [],
      sessions: [],
      nowMs,
    });

    const fallbackLifecycle: Record<string, TaskProgressStatus> = {};
    if (progressJson.lifecycleTasks) {
      for (const [id, st] of Object.entries(progressJson.lifecycleTasks)) {
        if (isSyntheticLifecycleTaskId(id)) {
          fallbackLifecycle[id] = st === 'running' && !canTrustRunning ? 'pending' : st;
        }
      }
    }
    for (const t of progressJson.tasks ?? []) {
      if (isSyntheticLifecycleTaskId(t.taskId) && fallbackLifecycle[t.taskId] === undefined) {
        fallbackLifecycle[t.taskId] = t.status === 'running' && !canTrustRunning ? 'pending' : t.status;
      }
    }

    return {
      snapshot: {
        ...progressJson,
        ...normalizeSnapshotMetering(progressJson),
        runStatus: liveness.runStatus,
        ...(liveness.runStatusReason !== undefined ? { runStatusReason: liveness.runStatusReason } : {}),
        ...(liveness.runPid !== undefined ? { runPid: liveness.runPid } : {}),
        activeWallTimeMs: progressJson.wallTimeMs,
        calendarSpanMs: progressJson.wallTimeMs,
        pausedTimeMs: 0,
        totalComputeMs: 0,
        totalGateMs: 0,
        sessionCount: 0,
        sessions: [],
        activeAgents,
        stages,
        activeWorkers: lock.state === 'active' ? activeAgents.length : 0,
        tasksTotal: tasks.length,
        tasksCompleted,
        tasksPublished,
        tasksWipCompleted,
        tasksFailed,
        tasksRunning,
        unitsTotal: units.length,
        unitsCertified,
        unitsProvisional,
        effectiveParallelWidth: plan?.effectiveParallelWidth || progressJson.effectiveParallelWidth,
        serializationRatio: plan?.serializationRatio || progressJson.serializationRatio,
        units,
        tasks,
        ...(Object.keys(fallbackLifecycle).length > 0 ? { lifecycleTasks: fallbackLifecycle } : {}),
      },
      lock,
      nowMs,
    };
  }

  // Fallback 2: pre-execution plan artifacts
  if (plan) {
    const preview = buildPlanPreviewSnapshot(plan, fallbackProjectName, nowIso);
    const liveness = resolveRunLivenessStatus({
      lock,
      runId: preview.runId,
      activeSafePoints: [],
      units: preview.units,
      tasks: preview.tasks,
      baselineUpdatedAt: preview.updatedAt,
    });
    return {
      snapshot: {
        ...preview,
        runStatus: liveness.runStatus,
        ...(liveness.runPid !== undefined ? { runPid: liveness.runPid } : {}),
      },
      lock,
      nowMs,
    };
  }

  if (proposal) {
    const preview = buildPlanPreviewSnapshot(proposal, fallbackProjectName, nowIso);
    const liveness = resolveRunLivenessStatus({
      lock,
      runId: preview.runId,
      activeSafePoints: [],
      units: preview.units,
      tasks: preview.tasks,
      baselineUpdatedAt: preview.updatedAt,
    });
    return {
      snapshot: {
        ...preview,
        runStatus: liveness.runStatus,
        ...(liveness.runPid !== undefined ? { runPid: liveness.runPid } : {}),
      },
      lock,
      nowMs,
    };
  }

  // Fallback 3: active run.lock in an otherwise empty stateDir
  if (lock.state === 'active') {
    const projectName = lock.metadata.projectName ?? fallbackProjectName;
    const pid = typeof lock.metadata.pid === 'number' ? lock.metadata.pid : undefined;
    const startedAt = lock.metadata.acquiredAt ?? nowIso;
    const activeWallTimeMs = Math.max(0, nowMs - Date.parse(startedAt));
    return {
      snapshot: {
        projectName,
        runId: lock.metadata.runId ?? 'starting',
        runStatus: 'running',
        ...(pid !== undefined ? { runPid: pid } : {}),
        currentStage: 0,
        stageLabel: STAGE_META[0]!.fullLabel,
        startedAt,
        updatedAt: nowIso,
        wallTimeMs: activeWallTimeMs,
        activeWallTimeMs,
        calendarSpanMs: activeWallTimeMs,
        pausedTimeMs: 0,
        totalComputeMs: 0,
        totalGateMs: 0,
        sessionCount: 0,
        sessions: [],
        activeAgents: [],
        stages: buildStageSummaries({
          currentStage: 0,
          runStatus: 'running',
          invocations: [],
          gates: [],
          spans: [],
          sessions: [],
          nowMs,
          lockActive: true,
        }),
        activeWorkers: 0,
        tasksTotal: 0,
        tasksCompleted: 0,
        tasksPublished: 0,
        tasksWipCompleted: 0,
        tasksFailed: 0,
        tasksRunning: 0,
        unitsTotal: 0,
        unitsCertified: 0,
        unitsProvisional: 0,
        effectiveParallelWidth: 0,
        serializationRatio: 0,
        invocations: 0,
        ...normalizeSnapshotMetering({ invocations: 0 }),
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        cacheHitRate: 0,
        costUsd: 0,
        mergeQueueWaitMs: 0,
        rebaseRetries: 0,
        discardedCandidates: 0,
        safePoints: [],
        units: [],
        tasks: [],
      },
      lock,
      nowMs,
    };
  }

  return { lock, nowMs };
}

function buildBreakdown(
  buckets: Readonly<Record<string, CostBreakdown>>,
  prefix = '',
): readonly TimelineBreakdownEntry[] {
  return Object.entries(buckets)
    .map(([key, b]) => ({
      ...b,
      key: `${prefix}${key}`,
      durationMs: Math.round(b.durationMs),
      costUsd: roundNum(b.costUsd, 6),
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.durationMs - a.durationMs || a.key.localeCompare(b.key));
}

/**
 * Load the read-only `TimelinePayload` (sessions, pause gaps, stage durations,
 * per-unit timeline spans, and role/model/stage cost+time breakdowns).
 */
export async function loadTimelinePayload(
  stateDir: string,
  options: ProjectRunStateOptions = {},
): Promise<TimelinePayload> {
  const { snapshot, dataset, lock, sessionProj, nowMs } = await projectRunStateInternal(stateDir, options);

  if (!dataset || !sessionProj) {
    return {
      runId: snapshot?.runId ?? 'waiting',
      generation: snapshot?.generation ?? 0,
      activeWallTimeMs: snapshot?.activeWallTimeMs ?? 0,
      calendarSpanMs: snapshot?.calendarSpanMs ?? 0,
      pausedTimeMs: snapshot?.pausedTimeMs ?? 0,
      totalComputeMs: snapshot?.totalComputeMs ?? 0,
      totalGateMs: snapshot?.totalGateMs ?? 0,
      sessions: snapshot?.sessions ?? [],
      pauseGaps: [],
      stages: snapshot?.stages ?? [],
      units: [],
      breakdownByRole: [],
      breakdownByModel: [],
      breakdownByStage: [],
    };
  }

  const lockActive = lock.state === 'active';
  const currentGeneration = dataset.meta.generation;
  const activeIds = new Set(snapshot?.activeAgents?.map((a) => a.id));

  const units: TimelineUnitRow[] = (snapshot?.units ?? []).map((u) => {
    const tel = snapshot?.unitTelemetry?.[u.unitId];
    const uSpans: TimelineSpanEntry[] = dataset.spans
      .filter((sp) => sp.unitId === u.unitId)
      .map((sp) => {
        const live = isSpanLive(sp, lockActive, currentGeneration, sessionProj.activeSession);
        const effectiveStatus = sp.status === 'running' && !live ? 'interrupted' : sp.status;
        const dur = computeSpanDurationMs(sp, live, sessionProj.sessions, nowMs);
        return {
          spanId: sp.spanId,
          ...(sp.parentSpanId !== undefined ? { parentSpanId: sp.parentSpanId } : {}),
          kind: sp.kind,
          label: sp.label ?? SUBSTEP_LABELS[sp.kind] ?? sp.kind,
          stage: sp.stage,
          ...(sp.unitId !== undefined ? { unitId: sp.unitId } : {}),
          ...(sp.taskId !== undefined ? { taskId: sp.taskId } : {}),
          ...(sp.invocationId !== undefined ? { invocationId: sp.invocationId } : {}),
          ...(sp.sessionId !== undefined ? { sessionId: sp.sessionId } : {}),
          generation: sp.generation,
          status: effectiveStatus,
          startedAt: sp.startedAt,
          ...(sp.endedAt !== undefined ? { endedAt: sp.endedAt } : {}),
          durationMs: Math.round(dur),
        };
      });

    // If no explicit spans exist (legacy DB), synthesize spans from invocations for this unit
    if (uSpans.length === 0) {
      for (const inv of dataset.invocations) {
        if (inv.unitId !== u.unitId) continue;
        const startedAt = computeInvocationStartedAt(inv.createdAt, inv.durationMs, inv.startedAt);
        uSpans.push({
          spanId: `inv:${inv.id}`,
          kind: inv.role,
          label: inv.taskId ? `${inv.role} · ${inv.taskId}` : inv.role,
          stage: inv.stage,
          unitId: u.unitId,
          ...(inv.taskId !== undefined ? { taskId: inv.taskId } : {}),
          invocationId: inv.id,
          ...(inv.sessionId !== undefined ? { sessionId: inv.sessionId } : {}),
          generation: inv.generation,
          status: inv.pending ? activeIds.has(inv.id) ? 'running' : 'unsettled' : inv.status,
          startedAt,
          ...(!inv.pending ? { endedAt: inv.createdAt } : {}),
          durationMs: Math.max(0, inv.durationMs),
        });
      }
    }

    return {
      unitId: u.unitId,
      name: u.name,
      status: u.status,
      activeWallMs: tel?.activeWallMs ?? 0,
      computeMs: tel?.computeMs ?? 0,
      gateMs: tel?.gateMs ?? 0,
      costUsd: tel?.costUsd ?? 0,
      invocations: tel?.invocations ?? 0,
      spans: uSpans,
    };
  });

  return {
    runId: dataset.meta.runId,
    generation: dataset.meta.generation,
    activeWallTimeMs: sessionProj.activeWallTimeMs,
    calendarSpanMs: sessionProj.calendarSpanMs,
    pausedTimeMs: sessionProj.pausedTimeMs,
    totalComputeMs: snapshot?.totalComputeMs ?? 0,
    totalGateMs: snapshot?.totalGateMs ?? 0,
    sessions: sessionProj.sessions,
    pauseGaps: sessionProj.pauseGaps,
    stages: snapshot?.stages ?? [],
    units,
    breakdownByRole: buildBreakdown(dataset.cost.byRole),
    breakdownByModel: buildBreakdown(dataset.cost.byModel),
    breakdownByStage: buildBreakdown(dataset.cost.byStage, 'Stage '),
  };
}

/**
 * Load the read-only `HistoryPayload` (all sessions, all-generation safe points
 * tagged with `activeLine`, newest-first invocations with O(1) log presence,
 * obligations inventory, and chronological failures).
 */
export async function loadHistoryPayload(
  stateDir: string,
  options: ProjectRunStateOptions = {},
): Promise<HistoryPayload> {
  const resolvedDir = resolve(stateDir);
  const agentsDir = join(resolvedDir, 'logs', 'agents');

  const { snapshot, dataset } = await projectRunStateInternal(resolvedDir, options);
  if (!dataset) {
    return {
      runId: snapshot?.runId ?? 'waiting',
      generation: snapshot?.generation ?? 0,
      sessions: snapshot?.sessions ?? [],
      safePoints: snapshot?.safePoints ?? [],
      invocations: [],
      obligations: {
        counts: { open: 0, discharged: 0, waived: 0, unverified: 0, total: 0 },
        items: [],
      },
      failures: [],
    };
  }

  const sortedInvs = [...dataset.invocations].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  );

  const activeIds = new Set(snapshot?.activeAgents?.map((a) => a.id));
  const invocations: HistoryInvocationItem[] = await Promise.all(
    sortedInvs.map(async (inv): Promise<HistoryInvocationItem> => {
      const hasLogFile = await fileExists(join(agentsDir, `${inv.id}.log`));
      const startedAt = computeInvocationStartedAt(inv.createdAt, inv.durationMs, inv.startedAt);
      return {
        id: inv.id,
        generation: inv.generation,
        ...(inv.sessionId !== undefined ? { sessionId: inv.sessionId } : {}),
        stage: inv.stage,
        role: inv.role,
        ...(inv.unitId !== undefined ? { unitId: inv.unitId } : {}),
        ...(inv.taskId !== undefined ? { taskId: inv.taskId } : {}),
        model: inv.model,
        attempt: inv.attempt,
        status: inv.pending ? activeIds.has(inv.id) ? 'running' : 'unsettled' : inv.status,
        startedAt,
        createdAt: inv.createdAt,
        ...(inv.pending ? { pending: true } : { durationMs: Math.max(0, inv.durationMs) }),
        requestedModel: inv.requestedModel,
        usageStatus: inv.usageStatus,
        usageByModel: inv.usageByModel,
        cacheWriteTokens: inv.cacheWriteTokens,
        inputTokens: inv.inputTokens,
        cachedTokens: inv.cachedTokens,
        outputTokens: inv.outputTokens,
        costUsd: inv.costUsd,
        ...(!inv.pending && inv.error !== undefined ? { error: inv.error } : {}),
        hasLogFile,
      };
    }),
  );

  const counts = {
    open: 0,
    discharged: 0,
    waived: 0,
    unverified: 0,
    total: dataset.obligations.length,
  };
  for (const ob of dataset.obligations) {
    if (ob.status === 'open') counts.open += 1;
    else if (ob.status === 'discharged') counts.discharged += 1;
    else if (ob.status === 'waived') counts.waived += 1;
    else if (ob.status === 'unverified') counts.unverified += 1;
  }

  const failures: HistoryFailureItem[] = [];
  for (const t of snapshot?.tasks ?? []) {
    if (t.status === 'failed') {
      failures.push({
        kind: 'task',
        id: t.taskId,
        timestamp: snapshot?.updatedAt ?? dataset.meta.updatedAt,
        generation: dataset.meta.generation,
        stage: 3,
        unitId: t.unitId,
        taskId: t.taskId,
        title: `Task ${t.taskId} failed`,
        ...(t.lastError !== undefined ? { detail: t.lastError } : {}),
      });
    }
  }
  for (const g of dataset.gates) {
    if (!g.passed) {
      const firstMsg = g.findings[0]?.message;
      failures.push({
        kind: 'gate',
        id: g.id,
        timestamp: g.createdAt,
        generation: g.generation,
        stage: inferGateStage(g),
        ...(g.scopeKind === 'unit' ? { unitId: g.scopeId } : g.scopeKind === 'task' ? { taskId: g.scopeId } : {}),
        title: `Gate ${g.gateName} failed (${g.findings.length} finding${g.findings.length === 1 ? '' : 's'})`,
        ...(firstMsg !== undefined ? { detail: firstMsg } : {}),
      });
    }
  }
  for (const inv of dataset.invocations) {
    if (!inv.pending && (inv.status === 'failed' || inv.status === 'cancelled')) {
      failures.push({
        kind: 'invocation',
        id: inv.id,
        timestamp: inv.createdAt,
        generation: inv.generation,
        stage: inv.stage,
        ...(inv.unitId !== undefined ? { unitId: inv.unitId } : {}),
        ...(inv.taskId !== undefined ? { taskId: inv.taskId } : {}),
        title: `${inv.role} attempt #${inv.attempt} ${inv.status}`,
        ...(inv.error !== undefined ? { detail: inv.error } : {}),
      });
    }
  }
  failures.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id));

  return {
    runId: dataset.meta.runId,
    generation: dataset.meta.generation,
    sessions: snapshot?.sessions ?? [],
    safePoints: snapshot?.safePoints ?? [],
    invocations,
    obligations: {
      counts,
      items: dataset.obligations,
    },
    failures,
  };
}
