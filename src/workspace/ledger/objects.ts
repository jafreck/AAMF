/**
 * Immutable unit versions and Git object retention facts for `run.db`.
 *
 * @module workspace/ledger/objects
 */

import type { LedgerSql } from './sql.js';
import { optNum, str, num } from './mappers.js';
import { UnitVersionConflictError, type ObjectPin, type UnitVersionBinding } from './types.js';

/** Holder of the run head pin. Every accepted publication is an ancestor of the head. */
export const HEAD_PIN_HOLDER = 'head';

export function recordUnitVersionOp(db: LedgerSql, binding: UnitVersionBinding): void {
  if (!Number.isInteger(binding.version) || binding.version < 1) {
    throw new Error(`Invalid unit version for ${binding.unitId}: ${binding.version}`);
  }
  const existing = db.prepare('SELECT commit_oid FROM unit_versions WHERE unit_id = ? AND version = ?')
    .get(binding.unitId, binding.version);
  if (existing) {
    const actual = str(existing['commit_oid']);
    if (actual !== binding.commitOid) {
      throw new UnitVersionConflictError(binding.unitId, binding.version, binding.commitOid, actual);
    }
    return;
  }
  db.prepare('INSERT INTO unit_versions (unit_id, version, commit_oid) VALUES (?, ?, ?)')
    .run(binding.unitId, binding.version, binding.commitOid);
}

export function getUnitVersionRow(db: LedgerSql, unitId: string, version: number): string | undefined {
  const row = db.prepare('SELECT commit_oid FROM unit_versions WHERE unit_id = ? AND version = ?').get(unitId, version);
  return row ? str(row['commit_oid']) : undefined;
}

export function listUnitVersionRows(db: LedgerSql, unitId?: string): UnitVersionBinding[] {
  const rows = unitId === undefined
    ? db.prepare('SELECT unit_id, version, commit_oid FROM unit_versions ORDER BY unit_id, version').all()
    : db.prepare('SELECT unit_id, version, commit_oid FROM unit_versions WHERE unit_id = ? ORDER BY version').all(unitId);
  return rows.map(row => ({ unitId: str(row['unit_id']), version: num(row['version']), commitOid: str(row['commit_oid']) }));
}

export function nextUnitVersionRow(db: LedgerSql, unitId: string): number {
  const row = db.prepare(`SELECT MAX(v) AS v FROM (
      SELECT MAX(version) AS v FROM unit_versions WHERE unit_id = ?1
      UNION ALL SELECT unit_version AS v FROM units WHERE unit_id = ?1)`).get(unitId);
  return (optNum(row?.['v']) ?? 0) + 1;
}

/** Replace the objects held by `holder`. */
export function retainObjectsOp(db: LedgerSql, holder: string, oids: readonly string[], generation?: number): void {
  db.prepare('DELETE FROM object_pins WHERE holder = ?').run(holder);
  const insert = db.prepare('INSERT OR IGNORE INTO object_pins (holder, oid, generation) VALUES (?, ?, ?)');
  for (const oid of oids) insert.run(holder, oid, generation ?? null);
}

export function releaseObjectsOp(db: LedgerSql, holder: string): void {
  db.prepare('DELETE FROM object_pins WHERE holder = ?').run(holder);
}

export function releaseGenerationObjectsOp(db: LedgerSql): void {
  db.prepare('DELETE FROM object_pins WHERE generation IS NOT NULL').run();
}

export function listObjectPinRows(db: LedgerSql): ObjectPin[] {
  return db.prepare('SELECT holder, oid, generation FROM object_pins ORDER BY holder, oid').all().map(row => {
    const generation = optNum(row['generation']);
    return { holder: str(row['holder']), oid: str(row['oid']), ...(generation !== undefined ? { generation } : {}) };
  });
}

export function isObjectPinnedRow(db: LedgerSql, oid: string): boolean {
  return db.prepare('SELECT 1 FROM object_pins WHERE oid = ? LIMIT 1').get(oid) !== undefined;
}
