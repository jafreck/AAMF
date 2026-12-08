import { z } from 'zod';
import { normalizeSourceExcludePatterns } from './source-scope.js';
import { buildLanguagePromptVars } from '../languages/metadata.js';

export const EffortLevelSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export type EffortLevel = z.infer<typeof EffortLevelSchema>;

/**
 * Reusable agent inference profile shared across defaults, per-agent overrides,
 * and retry escalation.
 *
 * `context: null` explicitly disables an inherited global context mode (e.g. `long_context`).
 */
export const AgentProfileSchema = z.object({
  model: z.string().min(1).optional(),
  effort: EffortLevelSchema.optional(),
  context: z.string().trim().min(1).nullable().optional(),
}).strict();

export type AgentProfile = z.infer<typeof AgentProfileSchema>;

/**
 * Optional escalation profile applied on retry attempts (`retryAttempt >= onAttempt`).
 */
export const RetryEscalationSchema = AgentProfileSchema.extend({
  /** 1-based attempt number at which to apply this escalation profile. Default: 2. */
  onAttempt: z.number().int().min(1).default(2),
}).strict();

export type RetryEscalation = z.infer<typeof RetryEscalationSchema>;

export const SourceBuildProfileSchema = z.object({
  name: z.string().min(1),
  defines: z.array(z.string().min(1)).default([]),
  platform: z.string().optional(),
  notes: z.string().optional(),
}).strict();

export type SourceBuildProfile = z.infer<typeof SourceBuildProfileSchema>;

export const SourceNonCodeAssetSchema = z.object({
  path: z.string().min(1),
  kind: z.enum(['fixture', 'corpus', 'config', 'build', 'schema', 'asset', 'other']).default('asset'),
  targetPath: z.string().optional(),
  notes: z.string().optional(),
}).strict();

export type SourceNonCodeAsset = z.infer<typeof SourceNonCodeAssetSchema>;

export const LanguageBuildMarkerSchema = z.object({
  dir: z.string().min(1),
  markerFiles: z.array(z.string().min(1)).min(1),
}).strict();

export const LanguagePromptHintsSchema = z.object({
  compilationUnitExample: z.string().min(1).optional(),
  testPlacement: z.string().min(1).optional(),
  idiomsNote: z.string().min(1).optional(),
  moduleLayoutNote: z.string().min(1).optional(),
  stubSyntax: z.string().min(1).optional(),
}).strict();

/**
 * Declarative language pack override or brand-new custom language pack
 * declared in `migration.config.json` under `languages.<id>`.
 */
export const LanguagePackOverrideSchema = z.object({
  aliases: z.array(z.string().min(1)).optional(),
  sourceExtension: z.string().min(1).optional(),
  usesSrcSubdir: z.boolean().optional(),
  estimatedLinesPerStub: z.number().int().min(1).optional(),
  manifestNames: z.array(z.string().min(1)).optional(),
  manifestExtensions: z.array(z.string().min(1)).optional(),
  unitRootBarrels: z.array(z.string().min(1)).optional(),
  excludedDirs: z.array(z.string().min(1)).optional(),
  buildOutputMarkers: z.array(LanguageBuildMarkerSchema).optional(),
  targetIndexExcludeGlobs: z.array(z.string().min(1)).optional(),
  gitignore: z.string().min(1).optional(),
  scaffoldCommand: z.string().min(1).optional(),
  promptHints: LanguagePromptHintsSchema.optional(),
}).strict();

export type LanguagePackOverrideConfig = z.infer<typeof LanguagePackOverrideSchema>;

export const MigrationStyleSchema = z.enum([
  'native-rewrite',
  'idiomatic-redesign',
  'safe-bindings',
  'incremental-strangler',
  'framework-upgrade',
]);

export type MigrationStyle = z.infer<typeof MigrationStyleSchema>;

export const FfiPolicySchema = z.enum([
  'forbid',
  'allow-internal',
  'allow',
]);

export type FfiPolicy = z.infer<typeof FfiPolicySchema>;

export const ApiCompatibilitySchema = z.enum([
  'idiomatic',
  'strict',
  'contract-defined',
]);

export type ApiCompatibility = z.infer<typeof ApiCompatibilitySchema>;

export const WaiverPolicySchema = z.enum([
  'allow-constraint-impossible',
  'record-and-report',
  'disallow',
]);

export type WaiverPolicy = z.infer<typeof WaiverPolicySchema>;

/**
 * Structured, steerable migration policy replacing hardcoded scenario assumptions.
 * When omitted, defaults preserve AAMF's native-rewrite idiomatic behavior.
 */
export const MigrationPolicySchema = z.object({
  /** High-level migration posture governing code generation and parity expectations. */
  style: MigrationStyleSchema.default('native-rewrite'),
  /**
   * Policy for FFI or wrapper delegation to the source library.
   * Defaults to `'allow-internal'` for `safe-bindings`, `'allow'` for
   * `incremental-strangler`, and `'forbid'` otherwise.
   */
  ffi: FfiPolicySchema.optional(),
  /** Target API surface posture (`idiomatic`, `strict`, or `contract-defined`). */
  apiCompatibility: ApiCompatibilitySchema.default('idiomatic'),
  /**
   * Governs whether `parity-failure-resolver` may self-adjudicate constraint-impossible
   * gaps with `scopeReduced: true` (`disallow` enforces runtime rejection of waivers).
   */
  waivers: WaiverPolicySchema.default('allow-constraint-impossible'),
  /** Packages, crates, or libraries explicitly prohibited in the migrated target. */
  prohibitedDependencies: z.array(z.string().min(1)).default([]),
  /** Optional allowlist of external dependencies permitted in the migrated target. */
  allowedDependencies: z.array(z.string().min(1)).optional(),
  /** Non-functional requirements (latency, memory, binary compatibility, zero-unsafe, etc.). */
  nonFunctionalRequirements: z.array(z.string().min(1)).default([]),
}).strict();

export type MigrationPolicy = z.infer<typeof MigrationPolicySchema>;

export interface ResolvedMigrationPolicy {
  readonly style: MigrationStyle;
  readonly ffi: FfiPolicy;
  readonly apiCompatibility: ApiCompatibility;
  readonly waivers: WaiverPolicy;
  readonly prohibitedDependencies: readonly string[];
  readonly allowedDependencies?: readonly string[];
  readonly nonFunctionalRequirements: readonly string[];
}

const TargetGitSchema = z.object({
  /** Ensure `target.outputPath` is a git repository (initialise if needed). */
  autoInit: z.boolean().default(true),
  /** Local git author name used when repository identity is not configured. */
  authorName: z.string().default('AAMF Migration Bot'),
  /** Local git author email used when repository identity is not configured. */
  authorEmail: z.string().default('aamf@local.invalid'),
}).strict();

const RateLimitBackoffSchema = z.object({
  /** Initial backoff delay in milliseconds when a rate limit is hit. Default: 60000 (60s). */
  initialDelayMs: z.number().int().min(0).default(60_000),
  /** Maximum backoff delay in milliseconds (also clamps extracted Retry-After). Default: 7200000 (2h). */
  maxDelayMs: z.number().int().min(0).default(7_200_000),
  /** Exponential backoff multiplier for consecutive rate-limit hits. Default: 2. */
  backoffMultiplier: z.number().min(1).default(2),
  /** Maximum transient rate-limit / transport retries per invocation, independent of maxRetriesPerTask. Default: 10. */
  maxRetries: z.number().int().min(0).default(10),
}).strict();

const AgentConfigSchema = z.object({
  /** Which CLI runtime to use: `'copilot'` (default) or `'claude-code'`. */
  runtime: z.enum(['copilot', 'claude-code']).default('copilot'),
  /** CLI command to invoke. Defaults to `'copilot'` or `'claude'` based on `runtime`. */
  cliCommand: z.string().optional(),
  /** Baseline model used for all invocations unless a profile override applies. */
  model: z.string().min(1).optional(),
  /**
   * Baseline reasoning effort level for the Copilot CLI (`--effort` flag).
   * Only applies when `runtime` is `'copilot'`.
   */
  effort: EffortLevelSchema.optional(),
  /** Baseline Copilot CLI context mode (`--context` flag), such as `long_context`. */
  context: z.string().trim().min(1).optional(),
  /** Default timeout per agent invocation in milliseconds. */
  timeout: z.number().int().min(1).default(300_000),
  /** Global rate-limit and transport-failure backoff settings for AgentLauncher. */
  rateLimitBackoff: RateLimitBackoffSchema.prefault({}),
  /** Per-agent profile overrides keyed by AAMF scenario name (e.g. `parity-verifier`, `test-writer`). */
  byAgent: z.record(z.string().min(1), AgentProfileSchema).optional(),
  /** Optional profile escalation applied on retry attempts (`retryAttempt >= onAttempt`). */
  retryEscalation: RetryEscalationSchema.optional(),
}).strict().prefault({}).transform((val) => ({
  ...val,
  cliCommand: val.cliCommand ?? (val.runtime === 'claude-code' ? 'claude' : 'copilot'),
}));

const KbConfigSchema = z.object({
  /**
   * Reuse the knowledge base from a prior run when starting a fresh migration.
   * When true, a fresh start preserves Phase 0–2 KB artifacts if the v3
   * source fingerprint matches.
   */
  reuse: z.boolean().default(false),
  /** Timeout in milliseconds for Phase 0 Lore SCIP indexing. Default: 300000 (5 minutes). */
  indexTimeout: z.number().int().min(1).default(300_000),
  /** Host-owned Lore execution grants. Repository config cannot set these. */
  execution: z.object({
    allowSubprocessExecution: z.boolean().default(false),
    allowBuildExecution: z.boolean().default(false),
    allowCustomIndexerCommands: z.boolean().default(false),
    allowAutoInstall: z.boolean().default(false),
    allowedCwdRoots: z.array(z.string().min(1)).default([]),
  }).strict().prefault({}),
}).strict();

const ExecutionConfigSchema = z.object({
  /** Maximum concurrent agent subprocesses. */
  maxParallelAgents: z.number().int().min(1).default(3),
  /** Maximum agent-level retries per task before escalating to parity-failure-resolver. */
  maxRetriesPerTask: z.number().int().min(1).max(10).default(3),
  /**
   * Maximum infrastructure-error retries for build/test/format/lint commands
   * (file locks, timeouts, disk-full, OOM) before invoking parity-failure-resolver.
   */
  commandInfraRetries: z.number().int().min(0).max(10).default(3),
  /**
   * Timeout in milliseconds for build, test, format, and lint commands.
   * Default: 300000 (5 minutes). Set to 0 to fall back to `agent.timeout`.
   */
  commandTimeout: z.number().int().min(0).default(300_000),
  /** Optional total token budget across all invocations; enforced at inter-phase gates. */
  tokenBudget: z.number().int().optional(),
}).strict();

const EpochControlSchema = z.object({
  /** Number of consecutive topological levels to merge into one epoch. Default: 2. */
  levelsPerSync: z.number().int().min(1).max(10).default(2),
  /** Run the full test suite every N epochs. Build runs every epoch. Default: 2. */
  testEveryNEpochs: z.number().int().min(1).default(2),
  /** Maximum validation/fix iterations per epoch sync point. 0 = unlimited. */
  maxConvergenceIterations: z.number().int().min(0).default(3),
}).strict();

const Phase4MigrationConfigSchema = z.object({
  /** Controls for Phase 4 ready-DAG epoch execution. */
  epochs: EpochControlSchema.prefault({}),
}).strict();

const PipelineConfigSchema = z.object({
  /** Maximum source lines per clustered migration task (Phases 1 & 3). */
  maxLinesPerTask: z.number().int().default(1000),
  /** Optional Phase 3.5 target interface contract generation step. */
  interfaceContracts: z.object({
    enabled: z.boolean().default(false),
  }).strict().optional(),
  /** Phase 4 iterative migration policy and epoch controls. */
  migration: Phase4MigrationConfigSchema.prefault({}),
  /** Phase 5 final parity convergence settings. */
  finalParity: z.object({
    /** Maximum check-and-fix iterations before failing convergence. 0 = unlimited. */
    maxIterations: z.number().int().min(0).default(3),
  }).strict().prefault({}),
  /** Optional Phase 7 idiomatic refactor phase. */
  idiomaticRefactor: z.object({
    enabled: z.boolean().default(false),
    /** Maximum review-and-refactor cycles. 0 = unlimited. */
    maxIterations: z.number().int().min(0).default(2),
  }).strict().optional(),
}).strict();

export const MigrationConfigSchema = z.object({
  projectName: z.string().min(1).regex(/^[a-z0-9-]+$/),
  /**
   * Optional user-provided migration guidance directives injected into every
   * agent's context JSON.
   */
  guidance: z.array(z.string().min(1)).optional(),
  /**
   * Optional structured migration policy steering style, FFI rules, API
   * compatibility, waiver enforcement, dependency constraints, and NFRs.
   */
  policy: MigrationPolicySchema.optional(),
  /**
   * Optional declarative language packs (extending or overriding built-in packs
   * or adding new target languages without modifying AAMF source).
   */
  languages: z.record(z.string().min(1), LanguagePackOverrideSchema).optional(),
  source: z.object({
    path: z.string(),
    language: z.string(),
    /** Branch identity persisted in Lore and repeated during validation. */
    branch: z.string().min(1).default('main'),
    /** Lore language names used for source SCIP selection; defaults to `language`. */
    languages: z.array(z.string().min(1)).min(1).optional(),
    /** Source files eligible for both walking and SCIP indexing. */
    includePatterns: z.array(z.string().min(1)).min(1).default(['**/*']),
    entryPoints: z.array(z.string()).optional(),
    excludePatterns: z.array(z.string()).default([
      'node_modules', '.git', 'dist', 'build', '__pycache__',
    ]).transform(normalizeSourceExcludePatterns),
    /**
     * Optional preprocessor/feature-flag build profiles (`#ifdef` branches,
     * SIMD fallback policy, OS-specific I/O) not captured by a single SCIP
     * compilation database.
     */
    buildProfiles: z.array(SourceBuildProfileSchema).optional(),
    /**
     * Optional non-code assets (test corpora, CLI fixtures, config schemas,
     * build scripts) that must be preserved or referenced during migration.
     */
    nonCodeAssets: z.array(SourceNonCodeAssetSchema).optional(),
  }).strict(),
  target: z.object({
    language: z.string(),
    framework: z.string().optional(),
    outputPath: z.string(),
    buildCommand: z.string().optional(),
    testCommand: z.string().optional(),
    unitBuildCommand: z.string().optional(),
    unitTestCommand: z.string().optional(),
    unitLintCommand: z.string().optional(),
    formatCommand: z.string().optional(),
    lintCommand: z.string().optional(),
    /** Git commit publication settings for `target.outputPath`. */
    git: TargetGitSchema.prefault({}),
  }).strict(),
  /**
   * Optional executable differential / golden oracle configuration.
   */
  oracle: z.object({
    /** Command run in source.path (before migration) to capture golden fixtures/vectors. */
    captureCommand: z.string().min(1).optional(),
    /** Optional deterministic policy verification command run in target.outputPath during oracle verification. */
    policyCommand: z.string().min(1).optional(),
    /** Command run in target.outputPath (after migration/parity) to verify against golden fixtures. */
    verifyCommand: z.string().min(1).optional(),
    /** Command run in projectRoot comparing source vs target directly (exits 0 on match). */
    differentialCommand: z.string().min(1).optional(),
    /** Optional map from compilation-unit ID to a verification command executed in target.outputPath when all tasks in that unit complete in Phase 4. */
    unitVerifyCommands: z.record(z.string().min(1), z.string().min(1)).optional(),
    /** Trusted external compiler/consumer witnesses, keyed by [stubs] task ID. */
    stubContractWitnesses: z.record(z.string().min(1), z.object({
      program: z.string().min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    }).strict()).optional(),
  }).strict().optional(),
  /** Unified agent runtime, CLI, model/effort/context profiles, retry escalation, and backoff. */
  agent: AgentConfigSchema,
  /** Knowledge base indexing (Phase 0) and construction (Phase 2). */
  kb: KbConfigSchema.prefault({}),
  /** Runtime concurrency, retry budgets, command timeout, and token budget. */
  execution: ExecutionConfigSchema.prefault({}),
  /** Migration pipeline phase policies and optional phase toggles. */
  pipeline: PipelineConfigSchema.prefault({}),
  /** Subprocess PATH resolution. */
  environment: z.object({
    /** Additional directories to prepend to PATH for agent and command subprocesses. */
    extraPath: z.array(z.string()).default([]),
  }).strict().prefault({}),
}).strict();

export type MigrationConfig = z.infer<typeof MigrationConfigSchema>;

/**
 * Derive the effective migration policy with deterministic defaults from
 * `config.policy` (or default native-rewrite / idiomatic / forbid-FFI settings
 * when omitted).
 */
export function resolveMigrationPolicy(
  config?: Pick<MigrationConfig, 'policy'>,
): ResolvedMigrationPolicy {
  const raw = config?.policy;
  const style: MigrationStyle = raw?.style ?? 'native-rewrite';
  const defaultFfi: FfiPolicy = style === 'safe-bindings'
    ? 'allow-internal'
    : style === 'incremental-strangler'
      ? 'allow'
      : 'forbid';
  return {
    style,
    ffi: raw?.ffi ?? defaultFfi,
    apiCompatibility: raw?.apiCompatibility ?? 'idiomatic',
    waivers: raw?.waivers ?? 'allow-constraint-impossible',
    prohibitedDependencies: raw?.prohibitedDependencies ?? [],
    ...(raw?.allowedDependencies !== undefined ? { allowedDependencies: raw.allowedDependencies } : {}),
    nonFunctionalRequirements: raw?.nonFunctionalRequirements ?? [],
  };
}

/**
 * Build the deterministic template variable map passed to `ScenarioPromptCatalog.load`
 * from a resolved `MigrationConfig`.
 */
export function buildPromptCatalogVars(config: MigrationConfig): Record<string, string> {
  const policy = resolveMigrationPolicy(config);
  const languageVars = buildLanguagePromptVars(
    config.target.language,
    config.languages,
  );
  return {
    loreEnabled: 'true',
    ffiForbid: policy.ffi === 'forbid' ? 'true' : '',
    ffiAllowInternal: policy.ffi === 'allow-internal' ? 'true' : '',
    ffiAllow: policy.ffi === 'allow' ? 'true' : '',
    apiIdiomatic: policy.apiCompatibility === 'idiomatic' ? 'true' : '',
    apiStrict: policy.apiCompatibility === 'strict' ? 'true' : '',
    apiContractDefined: policy.apiCompatibility === 'contract-defined' ? 'true' : '',
    waiversAllowed: policy.waivers !== 'disallow' ? 'true' : '',
    waiversDisallowed: policy.waivers === 'disallow' ? 'true' : '',
    waiversRecordAndReport: policy.waivers === 'record-and-report' ? 'true' : '',
    ...languageVars,
  };
}
