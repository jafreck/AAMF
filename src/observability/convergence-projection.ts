import type { DatabaseSync } from 'node:sqlite';

type RawRow = Record<string, unknown>;

/** Observability owns stage attribution; the workspace ledger only supplies database access. */
export function convergenceGatePredicate(stage: 4 | 5): string {
  return stage === 4
    ? `(id LIKE 'stage4:%' OR (scope_kind = 'workspace' AND id NOT LIKE 'stage5:%') OR (scope_kind = 'stage' AND scope_id = 'oracle' AND id NOT LIKE 'stage5:%'))`
    : `(id LIKE 'stage5:%' OR (scope_kind = 'stage' AND id NOT LIKE 'stage4:%' AND scope_id NOT IN ('stage0', 'stage1', 'stage2', 'stage3', 'oracle')))`;
}

export function convergenceSpanKinds(stage: 4 | 5): readonly string[] {
  return stage === 4
    ? ['stage4-round', 'stage4-wave', 'stage4-wave-worker', 'stage4-wave-merge', 'stage4-resolver', 'stage4-merge-resolve', 'stage4-diff-audit']
    : ['stage5-round', 'stage5-resolver', 'stage5-merge-resolve', 'stage5-audit', 'stage5-audit-shard', 'stage5-e2e', 'stage5-docs'];
}

export interface ConvergenceLedgerRows {
  readonly gates: RawRow[];
  readonly invocations: RawRow[];
  readonly spans: RawRow[];
}

/** Read-only convergence projection. The display layer no longer assembles SQL or infers stage ownership. */
export class ConvergenceProjection {
  constructor(private readonly db: DatabaseSync, private readonly stage: 4 | 5) {}

  read(generation: number): ConvergenceLedgerRows {
    const gates = this.db.prepare(
      `SELECT scope_id, gate_name, tree_oid, passed, findings_json, duration_ms, session_id, created_at
       FROM gate_results WHERE generation = ? AND ${convergenceGatePredicate(this.stage)} ORDER BY created_at ASC, rowid ASC`,
    ).all(generation) as RawRow[];
    const invocations = this.db.prepare(
      `SELECT id, task_id, pending, model, error, duration_ms, created_at, started_at, role, attempt, status, session_id, cost_usd
       FROM invocations WHERE generation = ? AND stage = ? ORDER BY created_at ASC, rowid ASC`,
    ).all(generation, this.stage) as RawRow[];
    const kinds = convergenceSpanKinds(this.stage);
    const spans = this.db.prepare(
      `SELECT span_id, parent_span_id, kind, label, invocation_id, task_id, session_id, status, started_at, ended_at, duration_ms, meta_json
       FROM activity_spans WHERE generation = ? AND stage = ? AND kind IN (${kinds.map(() => '?').join(', ')})
       ORDER BY started_at ASC, rowid ASC`,
    ).all(generation, this.stage, ...kinds) as RawRow[];
    return { gates, invocations, spans };
  }
}
