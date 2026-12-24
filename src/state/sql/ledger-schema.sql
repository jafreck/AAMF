CREATE TABLE run(
  id TEXT PRIMARY KEY,
  config TEXT NOT NULL,
  owner TEXT REFERENCES sessions,
  generation INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 0,
  profile TEXT NOT NULL,
  planning TEXT NOT NULL,
  source_json TEXT CHECK(source_json IS NULL OR json_valid(source_json))
) STRICT;
CREATE UNIQUE INDEX only_run ON run((1));
CREATE TRIGGER immutable_source BEFORE UPDATE ON run
WHEN OLD.source_json IS NOT NULL AND NEW.source_json IS NOT OLD.source_json
BEGIN SELECT RAISE(ABORT,'Immutable source'); END;

CREATE TABLE sessions(
  id TEXT PRIMARY KEY,
  started INTEGER NOT NULL,
  ended INTEGER,
  outcome TEXT,
  error TEXT,
  interruptedAt INTEGER,
  settings TEXT NOT NULL CHECK(json_valid(settings)),
  profile TEXT NOT NULL,
  planning TEXT NOT NULL,
  retry_json TEXT CHECK(retry_json IS NULL OR json_valid(retry_json))
) STRICT;

CREATE TABLE plan_revisions(
  revision INTEGER PRIMARY KEY,
  parent_revision INTEGER REFERENCES plan_revisions(revision),
  plan_id TEXT UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('proposal','plan','revision')),
  source_fingerprint TEXT,
  attempt INTEGER,
  assignment INTEGER,
  acceptance INTEGER,
  plan_json TEXT NOT NULL CHECK(json_valid(plan_json)),
  inputs_json TEXT CHECK(inputs_json IS NULL OR json_valid(inputs_json)),
  reason TEXT NOT NULL,
  trigger_unit TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE work_items(
  id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  stage INTEGER NOT NULL,
  name TEXT NOT NULL,
  stream TEXT NOT NULL,
  base INTEGER REFERENCES decisions(id),
  expected INTEGER REFERENCES decisions(id),
  plan TEXT,
  policy TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(json_valid(scope)),
  profile TEXT NOT NULL,
  deps_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(deps_json)),
  deltas_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(deltas_json)),
  seed_json TEXT CHECK(seed_json IS NULL OR json_valid(seed_json)),
  seed_attempt INTEGER,
  protected_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(protected_json))
) STRICT;
CREATE INDEX work_by_name ON work_items(name,generation);

CREATE TABLE attempts(
  id INTEGER PRIMARY KEY,
  work TEXT NOT NULL REFERENCES work_items,
  session TEXT NOT NULL REFERENCES sessions,
  started INTEGER NOT NULL,
  ended INTEGER,
  outcome TEXT,
  feedback TEXT,
  authored_oid TEXT,
  authored_tree TEXT,
  candidate_oid TEXT,
  candidate_tree TEXT,
  wired_oid TEXT,
  wired_tree TEXT,
  prior_attempt INTEGER REFERENCES attempts,
  repair_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(repair_json))
) STRICT;
CREATE INDEX attempts_by_work ON attempts(work,id);
CREATE INDEX attempts_by_session ON attempts(session,outcome);

CREATE TABLE assignments(
  id INTEGER PRIMARY KEY,
  attempt INTEGER NOT NULL REFERENCES attempts,
  role TEXT NOT NULL,
  target TEXT NOT NULL,
  input TEXT NOT NULL CHECK(json_valid(input)),
  result TEXT CHECK(result IS NULL OR json_valid(result)),
  package_json TEXT CHECK(package_json IS NULL OR json_valid(package_json))
) STRICT;
CREATE INDEX assignments_by_attempt ON assignments(attempt,role);
CREATE TRIGGER immutable_response BEFORE UPDATE ON assignments
WHEN OLD.result IS NOT NULL AND NEW.result IS NOT OLD.result
BEGIN SELECT RAISE(ABORT,'Immutable response'); END;

CREATE TABLE invocations(
  id TEXT PRIMARY KEY,
  assignment INTEGER NOT NULL REFERENCES assignments,
  started INTEGER NOT NULL,
  ended INTEGER,
  model TEXT NOT NULL,
  prefix TEXT NOT NULL,
  prompt TEXT NOT NULL,
  input INTEGER,
  output INTEGER,
  cacheRead INTEGER,
  cacheWrite INTEGER,
  cost REAL,
  error TEXT,
  metadata TEXT,
  usage TEXT
) STRICT;
CREATE INDEX dispatch_by_assignment ON invocations(assignment);

CREATE TABLE verifications(
  id INTEGER PRIMARY KEY,
  attempt INTEGER NOT NULL REFERENCES attempts,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  actual TEXT NOT NULL,
  started INTEGER NOT NULL,
  ended INTEGER,
  audit INTEGER REFERENCES assignments,
  profile TEXT NOT NULL,
  unit TEXT,
  gates_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(gates_json)),
  assessment TEXT CHECK(assessment IS NULL OR assessment IN ('certified','provisional','blocked')),
  audit_json TEXT CHECK(audit_json IS NULL OR json_valid(audit_json))
) STRICT;
CREATE INDEX checks_by_attempt ON verifications(attempt,kind);
CREATE INDEX checks_by_profile ON verifications(subject,profile,kind);
CREATE TRIGGER immutable_execution BEFORE UPDATE ON verifications
WHEN OLD.ended IS NOT NULL
BEGIN SELECT RAISE(ABORT,'Immutable verification'); END;

CREATE TABLE findings(
  id INTEGER PRIMARY KEY,
  attempt INTEGER NOT NULL REFERENCES attempts,
  work TEXT NOT NULL REFERENCES work_items,
  alias TEXT NOT NULL,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  paths TEXT NOT NULL CHECK(json_valid(paths)),
  obligations TEXT NOT NULL CHECK(json_valid(obligations)),
  severity TEXT,
  category TEXT,
  evidence TEXT,
  test TEXT CHECK(test IS NULL OR json_valid(test)),
  UNIQUE(attempt,code),
  UNIQUE(work,alias)
) STRICT;
CREATE INDEX findings_by_work ON findings(work,id);

CREATE TABLE decisions(
  id INTEGER PRIMARY KEY,
  attempt INTEGER NOT NULL UNIQUE REFERENCES attempts,
  work TEXT NOT NULL REFERENCES work_items,
  disposition TEXT NOT NULL CHECK(disposition IN ('administrative','retain','publish','certify')),
  oid TEXT NOT NULL,
  tree TEXT NOT NULL,
  decided INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  request TEXT NOT NULL UNIQUE,
  command TEXT NOT NULL,
  boundary TEXT,
  parent_boundary INTEGER REFERENCES decisions(id),
  streams_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(streams_json)),
  active_streams_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(active_streams_json)),
  lineage_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(lineage_json))
) STRICT;
CREATE INDEX decisions_active ON decisions(active,id);
CREATE INDEX decisions_boundary ON decisions(boundary,active,id);
CREATE TRIGGER immutable_decision_delete BEFORE DELETE ON decisions
BEGIN SELECT RAISE(ABORT,'Immutable decision'); END;
CREATE TRIGGER immutable_decision_lineage BEFORE UPDATE ON decisions
WHEN OLD.active=1 AND NEW.lineage_json<>OLD.lineage_json
BEGIN SELECT RAISE(ABORT,'Immutable decision'); END;

CREATE TABLE unit_state(
  generation INTEGER NOT NULL,
  unit TEXT NOT NULL,
  plan TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  fork_base INTEGER REFERENCES decisions(id),
  deps_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(deps_json)),
  retained_id INTEGER REFERENCES decisions(id),
  retained_tasks_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(retained_tasks_json)),
  api_requests_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(api_requests_json)),
  PRIMARY KEY(generation,unit)
) STRICT;

CREATE TABLE convergence_rounds(
  id INTEGER PRIMARY KEY,
  generation INTEGER NOT NULL,
  session TEXT NOT NULL REFERENCES sessions,
  boundary TEXT NOT NULL CHECK(boundary IN ('oracle','verified','final')),
  base INTEGER NOT NULL REFERENCES decisions(id),
  pass INTEGER NOT NULL,
  subject_oid TEXT NOT NULL,
  subject_tree TEXT NOT NULL,
  manifest TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(state_json)),
  UNIQUE(generation,boundary,base,pass,subject_oid,manifest)
) STRICT;
CREATE INDEX convergence_by_session ON convergence_rounds(session,boundary,id);

CREATE TABLE operator_log(
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('recovery_intent','invalidation','adoption','export','limit','event')),
  session TEXT REFERENCES sessions,
  generation INTEGER,
  key TEXT,
  status TEXT,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  created_at INTEGER NOT NULL,
  ended_at INTEGER
) STRICT;
CREATE INDEX operator_log_kind ON operator_log(kind,generation,id);
CREATE UNIQUE INDEX pending_recovery_intent ON operator_log((1)) WHERE kind='recovery_intent' AND status IS NULL;
CREATE UNIQUE INDEX pending_adoption_log ON operator_log((1)) WHERE kind='adoption' AND status IS NULL;
CREATE TRIGGER fixed_recovery_intent BEFORE UPDATE ON operator_log
WHEN OLD.kind='recovery_intent' AND (OLD.status IS NOT NULL OR OLD.generation IS NOT NEW.generation
  OR OLD.session IS NOT NEW.session OR OLD.key IS NOT NEW.key OR OLD.payload_json<>NEW.payload_json)
BEGIN SELECT RAISE(ABORT,'Immutable recovery selection'); END;
