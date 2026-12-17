/**
 * SQLite schema DDL and database bootstrap for `run.db`.
 *
 * @module workspace/ledger/schema
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const RUN_LEDGER_SCHEMA_VERSION = 3;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS recovery_intents (
  id TEXT PRIMARY KEY, data_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS promotion_cuts (
  op_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, name TEXT NOT NULL UNIQUE,
  certs_json TEXT NOT NULL, state TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stage_outputs (
  flow_id TEXT NOT NULL, stage_id TEXT NOT NULL, generation INTEGER NOT NULL,
  output_json TEXT NOT NULL, PRIMARY KEY(flow_id, stage_id)
);
CREATE TABLE IF NOT EXISTS run_meta (
  run_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  plan_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  active_commit TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS intents (
  op_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL,
  task_id TEXT,
  unit_id TEXT,
  expected_parent TEXT NOT NULL,
  candidate_tree TEXT,
  result_tree TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','committed','aborted')),
  commit_oid TEXT,
  created_at TEXT NOT NULL,
  committed_at TEXT
);

CREATE TABLE IF NOT EXISTS units (
  unit_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  package_name TEXT,
  target_path TEXT NOT NULL,
  status TEXT NOT NULL,
  unit_version INTEGER NOT NULL DEFAULT 0,
  unit_commit TEXT,
  cert_commit TEXT,
  cert_tree TEXT,
  cert_json TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  owned_paths_json TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  status TEXT NOT NULL,
  integrated_commit TEXT,
  authored_tree TEXT,
  last_attempt_id TEXT,
  wip_completed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  base_commit TEXT NOT NULL,
  authored_tree TEXT,
  status TEXT NOT NULL,
  diagnostic_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS safe_points (
  name TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('stage','cut','adopted')),
  commit_oid TEXT NOT NULL,
  tree_oid TEXT NOT NULL,
  unit_certs_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS obligations (
  obligation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  owner_task_id TEXT,
  unit_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('open','discharged','unverified','waived')),
  evidence_tree TEXT,
  evidence_json TEXT,
  waiver_reason TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS gate_results (
  id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  gate_name TEXT NOT NULL,
  tree_oid TEXT NOT NULL,
  passed INTEGER NOT NULL,
  findings_json TEXT NOT NULL,
  evidence_json TEXT,
  deferred INTEGER NOT NULL DEFAULT 0,
  deferral_reason TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gate_results_created_at ON gate_results(created_at);
CREATE INDEX IF NOT EXISTS idx_gate_results_gen_tree ON gate_results(generation, tree_oid);

CREATE TABLE IF NOT EXISTS invocations (
  id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  stage INTEGER NOT NULL,
  role TEXT NOT NULL,
  task_id TEXT,
  unit_id TEXT,
  model TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  duration_ms INTEGER NOT NULL,
  transport_retries INTEGER NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  session_id TEXT,
  started_at TEXT,
  created_at TEXT NOT NULL,
  requested_model TEXT,
  cache_write_tokens INTEGER,
  usage_status TEXT CHECK (usage_status IN ('complete', 'partial', 'unavailable')),
  usage_by_model_json TEXT,
  pending INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS invocation_budget_usage ON invocations(input_tokens, output_tokens, usage_status);

CREATE TABLE IF NOT EXISTS flow_snapshots (
  flow_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage4_pending_handoffs (
  scope_label TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  source_round INTEGER NOT NULL,
  base_tree_oid TEXT NOT NULL,
  handoff_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_sessions (
  session_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  pid INTEGER NOT NULL,
  hostname TEXT NOT NULL,
  command TEXT NOT NULL,
  from_safe_point TEXT,
  started_at TEXT NOT NULL,
  last_heartbeat_at TEXT NOT NULL,
  ended_at TEXT,
  exit_status TEXT NOT NULL,
  exit_reason TEXT,
  merge_wait_ms INTEGER NOT NULL DEFAULT 0,
  rebase_retries INTEGER NOT NULL DEFAULT 0,
  discarded_candidates INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS activity_spans (
  span_id TEXT PRIMARY KEY,
  session_id TEXT,
  generation INTEGER NOT NULL,
  parent_span_id TEXT,
  stage INTEGER NOT NULL,
  kind TEXT NOT NULL,
  label TEXT,
  unit_id TEXT,
  task_id TEXT,
  invocation_id TEXT,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  meta_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_activity_spans_gen_stage ON activity_spans(generation, stage);
CREATE INDEX IF NOT EXISTS idx_activity_spans_status ON activity_spans(status);
`;

export class UnsupportedLedgerSchemaError extends Error {}

export function openLedgerDatabase(dbPath: string, readOnly: boolean): DatabaseSync {
  if (!readOnly && dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const version = db.prepare('PRAGMA user_version').get()!['user_version'];
    const fresh = !readOnly && version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
    // The version covers serialized flow checkpoints as well as SQLite columns.
    if (!fresh && (version !== RUN_LEDGER_SCHEMA_VERSION ||
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'stage4_pending_handoffs'").get())) {
      throw new UnsupportedLedgerSchemaError(`Unsupported run ledger schema at ${dbPath}. Start a new run in a fresh state directory.`);
    }
    if (!readOnly) {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
      if (fresh) db.exec(`BEGIN IMMEDIATE; ${SCHEMA_SQL} PRAGMA user_version = ${RUN_LEDGER_SCHEMA_VERSION}; COMMIT;`);
      else db.exec(`CREATE TABLE IF NOT EXISTS recovery_intents (id TEXT PRIMARY KEY, data_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS promotion_cuts (op_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, name TEXT NOT NULL UNIQUE, certs_json TEXT NOT NULL, state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS stage_outputs (flow_id TEXT NOT NULL, stage_id TEXT NOT NULL, generation INTEGER NOT NULL, output_json TEXT NOT NULL, PRIMARY KEY(flow_id, stage_id));`);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
