import type { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import { agentJob, ownsAgentJob, ResponseCorrection, type AgentJobFor, type Assignment, type Brief, type CheckedDispatch, type Issue,
  type Result, type Revision, type Role, type RoleInputs, type Source, type StageInput } from '../contracts.ts';
import { resolveContextScope, type AgentContextCapability } from '../policy/context.ts';
import { immutable, type Spec } from '../spec.ts';
import { assign, assignmentBinding, packageStart, retryFeedback, type Attempt } from '../state/facts.ts';
import type { Writer } from '../state/schema.ts';
import { recordRequest } from '../state/unit-work.ts';
import type { Git } from '../workspace/index.ts';

export interface InvocationServices {
  readonly writer: Writer;
  readonly spec: Spec;
  readonly dispatch: CheckedDispatch;
  readonly agentContext: (role: Role, job?: Assignment['job']) => RoleInputs;
  readonly contextService?: AgentContextCapability;
  readonly source: Source;
  readonly git: Pick<Git, 'diff'>;
  readonly pool: PriorityWorkerPool;
}

interface InvocationFields {
  job: Attempt;
  target: Revision;
  cwd: string;
  signal: AbortSignal;
  scope: readonly string[];
  ownedPaths?: readonly string[];
  findings?: readonly Issue[];
  validate?: (output: Result) => void;
}

type InvocationSelection<R extends Role = Role> = {
  [K in R]: { role: K; brief: Brief<AgentJobFor<K>> & { job: AgentJobFor<K> } };
}[R];

export type Invocation<R extends Role = Role> = InvocationFields & InvocationSelection<R>;

function boundSelection(value: { role: Role; brief: Brief & { job: NonNullable<Brief['job']> } }): value is InvocationSelection {
  return ownsAgentJob(value.role, value.brief.job);
}

export function stageBrief(agent: StageInput, brief: Brief): InvocationSelection {
  const selection = { role: agent.role, brief: { ...brief, job: agent.job } };
  if (!boundSelection(selection)) throw new Error(`Agent job ${agent.job} does not belong to ${agent.role}`);
  return selection;
}

async function buildAssignment(s: InvocationServices, request: Invocation): Promise<Assignment> {
  const { job, role, target, scope, findings = [] } = request;
  const selected = request.brief.job;
  if (!selected || !agentJob.safeParse(selected).success) throw new Error(`Missing stage agent job for ${role}`);
  if (!ownsAgentJob(role, selected)) throw new Error(`Agent job ${selected} does not belong to ${role}`);
  if (!s.contextService) throw new Error('Missing agent context service');
  const contextScope = resolveContextScope(request.brief, role, selected, job.stage, scope);
  s.contextService.bindPlan(request.brief.design, { spec: s.spec, charter: s.spec.policy.charter, patterns: s.spec.guidance });
  const retry = retryFeedback(s.writer, job, role, findings.map(finding => finding.id), target);
  const brief = await s.contextService.build(selected, contextScope, {
    role, brief: request.brief, target, scope, findings, retry,
  });
  return immutable({
    role, job: selected, stage: job.stage, contextScope, ownedPaths: request.ownedPaths, ranges: brief.ranges, evidence: brief.evidence,
    ...assignmentBinding(s.writer.db, job, target.tree), attempt: job.number, source: s.source.fingerprint,
    target: target.tree, scope, obligations: brief.obligations, contract: 'aamf/1',
    architecture: brief.architecture, instructions: brief.instructions, context: brief.context, findings: structuredClone(findings),
    previous: retry && { ...retry.previous, patch: brief.patch },
  });
}

export async function launchStageAgent(s: InvocationServices, request: Invocation) {
  const { job, target, cwd, signal, role } = request;
  signal.throwIfAborted();
  const assignment = await buildAssignment(s, request);
  const receipt = assign(s.writer, job, assignment, s.spec.agents.tokenBudget);
  if (role === 'resolver') packageStart(s.writer, job, receipt.id, target, assignment.findings);

  function validateApiRequest(output: Result) {
    if (output.apiChangeRequest && (role !== 'implementer' || job.stage !== 3 || output.status !== 'failed'
      || assignment.job === 'recover-trailer')) {
      throw new ResponseCorrection('API evolution requires a failed unit implementation');
    }
  }

  async function validateResponse(output: Result) {
    request.validate?.(output);
    validateApiRequest(output);
  }

  const environment = { cwd, sourceRoot: s.source.root, signal, validateResponse };
  const response = await s.pool.run(request.brief.priority ?? 0, () => s.dispatch(assignment, environment, receipt.accounting), signal);
  signal.throwIfAborted();
  validateApiRequest(response);
  const output = receipt.complete(response);
  if (output.apiChangeRequest) recordRequest(s.writer, job, output.apiChangeRequest);
  return { id: receipt.id, output };
}
