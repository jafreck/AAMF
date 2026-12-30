import { createHash } from 'node:crypto';
import { z } from 'zod';

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
export const packageName = z.string().regex(
  /^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9][a-zA-Z0-9_./:-]*$/,
  'Expected a valid package name without whitespace or shell metacharacters',
).refine(value => !value.includes('..'), 'Package name must not contain ".."');
export const path = z.string().min(1).refine(
  value => !/[\0\\:\r\n]/.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
  'Expected a relative POSIX path',
);
export const pathOrGlob = z.string().min(1).refine(
  value => !/[\0\\:\r\n]/.test(value)
    && !value.startsWith('/')
    && value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
  'Expected a relative POSIX path or glob',
);
export const scope = z.union([path, z.literal('.')]);
const line = z.int().positive();

export const sourceRange = z.strictObject({
  path,
  start: line,
  end: line,
}).refine(range => range.end >= range.start, 'Source range ends before its first line');
export type SourceRange = z.infer<typeof sourceRange>;

export const sourceDeclarationSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  qualifiedName: z.string().optional(),
  kind: z.string(),
  signature: z.string().nullable(),
  startLine: line,
  endLine: line,
  parentId: z.string().nullable().default(null),
});
export type SourceDeclaration = z.infer<typeof sourceDeclarationSchema>;

export const fileGraphEdgeSchema = z.strictObject({
  from: path,
  to: path,
  weight: z.int().positive(),
});
export type FileGraphEdge = z.infer<typeof fileGraphEdgeSchema>;

export const crossFileEdgeSchema = z.strictObject({
  from: path,
  to: path,
  kind: z.string(),
  name: z.string(),
  line,
  targetId: z.string().optional(),
});
export type CrossFileEdge = z.infer<typeof crossFileEdgeSchema>;

export const clusterNodeSchema = z.strictObject({
  id: z.string(),
  prefix: z.string(),
  fileCount: z.int().nonnegative(),
  totalLines: z.int().nonnegative(),
  hasEntryPoint: z.boolean(),
  canDrillDown: z.boolean(),
});
export type ClusterNode = z.infer<typeof clusterNodeSchema>;

export const clusterEdgeSchema = z.strictObject({
  from: z.string(),
  to: z.string(),
  count: z.int().positive(),
});
export type ClusterEdge = z.infer<typeof clusterEdgeSchema>;

export const clusterGraphSchema = z.strictObject({
  prefix: z.string(),
  totalFiles: z.int().nonnegative(),
  totalLines: z.int().nonnegative(),
  totalSymbols: z.int().nonnegative(),
  entryPoints: z.array(path),
  clusters: z.array(clusterNodeSchema),
  edges: z.array(clusterEdgeSchema),
  cycles: z.array(z.array(z.string())),
  unresolvedCount: z.int().nonnegative(),
  fileDeclarations: z.record(z.string(), z.array(sourceDeclarationSchema)).optional(),
});
export type ClusterGraph = z.infer<typeof clusterGraphSchema>;

export const unitInternalEdgeSchema = z.strictObject({
  from: path,
  to: path,
  kind: z.string(),
  name: z.string(),
  lines: z.array(line),
});
export type UnitInternalEdge = z.infer<typeof unitInternalEdgeSchema>;

export const unitBoundarySeamSchema = z.strictObject({
  direction: z.enum(['outbound', 'inbound']),
  from: path,
  to: path,
  kind: z.string(),
  name: z.string(),
  lines: z.array(line),
});
export type UnitBoundarySeam = z.infer<typeof unitBoundarySeamSchema>;

export const unitSourceGraphSchema = z.strictObject({
  files: z.record(z.string(), z.int().nonnegative()),
  entryPoints: z.array(path),
  declarations: z.record(z.string(), z.array(sourceDeclarationSchema)),
  internalEdges: z.array(unitInternalEdgeSchema),
  boundarySeams: z.array(unitBoundarySeamSchema),
});
export type UnitSourceGraph = z.infer<typeof unitSourceGraphSchema>;

export const issue = z.strictObject({
  id,
  message: z.string().min(1),
  paths: z.array(scope).min(1),
  severity: z.enum(['critical', 'major', 'minor', 'info']).default('major'),
  category: z.string().min(1).optional(),
  sourceRef: z.string().min(1).optional(),
});
export type Issue = z.infer<typeof issue>;

export const taskSchema = z.strictObject({
  id,
  description: z.string().min(1),
  sources: z.array(path).min(1),
  paths: z.array(path).min(1),
  dependsOn: z.array(id).default([]),
  ranges: z.array(sourceRange).min(1).optional(),
  estimatedLines: line.optional(),
});
export type Task = z.infer<typeof taskSchema>;

export const sourceScopeSchema = z.strictObject({
  include: z.array(pathOrGlob).min(1),
  exclude: z.array(pathOrGlob).default([]),
});
export type SourceScope = z.infer<typeof sourceScopeSchema>;

export const skippedSourceSchema = z.strictObject({
  path,
  reason: z.string().trim().min(1),
});
export type SkippedSource = z.infer<typeof skippedSourceSchema>;

export const skippedScopeSchema = z.strictObject({
  pattern: pathOrGlob,
  reason: z.string().trim().min(1),
});
export type SkippedScope = z.infer<typeof skippedScopeSchema>;

export const skippedSymbolRefSchema = z.strictObject({
  path,
  symbol: z.string().trim().min(1),
});

export const skippedSymbolSchema = z.strictObject({
  path,
  symbol: z.string().trim().min(1),
  reason: z.string().trim().min(1),
});
export type SkippedSymbol = z.infer<typeof skippedSymbolSchema>;

export const dependencyBreakRefSchema = z.strictObject({
  fromUnit: id,
  toUnit: id,
}).refine(item => item.fromUnit !== item.toUnit, 'Dependency break must connect distinct units');

export const dependencyBreakSchema = z.strictObject({
  fromUnit: id,
  toUnit: id,
  reason: z.string().trim().min(1),
}).refine(item => item.fromUnit !== item.toUnit, 'Dependency break must connect distinct units');
export type DependencyBreak = z.infer<typeof dependencyBreakSchema>;

export const unitPartitionSchema = z.strictObject({
  id,
  root: scope,
  packageName: packageName.optional(),
  contract: z.string().min(1),
  dependsOn: z.array(id).default([]),
  sourceScopes: z.array(sourceScopeSchema).min(1),
  atomicReason: z.string().trim().min(1).optional(),
  tasks: z.array(taskSchema).min(1).optional(),
});
export type UnitPartition = z.infer<typeof unitPartitionSchema>;

export const architecturePlanSchema = z.strictObject({
  architecture: z.string().min(1),
  units: z.array(unitPartitionSchema).min(1),
  skippedScopes: z.array(skippedScopeSchema).default([]),
  skippedSymbols: z.array(skippedSymbolSchema).default([]),
  dependencyBreaks: z.array(dependencyBreakSchema).default([]),
});
export type ArchitecturePlan = z.infer<typeof architecturePlanSchema>;

export const unitSplitSchema = z.strictObject({
  units: z.array(unitPartitionSchema.omit({ tasks: true })).min(1),
  skippedScopes: z.array(skippedScopeSchema).default([]),
  dependencyBreaks: z.array(dependencyBreakSchema).default([]),
});
export type UnitSplit = z.infer<typeof unitSplitSchema>;

export const unitTaskPlanSchema = z.strictObject({
  tasks: z.array(taskSchema).min(1),
  skippedSources: z.array(skippedSourceSchema).default([]),
  skippedSymbols: z.array(skippedSymbolSchema).default([]),
});
export type UnitTaskPlan = z.infer<typeof unitTaskPlanSchema>;

export const unitSchema = z.strictObject({
  id,
  root: scope,
  contract: z.string().min(1),
  dependsOn: z.array(id).default([]),
  tasks: z.array(taskSchema).default([]),
  packageName: packageName.optional(),
  sources: z.array(path).default([]),
  sourceLines: z.int().nonnegative().default(0),
});
export type Unit = z.infer<typeof unitSchema>;

export const planSchema = z.strictObject({
  architecture: z.string().min(1),
  units: z.array(unitSchema).min(1),
  skippedSources: z.array(skippedSourceSchema).default([]),
  skippedSymbols: z.array(skippedSymbolSchema).default([]),
  dependencyBreaks: z.array(dependencyBreakSchema).default([]),
});
export type Plan = z.infer<typeof planSchema>;

export const unitPatchSchema = z.strictObject({
  id,
  root: scope,
  contract: z.string().min(1),
  dependsOn: z.array(id).default([]),
  tasks: z.array(taskSchema).default([]),
  packageName: packageName.optional(),
  sources: z.array(path).optional(),
  sourceScopes: z.array(sourceScopeSchema).min(1).optional(),
  atomicReason: z.string().trim().min(1).optional(),
});
export type UnitPatch = z.infer<typeof unitPatchSchema>;

export const planPatchSchema = z.strictObject({
  architecture: z.string().min(1).optional(),
  units: z.array(unitPatchSchema).default([]),
  removeUnits: z.array(id).default([]),
  skippedSources: z.array(skippedSourceSchema).default([]),
  removeSkippedSources: z.array(path).default([]),
  skippedSymbols: z.array(skippedSymbolSchema).default([]),
  removeSkippedSymbols: z.array(skippedSymbolRefSchema).default([]),
  dependencyBreaks: z.array(dependencyBreakSchema).default([]),
  removeDependencyBreaks: z.array(dependencyBreakRefSchema).default([]),
});
export type PlanPatch = z.infer<typeof planPatchSchema>;

export const roleSchema = z.enum(['planner', 'worker', 'reviewer']);
export type Role = z.infer<typeof roleSchema>;

export const agentJobSchema = z.enum([
  'plan-architecture',
  'split-unit',
  'plan-unit',
  'replan',
  'scaffold',
  'task',
  'repair',
  'conflict',
  'review',
]);
export type AgentJob = z.infer<typeof agentJobSchema>;

export const agentResultSchema = z.strictObject({
  status: z.enum(['pass', 'failed']),
  summary: z.string(),
  findings: z.array(issue).default([]),
  architecturePlan: architecturePlanSchema.optional(),
  unitSplit: unitSplitSchema.optional(),
  unitTaskPlan: unitTaskPlanSchema.optional(),
  planPatch: planPatchSchema.optional(),
  replanReason: z.string().trim().min(1).optional(),
});
export type AgentResult = z.infer<typeof agentResultSchema>;

export type Stop = 'init' | 'plan' | 'skeleton' | `unit:${string}` | 'final';

export interface Revision {
  readonly commit: string;
  readonly tree: string;
}

export interface UndoPreview {
  readonly targetKind: 'unit' | 'task';
  readonly unitId: string;
  readonly taskId: string | null;
  readonly invalidatedUnits: readonly string[];
  readonly invalidatedTasks: readonly string[];
  readonly preservedUnits: readonly string[];
  readonly preservedTasks: readonly string[];
}

export interface CodeFileContent {
  readonly path: string;
  readonly content: string | null;
  readonly missing: boolean;
  readonly binary: boolean;
  readonly truncated: boolean;
}

export interface TaskTargetEntry {
  readonly path: string;
  readonly change: 'added' | 'modified' | 'deleted' | 'planned';
}

export interface TaskCodePayload {
  readonly taskId: string;
  readonly unitId: string;
  readonly status: 'pending' | 'running' | 'done' | 'paused' | 'failed';
  readonly description: string;
  readonly baseCommit: string | null;
  readonly commitSha: string | null;
  readonly sources: readonly string[];
  readonly targets: readonly TaskTargetEntry[];
}

export interface TaskCodeFileResponse {
  readonly file: CodeFileContent;
  readonly diff: string | null;
}

export const checkNameSchema = z.enum(['build', 'test', 'lint', 'format', 'oracle', 'dependencies']);
export type CheckName = z.infer<typeof checkNameSchema>;

export const checkResultSchema = z.strictObject({
  name: checkNameSchema,
  passed: z.boolean(),
  severity: z.enum(['hard', 'advisory']),
  exitCode: z.number().int().nullable(),
  durationMs: z.number(),
  output: z.string(),
  logDir: z.string().optional(),
  skipped: z.boolean().optional(),
});
export type CheckResult = z.infer<typeof checkResultSchema>;

export type GuidanceScope = 'global' | 'unit' | 'task';
export type GuidanceOrigin = 'config' | 'operator' | 'replan';

export interface GuidanceRecord {
  readonly id: number;
  readonly scope: GuidanceScope;
  readonly targetId: string | null;
  readonly body: string;
  readonly active: boolean;
  readonly origin: GuidanceOrigin;
  readonly createdAt: number;
}

export interface ClusterGraphQuery {
  readonly files?: readonly string[];
  readonly maxClusters?: number;
  readonly prefix?: string;
  readonly maxInlineFiles?: number;
  readonly maxInlineBytes?: number;
}

export interface Source {
  readonly fingerprint: string;
  readonly root: string;
  readonly files: readonly string[];
  readonly lines: ReadonlyMap<string, number>;
  clusterGraph(options?: ClusterGraphQuery): Promise<ClusterGraph>;
  unitGraph(files: readonly string[]): Promise<UnitSourceGraph>;
  declarationsFor(files: readonly string[]): Promise<ReadonlyMap<string, readonly SourceDeclaration[]>>;
  fileGraph(): Promise<readonly FileGraphEdge[]>;
  incidentEdgesFor(files: readonly string[]): Promise<readonly CrossFileEdge[]>;
  context(files: readonly string[], ranges?: readonly SourceRange[]): Promise<string>;
}

export interface SourceRetrieval {
  readonly command: string;
  readonly args: readonly string[];
  readonly readable: readonly string[];
}

export interface HttpMcpServer {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface VerifyMcpOptions {
  readonly cwd: string;
  readonly sourceRoot: string;
  readonly check: CheckRunner;
  readonly signal: AbortSignal;
  readonly oracleLogDirs?: readonly string[];
  readonly includeOracle?: boolean;
  readonly progressIntervalMs?: number;
}

export interface VerifyMcpServer extends HttpMcpServer {
  readonly headers: Readonly<Record<string, string>>;
  close(): Promise<void>;
}

export const usageCoverage = z.enum(['unknown', 'complete', 'partial', 'estimated']);
export type UsageCoverage = z.infer<typeof usageCoverage>;

export interface Usage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
  byModel?: Record<string, { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }>;
  coverage?: UsageCoverage;
  observedModel?: string;
  costSource?: 'provider' | 'estimated' | 'simulated';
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
  start(model: string, promptHash: string, id?: string): string;
  finish(id: string, usage: Usage, error?: string, diagnostics?: InvocationDiagnostics): void;
}

export interface Environment {
  readonly cwd: string;
  readonly sourceRoot: string;
  readonly signal: AbortSignal;
}

export interface DispatchEnvironment extends Environment {
  readonly validateResponse?: (response: AgentResult) => Promise<void> | void;
  readonly retrieval?: SourceRetrieval;
  readonly verifyMcp?: HttpMcpServer;
  readonly oracleLogDir?: string;
}

export interface AgentAssignment {
  readonly role: Role;
  readonly job: AgentJob;
  readonly workId: string;
  readonly attempt: number;
  readonly architecture: string;
  readonly unit?: {
    readonly id: string;
    readonly root: string;
    readonly contract: string;
    readonly packageName?: string;
    readonly dependsOn: readonly string[];
  };
  readonly upstreamContracts?: readonly { readonly id: string; readonly root: string; readonly contract: string }[];
  readonly task?: {
    readonly id: string;
    readonly description: string;
    readonly sources: readonly string[];
    readonly paths: readonly string[];
    readonly dependsOn: readonly string[];
    readonly ranges?: readonly SourceRange[];
  };
  readonly scope: readonly string[];
  readonly guidance: readonly string[];
  readonly sourceContext?: string;
  readonly targetDiff?: string;
  readonly diagnostics?: string;
  readonly findings?: readonly Issue[];
  readonly details?: Record<string, unknown>;
  readonly previousError?: string;
}

export type Dispatch = (
  assignment: AgentAssignment,
  env: DispatchEnvironment,
  accounting: Accounting,
) => Promise<AgentResult>;

export interface CheckProgressEvent {
  readonly phase: 'start' | 'finish';
  readonly name: CheckName;
  readonly results: readonly CheckResult[];
}

export interface CheckRequest extends Environment {
  readonly scope: 'scaffold' | 'unit' | 'workspace';
  readonly unit?: Pick<Unit, 'id' | 'root' | 'packageName'>;
  readonly includeTest?: boolean;
  readonly includeLint?: boolean;
  readonly includeFormatCheck?: boolean;
  readonly includeOracle?: boolean;
  readonly oracleFilter?: string;
  readonly onCheck?: (event: CheckProgressEvent) => void;
}

export type CheckRunner = (request: CheckRequest) => Promise<CheckResult[]>;

export type DomainErrorCode = 'bad_request' | 'not_found' | 'conflict';

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  constructor(code: DomainErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DomainError';
    this.code = code;
  }
}

export class ResponseCorrection extends Error {
  readonly response?: unknown;
  constructor(message: string, response?: unknown) {
    super(message);
    this.name = 'ResponseCorrection';
    this.response = response;
  }
}

export class SemanticCorrection extends ResponseCorrection {
  constructor(message: string, response?: unknown) {
    super(message, response);
    this.name = 'SemanticCorrection';
  }
}

export function inScope(roots: readonly string[], file: string): boolean {
  return roots.some(root => root === '.' || root === file || file.startsWith(`${root}/`));
}

export function pathsOverlap(a: string, b: string): boolean {
  return a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function blockingFinding(finding: Pick<Issue, 'severity'>): boolean {
  return finding.severity !== 'minor' && finding.severity !== 'info';
}

export function immutable<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) immutable(entry);
    Object.freeze(value);
  }
  return value;
}

export function canonical(value: unknown): string {
  if (
    value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${Array.from(value, canonical).join(',')}]`;
  if (value instanceof Set) return `[${Array.from(value, canonical).sort().join(',')}]`;
  if (
    typeof value !== 'object'
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw new TypeError('Expected a canonical payload');
  }
  const fields = value as Record<string, unknown>;
  return `{${Object.keys(fields)
    .sort()
    .filter(key => fields[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${canonical(fields[key])}`)
    .join(',')}}`;
}

export function digest(domain: string, value: unknown): string {
  if (!domain.trim()) throw new TypeError('A digest domain is required');
  return createHash('sha256').update(canonical(['raa', 2, domain, value]), 'utf8').digest('hex');
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function skippedSymbolKey(item: Pick<SkippedSymbol, 'path' | 'symbol'>): string {
  return `${item.path}\0${item.symbol}`;
}

export function mergeSkippedSources(
  existing: readonly SkippedSource[],
  added: readonly SkippedSource[],
): SkippedSource[] {
  const byPath = new Map(existing.map(item => [item.path, item]));
  for (const item of added) byPath.set(item.path, item);
  return [...byPath.values()].sort((a, b) => compareText(a.path, b.path));
}

export function deduplicateSkippedSymbols(symbols: readonly SkippedSymbol[]): SkippedSymbol[] {
  const byKey = new Map<string, SkippedSymbol>();
  for (const sym of symbols) byKey.set(skippedSymbolKey(sym), sym);
  return [...byKey.values()].sort((a, b) =>
    compareText(a.path, b.path) || compareText(a.symbol, b.symbol),
  );
}
