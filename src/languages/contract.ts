import type { Spec } from '../configuration.ts';
import type { Attribution, Plan, TestIdentity } from '../contracts.ts';

export type SourceRule = 'stub' | 'ffi' | 'lint-suppression';

export interface SourceCheckProfile {
  readonly id: string;
  readonly defines: readonly string[];
  readonly platform?: string;
}

export interface SourceCheckRequest {
  readonly paths: readonly string[];
  readonly rules: readonly SourceRule[];
  readonly profiles: readonly SourceCheckProfile[];
  readonly ffi: 'forbid' | 'allow-internal' | 'allow';
  readonly prohibitedDependencies: readonly string[];
}

export interface SourceCheckFinding {
  readonly path: string;
  readonly line?: number;
  readonly message: string;
}

export interface SourceCheckResult {
  readonly rule: SourceRule;
  readonly findings: readonly SourceCheckFinding[];
  readonly unavailable?: string;
}

export interface SourceCheckReport {
  readonly analyzer: string;
  readonly results: readonly SourceCheckResult[];
}

export interface SourceChecks {
  readonly rules: readonly SourceRule[];
  analyze(job: ToolJob, request: SourceCheckRequest): Promise<SourceCheckReport>;
}

export interface ToolRunOptions {
  readonly reports?: string;
  readonly alternateExit?: number;
  readonly readOnly?: boolean;
  readonly readableRoots?: readonly string[];
  readonly failedTests?: (stdout: string, stderr?: string) => Attribution;
}

export interface ToolJob {
  readonly requiredTests?: readonly TestIdentity[];
  readonly cwd: string;
  readonly root: string;
  readonly paths: readonly string[];
  run(command: string, vars?: Record<string, string>, options?: ToolRunOptions): Promise<{
    stdout: string;
    stderr?: string;
    exitCode: number | null;
  }>;
}

export interface ScaffoldContext {
  readonly projectName: string;
  readonly identifier: string;
  readonly units: Plan['units'];
  readonly customFiles: boolean;
  readonly baseFiles: ReadonlyMap<string, string>;
}

export interface ScaffoldOutput {
  readonly files: Map<string, string>;
  readonly coupled: Map<string, string>;
}

export interface Scaffolder {
  generate(context: ScaffoldContext): ScaffoldOutput;
}

export interface ManifestDeclaration {
  readonly name: string;
  readonly alias?: string;
  readonly local?: string;
}

export interface ParsedManifest {
  readonly name?: string;
  readonly dependencies: readonly ManifestDeclaration[];
}

export interface ManifestAdapter {
  readonly id: string;
  readonly requiresLockfileForExternal?: boolean;
  matches(file: string): boolean;
  parse(text: string, file: string): ParsedManifest;
  parseWithTool?(job: ToolJob, file: string): Promise<ParsedManifest>;
  normalizeName?(name: string): string;
  resolveLocked?(job: ToolJob, check: (dependency: string) => void, all: Map<string, ParsedManifest>): Promise<void>;
}

export interface TestReportCounts {
  readonly total: number;
  readonly passed: number;
  readonly skipped: number;
  readonly failed: number;
  readonly failedTests?: readonly TestIdentity[];
  readonly passedTests?: readonly TestIdentity[];
  readonly skippedTests?: readonly TestIdentity[];
}

export interface TestReporter {
  readonly id: string;
  readonly alternateExit?: number;
  setup?(reportsDir: string): Promise<Record<string, string>>;
  prepareCommand?(command: string): string;
  priorPaths?(job: ToolJob, command: string): Promise<Set<string> | undefined>;
  parse(job: ToolJob, stdout: string, stderr: string, reportsDir: string, prior?: Set<string>): Promise<TestReportCounts>;
  attributeFailure?(job: ToolJob, stdout: string, stderr: string): Attribution;
}

export interface EnvironmentAdapter {
  readonly cacheEnv: Readonly<Record<string, string>>;
  readonly cacheSeed: readonly string[];
  readonly offlineEnv: Readonly<Record<string, string>>;
  readonly localBinDirs: readonly string[];
  readonly scopeGuardFiles: Readonly<Record<string, string>>;
  unitEnv?(spec: Spec): Record<string, string>;
  lockCommand?(command: string, paths: readonly string[]): string;
  toolReadableRoots?(): readonly string[];
}

export interface ModuleRequest {
  readonly command: string;
  readonly module: string;
}

export interface ToolchainAdapter {
  readonly helperTools?: Readonly<Record<string, readonly string[]>>;
  readonly interpreters?: readonly string[];
  readonly scriptExtensions?: readonly string[];
  extractModules?(argv: readonly string[], tool: string, findTool: (name: string) => string | null): ModuleRequest[];
  fingerprintModules?(requests: readonly ModuleRequest[], signal?: AbortSignal): Promise<string[]>;
}

export interface IndexingAdapter {
  readonly scip?: string;
  readonly metadataFiles?: readonly string[];
  matchesMetadata?(fileName: string): boolean;
  readonly requiresCompilationDb?: (args: readonly string[]) => boolean;
  readonly compilationDbFile?: string;
  conflictExclusions?(root: string): Promise<readonly string[]>;
  prepareMirror?(root: string, mirrorRoot: string, files: readonly string[], signal: AbortSignal): Promise<void>;
}

export class MissingLockfileError extends Error {}

export function packageIdentifier(value: string): string {
  const word = value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return /^[a-z]/.test(word) ? word : `pkg_${word || 'migration'}`;
}

export function templateScaffold(context: ScaffoldContext): ScaffoldOutput {
  return { files: new Map(context.baseFiles), coupled: new Map() };
}

export interface PackCapabilities {
  readonly id: string;
  readonly scip: string | null;
  readonly scaffold: boolean;
  readonly commands: {
    readonly build: boolean;
    readonly lint: boolean;
    readonly test: boolean;
    readonly format: boolean;
  };
  readonly manifest: string | null;
  readonly lockfiles: readonly string[];
  readonly reporter: string | null;
  readonly sourceChecks: readonly SourceRule[];
  readonly cache: readonly string[];
}

export interface LanguagePack {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly extensions: readonly string[];
  readonly commands: Spec['target']['commands'];
  readonly scaffoldFiles: Readonly<Record<string, string>>;
  readonly scaffolder?: Scaffolder;
  readonly lockfiles: readonly string[];
  readonly gitignore: readonly string[];
  readonly testPatterns: readonly string[];
  readonly testFilename?: RegExp;
  readonly unitRootBarrels: readonly string[];
  readonly moduleEntryNames: readonly string[];
  readonly manifest?: ManifestAdapter;
  readonly environment: EnvironmentAdapter;
  readonly toolchain?: ToolchainAdapter;
  readonly indexing: IndexingAdapter;
  readonly sourceChecks?: SourceChecks;
  readonly testReporters?: readonly TestReporter[];
}

export type Pack = LanguagePack;
