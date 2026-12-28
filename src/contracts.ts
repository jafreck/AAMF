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
export const scope = z.union([path, z.literal('.')]);
const line = z.int().positive();

export const sourceRange = z.strictObject({
  path,
  start: line,
  end: line,
}).refine(range => range.end >= range.start, 'Source range ends before its first line');
export type SourceRange = z.infer<typeof sourceRange>;

export const sourceOverviewDeclaration = z.strictObject({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  signature: z.string().nullable(),
  startLine: line,
  endLine: line,
});
export type SourceOverviewDeclaration = z.infer<typeof sourceOverviewDeclaration>;

export const sourceOverviewModule = z.strictObject({
  id: z.int().nonnegative(),
  files: z.array(z.string()),
  symbolCount: z.int().nonnegative(),
  symbols: z.array(z.string()),
  totalLines: z.int().nonnegative(),
  dependsOn: z.array(z.int().nonnegative()),
  dependedOnBy: z.array(z.int().nonnegative()),
});
export type SourceOverviewModule = z.infer<typeof sourceOverviewModule>;

export const sourceOverviewSeam = z.strictObject({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  kind: z.string(),
  name: z.string(),
  lines: z.array(line),
});
export type SourceOverviewSeam = z.infer<typeof sourceOverviewSeam>;

export const sourceOverview = z.strictObject({
  files: z.record(z.string(), z.int().nonnegative()),
  entryPoints: z.array(z.string()),
  declarations: z.record(z.string(), z.array(sourceOverviewDeclaration)),
  modules: z.array(sourceOverviewModule),
  cycles: z.array(z.array(z.int().nonnegative())),
  seams: z.array(sourceOverviewSeam),
  unresolved: z.array(z.tuple([z.string(), z.int().nonnegative()])),
});
export type SourceOverview = z.infer<typeof sourceOverview>;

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

export const unitSchema = z.strictObject({
  id,
  root: scope,
  contract: z.string().min(1),
  dependsOn: z.array(id).default([]),
  tasks: z.array(taskSchema).min(1),
  packageName: packageName.optional(),
});
export type Unit = z.infer<typeof unitSchema>;

export const skippedSourceSchema = z.strictObject({
  path,
  reason: z.string().trim().min(1),
});
export type SkippedSource = z.infer<typeof skippedSourceSchema>;

export const planSchema = z.strictObject({
  architecture: z.string().min(1),
  units: z.array(unitSchema).min(1),
  skippedSources: z.array(skippedSourceSchema).default([]),
});
export type Plan = z.infer<typeof planSchema>;

export const planPatchSchema = z.strictObject({
  architecture: z.string().min(1).optional(),
  units: z.array(unitSchema).default([]),
  removeUnits: z.array(id).default([]),
  skippedSources: z.array(skippedSourceSchema).default([]),
  removeSkippedSources: z.array(path).default([]),
});
export type PlanPatch = z.infer<typeof planPatchSchema>;

export const oracleArchetypeSchema = z.enum(['cli', 'service', 'library', 'custom']);
export type OracleArchetype = z.infer<typeof oracleArchetypeSchema>;

export const oraclePolaritySchema = z.enum(['positive', 'negative']);
export type OraclePolarity = z.infer<typeof oraclePolaritySchema>;

export const oracleBoundaryModeSchema = z.enum(['driver', 'harness', 'c-abi']);
export type OracleBoundaryMode = z.infer<typeof oracleBoundaryModeSchema>;

const oracleText = z.string().regex(/\S/).refine(value => !value.includes('\0'), 'Unexpected NUL');

export const oracleTargetContractSchema = z.strictObject({
  summary: oracleText,
  entrypoint: oracleText.nullable().default(null),
  boundaryMode: oracleBoundaryModeSchema.nullable().default(null),
  invariants: z.array(oracleText).default([]),
  outOfScope: z.array(oracleText).default([]),
});
export type OracleTargetContract = z.infer<typeof oracleTargetContractSchema>;

export const oraclePlanScenarioSchema = z.strictObject({
  id,
  kind: oracleText,
  polarity: oraclePolaritySchema.default('positive'),
  sourceFiles: z.array(path).default([]),
  description: oracleText,
});
export type OraclePlanScenario = z.infer<typeof oraclePlanScenarioSchema>;

export const oraclePlanGroupSchema = z.strictObject({
  id,
  description: oracleText,
  file: path.optional(),
  scenarios: z.array(oraclePlanScenarioSchema).min(1),
});
export type OraclePlanGroup = z.infer<typeof oraclePlanGroupSchema>;

export const oraclePlanSchema = z.strictObject({
  archetype: oracleArchetypeSchema,
  runtime: oracleText,
  network: z.enum(['none', 'loopback', 'unix-socket']).default('none'),
  confinement: z.enum(['confined', 'none']).default('confined'),
  boundaryMode: oracleBoundaryModeSchema.nullable().default(null),
  sourceBuild: oracleText.nullable().default(null),
  targetContract: oracleTargetContractSchema,
  smokeScenario: oraclePlanScenarioSchema.extend({
    group: id.default('smoke'),
    acceptanceCriteria: oracleText,
  }),
  scenarioGroups: z.array(oraclePlanGroupSchema).default([]),
  testVectorMining: z.strictObject({
    sources: z.array(z.string()).default([]),
    strategy: oracleText,
  }).optional(),
  fuzzStrategy: z.strictObject({
    enabled: z.boolean(),
    seed: z.int().optional(),
    targets: z.array(z.string()).default([]),
    description: oracleText,
  }).optional(),
  normalizationRules: z.array(oracleText).default([]),
});
export type OraclePlan = z.infer<typeof oraclePlanSchema>;

export const roleSchema = z.enum(['planner', 'worker', 'reviewer']);
export type Role = z.infer<typeof roleSchema>;

export const agentJobSchema = z.enum([
  'plan',
  'replan',
  'scaffold',
  'task',
  'repair',
  'conflict',
  'review',
  'oracle-plan',
  'oracle-work',
  'oracle-review',
]);
export type AgentJob = z.infer<typeof agentJobSchema>;

export const agentResultSchema = z.strictObject({
  status: z.enum(['pass', 'failed']),
  summary: z.string(),
  findings: z.array(issue).default([]),
  plan: planSchema.optional(),
  planPatch: planPatchSchema.optional(),
  oraclePlan: oraclePlanSchema.optional(),
  replanReason: z.string().trim().min(1).optional(),
});
export type AgentResult = z.infer<typeof agentResultSchema>;

export type Stop = 'init' | 'oracle' | 'plan' | 'skeleton' | `unit:${string}` | 'final';

export interface Revision {
  readonly commit: string;
  readonly tree: string;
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
  skipped: z.boolean().optional(),
});
export type CheckResult = z.infer<typeof checkResultSchema>;

export type GuidanceScope = 'global' | 'unit' | 'task';
export type GuidanceOrigin = 'config' | 'operator' | 'replan' | 'oracle';

export interface GuidanceRecord {
  readonly id: number;
  readonly scope: GuidanceScope;
  readonly targetId: string | null;
  readonly body: string;
  readonly active: boolean;
  readonly origin: GuidanceOrigin;
  readonly createdAt: number;
}

export interface Source {
  readonly fingerprint: string;
  readonly root: string;
  readonly files: readonly string[];
  readonly overview: string;
  context(files: readonly string[], ranges?: readonly SourceRange[]): Promise<string>;
}

export interface SourceRetrieval {
  readonly command: string;
  readonly args: readonly string[];
  readonly readable: readonly string[];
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

export interface CheckRequest extends Environment {
  readonly scope: 'scaffold' | 'unit' | 'workspace';
  readonly unit?: Pick<Unit, 'id' | 'root' | 'packageName'>;
  readonly includeLint?: boolean;
  readonly includeFormatCheck?: boolean;
  readonly includeOracle?: boolean;
}

export type CheckRunner = (request: CheckRequest) => Promise<CheckResult[]>;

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
