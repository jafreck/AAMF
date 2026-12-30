import {
  inScope,
  SemanticCorrection,
  type Plan,
  type Revision,
  type SkippedSource,
  type Source,
  type Task,
  type Unit,
} from '../contracts.ts';
import { validatePlan, validateUnitTaskPlan } from '../knowledge/index.ts';
import {
  activeGuidanceFor,
  getCheckpoint,
  getRun,
  listTasks,
  listUnits,
  loadPlan,
  recordCheckpoint,
  savePlan,
  saveUnitTasks,
  TaskIdCollisionError,
  updateUnit,
} from '../state/store.ts';
import { dispatchAttempt, retrySemanticPlan, toUnitRef, upstreamContractsFor } from './dispatch.ts';
import { MigrationPausedError, type Services } from './services.ts';

export const INLINE_TASKS_MAX_FILES = 20;
export const INLINE_TASKS_MAX_LINES = 5_000;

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
  const communityGraph = s.source.communityGraph();
  const sourceContext = JSON.stringify(communityGraph);
  const details: Record<string, unknown> = {
    canInlineTasks: inline,
    ...(inline ? { sourceFiles: s.source.files } : { totalFiles: s.source.files.length }),
    entryPoints: s.spec.source.entryPoints,
    maxUnitFiles: s.spec.budgets.maxUnitFiles,
    maxUnitLines: s.spec.budgets.maxUnitLines,
  };

  await retrySemanticPlan(maxAttempts, 'No valid plan produced', signal, async (attempt, previousError) => {
    let validatedPlan: Plan | undefined;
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
      validate: candidate => {
        if (candidate.status !== 'pass' || !candidate.plan) return;
        try {
          validatedPlan = validator(s.spec, s.source, candidate.plan);
        } catch (error) {
          throw new SemanticCorrection(error instanceof Error ? error.message : String(error), candidate);
        }
      },
    }));

    if (output.status !== 'pass' || !output.plan) {
      return { ok: false, error: output.summary || 'Planner returned failed status' };
    }
    let finalPlan = validatedPlan;
    if (!finalPlan) {
      try {
        finalPlan = validator(s.spec, s.source, output.plan);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    savePlan(s.writer, finalPlan);
    await s.git.setRef(`${s.git.runPrefix}/checkpoints/plan`, base);
    recordCheckpoint(s.writer, { name: 'plan', stage: 1, revision: base });
    return { ok: true, value: undefined };
  });
}

function countRemainingUnitLines(
  source: Source,
  files: readonly string[],
  ranges: readonly { readonly path: string; readonly start: number; readonly end: number }[] | undefined,
): number {
  const byFile = new Map<string, Array<{ start: number; end: number }>>();
  for (const range of ranges ?? []) {
    const list = byFile.get(range.path) ?? [];
    list.push({ start: range.start, end: range.end });
    byFile.set(range.path, list);
  }
  let total = 0;
  for (const file of files) {
    const list = byFile.get(file);
    if (list?.length) {
      const sorted = [...list].sort((a, b) => a.start - b.start || a.end - b.end);
      let prevStart = sorted[0]!.start;
      let prevEnd = sorted[0]!.end;
      for (let i = 1; i < sorted.length; i++) {
        const cur = sorted[i]!;
        if (cur.start <= prevEnd + 1) prevEnd = Math.max(prevEnd, cur.end);
        else {
          total += prevEnd - prevStart + 1;
          prevStart = cur.start;
          prevEnd = cur.end;
        }
      }
      total += prevEnd - prevStart + 1;
    } else {
      total += source.lines.get(file) ?? 0;
    }
  }
  return total;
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
  const unitGraph = s.source.unitGraph(ownedSources, unit.ranges);
  const sourceContext = JSON.stringify(unitGraph);
  const allTargetFiles = await s.git.listFiles(headRev);
  const scopedTargetFiles = allTargetFiles.filter(
    file => inScope([unit.root], file) || !file.includes('/'),
  );
  const upstreamContracts = upstreamContractsFor(plan, unit);
  const guidance = activeGuidanceFor(s.writer.db, unit.id);
  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    const existingIds = new Set<string>([
      ...listUnits(s.writer.db).map(u => u.id),
      ...listTasks(s.writer.db).filter(t => t.unitId !== unit.id).map(t => t.id),
    ]);
    const currentSkipped = [...(getRun(s.writer.db)?.skippedSources ?? plan.skippedSources)];
    const currentPlan: Plan = { ...plan, skippedSources: currentSkipped };
    let validated: { readonly tasks: Task[]; readonly skippedSources: SkippedSource[] } | undefined;

    try {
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
            reservedTaskIds: [...existingIds].sort(),
          },
          previousError: lastError,
        },
        validate: candidate => {
          if (candidate.status !== 'pass' || !candidate.tasks) return;
          try {
            validated = validateUnitTaskPlan(
              s.spec,
              s.source,
              currentPlan,
              unit,
              { tasks: candidate.tasks, skippedSources: candidate.skippedSources },
              existingIds,
            );
          } catch (error) {
            throw new SemanticCorrection(error instanceof Error ? error.message : String(error), candidate);
          }
        },
      }));

      if (output.status !== 'pass' || !output.tasks) {
        lastError = output.summary || `Planner failed to decompose unit ${unit.id}`;
        continue;
      }

      let resolved = validated;
      if (!resolved) {
        try {
          resolved = validateUnitTaskPlan(
            s.spec,
            s.source,
            currentPlan,
            unit,
            { tasks: output.tasks, skippedSources: output.skippedSources },
            existingIds,
          );
        } catch (error) {
          throw new SemanticCorrection(error instanceof Error ? error.message : String(error), output);
        }
      }

      const newlySkipped = new Set(resolved.skippedSources.map(item => item.path));
      const remainingSources = ownedSources.filter(file => !newlySkipped.has(file));
      const remainingRanges = unit.ranges?.filter(range => !newlySkipped.has(range.path));
      const remainingSourceLines = countRemainingUnitLines(s.source, remainingSources, remainingRanges);

      await s.mainQueue.run(async () => {
        signal.throwIfAborted();
        saveUnitTasks(s.writer, unit.id, resolved.tasks, resolved.skippedSources, remainingSourceLines);
      }, signal);

      return {
        ...unit,
        tasks: resolved.tasks,
        sources: remainingSources,
        sourceLines: remainingSourceLines,
        ...(remainingRanges?.length ? { ranges: remainingRanges } : { ranges: undefined }),
      };
    } catch (error) {
      if (error instanceof SemanticCorrection || error instanceof TaskIdCollisionError) {
        lastError = error.message;
        continue;
      }
      throw error;
    }
  }

  const detail = (lastError ?? 'exhausted attempts').slice(0, 500);
  if (s.spec.budgets.onExhausted === 'pause') {
    updateUnit(s.writer, unit.id, { status: 'paused' });
    throw new MigrationPausedError('plan-unit', unit.id, maxAttempts, detail);
  }
  throw new Error(`JIT task planning failed for unit ${unit.id}: ${detail}`);
}
