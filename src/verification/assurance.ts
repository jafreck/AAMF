/**
 * Single authoritative assurance and obligation-closure evaluator shared across
 * Stage 5 certification (`safe/verified` and `safe/final`), `ReportGenerator`,
 * run-state projection, and node inspection.
 *
 * @module verification/assurance
 */

import type {
  AssuranceLevel,
  GateResult,
  ObligationRecord,
  SafePointRecord,
  UnitCertificate,
} from '../spec/contracts.js';
import {
  computeObligationClosure,
  evaluateAuditDebt,
  type ClosureReport,
} from './obligation-ledger.js';
import { explainAssuranceLevel } from './oracle.js';

export interface EvaluateObligationClosureInput {
  readonly obligations: readonly ObligationRecord[];
  readonly expectedTreeOid?: string;
  readonly unitCertificates?: readonly UnitCertificate[];
  readonly safePoints?: readonly SafePointRecord[];
}

export interface EvaluateRunAssuranceInput extends EvaluateObligationClosureInput {
  readonly verificationProfileId: string;
  readonly finalTreeOid: string;
  readonly gateResults: readonly GateResult[];
  readonly operatorOraclePassed?: boolean;
}

export interface RunAssuranceEvaluation {
  readonly level: AssuranceLevel;
  readonly reasons: readonly string[];
  readonly closure: ClosureReport;
  readonly openAuditDebtUnits: readonly string[];
}

/**
 * Evaluate tree-bound obligation closure using the canonical unit-certificate
 * and historical safe-point evidence rules.
 */
export function evaluateObligationClosure(input: EvaluateObligationClosureInput): ClosureReport {
  return computeObligationClosure(
    input.obligations,
    input.expectedTreeOid || undefined,
    input.unitCertificates,
    input.safePoints?.flatMap(point => point.unitCerts),
  );
}

/**
 * Single authoritative assurance evaluation combining tree-bound obligation
 * closure, unsettled provisional audit-debt detection, and gate verification on
 * the exact `finalTreeOid`.
 */
export function evaluateRunAssurance(input: EvaluateRunAssuranceInput): RunAssuranceEvaluation {
  const expectedTreeOid = input.expectedTreeOid ?? (input.finalTreeOid || undefined);
  const closure = evaluateObligationClosure({ ...input, expectedTreeOid });
  const debt = evaluateAuditDebt(input.unitCertificates ?? [], input.obligations, expectedTreeOid);
  const explanation = explainAssuranceLevel({
    verificationProfileId: input.verificationProfileId,
    finalTreeOid: input.finalTreeOid,
    gateResults: input.gateResults,
    obligationClosure: closure,
    ...(input.operatorOraclePassed !== undefined ? { operatorOraclePassed: input.operatorOraclePassed } : {}),
    ...debt,
  });
  return {
    level: explanation.level,
    reasons: explanation.reasons,
    closure,
    openAuditDebtUnits: debt.openAuditDebtUnits,
  };
}
