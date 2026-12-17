import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { RunLedger, UnsupportedLedgerSchemaError, type RunMetaRow } from '../workspace/run-ledger.js';

export type LedgerAvailability =
  | { readonly state: 'absent'; readonly path: string }
  | { readonly state: 'uninitialized'; readonly path: string }
  | { readonly state: 'ready'; readonly path: string }
  | { readonly state: 'unreadable'; readonly path: string; readonly error: UnreadableLedgerError }
  | { readonly state: 'unsupported'; readonly path: string; readonly error: UnsupportedLedgerSchemaError };

export class UnreadableLedgerError extends Error {
  constructor(path: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Unable to read run ledger at ${path}: ${detail}`, { cause });
    this.name = 'UnreadableLedgerError';
  }
}

function isEmptyLedger(dbPath: string): boolean {
  let db: DatabaseSync | undefined;
  try {
    // The ledger opener rejects empty databases as unsupported, even though writers may initialize them.
    db = new DatabaseSync(dbPath, { readOnly: true });
    const version = db.prepare('PRAGMA user_version').get()?.['user_version'];
    return version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
  } finally {
    db?.close();
  }
}

export function readLedgerAvailability(dbPath: string): LedgerAvailability {
  return readRunLedger(dbPath).availability;
}

export function readRunLedger<T>(
  dbPath: string,
  read?: (ledger: RunLedger, meta: RunMetaRow) => T,
): { readonly availability: LedgerAvailability; readonly data?: T } {
  let ledger: RunLedger | undefined;
  try {
    let info;
    try {
      info = statSync(dbPath);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return { availability: { state: 'absent', path: dbPath } };
      }
      throw error;
    }
    if (!info.isFile()) throw new Error('Not a regular file');
    if (info.size === 0) return { availability: { state: 'uninitialized', path: dbPath } };

    ledger = new RunLedger(dbPath, { readOnly: true });
    const meta = ledger.getRunMeta();
    if (!meta) return { availability: { state: 'uninitialized', path: dbPath } };
    return {
      availability: { state: 'ready', path: dbPath },
      ...(read ? { data: read(ledger, meta) } : {}),
    };
  } catch (error) {
    if (error instanceof UnsupportedLedgerSchemaError) {
      try {
        if (isEmptyLedger(dbPath)) return { availability: { state: 'uninitialized', path: dbPath } };
      } catch (probeError) {
        return { availability: { state: 'unreadable', path: dbPath, error: new UnreadableLedgerError(dbPath, probeError) } };
      }
      return { availability: { state: 'unsupported', path: dbPath, error } };
    }
    return { availability: { state: 'unreadable', path: dbPath, error: new UnreadableLedgerError(dbPath, error) } };
  } finally {
    ledger?.close();
  }
}

export function throwIfLedgerFailed(ledger: LedgerAvailability): void {
  if (ledger.state === 'unreadable' || ledger.state === 'unsupported') throw ledger.error;
}

export function rethrowInspectionLedgerError(dbPath: string, error: unknown): void {
  const availability = readLedgerAvailability(dbPath);
  if (availability.state === 'absent' || availability.state === 'uninitialized') return;
  throwIfLedgerFailed(availability);
  throw new UnreadableLedgerError(dbPath, error);
}
