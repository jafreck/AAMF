import { blockingFinding, isDeferredFinding, ResponseCorrection, type Assignment, type CheckedDispatch, type CheckedResult,
  type Dispatch, type Issue, type Result } from '../contracts.ts';

export { responseSchema } from './role-context.ts';

function unique(items: readonly string[], label: string) {
  if (new Set(items).size !== items.length) throw new ResponseCorrection(`Duplicate ${label}`);
}

export function reportsFailure(work: Assignment, value: { status: Result['status']; findings: Pick<Issue, 'severity' | 'deferredToStage'>[] }) {
  if (value.status === 'failed') return true;
  if (work.role === 'auditor') {
    const active = value.findings.filter(finding => !isDeferredFinding(finding, work.stage));
    return active.some(finding => finding.severity !== 'info');
  }
  return value.findings.some(blockingFinding);
}

export function validateClaims(_work: Assignment, value: Result): asserts value is CheckedResult {
  unique(value.findings.map(finding => finding.id), 'finding');
  if (value.findings.some(finding => finding.deferredToStage !== undefined && blockingFinding(finding))) {
    throw new ResponseCorrection('Only minor or info findings may set deferredToStage');
  }
  unique(value.witnessed, 'witness');
  if (value.outputFiles) unique(value.outputFiles, 'output file');
  if (value.outOfScopeEdits) unique(value.outOfScopeEdits.map(item => item.path), 'out-of-scope edit');
  if (value.spilloverReview) unique(value.spilloverReview.map(item => item.path), 'spillover review');
}

export function checked(dispatch: Dispatch): CheckedDispatch {
  return async (work, { validateResponse, ...env }, accounting) => {
    const output = await dispatch(work, env, accounting);
    validateClaims(work, output);
    await validateResponse?.(output);
    return output;
  };
}
