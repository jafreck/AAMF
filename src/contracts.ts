import { z } from 'zod';
import type { AgentJobFor, AgentJobId } from './agents/role-context.ts';
import { agentJob, ownsAgentJob } from './agents/role-context.ts';
import type { AgentAssignment, ContextScope, Issue, Plan, Result, Role, RoleInputs, SourceRange, Task, TestIdentity, Unit } from './contract-schema.ts';

export { agentJob, ownsAgentJob };
export type { AgentJobFor, AgentJobId } from './agents/role-context.ts';
export { agentCapability, apiChangeRequest, citation, id, issue, path, planPatch, proposal, replanRequest, reportedIssue, result, retiredSource, role, scope, scopeRequest,
  sourceOverview, sourceOverviewDeclaration, sourceOverviewModule, sourceOverviewSeam, sourceRange, task, testIdentity, unit } from './contract-schema.ts';
export type { AgentCapability, ContextScope, Issue, Plan, PlanPatch, Result, RetiredSource, Role, RoleInputs, SourceOverview, SourceOverviewDeclaration,
  SourceOverviewModule, SourceOverviewSeam, SourceRange, SymbolOwnershipEntry, Task, TestIdentity, Unit, WorkspacePermission } from './contract-schema.ts';
export type Stop = 'init' | 'plan' | 'skeleton' | `unit:${string}` | 'oracle' | 'verified' | 'final';
export type Attribution =
  | { kind: 'attributed'; tests: TestIdentity[] }
  | { kind: 'unattributable'; reason: 'non-assertion' | 'no-identities' | 'invalid-report' }
  | { kind: 'unattributable'; reason: 'duplicate-name'; test: TestIdentity };
export const blockingFinding = ({ severity }: Pick<Issue, 'severity'>) => severity !== 'minor' && severity !== 'info';
export const isDeferredFinding = (finding: Pick<Issue, 'severity' | 'deferredToStage'>, stage?: number) =>
  !blockingFinding(finding) && stage !== undefined && finding.deferredToStage !== undefined && stage < finding.deferredToStage;
type FileEntry = { blob: string; mode: string };
export type ParityChange = { key: string; opaque?: FileEntry & { path: string; digest: string } } & (
  | { delta: { path: string; before: FileEntry | null; after: FileEntry | null }; patch?: string }
  | { file: string });
export type RepairFinding = Issue & { evidence?:
  | { diagnostics: string; subject: string }
  | { gate: string; exitCode?: number; subject: string; log: string; tests?: TestIdentity[] }
  | { shard: string; subject: string; citations: Result['citations']; parity: ParityChange[] }
};
export interface Source {
  fingerprint: string;
  root: string;
  files: readonly string[];
  context(files: readonly string[], ranges?: readonly SourceRange[]): Promise<string>;
  overview: string;
}

export type AgentJob = AgentJobId;
export type AgentJobRole<J extends AgentJob = AgentJob> = { [R in Role]: Extract<J, AgentJobFor<R>> extends never ? never : R }[Role];
export type QualifiedAgentJob = { [R in Role]: `${R}.${AgentJobFor<R>}` }[Role];
export type StageInput<R extends Role = Role> = { [K in R]: { role: K; job: AgentJobFor<K> } }[R];
export type OptionalStageInput<R extends Role = Role> = { role?: never; job?: AgentJobFor<R> } | StageInput<R>;
export type PromptSegment = { sha256: string; bytes: number };
export type PromptSegments = Record<'role' | 'workspace' | 'unit' | 'task' | 'attempt', PromptSegment>;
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
    id: string;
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
  readonly replan?: {
    triggerUnit: string; reason: string; revision: number;
    unitStates: readonly { id: string; root: string; contract: string; dependsOn: readonly string[]; state: string }[];
    upstreamFiles: readonly string[];
  };
  readonly scaffold?: {
    mode: 'initial' | 'replan';
    deliverables?: readonly string[];
    addedUnits?: readonly string[];
    removedUnits?: readonly string[];
    preservedUnits?: readonly string[];
  };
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
export class ResponseCorrection extends Error {
  readonly response?: unknown;
  constructor(message: string, response?: unknown) {
    super(message);
    this.response = response;
  }
}
export class SemanticCorrection extends ResponseCorrection {}
export class UnauthorizedEdit extends Error {}

export function inScope(paths: readonly string[], file: string) {
  return paths.some(root => root === '.' || root === file || file.startsWith(`${root}/`));
}

export function allowsSoftScope(role: Role, readOnly: boolean): role is 'implementer' | 'resolver' {
  return !readOnly && (role === 'implementer' || role === 'resolver');
}

export type Assignment = AgentAssignment<AgentJob>;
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
export interface InvocationDiagnostics {
  rawResponseBytes?: number;
  exitCode?: number | null;
  failureKind?: 'rate-limit' | 'transport';
  retryAfterMs?: number;
  reasoningTokens?: number;
  premiumRequests?: number;
}
export interface Accounting {
  start(prefixHash: string, model: string, promptHash: string, metadata?: DispatchMetadata, id?: string): string;
  finish(id: string, usage: Usage, error?: string, diagnostics?: InvocationDiagnostics): void;
}
export interface Environment {
  cwd: string;
  sourceRoot: string;
  signal: AbortSignal;
}
export interface SourceRetrieval {
  command: string;
  args: readonly string[];
  readable: readonly string[];
}
export interface DispatchEnvironment extends Environment {
  validateResponse?: (response: Result) => Promise<void>;
  retrieval?: SourceRetrieval;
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
  skipped?: boolean;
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
