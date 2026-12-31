import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errorCode } from '../platform.ts';
import {
  SemanticCorrection,
  type Accounting,
  type AgentAssignment,
  type AgentJob,
  type AgentResult,
  type AgentWorkflow,
  type HttpMcpServer,
  type Plan,
  type Revision,
  type Task,
  type Unit,
  type Usage,
} from '../contracts.ts';
import { sourceRetrieval } from '../knowledge/index.ts';
import { isLockfile, language } from '../languages/index.ts';
import {
  activeGuidanceFor,
  finishAttempt,
  setAttemptCommit,
  setAttemptModel,
  startAttempt,
  totalTokensUsed,
  type AttemptScope,
} from '../state/store.ts';
import { ReplanRequestedError, TokenBudgetExceededError, type StageContext, type UndoServices } from './services.ts';

export function toUnitRef(unit: Unit): NonNullable<AgentAssignment['unit']> {
  return {
    id: unit.id,
    root: unit.root,
    contract: unit.contract,
    packageName: unit.packageName,
    dependsOn: unit.dependsOn,
    ...(unit.sources?.length ? { sources: unit.sources } : {}),
    ...(unit.ranges?.length ? { ranges: unit.ranges } : {}),
    ...(unit.sourceLines !== undefined ? { sourceLines: unit.sourceLines } : {}),
  };
}

export function toTaskRef(task: Task): NonNullable<AgentAssignment['task']> {
  return {
    id: task.id,
    description: task.description,
    sources: task.sources,
    paths: task.paths,
    dependsOn: task.dependsOn,
    ranges: task.ranges,
  };
}

export function upstreamContractsFor(plan: Plan, unit: Unit) {
  return plan.units
    .filter(candidate => unit.dependsOn.includes(candidate.id))
    .map(candidate => ({ id: candidate.id, root: candidate.root, contract: candidate.contract }));
}

function sumOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}

function accumulateUsage(total: Usage, next: Usage): Usage {
  return {
    ...total,
    ...next,
    input: sumOptional(total.input, next.input),
    output: sumOptional(total.output, next.output),
    cacheRead: sumOptional(total.cacheRead, next.cacheRead),
    cacheWrite: sumOptional(total.cacheWrite, next.cacheWrite),
    cost: sumOptional(total.cost, next.cost),
  };
}

export async function dispatchAttempt(
  s: UndoServices,
  params: {
    readonly kind: AgentJob;
    readonly scope?: AttemptScope;
    readonly unitId?: string | null;
    readonly taskId?: string | null;
    readonly base: Revision;
    readonly cwd: string;
    readonly assignment: AgentAssignment;
    readonly priority?: number;
    readonly oracleLogDir?: string;
    readonly verifyMcp?: HttpMcpServer;
    readonly validate?: (output: AgentResult) => Promise<void> | void;
    readonly signal: AbortSignal;
  },
): Promise<{ readonly attemptId: number; readonly output: AgentResult }> {
  const { signal } = params;
  signal.throwIfAborted();
  const budget = s.spec.budgets.tokenBudget;
  if (budget !== undefined) {
    const used = totalTokensUsed(s.writer.db);
    if (used >= budget) throw new TokenBudgetExceededError(used, budget);
  }
  const attemptId = startAttempt(s.writer, {
    unitId: params.unitId ?? null,
    taskId: params.taskId ?? null,
    scope: params.scope,
    kind: params.kind,
    role: params.assignment.role,
    baseCommit: params.base.commit,
  });

  let totalUsage: Usage = {};
  const accounting: Accounting = {
    start(model, promptHash) {
      setAttemptModel(s.writer, attemptId, model, promptHash);
      return String(attemptId);
    },
    finish(_id, usage) {
      totalUsage = accumulateUsage(totalUsage, usage);
    },
  };

  let output: AgentResult;
  try {
    output = await s.scheduler.runSlot(
      () => s.dispatch(
        params.assignment,
        {
          cwd: params.cwd,
          sourceRoot: s.source?.root ?? s.spec.source.path,
          signal,
          retrieval: s.source ? sourceRetrieval(s.source) : undefined,
          verifyMcp: params.verifyMcp,
          oracleLogDir: params.oracleLogDir,
          validateResponse: params.validate,
        },
        accounting,
      ),
      { lane: 'work', weight: params.priority ?? 1, signal },
    );
    signal.throwIfAborted();
  } catch (error) {
    finishAttempt(s.writer, attemptId, {
      status: signal.aborted ? 'cancelled' : 'failed',
      diagnostics: error instanceof Error ? error.message : String(error),
      usage: totalUsage,
    });
    throw error;
  }
  finishAttempt(s.writer, attemptId, {
    status: output.status === 'pass' ? 'passed' : 'failed',
    summary: output.summary,
    findings: output.findings,
    usage: totalUsage,
  });
  if (output.replanReason && params.unitId) {
    throw new ReplanRequestedError(params.unitId, output.replanReason);
  }
  return { attemptId, output };
}

export function createSingleValidator<T>(
  validate: (candidate: AgentResult) => T | undefined,
): {
  readonly validate: (candidate: AgentResult) => void;
  readonly resolve: (output: AgentResult) => T | undefined;
} {
  let cached: { readonly candidate: AgentResult; readonly value: T | undefined } | undefined;
  return {
    validate(candidate) {
      try {
        cached = { candidate, value: validate(candidate) };
      } catch (error) {
        throw new SemanticCorrection(error instanceof Error ? error.message : String(error), candidate);
      }
    },
    resolve(output) {
      if (cached && cached.candidate === output) return cached.value;
      try {
        return validate(output);
      } catch (error) {
        throw new SemanticCorrection(error instanceof Error ? error.message : String(error), output);
      }
    },
  };
}

export class SemanticPlanExhaustedError extends Error {
  readonly detail: string;
  constructor(prefix: string, detail: string) {
    super(`${prefix}: ${detail}`);
    this.name = 'SemanticPlanExhaustedError';
    this.detail = detail;
  }
}

export async function retrySemanticPlan<T>(
  maxAttempts: number,
  failurePrefix: string,
  signal: AbortSignal,
  runAttempt: (
    attempt: number,
    previousError: string | undefined,
  ) => Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }>,
): Promise<T> {
  let lastError: string | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    try {
      const outcome = await runAttempt(attempt, lastError);
      if (outcome.ok) return outcome.value;
      lastError = outcome.error;
    } catch (error) {
      if (error instanceof SemanticCorrection) {
        lastError = error.message;
        continue;
      }
      throw error;
    }
  }
  throw new SemanticPlanExhaustedError(failurePrefix, lastError ?? 'exhausted attempts');
}

export function hasConflictMarkers(content: string): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    if (/^(?:<{7}|>{7})(?:\s|$)/.test(rawLine)) return true;
  }
  return false;
}

async function remainingConflictFiles(cwd: string, conflicts: readonly string[]): Promise<string[]> {
  const remaining: string[] = [];
  for (const file of conflicts) {
    let content: string | undefined;
    try {
      content = await readFile(join(cwd, file), 'utf8');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    if (content !== undefined && hasConflictMarkers(content)) {
      remaining.push(file);
    }
  }
  return remaining;
}

export async function resolveMergeConflict(
  s: UndoServices,
  params: {
    readonly base: Revision;
    readonly ours: Revision;
    readonly theirs: Revision;
    readonly conflictRevision: Revision;
    readonly conflicts: readonly string[];
    readonly unit?: Unit;
    readonly unitId?: string | null;
    readonly taskId?: string | null;
    readonly plan?: Plan;
    readonly message: string;
    readonly priority?: number;
    readonly signal: AbortSignal;
    readonly stage?: Pick<StageContext, 'git' | 'reconcile' | 'workflow' | 'unitAttemptScope' | 'finalAttemptScope' | 'excludeOracleGuidance'>;
  },
): Promise<Revision> {
  const git = params.stage?.git ?? s.git;
  const reconcile = params.stage ? params.stage.reconcile : s.reconcile;
  const workflow: AgentWorkflow = params.stage?.workflow ?? 'migration';
  const adapter = language(s.spec, s.spec.target.language);
  const lockfileOnly = Boolean(reconcile) && params.conflicts.every(file => isLockfile(adapter, file));
  if (lockfileOnly && reconcile) {
    return git.checkout(params.conflictRevision, async cwd => {
      await reconcile(cwd, params.signal);
      const { revision } = await git.commitWorktree(cwd, params.ours, params.message, {
        unitId: params.unitId ?? undefined,
        taskId: params.taskId ?? undefined,
        kind: 'conflict',
      });
      return revision;
    });
  }

  const incomingDiff = await git.diff(params.base, params.theirs, params.conflicts);
  const currentDiff = await git.diff(params.base, params.ours, params.conflicts);
  const guidance = activeGuidanceFor(
    s.writer.db,
    params.unitId ?? undefined,
    params.taskId ?? undefined,
    { excludeOracle: params.stage?.excludeOracleGuidance },
  );
  const attemptScope: AttemptScope = params.unitId
    ? (params.stage?.unitAttemptScope ?? 'unit')
    : (params.stage?.finalAttemptScope ?? 'finalization');
  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    params.signal.throwIfAborted();
    const resolved = await git.checkout(params.conflictRevision, async cwd => {
      const { attemptId, output } = await dispatchAttempt(s, {
        kind: 'conflict',
        scope: attemptScope,
        unitId: params.unitId,
        taskId: params.unitId ? params.taskId : null,
        base: params.conflictRevision,
        cwd,
        priority: params.priority,
        signal: params.signal,
        assignment: {
          ...(workflow === 'oracle' ? { workflow } : {}),
          role: 'worker',
          job: 'conflict',
          workId: `conflict:${params.message}`,
          attempt,
          architecture: params.plan?.architecture ?? '',
          unit: params.unit ? toUnitRef(params.unit) : undefined,
          scope: params.conflicts,
          guidance,
          targetDiff: `--- current (ours) ---\n${currentDiff}\n\n--- incoming (theirs) ---\n${incomingDiff}`,
          details: { conflictedFiles: params.conflicts },
          previousError: lastError,
        },
      });
      if (output.status !== 'pass') {
        return { ok: false as const, error: output.summary || 'Conflict resolution failed' };
      }
      const unresolved = await remainingConflictFiles(cwd, params.conflicts);
      if (unresolved.length) {
        return { ok: false as const, error: `Unresolved merge conflict markers remain in ${unresolved.join(', ')}` };
      }
      const { revision } = await git.commitWorktree(cwd, params.ours, params.message, {
        unitId: params.unitId ?? undefined,
        taskId: params.taskId ?? undefined,
        attemptId,
        kind: 'conflict',
      });
      if (revision.commit !== params.ours.commit) setAttemptCommit(s.writer, attemptId, revision.commit);
      return { ok: true as const, revision };
    });
    if (resolved.ok) return resolved.revision;
    lastError = resolved.error;
  }

  throw new Error(`Conflict resolution failed after ${maxAttempts} attempt(s): ${lastError ?? 'exhausted attempts'}`);
}

export async function mergeWithConflictRecovery(
  s: UndoServices,
  params: {
    readonly base: Revision;
    readonly ours: Revision;
    readonly theirs: Revision;
    readonly unit?: Unit;
    readonly unitId?: string | null;
    readonly taskId?: string | null;
    readonly attemptId?: number;
    readonly plan?: Plan;
    readonly message: string;
    readonly kind?: string;
    readonly priority?: number;
    readonly signal: AbortSignal;
    readonly stage?: Pick<StageContext, 'git' | 'reconcile' | 'workflow' | 'unitAttemptScope' | 'finalAttemptScope' | 'excludeOracleGuidance'>;
  },
): Promise<Revision> {
  const git = params.stage?.git ?? s.git;
  const merged = await git.merge(params.base, params.ours, params.theirs, params.message, {
    unitId: params.unitId ?? undefined,
    taskId: params.taskId ?? undefined,
    attemptId: params.attemptId,
    kind: params.kind,
  });
  if (!merged.conflicts.length) return merged.revision;
  return resolveMergeConflict(s, {
    ...params,
    conflictRevision: merged.revision,
    conflicts: merged.conflicts,
  });
}
