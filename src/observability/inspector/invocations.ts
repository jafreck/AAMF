/**
 * Ledger row mappers, active-session resolution, chronological trace
 * construction, and invocation output tail selection.
 *
 * @module observability/inspector/invocations
 */

import type { GateFinding } from "../../spec/contracts.js";
import { fileExists } from "../../util/fs.js";
import type {
  ActivitySpanRow,
  AttemptRow,
  GateResultRow,
  InvocationLedgerRow,
  RunSessionRow,
} from "../../workspace/run-ledger.js";
import type { RunLockInspection } from "../../workspace/run-lock.js";
import {
  computeInvocationStartedAt,
  formatStageTag,
  isAgentMetaLive,
  isPendingDispatchLive,
  isSafeInvocationId,
  readCleanAgentOutputTail,
  resolveContainedPath,
  tailText,
  type AgentMetaLivenessContext,
} from "./agent-output.js";
import {
  MAX_AGENT_LOG_CHARS,
  MAX_COMMAND_OUTPUT_CHARS,
  type AgentLogMetaExtended,
  type AgentMetaFileEntry,
  type ChronologicalTraceItem,
  type NodeAttemptDetail,
  type NodeGateDetail,
  type NodeInvocationDetail,
} from "./types.js";

export function mapLedgerInvocation(row: InvocationLedgerRow, hasLogFile: boolean, ctx: AgentMetaLivenessContext): NodeInvocationDetail {
  const startedAt = computeInvocationStartedAt(row.createdAt, row.durationMs, row.startedAt);
  const live = row.pending && ctx.lock.state === 'active'
    && (ctx.currentGeneration === undefined || ctx.currentGeneration === row.generation)
    && isPendingDispatchLive(startedAt, row.sessionId, ctx.activeSessionId, ctx.lock.metadata.acquiredAt);
  return {
    id: row.id,
    role: row.role,
    stage: `stage${row.stage}`,
    ...(row.taskId !== undefined ? { taskId: row.taskId } : {}),
    ...(row.unitId !== undefined ? { unitId: row.unitId } : {}),
    model: row.model,
    attempt: row.attempt,
    status: row.pending ? live ? 'running' : 'unsettled' : row.status,
    startedAt,
    ...(row.pending ? { pending: true } : { completedAt: row.createdAt, durationMs: row.durationMs }),
    requestedModel: row.requestedModel,
    cacheWriteTokens: row.cacheWriteTokens,
    usageStatus: row.usageStatus,
    usageByModel: row.usageByModel,
    inputTokens: row.inputTokens,
    cachedTokens: row.cachedTokens,
    outputTokens: row.outputTokens,
    costUsd: row.costUsd,
    ...(!live && row.error !== undefined ? { error: row.error } : {}),
    hasLogFile,
    generation: row.generation,
    ...(row.sessionId !== undefined ? { sessionId: row.sessionId } : {}),
  };
}


export function mapLedgerAttempt(row: AttemptRow): NodeAttemptDetail {
  let summary: string | undefined;
  let commandOutput: string | undefined;
  let findings: GateFinding[] = [];
  if (row.diagnostic) {
    const diag = row.diagnostic;
    if (typeof diag['summary'] === 'string') summary = diag['summary'];
    if (typeof diag['commandOutput'] === 'string') {
      commandOutput = tailText(diag['commandOutput'], MAX_COMMAND_OUTPUT_CHARS).text;
    }
    if (Array.isArray(diag['findings'])) {
      findings = diag['findings'] as GateFinding[];
    }
  }
  return {
    attemptId: row.attemptId,
    taskId: row.taskId,
    status: row.status,
    createdAt: row.createdAt,
    generation: row.generation,
    ...(summary !== undefined ? { summary } : {}),
    ...(commandOutput !== undefined ? { commandOutput } : {}),
    findings,
  };
}


export function mapLedgerGate(row: GateResultRow): NodeGateDetail {
  return {
    id: row.id,
    gateName: row.gateName,
    scopeKind: row.scopeKind,
    scopeId: row.scopeId,
    passed: row.passed,
    createdAt: row.createdAt,
    generation: row.generation,
    durationMs: row.durationMs,
    ...(row.sessionId !== undefined ? { sessionId: row.sessionId } : {}),
    treeOid: row.treeOid,
    findings: row.findings,
  };
}


export function resolveActiveSessionIdFromLedger(
  sessions: readonly RunSessionRow[],
  lock: RunLockInspection,
  localHostname: string,
  checkPid: (pid: number) => boolean,
): string | undefined {
  if (lock.state !== 'active') return undefined;
  for (let i = sessions.length - 1; i >= 0; i -= 1) {
    const s = sessions[i]!;
    if (s.exitStatus !== 'running') continue;
    const isRemote = s.hostname.length > 0 && s.hostname !== localHostname;
    if (!isRemote && !checkPid(s.pid)) continue;
    if (typeof lock.metadata.pid === 'number' && !isRemote && s.pid !== lock.metadata.pid) continue;
    return s.sessionId;
  }
  return undefined;
}


export function buildChronologicalTrace(params: {
  readonly invocations: readonly NodeInvocationDetail[];
  readonly attempts: readonly NodeAttemptDetail[];
  readonly gates: readonly NodeGateDetail[];
  readonly spans: readonly ActivitySpanRow[];
}): readonly ChronologicalTraceItem[] {
  const items: ChronologicalTraceItem[] = [];
  const invocationById = new Map(params.invocations.map((i) => [i.id, i]));
  const waveWorkerInvocationIds = new Set<string>();
  for (const span of params.spans) {
    if (span.kind !== 'stage4-wave-worker') continue;
    const workerInvId =
      span.invocationId ?? (typeof span.meta?.['invocationId'] === 'string' ? span.meta['invocationId'] : undefined);
    if (workerInvId) waveWorkerInvocationIds.add(workerInvId);
  }
  const emittedInvocationIds = new Set<string>();

  for (const inv of params.invocations) {
    if (waveWorkerInvocationIds.has(inv.id)) continue;
    emittedInvocationIds.add(inv.id);
    const baseSubtitle = inv.model || inv.stage;
    const subtitle = inv.taskId
      ? (baseSubtitle ? `${inv.taskId} · ${baseSubtitle}` : inv.taskId)
      : baseSubtitle;
    items.push({
      kind: 'invocation',
      id: inv.id,
      timestamp: inv.startedAt,
      ...(inv.completedAt !== undefined ? { endedAt: inv.completedAt } : {}),
      ...(inv.durationMs !== undefined ? { durationMs: inv.durationMs } : {}),
      status: inv.status,
      title: `${inv.role} (attempt #${inv.attempt})`,
      subtitle,
      ...(inv.generation !== undefined ? { generation: inv.generation } : {}),
      ...(inv.sessionId !== undefined ? { sessionId: inv.sessionId } : {}),
      role: inv.role,
      ...(inv.taskId !== undefined ? { taskId: inv.taskId } : {}),
      ...(inv.unitId !== undefined ? { unitId: inv.unitId } : {}),
      invocationId: inv.id,
      costUsd: inv.costUsd,
    });
  }

  for (const att of params.attempts) {
    const subtitle = att.summary
      ? (att.summary.includes(att.taskId) ? att.summary : `${att.taskId} · ${att.summary}`)
      : att.taskId;
    items.push({
      kind: 'attempt',
      id: att.attemptId,
      timestamp: att.createdAt,
      status: att.status,
      title: `Attempt ${att.attemptId}`,
      subtitle,
      ...(att.generation !== undefined ? { generation: att.generation } : {}),
      taskId: att.taskId,
      findingCount: att.findings.length,
    });
  }

  for (const gate of params.gates) {
    const gateTaskId =
      gate.scopeKind === 'task' || (gate.scopeKind === undefined && gate.gateName.startsWith('task-'))
        ? gate.scopeId
        : undefined;
    const gateUnitId =
      gate.scopeKind === 'unit' || (gate.scopeKind === undefined && gate.gateName.startsWith('unit-'))
        ? gate.scopeId
        : undefined;
    items.push({
      kind: 'gate',
      id: gate.id ?? `${gate.gateName}:${gate.createdAt}`,
      timestamp: gate.createdAt,
      ...(gate.durationMs !== undefined ? { durationMs: gate.durationMs } : {}),
      status: gate.passed ? 'passed' : 'failed',
      title: gate.gateName,
      subtitle: gate.scopeId,
      ...(gate.generation !== undefined ? { generation: gate.generation } : {}),
      ...(gate.sessionId !== undefined ? { sessionId: gate.sessionId } : {}),
      ...(gateTaskId !== undefined ? { taskId: gateTaskId } : {}),
      ...(gateUnitId !== undefined ? { unitId: gateUnitId } : {}),
      findingCount: gate.findings.length,
    });
  }

  for (const span of params.spans) {
    if (span.kind !== 'stage4-wave-worker' && span.invocationId && emittedInvocationIds.has(span.invocationId)) continue;
    const metaInvocationId =
      span.invocationId ?? (typeof span.meta?.['invocationId'] === 'string' ? span.meta['invocationId'] : undefined);
    const linkedInv = metaInvocationId ? invocationById.get(metaInvocationId) : undefined;
    const metaCostUsd =
      typeof span.meta?.['costUsd'] === 'number' && Number.isFinite(span.meta['costUsd'])
        ? span.meta['costUsd']
        : linkedInv?.costUsd;
    const durationMs = span.durationMs ?? linkedInv?.durationMs;
    let subtitle = span.taskId ? `${span.taskId} · ${span.kind}` : span.kind;
    if (span.kind === 'stage4-wave') {
      const count = typeof span.meta?.['clusterCount'] === 'number' ? span.meta['clusterCount'] : undefined;
      subtitle = count !== undefined ? `stage4-wave · ${count} clusters` : 'stage4-wave';
    } else if (span.kind === 'stage4-wave-worker') {
      const families = Array.isArray(span.meta?.['families'])
        ? (span.meta['families'] as unknown[]).filter((f): f is string => typeof f === 'string')
        : [];
      const itemCount = typeof span.meta?.['itemCount'] === 'number' ? span.meta['itemCount'] : undefined;
      const parts: string[] = [];
      if (families.length > 0) parts.push(families.slice(0, 4).join(', '));
      if (itemCount !== undefined) parts.push(`${itemCount} item${itemCount === 1 ? '' : 's'}`);
      if (typeof span.meta?.['workerStatus'] === 'string') parts.push(span.meta['workerStatus']);
      subtitle = parts.length > 0 ? parts.join(' · ') : 'stage4-wave-worker';
    } else if (span.kind === 'stage4-wave-merge') {
      const promoted = typeof span.meta?.['promotedCount'] === 'number' ? span.meta['promotedCount'] : undefined;
      const skipped = typeof span.meta?.['skippedCount'] === 'number' ? span.meta['skippedCount'] : undefined;
      subtitle =
        promoted !== undefined
          ? `${promoted} promoted · ${skipped ?? 0} deferred`
          : span.status === 'running'
            ? 'merging & verifying…'
            : 'stage4-wave-merge';
    }
    items.push({
      kind: 'span',
      id: span.spanId,
      ...(span.parentSpanId !== undefined ? { parentSpanId: span.parentSpanId } : {}),
      timestamp: span.startedAt,
      ...(span.endedAt !== undefined ? { endedAt: span.endedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      status: span.status,
      title: span.label ?? span.kind,
      subtitle,
      generation: span.generation,
      ...(span.sessionId !== undefined ? { sessionId: span.sessionId } : {}),
      ...(span.taskId !== undefined ? { taskId: span.taskId } : {}),
      ...(span.unitId !== undefined ? { unitId: span.unitId } : {}),
      ...(metaInvocationId !== undefined ? { invocationId: metaInvocationId } : {}),
      ...(metaCostUsd !== undefined ? { costUsd: metaCostUsd } : {}),
    });
  }

  const kindOrder: Readonly<Record<ChronologicalTraceItem['kind'], number>> = {
    span: 0,
    invocation: 1,
    gate: 2,
    attempt: 3,
  };

  items.sort(
    (a, b) =>
      a.timestamp.localeCompare(b.timestamp)
      || kindOrder[a.kind] - kindOrder[b.kind]
      || a.id.localeCompare(b.id),
  );
  return items;
}


export async function resolveInvocationsWithLogs(params: {
  readonly agentsDir: string;
  readonly dbInvocations: readonly InvocationLedgerRow[];
  readonly recentMeta: readonly AgentMetaFileEntry[];
  readonly filterMeta: (meta: AgentLogMetaExtended) => boolean;
  readonly livenessCtx: AgentMetaLivenessContext;
}): Promise<{
  readonly invocations: readonly NodeInvocationDetail[];
  readonly logPathById: Map<string, string>;
}> {
  const { agentsDir, dbInvocations, recentMeta, filterMeta, livenessCtx } = params;
  const logPathById = new Map<string, string>();
  const mergedById = new Map<string, NodeInvocationDetail>();

  // O(1) direct existence checks for DB invocations
  await Promise.all(
    dbInvocations.map(async (row) => {
      const directLogPath = isSafeInvocationId(row.id)
        ? resolveContainedPath(agentsDir, `${row.id}.log`)
        : undefined;
      const hasDirectLog = directLogPath !== undefined && (await fileExists(directLogPath));
      if (hasDirectLog && directLogPath !== undefined) {
        logPathById.set(row.id, directLogPath);
      }
      mergedById.set(row.id, mapLedgerInvocation(row, hasDirectLog, livenessCtx));
    }),
  );

  // Merge recent meta entries (covers in-flight invocations and custom logFile paths)
  for (const { meta, logPath } of recentMeta) {
    if (!filterMeta(meta)) continue;
    const hasLog = await fileExists(logPath);
    if (hasLog) logPathById.set(meta.id, logPath);
    const existing = mergedById.get(meta.id);
    if (existing) {
      // Dispatch metadata may still contain the requested model and pre-settlement counters.
      mergedById.set(meta.id, { ...existing, hasLogFile: hasLog || existing.hasLogFile });
      continue;
    }

    mergedById.set(meta.id, {
      id: meta.id,
      role: meta.role,
      stage: formatStageTag(meta.stage),
      taskId: meta.taskId,
      unitId: meta.unitId,
      model: meta.model,
      attempt: meta.attempt,
      status: meta.status === 'running' && !isAgentMetaLive(meta, livenessCtx) ? 'cancelled' : meta.status,
      startedAt: meta.startedAt,
      completedAt: meta.completedAt,
      durationMs: meta.durationMs,
      inputTokens: meta.inputTokens ?? 0,
      cachedTokens: meta.cachedTokens ?? 0,
      outputTokens: meta.outputTokens ?? 0,
      costUsd: meta.costUsd ?? 0,
      error: meta.error,
      hasLogFile: hasLog,
      generation: meta.generation,
      sessionId: meta.sessionId,
    });
  }

  const invocations = [...mergedById.values()].sort(
    (a, b) => b.startedAt.localeCompare(a.startedAt) || b.attempt - a.attempt || b.id.localeCompare(a.id),
  );
  return { invocations, logPathById };
}


export async function selectAndReadInvocationTail(
  invocations: readonly NodeInvocationDetail[],
  logPathById: ReadonlyMap<string, string>,
  requestedInvocationId?: string,
): Promise<{
  readonly selectedInvocationId?: string;
  readonly outputFormatted: string;
  readonly outputRaw: string;
  readonly outputTruncated: boolean;
}> {
  let selectedId =
    requestedInvocationId && (logPathById.has(requestedInvocationId) || invocations.some((i) => i.id === requestedInvocationId))
      ? requestedInvocationId
      : undefined;
  if (!selectedId) {
    const runningWithLog = invocations.find((i) => i.status === 'running' && i.hasLogFile);
    const latestWithLog = invocations.find((i) => i.hasLogFile);
    selectedId = runningWithLog?.id ?? latestWithLog?.id ?? invocations[0]?.id;
  }

  const logPath = selectedId ? logPathById.get(selectedId) : undefined;
  const tail = logPath
    ? await readCleanAgentOutputTail(logPath, MAX_AGENT_LOG_CHARS)
    : { raw: '', formatted: '', truncated: false };

  return {
    ...(selectedId !== undefined ? { selectedInvocationId: selectedId } : {}),
    outputFormatted: tail.formatted,
    outputRaw: tail.raw,
    outputTruncated: tail.truncated,
  };
}

/**
 * Load full live and historical details, invocations, gate results, agent
 * output stream, chronological trace, and filtered migration log entries for
 * a task or unit.
 */
