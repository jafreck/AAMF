import type { DatabaseSync } from 'node:sqlite';

export type OpenLedgerConnection = (path: string, readOnly: boolean) => DatabaseSync;

export interface LedgerWritePoint {
  readonly phase: 'beforeBegin' | 'beforeCommit' | 'afterCommit' | 'afterRollback';
  readonly visibility: 'facts' | 'checkpoint';
  readonly authority: 'claim' | 'owner';
  readonly sessionId?: string;
}

export interface RunLedgerOptions {
  readonly readOnly?: boolean;
  readonly onWarn?: (message: string) => void;
  readonly openConnection?: OpenLedgerConnection;
  readonly onWrite?: (point: LedgerWritePoint) => void;
}
