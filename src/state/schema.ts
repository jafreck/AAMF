import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { binding, digest, pinVerificationTools, planProfile, sessionSettings, verificationProfile, type Spec } from '../spec.ts';
import * as sql from './sql.generated.ts';
import { unitSchema } from './unit-schema.ts';
import { operatorSchema } from './operator-schema.ts';

const version = 103;
const immutable = ['sources', 'proposals', 'plans', 'objects', 'dependencies', 'composition_inputs',
  'candidates', 'gates', 'acceptances', 'effects', 'receipts', 'witnesses', 'confirmations', 'boundaries',
  'members', 'contributions', 'unit_versions', 'certificates', 'certificate_dependencies', 'retirements',
  'invalidations', 'recovery_inputs', 'retained', 'retained_tasks', 'unit_forks', 'api_requests', 'api_reservations',
  'workspace_admissions', 'shard_reviews', 'shard_settlements', 'workspace_packages', 'convergence_rounds', 'fork_dependencies',
  'repair_causes', 'repair_retentions', 'repair_inputs', 'repair_scopes', 'audit_files', 'repair_seeds', 'assessments',
  'obligations', 'findings', 'protected_paths', 'package_findings', 'audit_proofs', 'shard_uses', 'audit_rounds',
  'response_rejections', 'repair_recurrences'];

const layout = `
${sql.RUN_SCHEMA}
${sql.REPAIR_SCHEMA}
${sql.CONVERGENCE_SCHEMA}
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

export function reopen(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (db.prepare('PRAGMA user_version').get()?.user_version !== version) {
      throw new Error('Incompatible run.db; use the original AAMF version or a fresh state directory');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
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
