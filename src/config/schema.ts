import { z } from 'zod';
import { normalizeSourceExcludePatterns } from './source-scope.js';

const IndexCoverageThresholdsSchema = z.object({
  minFiles: z.number().int().min(0).optional(),
  minSymbols: z.number().int().min(0).optional(),
  minCallRefs: z.number().int().min(0).optional(),
  minTypeRefs: z.number().int().min(0).optional(),
  minImports: z.number().int().min(0).optional(),
  minSymbolCoverage: z.number().min(0).max(1).optional(),
  minCallResolutionRate: z.number().min(0).max(1).optional(),
  minTypeResolutionRate: z.number().min(0).max(1).optional(),
  minImportResolutionRate: z.number().min(0).max(1).optional(),
  maxSymbolLessFiles: z.number().int().min(0).optional(),
  maxInvalidSpans: z.number().int().min(0).optional(),
  maxDuplicateSymbols: z.number().int().min(0).optional(),
  maxUnresolvedInternalRefs: z.number().int().min(0).optional(),
}).strict();

const MigrationIndexThresholdsSchema = IndexCoverageThresholdsSchema.extend({
  minCallRefs: z.number().int().min(1).optional(),
  maxSymbolLessFiles: z.literal(0).optional(),
});

const RequiredIndexSymbolSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1).optional(),
  kind: z.string().min(1).optional(),
}).strict();

const ResolutionMethodSchema = z.enum([
  'scip_definition',
  'lsp_definition',
  'name_same_file',
  'name_single_file',
  'name_unique',
  'external_definition',
  'ambiguous_definition',
  'overlay_stale',
  'unresolved',
]);

const KbValidationSchema = z.object({
  profile: z.literal('migration-grade').default('migration-grade'),
  requiredGlobs: z.array(z.string().min(1)).optional(),
  requiredSymbols: z.array(RequiredIndexSymbolSchema).optional(),
  requiredCalls: z.array(z.object({
    caller: RequiredIndexSymbolSchema,
    callee: RequiredIndexSymbolSchema,
    resolutionMethod: ResolutionMethodSchema.optional(),
  }).strict()).optional(),
  thresholds: MigrationIndexThresholdsSchema.optional(),
  languages: z.record(z.string(), IndexCoverageThresholdsSchema).optional(),
  failOnWarnings: z.boolean().optional(),
  maxBaselineAgeSeconds: z.number().min(0).optional(),
  maxDirtyFiles: z.number().int().min(0).optional(),
}).strict();

export const EffortLevelSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export type EffortLevel = z.infer<typeof EffortLevelSchema>;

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

export const MigrationConfigSchema = z.object({
  projectName: z.string().min(1).regex(/^[a-z0-9-]+$/),
  /**
   * Optional user-provided migration guidance directives.
   *
   * Each entry is a freeform instruction that is injected into every
   * agent's context JSON so that planners, code-migrators, and reviewers
   * can honour project-specific constraints.
   *
   * Examples:
   *   - "Do NOT use any existing crates/packages that wrap the C implementation."
   *   - "Write a pure native Rust port — no FFI or bindgen."
   *   - "Preserve the original directory layout in the target output."
   */
  guidance: z.array(z.string().min(1)).optional(),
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
      'node_modules', '.git', 'dist', 'build', '__pycache__'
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
  }),
  target: z.object({
    language: z.string(),
    framework: z.string().optional(),
    outputPath: z.string(),
    buildCommand: z.string().optional(),
    testCommand: z.string().optional(),
    unitBuildCommand: z.string().optional(),
    unitTestCommand: z.string().optional(),
    formatCommand: z.string().optional(),
    lintCommand: z.string().optional(),
  }),
  /**
   * Optional executable differential / golden oracle configuration.
   *
   * Lets operators ground migration parity in real legacy-vs-target
   * execution instead of LLM review alone.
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
    /** Timeout in ms for oracle commands (defaults to options.commandTimeout). */
    timeout: z.number().int().min(1).optional(),
  }).strict().optional(),
  /**
   * Model-selection policy shared across all runtimes.
   *
   * This is the single authoritative location for baseline model choice,
   * difficulty-based escalation, and failure-recovery model overrides.
   */
  models: z.object({
    /** Baseline model used for all invocations unless a policy override applies. */
    default: z.string().optional(),
    /** Model used for failure-recovery retries and parity-failure-resolver. */
    failureRecovery: z.string().optional(),
    /** Per-agent model overrides keyed by scenario name (e.g. `knowledge-builder`, `test-writer`). */
    byAgent: z.record(z.string().min(1), z.string().min(1)).optional(),
    /**
     * Per-task complexity model overrides (`simple`, `moderate`, `complex`).
     * Allows routine/simple tasks to use a less expensive model while reserving
     * stronger models for moderate or complex tasks.
     */
    byComplexity: z.object({
      simple: z.string().min(1).optional(),
      moderate: z.string().min(1).optional(),
      complex: z.string().min(1).optional(),
    }).strict().optional(),
    /**
     * Difficulty-based per-invocation routing policy.
     * When enabled, the orchestrator may override `models.default` for
     * heavy or critical tasks and agents.
     */
    routing: z.object({
      /** Enable automatic model tier escalation. */
      enabled: z.boolean().default(false),
      /** Model used for heavy-tier tasks (score >= heavyThreshold). */
      heavy: z.string().optional(),
      /** Model used for critical-tier tasks (score >= criticalThreshold). */
      critical: z.string().optional(),
      /** Optional reasoning effort override for normal-tier invocations. */
      normalEffort: EffortLevelSchema.optional(),
      /** Optional reasoning effort override for heavy-tier invocations. */
      heavyEffort: EffortLevelSchema.optional(),
      /** Optional reasoning effort override for critical-tier invocations. */
      criticalEffort: EffortLevelSchema.optional(),
      /** Score threshold (0–100) at which a task is promoted to heavy tier. */
      heavyThreshold: z.number().int().min(0).max(100).default(40),
      /** Score threshold (0–100) at which a task is promoted to critical tier. */
      criticalThreshold: z.number().int().min(0).max(100).default(70),
      /** Agent names that always route to the critical model. */
      criticalAgents: z.array(z.string()).optional(),
      /** Task ID glob patterns (`*` and `?`) that always route to the critical model. */
      criticalTaskPatterns: z.array(z.string()).optional(),
      /** Max tasks escalated beyond the default model per run. 0 = unlimited. */
      maxEscalatedTasks: z.number().int().min(0).default(0),
      /** Max incremental cost (USD) for escalated invocations. 0 = unlimited. */
      maxEscalationCostUsd: z.number().min(0).default(0),
      /** Retry attempt number at which to escalate model tier. */
      escalateOnRetryAttempt: z.number().int().min(1).default(2),
    }).optional(),
  }).default({}),
  options: z.object({
    maxParallelAgents: z.number().int().min(1).default(3),
    maxRetriesPerTask: z.number().int().min(1).max(10).default(3),
    maxLinesPerTask: z.number().int().default(1000),
    tokenBudget: z.number().int().optional(),
    dryRun: z.boolean().default(false),
    resume: z.boolean().default(false),
    /**
     * Phase 2 knowledge-base construction mode:
     * - `deterministic`: generates `modules/*.md`, `index.md`, and `architecture.md`
     *   directly from `dependency-summary.json` at zero LLM token cost.
     * - `architecture-only` (default): generates `modules/*.md` deterministically
     *   and invokes `knowledge-builder` once for high-level synthesis (`index.md`,
     *   `architecture.md`, `patterns.md`, `data-models.md`, `integrations.md`).
     * - `full`: runs chunked parallel `knowledge-builder` workers plus synthesis.
     */
    kbConstructionMode: z.enum(['deterministic', 'architecture-only', 'full']).default('architecture-only'),
    /**
     * Reuse the knowledge base from a prior run when starting a fresh migration.
     * When true, a fresh start (resume=false) will preserve the KB index (Phase 0),
     * task graph (Phase 1), and knowledge base (Phase 2) artifacts if they exist
     * and the source fingerprint has not changed.  This avoids re-running expensive
     * agent-based analysis when only the migration strategy, guidance, or later
     * phases need to change.
     * Default: false.
     */
    reuseKb: z.boolean().default(false),
    invocationDelayMs: z.number().int().min(0).default(0),
    /**
     * Maximum number of concurrent build/test commands per output path.
     * Agent code-generation runs at `maxParallelAgents` concurrency, but
     * verification commands (build, test) are limited to this value to
     * avoid file-lock contention in build systems (Cargo, MSBuild, Go, etc.).
     * Set to 0 for unlimited (same as maxParallelAgents). Default: 1.
     */
    buildConcurrency: z.number().int().min(0).max(10).default(1),
    /**
     * Maximum number of concurrent test-writer suites in Phase 6 fan-out.
     * Controls how many E2E test suites can be generated in parallel,
     * separate from the general Phase 4 parallelism (`maxParallelAgents`).
     * When omitted, defaults to the value of `maxParallelAgents`.
     */
    maxE2eSuiteConcurrency: z.number().int().min(1).max(10).optional(),
    /**
     * Phase 4 execution & validation policy.
     * - `sync-epoch` (default): throughput-oriented policy — parallel generation
     *   inside dependency-ordered epoch transactions followed by an exclusive
     *   quiescent validation barrier. Set `levelsPerSync: 1`, `testEveryNEpochs: 1`,
     *   and `preferCompilationUnitClosure: false` for per-level validation.
     * - `per-task`: fine-grained execution/debugging policy — one serial
     *   transaction and validation boundary per task.
     */
    executionMode: z.enum(['per-task', 'sync-epoch']).default('sync-epoch'),
    /**
     * Controls for Phase 4 sync-epoch execution mode.
     * These values are ignored in `per-task` mode.
     */
    epochControl: z.object({
      /**
       * Number of consecutive topological levels to merge into one epoch.
       * Set to 1 for single-level barriers. Default: 2.
       */
      levelsPerSync: z.number().int().min(1).max(10).default(2),
      /**
       * Run the full test suite every N epochs. Build runs every epoch.
       * Set to 1 to test every epoch. Default: 2.
       */
      testEveryNEpochs: z.number().int().min(1).default(2),
      /**
       * When true, expand epoch boundaries to avoid splitting compilation
       * units (crates, packages, projects) when possible without violating
       * dependency order. Set to false for strict level boundaries. Default: true.
       */
      preferCompilationUnitClosure: z.boolean().default(true),
      /**
       * When true and `compilation-units.json` is present, schedule epochs
       * bottom-up by compilation-unit DAG layer so lower-layer units finish
       * migrating and testing before dependent upper-layer units begin
       * (independent sibling units in the same layer still run in parallel).
       * Default: true.
       */
      respectCompilationUnitOrder: z.boolean().default(true),
      /** Maximum validation/fix iterations per epoch sync point. 0 = unlimited. */
      maxConvergenceIterations: z.number().int().min(0).default(3),
    }).default({
      levelsPerSync: 2,
      testEveryNEpochs: 2,
      preferCompilationUnitClosure: true,
      respectCompilationUnitOrder: true,
      maxConvergenceIterations: 3,
    }),
    /**
     * Maximum number of Phase 5 final parity check-and-fix iterations before
     * failing convergence. Set to 0 for unlimited iterations. Default: 3.
     */
    finalParityMaxIterations: z.number().int().min(0).default(3),
    /**
     * When true, run an extra `code-migrator` pass for tasks that pass parity
     * with only minor issues. Default: false (opt-in to avoid doubling LLM cost
     * on minor-only tasks).
     */
    minorRepass: z.boolean().default(false),
    /**
     * Whether `parity-verifier` is granted shell execution (`execute` capability).
     * When omitted, defaults to `false` in `sync-epoch` mode (where epoch
     * validation owns compiler/linter verification) and `true` in `per-task` mode.
     */
    parityVerifierExecute: z.boolean().optional(),
    /**
     * Granularity of Phase 4 `test-writer` invocations in `sync-epoch` mode:
     * - `per-task` (default): one `test-writer` invocation per non-stub task.
     * - `per-epoch-unit`: one consolidated `test-writer` invocation per
     *   compilation unit touched in the epoch.
     */
    testWriterScope: z.enum(['per-task', 'per-epoch-unit']).default('per-task'),
    /**
     * Phase 4 policy when a task exhausts retries/recovery or an epoch fails convergence:
     * - `halt` (default): fail fast and halt the migration immediately.
     * - `quarantine`: roll back the failing task/epoch transaction, quarantine the
     *   failing task(s) and their transitive dependents, continue unaffected work,
     *   and finish with `status: 'partial'` (`success: false`) plus a handoff report.
     */
    onTaskExhaustion: z.enum(['halt', 'quarantine']).default('halt'),
    /**
     * Quality gate policy for intermediate Phase 4 checks:
     * - `strict`: enforce Phase 4 per-task build, lint, test, and parity checks
     *   with recovery/blocking on failure.
     * - `advisory`: log warnings and defer enforcement for Phase 4 intermediate
     *   checks (per-task build, lint, test, and parity gate).
     * Final verification gates (Phase 5 final parity, Phase 6 E2E/docs gates,
     * and Phase 7 refactor gates) are always mandatory regardless of policy.
     */
    qualityPolicy: z.enum(['strict', 'advisory']).default('strict'),
    /**
     * Global rate-limit and transport-failure backoff settings for AgentLauncher
     * and independent infrastructure retry budgets.
     */
    rateLimitBackoff: z.object({
      /** Initial backoff delay in milliseconds when a rate limit is hit. Default: 60000 (60s). */
      initialDelayMs: z.number().int().min(0).default(60_000),
      /** Maximum backoff delay in milliseconds (also clamps extracted Retry-After). Default: 7200000 (2h). */
      maxDelayMs: z.number().int().min(0).default(7_200_000),
      /** Exponential backoff multiplier for consecutive rate-limit hits. Default: 2. */
      backoffMultiplier: z.number().min(1).default(2),
      /** Maximum transient rate-limit / transport retries per invocation, independent of maxRetriesPerTask. Default: 10. */
      maxInfraRetries: z.number().int().min(0).default(10),
    }).strict().default({
      initialDelayMs: 60_000,
      maxDelayMs: 7_200_000,
      backoffMultiplier: 2,
      maxInfraRetries: 10,
    }),
    /**
     * Maximum infrastructure-error retries before invoking parity-failure-resolver.
     * Infrastructure errors (file locks, timeouts, disk-full, OOM) are
     * retried with simple backoff — they don't consume `maxRetriesPerTask`
     * budget and don't invoke the parity-failure-resolver agent.
     * Default: 3.
     */
    maxInfraRetries: z.number().int().min(0).max(10).default(3),
    /**
     * Timeout in milliseconds for build, test, format, and lint commands.
     * Commands that exceed this timeout are killed and classified as hung.
     * This is separate from the agent invocation timeout.
     * Default: 300000 (5 minutes). Set to 0 to use the agent timeout.
     */
    commandTimeout: z.number().int().min(0).default(300_000),

    /**
     * Options for the optional Phase 3.5 target interface contract step.
     * When enabled, `interface-contract-designer` runs per compilation unit
     * in topological dependency order right after scaffolding to define and
     * compile shared public API contracts before Phase 4 parallel fan-out.
     */
    interfaceContracts: z.object({
      enabled: z.boolean().default(false),
    }).strict().optional(),
    /**
     * Options for the optional idiomatic refactor phase (Phase 7).
     * When enabled, the idiomatic-reviewer and idiomatic-refactorer agents
     * run after Phase 6 to improve code idiomaticness.
     */
    idiomaticRefactor: z.object({
      enabled: z.boolean().default(false),
      /** Maximum review-and-refactor cycles. 0 = unlimited. */
      maxIterations: z.number().int().min(0).default(2),
    }).optional(),
    /**
     * Options for KB indexing (Phase 0).
     * The Lore indexer always runs in Phase 0 to build a SQLite knowledge-base.
     * An HTTP MCP server is started for agents to query it.
     */
    kbIndex: z.object({
      /**
       * Log level for the Lore KB server's internal structured logger.
       * Lore writes NDJSON entries to `logs/runtime/lore.log`.
       * Set to `'debug'` to monitor every tool call, search, and timing.
       * Default: `'debug'`.
       */
      logLevel: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('debug'),
      /** Embedding configuration for semantic search in the KB. */
      embeddings: z.object({
        /** Enable vector embeddings during indexing (requires Python + sentence-transformers). */
        enabled: z.boolean().default(false),
        /**
         * Full HuggingFace model name compatible with sentence-transformers.
         * The embedding dimensionality is auto-detected from the model at startup.
         * Examples:
         *   'Qwen/Qwen3-Embedding-0.6B'  (~1.5 GB)
         *   'Qwen/Qwen3-Embedding-4B'
         *   'BAAI/bge-small-en-v1.5'
         *   'sentence-transformers/all-MiniLM-L6-v2'
         */
        model: z.string().default('Qwen/Qwen3-Embedding-0.6B'),
        /** Path to the Python binary with sentence-transformers installed. */
        pythonBin: z.string().default('python3'),
      }).optional(),
      /** AAMF Phase 0 is SCIP-only; this marker documents explicit LSP disablement. */
      lsp: z.object({
        enabled: z.literal(false).default(false),
      }).strict().optional(),
      /** Host-owned Lore execution grants. Repository config cannot set these. */
      execution: z.object({
        allowSubprocessExecution: z.boolean().default(false),
        allowBuildExecution: z.boolean().default(false),
        allowCustomIndexerCommands: z.boolean().default(false),
        allowCustomLspCommands: z.boolean().default(false),
        allowAutoInstall: z.boolean().default(false),
        allowedCwdRoots: z.array(z.string().min(1)).default([]),
      }).strict().default({
        allowSubprocessExecution: false,
        allowBuildExecution: false,
        allowCustomIndexerCommands: false,
        allowCustomLspCommands: false,
        allowAutoInstall: false,
        allowedCwdRoots: [],
      }),
      /** Host-owned migration certification requirements. */
      validation: KbValidationSchema.optional(),
      /** Bounds for the in-process KB MCP HTTP server. */
      server: z.object({
        /** Maximum buffered POST body size. Default: 4 MiB. */
        maxRequestBytes: z.number().int().min(1).default(4 * 1024 * 1024),
        /** Evict sessions idle for this many milliseconds; 0 disables expiry. */
        sessionIdleTimeoutMs: z.number().int().min(0).default(10 * 60_000),
        /** Frequency of idle-session scans; 0 disables the scanner. */
        sessionSweepIntervalMs: z.number().int().min(0).default(30_000),
        /** Maximum number of retained MCP sessions. */
        maxSessions: z.number().int().min(1).default(256),
        /** Bound for session and HTTP-server shutdown. */
        stopTimeoutMs: z.number().int().min(1).default(5_000),
      }).optional(),
    }).strict().optional(),
    /**
     * Git commit automation for migrated output.
     *
     * When enabled, AAMF ensures `target.outputPath` is a Git repository and
     * creates granular commits during migration (per code-modifying agent and
     * per completed Phase 4 task).
     */
    git: z.object({
      /** Enable automatic git init/add/commit operations. */
      enabled: z.boolean().default(true),
      /** Ensure `target.outputPath` is a git repository (initialise if needed). */
      autoInit: z.boolean().default(true),
      /** Commit after each successfully completed Phase 4 task. */
      commitPerTask: z.boolean().default(true),
      /** Allow empty git commits for task-level markers when no files changed. */
      allowEmptyTaskCommits: z.boolean().default(true),
      /** Local git author name used when repository identity is not configured. */
      authorName: z.string().default('AAMF Migration Bot'),
      /** Local git author email used when repository identity is not configured. */
      authorEmail: z.string().default('aamf@local.invalid'),
    }).optional(),
  }).strict().default({
    maxParallelAgents: 3,
    maxRetriesPerTask: 3,
    maxLinesPerTask: 1000,
    dryRun: false,
    resume: false,
    kbConstructionMode: 'architecture-only',
    reuseKb: false,
    invocationDelayMs: 0,
    buildConcurrency: 1,
    executionMode: 'sync-epoch',
    epochControl: {
      levelsPerSync: 2,
      testEveryNEpochs: 2,
      preferCompilationUnitClosure: true,
      respectCompilationUnitOrder: true,
      maxConvergenceIterations: 3,
    },
    finalParityMaxIterations: 3,
    minorRepass: false,
    testWriterScope: 'per-task',
    onTaskExhaustion: 'halt',
    qualityPolicy: 'strict',
    rateLimitBackoff: {
      initialDelayMs: 60_000,
      maxDelayMs: 7_200_000,
      backoffMultiplier: 2,
      maxInfraRetries: 10,
    },
    maxInfraRetries: 3,
    commandTimeout: 300_000,
    git: {
      enabled: true,
      autoInit: true,
      commitPerTask: true,
      allowEmptyTaskCommits: true,
      authorName: 'AAMF Migration Bot',
      authorEmail: 'aamf@local.invalid',
    },
  }),
  /**
   * Agent backend configuration.
   *
   * `runtime` selects which CLI to use: `'copilot'` (default) or `'claude-code'`.
  * `cliCommand` defaults based on the selected runtime if not explicitly provided.
   */
  agentBackend: z.object({
    /** Which CLI runtime to use. */
    runtime: z.enum(['copilot', 'claude-code']).default('copilot'),
    /** CLI command to invoke. Defaults to `'copilot'` or `'claude'` based on `runtime`. */
    cliCommand: z.string().optional(),
    /**
     * Reasoning effort level for the Copilot CLI (`--effort` flag).
     * Controls how much reasoning the model applies to each request.
     * Only applies when `runtime` is `'copilot'`.
     */
    effort: EffortLevelSchema.optional(),
    /**
     * Per-agent effort overrides, keyed by AAMF agent scenario name
     * (e.g. `code-migrator`, `parity-verifier`, `test-writer`).
     */
    effortByAgent: z.record(z.string().min(1), EffortLevelSchema).optional(),
    /**
     * Per-task complexity effort overrides (`simple`, `moderate`, `complex`).
     * Allows lightweight tasks to run with lower reasoning effort while reserving
     * higher effort for complex tasks.
     */
    effortByComplexity: z.object({
      simple: EffortLevelSchema.optional(),
      moderate: EffortLevelSchema.optional(),
      complex: EffortLevelSchema.optional(),
    }).strict().optional(),
    /**
     * Optional reasoning effort override used for `parity-failure-resolver`
     * and escalated failure-recovery retries.
     */
    failureRecoveryEffort: EffortLevelSchema.optional(),
    /** Copilot CLI context mode (`--context` flag), such as `long_context`. */
    context: z.string().trim().min(1).optional(),
    /** Per-agent Copilot CLI context mode overrides keyed by scenario name (`null` disables global `context`). */
    contextByAgent: z.record(z.string(), z.string().trim().min(1).nullable()).optional(),
    /**
     * When set, apply `long_context` (or `agentBackend.context`) dynamically only
     * to tasks whose line count meets or exceeds this threshold (or agents in
     * `contextByAgent`), avoiding unnecessary `long_context` billing on small tasks.
     */
    longContextLineThreshold: z.number().int().min(1).optional(),
    /** Default timeout per agent invocation in milliseconds. */
    timeout: z.number().int().default(300_000),
    /** Per-phase timeout overrides in milliseconds, keyed by phase number. */
    phaseTimeouts: z.record(z.coerce.number(), z.number().int()).optional(),
  }).strict().default({
    runtime: 'copilot',
    timeout: 300_000,
  }).transform((val) => ({
    ...val,
    cliCommand: val.cliCommand ?? (val.runtime === 'claude-code' ? 'claude' : 'copilot'),
  })),
  environment: z.object({
    /** Whether to resolve PATH from a login shell at startup (default: true). */
    inheritShellPath: z.boolean().default(true),
    /**
     * Shell binary to use for login-PATH resolution.
     * Defaults to the $SHELL environment variable, falling back to /bin/sh.
     * Examples: '/bin/zsh', '/bin/bash', '/usr/bin/fish'
     */
    shell: z.string().optional(),
    /**
     * Additional directories to prepend to PATH for agent subprocesses.
     * Useful when tools like rustc, cargo, etc. live in non-standard locations.
     * Evaluated after login-shell resolution (if enabled), so these take priority.
     * Supports ~ for home directory expansion.
     */
    extraPath: z.array(z.string()).default([]),
  }).default({
    inheritShellPath: true,
    extraPath: [],
  }),
});

export type MigrationConfig = z.infer<typeof MigrationConfigSchema>;

/**
 * Resolve whether `parity-verifier` should have the `execute` capability
 * (shell/compiler access) for a given config.
 */
export function isParityVerifierExecuteEnabled(config: MigrationConfig): boolean {
  if (config.options.parityVerifierExecute !== undefined) {
    return config.options.parityVerifierExecute;
  }
  return config.options.executionMode === 'per-task';
}
