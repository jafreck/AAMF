import { z } from 'zod';
import { GateFindingSchema } from '../../spec/contracts.js';
import type { ActivitySpanRow, AttemptRow, GateResultRow, InvocationLedgerRow } from '../../workspace/ledger/types.js';
import type { ChronologicalTraceItem, NodeAttemptDetail, NodeGateDetail, NodeInvocationDetail } from './types.js';

export function mapLedgerInvocation(row: InvocationLedgerRow): NodeInvocationDetail {
  const { transcriptPath, status, ...facts } = row;
  return {
    ...facts, stage: `stage${row.stage}`, status: status === 'pending' ? 'unsettled' : status,
    completedAt: status === 'pending' || status === 'interrupted' ? undefined : row.createdAt,
    hasLogFile: transcriptPath !== undefined,
  };
}

export function mapLedgerAttempt(row: AttemptRow): NodeAttemptDetail {
  const summary = row.diagnostic?.['summary'];
  return {
    attemptId: row.attemptId, taskId: row.taskId, generation: row.generation, unitId: row.unitId,
    sessionId: row.sessionId, createdAt: row.createdAt, endedAt: row.endedAt, interruptedAt: row.interruptedAt,
    status: row.status === 'started' ? 'unknown' : row.status,
    summary: typeof summary === 'string' ? summary : undefined,
    findings: row.diagnostic?.['findings'] === undefined ? [] : z.array(GateFindingSchema).parse(row.diagnostic['findings']),
  };
}

export function mapLedgerGate(row: GateResultRow & { readonly findingCount?: number }): NodeGateDetail {
  const { id, spanId, verificationId, gateName, scopeKind, scopeId, passed, createdAt, generation, durationMs,
    sessionId, treeOid, findings, deferred, deferralReason, roundSpanId, decisionKind, sourceGateId } = row;
  return { id, spanId, verificationId, gateName, scopeKind, scopeId, passed, createdAt, generation, durationMs,
    sessionId, treeOid, findings, findingCount: row.findingCount, deferred, deferralReason, roundSpanId, decisionKind, sourceGateId };
}

export function buildChronologicalTrace(params: {
  readonly invocations: readonly NodeInvocationDetail[];
  readonly attempts: readonly NodeAttemptDetail[];
  readonly gates: readonly NodeGateDetail[];
  readonly spans: readonly ActivitySpanRow[];
}): readonly ChronologicalTraceItem[] {
  const attemptIds = new Set(params.attempts.map(row => row.attemptId));
  const items: ChronologicalTraceItem[] = [
    ...params.invocations.map((row): ChronologicalTraceItem => ({
      kind: 'invocation', id: row.id, parentSpanId: row.spanId, timestamp: row.startedAt ?? row.dispatchedAt ?? row.createdAt,
      endedAt: row.completedAt, durationMs: row.durationMs, status: row.status,
      title: `${row.role} (attempt #${row.attempt})`, subtitle: row.model, generation: row.generation, sessionId: row.sessionId,
      role: row.role, taskId: row.taskId, unitId: row.unitId, invocationId: row.id,
      costUsd: row.pending || row.usageStatus === 'unavailable' ? undefined : row.costUsd,
    })),
    ...params.attempts.map((row): ChronologicalTraceItem => ({
      kind: 'attempt', id: row.attemptId, timestamp: row.createdAt, endedAt: row.endedAt,
      status: row.status, title: 'Task attempt', subtitle: row.summary,
      generation: row.generation, sessionId: row.sessionId, taskId: row.taskId, unitId: row.unitId,
      findingCount: row.findings.length,
    })),
    ...params.gates.flatMap((row): ChronologicalTraceItem[] => row.id === undefined ? [] : [{
      kind: 'gate', id: row.id, parentSpanId: row.spanId, timestamp: row.createdAt,
      durationMs: row.durationMs, status: row.deferred ? 'deferred' : row.passed ? 'passed' : 'failed',
      title: row.gateName, subtitle: row.deferralReason ?? row.scopeId, generation: row.generation, sessionId: row.sessionId,
      taskId: row.scopeKind === 'task' ? row.scopeId : undefined, unitId: row.scopeKind === 'unit' ? row.scopeId : undefined,
      findingCount: row.findingCount ?? row.findings.length,
    }]),
    ...params.spans.filter(row => !attemptIds.has(row.spanId)).map((row): ChronologicalTraceItem => ({
      kind: 'span', id: row.spanId, parentSpanId: row.parentSpanId, timestamp: row.startedAt, endedAt: row.endedAt,
      durationMs: row.durationMs, status: row.status === 'running' ? 'unknown' : row.status,
      title: row.label ?? row.kind, subtitle: row.kind, generation: row.generation, sessionId: row.sessionId,
      taskId: row.taskId, unitId: row.unitId,
    })),
  ];
  return items.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}
