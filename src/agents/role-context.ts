import { z } from 'zod';
import { citation, id, path, planPatch, proposal, reportedIssue, result, spilloverReview, testIdentity, type AgentAssignment, type AgentCapability,
  type AssignmentFields, type ContextScope, type Role, type RoleInputs, type WorkspacePermission } from '../contract-schema.ts';

type Tools = 'read' | 'edit' | 'shell';
type ProfileId = 'scoped' | 'wave';
type Tier = 'fast' | 'balanced' | 'frontier';
export type Recovery = { digest: string; edits: string[]; error?: string; response?: unknown };

export interface RoleContext extends RoleInputs {
  tools: Tools;
  criteria: string;
  instruction?: string;
}

export interface JobContextRequest<J extends string = AgentJobId> extends RoleContext {
  role: Role;
  job: J;
  scope?: ContextScope;
}

type JobContext = Pick<RoleContext, 'instruction' | 'evidence'> & Partial<Pick<RoleContext, 'criteria'>>;
type PlanFor<J extends string> = string extends J ? { plan: string | null } : [J] extends ['proposal'] ? { plan: null }
  : [Extract<J, 'proposal'>] extends [never] ? { plan: string } : { plan: string | null };
type JobFacts<R extends Role, J extends string> = AssignmentFields & { role: R; job: J } & PlanFor<J>;

type WorkspaceFor<R extends Role> = R extends 'planner' ? { kind: 'read-only'; scope: 'source' | 'target' }
  : R extends 'auditor' ? { kind: 'read-only'; scope: 'target' }
  : R extends 'implementer' ? { kind: 'owned-paths' | 'workspace' | 'read-only'; scope: 'target' }
  : R extends 'resolver' ? { kind: 'owned-paths' | 'workspace'; scope: 'target' }
  : { kind: 'owned-paths'; scope: 'target' };
type ToolsFor<R extends Role> = R extends 'planner' | 'auditor' ? 'read' : Tools;

export interface JobDefinition<R extends Role, J extends string, O extends z.ZodType = z.ZodType,
  W extends WorkspacePermission = WorkspacePermission, T extends Tools = Tools, P extends ProfileId | undefined = ProfileId | undefined> {
  role: R;
  id: J;
  qualifiedId: `${R}.${J}`;
  profile?: P;
  tier?: Tier;
  input(facts: JobFacts<R, J>): JobContextRequest<J>;
  output: O;
  workspace: W;
  allowWorkspaceRoot?: boolean;
  allowSpillover?: boolean;
  capabilities: readonly AgentCapability[];
  tools: T;
  stages: readonly number[];
  context: JobContext;
}

const base = result.pick({ status: true, summary: true }).extend({
  findings: z.array(reportedIssue.omit({ test: true, deferredToStage: true, repairGroup: true })).default([]),
  witnessed: z.array(z.never()).default([]),
});
const design = z.discriminatedUnion('status', [
  base.extend({ status: z.literal('pass'), plan: proposal }),
  base.extend({ status: z.literal('failed') }),
]);
const replan = z.discriminatedUnion('status', [
  base.extend({ status: z.literal('pass'), planPatch }),
  base.extend({ status: z.literal('failed') }),
]);
const audit = result.omit({ plan: true, planPatch: true, outputFiles: true, replanRequest: true, outOfScopeEdits: true }).extend({
  findings: z.array(reportedIssue.omit({ test: true })).default([]),
  citations: z.array(citation).optional(),
  spilloverReview: z.array(spilloverReview).optional(),
});
const pass = base.extend({ status: z.literal('pass'), outputFiles: z.array(path).optional() });
const failed = base.extend({ status: z.literal('failed'), outputFiles: z.array(path).optional() });
const edit = z.discriminatedUnion('status', [pass, failed.extend({ replanRequest: result.shape.replanRequest })]);
const e2e = z.discriminatedUnion('status', [pass, failed.extend({
  findings: z.array(reportedIssue.extend({ test: testIdentity, obligations: z.array(id).min(1) })).default([]),
})]);
const implement = z.discriminatedUnion('status', [
  pass.extend({ outOfScopeEdits: result.shape.outOfScopeEdits }),
  failed.extend({
    outOfScopeEdits: result.shape.outOfScopeEdits,
    replanRequest: result.shape.replanRequest,
  }),
]);
const repair = z.discriminatedUnion('status', [
  pass.extend({ outOfScopeEdits: result.shape.outOfScopeEdits }),
  failed.extend({
    outOfScopeEdits: result.shape.outOfScopeEdits,
    replanRequest: result.shape.replanRequest,
  }),
]);

const read = ['read'] as const satisfies readonly AgentCapability[];
const write = ['read', 'write'] as const satisfies readonly AgentCapability[];
const shell = ['read', 'write', 'shell'] as const satisfies readonly AgentCapability[];

export function capabilitiesFor(tools: Tools): readonly AgentCapability[] {
  return tools === 'read' ? read : tools === 'edit' ? write : shell;
}

function contextFor(role: Role, tools: Tools, context: JobContext = {}): RoleContext {
  return { ...ROLE_REGISTRY[role].context, tools, ...context };
}

interface DefineJobOptions<P extends ProfileId | undefined> {
  profile?: P;
  allowWorkspaceRoot?: boolean;
  allowSpillover?: boolean;
  tier?: Tier;
}

function defineJob<R extends Role, J extends string, O extends z.ZodType, W extends WorkspaceFor<R>,
  T extends ToolsFor<R>, P extends ProfileId | undefined = undefined>(
  role: R, id: J, tools: T, stages: readonly number[], workspace: W, output: O,
  context: JobContext = {}, options: DefineJobOptions<P> = {},
): JobDefinition<R, J, O, W, T, P> {
  const { profile, allowWorkspaceRoot, allowSpillover, tier } = options;
  return {
    role, id, qualifiedId: `${role}.${id}`, tools, stages, workspace, output, context, profile, capabilities: capabilitiesFor(tools),
    ...(allowWorkspaceRoot === undefined ? {} : { allowWorkspaceRoot }),
    ...(allowSpillover === undefined ? {} : { allowSpillover }),
    ...(tier === undefined ? {} : { tier }),
    input(facts) {
      if (facts.role !== role || facts.job !== id) throw new Error(`Agent job ${id} belongs to ${role}, not ${facts.role}`);
      return { ...contextFor(facts.role, tools, context), role: facts.role, job: facts.job, scope: facts.contextScope };
    },
  };
}

function defineRole<R extends Role, O extends z.ZodType, W extends WorkspaceFor<R>,
  J extends Record<string, JobDefinition<R, string>>>(
  role: R, duties: string, context: RoleContext, workspace: W, output: O,
  jobs: J & { [K in keyof J]: { id: K; role: R } },
) {
  return { role, duties, context, workspace, output, jobs, capabilities: capabilitiesFor(context.tools) };
}

const source = { kind: 'read-only', scope: 'source' } as const;
const target = { kind: 'read-only', scope: 'target' } as const;
const owned = { kind: 'owned-paths', scope: 'target' } as const;
const workspace = { kind: 'workspace', scope: 'target' } as const;

export const ROLE_REGISTRY = {
  planner: defineRole('planner', `Design a target architecture and return the complete proposed plan. Include fileMappings
for whole-file ports and unit.symbolOwnership (disjoint top-level SCIP symbols + a single includeRemainder owner)
when splitting a source file across multiple units. Use retiredSources ({ path, reason } for whole files, or
{ path, symbolId, reason } for specific top-level SCIP symbols) only for language- or runtime-specific code
intentionally not migrated instead of creating dead compatibility shims; never retire whole entry point files,
combine symbolId retirements with symbolOwnership.ranges or a whole-file retirement of the same path, or retire
every symbol in a file instead of retiring the whole file. Use ranges only when slicing inside a single oversized symbol
that exceeds maxLinesPerTask. Use unique IDs (unit and task IDs share one global namespace), strictly disjoint unit roots
(do not create a "."-rooted unit alongside subdirectory units), acyclic unit dependencies and intra-unit task
dependencies. Keep every task path inside its unit root; every task must map at least one source file. Root
workspace-level manifests and configs are handled by Stage 2 scaffolding, not by a separate source-less root unit.
Specify seamBreaks with obligations and explicit source seam ids for seams replaced by the target architecture;
unbroken seams derive unit dependencies. Choose unit boundaries around the target architecture, not source structure.
Describe public boundaries and external contracts. Order overlapping tasks by dependency. Reserve disjoint finalization
test and documentation paths. Define observable obligations and assign them to tasks for policy, compatibility and
build profiles beyond the runtime-managed ones. Configured requirement obligations are runtime-managed (unit-scoped
requirements are added to every unit; workspace-scoped requirements are audited at parity); do not declare or paraphrase
them. Address every configured requirement in the design.`, {
    source: 'overview', tools: 'read',
    criteria: 'Cover every source, seam and obligation. Revise the rejected proposal in previous when present.',
  }, source, design, {
    proposal: defineJob('planner', 'proposal', 'read', [1], source, design, {
      instruction: 'Prefer smaller natural, idiomatic units when a subsystem cleanly decomposes (for example, types/errors, runtime helpers, and higher-level entries as separate units) without forcing artificial fragmentation. Full-unit audit cost scales roughly with files × turns, and smaller coherent units improve Stage 3 parallelism.',
    }),
    replan: defineJob('planner', 'replan', 'read', [3], target, replan, {
      instruction: 'Inspect the live target checkout and return a minimal planPatch updating only affected units, dependencies, obligations, retiredSources, removeRetiredSources, or seamBreaks without altering unrelated done units.',
    }),
  }),
  implementer: defineRole('implementer', `Port the assigned source behavior and tests into the specified paths, including failures and edge cases.
Honor the unit contract. Never weaken verification. Prefer editing assigned paths; if an edit outside assigned paths
is genuinely needed (such as registering a module export, updating a shared type, or adding a dependency), make the
edit directly and document each extra file in outOfScopeEdits with path and reason. If the unit plan itself needs
splitting, new dependencies, or restructuring, return failed with replanRequest explaining the reason.`, {
    source: 'assigned', tools: 'edit',
    criteria: 'Deliver a nonempty implementation matching the mapped ranges, upstream APIs, tests and requirements.',
  }, owned, implement, {
    scaffold: defineJob('implementer', 'scaffold', 'shell', [2, 3], workspace, edit, {
      criteria: 'Create or synchronize workspace manifests, lockfiles (when scaffold.lockfiles is nonempty), and minimal compiling unit roots matching the plan, instructions, policy, and target commands. On scaffold.mode "initial" when scaffold.workspaceDependencies is true, declare (and lock when scaffold.lockfiles is nonempty) the external dependencies required by the plan using the latest compatible versions that satisfy configured requirements, policy, and local cache constraints (verification runs offline). On scaffold.mode "replan", keep existing locked dependency versions for scaffold.preservedUnits and only add or remove entries required for scaffold.addedUnits and scaffold.removedUnits. Run the configured build command via shell before returning pass (and commands.lint when present); if required build commands cannot run or required dependencies cannot be resolved or verified offline, return failed with the blocker.',
      instruction: 'Create or update the target project skeleton and workspace manifests for every planned unit root without modifying completed units or deliverable assets. When scaffold.workspaceDependencies is true: for scaffold.mode "initial", declare shared/workspace and unit external dependencies named by the architecture and unit contracts respecting policy.prohibitedDependencies, policy.allowedDependencies, policy.allowExternalDependencies, and configured requirements (never fetch uncached packages when scaffold.offlineVerify is true); for scaffold.mode "replan", preserve locked dependency versions for preserved units. Confirm the scaffold with the configured build command (and commands.lint when present) rather than static inspection.',
    }, { allowWorkspaceRoot: true }),
    task: defineJob('implementer', 'task', 'edit', [3], owned, implement, {
      criteria: 'Deliver a nonempty implementation matching the mapped ranges, upstream APIs, tests and requirements; do not run builds, lints, tests, or scratch harnesses. Document any justified edits outside ownedPaths in outOfScopeEdits.',
      instruction: 'Preserve already committed predecessor work. Verification is run deterministically after unit tasks complete.',
    }, { allowSpillover: true }),
  }),
  resolver: defineRole('resolver', `Repair assigned findings at their root cause. Add regression coverage where appropriate.
Prefer editing assigned paths; if a repair genuinely requires touching an additional file outside assigned paths,
make the edit directly and document each extra file in outOfScopeEdits with path and reason.`, {
    source: 'repair', tools: 'shell',
    criteria: `Resolve every assigned finding at its cause. Preserve protected tests.
Use id for responses; rawId and sourceRef identify the original report. A log identifies shared verification output in the ledger, not a file in the checkout.`,
  }, workspace, repair, {
    verify: defineJob('resolver', 'verify', 'shell', [3, 4, 5], workspace, repair, {
      evidence: 'repair',
      instruction: 'Fix the reported build, lint, test, boundary, or oracle failures and verify with the relevant target commands before returning pass. Document any edits outside assigned scope in outOfScopeEdits.',
    }, { profile: 'wave', allowWorkspaceRoot: true, allowSpillover: true, tier: 'balanced' }),
    parity: defineJob('resolver', 'parity', 'edit', [3, 5], owned, repair, {
      evidence: 'repair',
      criteria: 'Fix every assigned semantic parity finding in the cohesive repair group without running builds, lints, or tests. Document any justified edits outside assigned scope in outOfScopeEdits.',
      instruction: 'Apply cohesive semantic parity fixes across the assigned findings; deterministic build, lint, and test verification runs once after merging all parity repair branches.',
    }, { profile: 'scoped', allowWorkspaceRoot: true, allowSpillover: true, tier: 'frontier' }),
  }),
  auditor: defineRole('auditor', `Independently inspect source, target, contract, policy and obligations. Do not rely on writer claims.
Focus on semantic correctness: logic parity, edge cases, error handling, invariants, data types, omissions, and stubs.
Report actionable gaps as findings with unique ids, severity, category, affected paths and obligation ids.
Optionally set repairGroup (short id) on non-deferred findings to group tightly coupled fixes into one cohesive repair batch.
Set deferredToStage (4 or 5) only on minor/info findings that genuinely cannot be satisfied until workspace integration (4)
or full-workspace parity (5). When out-of-scope spillover edits are present, review each path in spilloverReview with
approved and an optional note; if a spillover edit is harmful or breaks a contract, emit a finding to revert or fix it.
List directly verified obligation ids in witnessed and include citations where helpful.`, {
    source: 'assigned', tools: 'read',
    criteria: 'Judge semantic parity independently from source and target code. Cite existing one-based lines when providing citations.',
  }, target, audit, {
    task: defineJob('auditor', 'task', 'read', [3], target, audit, {
      instruction: 'Audit the task diff and target files semantically against the mapped source slice, unit contract, task obligations, and any out-of-scope edits. Focus on behavioral parity rather than compiler diagnostics that unit verification will catch.',
    }),
    parity: defineJob('auditor', 'parity', 'read', [3, 5], target, audit, {
      evidence: 'parity',
      instruction: 'Perform a semantic parity audit of the unit or workspace seams against all owned reference sources, contracts, obligations, deferred debt, and spillovers. Group tightly coupled findings using repairGroup.',
    }),
  }),
  finalizer: defineRole('finalizer', `Finalize the migrated project with executable end-to-end tests and accurate documentation.
Do not modify production code.`, {
    source: 'test-owners', tools: 'shell',
    criteria: 'Edit only the exact assigned files in scope. Use workspace commands and configured entry points.',
  }, owned, e2e, {
    test: defineJob('finalizer', 'test', 'shell', [5], owned, e2e, {
      criteria: `Edit only the exact tests in scope. Use workspace commands and the configured entry points and assets.
Oracle scenarios describe independent verification, not files or commands available in the checkout.
Use unique test names per file. Each defect needs a failing assertion.
Assert production crashes: unasserted crashes, hook and load failures cannot be attributed.
For defects return failed and one finding per failing assertion with test:{path,name},
affected obligation ids and task-owned production paths. Match runner results. Tests are pinned during repair.
For incomplete runs return failed without findings.`,
      instruction: 'Write executable end-to-end tests for observable behavior, realistic inputs and failures derived from the source.',
    }),
    docs: defineJob('finalizer', 'docs', 'edit', [5], owned, edit, {
      criteria: `Edit only the exact documentation files in scope. Use workspace commands and public contracts.
Read the listed tests for examples. Workspace checks are suite evidence, not proof of individual examples.
Do not claim waived checks, missing tests or unconfigured usage as verified.`,
      instruction: 'Document how to build, test, operate and use the migrated project and verify examples against the implementation.',
    }),
  }),
};

type RegistryJobs = { [R in Role]: keyof (typeof ROLE_REGISTRY)[R]['jobs'] }[Role];
type Complete<T extends readonly never[]> = T;
export type RegisteredJob = RegistryJobs;
export type AgentJobId = RegisteredJob;
export type AgentJobFor<R extends Role = Role> = R extends Role ? keyof (typeof ROLE_REGISTRY)[R]['jobs'] : never;
type Entries = { [R in Role]: (typeof ROLE_REGISTRY)[R]['jobs'][keyof (typeof ROLE_REGISTRY)[R]['jobs']] }[Role];
export type RegistryCoverage = Complete<[Exclude<RegistryJobs, Entries['id']>, Exclude<Entries['id'], RegistryJobs>]>[number];
type Entry<J extends RegisteredJob, R extends Role = Role> = Extract<Entries, { role: R; id: J }>;
export type JobRole<J extends RegisteredJob> = Entry<J>['role'];
export type JobInput<J extends RegisteredJob, R extends Role = Role> = Entry<J, R> extends { input(facts: infer I): JobContextRequest } ? I : never;
export type JobOutput<J extends RegisteredJob, R extends Role = Role> = Entry<J, R> extends { output: z.ZodType<infer O> } ? O : never;
export type JobWorkspace<J extends RegisteredJob, R extends Role = Role> = Entry<J, R>['workspace'];
export type JobTools<J extends RegisteredJob, R extends Role = Role> = Entry<J, R>['tools'];
export type JobProfile<J extends RegisteredJob | undefined = undefined, R extends Role = Role> = J extends RegisteredJob ? NonNullable<Entry<J, R>['profile']> : ProfileId;

type Values<T> = T extends object ? T[keyof T] : never;
function values<T extends object>(object: T): Values<T>[];
function values(object: object): unknown[] { return Object.values(object); }

export const agentJob = z.enum([...new Set(values(ROLE_REGISTRY).flatMap(entry => values(entry.jobs).map(job => job.id)))]);

export function ownsAgentJob(role: Role, job: AgentJobId) {
  return Object.hasOwn(ROLE_REGISTRY[role].jobs, job);
}

export function registeredJob<R extends Role, J extends AgentJobFor<R>>(role: R, job: J): Entry<J, R>;
export function registeredJob(role: Role, job: AgentJobId): Entries;
export function registeredJob(role: Role, job: AgentJobId): Entries {
  const match = values(ROLE_REGISTRY[role].jobs).find(entry => entry.id === job);
  if (!match) throw new Error(`Agent job ${job} is not registered for role ${role}`);
  return match;
}

export function agentContext<R extends Role>(role: R, job?: AgentJobFor<R>, recovery = false): RoleContext {
  const selected = job ? registeredJob(role, job) : undefined;
  const context = selected ? contextFor(role, selected.tools, selected.context) : ROLE_REGISTRY[role].context;
  const resolved = role === 'finalizer' && job === 'docs' ? { ...context, source: 'verified-examples' as const } : context;
  return recovery ? { ...resolved, tools: 'read' } : resolved;
}

export function jobContext(work: AgentAssignment<AgentJobId>): JobContextRequest | undefined {
  if (!work.job) return;
  const entry = registeredJob(work.role, work.job);
  const request: JobContextRequest = {
    ...contextFor(work.role, entry.tools, entry.context),
    role: work.role,
    job: work.job,
    scope: work.contextScope,
  };
  if (work.role === 'finalizer' && work.job === 'docs') return { ...request, source: 'verified-examples' };
  return request;
}

export function responseSchema(work: AgentAssignment<AgentJobId>) {
  const selected = work.job ? registeredJob(work.role, work.job) : undefined;
  return selected?.output ?? ROLE_REGISTRY[work.role].output;
}
