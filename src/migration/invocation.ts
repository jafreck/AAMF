import type { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import { ResponseCorrection, type Assignment, type CheckedDispatch, type Issue, type Result, type Revision, type Role,
  type RoleInputs, type Source } from '../contracts.ts';
import { immutable, type Spec } from '../spec.ts';
import { assign, assignmentBinding, packageStart, retryFeedback, type Attempt } from '../state/facts.ts';
import type { Writer } from '../state/schema.ts';
import { recordRequest } from '../state/unit-work.ts';
import type { Git } from '../workspace/index.ts';
import { selectBrief, type Brief } from './brief.ts';

export interface InvocationServices {
  readonly git: Git;
  readonly writer: Writer;
  readonly spec: Spec;
  readonly dispatch: CheckedDispatch;
  readonly agentContext: (role: Role, job?: Assignment['job']) => RoleInputs;
  readonly source: Source;
  readonly pool: PriorityWorkerPool;
}

interface Invocation {
  job: Attempt;
  role: Role;
  brief: Brief;
  target: Revision;
  cwd: string;
  signal: AbortSignal;
  scope: readonly string[];
  findings?: readonly Issue[];
  validate?: (output: Result) => void;
}

function textLines(bytes: Buffer) {
  if (!bytes.length || bytes.includes(0)) return 0;
  let lines = bytes.at(-1) === 10 ? 0 : 1;
  for (const byte of bytes) if (byte === 10) lines++;
  return lines;
}

async function validateCitationRanges(git: Git, target: Revision, output: Result) {
  const ranges = output.citations?.flatMap(({ path, line, endLine }) =>
    line === undefined ? [] : [{ path, end: endLine ?? line }]);
  if (!ranges?.length) return;
  const entries = await git.entries(target);
  for (const [path, citations] of Map.groupBy(ranges, item => item.path)) {
    const entry = entries.get(path);
    const lines = entry ? textLines(await git.readBlob(entry.blob)) : 0;
    const invalid = citations.find(item => item.end > lines);
    if (invalid) throw new ResponseCorrection(`Citation outside audited file ${path}: line ${invalid.end}, ${lines} text lines`);
  }
}

async function buildAssignment(s: InvocationServices, request: Invocation): Promise<Assignment> {
  const { job, role, target, scope, findings = [] } = request;
  const contract = s.agentContext(role, request.brief.job);
  const brief = selectBrief(contract.source, request.brief, { scope, findings }, s.spec.source.entryPoints);
  const evidence = contract.evidence && request.brief.evidence?.[contract.evidence];
  if (contract.evidence && !evidence) throw new Error(`Missing ${contract.evidence} evidence for ${role}`);
  const context = contract.source === 'overview'
    ? s.source.overview : await s.source.context(brief.sources, brief.ranges);
  return immutable({
    role, job: request.brief.job, ranges: brief.ranges, evidence,
    ...assignmentBinding(s.writer.db, job, target.tree), attempt: job.number, source: s.source.fingerprint,
    target: target.tree, scope, obligations: brief.obligations, architecture: brief.architecture ?? s.spec.policy.charter ?? '', contract: 'aamf/1',
    instructions: brief.instructions, context, findings: structuredClone(findings),
    previous: retryFeedback(s.writer, job, role, findings.map(finding => finding.id)),
  });
}

export async function invoke(s: InvocationServices, request: Invocation) {
  const { job, target, cwd, signal, role } = request;
  signal.throwIfAborted();
  const assignment = await buildAssignment(s, request);
  const receipt = assign(s.writer, job, assignment, s.spec.agents.tokenBudget);
  if (role === 'resolver') packageStart(s.writer, job, receipt.id, target, assignment.findings);

  async function validateResponse(output: Result) {
    request.validate?.(output);
    if (output.apiChangeRequest && (role !== 'implementer' || job.stage !== 3 || output.status !== 'failed')) {
      throw new ResponseCorrection('API evolution requires a failed unit implementation');
    }
    await validateCitationRanges(s.git, target, output);
  }

  const environment = { cwd, sourceRoot: s.source.root, signal, validateResponse };
  const response = await s.pool.run(request.brief.priority ?? 0, () => s.dispatch(assignment, environment, receipt.accounting), signal);
  signal.throwIfAborted();
  const output = receipt.complete(response);
  if (output.apiChangeRequest) recordRequest(s.writer, job, output.apiChangeRequest);
  return { id: receipt.id, output };
}
