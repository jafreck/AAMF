import { randomUUID } from 'node:crypto';
import type { GateResult } from '../../spec/contracts.js';
import type { RecordGateResultInput, RunLedger } from '../../workspace/run-ledger.js';
import type { GateRunSummary } from '../gate-runner.js';

export type GateResultRecorder = Pick<RunLedger, 'recordGateDisposition' | 'getGateResult' | 'beginVerification' | 'endVerification'>;

export interface GateResultLedgerContext {
  readonly ledger: GateResultRecorder;
  readonly sessionId?: string;
  getActivity?(): { readonly spanId: string; readonly stage: number; readonly lifecycle?: 'spine' | 'integrate' } | undefined;
}

function gateReceiptInput(
  ctx: GateResultLedgerContext,
  scopeKind: string,
  scopeId: string,
  result: GateResult,
  id: string,
  stage: number | undefined,
  spanId: string | undefined,
): RecordGateResultInput {
  return {
      id,
      stage,
      spanId,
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
}

export function taskVerificationScope(ctx: GateResultLedgerContext, unitId: string, taskId: string) {
  const lifecycle = ctx.getActivity?.()?.lifecycle;
  return { stage: 3, kind: lifecycle ?? 'task', id: lifecycle ? unitId : taskId };
}

export function recordGateDispositionToLedger(
  ctx: GateResultLedgerContext, generation: number, scopeKind: string, scopeId: string, result: GateResult,
  decisionKind: 'deferral' | 'assurance', decisionContext: string, stage?: number,
): void {
  const activity = ctx.getActivity?.();
  const selectedStage = stage ?? activity?.stage;
  const input = gateReceiptInput(ctx, scopeKind, scopeId, {
    ...result, evidence: { ...result.evidence, decisionContext },
  }, randomUUID(), selectedStage, activity?.stage === selectedStage ? activity?.spanId : undefined);
  ctx.ledger.recordGateDisposition(generation, { ...input, decisionKind, sourceGateId: null });
}

export function recordGateResultsToLedger(
  ctx: GateResultLedgerContext,
  generation: number,
  scopeKind: string,
  scopeId: string,
  results: readonly GateResult[],
): void {
  for (const result of results) {
    const recorded = result.gateReceiptId === undefined ? undefined : ctx.ledger.getGateResult(result.gateReceiptId);
    if (!recorded?.verificationId || recorded.verificationId !== result.verificationId || recorded.treeOid !== result.treeOid
      || recorded.gateName !== result.gateName || recorded.scopeKind !== scopeKind || recorded.scopeId !== scopeId
      || recorded.generation !== generation || recorded.sessionId !== ctx.sessionId) {
      throw new Error(`Missing or mismatched execution receipt for gate ${result.gateName}`);
    }
    if (recorded.passed === result.passed && recorded.deferred === (result.deferred ?? false)) continue;
    const activity = ctx.getActivity?.();
    const input = gateReceiptInput(ctx, scopeKind, scopeId, result, randomUUID(), recorded.stage,
      activity?.stage === recorded.stage ? activity?.spanId : undefined);
    ctx.ledger.recordGateDisposition(generation, { ...input, decisionKind: result.deferred ? 'deferral' : 'assurance', sourceGateId: recorded.id });
  }
}

export async function runRecordedGate(
  ctx: GateResultLedgerContext, generation: number, scope: ExecutionScope, run: () => Promise<GateResult>,
): Promise<GateResult> {
  const summary = await runRecordedGateExecution(ctx, generation, scope, async () => {
    const result = await run();
    return { passed: result.passed, results: [result] };
  });
  return summary.results[0]!;
}

type ExecutionScope = {
  readonly kind: string; readonly id: string; readonly treeOid: string; readonly stage: number | null;
  readonly verificationTreeOid?: string;
  readonly profileId?: string; readonly cold?: boolean;
};

type ExecutionOutcome = Pick<GateRunSummary, 'passed' | 'results'> & {
  readonly executionResults?: readonly GateResult[];
};

export async function runRecordedGateExecution<T extends ExecutionOutcome>(
  ctx: GateResultLedgerContext,
  generation: number,
  scope: ExecutionScope,
  run: () => Promise<T>,
  decorate?: (summary: Pick<GateRunSummary, 'passed' | 'results'>, id: string) => readonly GateResult[],
): Promise<GateRunSummary & Omit<T, keyof GateRunSummary | 'executionResults'>> {
  const activity = ctx.getActivity?.();
  const stage = scope.stage ?? undefined;
  const spanId = activity?.stage === stage ? activity?.spanId : undefined;
  const id = ctx.ledger.beginVerification(generation, {
    stage: scope.stage, scopeKind: scope.kind, scopeId: scope.id, treeOid: scope.treeOid, spanId: spanId ?? null,
    verificationTreeOid: scope.verificationTreeOid,
    profileId: scope.profileId, cold: scope.cold,
  });
  let summary: T;
  try {
    summary = await run();
  } catch (error) {
    ctx.ledger.endVerification(generation, id, false, []);
    throw error;
  }
  const { executionResults, results: visibleResults, passed, ...additionalSummary } = summary;
  const allResults = executionResults ?? visibleResults;
  const recordedResults = (decorate?.({ ...summary, results: allResults }, id) ?? allResults).map((result, index) => ({
    ...result, verificationId: id, gateReceiptId: `${id}:${index}`,
  }));
  ctx.ledger.endVerification(generation, id, passed,
    recordedResults.map(result => gateReceiptInput(ctx, scope.kind, scope.id, result, result.gateReceiptId, stage, spanId)));
  const byResult = executionResults ? new Map(allResults.map((result, index) => [result, recordedResults[index]!])) : undefined;
  const results = byResult ? visibleResults.map(result => byResult.get(result)!) : recordedResults;
  const extras = additionalSummary as Omit<T, keyof GateRunSummary | 'executionResults'>;
  return {
    ...extras, passed, treeOid: scope.treeOid, results, failedResults: results.filter(result => !result.passed),
    totalDurationMs: results.reduce((duration, result) => duration + result.durationMs, 0),
  };
}
