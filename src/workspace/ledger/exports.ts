import { num, optStr, str } from './mappers.js';
import type { LedgerSql } from './sql.js';
import { LedgerFactError } from './types.js';

export interface ExportRequestFact {
  readonly generation: number;
  readonly source: string;
  readonly ref: string;
  readonly commitOid: string;
  readonly expectedOld?: string;
}

export interface ExportConfirmation {
  readonly previous?: string;
  readonly changed: boolean;
}

export interface ExportRecord extends ExportRequestFact {
  readonly id: number;
  readonly requestedAt: string;
  readonly confirmation?: ExportConfirmation & { readonly confirmedAt: string };
}

export function recordExportRequest(db: LedgerSql, input: ExportRequestFact): number {
  return Number(db.prepare(`INSERT INTO exports (generation, source, ref, commit_oid, expected_old, requested_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    input.generation, input.source, input.ref, input.commitOid, input.expectedOld ?? null, new Date().toISOString(),
  ).lastInsertRowid);
}

export function confirmExport(db: LedgerSql, id: number, input: ExportConfirmation): void {
  if (db.prepare(`UPDATE exports SET confirmed_at = ?, previous_oid = ?, changed = ?
    WHERE id = ? AND confirmed_at IS NULL`).run(
    new Date().toISOString(), input.previous ?? null, Number(input.changed), id,
  ).changes !== 1) throw new LedgerFactError(`No unconfirmed export request ${id}`);
}

export function listExports(db: LedgerSql): ExportRecord[] {
  return db.prepare('SELECT * FROM exports ORDER BY id').all().map(row => {
    const confirmedAt = optStr(row['confirmed_at']);
    return {
      id: num(row['id']), generation: num(row['generation']), source: str(row['source']),
      ref: str(row['ref']), commitOid: str(row['commit_oid']), expectedOld: optStr(row['expected_old']),
      requestedAt: str(row['requested_at']),
      ...(confirmedAt === undefined ? {} : {
        confirmation: { confirmedAt, previous: optStr(row['previous_oid']), changed: num(row['changed']) === 1 },
      }),
    };
  });
}
