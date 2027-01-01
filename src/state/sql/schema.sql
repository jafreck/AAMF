CREATE TABLE runs (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  identity TEXT NOT NULL,
  owner TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  status TEXT NOT NULL DEFAULT 'init' CHECK (status IN ('init', 'planned', 'scaffolded', 'running', 'paused', 'completed', 'failed', 'cancelled')),
  head_commit TEXT,
  head_tree TEXT,
  oracle_head_commit TEXT,
  oracle_head_tree TEXT,
  source_fingerprint TEXT,
  source_manifest TEXT,
  architecture TEXT,
  oracle_architecture TEXT,
  oracle_digest TEXT,
  skipped_sources_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE units (
  id TEXT NOT NULL PRIMARY KEY,
  stage TEXT NOT NULL DEFAULT 'migration' CHECK (stage IN ('oracle', 'migration')),
  root TEXT NOT NULL,
  package_name TEXT,
  contract TEXT NOT NULL,
  sources_json TEXT NOT NULL DEFAULT '[]',
  ranges_json TEXT,
  source_lines INTEGER NOT NULL DEFAULT 0 CHECK (source_lines >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'verifying', 'reviewing', 'done', 'paused', 'failed')),
  base_commit TEXT,
  branch_commit TEXT,
  branch_tree TEXT,
  merged_commit TEXT,
  needs_reverify INTEGER NOT NULL DEFAULT 0 CHECK (needs_reverify IN (0, 1)),
  repair_attempts INTEGER NOT NULL DEFAULT 0 CHECK (repair_attempts >= 0),
  review_rounds INTEGER NOT NULL DEFAULT 0 CHECK (review_rounds >= 0),
  order_index INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE unit_deps (
  unit_id TEXT NOT NULL REFERENCES units(id) ON DELETE CASCADE,
  depends_on TEXT NOT NULL REFERENCES units(id) ON DELETE CASCADE,
  PRIMARY KEY (unit_id, depends_on)
) STRICT;

CREATE TABLE tasks (
  id TEXT NOT NULL PRIMARY KEY,
  unit_id TEXT NOT NULL REFERENCES units(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  sources_json TEXT NOT NULL,
  paths_json TEXT NOT NULL,
  ranges_json TEXT,
  estimated_lines INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'paused', 'failed')),
  base_commit TEXT,
  commit_sha TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  order_index INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE task_deps (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on)
) STRICT;

CREATE TABLE guidance (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL CHECK (scope IN ('global', 'unit', 'task')),
  target_id TEXT,
  body TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  origin TEXT NOT NULL DEFAULT 'operator' CHECK (origin IN ('config', 'operator', 'replan', 'oracle')),
  created_at INTEGER NOT NULL,
  CHECK ((scope = 'global' AND target_id IS NULL) OR (scope != 'global' AND target_id IS NOT NULL))
) STRICT;

CREATE TABLE attempts (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  unit_id TEXT,
  task_id TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('setup', 'oracle', 'oracle-unit', 'unit', 'finalization')),
  kind TEXT NOT NULL CHECK (kind IN ('plan', 'plan-unit', 'replan', 'scaffold', 'task', 'check', 'repair', 'review', 'conflict', 'merge')),
  role TEXT CHECK (role IS NULL OR role IN ('planner', 'worker', 'reviewer')),
  model TEXT,
  prompt_hash TEXT,
  base_commit TEXT,
  result_commit TEXT,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'passed', 'failed', 'paused', 'cancelled', 'interrupted')),
  summary TEXT,
  diagnostics TEXT,
  findings_json TEXT,
  checks_json TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read INTEGER,
  cache_write INTEGER,
  cost REAL,
  duration_ms INTEGER,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  CHECK (
    (scope IN ('unit', 'oracle-unit') AND unit_id IS NOT NULL)
    OR (scope NOT IN ('unit', 'oracle-unit') AND unit_id IS NULL AND task_id IS NULL)
  )
) STRICT;

CREATE TABLE checkpoints (
  name TEXT NOT NULL PRIMARY KEY,
  stage INTEGER NOT NULL CHECK (stage >= 0 AND stage <= 5),
  repo TEXT NOT NULL DEFAULT 'target' CHECK (repo IN ('target', 'oracle')),
  commit_sha TEXT NOT NULL,
  tree_sha TEXT NOT NULL,
  unit_id TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE events (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('session', 'checkpoint', 'undo', 'rewind', 'retry', 'replan', 'guidance', 'export', 'oracle')),
  target TEXT,
  from_commit TEXT,
  to_commit TEXT,
  archive_ref TEXT,
  detail_json TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_units_stage ON units(stage, order_index);
CREATE INDEX IF NOT EXISTS idx_tasks_unit ON tasks(unit_id, order_index);
CREATE INDEX IF NOT EXISTS idx_guidance_active ON guidance(active, id);
CREATE INDEX IF NOT EXISTS idx_attempts_unit ON attempts(unit_id, id);
CREATE INDEX IF NOT EXISTS idx_attempts_unit_task ON attempts(unit_id, task_id, id);
CREATE INDEX IF NOT EXISTS idx_attempts_task ON attempts(task_id, id);
CREATE INDEX IF NOT EXISTS idx_attempts_session ON attempts(session_id, id);
CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind, id);
