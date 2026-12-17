/**
 * Read-only inspection loaders for compilation-unit and task entities.
 *
 * @module observability/inspector/unit-task-detail
 */

import { hostname as osHostname } from "node:os";
import { join, resolve } from "node:path";
import type { FrozenPlan, ObligationRecord } from "../../spec/contracts.js";
import { fileExists, readJson } from "../../util/fs.js";
import { evaluateObligationClosure } from "../../verification/index.js";
import {
  RunLedger,
  type ActivitySpanRow,
  type InvocationLedgerRow,
} from "../../workspace/run-ledger.js";
import { inspectRunLock, isPidAlive } from "../../workspace/run-lock.js";
import { disambiguateUnitTaskLabels } from "../graph-layout.js";
import { rethrowInspectionLedgerError } from "../ledger-availability.js";
import {
  latestIntegrationInvocationAt,
  resolveLifecycleStatus,
  unitEnteredGateAfterIntegration,
} from "../lifecycle.js";
import {
  readRecentAgentMetaFiles,
  type AgentMetaLivenessContext,
} from "./agent-output.js";
import {
  computeUnitBreakdown,
  loadNodePlanMetadata,
  loadRecentMigrationLogs,
  readTrustedProgressSnapshot,
} from "./artifacts.js";
import {
  buildChronologicalTrace,
  mapLedgerAttempt,
  mapLedgerGate,
  resolveActiveSessionIdFromLedger,
  resolveInvocationsWithLogs,
  selectAndReadInvocationTail,
} from "./invocations.js";
import type {
  EntityInspectionOptions,
  EntityInspectionPayload,
  EntityInspectionTaskItem,
  NodeAttemptDetail,
  NodeDetailPayload,
  NodeGateDetail,
} from "./types.js";

export async function loadNodeDetail(
  stateDir: string,
  mode: 'tasks' | 'units',
  nodeId: string,
  requestedInvocationId?: string,
  options?: { readonly includePriorGenerations?: boolean; readonly hostname?: string; readonly isPidAlive?: (pid: number) => boolean },
): Promise<NodeDetailPayload> {
  const resolvedDir = resolve(stateDir);
  const agentsDir = join(resolvedDir, 'logs', 'agents');
  const dbPath = join(resolvedDir, 'run.db');
  const includePrior = options?.includePriorGenerations ?? true;

  const [{ plan, unitTaskIds }, lock, recentMeta] = await Promise.all([
    loadNodePlanMetadata(resolvedDir, mode, nodeId),
    inspectRunLock(join(resolvedDir, 'run.lock'), {
      hostname: options?.hostname,
      isPidAlive: options?.isPidAlive,
    }),
    readRecentAgentMetaFiles(agentsDir),
  ]);

  let dbInvocations: InvocationLedgerRow[] = [];
  let attempts: NodeAttemptDetail[] = [];
  let gates: NodeGateDetail[] = [];
  let spans: ActivitySpanRow[] = [];
  let currentGeneration: number | undefined;
  let activeSessionId: string | undefined;
  const allCompletedIds = new Set<string>();

  if (await fileExists(dbPath)) {
    let ledger: RunLedger | undefined;
    try {
      ledger = new RunLedger(dbPath, { readOnly: true });
      const meta = ledger.getRunMeta();
      currentGeneration = meta?.generation;
      const sessions = ledger.listSessions();
      activeSessionId = resolveActiveSessionIdFromLedger(
        sessions,
        lock,
        options?.hostname ?? osHostname(),
        options?.isPidAlive ?? isPidAlive,
      );

      const allInv = ledger.listInvocations();
      for (const inv of allInv) if (!inv.pending) allCompletedIds.add(inv.id);

      const genOk = (g: number): boolean => includePrior || currentGeneration === undefined || g === currentGeneration;

      dbInvocations = allInv.filter(
        (inv) =>
          genOk(inv.generation)
          && (mode === 'tasks' ? inv.taskId === nodeId : inv.unitId === nodeId),
      );

      const taskIds = unitTaskIds.length > 0 ? unitTaskIds : mode === 'tasks' ? [nodeId] : [];
      const taskIdSet = new Set(taskIds);
      if (taskIds.length > 0) {
        const rawAttempts =
          taskIds.length === 1
            ? ledger.listAttempts(taskIds[0]!)
            : ledger.listAttempts().filter((a) => taskIdSet.has(a.taskId));
        attempts = rawAttempts
          .filter((a) => genOk(a.generation))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 25)
          .map(mapLedgerAttempt);
      }

      const scopeIds = new Set([nodeId, ...taskIds]);
      gates = ledger
        .listGateResults()
        .filter((g) => genOk(g.generation) && scopeIds.has(g.scopeId))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 30)
        .map(mapLedgerGate);

      spans = ledger
        .listSpans(mode === 'tasks' ? { taskId: nodeId } : { unitId: nodeId })
        .filter((s) => genOk(s.generation));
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
    ...(options?.hostname !== undefined ? { localHostname: options.hostname } : {}),
    ...(options?.isPidAlive !== undefined ? { isPidAlive: options.isPidAlive } : {}),
  };

  const { invocations, logPathById } = await resolveInvocationsWithLogs({
    agentsDir,
    dbInvocations,
    recentMeta,
    filterMeta: (meta) => {
      if (!includePrior && currentGeneration !== undefined && typeof meta.generation === 'number' && meta.generation !== currentGeneration) {
        return false;
      }
      return mode === 'tasks' ? meta.taskId === nodeId : meta.unitId === nodeId;
    },
    livenessCtx,
  });

  const output = await selectAndReadInvocationTail(invocations, logPathById, requestedInvocationId);
  const matchTokens = mode === 'tasks' ? [nodeId] : [nodeId, ...unitTaskIds];
  const logs = await loadRecentMigrationLogs(resolvedDir, 80, matchTokens);
  const trace = buildChronologicalTrace({ invocations, attempts, gates, spans });

  return {
    mode,
    nodeId,
    ...(plan !== undefined ? { plan } : {}),
    invocations,
    ...(output.selectedInvocationId !== undefined ? { selectedInvocationId: output.selectedInvocationId } : {}),
    outputFormatted: output.outputFormatted,
    outputRaw: output.outputRaw,
    outputTruncated: output.outputTruncated,
    attempts,
    gates,
    logs,
    trace,
  };
}


export async function inspectUnitOrTaskEntity(
  resolvedDir: string,
  dbPath: string,
  kind: "unit" | "task",
  id: string,
  includePrior: boolean,
  opts: EntityInspectionOptions,
): Promise<EntityInspectionPayload> {
    const mode = kind === 'unit' ? 'units' : 'tasks';
    const detail = await loadNodeDetail(resolvedDir, mode, id, opts.invocationId, {
      includePriorGenerations: includePrior,
      hostname: opts.hostname,
      isPidAlive: opts.isPidAlive,
    });

    let currentGeneration: number | undefined;
    let spans: ActivitySpanRow[] = [];
    let obligations: ObligationRecord[] | undefined;
    let tasks: EntityInspectionTaskItem[] | undefined;
    let status: string | undefined;
    let summary: Record<string, unknown> | undefined;

    const loadUnitPlan = async () => {
      const frozenPath = join(resolvedDir, 'plan', 'frozen-plan.json');
      const planTasksById = new Map<string, FrozenPlan['tasks'][number]>();
      let unitName = id;
      if (await fileExists(frozenPath)) {
        try {
          const fp = await readJson<FrozenPlan>(frozenPath);
          const fpUnit = fp.units.find((u) => u.id === id);
          if (fpUnit?.name) unitName = fpUnit.name;
          for (const t of fp.tasks) planTasksById.set(t.id, t);
        } catch {
          // Ignore unreadable plan
        }
      }
      return { planTasksById, unitName };
    };

    if (await fileExists(dbPath)) {
      let ledger: RunLedger | undefined;
      try {
        ledger = new RunLedger(dbPath, { readOnly: true });
        const runMeta = ledger.getRunMeta();
        currentGeneration = runMeta?.generation;
        const genOk = (g: number): boolean => includePrior || currentGeneration === undefined || g === currentGeneration;
        spans = ledger
          .listSpans(kind === 'task' ? { taskId: id } : { unitId: id })
          .filter((s) => genOk(s.generation));

        if (kind === 'unit') {
          const unitRow = ledger.getUnit(id);
          status = unitRow?.cert?.status ?? unitRow?.status;
          obligations = ledger.listObligations({ unitId: id });
          const unitTasks = ledger.listTasks({ unitId: id });
          const { planTasksById, unitName } = await loadUnitPlan();

          const unitPublished = status === 'certified' || status === 'provisional';
          const progressJson = unitPublished
            ? undefined
            : await readTrustedProgressSnapshot(resolvedDir, runMeta, currentGeneration);
          const progressIntegratedTaskIds = new Set<string>();
          for (const pt of progressJson?.tasks ?? []) {
            if (pt.status === 'integrated') {
              progressIntegratedTaskIds.add(pt.taskId);
            }
          }

          const disambiguatedNames = disambiguateUnitTaskLabels(
            unitTasks.map((t) => {
              const pt = planTasksById.get(t.taskId);
              const ownedPaths = pt?.ownedPaths && pt.ownedPaths.length > 0 ? pt.ownedPaths : t.ownedPaths;
              return {
                taskId: t.taskId,
                name: pt?.name ?? t.taskId,
                ...(ownedPaths.length > 0 ? { ownedPaths } : {}),
              };
            }),
            unitName,
          );
          tasks = unitTasks.map((t) => {
            const isWipIntegrated =
              t.status === 'pending' && (Boolean(t.wipCompleted) || progressIntegratedTaskIds.has(t.taskId));
            const effectiveStatus = isWipIntegrated ? 'integrated' : t.status;
            const wipCompleted =
              effectiveStatus === 'integrated'
                ? isWipIntegrated
                : Boolean(t.wipCompleted);
            const rawName = planTasksById.get(t.taskId)?.name ?? t.taskId;
            return {
              taskId: t.taskId,
              name: disambiguatedNames.get(t.taskId) ?? rawName,
              status: effectiveStatus,
              ...(wipCompleted ? { wipCompleted: true } : {}),
            };
          });
          const safePoints = ledger.listSafePoints();
          const finalSp =
            safePoints.find((sp) => sp.name === 'final')
            ?? safePoints.find((sp) => sp.name === 'verified')
            ?? safePoints[safePoints.length - 1];
          const expectedTreeOid = finalSp?.treeOid ?? unitRow?.cert?.treeOid;
          const unitClosure = evaluateObligationClosure({
            obligations,
            ...(expectedTreeOid ? { expectedTreeOid } : {}),
            ...(unitRow?.cert ? { unitCertificates: [unitRow.cert] } : {}),
            safePoints,
          });
          summary = {
            unitVersion: unitRow?.unitVersion ?? 0,
            targetPath: unitRow?.targetPath,
            invocations: detail.invocations.length,
            costUsd: Math.round(detail.invocations.reduce((s, i) => s + i.costUsd, 0) * 1_000_000) / 1_000_000,
            computeMs: detail.invocations.reduce((s, i) => s + (i.durationMs ?? 0), 0),
            gateMs: detail.gates.reduce((s, g) => s + (g.durationMs ?? 0), 0),
            obligationClosed: unitClosure.closed,
            openObligations: unitClosure.open,
            mismatchedObligations: unitClosure.mismatchedTreeIds.length,
          };
        } else {
          const taskRow = ledger.getTask(id);
          const isSpine = id.startsWith('spine:');
          const isIntegrate = id.startsWith('integrate:');
          const isLifecycle = isSpine || isIntegrate;
          const resolvedUnitId =
            taskRow?.unitId ?? (isLifecycle ? id.slice(id.indexOf(':') + 1) : detail.invocations[0]?.unitId);
          const hasRunningInvocation = detail.invocations.some((i) => i.status === 'running');

          const progressJson = await readTrustedProgressSnapshot(resolvedDir, runMeta, currentGeneration);
          const progressTaskStatus =
            (isLifecycle ? progressJson?.lifecycleTasks?.[id] : undefined)
            ?? progressJson?.tasks?.find((t) => t.taskId === id)?.status;

          let wipCompleted = false;
          if (taskRow) {
            if (taskRow.status === 'integrated') {
              status = 'integrated';
            } else if (taskRow.status === 'failed') {
              status = 'failed';
            } else if (taskRow.status === 'running' && (await inspectRunLock(join(resolvedDir, 'run.lock'), {
              hostname: opts.hostname, isPidAlive: opts.isPidAlive,
            })).state === 'active') {
              status = 'running';
            } else if (Boolean(taskRow.wipCompleted) || progressTaskStatus === 'integrated') {
              status = 'integrated';
              wipCompleted = true;
            } else if (hasRunningInvocation) {
              status = 'running';
            } else {
              status = taskRow.status;
            }
          } else if (isLifecycle && resolvedUnitId) {
            const owningUnit = ledger.getUnit(resolvedUnitId);
            const unitDone =
              owningUnit?.status === 'certified'
              || owningUnit?.status === 'provisional'
              || owningUnit?.cert?.status === 'certified'
              || owningUnit?.cert?.status === 'provisional';
            const currentGenSpans = spans.filter((s) => currentGeneration === undefined || s.generation === currentGeneration);
            const gen = currentGeneration ?? 0;
            const unitTasks = ledger.listTasks({ unitId: resolvedUnitId })
              .filter((t) => !t.taskId.startsWith('spine:') && !t.taskId.startsWith('integrate:'));
            const progressIntegrated = new Set((progressJson?.tasks ?? [])
              .filter((t) => t.status === 'integrated').map((t) => t.taskId));
            const integrated = (t: typeof unitTasks[number]): boolean =>
              t.status === 'integrated' || Boolean(t.wipCompleted) || (t.status === 'pending' && progressIntegrated.has(t.taskId));
            const invocations = ledger.listInvocations().filter((i) => i.generation === gen);
            const latestIntegrateAt = latestIntegrationInvocationAt(resolvedUnitId, invocations);
            const enteredGate = unitEnteredGateAfterIntegration(resolvedUnitId, latestIntegrateAt,
              ledger.listGateResults({ scopeKind: 'unit', scopeId: resolvedUnitId, generation: gen }),
              invocations, ledger.listSpans({ unitId: resolvedUnitId }).filter((s) => s.generation === gen));
            status = resolveLifecycleStatus({
              kind: isSpine ? 'spine' : 'integrate',
              unitDone,
              live: hasRunningInvocation || currentGenSpans.some((s) => s.status === 'running'),
              spans: currentGenSpans.filter((s) => s.taskId === id && (s.kind === 'spine' || s.kind === 'integrate')),
              progressStatus: progressTaskStatus,
              trustProgressRunning: progressTaskStatus === 'running' && (await inspectRunLock(join(resolvedDir, 'run.lock'), {
                hostname: opts.hostname, isPidAlive: opts.isPidAlive,
              })).state === 'active',
              anyLeafStarted: unitTasks.some((t) => t.status !== 'pending' || Boolean(t.wipCompleted) || progressIntegrated.has(t.taskId)),
              allLeavesIntegrated: unitTasks.length > 0 && unitTasks.every(integrated),
              enteredUnitGate: enteredGate,
            }) ?? 'pending';
          } else if (hasRunningInvocation) {
            status = 'running';
          }

          summary = {
            unitId: resolvedUnitId,
            wipCompleted,
            invocations: detail.invocations.length,
            attempts: detail.attempts.length,
            costUsd: Math.round(detail.invocations.reduce((s, i) => s + i.costUsd, 0) * 1_000_000) / 1_000_000,
            computeMs: detail.invocations.reduce((s, i) => s + (i.durationMs ?? 0), 0),
          };
        }
      } catch (error) {
        rethrowInspectionLedgerError(dbPath, error);
      } finally {
        ledger?.close();
      }
    }

    const breakdown = kind === 'unit' ? computeUnitBreakdown(detail.invocations, detail.gates, spans) : undefined;
    return {
      kind,
      id,
      title: kind === 'unit' ? `Unit ${id}` : `Task ${id}`,
      ...(detail.plan?.description !== undefined ? { subtitle: detail.plan.description } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(currentGeneration !== undefined ? { currentGeneration } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(detail.plan !== undefined ? { plan: detail.plan } : {}),
      invocations: detail.invocations,
      ...(detail.selectedInvocationId !== undefined ? { selectedInvocationId: detail.selectedInvocationId } : {}),
      outputFormatted: detail.outputFormatted,
      outputRaw: detail.outputRaw,
      outputTruncated: detail.outputTruncated,
      attempts: detail.attempts,
      gates: detail.gates,
      spans,
      trace: detail.trace ?? [],
      logs: detail.logs,
      ...(breakdown !== undefined ? { breakdown } : {}),
      ...(obligations !== undefined ? { obligations } : {}),
      ...(tasks !== undefined ? { tasks } : {}),
    };
}
