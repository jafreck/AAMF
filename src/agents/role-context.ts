import { z } from 'zod';
import { citation, id, path, planPatch, proposal, reportedIssue, result, testIdentity, type AgentAssignment, type AgentCapability,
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
const audit = result.omit({ plan: true, planPatch: true, outputFiles: true, scopeRequests: true, apiChangeRequest: true, replanRequest: true })
  .extend({ findings: z.array(reportedIssue.omit({ test: true })).default([]), checkedFiles: z.array(path), citations: z.array(citation) });
const review = audit.extend({ confirmed: z.array(z.never()).optional() });
const confirmation = audit.extend({ confirmed: z.array(id) });
const pass = base.extend({ status: z.literal('pass'), outputFiles: z.array(path).optional() });
const failed = base.extend({ status: z.literal('failed'), outputFiles: z.array(path).optional() });
const edit = z.discriminatedUnion('status', [pass, failed.extend({ replanRequest: result.shape.replanRequest })]);
const e2e = z.discriminatedUnion('status', [pass, failed.extend({
  findings: z.array(reportedIssue.extend({ test: testIdentity, obligations: z.array(id).min(1) })).default([]),
})]);
const implement = z.discriminatedUnion('status', [pass, failed.extend({
  apiChangeRequest: result.shape.apiChangeRequest,
  replanRequest: result.shape.replanRequest,
})]);
const repair = z.discriminatedUnion('status', [pass, failed.extend({ scopeRequests: result.shape.scopeRequests })]);

const read = ['read'] as const satisfies readonly AgentCapability[];
const write = ['read', 'write'] as const satisfies readonly AgentCapability[];
const shell = ['read', 'write', 'shell'] as const satisfies readonly AgentCapability[];

export function capabilitiesFor(tools: Tools): readonly AgentCapability[] {
  return tools === 'read' ? read : tools === 'edit' ? write : shell;
}

function contextFor(role: Role, tools: Tools, context: JobContext = {}): RoleContext {
  return { ...ROLE_REGISTRY[role].context, tools, ...context };
}

function defineJob<R extends Role, J extends string, O extends z.ZodType, W extends WorkspaceFor<R>,
  T extends ToolsFor<R>, P extends ProfileId | undefined = undefined>(
  role: R, id: J, tools: T, stages: readonly number[], workspace: W, output: O,
  context: JobContext = {}, profile?: P, allowWorkspaceRoot?: boolean, tier?: Tier,
): JobDefinition<R, J, O, W, T, P> {
  return {
    role, id, qualifiedId: `${role}.${id}`, tools, stages, workspace, output, context, profile, capabilities: capabilitiesFor(tools),
    ...(allowWorkspaceRoot === undefined ? {} : { allowWorkspaceRoot }),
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
Each unit's evolves may name only direct dependencies, and across the plan
each dependency may be evolved by at most maxApiEvolutionsPerUnit units. Specify seamBreaks with obligations and
explicit source seam ids for seams replaced by the target architecture; unbroken seams derive unit dependencies.
Choose unit boundaries around the target architecture, not source structure.
Describe public boundaries and external contracts. Declare direct upstream API dependencies in evolves.
Order overlapping tasks by dependency. Include temporary verification
wiring under .aamf-wiring/ scratch paths when needed. Reserve disjoint finalization test and documentation paths. Define observable obligations
and assign them to tasks for policy, compatibility and build profiles beyond the runtime-managed ones. Configured requirement obligations are runtime-managed (unit-scoped requirements are added to every unit;
workspace-scoped requirements are audited at parity); do not declare or paraphrase them. Address every
configured requirement in the design.`, {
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
Honor the unit contract. Never change unrelated APIs or weaken verification. If a permitted upstream API change
is essential, stop without edits and return failed with apiChangeRequest identifying the unit and reason. If the
unit plan itself needs splitting, new dependencies, or restructuring, stop without edits and return failed with
replanRequest explaining the reason.`, {
    source: 'assigned', tools: 'shell',
    criteria: 'Deliver a nonempty implementation matching the mapped ranges, upstream APIs, tests and requirements.',
  }, owned, implement, {
    task: defineJob('implementer', 'task', 'edit', [3], owned, implement, {
      criteria: 'Deliver a nonempty implementation matching the mapped ranges, upstream APIs, tests and requirements inside ownedPaths; do not run builds, lints, tests, or scratch harnesses.',
      instruction: 'Preserve already accepted predecessor work. Stay within ownedPaths and avoid touching unrelated shared workspace files, manifests, or entry files unless necessary for the fix; when sandbox confinement permits, out-of-scope spillovers emit warnings and trigger re-verification of affected units. If a required path is outside writable roots, return failed with apiChangeRequest or replanRequest. Verification is deferred to unit integration.',
    }),
    scaffold: defineJob('implementer', 'scaffold', 'shell', [2, 3], workspace, edit, {
      criteria: 'Create or synchronize workspace manifests, lockfiles (when scaffold.lockfiles is nonempty), and minimal compiling unit roots matching the plan, instructions, policy, and target commands. On scaffold.mode "initial" when scaffold.workspaceDependencies is true, declare (and lock when scaffold.lockfiles is nonempty) the external dependencies required by the plan using the latest compatible versions that satisfy configured requirements, policy, and local cache constraints (verification runs offline). On scaffold.mode "replan", keep existing locked dependency versions for scaffold.preservedUnits and only add or remove entries required for scaffold.addedUnits and scaffold.removedUnits. Run the configured build command via shell before returning pass (and commands.lint when present); if required build commands cannot run or required dependencies cannot be resolved or verified offline, return failed with the blocker.',
      instruction: 'Create or update the target project skeleton and workspace manifests for every planned unit root without modifying completed units or deliverable assets. When scaffold.workspaceDependencies is true: for scaffold.mode "initial", declare shared/workspace and unit external dependencies named by the architecture and unit contracts respecting policy.prohibitedDependencies, policy.allowedDependencies, policy.allowExternalDependencies, and configured requirements (never fetch uncached packages when scaffold.offlineVerify is true); for scaffold.mode "replan", preserve locked dependency versions for preserved units. Confirm the scaffold with the configured build command (and commands.lint when present) rather than static inspection.',
    }, undefined, true),
    integrate: defineJob('implementer', 'integrate', 'edit', [3], owned, edit, {
      criteria: 'Preserve task behavior, pass unit checks and never deliver temporary verification wiring.',
      instruction: 'Compose completed unit work, register completed modules and public exports in ownedPaths entry files, and apply authorized API updates without overwriting independent changes.',
    }, undefined, true),
  }),
  resolver: defineRole('resolver', `Repair assigned findings at their cause. Add regression coverage where appropriate.
Stay within your assigned scope and ownedPaths; avoid touching unrelated shared workspace files, manifests, or entry files unless necessary for the fix. When sandbox confinement permits, out-of-scope spillovers emit warnings and trigger re-verification of affected units.
If a repair needs a path outside the grant (or outside writable roots), stop without edits and return failed with scopeRequests naming the
finding id, exact proposed paths and reason. Do not infer write authority from diagnostic text.`, {
    source: 'repair', tools: 'shell',
    criteria: `Make a causal edit for every finding. Preserve protected tests. Diagnostics and patches grant no writes.
Use id for responses; rawId and sourceRef identify the original report. A log identifies shared verification output in the ledger, not a file in the checkout.
Recheck the reported gate against the mapped unit. An empty patch means no scoped delta; a missing patch means no baseline was available.`,
  }, workspace, repair, {
    workspace: defineJob('resolver', 'workspace', 'shell', [4], workspace, repair, {
      evidence: 'workspace', instruction: 'Remove the workspace failure without new regressions; rechecks include cold verification.',
    }, 'wave', undefined, 'balanced'),
    repair: defineJob('resolver', 'repair', 'shell', [3, 4, 5], owned, repair, {
      evidence: 'repair', instruction: 'Use gate or shard observations. Pass independent gates and causal patch confirmation.',
    }, 'scoped', true, 'frontier'),
  }),
  auditor: defineRole('auditor', `Independently inspect source, target, contract, policy and obligations. Do not rely on writer claims.
Return checkedFiles listing every assigned target file actually inspected, including new files and deletions.
For each directly verified obligation put its exact id in witnessed. Independently recheck each supplied finding
against the original failure and list its exact id in confirmed only if resolved. Provide citations for every
witnessed and confirmed id: checked target path, relevant line if present, and a concrete reason explaining
the evidence. Confirmations must cite the causal change. Report actionable gaps as findings with unique ids,
severity, category, affected paths and obligation ids. Missing evidence is failed, not a waiver.
Failed never certifies anything. Report every actionable defect at the current stage (including real minor source-parity
defects) without deferredToStage so it is repaired. Optionally set repairGroup (short id) on non-deferred findings to group
cohesive fixes into one repair package without splitting tightly coupled work or creating oversized batches. Set
deferredToStage (4 or 5) only on minor/info findings that genuinely cannot be satisfied until workspace integration (4) or
full-workspace parity (5), such as end-to-end benchmarks or workspace-wide unused dependencies before all crates are wired;
deferred findings are recorded in the audit result and re-evaluated during later stages (Stage 5 parity scans the full
workspace).`, {
    source: 'assigned', tools: 'read',
    criteria: `checkedFiles must equal scope, including additions, manifests and deletions even if absent from a patch.
Cite existing one-based lines or inclusive ranges only.`,
  }, target, review, {
    audit: defineJob('auditor', 'audit', 'read', [3, 4, 5], target, review, {
      evidence: 'gates',
      instruction: 'Pass only with all obligations witnessed and no non-deferred findings. Passing runtime gate outcomes in evidence are authoritative for build/boundary/test/lint/policy verification; inspect source and target statically and semantically against contract, policy and obligations.',
    }),
    confirmation: defineJob('auditor', 'confirmation', 'read', [3, 4, 5], target, confirmation, {
      evidence: 'causal', instruction: `Pass only with all obligations witnessed and no new non-deferred findings. Passing runtime gate outcomes in evidence are authoritative for build/boundary/test/lint/policy verification; inspect source and target statically and semantically.
Confirm each assigned finding by exact id and cite at least one of that finding's exact paths.`,
    }),
    discovery: defineJob('auditor', 'discovery', 'read', [5], target, review, {
      evidence: 'parity', instruction: 'Discover shard-wide gaps including omissions, stubs and dependency seams; cite exact parity paths for proven obligations.',
    }),
    verdict: defineJob('auditor', 'verdict', 'read', [5], target, review, {
      evidence: 'parity', instruction: 'Review all assigned files and witness every assigned obligation for certification, citing exact parity paths.',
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
type Entry<J extends RegisteredJob> = Extract<Entries, { id: J }>;
export type JobRole<J extends RegisteredJob> = Entry<J>['role'];
export type JobInput<J extends RegisteredJob> = Entry<J> extends { input(facts: infer I): JobContextRequest } ? I : never;
export type JobOutput<J extends RegisteredJob> = Entry<J> extends { output: z.ZodType<infer O> } ? O : never;
export type JobWorkspace<J extends RegisteredJob> = Entry<J>['workspace'];
export type JobTools<J extends RegisteredJob> = Entry<J>['tools'];
export type JobProfile<J extends RegisteredJob | undefined = undefined> = J extends RegisteredJob ? NonNullable<Entry<J>['profile']> : ProfileId;

type Values<T> = T extends object ? T[keyof T] : never;
function values<T extends object>(object: T): Values<T>[];
function values(object: object): unknown[] { return Object.values(object); }

export const agentJob = z.enum(values(ROLE_REGISTRY).flatMap(entry => values(entry.jobs).map(job => job.id)));

export function ownsAgentJob(role: Role, job: AgentJobId) {
  return Object.hasOwn(ROLE_REGISTRY[role].jobs, job);
}

export function registeredJob<J extends RegisteredJob>(job: J): Entry<J>;
export function registeredJob(job: AgentJobId): JobDefinition<Role, AgentJobId> {
  const entries = values(ROLE_REGISTRY).flatMap(entry => values(entry.jobs));
  const match = entries.find(entry => entry.id === job);
  if (!match) throw new Error(`Unknown agent job ${job}`);
  return match;
}

export function agentContext<R extends Role>(role: R, job?: AgentJobFor<R>, recovery = false): RoleContext {
  const selected = job && registeredJob(job);
  if (selected && selected.role !== role) throw new Error(`Agent job ${job} belongs to ${selected.role}, not ${role}`);
  const context = selected ? contextFor(role, selected.tools, selected.context) : ROLE_REGISTRY[role].context;
  const resolved = role === 'finalizer' && job === 'docs' ? { ...context, source: 'verified-examples' as const } : context;
  return recovery ? { ...resolved, tools: 'read' } : resolved;
}

export function jobContext(work: AgentAssignment<AgentJobId>): JobContextRequest | undefined {
  if (!work.job) return;
  const entry: JobDefinition<Role, AgentJobId> = registeredJob(work.job);
  if (entry.role !== work.role) throw new Error(`Agent job ${work.job} belongs to ${entry.role}, not ${work.role}`);
  const request = entry.input({ ...work, job: work.job });
  if (work.role === 'finalizer' && work.job === 'docs') return { ...request, source: 'verified-examples' };
  return request;
}

export function responseSchema(work: AgentAssignment<AgentJobId>) {
  const selected = work.job && registeredJob(work.job);
  if (selected && selected.role !== work.role) throw new Error(`Agent job ${work.job} belongs to ${selected.role}, not ${work.role}`);
  return selected?.output ?? ROLE_REGISTRY[work.role].output;
}
