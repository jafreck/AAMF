import { z } from 'zod';
import { citation, id, path, proposal, reportedIssue, result, testIdentity, type AgentAssignment, type AgentCapability,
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
type JobFacts<R extends Role, J extends string> = AssignmentFields & { role: R; job: J } &
  PlanFor<J> & (J extends 'recover-trailer' ? { recovery?: Recovery } : unknown);

type WorkspaceFor<R extends Role> = R extends 'architect' ? { kind: 'read-only'; scope: 'source' }
  : R extends 'auditor' ? { kind: 'read-only'; scope: 'target' }
  : R extends 'implementer' ? { kind: 'owned-paths' | 'read-only'; scope: 'target' }
  : R extends 'resolver' ? { kind: 'owned-paths' | 'workspace'; scope: 'target' }
  : { kind: 'owned-paths'; scope: 'target' };
type ToolsFor<R extends Role> = R extends 'architect' | 'auditor' ? 'read'
  : R extends 'integrator' | 'doc-writer' ? 'read' | 'edit' : Tools;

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
  architect: defineRole('architect', `Design a target architecture and return the complete proposed plan. Include fileMappings
and submoduleSplits for split sources. Partition all indexed source lines among tasks exactly once using
inclusive ranges for splits. Respect maxLinesPerTask. Use unique IDs (unit and task IDs share one global
namespace), disjoint unit roots, acyclic unit dependencies and intra-unit task dependencies. Keep every task
path inside its unit root; use a unit rooted at "." for workspace-level files. Each unit's evolves may name
only direct dependencies, and across the plan each dependency may be evolved by at most maxApiEvolutionsPerUnit
units. Specify seamBreaks with obligations and explicit source seam ids for seams replaced by the target architecture;
unbroken seams derive unit dependencies.
Choose unit boundaries around the target architecture, not source structure.
Describe public boundaries and external contracts. Declare direct upstream API dependencies in evolves.
Order overlapping serial tasks by dependency. Keep wide leaves off the shared spine. Include temporary wiring
only for spine paths. Reserve disjoint finalization test and documentation paths. Define observable obligations
and assign them to tasks for policy, compatibility and build profiles beyond the runtime-managed ones. Configured
requirement obligations are added by the validator to every unit; do not declare or paraphrase them. Address every
configured requirement in the design.`, {
    source: 'overview', tools: 'read',
    criteria: 'Cover every source, seam and obligation. Revise the rejected proposal in previous when present.',
  }, source, design, {
    proposal: defineJob('architect', 'proposal', 'read', [1], source, design),
  }),
  implementer: defineRole('implementer', `Port the assigned source behavior and tests into the specified paths, including failures and edge cases.
Honor the unit contract. Never change unrelated APIs or weaken verification. If a permitted upstream API change
is essential, stop without edits and return failed with apiChangeRequest identifying the unit and reason.`, {
    source: 'assigned', tools: 'shell',
    criteria: 'Deliver a nonempty implementation matching the mapped ranges, upstream APIs, tests and requirements.',
  }, owned, implement, {
    serial: defineJob('implementer', 'serial', 'shell', [3], owned, implement, {
      instruction: 'Preserve already accepted predecessor work.',
    }),
    leaf: defineJob('implementer', 'leaf', 'shell', [3], owned, implement, {
      instruction: 'Work in isolation; preserve shared manifests, lockfiles and barrel files.',
    }),
    'recover-trailer': defineJob('implementer', 'recover-trailer', 'read', [3], target, edit, {
      criteria: 'Correct only the response trailer. Preserve the frozen subject and the original edits; do not make new edits.',
      instruction: 'Correct only the response trailer on the frozen subject. Preserve the original edits; do not make new edits or request scope or API evolution.',
    }),
  }),
  integrator: defineRole('integrator', `Compose the completed work into a coherent unit. Connect the public API and shared spine.
Preserve contributing task behavior and check dependency seams. Never commit temporary verification wiring.`, {
    source: 'assigned', tools: 'edit',
    criteria: 'Preserve task behavior, pass unit checks and never deliver temporary verification wiring.',
  }, owned, edit, {
    spine: defineJob('integrator', 'spine', 'edit', [3], owned, edit, {
      instruction: 'Create only shared contracts and spine needed by downstream leaves.',
    }),
    integration: defineJob('integrator', 'integration', 'edit', [3], owned, edit, {
      instruction: 'Reconcile completed leaves and shared wiring without overwriting independent changes.',
    }, undefined, true),
    api: defineJob('integrator', 'api', 'edit', [3], owned, edit, {
      instruction: 'Make only the authorized API evolution; check affected callers.',
    }, undefined, true),
    publish: defineJob('integrator', 'publish', 'edit', [3], owned, edit, {}, undefined, true),
  }),
  resolver: defineRole('resolver', `Repair assigned findings at their cause. Add regression coverage where appropriate.
If a repair needs a path outside the grant, stop without edits and return failed with scopeRequests naming the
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
    }, 'scoped', undefined, 'frontier'),
  }),
  auditor: defineRole('auditor', `Independently inspect source, target, contract, policy and obligations. Do not rely on writer claims.
Return checkedFiles listing every assigned target file actually inspected, including new files and deletions.
For each directly verified obligation put its exact id in witnessed. Independently recheck each supplied finding
against the original failure and list its exact id in confirmed only if resolved. Provide citations for every
witnessed and confirmed id: checked target path, relevant line if present, and a concrete reason explaining
the evidence. Confirmations must cite the causal change. Report actionable gaps as findings with unique ids,
severity, category, affected paths and obligation ids. Missing evidence is failed, not a waiver.
Failed never certifies anything; report actionable defects as major or critical. Minor/info are advisory.`, {
    source: 'assigned', tools: 'read',
    criteria: `checkedFiles must equal scope, including additions, manifests and deletions even if absent from a patch.
Cite existing one-based lines or inclusive ranges only.`,
  }, target, review, {
    audit: defineJob('auditor', 'audit', 'read', [3, 4, 5], target, review, {
      instruction: 'Pass only with all obligations witnessed and no findings.',
    }),
    confirmation: defineJob('auditor', 'confirmation', 'read', [3, 4, 5], target, confirmation, {
      evidence: 'causal', instruction: `Pass only with all obligations witnessed and no new findings.
Confirm each assigned finding by exact id and cite at least one of that finding's exact paths.`,
    }),
    discovery: defineJob('auditor', 'discovery', 'read', [5], target, review, {
      evidence: 'parity', instruction: 'Discover shard-wide gaps including omissions, stubs and dependency seams; cite exact parity paths for proven obligations.',
    }),
    verdict: defineJob('auditor', 'verdict', 'read', [5], target, review, {
      evidence: 'parity', instruction: 'Review all assigned files and witness every assigned obligation for certification, citing exact parity paths.',
    }),
  }),
  'e2e-tester': defineRole('e2e-tester', `Write executable end-to-end tests for observable behavior, realistic inputs and failures.
Derive expectations from the source, not the target implementation. Do not modify production code.`, {
    source: 'test-owners', tools: 'shell',
    criteria: `Edit only the exact tests in scope. Use workspace commands and the configured entry points and assets.
Oracle scenarios describe independent verification, not files or commands available in the checkout.
Use unique test names per file. Each defect needs a failing assertion.
Assert production crashes: unasserted crashes, hook and load failures cannot be attributed.
For defects return failed, outputFiles and one finding per failing assertion with test:{path,name},
affected obligation ids and task-owned production paths. Match runner results. Tests are pinned during repair.
For incomplete runs return failed without findings.`,
  }, owned, e2e, {
    test: defineJob('e2e-tester', 'test', 'shell', [5], owned, e2e),
  }),
  'doc-writer': defineRole('doc-writer', `Document how to build, test, operate and use the migrated project. Verify examples and
compatibility claims against the implementation. Do not modify production code.`, {
    source: 'verified-examples', tools: 'edit',
    criteria: `Edit only the exact documentation files in scope. Use workspace commands and public contracts.
Read the listed tests for examples. Workspace checks are suite evidence, not proof of individual examples.
Do not claim waived checks, missing tests or unconfigured usage as verified.`,
  }, owned, edit, {
    examples: defineJob('doc-writer', 'examples', 'edit', [5], owned, edit),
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
  if (recovery && role === 'implementer') return contextFor(role, 'read', registeredJob('recover-trailer').context);
  if (selected) {
    const context = contextFor(role, selected.tools, selected.context);
    return recovery ? { ...context, tools: 'read' } : context;
  }
  const context = ROLE_REGISTRY[role].context;
  return recovery ? { ...context, tools: 'read' } : context;
}

export function jobContext(work: AgentAssignment<AgentJobId>): JobContextRequest | undefined {
  if (!work.job) return;
  const entry: JobDefinition<Role, AgentJobId> = registeredJob(work.job);
  if (entry.role !== work.role) throw new Error(`Agent job ${work.job} belongs to ${entry.role}, not ${work.role}`);
  return entry.input({ ...work, job: work.job });
}

export function responseSchema(work: AgentAssignment<AgentJobId>, recovery = false) {
  const selected = work.job && registeredJob(work.job);
  if (selected && selected.role !== work.role) throw new Error(`Agent job ${work.job} belongs to ${selected.role}, not ${work.role}`);
  if (recovery && work.role === 'implementer') return registeredJob('recover-trailer').output;
  return selected?.output ?? ROLE_REGISTRY[work.role].output;
}
