/**
 * Narrow, capability-owned context interfaces composed directly from service
 * interfaces so internal pipeline helpers declare only the capabilities they
 * actually require instead of coupling to the full `PipelineContext` god object.
 *
 * `PipelineContext` structurally satisfies every interface in this module with
 * zero runtime adapters.
 *
 * @module pipeline/runtime/capabilities
 */

import type {
  ArchitectureProposal,
  SourceIndexResult,
} from '../../analysis/index.js';
import type { TargetIndexService } from '../../analysis/target-index.js';
import type {
  AgentLauncher,
  McpServerConfig,
  PromptAssembler,
} from '../../agents/index.js';
import type { LanguagePack } from '../../languages/types.js';
import type { Logger } from '../../logging/logger.js';
import type { MigrationPolicy } from '../../policy/index.js';
import type { FrozenPlan, MigrationSpec } from '../../spec/index.js';
import type { ObligationLedger, OracleRunner } from '../../verification/index.js';
import type {
  VerificationContext as BaseVerificationContext,
  VerificationService,
} from '../../verification/workspace/gates.js';
import type {
  ExcludeMatcher,
  MergeQueue,
  RunLedger,
  SpanStatus,
  WorkspaceGitRepo,
  WorkspaceWorktreePool,
} from '../../workspace/index.js';

export interface LoggerContext {
  readonly logger: Logger;
}

export interface SignalContext {
  readonly signal?: AbortSignal;
}

export interface SpecContext {
  readonly spec: MigrationSpec;
}

export interface LanguagePackContext {
  readonly languagePack: LanguagePack;
}

export interface ExcludeMatcherContext {
  readonly excludeMatcher: ExcludeMatcher;
}

export interface StateDirContext {
  readonly stateDir: string;
}

export interface CacheKeyContext {
  readonly cacheKey?: string;
}

export interface GenerationContext {
  getGeneration(): number;
}

export interface RunPlanContext extends GenerationContext {
  getRunPlanHash(): string;
}

export interface SessionContext {
  readonly sessionId?: string;
}

export type StartSpanInputParams = Omit<Parameters<RunLedger['startSpan']>[0], 'sessionId' | 'generation'> & {
  readonly generation?: number;
};

export interface ActivityContext {
  readonly spanId: string;
  readonly generation: number;
  readonly stage: number;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly attemptTaskId?: string;
  readonly lifecycle?: 'spine' | 'integrate';
}

export type SpanResultSetter = (result: {
  readonly status?: Exclude<SpanStatus, 'running' | 'interrupted'>;
  readonly meta?: Record<string, unknown>;
}) => void;

export interface SpanLifecycleContext {
  getActivity?(): ActivityContext | undefined;
  runInSpan?<T>(spanId: string, generation: number, stage: number, fn: () => Promise<T>): Promise<T>;
  readonly startSpan?: (input: StartSpanInputParams) => string;
  readonly endSpan?: (
    spanId: string,
    status: Exclude<SpanStatus, 'running'>,
    meta?: Record<string, unknown>,
  ) => void;
  readonly withSpan?: <T>(
    input: StartSpanInputParams,
    fn: (spanId: string, setResult: SpanResultSetter) => Promise<T>,
  ) => Promise<T>;
}

export interface GitTipContext {
  readonly gitRepo: Pick<WorkspaceGitRepo, 'getTipCommit' | 'getCommitTree'>;
}

export interface GitRepoContext {
  readonly gitRepo: WorkspaceGitRepo;
}

export interface GitTreeContext extends GitRepoContext, ExcludeMatcherContext {}

export interface LedgerContext {
  readonly ledger: RunLedger;
}

export interface LedgerGateContext extends LedgerContext, GenerationContext, SessionContext {}

export interface AgentDispatchContext extends SpecContext, SignalContext {
  readonly launcher: AgentLauncher;
  readonly promptAssembler: PromptAssembler;
  getMcpServers(): Readonly<Record<string, McpServerConfig>> | undefined;
}

export interface WorktreeExecutionContext extends GitTreeContext, LanguagePackContext, CacheKeyContext {
  readonly worktreePool: WorkspaceWorktreePool;
}

export interface VerificationContext extends BaseVerificationContext {
  readonly verification?: VerificationService;
}

export interface OracleVerificationContext extends VerificationContext, StateDirContext {
  readonly oracleRunner: OracleRunner;
  readonly oracleBaselineDir?: string;
  readonly sourceIndex?: SourceIndexResult;
}

export interface ObligationContext {
  readonly obligationLedger: ObligationLedger;
}

export interface PlanReadContext {
  readonly frozenPlan?: FrozenPlan;
  readonly proposal?: ArchitectureProposal;
  readonly sourceIndex?: SourceIndexResult;
  readonly charterMd?: string;
  readonly patternsMd?: string;
}

export interface PolicyContext {
  readonly migrationPolicy?: MigrationPolicy;
}

export interface MergeQueueContext {
  readonly mergeQueue: MergeQueue;
}

// ─── Composed helper capability contracts ────────────────────────────────────

export interface UnitTargetContext extends GitTreeContext, LanguagePackContext {
  readonly targetIndex?: Partial<Pick<TargetIndexService, 'readIndexedSignatures'>>;
}

export interface UnitEditFinalizeContext extends GitTreeContext, LanguagePackContext, LoggerContext {}

export interface UnitResolverLaunchContext extends SignalContext, SpanLifecycleContext {
  readonly launcher: Pick<AgentLauncher, 'launch'>;
  readonly spec: { readonly source: Pick<MigrationSpec['source'], 'path'> };
  getMcpServers(): Readonly<Record<string, McpServerConfig>> | undefined;
}

export interface UnitRepairContext
  extends UnitEditFinalizeContext,
    AgentDispatchContext,
    VerificationContext,
    LedgerContext,
    GenerationContext,
    SessionContext,
    SpanLifecycleContext,
    PolicyContext {}

export interface ApiEvolutionContext
  extends WorktreeExecutionContext,
    AgentDispatchContext,
    SpanLifecycleContext,
    VerificationContext,
    LedgerContext,
    MergeQueueContext,
    RunPlanContext,
    SessionContext,
    SpanLifecycleContext,
    LoggerContext,
    PolicyContext {}

export interface StageCheckpointContext extends LedgerContext, LoggerContext {}

export interface ConvergenceRoundContext
  extends SpecContext,
    LedgerContext,
    GitRepoContext,
    GenerationContext,
    LoggerContext,
    SignalContext,
    SpanLifecycleContext {}

export interface ConvergenceVerificationContext
  extends WorktreeExecutionContext,
    OracleVerificationContext,
    LedgerContext,
    StateDirContext,
    GenerationContext,
    SessionContext,
    LoggerContext,
    SpanLifecycleContext {}

export interface ConvergenceRollbackContext
  extends GitRepoContext,
    LedgerContext,
    RunPlanContext,
    LoggerContext {}

export interface RemediationPlanningContext
  extends SpecContext,
    PlanReadContext,
    LoggerContext {}

export interface RemediationExecutionContext
  extends ConvergenceVerificationContext,
    AgentDispatchContext,
    PlanReadContext,
    RunPlanContext,
    PolicyContext {}

export interface Stage4WaveContext extends RemediationExecutionContext {}

export interface UnitAuditSweepContext
  extends UnitTargetContext,
    AgentDispatchContext,
    LedgerContext,
    ObligationContext,
    GenerationContext,
    SessionContext,
    LoggerContext,
    SpanLifecycleContext {}

export interface Stage5AuditContext
  extends WorktreeExecutionContext,
    AgentDispatchContext,
    PlanReadContext,
    LedgerContext,
    ObligationContext,
    StateDirContext,
    GenerationContext,
    SessionContext,
    LoggerContext,
    SpanLifecycleContext {}
