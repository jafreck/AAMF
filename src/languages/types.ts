/**
 * Declarative Language Pack interfaces for AAMF.
 *
 * A Language Pack consolidates every language-specific convention AAMF needs
 * (file extensions, directory layout, protected build manifests, shared root
 * barrels, build/cache exclusions, `.gitignore` rules, stub sizing, scaffolding,
 * post-generation module-tree synchronization, unit manifest package-name
 * resolution, and concise prompt hints) into a single extensible definition.
 *
 * @module languages/types
 */

import type { CompilationUnitSpec } from '../spec/contracts.js';
import type { Logger } from '../logging/logger.js';

export interface LanguageBuildMarker {
  /** Directory name that represents build output when a sibling marker file exists (e.g. `target`). */
  readonly dir: string;
  /** Sibling manifest files whose presence confirms `dir` is build output (e.g. `Cargo.toml`, `pom.xml`). */
  readonly markerFiles: readonly string[];
}

export interface LanguagePromptHints {
  /** Concise example of idiomatic compilation-unit target paths (e.g. `crates/core`). */
  readonly compilationUnitExample?: string;
  /** Concise test placement convention for `implementer` and `e2e-tester`. */
  readonly testPlacement?: string;
  /** Concise target-language idiom hint for the implementer. */
  readonly idiomsNote?: string;
  /** Concise module layout / reserved entry-name convention for target units. */
  readonly moduleLayoutNote?: string;
  /** Idiomatic compiling placeholder/stub syntax (e.g. `` `todo!()` / `unimplemented!()` ``). */
  readonly stubSyntax?: string;
  /** Instructions for making shared spine APIs accessible to leaf modules. */
  readonly spineVisibility?: string;
  /** How to serialize process-global state in tests when the serial probe passes. */
  readonly testRaceRepair?: string;
}

export interface LanguageManifestFormat {
  readonly name: string;
  readonly generatedLockfiles?: readonly string[];
  readonly dependencyEvidence?: (content: string) => ManifestDependencyEvidence;
}

export type ManifestDependencyEvidence =
  | { readonly status: 'available'; readonly dependencies: readonly ManifestDependency[] }
  | { readonly status: 'unavailable'; readonly reason: string }
  | { readonly status: 'not-applicable' };

export type ManifestDependency = {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly line?: number;
  readonly detail: string;
} & (
  | { readonly source: 'local'; readonly localPath: string }
  | { readonly source: 'external' | 'workspace' | 'workspace-candidate' }
);

export interface TestCounts {
  readonly testsDiscovered: number;
  readonly testsPassed: number;
  readonly testsFailed: number;
  readonly testsSkipped: number;
}

export interface TestFailure {
  readonly subject: string;
  readonly reason: string;
}

export interface TestReport extends TestCounts {
  readonly passedTestNames?: readonly string[];
}

export interface LanguageTestOutput {
  readonly id: string;
  /** Runner-owned report files, or structured stdout when omitted. */
  readonly files?: string | RegExp;
  readonly prepare?: (command: string) => string;
  readonly reportInstructions?: string;
  readonly parseReport?: (reports: readonly string[], executionId: string) => TestReport | undefined;
  readonly parseFailure?: (line: string) => TestFailure | undefined;
  readonly isSummary?: (line: string) => boolean;
}

export interface LanguageDefaultCommands {
  /** Workspace-wide build command. */
  readonly build?: string;
  /** Workspace-wide test command. */
  readonly test?: string;
  readonly testRunner?: string;
  /** Compilation-unit-scoped build command (supports `{unit}` placeholder). */
  readonly unitBuild?: string;
  /** Compilation-unit-scoped test command (supports `{unit}` placeholder). */
  readonly unitTest?: string;
  readonly unitTestRunner?: string;
  /** Optional deterministic boundary/export verification command for public-boundary units (supports `{unit}`). */
  readonly unitBoundaryCheck?: string;
  /** Workspace resolved dependency graph analyzer. */
  readonly dependencyGraph?: string;
  /** Workspace-wide strict lint command. */
  readonly lint?: string;
  /** Workspace-wide formatting command. */
  readonly format?: string;
}

export interface ResolvedDependencyNode {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly source?: string;
  readonly manifestPath?: string;
  readonly dependencies: readonly string[];
}

export interface ResolvedDependencyGraph {
  readonly roots: readonly string[];
  readonly manifests: readonly string[];
  readonly packages: readonly ResolvedDependencyNode[];
}

export interface LanguageDependencyGraphProvider {
  readonly id: string;
  readonly prepare: (input: {
    readonly worktreeRoot: string;
    readonly commands: readonly string[];
    readonly lockPaths: readonly string[];
    readonly hasTrackedFile: (path: string) => boolean;
    readonly readTrackedFile: (path: string) => Promise<string | undefined>;
  }) => Promise<{
    readonly command: string;
    readonly read: (output: unknown) => Promise<ResolvedDependencyGraph>;
  }>;
}

export interface LanguageCacheSeed {
  /** Environment variable pointing to the toolchain's build/package cache directory. */
  readonly envVar: string;
  /** Subdirectory name inside the AAMF cache-seed store. */
  readonly seedSubdir: string;
  /** Lockfile/manifest filenames whose content hashes key the immutable cache seed. */
  readonly lockfiles: readonly string[];
  /** Relative paths stripped from cloned CoW seeds before handing to a worker (e.g. `.cargo-lock`). */
  readonly stripPaths?: readonly string[];
}

export interface SourceDirectiveFinding {
  readonly id: string;
  readonly path: string;
  readonly line?: number;
  readonly message: string;
}

export interface SourceDirectiveAnalyzer {
  readonly id: string;
  check(
    files: readonly { readonly path: string; readonly mode: string; readonly oid: string }[],
    readBlob: (oid: string) => Promise<Uint8Array>,
  ): Promise<{ readonly coveredPaths: readonly string[]; readonly findings: readonly SourceDirectiveFinding[] }>;
}

export interface ScaffoldOptions {
  /** Absolute path to the target output root. */
  outputPath: string;
  /** Target language (e.g. "rust", "csharp", "go", "typescript", or a custom pack ID). */
  targetLanguage: string;
  /** Target framework hint, if any. */
  targetFramework?: string;
  /** Project name for root-level manifests. */
  projectName: string;
  /** The compilation units to scaffold. */
  compilationUnits: CompilationUnitSpec[];
  /** Optional build command — if set the scaffold can be verified by running it. */
  buildCommand?: string;
  /** Optional custom or overridden language packs from `migration.config.json`. */
  customPacks?: LanguagePackOverrides;
  /** Optional path to the serialized `compilation-units.json` file (passed to `scaffoldCommand`). */
  compilationUnitsFile?: string;
  /** Optional PATH override for external `scaffoldCommand` execution. */
  resolvedPath?: string;
  /** Optional timeout in ms for external `scaffoldCommand` execution. */
  commandTimeoutMs?: number;
  /** Optional cancellation signal for external `scaffoldCommand` execution. */
  signal?: AbortSignal;
}

export interface ScaffoldResult {
  /** Total files created. */
  filesCreated: number;
  /** Total directories created. */
  dirsCreated: number;
  /** Files that were skipped because they already exist. */
  filesSkipped: number;
}

export type LanguageScaffoldFn = (
  options: ScaffoldOptions,
  result: ScaffoldResult,
  logger: Logger,
) => Promise<void>;

export interface SyncModuleTreeOptions {
  /**
   * When provided, only declare modules for files whose resolved path is in
   * this set. Pre-existing undeclared files (such as profile-excluded modules
   * whose declarations were intentionally removed) are left untouched.
   */
  onlyFiles?: readonly string[] | ReadonlySet<string>;
}

export interface ModuleSyncResult {
  cratesScanned: number;
  filesUpdated: string[];
  declarationsAdded: number;
}

export type LanguageModuleSyncFn = (
  targetRoot: string,
  logger?: Logger,
  options?: SyncModuleTreeOptions,
) => Promise<ModuleSyncResult>;

/**
 * Sandboxed manifest reader provided by the host runtime when resolving a
 * compilation unit's package name from its directory on disk.
 */
export interface UnitManifestReader {
  /**
   * Read a UTF-8 file relative to the compilation unit's directory.
   * Enforces lexical and `realpath` containment within the target root,
   * returning `undefined` when missing, unreadable, or outside the root.
   */
  readUnitFile(relativePath: string): Promise<string | undefined>;
}

/**
 * Language-specific resolver that extracts a compilation unit's package name
 * from manifest files inside the unit's directory.
 */
export type LanguageUnitPackageNameFn = (
  reader: UnitManifestReader,
) => Promise<string | undefined>;

/**
 * Language-specific hook that relaxes dead-code lint diagnostics in `command`
 * while compilation units are still incomplete during bottom-up migration.
 * Returns `undefined` when `command` is unrecognized, unsafe to rewrite, or
 * already allows dead code.
 */
export type LanguageRelaxDeadCodeLintFn = (command: string) => string | undefined;

/**
 * Language-specific hook that derives a compilation-unit-scoped strict lint
 * command from a workspace-wide `lintCommand` when `target.unitLintCommand`
 * is not explicitly configured.
 * Returns `undefined` when `command` or `packageName` is unrecognized or unsafe.
 */
export type LanguageScopeUnitLintFn = (
  command: string,
  packageName: string,
) => string | undefined;

export interface BarrelWiringMergeInput {
  readonly existingContent: string;
  readonly barrelRelPath: string;
  readonly modules: readonly string[];
  readonly exports: readonly string[];
}

export interface BarrelWiringMergeResult {
  readonly content: string;
  readonly changed: boolean;
  readonly warnings: readonly string[];
}

/**
 * Language-specific idempotent root barrel merger that deduplicates incoming
 * module declarations and re-exports against existing top-level bindings.
 */
export type LanguageBarrelWiringMergeFn = (
  input: BarrelWiringMergeInput,
) => BarrelWiringMergeResult;

export interface ManifestWiringInput {
  readonly languageId: string;
  readonly worktreeDir: string;
  readonly unitRoot: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly entries: Readonly<Record<string, unknown>>;
  readonly validateLocalPath: (path: string) => string | undefined;
  readonly disallowedWorkspaceDepNames?: readonly string[];
  readonly logger?: Logger;
}

export type LanguageManifestWiringFn = (input: ManifestWiringInput) => Promise<void>;

/**
 * Language-specific hook that rewrites a unit test command to run tests
 * serially (e.g. Cargo `-- --test-threads=1`) to probe whether a failure is
 * caused by a parallel shared-state race.
 */
export type LanguageBuildSerialTestFn = (command: string) => string | undefined;

export interface VerificationLockfileCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly manifest: string;
  readonly lockfile: string;
}

/**
 * Language-specific hook that scopes a unit test command to tests belonging to
 * `ownedPaths` under `unitTargetPath` while preserving parallel execution, to
 * distinguish cross-module vs. intra-leaf test races.
 */
export type LanguageBuildScopedTestFn = (
  command: string,
  ownedPaths: readonly string[],
  unitTargetPath: string,
) => string | undefined;

export interface ModulePathCandidates {
  readonly exact: readonly string[];
  readonly dirs: readonly string[];
}

/**
 * Language-specific resolver that maps a raw module reference from a
 * declarative `wiringDelta.modules` entry to candidate file/directory paths
 * under `prefixBases`.
 */
export type LanguageModuleCandidatesFn = (
  rawModule: string,
  prefixBases: readonly string[],
) => ModulePathCandidates | undefined;

/**
 * Language-specific hook that appends offline verification flags to a command
 * when `verification.offlineVerify` is enabled.
 */
export type LanguageOfflineVerifyFlagFn = (command: string) => string;

/**
 * Pure declarative metadata for a language pack (no runtime/core imports).
 */
export interface LanguagePackMetadata {
  /** Canonical lowercase identifier (e.g. `rust`, `csharp`, `typescript`, `zig`). */
  readonly id: string;
  /** Alternate names or abbreviations mapped to this pack (e.g. `rs`, `c#`, `golang`). */
  readonly aliases: readonly string[];
  /** Primary source file extension including leading dot (e.g. `.rs`, `.ts`). */
  readonly sourceExtension: string;
  /** Whether compilation units place source files under a `src/` subdirectory by default. */
  readonly usesSrcSubdir: boolean;
  /** Estimated lines per generated stub signature during SCC stub splitting. */
  readonly estimatedLinesPerStub: number;
  /** Exact build-manifest filenames protected from task target remapping and tracked as root manifests. */
  readonly manifestNames: readonly string[];
  /** Build-manifest filename extensions (including leading dot, e.g. `.csproj`, `.sln`). */
  readonly manifestExtensions: readonly string[];
  /** Relative paths inside a compilation unit that represent shared root/barrel files. */
  readonly unitRootBarrels: readonly string[];
  /** Additional module entry basenames, including nested directory entry files. */
  readonly moduleEntryNames?: readonly string[];
  /** Secondary source file extensions recognized by this pack. */
  readonly sourceExtensions?: readonly string[];
  /** Source files that supply shared definitions across compilation units. */
  readonly sharedDefinitionSuffixes?: readonly string[];
  readonly buildProfileDirective?: RegExp;
  readonly defaultSourceExcludes?: readonly string[];
  readonly manifestFormats?: readonly LanguageManifestFormat[];
  readonly testOutputs?: readonly LanguageTestOutput[];
  readonly defaultTestRunner?: string;
  readonly dependencyGraphProvider?: LanguageDependencyGraphProvider;
  readonly sourceDirectiveAnalyzer?: SourceDirectiveAnalyzer;
  /** Home-relative directories searched after PATH for missing toolchain binaries. */
  readonly toolchainBinDirs?: readonly string[];
  /** Heavy dependency/build/cache directory names excluded from workspace tree snapshots. */
  readonly excludedDirs: readonly string[];
  /** Conditional build output directories recognized by sibling marker files (e.g. `target/` next to `Cargo.toml`). */
  readonly buildOutputMarkers: readonly LanguageBuildMarker[];
  /** Glob patterns excluded from incremental target KB indexing. */
  readonly targetIndexExcludeGlobs: readonly string[];
  /**
   * True when the language relies on explicit barrel curation / glob re-exports
   * and cannot skip Wide-Unit Step C LLM integration via deterministic module sync alone.
   */
  readonly requiresExplicitBarrelIntegration?: boolean;
  /**
   * True when Step B leaf `wiringDelta.modules` entries should be dropped during
   * leaf wiring sanitization (e.g. glob-reexport barrel languages).
   */
  readonly dropLeafWiringModules?: boolean;
  /** Optional SCIP indexer executable names checked during `$0` preflight for this source language. */
  readonly scipIndexers?: readonly string[];
  /** Language-specific `.gitignore` block (without the shared OS/editor footer). */
  readonly gitignoreSection?: string;
  /** Optional external scaffold command executed in `target.outputPath` instead of built-in scaffolding. */
  readonly scaffoldCommand?: string;
  /** Concise prompt hints injected for this target language when compiled into scenario prompts. */
  readonly promptHints?: LanguagePromptHints;
  /** Default build, test, lint, and format commands hydrated when omitted from migration config. */
  readonly defaultCommands?: LanguageDefaultCommands;
  /** Toolchain build-cache seed descriptor for copy-on-write worker caches. */
  readonly cacheSeed?: LanguageCacheSeed;
}

/**
 * Full resolved language pack including optional built-in scaffolding,
 * post-generation module-tree synchronization, unit manifest package-name
 * resolution, and lint-policy adaptation hooks.
 */
export interface LanguagePack extends LanguagePackMetadata {
  readonly scaffold?: LanguageScaffoldFn;
  readonly syncModuleTree?: LanguageModuleSyncFn;
  readonly resolveUnitPackageName?: LanguageUnitPackageNameFn;
  readonly relaxDeadCodeLintCommand?: LanguageRelaxDeadCodeLintFn;
  readonly scopeUnitLintCommand?: LanguageScopeUnitLintFn;
  readonly mergeBarrelWiring?: LanguageBarrelWiringMergeFn;
  readonly mergeManifestWiring?: LanguageManifestWiringFn;
  readonly buildSerialTestCommand?: LanguageBuildSerialTestFn;
  readonly buildScopedTestCommand?: LanguageBuildScopedTestFn;
  readonly verificationLockfile?: (commands: readonly (string | undefined)[]) => VerificationLockfileCommand | undefined;
  readonly resolveModuleCandidates?: LanguageModuleCandidatesFn;
  readonly applyOfflineVerifyFlag?: LanguageOfflineVerifyFlagFn;
}

/**
 * Declarative config override or brand-new custom language pack provided via
 * `migration.config.json` (`languages.<id>`).
 */
export interface LanguagePackOverride {
  readonly aliases?: readonly string[];
  readonly sourceExtension?: string;
  readonly sourceExtensions?: readonly string[];
  readonly usesSrcSubdir?: boolean;
  readonly estimatedLinesPerStub?: number;
  readonly manifestNames?: readonly string[];
  readonly manifestExtensions?: readonly string[];
  readonly unitRootBarrels?: readonly string[];
  readonly moduleEntryNames?: readonly string[];
  readonly excludedDirs?: readonly string[];
  readonly buildOutputMarkers?: readonly LanguageBuildMarker[];
  readonly targetIndexExcludeGlobs?: readonly string[];
  readonly requiresExplicitBarrelIntegration?: boolean;
  readonly dropLeafWiringModules?: boolean;
  readonly scipIndexers?: readonly string[];
  readonly gitignore?: string;
  readonly scaffoldCommand?: string;
  readonly promptHints?: LanguagePromptHints;
  readonly defaultCommands?: LanguageDefaultCommands;
  readonly cacheSeed?: LanguageCacheSeed;
}

export type LanguagePackOverrides = Readonly<Record<string, LanguagePackOverride>>;
