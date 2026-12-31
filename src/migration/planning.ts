import {
  type Plan,
  type Revision,
  type Source,
  type Unit,
} from '../contracts.ts';
import { validatePlan, validateUnitTaskPlan } from '../knowledge/index.ts';
import {
  activeGuidanceFor,
  getCheckpoint,
  getRun,
  listWorkIds,
  loadPlan,
  recordCheckpoint,
  savePlan,
  saveUnitTasks,
  TaskIdCollisionError,
  updateUnit,
} from '../state/store.ts';
import {
  createSingleValidator,
  dispatchAttempt,
  retrySemanticPlan,
  SemanticPlanExhaustedError,
  toUnitRef,
  upstreamContractsFor,
} from './dispatch.ts';
import { MigrationPausedError, type Services } from './services.ts';

export const INLINE_TASKS_MAX_FILES = 20;
export const INLINE_TASKS_MAX_LINES = 5_000;
const MAX_PROMPT_RESERVED_IDS = 200;
const MAX_SCOPED_TARGET_FILES = 500;

export async function listScopedTargetFiles(
  git: Services['git'],
  rev: Revision,
  unitRoot: string,
): Promise<string[]> {
  if (unitRoot === '.') {
    return (await git.listFiles(rev)).slice(0, MAX_SCOPED_TARGET_FILES);
  }
  const [rootFiles, unitFiles] = await Promise.all([
    git.listRootFiles(rev),
    git.listFiles(rev, unitRoot),
  ]);
  return [...new Set([...rootFiles, ...unitFiles])].slice(0, MAX_SCOPED_TARGET_FILES).sort();
}

export function canInlineTasks(source: Source): boolean {
  if (source.files.length > INLINE_TASKS_MAX_FILES) return false;
  let totalLines = 0;
  for (const count of source.lines.values()) totalLines += count;
  return totalLines <= INLINE_TASKS_MAX_LINES;
}

export async function planMigration(s: Services, signal: AbortSignal): Promise<void> {
  if (getCheckpoint(s.writer.db, 'plan') && loadPlan(s.writer.db)) return;
  s.onPhase?.('planning', 'Generating migration plan');
  const initCp = getCheckpoint(s.writer.db, 'init');
  if (!initCp) throw new Error('Planning requires init checkpoint');
  const base: Revision = { commit: initCp.commit, tree: initCp.tree };
  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;
  const validator = s.validatePlan ?? validatePlan;
  const inline = canInlineTasks(s.source);
  const sourceContext = JSON.stringify(s.source.communityGraph());
  const details: Record<string, unknown> = {
    canInlineTasks: inline,
    ...(inline ? { sourceFiles: s.source.files } : { totalFiles: s.source.files.length }),
    entryPoints: s.spec.source.entryPoints,
    maxUnitFiles: s.spec.planning.maxUnitFiles,
    maxUnitLines: s.spec.planning.maxUnitLines,
  };

  await retrySemanticPlan(maxAttempts, 'No valid plan produced', signal, async (attempt, previousError) => {
    const once = createSingleValidator(candidate =>
      candidate.status === 'pass' && candidate.plan
        ? validator(s.spec, s.source, candidate.plan)
        : undefined,
    );
    const { output } = await s.git.checkout(base, cwd => dispatchAttempt(s, {
      kind: 'plan',
      base,
      cwd,
      signal,
      assignment: {
        role: 'planner',
        job: 'plan',
        workId: 'plan',
        attempt,
        architecture: '',
        scope: [],
        guidance: activeGuidanceFor(s.writer.db),
        sourceContext,
        details,
        previousError,
      },
      validate: once.validate,
    }));

    if (output.status !== 'pass' || !output.plan) {
      return { ok: false, error: output.summary || 'Planner returned failed status' };
    }
    const finalPlan = once.resolve(output)!;
    savePlan(s.writer, finalPlan);
    await s.git.setRef(`${s.git.runPrefix}/checkpoints/plan`, base);
    recordCheckpoint(s.writer, { name: 'plan', stage: 1, revision: base });
    return { ok: true, value: undefined };
  });
}

export async function planUnit(
  s: Services,
  plan: Plan,
  unit: Unit,
  headRev: Revision,
  priority: number,
  signal: AbortSignal,
): Promise<Unit> {
  const ownedSources = unit.sources?.length ? unit.sources : [];
  const sourceContext = JSON.stringify(s.source.unitGraph(ownedSources, unit.ranges));
  const scopedTargetFiles = await listScopedTargetFiles(s.git, headRev, unit.root);
  const upstreamContracts = upstreamContractsFor(plan, unit);
  const guidance = activeGuidanceFor(s.writer.db, unit.id);
  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;
  const failurePrefix = `JIT task planning failed for unit ${unit.id}`;

  try {
    return await retrySemanticPlan(maxAttempts, failurePrefix, signal, async (attempt, previousError) => {
      const existingIds = listWorkIds(s.writer.db, unit.id);
      const currentPlan: Plan = {
        ...plan,
        skippedSources: [...(getRun(s.writer.db)?.skippedSources ?? plan.skippedSources)],
      };
      const once = createSingleValidator(candidate =>
        candidate.status === 'pass' && candidate.tasks
          ? validateUnitTaskPlan(
              s.spec,
              s.source,
              currentPlan,
              unit,
              { tasks: candidate.tasks, skippedSources: candidate.skippedSources },
              existingIds,
            )
          : undefined,
      );

      const { output } = await s.git.checkout(headRev, cwd => dispatchAttempt(s, {
        kind: 'plan-unit',
        unitId: unit.id,
        base: headRev,
        cwd,
        priority,
        signal,
        assignment: {
          role: 'planner',
          job: 'plan-unit',
          workId: `plan-unit:${unit.id}`,
          attempt,
          architecture: plan.architecture,
          unit: toUnitRef(unit),
          upstreamContracts,
          scope: [unit.root],
          guidance,
          sourceContext,
          details: {
            targetFiles: scopedTargetFiles,
            taskIdPrefixHint: `${unit.id}-`,
            ...(existingIds.size <= MAX_PROMPT_RESERVED_IDS
              ? { reservedTaskIds: [...existingIds].sort() }
              : { reservedTaskIdCount: existingIds.size }),
          },
          previousError,
        },
        validate: once.validate,
      }));

      if (output.status !== 'pass' || !output.tasks) {
        return { ok: false, error: output.summary || `Planner failed to decompose unit ${unit.id}` };
      }

      const resolved = once.resolve(output)!;
      signal.throwIfAborted();
      try {
        saveUnitTasks(s.writer, unit.id, resolved.tasks, resolved.skippedSources, resolved.remainingSourceLines);
      } catch (error) {
        if (error instanceof TaskIdCollisionError) {
          return { ok: false, error: error.message };
        }
        throw error;
      }

      return {
        ok: true,
        value: {
          ...unit,
          tasks: resolved.tasks,
          sources: resolved.remainingSources,
          sourceLines: resolved.remainingSourceLines,
        },
      };
    });
  } catch (error) {
    if (s.spec.budgets.onExhausted === 'pause' && error instanceof SemanticPlanExhaustedError) {
      updateUnit(s.writer, unit.id, { status: 'paused' });
      throw new MigrationPausedError('plan-unit', unit.id, maxAttempts, error.detail.slice(0, 500));
    }
    throw error;
  }
}
