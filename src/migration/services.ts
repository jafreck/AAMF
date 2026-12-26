import type { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import type { CheckedDispatch, Revision, Source, Verify } from '../contracts.ts';
import type { validatePlan } from '../knowledge/index.ts';
import type { AgentContextCapability } from '../policy/context.ts';
import type { ExecutionStage } from '../policy/observations.ts';
import type { Spec } from '../spec.ts';
import type { Writer } from '../state/schema.ts';
import type { Git } from '../workspace/index.ts';
import type { CommitQueue, FileLockManager } from './locks.ts';

export interface Services {
  readonly spec: Spec;
  readonly writer: Writer;
  readonly git: Git;
  readonly source: Source;
  readonly baseline?: string;
  readonly verify: Verify;
  readonly format?: (cwd: string, paths: readonly string[], signal: AbortSignal) => Promise<void>;
  readonly reconcile?: (cwd: string, changedPaths: readonly string[], signal: AbortSignal) => Promise<readonly string[]>;
  readonly validatePlan?: typeof validatePlan;
  readonly contextService: AgentContextCapability;
  readonly dispatch: CheckedDispatch;
  readonly pool: PriorityWorkerPool;
  readonly locks: FileLockManager;
  readonly mainQueue: CommitQueue;
  readonly onStage?: (stage: ExecutionStage) => void;
}

export interface UnitBranch {
  current(): Revision;
  commit(
    base: Revision,
    delta: Revision,
    context: { unitId: string; taskId?: string; message: string },
    signal: AbortSignal,
  ): Promise<Revision>;
}

export class MigrationPausedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationPausedError';
  }
}

export class TaskBudgetPausedError extends MigrationPausedError {
  readonly unitId: string;
  readonly taskId: string;
  readonly attempts: number;
  readonly openFindingsCount: number;

  constructor(unitId: string, taskId: string, attempts: number, openFindingsCount: number, detail?: string) {
    super(`Task ${unitId}/${taskId} paused after ${attempts} audit failures (${openFindingsCount} open findings)${detail ? `: ${detail}` : ''}`);
    this.name = 'TaskBudgetPausedError';
    this.unitId = unitId;
    this.taskId = taskId;
    this.attempts = attempts;
    this.openFindingsCount = openFindingsCount;
  }
}

export class VerificationBudgetPausedError extends MigrationPausedError {
  readonly scope: string;
  readonly unitId: string | null;
  readonly rounds: number;
  readonly openFindingsCount: number;

  constructor(scope: string, unitId: string | null, rounds: number, openFindingsCount: number, detail?: string) {
    const label = unitId ? `${scope}:${unitId}` : scope;
    super(`Verification ${label} paused after ${rounds} repair rounds (${openFindingsCount} open findings)${detail ? `: ${detail}` : ''}`);
    this.name = 'VerificationBudgetPausedError';
    this.scope = scope;
    this.unitId = unitId;
    this.rounds = rounds;
    this.openFindingsCount = openFindingsCount;
  }
}

export class ParityBudgetPausedError extends MigrationPausedError {
  readonly scope: string;
  readonly unitId: string | null;
  readonly rounds: number;
  readonly openFindingsCount: number;

  constructor(scope: string, unitId: string | null, rounds: number, openFindingsCount: number, detail?: string) {
    const label = unitId ? `${scope}:${unitId}` : scope;
    super(`Parity audit ${label} paused after ${rounds} rounds (${openFindingsCount} open findings)${detail ? `: ${detail}` : ''}`);
    this.name = 'ParityBudgetPausedError';
    this.scope = scope;
    this.unitId = unitId;
    this.rounds = rounds;
    this.openFindingsCount = openFindingsCount;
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
  readonly unitId?: string;
  readonly limit: number;

  constructor(message: string, limit: number, unitId?: string) {
    super(message);
    this.name = 'ReplanBudgetExhaustedError';
    this.limit = limit;
    this.unitId = unitId;
  }
}
