import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { binding, digest, pinVerificationTools, planProfile, sessionSettings, verificationProfile, type Spec } from '../spec.ts';
import { repairSchema } from '../migration/repair-state.ts';
import { convergenceSchema } from '../migration/convergence-state.ts';
import { unitSchema } from './unit-schema.ts';
import { operatorSchema } from './operator-schema.ts';

const version = 102;
const immutable = ['sources', 'proposals', 'plans', 'objects', 'dependencies', 'composition_inputs',
  'candidates', 'gates', 'acceptances', 'effects', 'receipts', 'witnesses', 'confirmations', 'boundaries',
  'members', 'contributions', 'unit_versions', 'certificates', 'certificate_dependencies', 'retirements',
  'invalidations', 'recovery_inputs', 'retained', 'retained_tasks', 'unit_forks', 'api_requests', 'api_reservations',
  'workspace_admissions', 'shard_reviews', 'shard_settlements', 'workspace_packages', 'convergence_rounds', 'fork_dependencies',
  'repair_causes', 'repair_retentions', 'repair_inputs', 'repair_scopes', 'audit_files', 'repair_seeds', 'assessments',
  'obligations', 'findings', 'protected_paths', 'package_findings', 'audit_proofs', 'shard_uses', 'audit_rounds',
  'response_rejections', 'repair_recurrences'];

const layout = `
CREATE TABLE sessions(id TEXT PRIMARY KEY, started INTEGER NOT NULL, ended INTEGER, outcome TEXT, error TEXT, interruptedAt INTEGER,
  settings TEXT NOT NULL CHECK(json_valid(settings)), profile TEXT NOT NULL, planning TEXT NOT NULL) STRICT;
CREATE TABLE run(id TEXT PRIMARY KEY, config TEXT NOT NULL, owner TEXT REFERENCES sessions,
  generation INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 0, profile TEXT NOT NULL, planning TEXT NOT NULL) STRICT;
CREATE UNIQUE INDEX only_run ON run((1));
CREATE TABLE sources(fingerprint TEXT PRIMARY KEY, baseline TEXT, digest TEXT NOT NULL, manifest TEXT) STRICT;
CREATE TABLE proposals(id TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES sources, definition TEXT NOT NULL CHECK(json_valid(definition)),
  attempt INTEGER NOT NULL UNIQUE REFERENCES attempts, assignment INTEGER NOT NULL REFERENCES assignments) STRICT;
CREATE TABLE plans(id TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES sources, definition TEXT NOT NULL,
  attempt INTEGER NOT NULL UNIQUE REFERENCES attempts) STRICT;
CREATE TABLE objects(oid TEXT PRIMARY KEY, tree TEXT NOT NULL) STRICT;
CREATE TABLE work(id TEXT PRIMARY KEY, generation INTEGER NOT NULL, stage INTEGER NOT NULL,
  name TEXT NOT NULL, stream TEXT NOT NULL, base INTEGER REFERENCES acceptances, expected INTEGER REFERENCES acceptances,
  plan TEXT, policy TEXT NOT NULL, scope TEXT NOT NULL CHECK(json_valid(scope)), profile TEXT NOT NULL) STRICT;
CREATE TABLE dependencies(work TEXT REFERENCES work, stream TEXT, version INTEGER NOT NULL REFERENCES acceptances,
  PRIMARY KEY(work,stream)) STRICT;
CREATE TABLE composition_inputs(work TEXT REFERENCES work, ordinal INTEGER, preimage INTEGER NOT NULL REFERENCES acceptances,
  delta INTEGER NOT NULL REFERENCES acceptances, PRIMARY KEY(work,ordinal)) STRICT;
CREATE TABLE attempts(id INTEGER PRIMARY KEY, work TEXT NOT NULL REFERENCES work, session TEXT NOT NULL REFERENCES sessions,
  started INTEGER NOT NULL, ended INTEGER, outcome TEXT, feedback TEXT, authored TEXT REFERENCES objects) STRICT;
CREATE INDEX attempts_by_work ON attempts(work,id);
CREATE TABLE assignments(id INTEGER PRIMARY KEY, attempt INTEGER NOT NULL REFERENCES attempts, role TEXT NOT NULL,
  target TEXT NOT NULL, input TEXT NOT NULL, result TEXT) STRICT;
CREATE TABLE response_rejections(assignment INTEGER REFERENCES assignments, attempt INTEGER REFERENCES attempts,
  forwarded INTEGER NOT NULL CHECK(forwarded IN (0,1)), PRIMARY KEY(assignment,attempt)) STRICT;
CREATE TABLE invocations(id TEXT PRIMARY KEY, assignment INTEGER NOT NULL REFERENCES assignments, started INTEGER NOT NULL,
  ended INTEGER, model TEXT NOT NULL, prefix TEXT NOT NULL, prompt TEXT NOT NULL, input INTEGER, output INTEGER,
  cacheRead INTEGER, cacheWrite INTEGER, cost REAL, error TEXT, metadata TEXT, usage TEXT) STRICT;
CREATE TABLE candidates(attempt INTEGER PRIMARY KEY REFERENCES attempts, oid TEXT NOT NULL REFERENCES objects,
  wired TEXT NOT NULL REFERENCES objects, prior INTEGER REFERENCES candidates) STRICT;
CREATE TABLE verifications(id INTEGER PRIMARY KEY, attempt INTEGER NOT NULL REFERENCES candidates, kind TEXT NOT NULL,
  subject TEXT NOT NULL, actual TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, audit INTEGER REFERENCES assignments,
  profile TEXT NOT NULL, unit TEXT) STRICT;
CREATE TABLE audit_proofs(verification INTEGER PRIMARY KEY REFERENCES verifications, identity TEXT NOT NULL,
  reused INTEGER REFERENCES audit_proofs) STRICT;
CREATE INDEX audit_identity ON audit_proofs(identity);
CREATE TABLE audit_rounds(verification INTEGER PRIMARY KEY REFERENCES verifications,
  round INTEGER NOT NULL REFERENCES convergence_rounds) STRICT;
CREATE VIEW audit_sources AS
  SELECT v.id verification,a.id assignment FROM verifications v JOIN assignments a ON a.id=v.audit AND a.attempt=v.attempt
  UNION ALL SELECT p.verification,v.audit FROM audit_proofs p
    JOIN audit_proofs origin ON origin.verification=p.reused AND origin.identity=p.identity
    JOIN verifications v ON v.id=origin.verification JOIN current d ON d.attempt=v.attempt AND d.tree=v.subject
  UNION ALL SELECT r.verification,u.assignment FROM audit_rounds r JOIN shard_uses u USING(round);
CREATE TRIGGER immutable_execution BEFORE UPDATE ON verifications WHEN OLD.ended IS NOT NULL
  BEGIN SELECT RAISE(ABORT,'Immutable verification'); END;
CREATE TRIGGER immutable_response BEFORE UPDATE ON assignments WHEN OLD.result IS NOT NULL
  BEGIN SELECT RAISE(ABORT,'Immutable response'); END;
CREATE TABLE gates(verification INTEGER REFERENCES verifications, name TEXT, passed INTEGER NOT NULL CHECK(passed IN (0,1)),
  diagnostics TEXT NOT NULL, duration REAL NOT NULL CHECK(duration>=0), findings TEXT, waiver TEXT, exitCode INTEGER, binding TEXT,
  PRIMARY KEY(verification,name)) STRICT;
CREATE TABLE assessments(verification INTEGER PRIMARY KEY REFERENCES verifications,
  status TEXT NOT NULL CHECK(status IN ('certified','provisional','blocked'))) STRICT;
CREATE TABLE findings(id INTEGER PRIMARY KEY, attempt INTEGER NOT NULL REFERENCES attempts, code TEXT NOT NULL,
  message TEXT NOT NULL, paths TEXT NOT NULL, obligations TEXT NOT NULL, severity TEXT, category TEXT,
  evidence TEXT, test TEXT CHECK(test IS NULL OR json_valid(test)),
  UNIQUE(attempt,code)) STRICT;
CREATE TABLE repairs(work TEXT REFERENCES work, finding INTEGER REFERENCES findings, alias TEXT NOT NULL,
  PRIMARY KEY(work,finding), UNIQUE(work,alias)) STRICT;
CREATE TABLE repair_packages(assignment INTEGER PRIMARY KEY REFERENCES assignments, base TEXT NOT NULL REFERENCES objects,
  authored TEXT REFERENCES objects, outcome TEXT) STRICT;
CREATE TABLE package_findings(assignment INTEGER REFERENCES repair_packages, finding INTEGER REFERENCES findings,
  PRIMARY KEY(assignment,finding)) STRICT;
CREATE TABLE protected_paths(work TEXT REFERENCES work, path TEXT, oid TEXT NOT NULL REFERENCES objects,
  PRIMARY KEY(work,path)) STRICT;
CREATE TABLE acceptances(id INTEGER PRIMARY KEY, attempt INTEGER NOT NULL UNIQUE REFERENCES attempts,
  disposition TEXT NOT NULL CHECK(disposition IN ('administrative','retain','publish','certify')),
  oid TEXT NOT NULL REFERENCES objects, decided INTEGER NOT NULL) STRICT;
CREATE TABLE effects(acceptance INTEGER REFERENCES acceptances, stream TEXT, PRIMARY KEY(acceptance,stream)) STRICT;
CREATE TABLE applicable(acceptance INTEGER PRIMARY KEY REFERENCES acceptances) STRICT;
CREATE TABLE slots(name TEXT PRIMARY KEY, acceptance INTEGER UNIQUE NOT NULL REFERENCES applicable ON DELETE CASCADE) STRICT;
CREATE TABLE tips(stream TEXT PRIMARY KEY, id INTEGER NOT NULL REFERENCES applicable ON DELETE CASCADE) STRICT;
CREATE TABLE receipts(acceptance INTEGER PRIMARY KEY REFERENCES acceptances, command TEXT NOT NULL, request TEXT NOT NULL UNIQUE) STRICT;
CREATE TABLE contributions(publication INTEGER REFERENCES acceptances, acceptance INTEGER REFERENCES acceptances,
  PRIMARY KEY(publication,acceptance)) STRICT;
CREATE TABLE retirements(publication INTEGER REFERENCES acceptances, stream TEXT, tip INTEGER NOT NULL REFERENCES acceptances,
  PRIMARY KEY(publication,stream)) STRICT;
CREATE TABLE unit_versions(acceptance INTEGER REFERENCES acceptances, unit TEXT, PRIMARY KEY(acceptance,unit)) STRICT;
CREATE TABLE certificates(acceptance INTEGER REFERENCES acceptances, unit TEXT, version INTEGER NOT NULL,
  verification INTEGER NOT NULL REFERENCES verifications, PRIMARY KEY(acceptance,unit),
  FOREIGN KEY(version,unit) REFERENCES unit_versions) STRICT;
CREATE TABLE certificate_dependencies(acceptance INTEGER, unit TEXT, dependency TEXT, certificate INTEGER NOT NULL,
  PRIMARY KEY(acceptance,unit,dependency), FOREIGN KEY(acceptance,unit) REFERENCES certificates,
  FOREIGN KEY(certificate,dependency) REFERENCES certificates) STRICT;
CREATE TABLE obligations(plan TEXT REFERENCES plans, name TEXT, description TEXT NOT NULL, PRIMARY KEY(plan,name)) STRICT;
CREATE TABLE witnesses(acceptance INTEGER REFERENCES acceptances, plan TEXT NOT NULL, obligation TEXT,
  verification INTEGER NOT NULL REFERENCES verifications, PRIMARY KEY(acceptance,obligation),
  FOREIGN KEY(plan,obligation) REFERENCES obligations) STRICT;
CREATE TABLE confirmations(acceptance INTEGER REFERENCES acceptances, finding INTEGER REFERENCES findings,
  verification INTEGER NOT NULL REFERENCES verifications, PRIMARY KEY(acceptance,finding)) STRICT;
CREATE TABLE boundaries(acceptance INTEGER PRIMARY KEY REFERENCES acceptances, name TEXT NOT NULL, parent INTEGER REFERENCES boundaries) STRICT;
CREATE TABLE members(boundary INTEGER REFERENCES boundaries, acceptance INTEGER REFERENCES acceptances,
  PRIMARY KEY(boundary,acceptance)) STRICT;
CREATE TABLE recovery_intents(generation INTEGER PRIMARY KEY, boundary INTEGER NOT NULL REFERENCES boundaries,
  selected TEXT, session TEXT NOT NULL REFERENCES sessions, head INTEGER NOT NULL REFERENCES acceptances,
  profile TEXT NOT NULL, outcome TEXT CHECK(outcome IN ('installed','rejected')), error TEXT) STRICT;
CREATE UNIQUE INDEX pending_intent ON recovery_intents((1)) WHERE outcome IS NULL;
CREATE TRIGGER fixed_selection BEFORE UPDATE ON recovery_intents WHEN OLD.outcome IS NOT NULL OR OLD.generation<>NEW.generation
  OR OLD.boundary<>NEW.boundary OR OLD.selected IS NOT NEW.selected OR OLD.session<>NEW.session
  OR OLD.head<>NEW.head OR OLD.profile<>NEW.profile
  BEGIN SELECT RAISE(ABORT,'Immutable recovery selection'); END;
CREATE TABLE recovery_inputs(generation INTEGER REFERENCES recovery_intents, unit TEXT, task TEXT,
  acceptance INTEGER NOT NULL REFERENCES acceptances, PRIMARY KEY(generation,unit,task)) STRICT;
CREATE TABLE invalidations(generation INTEGER PRIMARY KEY, boundary INTEGER NOT NULL REFERENCES boundaries,
  selected TEXT, session TEXT NOT NULL REFERENCES sessions) STRICT;
CREATE TABLE retained(generation INTEGER, unit TEXT, acceptance INTEGER NOT NULL REFERENCES acceptances,
  PRIMARY KEY(generation,unit)) STRICT;
CREATE TABLE retained_tasks(generation INTEGER, unit TEXT, task TEXT, acceptance INTEGER NOT NULL REFERENCES acceptances,
  PRIMARY KEY(generation,task)) STRICT;
CREATE TABLE exports(id INTEGER PRIMARY KEY, oid TEXT NOT NULL REFERENCES objects, ref TEXT NOT NULL, expected TEXT,
  started INTEGER NOT NULL, ended INTEGER, error TEXT, source TEXT, acceptance INTEGER REFERENCES acceptances) STRICT;
CREATE INDEX work_by_name ON work(name,generation);
CREATE INDEX effects_by_stream ON effects(stream,acceptance);
CREATE INDEX checks_by_attempt ON verifications(attempt,kind);
CREATE INDEX assignments_by_attempt ON assignments(attempt,role);
CREATE INDEX dispatch_by_assignment ON invocations(assignment);
CREATE INDEX checks_by_profile ON verifications(subject,profile,kind);
CREATE INDEX package_by_finding ON package_findings(finding,assignment);
CREATE INDEX attempts_by_session ON attempts(session,outcome);
CREATE INDEX witnesses_by_plan ON witnesses(plan,obligation,acceptance);
CREATE INDEX confirmations_by_finding ON confirmations(finding,acceptance);
CREATE INDEX boundaries_by_name ON boundaries(name,acceptance);
CREATE INDEX consumed ON contributions(acceptance,publication);
CREATE INDEX retirement_by_tip ON retirements(tip);
CREATE INDEX certificates_by_unit ON certificates(unit,acceptance);
CREATE INDEX tips_by_id ON tips(id);
CREATE VIEW decisions AS SELECT a.id,a.oid,o.tree,w.name,w.stage,w.stream,w.generation,w.base,w.expected,w.plan,
  w.policy,w.id work,a.attempt,a.disposition,a.decided FROM acceptances a JOIN attempts t ON t.id=a.attempt
  JOIN work w ON w.id=t.work JOIN objects o ON o.oid=a.oid;
CREATE VIEW current AS SELECT d.* FROM decisions d JOIN applicable p ON p.acceptance=d.id;
CREATE TRIGGER occupy AFTER INSERT ON applicable BEGIN
  INSERT INTO slots SELECT name,id FROM decisions WHERE id=NEW.acceptance;
  INSERT INTO tips SELECT stream,acceptance FROM effects WHERE acceptance=NEW.acceptance
    ON CONFLICT(stream) DO UPDATE SET id=excluded.id WHERE tips.id<excluded.id;
END;
CREATE VIEW object_holders AS
  SELECT oid,'candidate' kind,attempt holder FROM candidates UNION ALL SELECT wired,'wired',attempt FROM candidates
  UNION ALL SELECT oid,'accepted',id FROM acceptances UNION ALL SELECT oid,'protected',work FROM protected_paths
  UNION ALL SELECT base,'package-base',assignment FROM repair_packages
  UNION ALL SELECT authored,'package',assignment FROM repair_packages WHERE authored IS NOT NULL
  UNION ALL SELECT oid,'delivery',id FROM exports UNION ALL SELECT oid,'adoption',id FROM adoptions
  UNION ALL SELECT base,'manifest',attempt FROM repair_manifest UNION ALL SELECT subject,'probe',id FROM repair_probes
  UNION ALL SELECT subject,'rebuild',attempt FROM repair_rebuilds
  UNION ALL SELECT subject,'round',id FROM convergence_rounds;
CREATE VIEW package_decisions AS
  SELECT i.assignment,a.id acceptance FROM repair_inputs i JOIN acceptances a USING(attempt)
  UNION SELECT w.assignment,a.id FROM workspace_admissions w JOIN acceptances a USING(attempt) WHERE w.admitted=1;
CREATE VIEW packages AS SELECT r.work,r.finding,coalesce(a.id,p.acceptance) acceptance FROM repairs r
  LEFT JOIN decisions a ON a.work=r.work LEFT JOIN (
    SELECT DISTINCT finding,acceptance FROM package_decisions JOIN package_findings USING(assignment)
  ) p ON p.finding=r.finding;
CREATE VIEW package_history AS SELECT p.assignment,p.base,p.authored,p.outcome,f.finding,s.attempt,d.acceptance
  FROM repair_packages p JOIN package_findings f USING(assignment) JOIN assignments s ON s.id=p.assignment
  LEFT JOIN package_decisions d ON d.assignment=p.assignment;
${repairSchema}
${convergenceSchema}
${unitSchema}
${operatorSchema}
${immutable.flatMap(table => ['UPDATE', 'DELETE'].map(operation =>
    `CREATE TRIGGER immutable_${table}_${operation} BEFORE ${operation} ON ${table}
     BEGIN SELECT RAISE(ABORT,'Immutable ${table}'); END;`)).join('\n')}
PRAGMA user_version=${version};
`;

export function hash(value: unknown): string {
  return digest('aamf/state/v1', value);
}

function signature(db: DatabaseSync) {
  return hash(db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all());
}

export function open(file: string, readOnly = false): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly, enableForeignKeyConstraints: true });
  const reference = new DatabaseSync(':memory:');
  try {
    reference.exec(layout);
    db.exec('PRAGMA busy_timeout=5000');
    const actual = db.prepare('PRAGMA user_version').get()?.user_version;
    if (!readOnly && actual === 0 && !db.prepare('SELECT 1 FROM sqlite_schema').get()) {
      db.exec(`BEGIN IMMEDIATE;${layout}COMMIT`);
    } else if (actual !== version || signature(db) !== signature(reference)) {
      throw new Error('Incompatible run.db; use the original AAMF version or a fresh state directory');
    }
    if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('Corrupt run.db; restore a known good backup');
    }
    if (!readOnly) db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  } finally {
    reference.close();
  }
}

export interface Writer {
  readonly db: DatabaseSync;
  readonly session: string;
  readonly generation: number;
  readonly runId: string;
  readonly profile: string;
}

export function snapshot<T>(db: DatabaseSync, body: (db: DatabaseSync) => T): T {
  db.exec('BEGIN');
  try {
    const value = body(db);
    if (value instanceof Promise) throw new Error('Asynchronous snapshot');
    return value;
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}

export function atomic<T>(db: DatabaseSync, body: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const before = db.prepare('SELECT total_changes() n').get()?.n;
    const value = body();
    if (value instanceof Promise) throw new Error('Asynchronous transaction');
    if (before !== db.prepare('SELECT total_changes() n').get()?.n) db.exec('UPDATE run SET revision=revision+1');
    db.exec('COMMIT');
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function write<T>(writer: Writer, body: (db: DatabaseSync) => T): T {
  const { db, generation, session } = writer;
  return atomic(db, () => {
    if (!db.prepare(`SELECT 1 FROM run r JOIN sessions s ON s.id=r.owner
      WHERE r.id=? AND r.owner=? AND r.generation=? AND s.profile=? AND s.outcome IS NULL`)
      .get(writer.runId, session, generation, writer.profile)) {
      throw new Error('Stale session or generation');
    }
    return body(db);
  });
}

function isSpec(config: unknown): config is Spec {
  return !!config && typeof config === 'object' && 'projectName' in config && 'pipeline' in config && 'agents' in config;
}

export function configDigest(config: unknown) {
  return digest('aamf/config/v1', isSpec(config) ? binding(config) : config);
}

export function claim(db: DatabaseSync, config: unknown, rewindName?: string): Writer {
  if (isSpec(config)) pinVerificationTools(config);
  const key = configDigest(config);
  const profile = isSpec(config) ? verificationProfile(config) : key;
  const planning = isSpec(config) ? planProfile(config) : key;
  const settings = JSON.stringify(isSpec(config) ? sessionSettings(config) : {});
  return atomic(db, () => {
    const session = randomUUID();
    if (!db.prepare('SELECT 1 FROM run').get()) {
      db.prepare('INSERT INTO run(id,config,profile,planning) VALUES(?,?,?,?)').run(randomUUID(), key, profile, planning);
    }
    const identity = db.prepare('SELECT * FROM run WHERE config=?').get(key);
    if (!identity) throw new Error('Migration configuration changed');
    if (identity.planning !== planning && db.prepare('SELECT 1 FROM proposals').get()) {
      throw new Error('Migration plan configuration changed');
    }
    const pending = db.prepare('SELECT profile FROM recovery_intents WHERE outcome IS NULL').get();
    const affected = identity.profile !== profile && db.prepare('SELECT 1 FROM verifications').get();
    if (pending ? pending.profile !== profile : affected && rewindName !== 'init' && rewindName !== 'plan') {
      throw new Error('Verification profile changed; rewind to init or plan before continuing');
    }
    const now = Date.now();
    db.prepare("UPDATE sessions SET outcome='interrupted',interruptedAt=? WHERE outcome IS NULL").run(now);
    db.exec("UPDATE attempts SET outcome='interrupted' WHERE outcome IS NULL");
    db.exec("UPDATE invocations SET error='interrupted' WHERE ended IS NULL AND error IS NULL");
    db.prepare('INSERT INTO sessions(id,started,settings,profile,planning) VALUES(?,?,?,?,?)')
      .run(session, now, settings, profile, planning);
    db.prepare('UPDATE run SET owner=?,planning=?,profile=?').run(session, planning, affected ? identity.profile : profile);
    return { db, session, runId: String(identity.id), generation: Number(identity.generation), profile };
  });
}

export function finish(writer: Writer, outcome: string, error?: string) {
  write(writer, db => {
    db.prepare(`UPDATE attempts SET outcome=?,ended=?,feedback=? WHERE session=? AND outcome IS NULL`)
      .run(outcome === 'cancelled' ? 'interrupted' : 'error', Date.now(), error ?? null, writer.session);
    db.prepare('UPDATE sessions SET ended=?,outcome=?,error=? WHERE id=?')
      .run(Date.now(), outcome, error ?? null, writer.session);
    db.exec('UPDATE run SET owner=NULL');
  });
}

export function integer(db: DatabaseSync, sql: string, ...values: SQLInputValue[]) {
  return z.number().parse(db.prepare(sql).get(...values)?.n);
}
