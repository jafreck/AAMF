import { statSync } from 'node:fs';
import { InvalidReadCursorError, StaleReadCursorError } from '../workspace/ledger/read-cursor.js';
import { readCommittedLedger, type DashboardReader } from '../workspace/ledger/reader.js';
import { UninitializedLedgerSchemaError, UnsupportedLedgerSchemaError } from '../workspace/ledger/schema.js';
import type { OpenLedgerConnection } from '../workspace/ledger/connection-options.js';
import type { RunInvalidation } from './progress-types.js';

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

export function readRunInvalidation(dbPath: string, openConnection?: OpenLedgerConnection): RunInvalidation {
  const { availability, data } = readDashboardLedger(dbPath, ({ marker: { runId, revision } }) => ({ runId, revision }), openConnection);
  if (availability.state !== 'ready') return { state: availability.state };
  if (!data) return { state: 'unreadable' };
  return { state: 'ready', ...data };
}

export function readDashboardLedger<T>(
  dbPath: string,
  read: (reader: DashboardReader) => T,
  openConnection?: OpenLedgerConnection,
): { readonly availability: LedgerAvailability; readonly data?: T } {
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

    const result = readCommittedLedger(dbPath, read, openConnection);
    return result ? { availability: { state: 'ready', path: dbPath }, data: result.data }
      : { availability: { state: 'uninitialized', path: dbPath } };
  } catch (error) {
    if (error instanceof InvalidReadCursorError || error instanceof StaleReadCursorError) throw error;
    if (error instanceof UninitializedLedgerSchemaError) {
      return { availability: { state: 'uninitialized', path: dbPath } };
    }
    if (error instanceof UnsupportedLedgerSchemaError) {
      return { availability: { state: 'unsupported', path: dbPath, error } };
    }
    return { availability: { state: 'unreadable', path: dbPath, error: new UnreadableLedgerError(dbPath, error) } };
  }
}

export function throwIfLedgerFailed(ledger: LedgerAvailability): void {
  if (ledger.state === 'unreadable' || ledger.state === 'unsupported') throw ledger.error;
}
