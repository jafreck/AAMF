/**
 * SQLite schema DDL and database bootstrap for `run.db`.
 *
 * @module workspace/ledger/schema
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { READ_INDEX_SQL } from './read-indexes.js';
import type { OpenLedgerConnection } from './connection-options.js';

export const RUN_LEDGER_SCHEMA_VERSION = 18;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS run_control (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  run_id TEXT,
  owner_session_id TEXT REFERENCES run_sessions(session_id),
  current_stage INTEGER CHECK(current_stage BETWEEN 0 AND 5),
  active_plan_id TEXT REFERENCES plan_bindings(plan_id),
  active_recovery_id TEXT REFERENCES recovery_intents(id),
  proposal_json TEXT,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS plan_bindings (
  plan_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  plan_json TEXT NOT NULL,
  source_fingerprint TEXT NOT NULL CHECK(length(source_fingerprint) > 0)
);
CREATE TABLE IF NOT EXISTS recovery_intents (
  id TEXT PRIMARY KEY, data_json TEXT NOT NULL,
  certificate_set_id INTEGER NOT NULL REFERENCES certificate_sets(id)
);
CREATE TABLE IF NOT EXISTS generation_changes (
  generation INTEGER PRIMARY KEY,
  previous_generation INTEGER NOT NULL,
  session_id TEXT REFERENCES run_sessions(session_id),
  recovery_id TEXT REFERENCES recovery_intents(id),
  reason TEXT,
  target_commit TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  CHECK((recovery_id IS NULL) <> (reason IS NULL))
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
  status_reason TEXT,
  active_commit TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS intents (
  op_id TEXT PRIMARY KEY,
  finalization_id TEXT,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL,
  task_id TEXT,
  unit_id TEXT,
  expected_parent TEXT NOT NULL,
  candidate_tree TEXT,
  result_tree TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  commit_oid TEXT NOT NULL,
  created_at TEXT NOT NULL,
  committed_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_public_commit ON intents(commit_oid) WHERE finalization_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_private_commit ON intents(finalization_id, commit_oid) WHERE finalization_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS remediation_batches (
  generation INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  finalization_id TEXT,
  previous_batch_id TEXT,
  plan_hash TEXT NOT NULL,
  stage INTEGER NOT NULL CHECK(stage IN (4, 5)),
  scope TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  combined_failure_json TEXT,
  PRIMARY KEY(generation, batch_id),
  FOREIGN KEY(generation, previous_batch_id) REFERENCES remediation_batches(generation, batch_id)
);
CREATE TABLE IF NOT EXISTS remediation_packages (
  generation INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  invocation_id TEXT NOT NULL UNIQUE REFERENCES invocations(id),
  op_id TEXT REFERENCES intents(op_id),
  op_index INTEGER,
  rejection_json TEXT,
  PRIMARY KEY(generation, batch_id, package_id),
  FOREIGN KEY(generation, batch_id) REFERENCES remediation_batches(generation, batch_id),
  UNIQUE(op_id, op_index),
  CHECK((op_id IS NULL) = (op_index IS NULL)),
  CHECK((op_id IS NULL) = (rejection_json IS NOT NULL))
);
CREATE VIEW IF NOT EXISTS remediation_decisions AS
SELECT p.generation, p.batch_id, p.package_id, p.invocation_id, i.commit_oid, i.expected_parent, i.result_tree,
  COALESCE(p.rejection_json, json_extract(i.receipt_json, '$.remediation.packages[' || p.op_index || ']')) AS decision
FROM remediation_packages p LEFT JOIN intents i ON p.op_id = i.op_id AND p.generation = i.generation
  AND i.kind = 'repair' AND json_extract(i.receipt_json, '$.remediation.batchId') = p.batch_id;
CREATE TABLE IF NOT EXISTS unit_versions (
  unit_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version >= 1),
  commit_oid TEXT NOT NULL,
  PRIMARY KEY(unit_id, version)
);
CREATE TABLE IF NOT EXISTS object_pins (
  holder TEXT NOT NULL,
  oid TEXT NOT NULL,
  generation INTEGER,
  PRIMARY KEY(holder, oid)
);
CREATE INDEX IF NOT EXISTS idx_object_pins_oid ON object_pins(oid);
CREATE TABLE IF NOT EXISTS finalization_revisions (
  generation INTEGER PRIMARY KEY,
  revision_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS exports (
  id INTEGER PRIMARY KEY,
  generation INTEGER NOT NULL,
  source TEXT NOT NULL,
  ref TEXT NOT NULL,
  commit_oid TEXT NOT NULL,
  expected_old TEXT,
  requested_at TEXT NOT NULL,
  confirmed_at TEXT,
  previous_oid TEXT,
  changed INTEGER CHECK(changed IN (0, 1)),
  CHECK((confirmed_at IS NULL) = (changed IS NULL)),
  CHECK(confirmed_at IS NOT NULL OR previous_oid IS NULL)
);

CREATE TABLE IF NOT EXISTS certificate_revisions (
  id INTEGER PRIMARY KEY,
  digest TEXT NOT NULL UNIQUE,
  cert_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS certificate_sets (
  id INTEGER PRIMARY KEY,
  member_count INTEGER NOT NULL CHECK(member_count >= 0)
);
CREATE TABLE IF NOT EXISTS certificate_members (
  set_id INTEGER NOT NULL REFERENCES certificate_sets(id),
  ordinal INTEGER NOT NULL,
  certificate_id INTEGER NOT NULL REFERENCES certificate_revisions(id),
  PRIMARY KEY(set_id, ordinal)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS units (
  unit_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  package_name TEXT,
  target_path TEXT NOT NULL,
  status TEXT NOT NULL,
  unit_version INTEGER NOT NULL DEFAULT 0,
  unit_commit TEXT,
  certificate_id INTEGER REFERENCES certificate_revisions(id),
  execution_mode TEXT CHECK(execution_mode IN ('stateful-unit-branch', 'wide-unit')),
  execution_max_parallel_width INTEGER,
  execution_zero_spine INTEGER NOT NULL DEFAULT 0,
  CHECK((execution_mode IS NULL) = (execution_max_parallel_width IS NULL)),
  CHECK(execution_zero_spine = 0 OR execution_mode = 'wide-unit')
);

CREATE VIEW IF NOT EXISTS current_units AS
  SELECT u.*, c.cert_json FROM units u LEFT JOIN certificate_revisions c ON c.id = u.certificate_id;

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  owned_paths_json TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  status TEXT NOT NULL,
  integrated_commit TEXT,
  authored_tree TEXT,
  last_attempt_id TEXT
);

CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  unit_id TEXT,
  generation INTEGER NOT NULL,
  plan_id TEXT REFERENCES plan_bindings(plan_id),
  base_commit TEXT NOT NULL,
  authored_tree TEXT,
  status TEXT NOT NULL,
  session_id TEXT REFERENCES run_sessions(session_id),
  ended_at TEXT,
  interrupted_at TEXT,
  diagnostic_json TEXT,
  diagnostic_path TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attempts_task ON attempts(task_id, generation);
CREATE INDEX IF NOT EXISTS idx_attempts_unit ON attempts(unit_id, generation);

CREATE TABLE IF NOT EXISTS safe_points (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('stage','cut','adopted')),
  commit_oid TEXT NOT NULL,
  tree_oid TEXT NOT NULL,
  certificate_set_id INTEGER NOT NULL REFERENCES certificate_sets(id),
  created_at TEXT NOT NULL,
  active_line INTEGER NOT NULL CHECK(active_line IN (0, 1)),
  current_record INTEGER NOT NULL CHECK(current_record IN (0, 1))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_current_safe_point ON safe_points(name) WHERE current_record = 1;
CREATE TABLE IF NOT EXISTS unit_wip (
  unit_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  commit_oid TEXT NOT NULL,
  tree_oid TEXT NOT NULL,
  state_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS unit_wip_work (
  id INTEGER PRIMARY KEY,
  unit_id TEXT NOT NULL REFERENCES unit_wip(unit_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('task', 'spine', 'integrate')),
  task_id TEXT NOT NULL,
  commit_oid TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  UNIQUE(unit_id, kind, task_id)
);
CREATE TABLE IF NOT EXISTS verification_reuses (
  generation INTEGER NOT NULL,
  tree_oid TEXT NOT NULL,
  source_safe_point_id INTEGER NOT NULL REFERENCES safe_points(id),
  recovery_id TEXT NOT NULL REFERENCES recovery_intents(id),
  PRIMARY KEY(generation, tree_oid)
);

CREATE TABLE IF NOT EXISTS obligations (
  obligation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  target_path TEXT,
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
  stage INTEGER CHECK(stage BETWEEN 0 AND 5),
  span_id TEXT REFERENCES activity_spans(span_id),
  verification_id TEXT REFERENCES verification_runs(id),
  source_gate_id TEXT REFERENCES gate_results(id),
  decision_kind TEXT CHECK(decision_kind IN ('deferral', 'assurance')),
  round_span_id TEXT REFERENCES activity_spans(span_id),
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('stage','task','unit','spine','integrate','adopt')),
  scope_id TEXT NOT NULL CHECK(length(scope_id) > 0),
  unit_id TEXT,
  gate_name TEXT NOT NULL,
  tree_oid TEXT NOT NULL CHECK(length(tree_oid) > 0),
  passed INTEGER NOT NULL,
  findings_json TEXT NOT NULL,
  evidence_json TEXT,
  deferred INTEGER NOT NULL DEFAULT 0,
  deferral_reason TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  session_id TEXT REFERENCES run_sessions(session_id),
  created_at TEXT NOT NULL,
  CHECK((verification_id IS NOT NULL AND span_id IS NULL AND decision_kind IS NULL AND source_gate_id IS NULL)
     OR (verification_id IS NULL AND decision_kind IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_gate_results_created_at ON gate_results(created_at);
CREATE INDEX IF NOT EXISTS idx_gate_results_gen_tree ON gate_results(generation, tree_oid);
CREATE INDEX IF NOT EXISTS idx_gate_results_scope ON gate_results(scope_kind, scope_id, generation);
CREATE INDEX IF NOT EXISTS idx_gate_results_verification ON gate_results(verification_id);
CREATE INDEX IF NOT EXISTS idx_gate_results_span ON gate_results(span_id);
CREATE INDEX IF NOT EXISTS idx_gate_results_stage ON gate_results(stage, generation, scope_id, gate_name);
CREATE INDEX IF NOT EXISTS idx_gate_results_round ON gate_results(round_span_id);

CREATE TABLE IF NOT EXISTS verification_runs (
  id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  session_id TEXT REFERENCES run_sessions(session_id),
  span_id TEXT REFERENCES activity_spans(span_id),
  round_span_id TEXT REFERENCES activity_spans(span_id),
  stage INTEGER CHECK(stage BETWEEN 0 AND 5),
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('stage','task','unit','spine','integrate','adopt')),
  scope_id TEXT NOT NULL CHECK(length(scope_id) > 0),
  tree_oid TEXT NOT NULL CHECK(length(tree_oid) > 0),
  verification_tree_oid TEXT NOT NULL CHECK(length(verification_tree_oid) > 0),
  profile_id TEXT,
  cold INTEGER NOT NULL CHECK(cold IN (0, 1)),
  status TEXT NOT NULL CHECK(status IN ('started','passed','failed','interrupted')),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  interrupted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_verification_runs_span ON verification_runs(span_id);
CREATE INDEX IF NOT EXISTS idx_verification_runs_round ON verification_runs(round_span_id);
CREATE INDEX IF NOT EXISTS idx_cold_proofs ON verification_runs(generation, tree_oid, profile_id)
  WHERE cold = 1 AND status = 'passed' AND verification_tree_oid = tree_oid;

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
  duration_ms INTEGER,
  transport_retries INTEGER NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  session_id TEXT,
  dispatched_at TEXT,
  started_at TEXT,
  registered_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  requested_model TEXT,
  cache_write_tokens INTEGER,
  usage_status TEXT CHECK (usage_status IN ('complete', 'partial', 'unavailable')),
  usage_by_model_json TEXT,
  dispatch_json TEXT,
  measurement_json TEXT,
  interrupted_at TEXT,
  transcript_path TEXT,
  span_id TEXT REFERENCES activity_spans(span_id),
  attempt_id TEXT REFERENCES attempts(attempt_id)
);
CREATE INDEX IF NOT EXISTS invocation_budget_usage ON invocations(input_tokens, output_tokens, usage_status);
CREATE INDEX IF NOT EXISTS idx_invocations_span ON invocations(span_id);
CREATE INDEX IF NOT EXISTS idx_invocations_session ON invocations(session_id, generation);
CREATE INDEX IF NOT EXISTS idx_invocations_unit ON invocations(unit_id, generation);
CREATE INDEX IF NOT EXISTS idx_invocations_task ON invocations(task_id, generation);

CREATE TABLE IF NOT EXISTS flow_snapshots (
  flow_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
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
  ended_at TEXT,
  duration_ms INTEGER CHECK(duration_ms >= 0),
  pause_before_ms INTEGER CHECK(pause_before_ms > 0),
  interrupted_at TEXT,
  previous_session_id TEXT REFERENCES run_sessions(session_id),
  configuration_json TEXT,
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
  plan_id TEXT REFERENCES plan_bindings(plan_id),
  parent_span_id TEXT,
  previous_span_id TEXT REFERENCES activity_spans(span_id),
  round_span_id TEXT REFERENCES activity_spans(span_id),
  stage INTEGER NOT NULL,
  kind TEXT NOT NULL,
  label TEXT,
  unit_id TEXT,
  task_id TEXT,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  interrupted_at TEXT,
  duration_ms INTEGER,
  meta_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_activity_spans_gen_stage ON activity_spans(generation, stage);
CREATE INDEX IF NOT EXISTS idx_activity_spans_status ON activity_spans(status);
CREATE INDEX IF NOT EXISTS idx_activity_spans_stage_kind ON activity_spans(stage, kind);
CREATE INDEX IF NOT EXISTS idx_activity_spans_parent ON activity_spans(parent_span_id);
CREATE INDEX IF NOT EXISTS idx_activity_spans_previous ON activity_spans(previous_span_id);
CREATE INDEX IF NOT EXISTS idx_activity_spans_unit ON activity_spans(unit_id, generation);
CREATE INDEX IF NOT EXISTS idx_activity_spans_task ON activity_spans(task_id, generation);
CREATE INDEX IF NOT EXISTS idx_activity_spans_round ON activity_spans(round_span_id);
${READ_INDEX_SQL}
`;

export class UnsupportedLedgerSchemaError extends Error {}

export class UninitializedLedgerSchemaError extends Error {}

const REQUIRED_SCHEMA = new Set(
  SCHEMA_SQL.trim().split(/;\s*/).filter(Boolean).map(sql => sql.replace(' IF NOT EXISTS ', ' ')),
);

function hasRequiredSchema(db: DatabaseSync): boolean {
  const rows = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all();
  return rows.length === REQUIRED_SCHEMA.size
    && rows.every(row => typeof row['sql'] === 'string' && REQUIRED_SCHEMA.has(row['sql']))
    && db.prepare('SELECT 1 FROM run_control WHERE singleton = 1').get() !== undefined;
}

const openDiskConnection: OpenLedgerConnection = (path, readOnly) => new DatabaseSync(path, { readOnly });

export function openLedgerDatabase(
  dbPath: string,
  readOnly: boolean,
  openConnection: OpenLedgerConnection = openDiskConnection,
): DatabaseSync {
  if (!readOnly && dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = openConnection(dbPath, readOnly);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const version = db.prepare('PRAGMA user_version').get()!['user_version'];
    const fresh = version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
    if (fresh && readOnly) throw new UninitializedLedgerSchemaError(`Empty run ledger at ${dbPath}`);
    // The version covers serialized flow checkpoints as well as SQLite columns.
    if (!fresh && (version !== RUN_LEDGER_SCHEMA_VERSION || !hasRequiredSchema(db))) {
      throw new UnsupportedLedgerSchemaError(`Unsupported run ledger schema at ${dbPath}. Start a new run in a fresh state directory.`);
    }
    if (!readOnly) {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
      if (fresh) {
        db.exec('BEGIN IMMEDIATE');
        if (db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          throw new Error(`Run ledger at ${dbPath} was initialized by another writer; retry opening it.`);
        }
        db.exec(`${SCHEMA_SQL}
          INSERT INTO run_control(singleton) VALUES (1);
          PRAGMA user_version = ${RUN_LEDGER_SCHEMA_VERSION};
          COMMIT;`);
      }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
