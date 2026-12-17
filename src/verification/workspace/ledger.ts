import { randomUUID } from 'node:crypto';
import type { GateResult } from '../../spec/contracts.js';
import type { RunLedger } from '../../workspace/run-ledger.js';

export type GateResultRecorder = Pick<RunLedger, 'recordGateResult'>;

export interface GateResultLedgerContext {
  readonly ledger: GateResultRecorder;
  readonly sessionId?: string;
}

export function recordGateResultsToLedger(
  ctx: GateResultLedgerContext,
  generation: number,
  scopeKind: string,
  scopeId: string,
  results: readonly GateResult[],
  options?: { readonly idPrefix?: string },
): void {
  for (const result of results) {
    ctx.ledger.recordGateResult(generation, {
      id: `${options?.idPrefix ?? scopeKind}:${scopeId}:${result.gateName}:${randomUUID().slice(0, 8)}`,
      scopeKind,
      scopeId,
      gateName: result.gateName,
      treeOid: result.treeOid,
      passed: result.passed,
      findings: result.findings,
      evidence: result.evidence,
      deferred: result.deferred,
      deferralReason: result.deferralReason,
      durationMs: result.durationMs,
      sessionId: ctx.sessionId,
    });
  }
}
