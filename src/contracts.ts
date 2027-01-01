import { createHash } from 'node:crypto';
import type {
  CommunityGraphNode,
  CommunityGraphOptions,
  CommunityGraphResult,
  CommunityResolution,
  CommunityScopeCrumb,
  FileGraphEdge,
  ResolveCommunityOptions,
} from '@jafreck/lore';
import { z } from 'zod';

export type {
  CommunityGraphNode,
  CommunityGraphOptions,
  CommunityGraphResult,
  CommunityResolution,
  CommunityScopeCrumb,
  FileGraphEdge,
  ResolveCommunityOptions,
};

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
export const packageName = z.string().regex(
  /^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9][a-zA-Z0-9_./:-]*$/,
  'Expected a valid package name without whitespace or shell metacharacters',
).refine(value => !value.includes('..'), 'Package name must not contain ".."');
export const path = z.string().min(1).refine(
  value => !/[\0\\:\r\n*?]/.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
  'Expected a relative POSIX path',
);
export const globPath = z.string().min(1).refine(
  value => !/[\0\\:\r\n]/.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
  'Expected a relative POSIX path or glob',
);
export function isGlobPath(value: string): boolean {
  return /[*?[{]/.test(value);
}
export const scope = z.union([path, z.literal('.')]);
const line = z.int().positive();

export const sourceRange = z.strictObject({
  path,
  start: line,
  end: line,
}).refine(range => range.end >= range.start, 'Source range ends before its first line');
export type SourceRange = z.infer<typeof sourceRange>;

export interface LineRange {
  readonly start: number;
  readonly end: number;
}

export type SourceFileGraphEdge = FileGraphEdge;

export interface SourceSymbolEdge {
  readonly fromFile: string;
  readonly fromLine: number;
  readonly toFile: string;
  readonly toSymbolId: string;
  readonly toStartLine: number;
  readonly toEndLine: number;
  readonly kind: string;
  readonly name: string;
}

export interface UnitDeclaration {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly signature: string | null;
  readonly startLine: number;
  readonly endLine: number;
}

export interface UnitGraphFile {
  readonly file: string;
  readonly lines: number;
  readonly ranges?: readonly LineRange[];
  readonly declarations?: readonly UnitDeclaration[];
}

export interface UnitGraphOptions {
  readonly maxDeclarationBytes?: number;
  readonly includeEdges?: boolean;
}

export interface UnitGraphResult {
  readonly files: readonly UnitGraphFile[];
  readonly internalEdges: readonly SourceFileGraphEdge[];
  readonly boundaryEdges: readonly SourceFileGraphEdge[];
}

export interface FileUnitOwnership {
  readonly unitId: string;
  readonly file: string;
  readonly ranges: readonly LineRange[] | null;
}

export interface DashboardLoreNode extends CommunityGraphNode {
  readonly unitIds: readonly string[];
  readonly hasEntryPoint: boolean;
  readonly hasSplitFile: boolean;
  readonly skipped: boolean;
}

export interface DashboardLoreGraph extends Omit<CommunityGraphResult, 'nodes'> {
  readonly nodes: readonly DashboardLoreNode[];
  readonly cycles: readonly (readonly string[])[];
}

export interface DashboardLoreCommunityUnitOwnership {
  readonly unitId: string;
  readonly wholeFiles: readonly string[];
  readonly totalWholeFiles: number;
  readonly partialFiles: readonly {
    readonly filePath: string;
    readonly ranges: readonly LineRange[];
  }[];
  readonly totalPartialFiles: number;
}

export interface DashboardLoreCommunityDetail extends CommunityResolution {
  readonly totalWholeFiles: number;
  readonly totalPartialFiles: number;
  readonly hasEntryPoint: boolean;
  readonly hasSplitFile: boolean;
  readonly unitIds: readonly string[];
  readonly unitOwnership: readonly DashboardLoreCommunityUnitOwnership[];
}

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
  tasks: z.array(taskSchema).default([]),
  clusters: z.array(id).optional(),
  sources: z.array(globPath).optional(),
  excludeSources: z.array(globPath).optional(),
  ranges: z.array(sourceRange).optional(),
  sourceLines: z.int().nonnegative().optional(),
  packageName: packageName.optional(),
});
export type Unit = z.infer<typeof unitSchema>;

export const skippedSourceSchema = z.strictObject({
  path: globPath,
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
  removeSkippedSources: z.array(globPath).default([]),
});
export type PlanPatch = z.infer<typeof planPatchSchema>;

export const roleSchema = z.enum(['planner', 'worker', 'reviewer']);
export type Role = z.infer<typeof roleSchema>;

export const agentJobSchema = z.enum([
  'plan',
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
  plan: planSchema.optional(),
  planPatch: planPatchSchema.optional(),
  tasks: z.array(taskSchema).optional(),
  skippedSources: z.array(skippedSourceSchema).optional(),
  replanReason: z.string().trim().min(1).optional(),
});
export type AgentResult = z.infer<typeof agentResultSchema>;

export const stopSchema = z.union([
  z.enum(['init', 'oracle', 'plan', 'skeleton', 'final']),
  z.templateLiteral(['unit:', id]),
]);
export type Stop = z.infer<typeof stopSchema>;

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

export interface UndoResult extends UndoPreview {
  readonly conflictResolved: readonly string[];
  readonly archiveRef: string | null;
  readonly head: Revision;
}

export interface RewindResult {
  readonly target: string;
  readonly fromCommit: string | null;
  readonly toCommit: string;
  readonly archiveRef: string | null;
  readonly discardedCheckpoints: readonly string[];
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
  readonly lines: ReadonlyMap<string, number>;
  communityGraph(options?: CommunityGraphOptions): CommunityGraphResult;
  resolveCommunity(communityId: string, options?: ResolveCommunityOptions): CommunityResolution;
  unitGraph(files: readonly string[], ranges?: readonly SourceRange[], options?: UnitGraphOptions): UnitGraphResult;
  fileGraph(): readonly SourceFileGraphEdge[];
  symbolEdgesFor(files: readonly string[]): readonly SourceSymbolEdge[];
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
  costSource?: 'provider' | 'simulated';
}

export interface InvocationDiagnostics {
  rawResponseBytes?: number;
  exitCode?: number | null;
  failureKind?: 'rate-limit' | 'transport';
  retryAfterMs?: number;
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

export type AgentWorkflow = 'migration' | 'oracle';

export interface AgentAssignment {
  readonly workflow?: AgentWorkflow;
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
    readonly sources?: readonly string[];
    readonly ranges?: readonly SourceRange[];
    readonly sourceLines?: number;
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

export function mergeLineRanges(ranges: readonly LineRange[]): LineRange[] {
  if (!ranges.length) return [];
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [{ start: sorted[0]!.start, end: sorted[0]!.end }];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    const prev = merged.at(-1)!;
    if (next.start <= prev.end + 1) {
      if (next.end > prev.end) prev.end = next.end;
    } else {
      merged.push({ start: next.start, end: next.end });
    }
  }
  return merged;
}

export function lineRangesOverlap(a: readonly LineRange[], b: readonly LineRange[]): boolean {
  for (const left of a) {
    for (const right of b) {
      if (left.start <= right.end && right.start <= left.end) return true;
    }
  }
  return false;
}

export function intersectLineRanges(a: readonly LineRange[], b: readonly LineRange[]): LineRange[] {
  const result: LineRange[] = [];
  for (const left of a) {
    for (const right of b) {
      const start = Math.max(left.start, right.start);
      const end = Math.min(left.end, right.end);
      if (start <= end) result.push({ start, end });
    }
  }
  return mergeLineRanges(result);
}

export function lineRangeCoveredBy(target: LineRange, covering: readonly LineRange[]): boolean {
  return mergeLineRanges(covering).some(interval => interval.start <= target.start && target.end <= interval.end);
}

export function sumLineRanges(ranges: readonly LineRange[]): number {
  return ranges.reduce((sum, interval) => sum + (interval.end - interval.start + 1), 0);
}

export function mergeSourceRanges(ranges: readonly SourceRange[]): SourceRange[] {
  const byFile = Map.groupBy(ranges, range => range.path);
  const merged: SourceRange[] = [];
  for (const file of [...byFile.keys()].sort()) {
    for (const interval of mergeLineRanges(byFile.get(file)!)) {
      merged.push({ path: file, start: interval.start, end: interval.end });
    }
  }
  return merged;
}

export function countScopedLines(
  files: readonly string[],
  ranges: readonly SourceRange[] | undefined,
  lines: ReadonlyMap<string, number>,
): number {
  const byFile = ranges?.length ? Map.groupBy(ranges, range => range.path) : undefined;
  let total = 0;
  for (const file of files) {
    const fileRanges = byFile?.get(file);
    total += fileRanges?.length ? sumLineRanges(mergeLineRanges(fileRanges)) : (lines.get(file) ?? 0);
  }
  return total;
}

export function deriveUnitScopeFromTasks(
  tasks: readonly Pick<Task, 'sources' | 'ranges'>[],
  filter?: ReadonlySet<string>,
): {
  readonly wholeFiles: Set<string>;
  readonly partialRanges: Map<string, LineRange[]>;
  readonly sources: string[];
  readonly ranges: SourceRange[];
} {
  const wholeFiles = new Set<string>();
  const partialRanges = new Map<string, LineRange[]>();
  for (const task of tasks) {
    const taskRangesByFile = Map.groupBy(task.ranges ?? [], range => range.path);
    for (const file of task.sources) {
      if (filter && !filter.has(file)) continue;
      const explicit = taskRangesByFile.get(file);
      if (explicit?.length) {
        if (!wholeFiles.has(file)) {
          partialRanges.set(file, mergeLineRanges([...(partialRanges.get(file) ?? []), ...explicit]));
        }
      } else {
        wholeFiles.add(file);
        partialRanges.delete(file);
      }
    }
  }
  const sources = [...new Set([...wholeFiles, ...partialRanges.keys()])].sort();
  const ranges: SourceRange[] = [];
  for (const file of sources) {
    const partial = partialRanges.get(file);
    if (!partial) continue;
    for (const interval of partial) ranges.push({ path: file, start: interval.start, end: interval.end });
  }
  return { wholeFiles, partialRanges, sources, ranges };
}

export function inScope(roots: readonly string[], file: string): boolean {
  return roots.some(root => root === '.' || root === file || file.startsWith(`${root}/`));
}

export function pathsOverlap(a: string, b: string): boolean {
  return a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function findOverlappingPaths(paths: readonly string[]): string[] {
  if (paths.length < 2) return [];
  const seen = new Set<string>();
  const overlaps = new Set<string>();
  let hasRoot = false;
  for (const entry of paths) {
    if (entry === '.') hasRoot = true;
    if (seen.has(entry)) overlaps.add(entry);
    else seen.add(entry);
  }
  for (const entry of seen) {
    if (entry === '.') continue;
    if (hasRoot) {
      overlaps.add(entry);
      continue;
    }
    for (let slash = entry.indexOf('/'); slash !== -1; slash = entry.indexOf('/', slash + 1)) {
      if (seen.has(entry.slice(0, slash))) {
        overlaps.add(entry);
        break;
      }
    }
  }
  return [...overlaps];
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
