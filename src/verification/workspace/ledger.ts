import { randomUUID } from 'node:crypto';
import type { GateResult } from '../../spec/contracts.js';
import type { RecordGateResultInput, RunLedger } from '../../workspace/run-ledger.js';
import type { GateRunSummary } from '../gate-runner.js';

export type GateResultRecorder = Pick<RunLedger, 'recordGateResult' | 'getGateResult' | 'beginVerification' | 'endVerification'>;

export interface GateResultLedgerContext {
  readonly ledger: GateResultRecorder;
  readonly sessionId?: string;
  getActivity?(): { readonly spanId: string; readonly stage: number } | undefined;
}

export function gateReceiptInputs(
  ctx: GateResultLedgerContext,
  scopeKind: string,
  scopeId: string,
  results: readonly GateResult[],
  options?: { readonly idPrefix?: string; readonly stage?: number },
): RecordGateResultInput[] {
  const activity = ctx.getActivity?.();
  const stage = options?.stage ?? activity?.stage;
  return results.map(result => {
    return {
      id: `${options?.idPrefix ?? scopeKind}:${scopeId}:${result.gateName}:${randomUUID().slice(0, 8)}`,
      stage,
      ...(stage === activity?.stage ? { spanId: activity?.spanId } : {}),
      ...(result.verificationId !== undefined ? { verificationId: result.verificationId } : {}),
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
    };
  });
}

export function recordGateResultsToLedger(
  ctx: GateResultLedgerContext,
  generation: number,
  scopeKind: string,
  scopeId: string,
  results: readonly GateResult[],
  options?: { readonly idPrefix?: string; readonly stage?: number },
): void {
  const decisions = results.filter(result => {
    if (result.gateReceiptId === undefined) return true;
    const recorded = ctx.ledger.getGateResult(result.gateReceiptId);
    if (!recorded || recorded.verificationId !== result.verificationId || recorded.treeOid !== result.treeOid) {
      throw new Error(`Missing or mismatched gate receipt ${result.gateReceiptId}`);
    }
    return recorded.passed !== result.passed || recorded.deferred !== (result.deferred ?? false);
  });
  for (const input of gateReceiptInputs(ctx, scopeKind, scopeId, decisions.map(result => ({
    ...result,
    // A caller can record a new policy disposition without rewriting the gate's actual outcome.
    verificationId: undefined,
    evidence: { ...result.evidence, ...(result.gateReceiptId ? { gateReceiptId: result.gateReceiptId } : {}) },
  })), options)) {
    ctx.ledger.recordGateResult(generation, input);
  }
}

export async function runRecordedGateExecution(
  ctx: GateResultLedgerContext,
  generation: number,
  scope: {
    readonly kind: string; readonly id: string; readonly treeOid: string; readonly stage?: number;
    readonly profileId?: string; readonly cold?: boolean;
  },
  run: () => Promise<Pick<GateRunSummary, 'passed' | 'results'>>,
  decorate?: (summary: Pick<GateRunSummary, 'passed' | 'results'>, id: string) => readonly GateResult[],
): Promise<GateRunSummary> {
  const activity = ctx.getActivity?.();
  const stage = scope.stage ?? activity?.stage;
  const spanId = activity?.stage === stage ? activity?.spanId : undefined;
  const id = ctx.ledger.beginVerification(generation, {
    stage, scopeKind: scope.kind, scopeId: scope.id, treeOid: scope.treeOid, spanId,
    profileId: scope.profileId, cold: scope.cold,
  });
  let summary: Pick<GateRunSummary, 'passed' | 'results'>;
  try {
    summary = await run();
  } catch (error) {
    ctx.ledger.endVerification(generation, id, false, []);
    throw error;
  }
  const results = (decorate?.(summary, id) ?? summary.results).map((result, index) => ({
    ...result, verificationId: id, gateReceiptId: `${id}:${index}`,
  }));
  const inputs = gateReceiptInputs(ctx, scope.kind, scope.id, results, { stage });
  ctx.ledger.endVerification(generation, id, summary.passed,
    inputs.map((input, index) => ({ ...input, id: results[index]!.gateReceiptId })));
  return {
    ...summary, treeOid: scope.treeOid, results, failedResults: results.filter(result => !result.passed),
    totalDurationMs: results.reduce((duration, result) => duration + result.durationMs, 0),
  };
}
