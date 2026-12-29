import type { Scheduler } from '@cadre-dev/framework/graph';
import type { Spec } from '../config.ts';
import type {
  CheckRunner,
  Dispatch,
  OracleServiceSession,
  Revision,
  Source,
  VerifyMcpOptions,
  VerifyMcpServer,
} from '../contracts.ts';
import type { validatePlan } from '../knowledge/index.ts';
import type { LivePhase } from '../state/live.ts';
import type { Writer } from '../state/schema.ts';
import type { Git } from '../workspace/index.ts';
import type { CommitQueue, FileLockManager } from './locks.ts';

export interface RecoverySession {
  readonly spec: Spec;
  readonly writer: Writer;
  readonly git: Git;
  readonly onPhase?: (phase: LivePhase, detail?: string) => void;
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
  readonly format?: (cwd: string, paths: readonly string[], signal: AbortSignal) => Promise<void>;
  readonly startVerifyMcp?: (options: VerifyMcpOptions) => Promise<VerifyMcpServer>;
  readonly createOracleServiceSession?: () => OracleServiceSession;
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
