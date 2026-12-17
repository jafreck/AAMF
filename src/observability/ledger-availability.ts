import { statSync } from 'node:fs';
import {
  RunLedger, UninitializedLedgerSchemaError, UnsupportedLedgerSchemaError, type RunMetaRow,
} from '../workspace/run-ledger.js';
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

export function readLedgerAvailability(dbPath: string): LedgerAvailability {
  return readOwnedLedger(dbPath, () => undefined).availability;
}

export function readRunInvalidation(dbPath: string): RunInvalidation {
  const { availability, data } = readOwnedLedger(dbPath, (_ledger, marker) => marker);
  if (availability.state !== 'ready') return { state: availability.state };
  if (!data) return { state: 'unreadable' };
  return { state: 'ready', ...data };
}

export function readRunLedger<T>(
  dbPath: string,
  read?: (ledger: RunLedger, meta: RunMetaRow) => T,
): { readonly availability: LedgerAvailability; readonly data?: T } {
  return readOwnedLedger(dbPath, ledger => {
    const meta = ledger.getRunMeta();
    return meta && read?.(ledger, meta);
  });
}

export function readOwnedLedger<T>(
  dbPath: string,
  read: (ledger: RunLedger, marker: NonNullable<ReturnType<RunLedger['getRevision']>>) => T,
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
    const opened = ledger;
    return opened.readSnapshot(() => {
      const marker = opened.getRevision();
      if (!marker) return { availability: { state: 'uninitialized', path: dbPath } };
      return {
        availability: { state: 'ready', path: dbPath },
        data: read(opened, marker),
      };
    });
  } catch (error) {
    if (error instanceof UninitializedLedgerSchemaError) {
      return { availability: { state: 'uninitialized', path: dbPath } };
    }
    if (error instanceof UnsupportedLedgerSchemaError) {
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
