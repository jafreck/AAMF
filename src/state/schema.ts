import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { binding, canonical, digest, pinVerificationTools, planProfile, sessionSettings, verificationProfile, type Spec } from '../spec.ts';
import * as sql from './sql.generated.ts';
import { atomic, write, type Statements, type Writer } from './transaction.ts';

export { atomic, write, type Statements, type Writer } from './transaction.ts';

export const SCHEMA_VERSION = 200;

export type SessionOutcome = 'completed' | 'paused' | 'failed' | 'cancelled' | 'blocked' | 'interrupted';

const layout = `${sql.SCHEMA}\nPRAGMA user_version=${SCHEMA_VERSION};\n`;

const runIdentityRow = z.object({
  id: z.string(),
  config: z.string(),
  owner: z.string().nullable(),
  generation: z.number(),
  revision: z.number(),
  profile: z.string(),
  planning: z.string(),
});

const planConstraintsRow = z.object({
  requirements_json: z.string(),
  guidance_json: z.string(),
});

function isSpec(config: unknown): config is Spec {
  return !!config && typeof config === 'object' && 'projectName' in config && 'pipeline' in config && 'agents' in config;
}

export function hash(value: unknown): string {
  return digest('aamf/state/v1', value);
}

export function configDigest(config: unknown): string {
  return digest('aamf/config/v1', isSpec(config) ? binding(config) : config);
}

function signature(db: DatabaseSync): string {
  return hash(db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all());
}

function layoutSignature(): string {
  const reference = new DatabaseSync(':memory:');
  try {
    reference.exec(layout);
    return signature(reference);
  } finally {
    reference.close();
  }
}

let expectedSignature: string | undefined;

export function validateSchema(db: DatabaseSync): void {
  const actual = db.prepare('PRAGMA user_version').get()?.user_version;
  if (actual !== SCHEMA_VERSION || signature(db) !== (expectedSignature ??= layoutSignature())) {
    throw new Error('Incompatible run.db; use the original AAMF version or a fresh state directory');
  }
}

export function validateIntegrity(db: DatabaseSync): void {
  if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('Corrupt run.db; restore a known good backup');
  }
}

export function validate(db: DatabaseSync): void {
  validateSchema(db);
  validateIntegrity(db);
}

export function open(file: string, readOnly = false): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly, enableForeignKeyConstraints: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const actual = db.prepare('PRAGMA user_version').get()?.user_version;
    if (!readOnly && actual === 0 && !db.prepare('SELECT 1 FROM sqlite_schema').get()) {
      db.exec(`BEGIN IMMEDIATE;\n${layout}COMMIT;`);
    }
    validate(db);
    if (!readOnly) db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function reopen(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (db.prepare('PRAGMA user_version').get()?.user_version !== SCHEMA_VERSION) {
      throw new Error('Incompatible run.db; use the original AAMF version or a fresh state directory');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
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

export function integer(db: Statements, query: string, ...values: SQLInputValue[]): number {
  return z.number().parse(db.prepare(query).get(...values)?.n);
}

export function claim(db: DatabaseSync, config: unknown, rewindTarget?: string): Writer {
  if (isSpec(config)) pinVerificationTools(config);
  const key = configDigest(config);
  const profile = isSpec(config) ? verificationProfile(config) : key;
  const planning = isSpec(config) ? planProfile(config) : key;
  const settings = JSON.stringify(isSpec(config) ? sessionSettings(config) : {});
  const requirements = isSpec(config) ? canonical(config.requirements) : key;
  const guidance = isSpec(config) ? canonical(config.guidance) : key;
  return atomic(db, () => {
    const session = randomUUID();
    if (!db.prepare('SELECT 1 FROM runs LIMIT 1').get()) {
      db.prepare('INSERT INTO runs(id,config,profile,planning) VALUES(?,?,?,?)').run(randomUUID(), key, profile, planning);
    }
    const raw = db.prepare('SELECT id,config,owner,generation,revision,profile,planning FROM runs WHERE config=?').get(key);
    if (!raw) throw new Error('Migration configuration changed');
    const identity = runIdentityRow.parse(raw);
    const replanning = rewindTarget === 'init';
    const reskeleton = rewindTarget === 'plan';
    const hasPlans = !!db.prepare('SELECT 1 FROM plans WHERE generation=? LIMIT 1').get(identity.generation);
    const proposalChanged = identity.planning !== planning && hasPlans;
    if (proposalChanged && !replanning && !reskeleton) {
      throw new Error('Migration plan configuration changed; rewind to init or plan before continuing');
    }
    const planRaw = db.prepare('SELECT requirements_json,guidance_json FROM plans WHERE generation=? ORDER BY revision DESC LIMIT 1')
      .get(identity.generation);
    if (planRaw && !replanning) {
      const planRow = planConstraintsRow.parse(planRaw);
      if (canonical(JSON.parse(planRow.requirements_json)) !== requirements) {
        throw new Error('Migration requirements changed; rewind to init before continuing');
      }
      if (canonical(JSON.parse(planRow.guidance_json)) !== guidance) {
        throw new Error('Migration planning guidance changed; rewind to init before continuing');
      }
    }
    const hasGates = !!db.prepare('SELECT 1 FROM gate_runs LIMIT 1').get();
    const profileChanged = identity.profile !== profile && hasGates;
    if (profileChanged && !replanning && !reskeleton) {
      throw new Error('Verification profile changed; rewind to init or plan before continuing');
    }
    const now = Date.now();
    db.prepare("UPDATE sessions SET outcome='interrupted',interrupted_at=? WHERE outcome IS NULL").run(now);
    db.prepare("UPDATE steps SET outcome='interrupted',ended_at=? WHERE outcome IS NULL").run(now);
    db.prepare("UPDATE invocations SET error='interrupted',ended_at=? WHERE ended_at IS NULL AND error IS NULL").run(now);
    db.prepare('INSERT INTO sessions(id,started,settings,profile,planning) VALUES(?,?,?,?,?)')
      .run(session, now, settings, profile, planning);
    const nextPlanning = replanning || reskeleton || !hasPlans ? planning : identity.planning;
    const nextProfile = replanning || reskeleton || !hasGates ? profile : identity.profile;
    db.prepare('UPDATE runs SET owner=?,planning=?,profile=? WHERE id=?')
      .run(session, nextPlanning, nextProfile, identity.id);
    return { db, session, runId: identity.id, generation: identity.generation, profile };
  });
}

export function finish(writer: Writer, outcome: SessionOutcome, error?: string): void {
  write(writer, db => {
    const now = Date.now();
    const stepOutcome = outcome === 'cancelled'
      ? 'cancelled'
      : outcome === 'paused'
        ? 'paused'
        : outcome === 'interrupted'
          ? 'interrupted'
          : 'failed';
    db.prepare('UPDATE steps SET outcome=?,ended_at=?,error=coalesce(error,?) WHERE session=? AND outcome IS NULL')
      .run(stepOutcome, now, error ?? null, writer.session);
    db.prepare('UPDATE invocations SET ended_at=?,error=coalesce(error,?) WHERE ended_at IS NULL AND step_id IN (SELECT id FROM steps WHERE session=?)')
      .run(now, error ?? stepOutcome, writer.session);
    db.prepare('UPDATE sessions SET ended=?,outcome=?,error=? WHERE id=?')
      .run(now, outcome, error ?? null, writer.session);
    db.prepare('UPDATE runs SET owner=NULL WHERE id=?').run(writer.runId);
  });
}
