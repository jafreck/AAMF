/**
 * Plan metadata lookup, migration.log tail filtering, unit activity breakdown,
 * and stage artifact evidence summaries.
 *
 * @module observability/inspector/artifacts
 */

import { join, resolve } from "node:path";
import { readDiagnosticTail } from '../../logging/diagnostic-file.js';
import type { ActivitySpanRow } from "../../workspace/run-ledger.js";
import {
  type MigrationLogFilter,
  type EntityInspectionPayload,
  type MigrationLogItem,
  type NodeGateDetail,
  type NodeInvocationDetail,
  type UnitActivityBreakdown,
} from "./types.js";

/**
 * Load recent runtime log lines from `<stateDir>/logs/migration.log` with exact
 * structured field matching.
 */

export async function loadDiagnosticEvidence(
  stateDir: string,
  limit = 120,
  filter: MigrationLogFilter = {},
): Promise<{ logs: readonly MigrationLogItem[]; diagnosticSearch: NonNullable<EntityInspectionPayload['diagnosticSearch']> }> {
  const { level, ...ids } = filter;
  const tail = await readDiagnosticTail(join(resolve(stateDir), 'logs'), ids);
  const { records, ...search } = tail;
  const matching = records.filter(record => !level || record.level === level);
  return { logs: matching.slice(0, limit).reverse(), diagnosticSearch: { ...search, limited: matching.length > limit } };
}


function classifyUnitActivityKind(
  item: { readonly role?: string; readonly taskId?: string; readonly spanKind?: string },
): { readonly kind: string; readonly label: string } {
  if (item.spanKind) {
    if (item.spanKind === 'spine') return { kind: 'spine', label: 'JIT Unit Spine' };
    if (item.spanKind === 'integrate') return { kind: 'integrate', label: 'Final Unit Integration' };
    if (item.spanKind === 'unit-gate-det') return { kind: 'unit-gate-det', label: 'Unit Deterministic Gates' };
    if (item.spanKind === 'unit-gate-audit' || item.spanKind === 'unit-audit-shard') {
      return { kind: 'unit-gate-audit', label: 'Unit Semantic Audit' };
    }
    if (item.spanKind === 'unit-resolver') return { kind: 'resolver', label: 'Unit Resolver' };
    if (item.spanKind === 'unit-wip-health') return { kind: 'unit-wip-health', label: 'WIP Health Checks' };
    if (item.spanKind === 'api-evolution') return { kind: 'api-evolution', label: 'API Evolution' };
    if (item.spanKind === 'unit-publish') return { kind: 'unit-publish', label: 'Unit Publish' };
  }
  const role = item.role ?? 'agent';
  if (role === 'implementer') return { kind: 'implementer', label: 'Implementer' };
  if (role === 'auditor') {
    return item.taskId
      ? { kind: 'task-audit', label: 'Task Audit' }
      : { kind: 'unit-gate-audit', label: 'Unit Semantic Audit' };
  }
  if (role === 'resolver') return { kind: 'resolver', label: 'Unit Resolver' };
  if (role === 'api-evolver' || role === 'evolution') {
    return { kind: 'api-evolution', label: 'API Evolution' };
  }
  return { kind: role, label: role };
}


export function computeUnitBreakdown(
  invocations: readonly NodeInvocationDetail[],
  gates: readonly NodeGateDetail[],
  spans: readonly ActivitySpanRow[],
): readonly UnitActivityBreakdown[] {
  const buckets = new Map<string, { label: string; count: number; durationMs: number; costUsd: number }>();
  const add = (kind: string, label: string, durationMs: number, costUsd: number): void => {
    const existing = buckets.get(kind) ?? { label, count: 0, durationMs: 0, costUsd: 0 };
    existing.count += 1;
    existing.durationMs += Math.max(0, durationMs);
    existing.costUsd += Math.max(0, costUsd);
    buckets.set(kind, existing);
  };

  const spanKind = new Map(spans.map(span => [span.spanId, span.kind]));
  const accounted = new Set<string>();
  for (const inv of invocations) {
    if (inv.spanId !== undefined) accounted.add(inv.spanId);
    const { kind, label } = classifyUnitActivityKind({
      role: inv.role, taskId: inv.taskId, spanKind: inv.spanId === undefined ? undefined : spanKind.get(inv.spanId),
    });
    add(kind, label, inv.durationMs ?? 0, inv.costUsd);
  }

  for (const gate of gates) {
    if ((gate.durationMs ?? 0) > 0) {
      if (gate.spanId !== undefined) accounted.add(gate.spanId);
      const isUnitGate = gate.scopeKind === 'unit';
      add(
        isUnitGate ? 'unit-gate-det' : 'task-gate',
        isUnitGate ? 'Unit Deterministic Gates' : 'Task Verification Gates',
        gate.durationMs ?? 0,
        0,
      );
    }
  }

  // Include non-invocation spans that have recorded durations (e.g. unit-wip-health, api-evolution, unit-publish)
  for (const span of spans) {
    if (accounted.has(span.spanId) || span.durationMs === undefined || span.kind === 'unit' || span.kind === 'stage') continue;
    const { kind, label } = classifyUnitActivityKind({ spanKind: span.kind });
    add(kind, label, span.durationMs ?? 0, 0);
  }

  return [...buckets.entries()]
    .map(([kind, b]) => ({
      kind,
      label: b.label,
      count: b.count,
      durationMs: Math.round(b.durationMs),
      costUsd: Math.round(b.costUsd * 1_000_000) / 1_000_000,
    }))
    .sort((a, b) => b.durationMs - a.durationMs || b.costUsd - a.costUsd || a.kind.localeCompare(b.kind));
}
