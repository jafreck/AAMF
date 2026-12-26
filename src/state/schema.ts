import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { digest } from '../spec.ts';
import * as sql from './sql.generated.ts';
import { unitSchema } from './unit-schema.ts';
import { operatorSchema } from './operator-schema.ts';
import type { Statements } from './transaction.ts';

export { claim, configDigest, finish } from './session.ts';
export { atomic, write, type Writer } from './transaction.ts';

const version = 114;
const immutable = ['sources', 'proposals', 'plans', 'plan_revisions', 'objects', 'dependencies', 'composition_inputs',
  'candidates', 'attempt_spillovers', 'attempt_spillover_units', 'gates', 'acceptances', 'effects', 'witnesses', 'confirmations', 'boundaries',
  'members', 'contributions', 'unit_versions', 'certificates', 'certificate_dependencies', 'retirements',
  'invalidations', 'recovery_inputs', 'retained', 'retained_tasks', 'unit_forks', 'api_requests', 'api_reservations',
  'api_coalesced', 'workspace_admissions', 'shard_reviews', 'shard_settlements', 'workspace_packages', 'convergence_rounds', 'fork_dependencies',
  'repair_causes', 'repair_retentions', 'repair_inputs', 'repair_scopes', 'audit_files', 'repair_seeds',
  'obligations', 'findings', 'protected_paths', 'package_findings', 'shard_uses',
  'response_rejections', 'repair_recurrences', 'invocation_diagnostics', 'limits'];

const layout = `
${sql.RUN_SCHEMA}
${sql.REPAIR_SCHEMA}
${sql.CONVERGENCE_SCHEMA}
${sql.PLAN_REVISIONS_SCHEMA}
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

function layoutSignature() {
  const reference = new DatabaseSync(':memory:');
  try {
    reference.exec(layout);
    return signature(reference);
  } finally {
    reference.close();
  }
}

let expectedSignature: string | undefined;

export function validateSchema(db: DatabaseSync) {
  const actual = db.prepare('PRAGMA user_version').get()?.user_version;
  if (actual !== version || signature(db) !== (expectedSignature ??= layoutSignature())) {
    throw new Error('Incompatible run.db; use the original AAMF version or a fresh state directory');
  }
}

export function validateIntegrity(db: DatabaseSync) {
  if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('Corrupt run.db; restore a known good backup');
  }
}

export function validate(db: DatabaseSync) {
  validateSchema(db);
  validateIntegrity(db);
}

export function open(file: string, readOnly = false): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly, enableForeignKeyConstraints: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const actual = db.prepare('PRAGMA user_version').get()?.user_version;
    if (!readOnly && actual === 0 && !db.prepare('SELECT 1 FROM sqlite_schema').get()) {
      db.exec(`BEGIN IMMEDIATE;${layout}COMMIT`);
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
    if (db.prepare('PRAGMA user_version').get()?.user_version !== version) {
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

export function integer(db: Statements, sql: string, ...values: SQLInputValue[]) {
  return z.number().parse(db.prepare(sql).get(...values)?.n);
}
