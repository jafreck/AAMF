import { z } from 'zod';
import { blockingFinding, citation, exactMembers, id, inScope, path, proposal, reportedIssue, ResponseCorrection, result, testIdentity,
  type Assignment, type CheckedDispatch, type CheckedResult, type Dispatch, type Issue, type Result } from '../contracts.ts';

const base = result.pick({ status: true, summary: true }).extend({
  findings: z.array(reportedIssue.omit({ test: true })).default([]),
  witnessed: z.array(z.never()).default([]),
});
const design = z.discriminatedUnion('status', [
  base.extend({ status: z.literal('pass'), plan: proposal }),
  base.extend({ status: z.literal('failed') }),
]);
const audit = result.omit({ plan: true, outputFiles: true, scopeRequests: true, apiChangeRequest: true })
  .extend({ findings: base.shape.findings, checkedFiles: z.array(path), citations: z.array(citation) });
const review = audit.extend({ confirmed: z.array(z.never()).optional() });
const confirmation = audit.extend({ confirmed: z.array(id) });
const pass = base.extend({ status: z.literal('pass'), outputFiles: z.array(path) });
const failed = base.extend({ status: z.literal('failed'), outputFiles: z.array(path).optional() });
const edit = z.discriminatedUnion('status', [pass, failed]);
const e2e = z.discriminatedUnion('status', [pass, failed.extend({
  findings: z.array(reportedIssue.extend({ test: testIdentity, obligations: z.array(id).min(1) })).default([]),
})]);
const implement = z.discriminatedUnion('status', [pass, failed.extend({ apiChangeRequest: result.shape.apiChangeRequest })]);
const repair = z.discriminatedUnion('status', [pass, failed.extend({ scopeRequests: result.shape.scopeRequests })]);

export function responseSchema(work: Assignment) {
  switch (work.role) {
    case 'architect': return design;
    case 'auditor': return work.job === 'confirmation' ? confirmation : review;
    case 'e2e-tester': return e2e;
    case 'resolver': return repair;
    case 'implementer': return implement;
    case 'integrator':
    case 'doc-writer': return edit;
  }
}

function unique(items: readonly string[], label: string) {
  if (new Set(items).size !== items.length) throw new ResponseCorrection(`Duplicate ${label}`);
}

export function reportsFailure(work: Assignment, value: { status: Result['status']; findings: Pick<Issue, 'severity'>[] }) {
  if (value.status === 'failed') return true;
  return work.job === 'discovery' || work.job === 'verdict'
    ? value.findings.some(blockingFinding) : value.findings.length > 0;
}

function validateOwnership(work: Assignment, value: Result, findings: string[]) {
  const obligations = value.witnessed.concat(value.findings.flatMap(finding => finding.obligations));
  const references = [...value.confirmed ?? [], ...value.scopeRequests?.map(request => request.id) ?? []];
  if (obligations.some(id => !work.obligations.includes(id)) || references.some(id => !findings.includes(id))) {
    throw new ResponseCorrection('Claim outside assignment');
  }
}

function validateFiles(work: Assignment, { apiChangeRequest, scopeRequests = [], outputFiles = [], checkedFiles = [] }: Result) {
  unique(checkedFiles, 'checked file');
  unique(outputFiles, 'output file');
  unique(scopeRequests.map(request => request.id), 'scope request');
  if ((apiChangeRequest || scopeRequests.length) && outputFiles.length) {
    throw new ResponseCorrection('A request must not include edits');
  }
  if (outputFiles.concat(checkedFiles).some(file => !inScope(work.scope, file))) {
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

export function validateClaims(work: Assignment, value: Result): asserts value is CheckedResult {
  const findings = work.findings.map(finding => finding.id);
  unique(value.findings.map(finding => finding.id), 'finding');
  validateOwnership(work, value, findings);
  validateFiles(work, value);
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
    validateClaims(work, output);
    await validateResponse?.(output);
    return output;
  };
}
