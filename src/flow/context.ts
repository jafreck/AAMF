/**
 * MigrationFlowContext — the shared context object threaded through all
 * flow nodes.  Holds config, infrastructure services, and mutable run-time
 * state for the migration pipeline.
 */

import type pLimit from 'p-limit';
import type { MigrationConfig } from '../config/schema.js';
import type { CheckpointManager, ParityResultData } from '../core/checkpoint.js';
import type { AgentLauncher } from '../core/agent-launcher.js';
import type { ProgressWriter } from '../core/progress.js';
import type { Logger } from '../logging/logger.js';
import type { TokenTracker } from '../budget/token-tracker.js';
import type { CostEstimator } from '../budget/cost-estimator.js';
import type { MetricsCollector, Phase4MetricsSnapshot } from '../observability/metrics-collector.js';
import type { ReportGenerator } from '../observability/report-generator.js';
import type { ContextBuilder } from '../agents/context-builder.js';
import type { RuntimePaths } from '../core/runtime-paths.js';
import type { EmbeddingProvider, LoreHttpServer } from '@jafreck/lore';
import type { TargetIndexer } from '../core/target-indexer.js';
import type { TargetChangeSetManager } from '../core/target-change-set.js';
import type { NativeConfinement } from '../core/native-confinement.js';
import type { RoutingBudgetTracker } from './steps/model-routing.js';
import type { CompilationUnit, MigrationTask } from '../agents/types.js';

export type { ParityResultData };

export interface RetryTargetDetails {
  scope: 'task' | 'parity' | 'command' | 'wave';
  attempt: number;
  maxAttempts: number;
  taskId?: string;
  wave?: number;
  check?: string;
  summary: string;
}

export interface TerminalExhaustionDetails {
  reasonCode: import('../agents/types.js').TerminalReasonCode;
  taskId?: string;
  wave?: number;
  check?: string;
  summary: string;
}

export type CommandExecutionResult = {
  success: boolean;
  error?: string;
  infraError?: string;
  rawError?: string;
  logPath?: string;
};

export interface EpochValidationResult {
  success: boolean;
  workspaceTestTreeOid?: string;
  failedLabel?: 'build' | 'lint' | 'test';
  failedCommand?: string;
  failure?: CommandExecutionResult;
}

/** @deprecated Alias kept during internal migration; prefer EpochValidationResult. */
export type WaveValidationResult = EpochValidationResult;

export type QualityGateMode = 'enforce' | 'advisory';

/**
 * The full context object shared across all flow steps.
 * Passed as the `TContext` generic parameter to `defineFlow<MigrationFlowContext>()`.
 */
export interface MigrationFlowContext {
  // ── Immutable configuration ──
  readonly config: MigrationConfig;
  readonly projectRoot: string;
  readonly runId: string;
  readonly paths: RuntimePaths;
  readonly maxPhase?: number;
  readonly signal: AbortSignal;

  // ── Infrastructure services ──
  readonly checkpoint: CheckpointManager;
  readonly launcher: Pick<AgentLauncher, 'launchAgent' | 'getResolvedPath'> & Partial<Pick<AgentLauncher, 'getRateLimitGate'>>;
  readonly progress: ProgressWriter;
  readonly logger: Logger;
  readonly tokenTracker: TokenTracker;
  readonly costEstimator: CostEstimator;
  readonly metricsCollector: MetricsCollector;
  readonly reportGenerator: ReportGenerator;
  readonly contextBuilder: ContextBuilder;
  readonly buildLimiter: ReturnType<typeof pLimit>;
  readonly gitLimiter: ReturnType<typeof pLimit>;
  readonly targetChanges: TargetChangeSetManager;
  readonly nativeConfinement?: NativeConfinement;
  readonly migratorPromptSha?: string;
  readonly terminateActiveProcesses: () => void | Promise<void>;

  // ── Bounded mutable run-time state (services & telemetry; not flow outputs) ──
  /** KB HTTP MCP server - started during Phase 0 */
  kbServer?: LoreHttpServer;
  /** Target KB HTTP MCP server - started after first target index build */
  targetKbServer?: LoreHttpServer;
  /** Target codebase indexer - builds/updates kb-target.db */
  targetIndexer?: TargetIndexer;
  /** Embedding provider - created during Phase 0 */
  embedder?: EmbeddingProvider;
  /** Peak concurrency observed across all ParallelExecutor instances */
  peakConcurrency: number;
  /** In-memory cache of parity-verifier results */
  parityResults: Map<string, ParityResultData>;
  /** Transient in-memory start timestamps for in-flight Phase 4 tasks (for duration metrics) */
  taskStartedAtMs?: Map<string, number>;
  /** Enforces model-routing escalation task and cost caps across invocations */
  readonly routingBudget: RoutingBudgetTracker;
  /** Phase 4 observability counters */
  phase4Snapshot?: Phase4MetricsSnapshot;
  /** Phase 4 task graph and compilation units cached for compact per-task unit/sibling context */
  phase4TaskGraph?: {
    tasks: readonly MigrationTask[];
    compilationUnits: readonly CompilationUnit[];
  };
}
