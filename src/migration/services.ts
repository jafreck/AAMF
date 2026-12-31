import type { Scheduler } from '@cadre-dev/framework/graph';
import type { Spec } from '../config.ts';
import type {
  AgentWorkflow,
  CheckName,
  CheckRunner,
  Dispatch,
  Plan,
  Revision,
  SkippedSource,
  Source,
  Task,
  Unit,
  VerifyMcpOptions,
  VerifyMcpServer,
} from '../contracts.ts';
import type { validatePlan } from '../knowledge/index.ts';
import type { ValidatedUnitTaskPlan } from '../knowledge/plan.ts';
import type { certifyOracle } from '../oracle/index.ts';
import type { LivePhase } from '../state/live.ts';
import type { RunStatus, Writer } from '../state/schema.ts';
import type { AttemptScope, CheckpointRepo, WorkStage } from '../state/store.ts';
import type { Statements } from '../state/transaction.ts';
import type { Git } from '../workspace/index.ts';
import type { CommitQueue, FileLockManager } from './locks.ts';

export interface StageContext {
  readonly stage: WorkStage;
  readonly workflow: AgentWorkflow;
  readonly git: Git;
  readonly check: CheckRunner;
  readonly format?: (cwd: string, paths: readonly string[], signal: AbortSignal) => Promise<void>;
  readonly reconcile?: (cwd: string, signal: AbortSignal) => Promise<readonly string[]>;
  readonly validatePlan: (spec: Spec, source: Source, plan: Plan) => Plan;
  readonly validateUnitTasks: (
    spec: Spec,
    source: Source,
    plan: Plan,
    unit: Unit,
    input: { readonly tasks: readonly Task[]; readonly skippedSources?: readonly SkippedSource[] },
    existingIds: ReadonlySet<string>,
  ) => ValidatedUnitTaskPlan;
  readonly scaffoldAttemptScope: AttemptScope;
  readonly unitAttemptScope: AttemptScope;
  readonly finalAttemptScope: AttemptScope;
  readonly excludeOracleGuidance: boolean;
  readonly planCheckpoint: string;
  readonly scaffoldCheckpoint: string;
  readonly finalCheckpoint: string;
  readonly unitCheckpoint: (unitId: string) => string;
  readonly unitCheckpointRef: (unitId: string) => string;
  readonly checkpointStage: {
    readonly plan: number;
    readonly scaffold: number;
    readonly unit: number;
    readonly final: number;
  };
  readonly checkpointRepo: CheckpointRepo;
  readonly readHead: (db: Statements) => string | null;
  readonly writeHead: (writer: Writer, rev: Revision, status?: RunStatus) => void;
  readonly graphLabel: string;
  readonly enableReplan: boolean;
  readonly copyDeliverables: boolean;
  readonly enableVerifyMcpOnAllScopes: boolean;
}

export interface RecoverySession {
  readonly spec: Spec;
  readonly writer: Writer;
  readonly git: Git;
  readonly oracleGit?: Git;
  readonly onPhase?: (phase: LivePhase, detail?: string, check?: CheckName) => void;
  readonly markMutated?: () => void;
}

export interface UndoServices extends RecoverySession {
  readonly dispatch: Dispatch;
  readonly scheduler: Scheduler;
  readonly reconcile?: (cwd: string, signal: AbortSignal) => Promise<readonly string[]>;
  readonly source?: Source;
}

export interface Services extends UndoServices {
  readonly source: Source;
  readonly check: CheckRunner;
  readonly oracleCheck?: CheckRunner;
  readonly certifyOracle?: typeof certifyOracle;
  readonly format?: (cwd: string, paths: readonly string[], signal: AbortSignal) => Promise<void>;
  readonly startVerifyMcp?: (options: VerifyMcpOptions) => Promise<VerifyMcpServer>;
  readonly validatePlan?: typeof validatePlan;
  readonly locks: FileLockManager;
  readonly mainQueue: CommitQueue;
}

export interface UnitBranch {
  current(): Revision;
  commit(
    base: Revision,
    delta: Revision,
    context: { readonly unitId: string; readonly taskId?: string; readonly message: string; readonly attemptId?: number },
    signal: AbortSignal,
  ): Promise<Revision | null>;
}

export class MigrationPausedError extends Error {
  readonly scope: string;
  readonly targetId: string | null;
  readonly attempts: number;

  constructor(scope: string, targetId: string | null, attempts: number, detail?: string) {
    const label = targetId ? `${scope}:${targetId}` : scope;
    super(`Migration paused at ${label} after ${attempts} attempts${detail ? `: ${detail}` : ''}`);
    this.name = 'MigrationPausedError';
    this.scope = scope;
    this.targetId = targetId;
    this.attempts = attempts;
  }
}

export class ReplanRequestedError extends Error {
  readonly unitId: string;
  readonly reason: string;

  constructor(unitId: string, reason: string) {
    super(`Replan requested for unit ${unitId}: ${reason}`);
    this.name = 'ReplanRequestedError';
    this.unitId = unitId;
    this.reason = reason;
  }
}

export class ReplanBudgetExhaustedError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`Replan budget exhausted (${limit})`);
    this.name = 'ReplanBudgetExhaustedError';
    this.limit = limit;
  }
}

export class TokenBudgetExceededError extends Error {
  readonly used: number;
  readonly budget: number;

  constructor(used: number, budget: number) {
    super(`Token budget exceeded (${used} / ${budget})`);
    this.name = 'TokenBudgetExceededError';
    this.used = used;
    this.budget = budget;
  }
}
