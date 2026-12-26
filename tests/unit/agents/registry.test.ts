import { expect, expectTypeOf, it, vi } from 'vitest';
import {
  materialize, ROLE_REGISTRY, type JobInput, type JobOutput, type JobProfile, type JobRole, type JobTools,
  type JobWorkspace, type RegisteredJob, type RegistryCoverage,
} from '../../../src/agents/roles.ts';
import { assemblePrompt } from '../../../src/agents/prompt-assembler.ts';
import { agentContext, jobContext, registeredJob } from '../../../src/agents/role-context.ts';
import { checkChanges } from '../../../src/agents/subject.ts';
import {
  agentJob, ownsAgentJob, type AgentJobFor, type AgentJobId, type AgentJobRole, type Assignment,
  type QualifiedAgentJob, type StageInput,
} from '../../../src/contracts.ts';
import type { StageAgentRequest } from '../../../src/migration/invocation.ts';
import { schema } from '../../../src/spec.ts';

const spec = schema.parse({
  projectName: 'registry', source: { path: 'source', language: 'typescript' },
  target: { outputPath: 'target', language: 'javascript' },
});
const work: Assignment = {
  role: 'implementer', job: 'task', stage: 3, workId: 'unit/task', attempt: 1, source: 'source', plan: 'plan',
  target: 'tree', scope: ['lib'], ownedPaths: ['lib'], obligations: [], contract: 'contract',
  architecture: 'architecture', instructions: 'translate', context: '', findings: [],
};

it('derives typed jobs, inputs and outputs from the role registry', () => {
  expectTypeOf<RegisteredJob>().toEqualTypeOf<AgentJobId>();
  expectTypeOf<ReturnType<typeof agentJob.parse>>().toEqualTypeOf<AgentJobId>();
  expectTypeOf<RegistryCoverage>().toBeNever();
  expectTypeOf<AgentJobFor<'auditor'>>().toEqualTypeOf<'task' | 'parity'>();
  expectTypeOf<AgentJobFor<'resolver'>>().toEqualTypeOf<'verify' | 'parity'>();
  expectTypeOf<AgentJobRole<'scaffold' | 'verify'>>().toEqualTypeOf<'implementer' | 'resolver'>();
  expectTypeOf<JobRole<'scaffold'>>().toEqualTypeOf<'implementer'>();
  expectTypeOf<JobInput<'task', 'implementer'>['role']>().toEqualTypeOf<'implementer'>();
  expectTypeOf<JobInput<'proposal'>['plan']>().toEqualTypeOf<null>();
  expectTypeOf<JobInput<'task', 'implementer'>['plan']>().toEqualTypeOf<string>();
  expectTypeOf<JobOutput<'task', 'implementer'>>().toMatchTypeOf<{ status: 'pass' | 'failed'; summary: string }>();
  expectTypeOf<JobWorkspace<'parity', 'auditor'>>().toEqualTypeOf<{ readonly kind: 'read-only'; readonly scope: 'target' }>();
  expectTypeOf<JobTools<'task', 'implementer'>>().toEqualTypeOf<'edit'>();
  expectTypeOf<JobTools<'parity', 'resolver'>>().toEqualTypeOf<'edit'>();
  expectTypeOf<JobTools<'verify', 'resolver'>>().toEqualTypeOf<'shell'>();
  expectTypeOf<JobProfile<'parity', 'resolver'>>().toEqualTypeOf<'scoped'>();
  expectTypeOf<JobProfile<'verify', 'resolver'>>().toEqualTypeOf<'wave'>();
  expect(ROLE_REGISTRY.implementer.jobs.task.id).toBe('task');
  expect(ROLE_REGISTRY.implementer.jobs.task.qualifiedId).toBe('implementer.task');
  expect(registeredJob('auditor', 'task').role).toBe('auditor');
  expect(ROLE_REGISTRY.resolver.jobs.verify.profile).toBe('wave');
  expect(ROLE_REGISTRY.resolver.jobs.parity.profile).toBe('scoped');
  expect(ROLE_REGISTRY.resolver.jobs.verify.workspace).toEqual({ kind: 'workspace', scope: 'target' });
  expect(ROLE_REGISTRY.resolver.jobs.parity.workspace).toEqual({ kind: 'owned-paths', scope: 'target' });
  expect(ROLE_REGISTRY.implementer.jobs.task.allowSpillover).toBe(true);
  expect(ROLE_REGISTRY.planner.jobs.proposal.context.instruction).toBeTruthy();
  expect(ROLE_REGISTRY.planner.jobs.proposal.context.instruction)
    .not.toBe(ROLE_REGISTRY.planner.jobs.replan.context.instruction);
  expect(agentContext('planner', 'proposal').instruction)
    .toBe(ROLE_REGISTRY.planner.jobs.proposal.context.instruction);
  expect(agentJob.safeParse('missing').success).toBe(false);
  expect(ownsAgentJob('auditor', 'parity')).toBe(true);
  expect(ownsAgentJob('auditor', 'scaffold')).toBe(false);
  expect(jobContext({ ...work, contextScope: { kind: 'unit', unitId: 'unit' } })).toMatchObject({
    role: 'implementer', job: 'task', scope: { kind: 'unit', unitId: 'unit' }, source: 'assigned',
  });
});

it('rejects mismatched roles and jobs in generic stage inputs at compile time', () => {
  type Mismatched = Omit<StageAgentRequest<'auditor'>, 'brief'> & { brief: { job: 'scaffold' } };
  expectTypeOf<{ role: 'auditor'; job: 'scaffold' }>().not.toMatchTypeOf<StageInput>();
  expectTypeOf<Mismatched>().not.toMatchTypeOf<StageAgentRequest>();
  expectTypeOf<StageAgentRequest<'implementer'>['brief']['job']>().toEqualTypeOf<'task' | 'scaffold'>();
  expectTypeOf<Parameters<typeof agentContext<'auditor'>>[1]>().toEqualTypeOf<AgentJobFor<'auditor'> | undefined>();
  expectTypeOf<'auditor.scaffold'>().not.toMatchTypeOf<QualifiedAgentJob>();
  expectTypeOf<'auditor.task'>().toMatchTypeOf<QualifiedAgentJob>();
  expectTypeOf<'implementer.task'>().toMatchTypeOf<QualifiedAgentJob>();
  expectTypeOf<'resolver.parity'>().toMatchTypeOf<QualifiedAgentJob>();
  expectTypeOf<'resolver.verify'>().toMatchTypeOf<QualifiedAgentJob>();
});

it('enforces job role, stage, ownership and capabilities without widening role grants', () => {
  expect(materialize(spec, work)).toMatchObject({
    job: 'task', jobId: 'implementer.task', workspace: { kind: 'owned-paths', scope: 'target' },
    capabilities: ['read', 'write'], grants: { read: true, write: true, shell: false, delegate: false },
  });
  expect(() => materialize(spec, { ...work, role: 'auditor', job: 'scaffold' })).toThrow(/not registered for role auditor/);
  expect(() => materialize(spec, { ...work, stage: 4 })).toThrow(/stage 4/);
  expect(() => materialize(spec, { ...work, scope: ['library'] })).toThrow(/ownership/);
  expect(() => materialize(spec, { ...work, scope: ['.'], ownedPaths: ['.'] })).toThrow(/scoped ownership/);
  expect(() => materialize(spec, { ...work, capabilities: ['delegate'] })).toThrow(/Unauthorized/);
  expect(materialize(spec, { ...work, capabilities: ['read'] })).toMatchObject({
    readOnly: true, capabilities: ['read'], grants: { read: true, write: false, shell: false, delegate: false },
  });
  expect(() => materialize(spec, { ...work, job: undefined, scope: ['outside'] })).toThrow(/ownership/);
  expect(materialize(spec, { ...work, role: 'resolver', job: 'verify', stage: 4, scope: ['any/path'], ownedPaths: ['.'] }))
    .toMatchObject({ workspace: { kind: 'workspace', scope: 'target' } });
  expect(materialize(spec, { ...work, role: 'resolver', job: 'parity', stage: 3, scope: ['.'], ownedPaths: ['.'] }))
    .toMatchObject({ jobId: 'resolver.parity', grants: { read: true, write: true, shell: false, delegate: false } });
  expect(materialize(spec, { ...work, role: 'implementer', job: 'scaffold', stage: 2, scope: ['.'], ownedPaths: ['.'] }))
    .toMatchObject({ jobId: 'implementer.scaffold', workspace: { kind: 'workspace', scope: 'target' } });
  expect(materialize(spec, { ...work, role: 'planner', job: 'replan', stage: 3, scope: [], ownedPaths: [] }))
    .toMatchObject({ jobId: 'planner.replan', readOnly: true, workspace: { kind: 'read-only', scope: 'target' } });
});

it('uses resolver job routing only when no explicit role or retry route overrides it', () => {
  const routed = schema.parse({
    ...spec,
    agents: { tiers: { balanced: { model: 'balanced' }, frontier: { model: 'frontier' } } },
  });
  const parity = { ...work, role: 'resolver' as const, job: 'parity' as const, stage: 3 };
  expect(materialize(routed, parity).route.model).toBe('frontier');
  expect(materialize(routed, { ...parity, job: 'verify', stage: 4 }).route.model).toBe('balanced');
  const override = schema.parse({ ...routed, agents: { ...routed.agents, byRole: { resolver: { model: 'operator' } } } });
  expect(materialize(override, parity).route.model).toBe('operator');
});

it('routes DeepSeek work to flash with high effort and planning to pro', () => {
  const routed = schema.parse({
    ...spec,
    agents: {
      runtime: 'deepseek',
      tiers: {
        fast: { model: 'deepseek-flash', effort: 'high' },
        balanced: { model: 'deepseek-flash', effort: 'high' },
        frontier: { model: 'deepseek-flash', effort: 'high' },
      },
      byRole: { planner: { model: 'deepseek-v4-pro' } },
    },
  });
  expect(materialize(routed, work).route).toMatchObject({
    model: 'deepseek-flash', effort: 'high',
  });
  expect(materialize(routed, {
    ...work, role: 'planner', job: 'proposal', stage: 1, architecture: '',
  }).route).toMatchObject({ model: 'deepseek-v4-pro', effort: 'high' });
});

it('keeps implementer schema retry read-only without changing its durable assignment', () => {
  const recovery = { digest: 'edited', edits: ['lib/a.ts'], error: 'invalid json' };
  const initial = materialize(spec, work);
  const corrected = materialize(spec, work, recovery);
  expect(corrected).toMatchObject({
    job: 'task', effectiveJob: 'task', jobId: 'implementer.task', readOnly: true,
    workspace: { kind: 'read-only', scope: 'target' }, capabilities: ['read'],
    grants: { read: true, write: false, shell: false, delegate: false },
  });
  expect(corrected.work.job).toBe('task');
  const narrowed: Assignment = { ...work, capabilities: ['write'] };
  const retry = materialize(spec, narrowed, recovery);
  expect(retry.capabilities).toEqual(['read']);
  expect(retry.segments.task).toEqual(materialize(spec, narrowed).segments.task);
  expect(corrected.prefix).toBe(initial.prefix);
  expect(corrected.segments.role).toEqual(initial.segments.role);
  expect(corrected.segments.attempt).not.toEqual(initial.segments.attempt);
  expect(corrected.selected).toContain('recovery');
  expect(JSON.parse(corrected.suffix).recoverySubject).toEqual(recovery);
  expect(corrected.parse({ status: 'pass', summary: 'fixed' })).toMatchObject({ status: 'pass', summary: 'fixed' });
  const assemble = vi.fn(assemblePrompt);
  const checked = materialize(spec, work, recovery, { assemble });
  expect(checked.prefix).toBe(initial.prefix);
  expect(assemble).toHaveBeenCalledTimes(1);
});

it('preserves generic auditor and resolver correction without borrowing another role', () => {
  const recovery = { digest: 'edited', edits: [] };
  const audit = materialize(spec, { ...work, role: 'auditor', job: 'parity' }, recovery);
  const repair = materialize(spec, { ...work, role: 'resolver', job: 'parity' }, recovery);
  expect(audit).toMatchObject({ job: 'parity', effectiveJob: 'parity', jobId: 'auditor.parity', readOnly: true });
  expect(repair).toMatchObject({ job: 'parity', effectiveJob: 'parity', jobId: 'resolver.parity', readOnly: true });
  expect(agentContext('resolver', 'parity', true)).toMatchObject({ tools: 'read', evidence: 'repair' });
  expect(agentContext('implementer')).toMatchObject({ tools: 'edit', source: 'assigned' });
  expect(materialize(spec, { ...work, job: undefined, scope: ['.'], ownedPaths: undefined }, recovery).readOnly).toBe(true);
});

it('allows justified spillover on spillover-enabled jobs while refusing recovery edits', () => {
  const request = materialize(spec, work);
  const before = { files: new Map([['lib/a.ts', 'same']]), digest: 'before' };
  const outside = { files: new Map([['lib/a.ts', 'same'], ['outside', 'new']]), digest: 'outside' };
  expect(checkChanges(request, before, outside)).toEqual(['outside']);
  const finalizer = materialize(spec, { ...work, role: 'finalizer', job: 'docs', stage: 5, scope: ['README.md'], ownedPaths: ['README.md'] });
  expect(() => checkChanges(finalizer, before, outside)).toThrow('outside assignment scope: outside');
  const corrected = materialize(spec, work, { digest: 'edited', edits: [] });
  const changed = { files: new Map([['lib/a.ts', 'changed']]), digest: 'changed' };
  expect(() => checkChanges(corrected, before, changed)).toThrow('outside assignment scope: lib/a.ts');
});
