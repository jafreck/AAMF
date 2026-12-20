import { expect, expectTypeOf, it, vi } from 'vitest';
import { materialize, ROLE_REGISTRY, type JobInput, type JobOutput, type JobProfile, type JobRole, type JobTools,
  type JobWorkspace, type RegisteredJob, type RegistryCoverage } from '../../src/agents/roles.ts';
import { assemblePrompt } from '../../src/agents/prompt-assembler.ts';
import { agentContext, jobContext, registeredJob } from '../../src/agents/role-context.ts';
import { checkChanges } from '../../src/agents/subject.ts';
import { agentJob, ownsAgentJob, type AgentJobFor, type AgentJobId, type AgentJobRole, type Assignment,
  type QualifiedAgentJob, type StageInput } from '../../src/contracts.ts';
import type { Invocation } from '../../src/migration/invocation.ts';
import type { Change } from '../../src/migration/operations.ts';
import { schema } from '../../src/spec.ts';

const spec = schema.parse({
  projectName: 'registry', source: { path: 'source', language: 'typescript' },
  target: { outputPath: 'target', language: 'javascript' },
});
const work: Assignment = {
  role: 'implementer', job: 'serial', stage: 3, workId: 'unit/task', attempt: 1, source: 'source', plan: 'plan',
  target: 'tree', scope: ['lib'], ownedPaths: ['lib'], obligations: [], contract: 'contract',
  architecture: 'architecture', instructions: 'translate', context: '', findings: [],
};

it('derives typed jobs, inputs and outputs from the role registry', () => {
  expectTypeOf<RegisteredJob>().toEqualTypeOf<AgentJobId>();
  expectTypeOf<ReturnType<typeof agentJob.parse>>().toEqualTypeOf<AgentJobId>();
  expectTypeOf<RegistryCoverage>().toBeNever();
  expectTypeOf<AgentJobFor<'auditor'>>().toEqualTypeOf<'audit' | 'confirmation' | 'discovery' | 'verdict'>();
  expectTypeOf<AgentJobRole<'serial' | 'audit'>>().toEqualTypeOf<'implementer' | 'auditor'>();
  expectTypeOf<JobRole<'serial'>>().toEqualTypeOf<'implementer'>();
  expectTypeOf<JobInput<'serial'>['role']>().toEqualTypeOf<'implementer'>();
  expectTypeOf<Omit<JobInput<'serial'>, 'role'> & { role: 'auditor' }>().not.toMatchTypeOf<JobInput<'serial'>>();
  expectTypeOf<JobInput<'proposal'>['plan']>().toEqualTypeOf<null>();
  expectTypeOf<JobInput<'serial'>['plan']>().toEqualTypeOf<string>();
  expectTypeOf<JobOutput<'confirmation'>>().toMatchTypeOf<{ confirmed: string[]; checkedFiles: string[] }>();
  expectTypeOf<JobOutput<'serial'>>().toMatchTypeOf<{ status: 'pass' | 'failed'; summary: string }>();
  expectTypeOf<JobWorkspace<'audit'>>().toEqualTypeOf<{ readonly kind: 'read-only'; readonly scope: 'target' }>();
  expectTypeOf<JobTools<'recover-trailer'>>().toEqualTypeOf<'read'>();
  expectTypeOf<JobProfile<'repair'>>().toEqualTypeOf<'scoped'>();
  expect(ROLE_REGISTRY.implementer.jobs.serial.id).toBe('serial');
  expect(ROLE_REGISTRY.implementer.jobs.serial.qualifiedId).toBe('implementer.serial');
  expect(registeredJob('confirmation').role).toBe('auditor');
  expect(ROLE_REGISTRY.resolver.jobs.workspace.profile).toBe('wave');
  expect(ROLE_REGISTRY.resolver.jobs.repair.profile).toBe('scoped');
  expect(ROLE_REGISTRY.resolver.jobs.workspace.workspace).toEqual({ kind: 'workspace', scope: 'target' });
  expect(ROLE_REGISTRY.resolver.jobs.repair.workspace).toEqual({ kind: 'owned-paths', scope: 'target' });
  expect(ROLE_REGISTRY.integrator.jobs.integration.allowWorkspaceRoot).toBe(true);
  expect(ROLE_REGISTRY.integrator.jobs.api.allowWorkspaceRoot).toBe(true);
  expect(ROLE_REGISTRY.integrator.jobs.publish.allowWorkspaceRoot).toBe(true);
  expect(ROLE_REGISTRY.integrator.jobs.spine.allowWorkspaceRoot).toBeUndefined();
  expect(ROLE_REGISTRY.auditor.jobs.confirmation.output).not.toBe(ROLE_REGISTRY.auditor.jobs.audit.output);
  expect(ROLE_REGISTRY.implementer.jobs['recover-trailer'].output).not.toBe(ROLE_REGISTRY.implementer.output);
  expect(agentJob.safeParse('missing').success).toBe(false);
  expect(ownsAgentJob('auditor', 'audit')).toBe(true);
  expect(ownsAgentJob('auditor', 'serial')).toBe(false);
  expect(jobContext({ ...work, contextScope: { kind: 'unit', unitId: 'unit' } })).toMatchObject({
    role: 'implementer', job: 'serial', scope: { kind: 'unit', unitId: 'unit' }, source: 'assigned',
  });
});

it('rejects mismatched roles and jobs in generic stage inputs at compile time', () => {
  type Mismatched = Omit<Invocation<'auditor'>, 'brief'> & { brief: { job: 'serial' } };
  expectTypeOf<{ role: 'auditor'; job: 'serial' }>().not.toMatchTypeOf<StageInput>();
  expectTypeOf<Mismatched>().not.toMatchTypeOf<Invocation>();
  expectTypeOf<{ role: 'auditor'; job: 'serial' }>().not.toMatchTypeOf<Pick<Change<'auditor'>, 'role' | 'job'>>();
  expectTypeOf<Invocation<'implementer'>['brief']['job']>().toEqualTypeOf<'serial' | 'leaf' | 'recover-trailer'>();
  expectTypeOf<Parameters<typeof agentContext<'auditor'>>[1]>().toEqualTypeOf<AgentJobFor<'auditor'> | undefined>();
  expectTypeOf<'auditor.serial'>().not.toMatchTypeOf<QualifiedAgentJob>();
  expectTypeOf<'implementer.serial'>().toMatchTypeOf<QualifiedAgentJob>();
});

it('enforces job role, stage, ownership and capabilities without widening role grants', () => {
  expect(materialize(spec, [], work)).toMatchObject({
    job: 'serial', jobId: 'implementer.serial', workspace: { kind: 'owned-paths', scope: 'target' },
    capabilities: ['read', 'write', 'shell'], grants: { read: true, write: true, shell: true, delegate: false },
  });
  expect(() => materialize(spec, [], { ...work, role: 'auditor' })).toThrow(/belongs to implementer/);
  expect(() => materialize(spec, [], { ...work, stage: 4 })).toThrow(/stage 4/);
  expect(() => materialize(spec, [], { ...work, scope: ['library'] })).toThrow(/ownership/);
  expect(() => materialize(spec, [], { ...work, scope: ['.'], ownedPaths: ['.'] })).toThrow(/scoped ownership/);
  expect(() => materialize(spec, [], { ...work, capabilities: ['delegate'] })).toThrow(/Unauthorized/);
  expect(materialize(spec, [], { ...work, capabilities: ['read'] })).toMatchObject({
    readOnly: true, capabilities: ['read'], grants: { read: true, write: false, shell: false, delegate: false },
  });
  expect(() => materialize(spec, [], { ...work, job: undefined, scope: ['outside'] })).toThrow(/ownership/);
  expect(materialize(spec, [], { ...work, role: 'resolver', job: 'workspace', stage: 4, scope: ['any/path'], ownedPaths: ['.'] }))
    .toMatchObject({ workspace: { kind: 'workspace', scope: 'target' } });
  expect(materialize(spec, [], { ...work, role: 'integrator', job: 'integration', scope: ['.'], ownedPaths: ['.'] }))
    .toMatchObject({ jobId: 'integrator.integration' });
  expect(() => materialize(spec, [], { ...work, role: 'integrator', job: 'spine', scope: ['.'], ownedPaths: ['.'] }))
    .toThrow(/scoped ownership/);
});

it('uses resolver job routing only when no explicit role or retry route overrides it', () => {
  const routed = schema.parse({
    ...spec,
    agents: { tiers: { balanced: { model: 'balanced' }, frontier: { model: 'frontier' } } },
  });
  const repair = { ...work, role: 'resolver' as const, job: 'repair' as const, stage: 4 };
  expect(materialize(routed, [], repair).route.model).toBe('frontier');
  expect(materialize(routed, [], { ...repair, job: 'workspace' }).route.model).toBe('balanced');
  const override = schema.parse({ ...routed, agents: { ...routed.agents, byRole: { resolver: { model: 'operator' } } } });
  expect(materialize(override, [], repair).route.model).toBe('operator');
});

it('routes DeepSeek work to flash with high effort and planning to pro', () => {
  const routed = schema.parse({
    ...spec,
    agents: {
      runtime: 'deepseek',
      tiers: {
        fast: { model: 'deepseek-v4.1-flash', effort: 'high' },
        balanced: { model: 'deepseek-v4.1-flash', effort: 'high' },
        frontier: { model: 'deepseek-v4.1-flash', effort: 'high' },
      },
      byRole: { architect: { model: 'deepseek-v4-pro' } },
    },
  });
  expect(materialize(routed, [], work).route).toMatchObject({
    model: 'deepseek-v4.1-flash', effort: 'high',
  });
  expect(materialize(routed, [], {
    ...work, role: 'architect', job: 'proposal', stage: 1, architecture: '',
  }).route).toMatchObject({ model: 'deepseek-v4-pro', effort: 'high' });
});

it('keeps implementer recovery read-only and distinct without changing its durable assignment', () => {
  const recovery = { digest: 'edited', edits: ['lib/a.ts'], error: 'invalid trailer' };
  const initial = materialize(spec, [], work);
  const corrected = materialize(spec, [], work, recovery);
  expect(corrected).toMatchObject({
    job: 'serial', effectiveJob: 'recover-trailer', jobId: 'implementer.recover-trailer', readOnly: true,
    workspace: { kind: 'read-only', scope: 'target' }, capabilities: ['read'],
    grants: { read: true, write: false, shell: false, delegate: false },
  });
  expect(corrected.work.job).toBe('serial');
  const narrowed: Assignment = { ...work, capabilities: ['write'] };
  const retry = materialize(spec, [], narrowed, recovery);
  expect(retry.capabilities).toEqual(['read']);
  expect(retry.segments.task).toEqual(materialize(spec, [], narrowed).segments.task);
  expect(corrected.prefix).toBe(initial.prefix);
  expect(corrected.segments.role).toEqual(initial.segments.role);
  expect(corrected.segments.attempt).not.toEqual(initial.segments.attempt);
  expect(corrected.selected).toContain('recovery');
  expect(JSON.parse(corrected.suffix).recoverySubject).toEqual(recovery);
  expect(corrected.parse({ status: 'pass', summary: 'fixed', outputFiles: recovery.edits })).toMatchObject({ outputFiles: recovery.edits });
  expect(() => corrected.parse({ status: 'pass', summary: 'fixed', outputFiles: ['outside'] })).toThrow(/outside assignment/);
  const explicit = materialize(spec, [], { ...work, job: 'recover-trailer' });
  expect(explicit).toMatchObject({ job: 'recover-trailer', jobId: 'implementer.recover-trailer', readOnly: true });
  expect(explicit.prefix).toContain('Correct only the response trailer');
  expect(() => materialize(spec, [], { ...work, job: 'recover-trailer', capabilities: ['shell'] })).toThrow(/Unauthorized/);
});

it('rejects API evolution in read-only implementer trailer recovery', () => {
  const recovery = { digest: 'edited', edits: [] };
  const failed = { status: 'failed', summary: 'corrected', apiChangeRequest: { unit: 'core', reason: 'invented export' } };
  expect(materialize(spec, [], work).parse(failed)).toMatchObject(failed);
  expect(() => materialize(spec, [], work, recovery).parse(failed)).toThrow(/apiChangeRequest/);
  const explicit = materialize(spec, [], { ...work, job: 'recover-trailer' });
  expect(() => explicit.parse(failed)).toThrow(/apiChangeRequest/);
  expect(explicit.parse({ status: 'failed', summary: 'corrected' })).toMatchObject({ status: 'failed', summary: 'corrected' });
});

it('keeps the stable writable schema and puts the strict recovery schema in the attempt', () => {
  const recovery = { digest: 'edited', edits: [] };
  const initial = materialize(spec, [], work);
  const assemble = vi.fn(assemblePrompt);
  const corrected = materialize(spec, [], work, recovery, { assemble });
  expect(corrected.prefix).toBe(initial.prefix);
  expect(initial.prefix).toContain('"apiChangeRequest"');
  expect(assemble.mock.calls[0][0].recoverySchema).toEqual(expect.any(String));
  expect(assemble.mock.calls[0][0].recoverySchema).not.toContain('apiChangeRequest');
  const attempt = JSON.parse(corrected.suffix);
  expect(attempt).toMatchObject({ recoverySchema: { oneOf: expect.any(Array) },
    recoveryDirective: expect.stringMatching(/instead of.*stable/i) });
  expect(JSON.stringify(attempt.recoverySchema)).not.toContain('apiChangeRequest');
  const explicit = materialize(spec, [], { ...work, job: 'recover-trailer' });
  expect(explicit.prefix).not.toContain('"apiChangeRequest"');
  expect(JSON.parse(explicit.suffix).recoverySchema).toBeUndefined();
});

it('preserves generic auditor and resolver correction without borrowing another role', () => {
  const recovery = { digest: 'edited', edits: [] };
  const audit = materialize(spec, [], { ...work, role: 'auditor', job: 'confirmation' }, recovery);
  const repair = materialize(spec, [], { ...work, role: 'resolver', job: 'repair' }, recovery);
  expect(audit).toMatchObject({ job: 'confirmation', effectiveJob: 'confirmation', jobId: 'auditor.confirmation', readOnly: true });
  expect(repair).toMatchObject({ job: 'repair', effectiveJob: 'repair', jobId: 'resolver.repair', readOnly: true });
  expect(agentContext('resolver', 'repair', true)).toMatchObject({ tools: 'read', evidence: 'repair' });
  expect(agentContext('implementer')).toMatchObject({ tools: 'shell', source: 'assigned' });
  expect(materialize(spec, [], { ...work, job: undefined, scope: ['.'], ownedPaths: undefined }, recovery).readOnly).toBe(true);
});

it('refuses edits outside the concrete grant and any recovery edit', () => {
  const request = materialize(spec, [], work);
  const before = { files: new Map([['lib/a.ts', 'same']]), digest: 'before' };
  const outside = { files: new Map([['lib/a.ts', 'same'], ['outside', 'new']]), digest: 'outside' };
  expect(() => checkChanges(request, before, outside)).toThrow(/outside assignment/);
  const corrected = materialize(spec, [], work, { digest: 'edited', edits: [] });
  const changed = { files: new Map([['lib/a.ts', 'changed']]), digest: 'changed' };
  expect(() => checkChanges(corrected, before, changed)).toThrow(/outside assignment/);
});
