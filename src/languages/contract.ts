import type { Spec } from '../configuration.ts';
import type { Attribution, TestIdentity } from '../contracts.ts';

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
  readonly supportsWorkspaceDependencies?: boolean;
  readonly matches: (file: string) => boolean;
  readonly parse: (text: string, file: string) => ParsedManifest;
  readonly parseWithTool?: (job: ToolJob, file: string) => Promise<ParsedManifest>;
  readonly normalizeName?: (name: string) => string;
  readonly resolveLocked?: (job: ToolJob, check: (dependency: string) => void, all: Map<string, ParsedManifest>) => Promise<void>;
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
  readonly sharedCacheEnv: Readonly<Record<string, string>>;
  readonly cacheSeed: readonly string[];
  readonly offlineEnv: Readonly<Record<string, string>>;
  readonly localBinDirs: readonly string[];
  readonly scopeGuardFiles: Readonly<Record<string, string>>;
  readonly unitEnv?: (spec: Spec) => Record<string, string>;
  readonly lockCommand?: (command: string, paths: readonly string[]) => string;
  readonly format?: (job: ToolJob, targets: readonly string[]) => Promise<void>;
  readonly reconcile?: (
    job: ToolJob,
    changedPaths: readonly string[],
    options: { readonly offline: boolean },
  ) => Promise<readonly string[]>;
  readonly toolReadableRoots?: () => readonly string[];
}

export interface ModuleRequest {
  readonly command: string;
  readonly module: string;
}

export interface ToolchainAdapter {
  readonly helperTools?: Readonly<Record<string, readonly string[]>>;
  readonly interpreters?: readonly string[];
  readonly scriptExtensions?: readonly string[];
  readonly extractModules?: (argv: readonly string[], tool: string, findTool: (name: string) => string | null) => ModuleRequest[];
  readonly fingerprintModules?: (requests: readonly ModuleRequest[], signal?: AbortSignal) => Promise<string[]>;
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

export interface PackCapabilities {
  readonly id: string;
  readonly scip: string | null;
  readonly commands: {
    readonly build: boolean;
    readonly lint: boolean;
    readonly test: boolean;
    readonly format: boolean;
  };
  readonly manifest: string | null;
  readonly lockfiles: readonly string[];
  readonly workspaceDependencies: boolean;
  readonly reporter: string | null;
  readonly cache: readonly string[];
}

export interface LanguagePack {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly extensions: readonly string[];
  readonly commands: Spec['target']['commands'];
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
  readonly testReporters?: readonly TestReporter[];
}

export type Pack = LanguagePack;
