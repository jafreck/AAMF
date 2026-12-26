CREATE TABLE runs (
  id TEXT NOT NULL PRIMARY KEY,
  config TEXT NOT NULL,
  owner TEXT,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  profile TEXT NOT NULL,
  planning TEXT NOT NULL
) STRICT;

CREATE TABLE sessions (
  id TEXT NOT NULL PRIMARY KEY,
  started INTEGER NOT NULL,
  ended INTEGER,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed', 'paused', 'failed', 'cancelled', 'blocked', 'interrupted')),
  error TEXT,
  interrupted_at INTEGER,
  settings TEXT NOT NULL,
  profile TEXT NOT NULL,
  planning TEXT NOT NULL,
  retry_target TEXT,
  retry_model TEXT,
  retry_guidance TEXT
) STRICT;

CREATE TABLE sources (
  fingerprint TEXT NOT NULL PRIMARY KEY,
  baseline TEXT,
  digest TEXT NOT NULL,
  manifest TEXT,
  overview TEXT
) STRICT;

CREATE TABLE plans (
  revision INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  plan_id TEXT NOT NULL,
  parent_revision INTEGER REFERENCES plans(revision),
  status TEXT NOT NULL CHECK (status IN ('proposed', 'active')),
  plan_json TEXT NOT NULL,
  requirements_json TEXT NOT NULL,
  guidance_json TEXT NOT NULL,
  reason TEXT,
  trigger_unit TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE git_objects (
  oid TEXT NOT NULL PRIMARY KEY,
  tree TEXT NOT NULL
) STRICT;

CREATE TABLE steps (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  session TEXT NOT NULL REFERENCES sessions(id),
  stage INTEGER NOT NULL CHECK (stage >= 0 AND stage <= 5),
  unit_id TEXT,
  task_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN (
    'init', 'plan', 'scaffold', 'implement', 'task-audit', 'task-repair',
    'verify', 'verify-repair', 'parity-audit', 'parity-repair', 'merge',
    'reverify', 'replan', 'finalize-test', 'finalize-docs', 'finalize-verify', 'adopt'
  )),
  name TEXT NOT NULL,
  attempt_no INTEGER NOT NULL DEFAULT 1 CHECK (attempt_no >= 1),
  base_oid TEXT REFERENCES git_objects(oid),
  result_oid TEXT REFERENCES git_objects(oid),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed', 'failed', 'paused', 'cancelled', 'interrupted', 'escalated')),
  summary TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
) STRICT;

CREATE TABLE checkpoints (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  name TEXT NOT NULL,
  stage INTEGER NOT NULL CHECK (stage >= 0 AND stage <= 5),
  oid TEXT NOT NULL REFERENCES git_objects(oid),
  parent INTEGER REFERENCES checkpoints(id),
  step_id INTEGER REFERENCES steps(id),
  created_at INTEGER NOT NULL,
  UNIQUE (generation, name)
) STRICT;

CREATE TABLE unit_states (
  generation INTEGER NOT NULL CHECK (generation >= 1),
  unit_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('pending', 'tasks', 'verifying', 'auditing', 'done', 'paused', 'escalated')),
  base_oid TEXT REFERENCES git_objects(oid),
  current_oid TEXT REFERENCES git_objects(oid),
  merged_oid TEXT REFERENCES git_objects(oid),
  needs_reverify INTEGER NOT NULL DEFAULT 0 CHECK (needs_reverify IN (0, 1)),
  verify_repairs INTEGER NOT NULL DEFAULT 0 CHECK (verify_repairs >= 0),
  parity_rounds INTEGER NOT NULL DEFAULT 0 CHECK (parity_rounds >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (generation, unit_id)
) STRICT;

CREATE TABLE task_states (
  generation INTEGER NOT NULL CHECK (generation >= 1),
  unit_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'audited', 'done', 'paused', 'escalated')),
  base_oid TEXT REFERENCES git_objects(oid),
  result_oid TEXT REFERENCES git_objects(oid),
  audit_failures INTEGER NOT NULL DEFAULT 0 CHECK (audit_failures >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (generation, unit_id, task_id),
  FOREIGN KEY (generation, unit_id) REFERENCES unit_states(generation, unit_id)
) STRICT;

CREATE TABLE invocations (
  id TEXT NOT NULL PRIMARY KEY,
  step_id INTEGER NOT NULL REFERENCES steps(id),
  role TEXT NOT NULL,
  job TEXT,
  model TEXT NOT NULL,
  prefix_hash TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  target_tree TEXT,
  input_json TEXT,
  output_json TEXT,
  usage_json TEXT,
  diagnostics_json TEXT,
  metadata_json TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read INTEGER,
  cache_write INTEGER,
  cost REAL,
  error TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
) STRICT;

CREATE TABLE out_of_scope_edits (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  step_id INTEGER NOT NULL REFERENCES steps(id),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  unit_id TEXT,
  task_id TEXT,
  path TEXT NOT NULL,
  justification TEXT,
  audit_status TEXT NOT NULL DEFAULT 'pending' CHECK (audit_status IN ('pending', 'confirmed', 'rejected')),
  audit_note TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE gate_runs (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  step_id INTEGER NOT NULL REFERENCES steps(id),
  scope TEXT NOT NULL,
  unit_id TEXT,
  gate_name TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'hard' CHECK (severity IN ('hard', 'advisory')),
  passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
  skipped INTEGER NOT NULL DEFAULT 0 CHECK (skipped IN (0, 1)),
  exit_code INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  diagnostics TEXT NOT NULL DEFAULT '',
  waiver TEXT,
  findings_json TEXT,
  attribution_json TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE findings (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  unit_id TEXT,
  task_id TEXT,
  origin_step_id INTEGER NOT NULL REFERENCES steps(id),
  code TEXT NOT NULL,
  severity TEXT,
  category TEXT,
  repair_group TEXT,
  message TEXT NOT NULL,
  paths_json TEXT NOT NULL,
  obligations_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT,
  test_json TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'repaired', 'confirmed', 'deferred', 'waived')),
  deferred_to_stage INTEGER CHECK (deferred_to_stage IS NULL OR deferred_to_stage IN (4, 5)),
  resolved_step_id INTEGER REFERENCES steps(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE exports (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('export', 'rewind', 'retry', 'adopt')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  session TEXT REFERENCES sessions(id),
  source TEXT,
  ref TEXT,
  expected TEXT,
  oid TEXT REFERENCES git_objects(oid),
  boundary TEXT,
  detail_json TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  error TEXT
) STRICT;

CREATE INDEX idx_plans_gen_status ON plans(generation, status);
CREATE INDEX idx_checkpoints_gen_id ON checkpoints(generation, id);
CREATE INDEX idx_task_states_gen_unit ON task_states(generation, unit_id);
CREATE INDEX idx_steps_gen_stage ON steps(generation, stage, id);
CREATE INDEX idx_steps_session ON steps(session, id);
CREATE INDEX idx_steps_unit_task ON steps(generation, unit_id, task_id, kind);
CREATE INDEX idx_invocations_step ON invocations(step_id);
CREATE INDEX idx_oos_edits_gen_unit ON out_of_scope_edits(generation, unit_id, task_id);
CREATE INDEX idx_oos_edits_step ON out_of_scope_edits(step_id);
CREATE INDEX idx_gate_runs_step ON gate_runs(step_id);
CREATE INDEX idx_findings_gen_status ON findings(generation, status, unit_id);
CREATE INDEX idx_findings_origin_step ON findings(origin_step_id);
CREATE INDEX idx_exports_gen_kind ON exports(generation, kind);
