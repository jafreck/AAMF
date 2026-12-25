import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const pendingConfirmation = z.object({ finding: z.number(), oid: z.string() });
const repairProbe = z.object({ id: z.number(), kind: z.string(), ended: z.number().nullable() });
const packageHistory = z.object({ acceptance: z.number().nullable() });
const slot = z.object({ name: z.string() });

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

export function activeSlots(db: DatabaseSync) {
  return z.array(slot).parse(db.prepare('SELECT name FROM slots').all());
}

export function foreignKeyViolations(db: DatabaseSync) {
  return db.prepare('PRAGMA foreign_key_check').all();
}
