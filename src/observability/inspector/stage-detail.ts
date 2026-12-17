/**
 * Read-only inspection loaders for invocation, safe-point, stage, and session
 * entities, plus the unified `loadEntityInspection` dispatcher.
 *
 * @module observability/inspector/stage-detail
 */

import { hostname as osHostname } from "node:os";
import { join, resolve } from "node:path";
import type { GateResult, SafePointRecord, UnitCertificate } from "../../spec/contracts.js";
import { fileExists } from "../../util/fs.js";
import { evaluateRunAssurance, type RunAssuranceEvaluation } from "../../verification/index.js";
import {
  RunLedger,
  type ActivitySpanRow,
  type InvocationLedgerRow,
  type RunSessionRow,
} from "../../workspace/run-ledger.js";
import { inspectRunLock, isPidAlive } from "../../workspace/run-lock.js";
import { gateBelongsToStage } from "../gate-attribution.js";
import { rethrowInspectionLedgerError } from "../ledger-availability.js";
import {
  parseStageNumber,
  readAgentMetaById,
  readRecentAgentMetaFiles,
  type AgentMetaLivenessContext,
} from "./agent-output.js";
import {
  loadRecentMigrationLogs,
  loadStageArtifacts,
} from "./artifacts.js";
import {
  buildChronologicalTrace,
  mapLedgerGate,
  resolveActiveSessionIdFromLedger,
  resolveInvocationsWithLogs,
  selectAndReadInvocationTail,
} from "./invocations.js";
import {
  STAGE_TITLES,
  type EntityInspectionOptions,
  type EntityInspectionPayload,
  type InspectionEntityKind,
  type NodeGateDetail,
} from "./types.js";
import { inspectUnitOrTaskEntity } from "./unit-task-detail.js";

export async function loadEntityInspection(
  stateDir: string,
  kind: InspectionEntityKind,
  id: string,
  opts: EntityInspectionOptions = {},
): Promise<EntityInspectionPayload> {
  const resolvedDir = resolve(stateDir);
  const agentsDir = join(resolvedDir, "logs", "agents");
  const dbPath = join(resolvedDir, "run.db");
  const includePrior = opts.includePriorGenerations ?? true;

  if (kind === "unit" || kind === "task") {
    return inspectUnitOrTaskEntity(resolvedDir, dbPath, kind, id, includePrior, opts);
  }

  const lock = await inspectRunLock(join(resolvedDir, "run.lock"), {
    hostname: opts.hostname,
    isPidAlive: opts.isPidAlive,
  });

  if (kind === 'invocation') {
    let dbRow: InvocationLedgerRow | undefined;
    let currentGeneration: number | undefined;
    let activeSessionId: string | undefined;
    let spans: ActivitySpanRow[] = [];
    const allCompletedIds = new Set<string>();

    if (await fileExists(dbPath)) {
      let ledger: RunLedger | undefined;
      try {
        ledger = new RunLedger(dbPath, { readOnly: true });
        currentGeneration = ledger.getRunMeta()?.generation;
        activeSessionId = resolveActiveSessionIdFromLedger(
          ledger.listSessions(),
          lock,
          opts.hostname ?? osHostname(),
          opts.isPidAlive ?? isPidAlive,
        );
        const allInv = ledger.listInvocations();
        for (const inv of allInv) {
          if (!inv.pending) allCompletedIds.add(inv.id);
          if (inv.id === id) dbRow = inv;
        }
        spans = ledger.listSpans().filter((s) => s.invocationId === id);
      } catch (error) {
        rethrowInspectionLedgerError(dbPath, error);
      } finally {
        ledger?.close();
      }
    }

    const directMeta = await readAgentMetaById(agentsDir, id);
    const livenessCtx: AgentMetaLivenessContext = {
      lock,
      ...(activeSessionId !== undefined ? { activeSessionId } : {}),
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      completedIds: allCompletedIds,
      ...(opts.hostname !== undefined ? { localHostname: opts.hostname } : {}),
      ...(opts.isPidAlive !== undefined ? { isPidAlive: opts.isPidAlive } : {}),
    };

    const { invocations, logPathById } = await resolveInvocationsWithLogs({
      agentsDir,
      dbInvocations: dbRow ? [dbRow] : [],
      recentMeta: directMeta ? [directMeta] : [],
      filterMeta: (m) => m.id === id,
      livenessCtx,
    });
    const output = await selectAndReadInvocationTail(invocations, logPathById, id);
    const chosen = invocations[0];
    const logTokens = [id, chosen?.taskId, chosen?.unitId].filter((v): v is string => Boolean(v));
    const logs = logTokens.length > 0 ? await loadRecentMigrationLogs(resolvedDir, 60, logTokens) : [];
    const trace = buildChronologicalTrace({ invocations, attempts: [], gates: [], spans });

    return {
      kind: 'invocation',
      id,
      title: chosen ? `${chosen.role} · ${chosen.stage}` : `Invocation ${id}`,
      ...(chosen?.model ? { subtitle: chosen.model } : {}),
      ...(chosen?.status !== undefined ? { status: chosen.status } : {}),
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      ...(chosen
        ? {
            summary: {
              role: chosen.role,
              stage: chosen.stage,
              model: chosen.model,
              attempt: chosen.attempt,
              durationMs: chosen.durationMs,
              usageStatus: chosen.status === 'running' ? 'pending' : chosen.usageStatus ?? 'unknown',
              requestedModel: chosen.requestedModel,
              meteredModels: Object.keys(chosen.usageByModel ?? {}),
              costUsd: chosen.costUsd,
              inputTokens: chosen.inputTokens,
              cachedTokens: chosen.cachedTokens,
              cacheWriteTokens: chosen.cacheWriteTokens,
              outputTokens: chosen.outputTokens,
              ...(chosen.taskId !== undefined ? { taskId: chosen.taskId } : {}),
              ...(chosen.unitId !== undefined ? { unitId: chosen.unitId } : {}),
              ...(chosen.sessionId !== undefined ? { sessionId: chosen.sessionId } : {}),
              ...(chosen.generation !== undefined ? { generation: chosen.generation } : {}),
              ...(chosen.error !== undefined ? { error: chosen.error } : {}),
            },
          }
        : {}),
      invocations,
      ...(output.selectedInvocationId !== undefined ? { selectedInvocationId: output.selectedInvocationId } : {}),
      outputFormatted: output.outputFormatted,
      outputRaw: output.outputRaw,
      outputTruncated: output.outputTruncated,
      attempts: [],
      gates: [],
      spans,
      trace,
      logs,
    };
  }

  if (kind === 'safe-point') {
    let safePoint: SafePointRecord | undefined;
    let currentGeneration: number | undefined;
    let gates: NodeGateDetail[] = [];

    if (await fileExists(dbPath)) {
      let ledger: RunLedger | undefined;
      try {
        ledger = new RunLedger(dbPath, { readOnly: true });
        currentGeneration = ledger.getRunMeta()?.generation;
        safePoint = ledger.getSafePoint(id);
        if (safePoint) {
          const spTree = safePoint.treeOid;
          gates = ledger
            .listGateResults()
            .filter((g) => g.treeOid === spTree)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, 30)
            .map(mapLedgerGate);
        }
      } catch (error) {
        rethrowInspectionLedgerError(dbPath, error);
      } finally {
        ledger?.close();
      }
    }

    const certifiedCount = safePoint?.unitCerts.filter((c) => c.status === 'certified').length ?? 0;
    const provisionalCount = safePoint?.unitCerts.filter((c) => c.status === 'provisional').length ?? 0;
    const trace = buildChronologicalTrace({ invocations: [], attempts: [], gates, spans: [] });

    return {
      kind: 'safe-point',
      id,
      title: `Safe Point: ${id}`,
      ...(safePoint ? { subtitle: `${safePoint.kind} · gen ${safePoint.generation}` } : {}),
      ...(safePoint ? { status: safePoint.kind } : {}),
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      ...(safePoint
        ? {
            summary: {
              name: safePoint.name,
              kind: safePoint.kind,
              generation: safePoint.generation,
              commitOid: safePoint.commitOid,
              treeOid: safePoint.treeOid,
              createdAt: safePoint.createdAt,
              unitCertCount: safePoint.unitCerts.length,
              certifiedUnits: certifiedCount,
              provisionalUnits: provisionalCount,
            },
          }
        : {}),
      invocations: [],
      outputFormatted: '',
      outputRaw: '',
      outputTruncated: false,
      attempts: [],
      gates,
      spans: [],
      trace,
      logs: await loadRecentMigrationLogs(resolvedDir, 40, [id]),
      ...(safePoint !== undefined ? { safePoint } : {}),
    };
  }

  if (kind === 'stage') {
    const stageNum = parseStageNumber(id);
    const recentMeta = await readRecentAgentMetaFiles(agentsDir);
    let dbInvocations: InvocationLedgerRow[] = [];
    let gates: NodeGateDetail[] = [];
    let spans: ActivitySpanRow[] = [];
    let currentGeneration: number | undefined;
    let activeSessionId: string | undefined;
    let stage5Assurance: RunAssuranceEvaluation | undefined;
    const allCompletedIds = new Set<string>();

    if (await fileExists(dbPath)) {
      let ledger: RunLedger | undefined;
      try {
        ledger = new RunLedger(dbPath, { readOnly: true });
        currentGeneration = ledger.getRunMeta()?.generation;
        activeSessionId = resolveActiveSessionIdFromLedger(
          ledger.listSessions(),
          lock,
          opts.hostname ?? osHostname(),
          opts.isPidAlive ?? isPidAlive,
        );
        const genOk = (g: number): boolean => includePrior || currentGeneration === undefined || g === currentGeneration;
        const allInv = ledger.listInvocations();
        for (const inv of allInv) if (!inv.pending) allCompletedIds.add(inv.id);
        dbInvocations = allInv.filter((inv) => inv.stage === stageNum && genOk(inv.generation));
        const allLedgerGates = ledger.listGateResults();
        gates = allLedgerGates
          .filter((g) => genOk(g.generation) && gateBelongsToStage(g, stageNum))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 50)
          .map(mapLedgerGate);
        spans = ledger.listSpans({ stage: stageNum }).filter((s) => genOk(s.generation));
        if (stageNum === 5 && currentGeneration !== undefined) {
          const safePoints = ledger.listSafePoints();
          const finalSp =
            safePoints.find((sp) => sp.name === 'final')
            ?? safePoints.find((sp) => sp.name === 'verified')
            ?? safePoints[safePoints.length - 1];
          const unitCertificates: UnitCertificate[] = ledger
            .listUnits()
            .map((u) => u.cert)
            .filter((c): c is UnitCertificate => c !== undefined);
          const genGates: GateResult[] = allLedgerGates
            .filter((g) => g.generation === currentGeneration)
            .map((row) => ({
              gateName: row.gateName,
              tier: 3,
              passed: row.passed,
              treeOid: row.treeOid,
              durationMs: row.durationMs,
              findings: row.findings,
              ...(row.evidence !== undefined ? { evidence: row.evidence } : {}),
              ...(row.deferred ? { deferred: true } : {}),
              ...(row.deferralReason !== undefined ? { deferralReason: row.deferralReason } : {}),
            }));
          stage5Assurance = evaluateRunAssurance({
            finalTreeOid: finalSp?.treeOid ?? '',
            gateResults: genGates,
            obligations: ledger.listObligations(),
            unitCertificates,
            safePoints,
          });
        }
      } catch (error) {
        rethrowInspectionLedgerError(dbPath, error);
      } finally {
        ledger?.close();
      }
    }

    const livenessCtx: AgentMetaLivenessContext = {
      lock,
      ...(activeSessionId !== undefined ? { activeSessionId } : {}),
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      completedIds: allCompletedIds,
      ...(opts.hostname !== undefined ? { localHostname: opts.hostname } : {}),
      ...(opts.isPidAlive !== undefined ? { isPidAlive: opts.isPidAlive } : {}),
    };

    const [{ invocations, logPathById }, artifacts, logs] = await Promise.all([
      resolveInvocationsWithLogs({
        agentsDir,
        dbInvocations,
        recentMeta,
        filterMeta: (m) =>
          parseStageNumber(m.stage) === stageNum
          && (includePrior || currentGeneration === undefined || m.generation === undefined || m.generation === currentGeneration),
        livenessCtx,
      }),
      loadStageArtifacts(resolvedDir, stageNum),
      loadRecentMigrationLogs(resolvedDir, 100, { stage: stageNum }),
    ]);

    const output = await selectAndReadInvocationTail(invocations, logPathById, opts.invocationId);
    const trace = buildChronologicalTrace({ invocations, attempts: [], gates, spans });
    const costUsd = Math.round(invocations.reduce((s, i) => s + i.costUsd, 0) * 1_000_000) / 1_000_000;
    const computeMs = invocations.reduce((s, i) => s + (i.durationMs ?? 0), 0);
    const gateMs = gates.reduce((s, g) => s + (g.durationMs ?? 0), 0);

    return {
      kind: 'stage',
      id: String(stageNum),
      title: STAGE_TITLES[stageNum] ?? `Stage ${stageNum}`,
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      summary: {
        stage: stageNum,
        invocations: invocations.length,
        activeInvocations: invocations.filter((i) => i.status === 'running').length,
        costUsd,
        computeMs,
        gateMs,
        gates: gates.length,
        spans: spans.length,
        ...(stage5Assurance !== undefined
          ? {
              assuranceLevel: stage5Assurance.level,
              obligationClosed: stage5Assurance.closure.closed,
              openObligations: stage5Assurance.closure.open,
              mismatchedObligations: stage5Assurance.closure.mismatchedTreeIds.length,
            }
          : {}),
      },
      invocations,
      ...(output.selectedInvocationId !== undefined ? { selectedInvocationId: output.selectedInvocationId } : {}),
      outputFormatted: output.outputFormatted,
      outputRaw: output.outputRaw,
      outputTruncated: output.outputTruncated,
      attempts: [],
      gates,
      spans,
      trace,
      logs,
      artifacts,
    };
  }

  // kind === 'session'
  const recentMeta = await readRecentAgentMetaFiles(agentsDir);
  let session: RunSessionRow | undefined;
  let currentGeneration: number | undefined;
  let activeSessionId: string | undefined;
  let dbInvocations: InvocationLedgerRow[] = [];
  let gates: NodeGateDetail[] = [];
  let spans: ActivitySpanRow[] = [];
  const allCompletedIds = new Set<string>();

  if (await fileExists(dbPath)) {
    let ledger: RunLedger | undefined;
    try {
      ledger = new RunLedger(dbPath, { readOnly: true });
      currentGeneration = ledger.getRunMeta()?.generation;
      const sessions = ledger.listSessions();
      activeSessionId = resolveActiveSessionIdFromLedger(
        sessions,
        lock,
        opts.hostname ?? osHostname(),
        opts.isPidAlive ?? isPidAlive,
      );
      session = sessions.find((s) => s.sessionId === id);

      const allInv = ledger.listInvocations();
      for (const inv of allInv) if (!inv.pending) allCompletedIds.add(inv.id);

      const sessionStart = session?.startedAt;
      const sessionEnd = session?.endedAt ?? (session?.exitStatus === 'running' ? undefined : session?.lastHeartbeatAt);
      const inWindow = (ts: string): boolean => {
        if (!sessionStart) return false;
        if (ts < sessionStart) return false;
        if (sessionEnd && ts > sessionEnd) return false;
        return true;
      };

      dbInvocations = allInv.filter(
        (inv) => inv.sessionId === id || (inv.sessionId === undefined && inWindow(inv.createdAt)),
      );
      gates = ledger
        .listGateResults()
        .filter((g) => g.sessionId === id || (g.sessionId === undefined && inWindow(g.createdAt)))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 50)
        .map(mapLedgerGate);
      spans = ledger.listSpans({ sessionId: id });
    } catch (error) {
      rethrowInspectionLedgerError(dbPath, error);
    } finally {
      ledger?.close();
    }
  }

  const livenessCtx: AgentMetaLivenessContext = {
    lock,
    ...(activeSessionId !== undefined ? { activeSessionId } : {}),
    ...(currentGeneration !== undefined ? { currentGeneration } : {}),
    completedIds: allCompletedIds,
    ...(opts.hostname !== undefined ? { localHostname: opts.hostname } : {}),
    ...(opts.isPidAlive !== undefined ? { isPidAlive: opts.isPidAlive } : {}),
  };

  const { invocations, logPathById } = await resolveInvocationsWithLogs({
    agentsDir,
    dbInvocations,
    recentMeta,
    filterMeta: (m) => m.sessionId === id,
    livenessCtx,
  });
  const output = await selectAndReadInvocationTail(invocations, logPathById, opts.invocationId);
  const trace = buildChronologicalTrace({ invocations, attempts: [], gates, spans });

  const allLogs = await loadRecentMigrationLogs(resolvedDir, 400);
  const sessionLogs = session
    ? allLogs
        .filter((l) => {
          if (!l.timestamp) return false;
          if (l.timestamp < session.startedAt) return false;
          const end = session.endedAt ?? (session.exitStatus === 'running' ? undefined : session.lastHeartbeatAt);
          if (end && l.timestamp > end) return false;
          return true;
        })
        .slice(-100)
    : [];

  const durationMs = session
    ? Math.max(
        0,
        Date.parse(session.endedAt ?? (session.sessionId === activeSessionId ? new Date().toISOString() : session.lastHeartbeatAt))
          - Date.parse(session.startedAt),
      )
    : 0;

  return {
    kind: 'session',
    id,
    title: session ? `Session ${session.command} (PID ${session.pid})` : `Session ${id}`,
    ...(session?.exitReason !== undefined ? { subtitle: session.exitReason } : {}),
    ...(session !== undefined ? { status: session.sessionId === activeSessionId ? 'running' : session.exitStatus === 'running' ? 'crashed' : session.exitStatus } : {}),
    ...(currentGeneration !== undefined ? { currentGeneration } : {}),
    ...(session
      ? {
          summary: {
            sessionId: session.sessionId,
            generation: session.generation,
            pid: session.pid,
            hostname: session.hostname,
            command: session.command,
            ...(session.fromSafePoint !== undefined ? { fromSafePoint: session.fromSafePoint } : {}),
            startedAt: session.startedAt,
            lastHeartbeatAt: session.lastHeartbeatAt,
            ...(session.endedAt !== undefined ? { endedAt: session.endedAt } : {}),
            durationMs,
            exitStatus: session.sessionId === activeSessionId ? 'running' : session.exitStatus === 'running' ? 'crashed' : session.exitStatus,
            ...(session.exitReason !== undefined ? { exitReason: session.exitReason } : {}),
            mergeWaitMs: session.mergeWaitMs,
            rebaseRetries: session.rebaseRetries,
            discardedCandidates: session.discardedCandidates,
            invocations: invocations.length,
            costUsd: Math.round(invocations.reduce((s, i) => s + i.costUsd, 0) * 1_000_000) / 1_000_000,
          },
        }
      : {}),
    invocations,
    ...(output.selectedInvocationId !== undefined ? { selectedInvocationId: output.selectedInvocationId } : {}),
    outputFormatted: output.outputFormatted,
    outputRaw: output.outputRaw,
    outputTruncated: output.outputTruncated,
    attempts: [],
    gates,
    spans,
    trace,
    logs: sessionLogs,
    ...(session !== undefined ? { session } : {}),
  };
}
