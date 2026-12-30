import {
  SemanticCorrection,
  type Plan,
  type Revision,
  type Unit,
} from '../contracts.ts';
import { DEFAULT_MAX_CLUSTERS } from '../knowledge/graph.ts';
import { validatePlan } from '../knowledge/index.ts';
import { computeUnitSourceLines, validateUnitTasks } from '../knowledge/plan.ts';
import {
  activeGuidanceFor,
  getCheckpoint,
  listTasks,
  loadPlan,
  recordCheckpoint,
  savePlan,
  saveUnitTasks,
} from '../state/store.ts';
import {
  dispatchAttempt,
  downstreamContractsFor,
  retrySemanticPlan,
  toUnitRef,
  upstreamContractsFor,
} from './dispatch.ts';
import type { Services } from './services.ts';

export async function planMigration(s: Services, signal: AbortSignal): Promise<void> {
  if (getCheckpoint(s.writer.db, 'plan') && loadPlan(s.writer.db)) return;
  s.onPhase?.('planning', 'Generating migration plan');
  const initCp = getCheckpoint(s.writer.db, 'init');
  if (!initCp) throw new Error('Planning requires init checkpoint');
  const base: Revision = { commit: initCp.commit, tree: initCp.tree };
  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;
  const validator = s.validatePlan ?? validatePlan;

  const clusterGraph = await s.source.clusterGraph({
    maxClusters: DEFAULT_MAX_CLUSTERS,
    maxInlineFiles: Math.max(s.spec.budgets.maxUnitFiles, DEFAULT_MAX_CLUSTERS),
  });
  const sourceContext = JSON.stringify(clusterGraph);

  await retrySemanticPlan(maxAttempts, 'No valid plan produced', signal, async (attempt, previousError) => {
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
        details: {
          totalFiles: s.source.files.length,
          entryPoints: s.spec.source.entryPoints,
          maxUnitFiles: s.spec.budgets.maxUnitFiles,
          maxUnitLines: s.spec.budgets.maxUnitLines,
          canInlineTasks: Boolean(clusterGraph.fileDeclarations),
        },
        previousError,
      },
      validate: async candidate => {
        if (candidate.status !== 'pass' || !candidate.plan) return;
        try {
          await validator(s.spec, s.source, candidate.plan);
        } catch (error) {
          throw new SemanticCorrection(error instanceof Error ? error.message : String(error), candidate);
        }
      },
    }));

    if (output.status !== 'pass' || !output.plan) {
      return { ok: false, error: output.summary || 'Planner returned failed status' };
    }
    const validated = await validator(s.spec, s.source, output.plan);
    savePlan(s.writer, validated);
    await s.git.setRef(`${s.git.runPrefix}/checkpoints/plan`, base);
    recordCheckpoint(s.writer, { name: 'plan', stage: 1, revision: base });
    return { ok: true, value: undefined };
  });
}

export async function planUnitTasks(
  s: Services,
  plan: Plan,
  unit: Unit,
  forkBase: Revision,
  priority: number,
  signal: AbortSignal,
): Promise<Unit> {
  signal.throwIfAborted();
  if (listTasks(s.writer.db, unit.id).length > 0) {
    const fresh = loadPlan(s.writer.db)?.units.find(u => u.id === unit.id);
    if (fresh) return fresh;
  }

  s.onPhase?.('planning', `Planning tasks for unit ${unit.id}`);
  const unitSources = unit.sources ?? [];
  const unitGraph = await s.source.unitGraph(unitSources);
  const upstreamContracts = upstreamContractsFor(plan, unit);
  const downstreamContracts = downstreamContractsFor(plan, unit.id);
  const guidance = activeGuidanceFor(s.writer.db, unit.id);
  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;

  await retrySemanticPlan(maxAttempts, `No valid task plan produced for ${unit.id}`, signal, async (attempt, previousError) => {
    const { output } = await s.git.checkout(forkBase, cwd => dispatchAttempt(s, {
      kind: 'plan-unit',
      unitId: unit.id,
      base: forkBase,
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
        sourceContext: JSON.stringify(unitGraph),
        details: {
          unitSources,
          downstreamContracts,
          entryPoints: s.spec.source.entryPoints.filter(file => unitSources.includes(file)),
        },
        previousError,
      },
      validate: async candidate => {
        if (candidate.status !== 'pass' || !candidate.unitTaskPlan) return;
        try {
          const latestPlan = loadPlan(s.writer.db) ?? plan;
          const latestUnit = latestPlan.units.find(u => u.id === unit.id) ?? unit;
          await validateUnitTasks(s.spec, s.source, latestPlan, latestUnit, candidate.unitTaskPlan);
        } catch (error) {
          throw new SemanticCorrection(error instanceof Error ? error.message : String(error), candidate);
        }
      },
    }));

    if (output.status !== 'pass' || !output.unitTaskPlan) {
      return { ok: false, error: output.summary || `plan-unit returned failed status for ${unit.id}` };
    }
    const candidatePlan = output.unitTaskPlan;
    await s.mainQueue.run(async () => {
      const latestPlan = loadPlan(s.writer.db) ?? plan;
      const latestUnit = latestPlan.units.find(u => u.id === unit.id) ?? unit;
      let validated: Awaited<ReturnType<typeof validateUnitTasks>>;
      try {
        validated = await validateUnitTasks(s.spec, s.source, latestPlan, latestUnit, candidatePlan);
      } catch (error) {
        throw new SemanticCorrection(error instanceof Error ? error.message : String(error), output);
      }
      const skippedSet = new Set(validated.skippedSources.map(item => item.path));
      const remainingSources = (latestUnit.sources ?? []).filter(file => !skippedSet.has(file));
      saveUnitTasks(s.writer, {
        unitId: unit.id,
        tasks: validated.tasks,
        skippedSources: validated.skippedSources,
        sourceLines: computeUnitSourceLines(remainingSources, s.source.lines),
      });
    }, signal);
    return { ok: true, value: undefined };
  });

  const updated = loadPlan(s.writer.db)?.units.find(u => u.id === unit.id);
  if (!updated) throw new Error(`Unit ${unit.id} missing after plan-unit`);
  return updated;
}
