import type { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import {
  agentJob,
  ResponseCorrection,
  result,
  type AgentJobFor,
  type Assignment,
  type Brief,
  type CheckedDispatch,
  type Issue,
  type Plan,
  type Result,
  type Revision,
  type Role,
  type Source,
} from '../contracts.ts';
import { sourceRetrieval } from '../knowledge/index.ts';
import { validateJobDispatch } from '../policy/agent-jobs.ts';
import { resolveContextScope, type AgentContextCapability } from '../policy/context.ts';
import { immutable, type Spec } from '../spec.ts';
import { activePlan, getObject, proposedPlan } from '../state/checkpoints.ts';
import {
  completeInvocation,
  createAccounting,
  lastStepFailure,
  listInvocations,
  type StepRecord,
} from '../state/execution.ts';
import { retryGuidance } from '../state/operator.ts';
import type { Writer } from '../state/schema.ts';
import { ReplanRequestedError } from './services.ts';

export interface InvocationServices {
  readonly writer: Writer;
  readonly spec: Spec;
  readonly dispatch: CheckedDispatch;
  readonly contextService: AgentContextCapability;
  readonly source: Source;
  readonly pool: PriorityWorkerPool;
}

export interface RetryPrevious {
  readonly error?: string;
  readonly summary?: string;
  readonly findings?: Issue[];
  readonly proposal?: Plan;
  readonly base?: Revision;
  readonly edited?: Revision;
}

interface InvocationFields {
  readonly step: StepRecord;
  readonly target: Revision;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly scope: readonly string[];
  readonly ownedPaths?: readonly string[];
  readonly findings?: readonly Issue[];
  readonly planId?: string | null;
  readonly previous?: RetryPrevious;
  readonly validate?: (output: Result) => void | Promise<void>;
}

type InvocationSelection<R extends Role = Role> = {
  [K in R]: { readonly role: K; readonly brief: Brief<AgentJobFor<K>> & { readonly job: AgentJobFor<K> } };
}[R];

export type StageAgentRequest<R extends Role = Role> = InvocationFields & InvocationSelection<R>;

export interface StageAgentResponse {
  readonly id: string | undefined;
  readonly output: Result;
}

function loadPreviousFailure(s: InvocationServices, step: StepRecord): RetryPrevious | undefined {
  if (step.attemptNo <= 1) return undefined;
  const prior = lastStepFailure(s.writer.db, {
    generation: s.writer.generation,
    name: step.name,
    kind: step.kind,
  });
  if (!prior) return undefined;
  const invocation = listInvocations(s.writer.db, { stepId: prior.id }).at(-1);
  const base = prior.baseOid ? getObject(s.writer.db, prior.baseOid) : undefined;
  const edited = prior.resultOid && prior.resultOid !== prior.baseOid ? getObject(s.writer.db, prior.resultOid) : undefined;
  return {
    error: prior.error ?? invocation?.error ?? undefined,
    summary: invocation?.output?.summary ?? prior.summary ?? undefined,
    findings: invocation?.output?.findings.length ? invocation.output.findings : undefined,
    proposal: invocation?.output?.plan,
    base,
    edited,
  };
}

function resolvePlanId(s: InvocationServices, request: StageAgentRequest): string | null {
  if (request.brief.job === 'proposal') return null;
  if (request.planId !== undefined) return request.planId;
  return activePlan(s.writer.db, s.writer.generation)?.planId
    ?? proposedPlan(s.writer.db, s.writer.generation)?.planId
    ?? null;
}

async function buildAssignment(s: InvocationServices, request: StageAgentRequest): Promise<Assignment> {
  const { step, role, target, scope, findings = [] } = request;
  const selected = request.brief.job;
  if (!selected || !agentJob.safeParse(selected).success) {
    throw new Error(`Missing stage agent job for ${role}`);
  }
  validateJobDispatch(selected, role, step.stage, scope, request.ownedPaths ?? scope);
  const contextScope = resolveContextScope(request.brief, role, selected, step.stage, scope);
  s.contextService.bindPlan(request.brief.design, { spec: s.spec });
  const prior = request.previous ?? loadPreviousFailure(s, step);
  const retry = prior?.base ? { base: prior.base, edited: prior.edited } : undefined;
  const prepared = await s.contextService.build(selected, contextScope, {
    role,
    brief: request.brief,
    target,
    scope,
    findings,
    retry,
  });
  const guidance = retryGuidance(s.writer.db, s.writer.session);
  const previous = prior
    ? {
        ...(prior.error !== undefined ? { error: prior.error } : {}),
        ...(prior.summary !== undefined ? { summary: prior.summary } : {}),
        ...(prior.findings !== undefined ? { findings: prior.findings } : {}),
        ...(prior.proposal !== undefined ? { proposal: prior.proposal } : {}),
        ...(prepared.patch !== undefined ? { patch: prepared.patch } : {}),
      }
    : undefined;
  const hasPrevious = previous !== undefined && Object.keys(previous).length > 0;
  return immutable({
    role,
    job: selected,
    stage: step.stage,
    contextScope,
    ownedPaths: request.ownedPaths,
    ranges: prepared.ranges,
    evidence: prepared.evidence,
    workId: step.name,
    attempt: step.attemptNo,
    source: s.source.fingerprint,
    plan: resolvePlanId(s, request),
    target: target.tree,
    scope,
    obligations: prepared.obligations,
    contract: 'aamf/1',
    architecture: prepared.architecture,
    instructions: prepared.instructions,
    context: prepared.context,
    findings: structuredClone(findings),
    ...(guidance.length ? { retryGuidance: guidance } : {}),
    ...(hasPrevious ? { previous } : {}),
  });
}

export async function launchStageAgent(s: InvocationServices, request: StageAgentRequest): Promise<StageAgentResponse> {
  const { step, cwd, signal, role } = request;
  signal.throwIfAborted();
  const assignment = await buildAssignment(s, request);
  const accounting = createAccounting(s.writer, step.id, { ...assignment }, s.spec.agents.tokenBudget);

  function validateReplan(output: Result) {
    if (!output.replanRequest) return;
    const allowedRole = role === 'implementer' || role === 'resolver';
    if (!allowedRole || step.stage !== 3 || output.status !== 'failed' || assignment.job === 'scaffold') {
      throw new ResponseCorrection('Replan requests require a failed Stage 3 unit execution');
    }
  }

  async function validateResponse(output: Result) {
    await request.validate?.(output);
    validateReplan(output);
  }

  const environment = {
    cwd,
    sourceRoot: s.source.root,
    signal,
    validateResponse,
    retrieval: sourceRetrieval(s.source),
  };

  let response: Result;
  try {
    response = await s.pool.run(
      request.brief.priority ?? 0,
      () => s.dispatch(assignment, environment, accounting),
      signal,
    );
  } catch (error) {
    const id = accounting.lastInvocationId();
    if (error instanceof ResponseCorrection && error.response !== undefined && id) {
      const parsed = result.safeParse(error.response);
      if (parsed.success) completeInvocation(s.writer, id, parsed.data);
    }
    throw error;
  }

  signal.throwIfAborted();
  validateReplan(response);
  const id = accounting.lastInvocationId();
  const output = id ? completeInvocation(s.writer, id, response) : response;
  if (output.replanRequest && step.stage === 3) {
    const unitId = step.unitId ?? request.brief.unit?.id ?? step.name;
    throw new ReplanRequestedError(unitId, output.replanRequest.reason);
  }
  return { id, output };
}
