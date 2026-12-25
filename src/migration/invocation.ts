import type { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import { agentJob, ownsAgentJob, ResponseCorrection, type AgentJobFor, type Assignment, type Brief, type CheckedDispatch, type Issue,
  type Result, type Revision, type Role, type Source, type StageInput } from '../contracts.ts';
import { sourceRetrieval } from '../knowledge/index.ts';
import { validateJobDispatch } from '../policy/agent-jobs.ts';
import { resolveContextScope, type AgentContextCapability } from '../policy/context.ts';
import { immutable, type Spec } from '../spec.ts';
import { assignmentBinding } from '../state/assignment.ts';
import { assign } from '../state/dispatch.ts';
import { packageStart, retryFeedback } from '../state/repair.ts';
import type { Writer } from '../state/schema.ts';
import { retryGuidance } from '../state/operator.ts';
import { recordReplanRequest, recordRequest } from '../state/unit-work.ts';
import type { Attempt } from '../state/work.ts';

export interface InvocationServices {
  readonly writer: Writer;
  readonly spec: Spec;
  readonly dispatch: CheckedDispatch;
  readonly contextService: AgentContextCapability;
  readonly source: Source;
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
  validate?: (output: Result) => void | Promise<void>;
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
  validateJobDispatch(selected, role, job.stage, scope, request.ownedPaths ?? scope);
  const contextScope = resolveContextScope(request.brief, role, selected, job.stage, scope);
  s.contextService.bindPlan(request.brief.design, { spec: s.spec });
  const retry = retryFeedback(s.writer, job, role, findings.map(finding => finding.id), target);
  const brief = await s.contextService.build(selected, contextScope, {
    role, brief: request.brief, target, scope, findings, retry,
  });
  const guidance = retryGuidance(s.writer.db, s.writer.session);
  return immutable({
    role, job: selected, stage: job.stage, contextScope, ownedPaths: request.ownedPaths, ranges: brief.ranges, evidence: brief.evidence,
    ...assignmentBinding(s.writer.db, job, target.tree), attempt: job.number, source: s.source.fingerprint,
    target: target.tree, scope, obligations: brief.obligations, contract: 'aamf/1',
    architecture: brief.architecture, instructions: brief.instructions, context: brief.context, findings: structuredClone(findings),
    ...(guidance.length ? { retryGuidance: guidance } : {}),
    previous: retry && { ...retry.previous, patch: brief.patch },
  });
}

export async function launchStageAgent(s: InvocationServices, request: Invocation) {
  const { job, target, cwd, signal, role } = request;
  signal.throwIfAborted();
  const assignment = await buildAssignment(s, request);
  const receipt = assign(s.writer, job, assignment, s.spec.agents.tokenBudget);
  if (role === 'resolver') packageStart(s.writer, job, receipt.id, target, assignment.findings);

  function validateRequests(output: Result) {
    if (output.apiChangeRequest && (role !== 'implementer' || job.stage !== 3 || output.status !== 'failed'
      || assignment.job === 'integrate')) {
      throw new ResponseCorrection('API evolution requires a failed unit implementation');
    }
    if (output.replanRequest && (role !== 'implementer' || job.stage !== 3 || output.status !== 'failed'
      || assignment.job === 'scaffold')) {
      throw new ResponseCorrection('Replan requests require a failed Stage 3 unit implementation');
    }
  }

  async function validateResponse(output: Result) {
    await request.validate?.(output);
    validateRequests(output);
  }

  const environment = { cwd, sourceRoot: s.source.root, signal, validateResponse, retrieval: sourceRetrieval(s.source) };
  let response: Result;
  try {
    response = await s.pool.run(request.brief.priority ?? 0, () => s.dispatch(assignment, environment, receipt.accounting), signal);
  } catch (error) {
    if (error instanceof ResponseCorrection && error.response !== undefined) receipt.complete(error.response);
    throw error;
  }
  signal.throwIfAborted();
  validateRequests(response);
  const output = receipt.complete(response);
  if (output.apiChangeRequest) recordRequest(s.writer, job, output.apiChangeRequest);
  if (output.replanRequest) recordReplanRequest(s.writer, job, output.replanRequest);
  return { id: receipt.id, output };
}
