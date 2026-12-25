import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const pendingConfirmation = z.object({ finding: z.number(), oid: z.string() });
const repairProbe = z.object({ id: z.number(), kind: z.string(), ended: z.number().nullable() });
const packageHistory = z.object({ acceptance: z.number().nullable() });
const apiReservation = z.object({ request: z.number() });
const certificate = z.object({ unit: z.string(), version: z.number(), assessment: z.string(), acceptance: z.number() });
const unitVersion = z.object({ unit: z.string(), acceptance: z.number() });
const slot = z.object({ name: z.string() });
const auditFile = z.object({ path: z.string(), verification: z.number() });

export function pendingConfirmations(db: DatabaseSync) {
  return z.array(pendingConfirmation).parse(db.prepare('SELECT finding,oid FROM pending_confirmations').all());
}

export function repairProbes(db: DatabaseSync) {
  return z.array(repairProbe).parse(db.prepare('SELECT id,kind,ended FROM repair_probes ORDER BY id').all());
}

export function repairExclusionCount(db: DatabaseSync): number {
  return z.object({ n: z.number() }).parse(db.prepare('SELECT count(*) n FROM repair_exclusions').get()).n;
}

export function packageHistoryRows(db: DatabaseSync, acceptance?: number) {
  const sql = acceptance === undefined
    ? 'SELECT acceptance FROM package_history WHERE acceptance IS NOT NULL'
    : 'SELECT acceptance FROM package_history WHERE acceptance=?';
  const rows = acceptance === undefined ? db.prepare(sql).all() : db.prepare(sql).all(acceptance);
  return z.array(packageHistory).parse(rows);
}

export function apiReservations(db: DatabaseSync) {
  return z.array(apiReservation).parse(db.prepare('SELECT request FROM api_reservations').all());
}

export function certificatesFor(db: DatabaseSync, acceptance?: number) {
  const sql = acceptance === undefined
    ? 'SELECT c.unit,c.version,v.assessment,c.acceptance FROM certificates c JOIN verifications v ON v.id=c.verification ORDER BY c.unit'
    : 'SELECT c.unit,c.version,v.assessment,c.acceptance FROM certificates c JOIN verifications v ON v.id=c.verification WHERE c.acceptance=? ORDER BY c.unit';
  const rows = acceptance === undefined ? db.prepare(sql).all() : db.prepare(sql).all(acceptance);
  return z.array(certificate).parse(rows);
}

export function unitVersionsFor(db: DatabaseSync, acceptance: number) {
  return z.array(unitVersion).parse(db.prepare('SELECT unit,acceptance FROM unit_versions WHERE acceptance=? ORDER BY unit').all(acceptance));
}

export function activeSlots(db: DatabaseSync) {
  return z.array(slot).parse(db.prepare('SELECT name FROM slots').all());
}

export function auditFilesFor(db: DatabaseSync, verification: number) {
  return z.array(auditFile).parse(db.prepare('SELECT path,verification FROM audit_files WHERE verification=? ORDER BY path').all(verification));
}

export function foreignKeyViolations(db: DatabaseSync) {
  return db.prepare('PRAGMA foreign_key_check').all();
}
