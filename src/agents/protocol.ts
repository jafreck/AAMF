import { allowsSoftScope, blockingFinding, exactMembers, inScope, isDeferredFinding, ResponseCorrection, type Assignment, type CheckedDispatch, type CheckedResult,
  type Dispatch, type Issue, type Result } from '../contracts.ts';

export { responseSchema } from './role-context.ts';

function unique(items: readonly string[], label: string) {
  if (new Set(items).size !== items.length) throw new ResponseCorrection(`Duplicate ${label}`);
}

export function reportsFailure(work: Assignment, value: { status: Result['status']; findings: Pick<Issue, 'severity' | 'deferredToStage'>[] }) {
  if (value.status === 'failed') return true;
  if (work.role === 'auditor') {
    const active = value.findings.filter(finding => !isDeferredFinding(finding, work.stage));
    return work.job !== 'discovery' && work.job !== 'verdict' ? active.length > 0 : active.some(blockingFinding);
  }
  return value.findings.some(blockingFinding);
}

function validateOwnership(work: Assignment, value: Result, findings: string[]) {
  const obligations = value.witnessed.concat(value.findings.flatMap(finding => finding.obligations));
  const references = [...value.confirmed ?? [], ...value.scopeRequests?.map(request => request.id) ?? []];
  if (obligations.some(id => !work.obligations.includes(id)) || references.some(id => !findings.includes(id))) {
    throw new ResponseCorrection('Claim outside assignment');
  }
}

function validateFiles(
  work: Assignment,
  { apiChangeRequest, replanRequest, scopeRequests = [], outputFiles = [], checkedFiles = [] }: Result,
  readOnly: boolean,
) {
  unique(checkedFiles, 'checked file');
  unique(outputFiles, 'output file');
  unique(scopeRequests.map(request => request.id), 'scope request');
  if ((apiChangeRequest || replanRequest || scopeRequests.length) && outputFiles.length) {
    throw new ResponseCorrection('A request must not include edits');
  }
  const softScope = allowsSoftScope(work.role, readOnly);
  if (checkedFiles.some(file => !inScope(work.scope, file))
    || (!softScope && outputFiles.some(file => !inScope(work.scope, file)))) {
    throw new ResponseCorrection('File outside assignment scope');
  }
}

function validateCitations({ witnessed, confirmed = [], citations = [], checkedFiles = [] }: Result) {
  unique(witnessed, 'witness');
  unique(confirmed, 'confirmation');
  const claims = witnessed.concat(confirmed);
  if (citations.some(cite => !claims.includes(cite.id) || !checkedFiles.includes(cite.path))
    || claims.some(key => !citations.some(cite => cite.id === key))) {
    throw new ResponseCorrection('Invalid or missing citation: cite each witnessed/confirmed id on a checked file');
  }
}

export function validateClaims(work: Assignment, value: Result, readOnly: boolean): asserts value is CheckedResult {
  const findings = work.findings.map(finding => finding.id);
  unique(value.findings.map(finding => finding.id), 'finding');
  if (value.findings.some(finding => finding.deferredToStage !== undefined && blockingFinding(finding))) {
    throw new ResponseCorrection('Only minor or info findings may set deferredToStage');
  }
  validateOwnership(work, value, findings);
  validateFiles(work, value, readOnly);
  validateCitations(value);
  if (work.role !== 'auditor') return;
  const failed = reportsFailure(work, value);
  if (failed && work.job !== 'discovery' && work.job !== 'verdict') return;
  if (!exactMembers(work.scope, value.checkedFiles ?? [])) {
    throw new ResponseCorrection('Invalid coverage: missing or unexpected checked files; checkedFiles must equal scope');
  }
  if (!failed) validateVerdict(work, value, findings);
}

function validateVerdict(work: Assignment, value: Result, findings: string[]) {
  if (work.job === 'confirmation') {
    if (!exactMembers(findings, value.confirmed ?? [])) throw new ResponseCorrection('Missing finding confirmation');
    for (const { id, paths } of work.findings) {
      if (!value.citations?.some(cite => cite.id === id && paths.includes(cite.path))) {
        throw new ResponseCorrection('Missing causal citation');
      }
    }
  }
  if (work.job !== 'discovery' && !exactMembers(work.obligations, value.witnessed)) {
    throw new ResponseCorrection('Missing obligation verdict');
  }
}

export function checked(dispatch: Dispatch): CheckedDispatch {
  return async (work, { validateResponse, ...env }, accounting) => {
    const output = await dispatch(work, env, accounting);
    validateClaims(work, output, work.role === 'auditor' || work.role === 'planner');
    await validateResponse?.(output);
    return output;
  };
}
