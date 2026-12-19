import { z } from 'zod';

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
export type Stop = 'init' | 'plan' | 'skeleton' | `unit:${string}` | 'oracle' | 'verified' | 'final';
export const path = z.string().min(1).refine(value => !/[\0\\:\r\n]/.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'));
export const scope = z.union([path, z.literal('.')]);
const line = z.int().positive();
export const sourceRange = z.strictObject({ path, start: line, end: line })
  .refine(range => range.end >= range.start, 'Source range ends before its first line');
export type SourceRange = z.infer<typeof sourceRange>;
export const testIdentity = z.strictObject({ path, name: z.string().min(1) });
export type TestIdentity = z.infer<typeof testIdentity>;
export type Attribution =
  | { kind: 'attributed'; tests: TestIdentity[] }
  | { kind: 'unattributable'; reason: 'non-assertion' | 'no-identities' | 'invalid-report' }
  | { kind: 'unattributable'; reason: 'duplicate-name'; test: TestIdentity };
export const reportedIssue = z.strictObject({
  id, message: z.string().min(1), paths: z.array(scope).min(1), obligations: z.array(id).default([]),
  severity: z.enum(['critical', 'major', 'minor', 'info']).optional(), category: z.string().min(1).optional(),
  test: testIdentity.optional(), sourceRef: z.string().min(1).optional(),
});
export const issue = reportedIssue.extend({ rawId: id.optional(), filePath: path.optional(), line: line.optional() });
export type Issue = z.infer<typeof issue>;
export const blockingFinding = ({ severity }: Pick<Issue, 'severity'>) => severity !== 'minor' && severity !== 'info';
type FileEntry = { blob: string; mode: string };
export type ParityChange = { key: string; opaque?: FileEntry & { path: string; digest: string } } & (
  | { delta: { path: string; before: FileEntry | null; after: FileEntry | null }; patch?: string }
  | { file: string });
export type RepairFinding = Issue & { evidence?:
  | { diagnostics: string; subject: string }
  | { gate: string; exitCode?: number; subject: string; log: string; tests?: TestIdentity[] }
  | { shard: string; subject: string; citations: Result['citations']; parity: ParityChange[] }
};
export const task = z.strictObject({
  id, description: z.string().min(1), sources: z.array(path).min(1), paths: z.array(path).min(1),
  dependsOn: z.array(id).default([]), obligations: z.array(id).default([]),
  ranges: z.array(sourceRange).min(1).optional(), estimatedLines: line.optional(),
});
export const unit = z.strictObject({
  id, root: scope, contract: z.string().min(1), dependsOn: z.array(id).default([]),
  mode: z.enum(['serial', 'wide']), tasks: z.array(task).min(1),
  spine: z.array(path).default([]), wiring: z.record(path, z.string()).default({}),
  evolves: z.array(id).optional(),
  packageName: z.string().min(1).optional(),
  publicBoundary: z.boolean().optional(), externalContract: z.string().min(1).optional(),
});
const splitTarget = z.strictObject({ targetPath: path, start: line, end: line })
  .refine(split => split.end >= split.start, 'Invalid split range');
export const proposal = z.strictObject({
  architecture: z.string().min(1), units: z.array(unit).min(1),
  obligations: z.array(z.strictObject({ id, description: z.string().min(1) })).min(1),
  finalization: z.strictObject({ tests: z.array(path).min(1), documentation: z.array(path).min(1) }),
  charter: z.string().min(1).optional(),
  fileMappings: z.record(path, path).optional(),
  submoduleSplits: z.record(path, z.array(splitTarget).min(1)).optional(),
  cycleBreaks: z.array(z.strictObject({ from: id, to: id, obligation: id })).optional(),
});
export type Plan = z.infer<typeof proposal>;
export type Unit = z.infer<typeof unit>;
export type Task = z.infer<typeof task>;
export interface Source {
  fingerprint: string;
  root: string;
  files: readonly string[];
  context(files: readonly string[], ranges?: readonly SourceRange[], references?: readonly string[]): Promise<string>;
  overview: string;
}

export const role = z.enum(['architect', 'implementer', 'integrator', 'resolver', 'auditor', 'e2e-tester', 'doc-writer']);
export type Role = z.infer<typeof role>;
const jobIds = {
  architect: ['proposal'],
  implementer: ['serial', 'leaf', 'recover-trailer'],
  integrator: ['spine', 'integration', 'api', 'publish'],
  resolver: ['workspace', 'repair'],
  auditor: ['audit', 'confirmation', 'discovery', 'verdict'],
  'e2e-tester': ['test'],
  'doc-writer': ['examples'],
} as const satisfies Record<Role, readonly [string, ...string[]]>;
export const agentJob = z.enum([...jobIds.architect, ...jobIds.implementer, ...jobIds.integrator, ...jobIds.resolver,
  ...jobIds.auditor, ...jobIds['e2e-tester'], ...jobIds['doc-writer']]);
export type AgentJobId = z.infer<typeof agentJob>;
export type AgentJob = AgentJobId;
export type AgentJobFor<R extends Role = Role> = R extends Role ? (typeof jobIds)[R][number] : never;
export type AgentJobRole<J extends AgentJob = AgentJob> = { [R in Role]: Extract<J, AgentJobFor<R>> extends never ? never : R }[Role];
export type QualifiedAgentJob = { [R in Role]: `${R}.${AgentJobFor<R>}` }[Role];
export type StageInput<R extends Role = Role> = { [K in R]: { role: K; job: AgentJobFor<K> } }[R];
export type OptionalStageInput<R extends Role = Role> = { role?: never; job?: AgentJobFor<R> } | StageInput<R>;
export function ownsAgentJob(role: Role, job: AgentJob) {
  return jobIds[role].some(id => id === job);
}
export const agentCapability = z.enum(['read', 'search', 'source-kb', 'target-kb', 'write', 'edit', 'shell', 'execute', 'delegate']);
export type AgentCapability = z.infer<typeof agentCapability>;
export type WorkspacePermission =
  | { kind: 'read-only'; scope: 'source' | 'target' }
  | { kind: 'owned-paths'; scope: 'target' }
  | { kind: 'workspace'; scope: 'target' };
export type ContextScope = { kind: 'run' } | { kind: 'unit'; unitId: string } | { kind: 'workspace' };
export type PromptSegment = { sha256: string; bytes: number };
export type PromptSegments = Record<'role' | 'workspace' | 'unit' | 'task' | 'attempt', PromptSegment>;
export interface RoleInputs {
  source: 'overview' | 'assigned' | 'repair' | 'test-owners' | 'verified-examples';
  evidence?: 'workspace' | 'repair' | 'causal' | 'parity';
}
export interface TreeEvidence {
  readonly tree: string;
  readonly kind: NonNullable<RoleInputs['evidence']>;
  readonly content: string;
}
export interface FinalizationEvidence {
  readonly files: ReadonlyMap<string, unknown>;
  readonly scenarios?: readonly string[];
  readonly checks?: readonly { name: string; waiver: string | null }[];
}
export interface SelectionDetails {
  readonly task?: { id: string; description: string; dependsOn: readonly string[] };
  readonly units?: readonly {
    id: string; spine: readonly string[];
    tasks: readonly { id: string; description: string; paths: readonly string[]; dependsOn: readonly string[]; obligations: readonly string[] }[];
  }[];
  readonly requester?: string;
  readonly reason?: string;
  readonly contract?: string;
  readonly proposal?: { task: string | null; summary: string; findings: readonly Issue[] };
  readonly shard?: string;
  readonly sourceParity?: Readonly<Record<string, string>>;
  readonly entryPoints?: readonly string[];
  readonly workspace?: { build: string | null; test: string | null; testRunner: string | null };
  readonly owners?: readonly { obligations: readonly string[]; paths: readonly string[] }[];
  readonly assets?: readonly { role?: string; kind: string; notes?: string; path: string; targetPath?: string }[];
  readonly oracle?: { scenarios: readonly string[]; verify: string; differential: string | null } | null;
  readonly deliverables?: readonly { path: string; targetPath?: string; kind: string; notes?: string; role?: string }[];
  readonly tests?: readonly string[];
  readonly workspaceChecks?: readonly { name: string; waiver: string | null }[];
}
export interface Selection {
  readonly tasks?: readonly Task[];
  readonly paths?: readonly string[];
  readonly obligations?: readonly string[];
  readonly affected?: readonly string[];
  readonly details?: SelectionDetails;
}
export interface Brief<J extends AgentJob = AgentJob> {
  readonly design?: Plan;
  readonly job?: J;
  readonly unit?: Unit;
  readonly evidence?: TreeEvidence;
  readonly priority?: number;
  readonly selection?: Selection;
  readonly finalization?: FinalizationEvidence;
  readonly contextScope?: ContextScope;
  readonly proposal?: { testPatterns: readonly string[] };
}
export const citation = z.strictObject({ id, path, line: line.optional(), reason: z.string().trim().min(1) });
export const apiChangeRequest = z.strictObject({ unit: id, reason: z.string().trim().min(1) });
export const scopeRequest = z.strictObject({ id, paths: z.array(scope).min(1), reason: z.string().trim().min(1) });
export const result = z.strictObject({
  status: z.enum(['pass', 'failed']), summary: z.string(),
  findings: z.array(reportedIssue).default([]), witnessed: z.array(id).default([]), plan: proposal.optional(),
  confirmed: z.array(id).optional(),
  citations: z.array(citation).optional(), checkedFiles: z.array(path).optional(),
  apiChangeRequest: apiChangeRequest.optional(), scopeRequests: z.array(scopeRequest).optional(),
  outputFiles: z.array(path).optional(),
});
export type Result = z.infer<typeof result>;
export class ResponseCorrection extends Error {}
export class UnauthorizedEdit extends Error {}

export function inScope(paths: readonly string[], file: string) {
  return paths.some(root => root === '.' || root === file || file.startsWith(`${root}/`));
}

export interface Assignment {
  readonly role: Role;
  readonly job?: AgentJob;
  readonly stage?: number;
  readonly contextScope?: ContextScope;
  readonly ownedPaths?: readonly string[];
  readonly capabilities?: readonly AgentCapability[];
  readonly ranges?: readonly SourceRange[];
  readonly evidence?: string;
  readonly workId: string;
  readonly attempt: number;
  readonly source: string;
  readonly plan: string | null;
  readonly target: string;
  readonly scope: readonly string[];
  readonly obligations: readonly string[];
  readonly contract: string;
  readonly architecture: string;
  readonly instructions: string;
  readonly context: string;
  readonly findings: readonly Issue[];
  readonly previous?: { error: string; findings?: Issue[]; proposal?: Plan; patch?: { base: string; tree: string; diff: string } };
}
export const usageCoverage = z.enum(['unknown', 'complete', 'partial', 'estimated']);
export type UsageCoverage = z.infer<typeof usageCoverage>;
export interface Usage {
  input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number;
  byModel?: Record<string, { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }>;
  coverage?: UsageCoverage; observedModel?: string; costSource?: 'provider' | 'estimated' | 'simulated';
}
export interface DispatchMetadata {
  backend: string;
  job?: AgentJob;
  jobId?: QualifiedAgentJob;
  effort?: string;
  context?: string | null;
  toolsHash: string;
  environmentHash: string;
  retry: 'initial' | 'transport' | 'schema';
  parent?: string;
  sharedPrefix?: string;
  transportHash?: string;
  segments?: PromptSegments;
  selected?: readonly string[];
  omitted?: readonly string[];
  locators?: readonly string[];
}
export interface Accounting {
  start(prefixHash: string, model: string, promptHash: string, metadata?: DispatchMetadata): string;
  finish(id: string, usage: Usage, error?: string): void;
}
export interface Environment {
  cwd: string;
  sourceRoot: string;
  signal: AbortSignal;
}
export interface DispatchEnvironment extends Environment {
  validateResponse?: (response: Result) => Promise<void>;
}
export type Dispatch = (assignment: Assignment, env: Environment, accounting: Accounting) => Promise<Result>;
export type CheckedResult = Result & z.$brand<'checked'>;
export type CheckedDispatch = (assignment: Assignment, env: DispatchEnvironment, accounting: Accounting) => Promise<CheckedResult>;

export function exactMembers(expected: readonly string[], actual: readonly string[]) {
  const members = new Set(actual);
  return expected.length === actual.length && expected.every(name => members.delete(name));
}
export interface Revision { commit: string; tree: string }
export interface Gate {
  name: string;
  passed: boolean;
  diagnostics: string;
  durationMs: number;
  exitCode?: number;
  findings?: Issue[];
  attribution?: Attribution;
  waiver?: string;
}
export interface Verification extends Environment {
  requiredTests?: readonly TestIdentity[];
  scope: 'task' | 'unit' | 'workspace' | 'cold' | 'scaffold';
  stage?: number;
  unit?: Unit;
  units?: readonly Unit[];
  baseline?: string;
  tree?: string;
  profile?: string;
}
export type Verify = (subject: Verification) => Promise<Gate[]>;
