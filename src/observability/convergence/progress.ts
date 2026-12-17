/**
 * Generalized read-only convergence progress reconciliation for BOTH:
 *   - Stage 4 ("Functional & Oracle Convergence", `safe/oracle`)
 *   - Stage 5 ("Cross-Unit Parity Audit & Finalization", `safe/verified` -> `safe/final`)
 *
 * Reads strictly read-only from `<stateDir>/run.db` and active agent metadata
 * under `<stateDir>/logs/agents/`, with zero duplicated projector logic.
 *
 * @module observability/convergence-progress
 */

import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileExists } from "../../util/fs.js";
import { openLedgerDatabase, UnsupportedLedgerSchemaError } from "../../workspace/run-ledger.js";
import { inspectRunLock } from "../../workspace/run-lock.js";
import {
  computeInvocationStartedAt,
  isPendingDispatchLive,
} from "../node-inspector.js";
import type {
  ProgressSnapshot,
  RunProcessStatus,
  Stage4InvocationSummary,
  Stage4OpenObligationsSummary,
  Stage4ProgressView,
  Stage4RoundView,
} from "../progress-types.js";
import { compareInvocations, findActiveConvergenceMetas } from "./active-metas.js";
import { ConvergenceProjection } from "./projection.js";
import {
  MAX_ERROR_CHARS,
  STAGE4_LABEL,
  STAGE5_LABEL,
  asNumber,
  asOptionalNumber,
  asOptionalString,
  asString,
  cleanAndTruncate,
  isDiffAuditGateName,
  mapInvocationStatus,
  parseGateFindings,
  parseMetaJson,
  primaryScopeForStage,
  type ActiveConvergenceMetaFilter,
  type ConvergenceGateRoundInput,
  type ConvergenceStage,
  type InternalConvergenceSpan,
  type InternalGateEntry,
  type LoadConvergenceProgressOptions,
  type RawRow,
  type ReconcileConvergenceOptions,
} from "./progress-types.js";
import {
  attachStage5WorkPackages,
  buildLatestGates,
  computeCurrentSessionRound,
  countConvergenceRounds,
  findCoveringRoundSpan,
  groupGatesIntoRounds,
  matchRoundSession,
  pairResolversWithRounds,
} from "./round-builder.js";
import {
  buildConvergenceSubsteps,
  computeActiveElapsedMs,
  createMinimalView,
  queryOpenObligations,
  resolveConvergenceStatus,
} from "./status-substeps.js";
import { attachWavesToRounds, isConvergenceSpanLive } from "./wave-progress.js";

export {
  STAGE4_LABEL,
  STAGE5_LABEL,
  countConvergenceRounds,
  findActiveConvergenceMetas,
  type ActiveConvergenceMetaFilter,
  type ConvergenceGateRoundInput,
  type ConvergenceStage,
  type LoadConvergenceProgressOptions,
  type ReconcileConvergenceOptions,
};

export async function loadConvergenceProgress(
  options: LoadConvergenceProgressOptions,
): Promise<Stage4ProgressView | undefined> {
  const { stage } = options;
  const primaryScope = primaryScopeForStage(stage);
  const safePointNames = new Set(options.safePoints.map((sp) => sp.name));
  const hasStageSafePoint =
    stage === 4
      ? safePointNames.has('oracle')
      : safePointNames.has('verified') || safePointNames.has('final');

  const minimalOrUndefined = (): Stage4ProgressView | undefined =>
    options.currentStage >= stage || hasStageSafePoint
      ? createMinimalView({
          stage,
          currentStage: options.currentStage,
          runStatus: options.runStatus,
          safePointNames,
          maxConvergenceRounds: options.maxConvergenceRounds,
        })
      : undefined;

  if (!(await fileExists(options.dbPath))) {
    return minimalOrUndefined();
  }

  let db: DatabaseSync | undefined;
  let gateEntries: InternalGateEntry[] = [];
  let invocations: Stage4InvocationSummary[] = [];
  let stageSpans: InternalConvergenceSpan[] = [];
  let openObligations: Stage4OpenObligationsSummary = { total: 0, byUnit: [], byKind: {}, items: [] };
  let generation = 0;

  try {
    db = openLedgerDatabase(options.dbPath, true);

    const metaRow = db.prepare('SELECT generation FROM run_meta LIMIT 1').get() as RawRow | undefined;
    if (!metaRow) return minimalOrUndefined();
    generation = asNumber(metaRow['generation']);

    const projection = new ConvergenceProjection(db, stage).read(generation);
    const gateRows = projection.gates;
    const invRows = projection.invocations;
    const spanRows = projection.spans;

    gateEntries = gateRows.map((row) => {
      const { findingCount, findings } = parseGateFindings(row['findings_json']);
      const sessionId = asOptionalString(row['session_id']);
      return {
        status: {
          gateName: asString(row['gate_name']),
          scopeId: asString(row['scope_id']) || primaryScope,
          passed: asNumber(row['passed']) === 1,
          findingCount,
          findings,
          treeOid: asString(row['tree_oid']),
          createdAt: asString(row['created_at']),
        },
        durationMs: Math.max(0, asNumber(row['duration_ms'])),
        ...(sessionId !== undefined ? { sessionId } : {}),
      };
    });

    invocations = invRows.map((row) => {
      const id = asOptionalString(row['id']);
      const taskId = asOptionalString(row['task_id']);
      const pending = row['pending'] === 1;
      const model = asOptionalString(row['model']);
      const rawError = asOptionalString(row['error']);
      const durationMs = Math.max(0, asNumber(row['duration_ms']));
      const createdAt = asString(row['created_at']);
      const startedAt = computeInvocationStartedAt(createdAt, durationMs, asOptionalString(row['started_at']));
      return {
        ...(id !== undefined ? { id } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
        role: asString(row['role']) || 'resolver',
        attempt: Math.max(1, asNumber(row['attempt']) || 1),
        status: pending ? 'unsettled' : mapInvocationStatus(asString(row['status'])),
        sessionId: asOptionalString(row['session_id']),
        ...(model !== undefined ? { model } : {}),
        ...(pending ? {} : { durationMs, costUsd: Math.max(0, asNumber(row['cost_usd'])) }),
        ...(rawError !== undefined ? { error: cleanAndTruncate(rawError, MAX_ERROR_CHARS) } : {}),
        startedAt,
        createdAt,
      };
    });

    stageSpans = spanRows.map((row) => {
      const parentSpanId = asOptionalString(row['parent_span_id']);
      const label = asOptionalString(row['label']);
      const invocationId = asOptionalString(row['invocation_id']);
      const taskId = asOptionalString(row['task_id']);
      const sessionId = asOptionalString(row['session_id']);
      const endedAt = asOptionalString(row['ended_at']);
      const durationMs = asOptionalNumber(row['duration_ms']);
      const meta = parseMetaJson(row['meta_json']);
      return {
        spanId: asString(row['span_id']),
        ...(parentSpanId !== undefined ? { parentSpanId } : {}),
        kind: asString(row['kind']),
        ...(label !== undefined ? { label } : {}),
        ...(invocationId !== undefined ? { invocationId } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        status: asString(row['status']) || 'running',
        startedAt: asString(row['started_at']),
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(durationMs !== undefined ? { durationMs: Math.max(0, durationMs) } : {}),
        ...(meta !== undefined ? { meta } : {}),
      };
    });

    const hasDbActivity =
      gateEntries.length > 0
      || invocations.length > 0
      || stageSpans.length > 0
      || options.currentStage >= stage
      || hasStageSafePoint;

    if (!hasDbActivity) return undefined;
    openObligations = queryOpenObligations(db);
  } catch (error) {
    if (error instanceof UnsupportedLedgerSchemaError) throw error;
    return minimalOrUndefined();
  } finally {
    db?.close();
  }

  const agentsDir = join(resolve(options.stateDir), 'logs', 'agents');
  invocations = await Promise.all(
    invocations.map(async (inv) => {
      if (!inv.id) return inv;
      const hasLogFile = await fileExists(join(agentsDir, `${inv.id}.log`));
      return { ...inv, hasLogFile };
    }),
  );

  let latestGateAt: string | undefined;
  let latestGateMs = Number.NEGATIVE_INFINITY;
  for (const g of gateEntries) {
    if (isDiffAuditGateName(g.status.gateName)) continue;
    const ms = Date.parse(g.status.createdAt);
    if (Number.isFinite(ms) && ms > latestGateMs) {
      latestGateMs = ms;
      latestGateAt = g.status.createdAt;
    }
  }

  let activeInvocations: Stage4InvocationSummary[] = [];
  let lockAcquiredAt: string | undefined;
  if (options.runStatus === 'running') {
    const completedIds = new Set(
      invocations.flatMap((inv) => (inv.id && inv.status !== 'unsettled' ? [inv.id] : [])),
    );
    let lockPid: number | undefined = options.lockPid;
    if (options.lockAcquiredAt !== undefined) {
      lockAcquiredAt = options.lockAcquiredAt ?? undefined;
    } else {
      const inspected = await inspectRunLock(
        join(resolve(options.stateDir), 'run.lock'),
        options.isPidAlive ? { isPidAlive: options.isPidAlive } : undefined,
      );
      if (inspected.state === 'active') {
        lockAcquiredAt = asOptionalString(inspected.metadata.acquiredAt);
        if (lockPid === undefined && typeof inspected.metadata.pid === 'number') {
          lockPid = inspected.metadata.pid;
        }
      }
    }
    const activeMetas = await findActiveConvergenceMetas(options.stateDir, {
      stage,
      generation,
      completedIds,
      latestGateAt,
      lockAcquiredAt,
      lockPid,
      activeSessionId: options.activeSessionId,
      hostname: options.hostname,
      isPidAlive: options.isPidAlive,
    });
    invocations = invocations.map((inv) =>
      inv.status === 'unsettled'
      && isPendingDispatchLive(inv.startedAt ?? inv.createdAt, inv.sessionId, options.activeSessionId, lockAcquiredAt)
        ? { ...inv, status: 'running', error: undefined }
        : inv,
    );

    const invById = new Map(invocations.flatMap((inv) => (inv.id ? [[inv.id, inv] as const] : [])));
    const activeById = new Map<string, Stage4InvocationSummary>();
    const anonymousActive: Stage4InvocationSummary[] = [];
    for (const meta of activeMetas) {
      if (meta.id) {
        const receipt = invById.get(meta.id);
        if (receipt) {
          if (receipt.status === 'running') {
            activeById.set(meta.id, {
              ...receipt,
              hasLogFile: Boolean(meta.hasLogFile || receipt.hasLogFile),
            });
          }
        } else {
          activeById.set(meta.id, meta);
        }
      } else {
        anonymousActive.push(meta);
      }
    }
    for (const inv of invocations) {
      if (inv.status === 'running' && inv.id && !activeById.has(inv.id)) {
        activeById.set(inv.id, inv);
      }
    }
    activeInvocations = [...activeById.values(), ...anonymousActive].sort(compareInvocations);
    if (activeById.size > 0) {
      invocations = invocations.filter((inv) => !inv.id || !activeById.has(inv.id));
    }
  }

  const mutableRounds = groupGatesIntoRounds(gateEntries);
  const completedResolvers = invocations.filter((inv) => inv.role === 'resolver');
  pairResolversWithRounds(mutableRounds, completedResolvers);

  const latestMutable = mutableRounds[mutableRounds.length - 1];
  const latestMutableFailed =
    latestMutable !== undefined && latestMutable.gates.some((g) => !g.passed);

  const isRunLive = options.runStatus === 'running';
  const isSpanLive = (span: InternalConvergenceSpan): boolean =>
    isConvergenceSpanLive(span, isRunLive, options.activeSessionId, lockAcquiredAt);

  if (
    activeInvocations.length === 0
    && isRunLive
    && options.currentStage === stage
    && latestMutable
    && latestMutableFailed
    && !(stage === 4 && stageSpans.some((sp) => sp.kind === 'stage4-wave-merge' && isSpanLive(sp)))
  ) {
    const hasCompletedAfter = invocations.some((inv) => inv.createdAt >= latestMutable.lastGateAt);
    if (!hasCompletedAfter) {
      activeInvocations = [
        {
          role: 'resolver',
          attempt: completedResolvers.length + 1,
          status: 'running',
          startedAt: latestMutable.lastGateAt,
          createdAt: latestMutable.lastGateAt,
        },
      ];
    }
  }

  attachWavesToRounds({
    stage,
    rounds: mutableRounds,
    spans: stageSpans,
    invocations,
    activeInvocations,
    isSpanLive,
  });

  const activeInvocation: Stage4InvocationSummary | undefined =
    activeInvocations[activeInvocations.length - 1];
  const activeResolvers = activeInvocations.filter((inv) => inv.role === 'resolver');
  const latestActiveResolver = activeResolvers[activeResolvers.length - 1];
  const activeTs = latestActiveResolver
    ? (latestActiveResolver.startedAt ?? latestActiveResolver.createdAt)
    : undefined;
  if (
    latestActiveResolver
    && activeTs !== undefined
    && latestMutable
    && activeTs >= latestMutable.startedAt
    && (!latestMutable.resolver || activeTs >= latestMutable.resolver.createdAt)
  ) {
    latestMutable.resolver = latestActiveResolver;
    if (!latestMutable.wave) {
      latestMutable.resolverAttempts += activeResolvers.length;
    }
  }

  if (stage === 5) {
    attachStage5WorkPackages(mutableRounds, stageSpans, invocations, activeInvocations);
  }

  const roundSpanKind = stage === 4 ? 'stage4-round' : 'stage5-round';
  const roundSpans = stageSpans.filter((sp) => sp.kind === roundSpanKind);
  const rounds: Stage4RoundView[] = [];
  const primaryRounds: Stage4RoundView[] = [];
  const primaryRoundSpans: (InternalConvergenceSpan | undefined)[] = [];
  for (let idx = 0; idx < mutableRounds.length; idx += 1) {
    const r = mutableRounds[idx]!;
    const findingCount = r.gates.reduce((sum, g) => sum + g.findingCount, 0);
    const prevFindings = idx > 0 ? rounds[idx - 1]!.findingCount : undefined;
    const findingsDelta = prevFindings !== undefined ? findingCount - prevFindings : undefined;
    const coveringSpan = findCoveringRoundSpan(r, primaryScope, roundSpans);
    const effectiveSessionId = r.sessionId ?? coveringSpan?.sessionId ?? r.resolver?.sessionId;
    const sessionMatch = matchRoundSession(effectiveSessionId, r.startedAt, options.sessions);
    const spanMs = Math.max(0, Date.parse(r.lastGateAt) - Date.parse(r.startedAt));
    const verifyDurationMs = r.verifyDurationMs > 0 ? r.verifyDurationMs : spanMs;

    const roundView: Stage4RoundView = {
      round: idx + 1,
      scopeId: r.scopeId,
      treeOid: r.treeOid,
      startedAt: r.startedAt,
      passed: r.gates.every((g) => g.passed),
      findingCount,
      gates: r.gates,
      ...(r.resolver !== undefined ? { resolver: r.resolver } : {}),
      ...(!r.wave && r.resolverAttempts > 1 ? { resolverAttempts: r.resolverAttempts } : {}),
      ...(r.wave !== undefined ? { wave: r.wave } : {}),
      ...(r.workPackageBatches !== undefined ? { workPackageBatches: r.workPackageBatches } : {}),
      ...(sessionMatch.sessionId !== undefined ? { sessionId: sessionMatch.sessionId } : {}),
      ...(sessionMatch.sessionIndex !== undefined ? { sessionIndex: sessionMatch.sessionIndex } : {}),
      verifyDurationMs,
      ...(findingsDelta !== undefined ? { findingsDelta } : {}),
    };
    rounds.push(roundView);
    if (roundView.scopeId === primaryScope) {
      primaryRounds.push(roundView);
      primaryRoundSpans.push(coveringSpan);
    }
  }

  const currentRound = primaryRounds.length;
  const currentSessionRound = computeCurrentSessionRound({
    primaryRounds,
    primaryRoundSpans,
    roundSpans,
    activeSessionId: options.activeSessionId,
    sessions: options.sessions,
    lockAcquiredAt,
    runStatus: options.runStatus,
  });

  const latestGates = buildLatestGates(mutableRounds);
  const totalCostUsd =
    Math.round(invocations.reduce((sum, inv) => sum + (inv.costUsd ?? 0), 0) * 1_000_000) / 1_000_000;
  const totalDurationMs = invocations.reduce((sum, inv) => sum + (inv.durationMs ?? 0), 0);

  const allTimestamps = [
    ...gateEntries.map((g) => g.status.createdAt),
    ...invocations.map((i) => i.createdAt),
    ...invocations.map((i) => i.startedAt ?? ''),
    ...activeInvocations.map((i) => i.startedAt ?? i.createdAt),
    ...stageSpans.map((sp) => sp.startedAt),
    ...stageSpans.map((sp) => sp.endedAt ?? ''),
  ].filter((t) => t.length > 0 && Number.isFinite(Date.parse(t)));

  let startedAt: string | undefined;
  let updatedAt: string | undefined;
  if (allTimestamps.length > 0) {
    allTimestamps.sort();
    startedAt = allTimestamps[0];
    updatedAt = allTimestamps[allTimestamps.length - 1];
  }

  const nowMs = (options.now ?? (() => Date.now()))();
  const nowIso = new Date(nowMs).toISOString();
  const effectiveEndAt =
    options.runStatus === 'running' && options.currentStage === stage && startedAt !== undefined
      ? (updatedAt !== undefined && Date.parse(updatedAt) > nowMs ? updatedAt : nowIso)
      : updatedAt;

  const calendarElapsedMs =
    startedAt && effectiveEndAt
      ? Math.max(0, Date.parse(effectiveEndAt) - Date.parse(startedAt))
      : 0;
  const activeElapsedMs = computeActiveElapsedMs({
    startedAt,
    updatedAt: effectiveEndAt,
    runStatus: options.runStatus,
    sessions: options.sessions,
    gates: gateEntries,
    invocations,
    activeInvocations,
  });

  const status = resolveConvergenceStatus({
    stage,
    currentStage: options.currentStage,
    runStatus: options.runStatus,
    safePointNames,
    rounds,
    latestGates,
    activeInvocations,
  });

  const auditShardLabelsByInvocationId = new Map(
    stageSpans.flatMap((span) => {
      if (span.kind !== 'stage5-audit-shard' || !span.invocationId) return [];
      const meta = span.meta ?? {};
      const shardId = asOptionalString(meta['shardId']);
      if (!shardId) return [];
      const discoveryPass = asOptionalNumber(meta['discoveryPass']);
      const auditAttempt = asOptionalNumber(meta['attempt']);
      const contextLabel = [
        asOptionalString(meta['scopeLabel']),
        shardId,
        discoveryPass !== undefined ? `pass ${discoveryPass}` : undefined,
        auditAttempt !== undefined ? `audit attempt ${auditAttempt}` : undefined,
      ]
        .filter((part): part is string => part !== undefined)
        .join(' · ');
      return [[span.invocationId, contextLabel] as const];
    }),
  );
  const withAuditShardLabel = (inv: Stage4InvocationSummary): Stage4InvocationSummary => {
    const contextLabel = inv.id ? auditShardLabelsByInvocationId.get(inv.id) : undefined;
    return contextLabel ? { ...inv, contextLabel } : inv;
  };
  const finalizationInvocations: Stage4InvocationSummary[] = [
    ...invocations.filter((inv) => inv.role !== 'resolver'),
    ...activeInvocations.filter((inv) => inv.role !== 'resolver'),
  ].map(withAuditShardLabel);

  const substeps = buildConvergenceSubsteps({
    stage,
    status,
    runStatus: options.runStatus,
    safePointNames,
    rounds,
    latestGates,
    invocations,
    activeInvocations,
    openObligations,
  });

  return {
    status,
    currentRound,
    ...(options.maxConvergenceRounds !== undefined ? { maxRounds: options.maxConvergenceRounds } : {}),
    totalCostUsd,
    totalDurationMs,
    elapsedMs: activeElapsedMs,
    activeElapsedMs,
    calendarElapsedMs,
    currentSessionRound,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    latestGates,
    rounds,
    ...(activeInvocation !== undefined ? { activeInvocation } : {}),
    activeInvocations,
    openObligations,
    substeps,
    finalizationInvocations,
  };
}

/**
 * Reconcile BOTH live Stage 4 (`snapshot.stage4`) and Stage 5 (`snapshot.stage5`)
 * telemetry from `run.db` onto a `ProgressSnapshot`.
 */
export async function reconcileConvergenceSnapshots(
  snapshot: ProgressSnapshot,
  options: ReconcileConvergenceOptions,
): Promise<ProgressSnapshot> {
  if (snapshot.runId === 'waiting' || snapshot.runId === 'plan-preview') {
    return snapshot;
  }

  const dbPath = options.dbPath ?? join(resolve(options.stateDir), 'run.db');
  const runStatus: RunProcessStatus = snapshot.runStatus ?? 'running';
  const activeSafePoints = snapshot.safePoints.filter((sp) => sp.activeLine !== false);
  const shared = {
    stateDir: options.stateDir,
    dbPath,
    currentStage: snapshot.currentStage,
    runStatus,
    safePoints: activeSafePoints,
    maxConvergenceRounds: options.maxConvergenceRounds,
    lockAcquiredAt: options.lockAcquiredAt,
    lockPid: options.lockPid,
    activeSessionId: options.activeSessionId,
    sessions: options.sessions ?? snapshot.sessions,
    hostname: options.hostname,
    isPidAlive: options.isPidAlive,
    now: options.now,
  };

  const [stage4, stage5] = await Promise.all([
    loadConvergenceProgress({ ...shared, stage: 4 }),
    loadConvergenceProgress({ ...shared, stage: 5 }),
  ]);

  if (!stage4 && !stage5) return snapshot;

  let updatedAt = snapshot.updatedAt;
  for (const view of [stage4, stage5]) {
    if (view?.updatedAt && Date.parse(view.updatedAt) > Date.parse(updatedAt)) {
      updatedAt = view.updatedAt;
    }
  }
  const computedWall = Date.parse(updatedAt) - Date.parse(snapshot.startedAt);
  const wallTimeMs =
    snapshot.activeWallTimeMs !== undefined && snapshot.activeWallTimeMs > 0
      ? snapshot.activeWallTimeMs
      : Number.isFinite(computedWall)
        ? Math.max(snapshot.wallTimeMs, computedWall)
        : snapshot.wallTimeMs;

  const currentStage = stage5
    ? Math.max(snapshot.currentStage, 5)
    : stage4
      ? Math.max(snapshot.currentStage, 4)
      : snapshot.currentStage;
  const stageLabel =
    stage5 && snapshot.currentStage < 5
      ? STAGE5_LABEL
      : stage4 && snapshot.currentStage < 4
        ? STAGE4_LABEL
        : snapshot.stageLabel;

  const activeConvergenceCount =
    (stage4?.activeInvocations.length ?? 0) + (stage5?.activeInvocations.length ?? 0);
  const activeWorkers =
    runStatus === 'running'
      ? Math.max(snapshot.activeWorkers, activeConvergenceCount)
      : snapshot.activeWorkers;

  return {
    ...snapshot,
    currentStage,
    stageLabel,
    activeWorkers,
    updatedAt,
    wallTimeMs,
    ...(stage4 !== undefined ? { stage4 } : {}),
    ...(stage5 !== undefined ? { stage5 } : {}),
  };
}
