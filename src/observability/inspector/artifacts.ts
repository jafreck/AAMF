/**
 * Plan metadata lookup, migration.log tail filtering, unit activity breakdown,
 * and stage artifact evidence summaries.
 *
 * @module observability/inspector/artifacts
 */

import { join, resolve } from "node:path";
import { readDiagnosticTail } from '../../logging/diagnostic-file.js';
import type { readUnitBreakdown } from "../../workspace/ledger/view-queries.js";
import {
  type MigrationLogFilter,
  type EntityInspectionPayload,
  type MigrationLogItem,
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
  rows: ReturnType<typeof readUnitBreakdown>,
): readonly UnitActivityBreakdown[] {
  const buckets = new Map<string, { label: string; count: number; durationMs: number; costUsd: number }>();
  for (const row of rows) {
    const { kind, label } = row.category === 'spine' || row.category === 'integrate'
      ? classifyUnitActivityKind({ spanKind: row.category })
      : row.category === 'invocation' || row.category === 'span'
      ? classifyUnitActivityKind({ role: row.role, taskId: row.taskScoped ? 'task' : undefined, spanKind: row.spanKind })
      : row.category === 'unit' ? { kind: 'unit-gate-det', label: 'Unit Deterministic Gates' }
        : { kind: 'task-gate', label: 'Task Verification Gates' };
    const existing = buckets.get(kind) ?? { label, count: 0, durationMs: 0, costUsd: 0 };
    existing.count += row.count;
    existing.durationMs += row.durationMs;
    existing.costUsd += row.costUsd;
    buckets.set(kind, existing);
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
