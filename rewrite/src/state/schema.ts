import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

const layout = `
CREATE TABLE sessions(id TEXT PRIMARY KEY, started INTEGER NOT NULL, ended INTEGER, outcome TEXT, error TEXT) STRICT;
CREATE TABLE run(id TEXT PRIMARY KEY, config TEXT NOT NULL, owner TEXT REFERENCES sessions,
  generation INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE sources(fingerprint TEXT PRIMARY KEY, baseline TEXT, digest TEXT NOT NULL) STRICT;
CREATE TABLE plans(id TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES sources, definition TEXT NOT NULL,
  attempt INTEGER NOT NULL REFERENCES attempts) STRICT;
CREATE TABLE objects(oid TEXT PRIMARY KEY, tree TEXT NOT NULL) STRICT;
CREATE TABLE work(id TEXT PRIMARY KEY, generation INTEGER NOT NULL, stage INTEGER NOT NULL,
  name TEXT NOT NULL, stream TEXT NOT NULL, base INTEGER REFERENCES acceptances, expected INTEGER REFERENCES acceptances,
  plan TEXT REFERENCES plans, policy TEXT NOT NULL, scope TEXT NOT NULL, UNIQUE(generation,name,base,expected)) STRICT;
CREATE TABLE dependencies(work TEXT REFERENCES work, stream TEXT, version INTEGER NOT NULL REFERENCES acceptances,
  PRIMARY KEY(work,stream)) STRICT;
CREATE TABLE composition_inputs(work TEXT REFERENCES work, ordinal INTEGER, preimage INTEGER NOT NULL REFERENCES acceptances,
  delta INTEGER NOT NULL REFERENCES acceptances, PRIMARY KEY(work,ordinal)) STRICT;
CREATE TABLE attempts(id INTEGER PRIMARY KEY, work TEXT NOT NULL REFERENCES work, session TEXT NOT NULL REFERENCES sessions,
  started INTEGER NOT NULL, ended INTEGER, outcome TEXT, feedback TEXT, authored TEXT REFERENCES objects) STRICT;
CREATE INDEX attempts_by_work ON attempts(work,id);
CREATE TABLE assignments(id INTEGER PRIMARY KEY, attempt INTEGER NOT NULL REFERENCES attempts, role TEXT NOT NULL,
  target TEXT NOT NULL, input TEXT NOT NULL, result TEXT) STRICT;
CREATE TABLE invocations(id TEXT PRIMARY KEY, assignment INTEGER NOT NULL REFERENCES assignments, started INTEGER NOT NULL,
  ended INTEGER, model TEXT NOT NULL, prefix TEXT NOT NULL, prompt TEXT NOT NULL, input INTEGER, output INTEGER,
  cacheRead INTEGER, cacheWrite INTEGER, cost REAL, error TEXT) STRICT;
CREATE TABLE candidates(attempt INTEGER PRIMARY KEY REFERENCES attempts, oid TEXT NOT NULL REFERENCES objects,
  wired TEXT NOT NULL REFERENCES objects) STRICT;
CREATE TABLE verifications(id INTEGER PRIMARY KEY, attempt INTEGER NOT NULL REFERENCES candidates, kind TEXT NOT NULL,
  subject TEXT NOT NULL, actual TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, audit INTEGER REFERENCES assignments) STRICT;
CREATE TABLE gates(verification INTEGER REFERENCES verifications, name TEXT, passed INTEGER NOT NULL,
  diagnostics TEXT NOT NULL, duration REAL NOT NULL, PRIMARY KEY(verification,name)) STRICT;
CREATE TABLE findings(id INTEGER PRIMARY KEY, attempt INTEGER NOT NULL REFERENCES attempts, code TEXT NOT NULL,
  message TEXT NOT NULL, paths TEXT NOT NULL, obligations TEXT NOT NULL, UNIQUE(attempt,code)) STRICT;
CREATE TABLE repairs(work TEXT REFERENCES work, finding INTEGER REFERENCES findings, PRIMARY KEY(work,finding)) STRICT;
CREATE TABLE repair_packages(assignment INTEGER PRIMARY KEY REFERENCES assignments, base TEXT NOT NULL REFERENCES objects,
  authored TEXT REFERENCES objects, outcome TEXT) STRICT;
CREATE TABLE package_findings(assignment INTEGER REFERENCES repair_packages, finding INTEGER REFERENCES findings,
  PRIMARY KEY(assignment,finding)) STRICT;
CREATE TABLE protected_paths(work TEXT REFERENCES work, path TEXT, oid TEXT NOT NULL REFERENCES objects,
  PRIMARY KEY(work,path)) STRICT;
CREATE TABLE acceptances(id INTEGER PRIMARY KEY, attempt INTEGER NOT NULL UNIQUE REFERENCES attempts, disposition TEXT NOT NULL,
  oid TEXT NOT NULL REFERENCES objects, decided INTEGER NOT NULL) STRICT;
CREATE TABLE effects(acceptance INTEGER REFERENCES acceptances, stream TEXT, PRIMARY KEY(acceptance,stream)) STRICT;
CREATE TABLE applicable(acceptance INTEGER PRIMARY KEY REFERENCES acceptances) STRICT;
CREATE TABLE receipts(acceptance INTEGER PRIMARY KEY REFERENCES acceptances, command TEXT NOT NULL) STRICT;
CREATE TABLE obligations(plan TEXT REFERENCES plans, name TEXT, description TEXT NOT NULL, PRIMARY KEY(plan,name)) STRICT;
CREATE TABLE witnesses(acceptance INTEGER REFERENCES acceptances, plan TEXT NOT NULL, obligation TEXT,
  verification INTEGER NOT NULL REFERENCES verifications, PRIMARY KEY(acceptance,obligation),
  FOREIGN KEY(plan,obligation) REFERENCES obligations) STRICT;
CREATE TABLE confirmations(acceptance INTEGER REFERENCES acceptances, finding INTEGER REFERENCES findings,
  verification INTEGER NOT NULL REFERENCES verifications, PRIMARY KEY(acceptance,finding)) STRICT;
CREATE TABLE boundaries(acceptance INTEGER PRIMARY KEY REFERENCES acceptances, name TEXT NOT NULL) STRICT;
CREATE TABLE members(boundary INTEGER REFERENCES boundaries, acceptance INTEGER REFERENCES acceptances,
  PRIMARY KEY(boundary,acceptance)) STRICT;
CREATE TABLE invalidations(generation INTEGER PRIMARY KEY, boundary INTEGER NOT NULL REFERENCES boundaries,
  selected TEXT, session TEXT NOT NULL REFERENCES sessions) STRICT;
CREATE TABLE retained(generation INTEGER, unit TEXT, acceptance INTEGER NOT NULL REFERENCES acceptances,
  PRIMARY KEY(generation,unit)) STRICT;
CREATE TABLE retained_tasks(generation INTEGER, unit TEXT, task TEXT, acceptance INTEGER NOT NULL REFERENCES acceptances,
  PRIMARY KEY(generation,task)) STRICT;
CREATE TABLE exports(id INTEGER PRIMARY KEY, oid TEXT NOT NULL REFERENCES objects, ref TEXT NOT NULL, expected TEXT,
  started INTEGER NOT NULL, ended INTEGER, error TEXT) STRICT;
CREATE INDEX work_by_name ON work(name,generation);
CREATE INDEX effects_by_stream ON effects(stream,acceptance);
CREATE INDEX checks_by_attempt ON verifications(attempt,kind);
CREATE INDEX assignments_by_attempt ON assignments(attempt,role);
CREATE INDEX dispatch_by_assignment ON invocations(assignment);
CREATE VIEW decisions AS SELECT a.id,a.oid,o.tree,w.name,w.stage,w.stream,w.generation,w.base,w.expected,w.plan,
  w.policy,w.id work,a.attempt,a.disposition,a.decided FROM acceptances a JOIN attempts t ON t.id=a.attempt
  JOIN work w ON w.id=t.work JOIN objects o ON o.oid=a.oid;
CREATE VIEW current AS SELECT d.* FROM decisions d JOIN applicable p ON p.acceptance=d.id;
CREATE VIEW tips AS SELECT e.stream,max(e.acceptance) id FROM effects e JOIN applicable p USING(acceptance) GROUP BY e.stream;
CREATE VIEW packages AS SELECT r.work,r.finding,a.id acceptance FROM repairs r
  LEFT JOIN decisions a ON a.work=r.work;
CREATE VIEW package_history AS SELECT p.assignment,p.base,p.authored,p.outcome,f.finding,s.attempt,d.id acceptance
  FROM repair_packages p JOIN package_findings f USING(assignment) JOIN assignments s ON s.id=p.assignment
  LEFT JOIN decisions d ON d.attempt=s.attempt;
PRAGMA user_version=100;
`;

export function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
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
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (!readOnly && version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema').get()) {
      db.exec(`BEGIN IMMEDIATE;${layout}COMMIT`);
    } else if (version !== 100 || signature(db) !== signature(reference)) {
      throw new Error('Incompatible run.db; use the original AAMF version or a fresh state directory');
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
    db.exec('ROLLBACK');
    throw error;
  }
}

export function write<T>(writer: Writer, body: (db: DatabaseSync) => T): T {
  const { db, generation, session } = writer;
  return atomic(db, () => {
    if (!db.prepare('SELECT 1 FROM run WHERE owner=? AND generation=?').get(session, generation)) {
      throw new Error('Stale session or generation');
    }
    return body(db);
  });
}

export function claim(db: DatabaseSync, config: unknown): Writer {
  return atomic(db, () => {
    const session = randomUUID();
    const digest = hash(config);
    if (!db.prepare('SELECT 1 FROM run').get()) {
      db.prepare('INSERT INTO run(id,config) VALUES(?,?)').run(randomUUID(), digest);
    }
    const identity = z.object({ id: z.string(), generation: z.number() }).safeParse(
      db.prepare('SELECT * FROM run WHERE config=?').get(digest));
    if (!identity.success) throw new Error('Migration configuration changed');
    db.exec(`UPDATE sessions SET outcome='interrupted' WHERE outcome IS NULL;
      UPDATE attempts SET outcome='interrupted' WHERE outcome IS NULL;
      UPDATE invocations SET error='interrupted' WHERE ended IS NULL AND error IS NULL`);
    db.prepare('INSERT INTO sessions(id,started) VALUES(?,?)').run(session, Date.now());
    db.prepare('UPDATE run SET owner=?').run(session);
    return { db, session, runId: identity.data.id, generation: identity.data.generation };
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
