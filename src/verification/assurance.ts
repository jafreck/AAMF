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
  openAuditDebtUnits,
  settledAuditDebtIds,
  type ClosureReport,
  type UnitEvidenceTrees,
} from './obligation-ledger.js';
import { explainAssuranceLevel } from './oracle.js';

export interface EvaluateObligationClosureInput {
  readonly obligations: readonly ObligationRecord[];
  readonly expectedTreeOid?: string;
  readonly unitCertificates?: readonly UnitCertificate[];
  readonly safePoints?: readonly SafePointRecord[];
  readonly unitEvidenceTrees?: UnitEvidenceTrees;
  readonly historicalUnitEvidence?: UnitEvidenceTrees;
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

function resolveUnitEvidenceTrees(
  input: Pick<EvaluateObligationClosureInput, 'unitCertificates' | 'unitEvidenceTrees'>,
): UnitEvidenceTrees | undefined {
  if (input.unitEvidenceTrees !== undefined) return input.unitEvidenceTrees;
  if (!input.unitCertificates || input.unitCertificates.length === 0) return undefined;
  return new Map(input.unitCertificates.map((cert) => [cert.unitId, cert.treeOid]));
}

function resolveHistoricalUnitEvidence(
  input: Pick<EvaluateObligationClosureInput, 'safePoints' | 'historicalUnitEvidence'>,
): UnitEvidenceTrees | undefined {
  if (input.historicalUnitEvidence !== undefined) return input.historicalUnitEvidence;
  if (!input.safePoints || input.safePoints.length === 0) return undefined;
  const map = new Map<string, string>();
  for (const sp of input.safePoints) {
    for (const cert of sp.unitCerts) {
      map.set(cert.treeOid, cert.unitId);
    }
  }
  return map.size > 0 ? map : undefined;
}

/**
 * Evaluate tree-bound obligation closure using the canonical unit-certificate
 * and historical safe-point evidence rules.
 */
export function evaluateObligationClosure(input: EvaluateObligationClosureInput): ClosureReport {
  return computeObligationClosure(
    input.obligations,
    input.expectedTreeOid || undefined,
    resolveUnitEvidenceTrees(input),
    resolveHistoricalUnitEvidence(input),
  );
}

/**
 * Single authoritative assurance evaluation combining tree-bound obligation
 * closure, unsettled provisional audit-debt detection, and gate verification on
 * the exact `finalTreeOid`.
 */
export function evaluateRunAssurance(input: EvaluateRunAssuranceInput): RunAssuranceEvaluation {
  const expectedTreeOid = input.expectedTreeOid ?? (input.finalTreeOid || undefined);
  const closure = evaluateObligationClosure({
    obligations: input.obligations,
    ...(expectedTreeOid !== undefined ? { expectedTreeOid } : {}),
    ...(input.unitCertificates !== undefined ? { unitCertificates: input.unitCertificates } : {}),
    ...(input.safePoints !== undefined ? { safePoints: input.safePoints } : {}),
    ...(input.unitEvidenceTrees !== undefined ? { unitEvidenceTrees: input.unitEvidenceTrees } : {}),
    ...(input.historicalUnitEvidence !== undefined ? { historicalUnitEvidence: input.historicalUnitEvidence } : {}),
  });
  const debtUnits = openAuditDebtUnits(
    input.unitCertificates ?? [],
    input.obligations,
    expectedTreeOid,
  );
  const explanation = explainAssuranceLevel({
    verificationProfileId: input.verificationProfileId,
    finalTreeOid: input.finalTreeOid,
    gateResults: input.gateResults,
    obligationClosure: closure,
    ...(input.operatorOraclePassed !== undefined ? { operatorOraclePassed: input.operatorOraclePassed } : {}),
    openAuditDebtUnits: debtUnits,
    settledAuditDebtIds: settledAuditDebtIds(input.unitCertificates ?? [], input.obligations, expectedTreeOid),
  });
  return {
    level: explanation.level,
    reasons: explanation.reasons,
    closure,
    openAuditDebtUnits: debtUnits,
  };
}
