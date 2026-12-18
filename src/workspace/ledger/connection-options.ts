import type { DatabaseSync } from 'node:sqlite';

export type OpenLedgerConnection = (path: string, readOnly: boolean) => DatabaseSync;

export type LedgerWriteTarget =
  | { readonly kind: 'flow-checkpoint'; readonly flowId: string; readonly completedExecutionIds: readonly string[] }
  | { readonly kind: 'safe-point'; readonly name: string }
  | { readonly kind: 'stage4-handoff'; readonly scope: string };

export interface LedgerWritePoint {
  readonly phase: 'beforeBegin' | 'beforeCommit' | 'afterCommit' | 'afterRollback';
  readonly visibility: 'facts' | 'checkpoint';
  readonly authority: 'claim' | 'owner';
  readonly sessionId?: string;
  readonly target?: LedgerWriteTarget;
}

export function flowCheckpointTarget(flowId: string, snapshot: unknown): LedgerWriteTarget {
  const completed = typeof snapshot === 'object' && snapshot !== null && 'completedExecutionIds' in snapshot
    ? snapshot.completedExecutionIds : undefined;
  return {
    kind: 'flow-checkpoint',
    flowId,
    completedExecutionIds: Array.isArray(completed) ? completed.filter((id): id is string => typeof id === 'string') : [],
  };
}

export interface RunLedgerOptions {
  readonly readOnly?: boolean;
  readonly onWarn?: (message: string) => void;
  readonly openConnection?: OpenLedgerConnection;
  readonly onWrite?: (point: LedgerWritePoint) => void;
}
