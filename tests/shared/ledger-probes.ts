import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const pendingConfirmation = z.object({ finding: z.number(), oid: z.string() });
const repairProbe = z.object({ id: z.number(), kind: z.string(), ended: z.number().nullable() });
const slot = z.object({ name: z.string() });
const unitRow = z.object({ unit: z.string() });
const versionRow = z.object({ version: z.number() });
const countRow = z.object({ n: z.number() });

export function pendingConfirmations(db: DatabaseSync) {
  return z.array(pendingConfirmation).parse(db.prepare('SELECT finding,oid FROM pending_confirmations').all());
}

export function repairProbes(db: DatabaseSync) {
  return z.array(repairProbe).parse(db.prepare('SELECT id,kind,ended FROM repair_probes ORDER BY id').all());
}

export function repairExclusionCount(db: DatabaseSync): number {
  return countRow.parse(db.prepare('SELECT count(*) n FROM repair_exclusions').get()).n;
}

export function activeSlots(db: DatabaseSync) {
  return z.array(slot).parse(db.prepare('SELECT name FROM slots').all());
}

export function foreignKeyViolations(db: DatabaseSync) {
  return db.prepare('PRAGMA foreign_key_check').all();
}

export function unitVersionsFor(db: DatabaseSync, acceptance: number): string[] {
  return z.array(unitRow).parse(db.prepare('SELECT unit FROM unit_versions WHERE acceptance=? ORDER BY unit').all(acceptance))
    .map(row => row.unit);
}

export function certificateVersion(db: DatabaseSync, acceptance: number, unit: string): number | undefined {
  const row = db.prepare('SELECT version FROM certificates WHERE acceptance=? AND unit=?').get(acceptance, unit);
  return row ? versionRow.parse(row).version : undefined;
}

export function apiReservationCount(db: DatabaseSync): number {
  return countRow.parse(db.prepare('SELECT count(*) n FROM api_reservations').get()).n;
}
