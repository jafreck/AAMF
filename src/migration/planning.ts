import { task, type GraphNode } from '@cadre-dev/framework/graph';
import {
  SemanticCorrection,
  type Plan,
  type Revision,
  type Unit,
} from '../contracts.ts';
import { DEFAULT_MAX_CLUSTERS } from '../knowledge/graph.ts';
import { validateAndSpliceSplit } from '../knowledge/plan-split.ts';
import {
  buildAncestorsMap,
  computeUnitSourceLines,
  isOversizedUnit,
  validateUnitPartition,
  validateUnitTasks,
} from '../knowledge/plan.ts';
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
  dependencyBreaksFor,
  dispatchAttempt,
  downstreamContractsFor,
  retrySemanticPlan,
  toUnitRef,
  upstreamContractsFor,
} from './dispatch.ts';
import { runGraph } from './graph.ts';
import type { Services } from './services.ts';

interface SplitSession {
  plan: Plan;
  readonly atomicUnitIds: Set<string>;
}

async function splitCoarseUnit(
  s: Services,
  session: SplitSession,
  parentId: string,
  base: Revision,
  depth: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const initialParent = session.plan.units.find(u => u.id === parentId);
  if (!initialParent || initialParent.tasks.length > 0) return;
  if (!isOversizedUnit(s.spec.budgets, initialParent, session.atomicUnitIds)) return;

  const subGraph = await s.source.clusterGraph({
    files: initialParent.sources,
    maxClusters: DEFAULT_MAX_CLUSTERS,
    maxInlineFiles: 0,
  });
  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;

  await retrySemanticPlan(maxAttempts, `No valid split produced for ${initialParent.id}`, signal, async (attempt, previousError) => {
    const currentPlan = session.plan;
    const parent = currentPlan.units.find(u => u.id === parentId);
    if (!parent || parent.tasks.length > 0) return { ok: true, value: undefined };
    const upstreamContracts = upstreamContractsFor(currentPlan, parent);
    const downstreamContracts = downstreamContractsFor(currentPlan, parent.id);
    const relevantBreaks = dependencyBreaksFor(currentPlan, parent.id);
    const guidance = activeGuidanceFor(s.writer.db, parent.id);

    const { output } = await s.git.checkout(base, cwd => dispatchAttempt(s, {
      kind: 'split-unit',
      scope: 'setup',
      unitId: null,
      base,
      cwd,
      signal,
      assignment: {
        role: 'planner',
        job: 'split-unit',
        workId: `split-unit:${parent.id}:d${depth}`,
        attempt,
        architecture: currentPlan.architecture,
        unit: toUnitRef(parent),
        upstreamContracts,
        scope: [parent.root],
        guidance,
        sourceContext: JSON.stringify(subGraph),
        details: {
          depth,
          parentFileCount: parent.sources.length,
          parentLines: parent.sourceLines,
          maxUnitFiles: s.spec.budgets.maxUnitFiles,
          maxUnitLines: s.spec.budgets.maxUnitLines,
          downstreamContracts,
          ...(relevantBreaks.length ? { dependencyBreaks: relevantBreaks } : {}),
          entryPoints: s.spec.source.entryPoints.filter(file => parent.sources.includes(file)),
        },
        previousError,
      },
      validate: async candidate => {
        if (candidate.status !== 'pass' || !candidate.unitSplit) return;
        try {
          const preview = await validateAndSpliceSplit(s.spec, s.source, session.plan, parent.id, candidate.unitSplit);
          if (s.validatePlan) await s.validatePlan(s.spec, s.source, preview.nextPlan);
        } catch (error) {
          throw new SemanticCorrection(error instanceof Error ? error.message : String(error), candidate);
        }
      },
    }));

    if (output.status !== 'pass' || !output.unitSplit) {
      return { ok: false, error: output.summary || `split-unit returned failed status for ${parent.id}` };
    }

    const split = output.unitSplit;
    await s.mainQueue.run(async () => {
      let result: Awaited<ReturnType<typeof validateAndSpliceSplit>>;
      try {
        result = await validateAndSpliceSplit(s.spec, s.source, session.plan, parent.id, split);
        if (s.validatePlan) {
          const validated = await s.validatePlan(s.spec, s.source, result.nextPlan);
          session.plan = validated;
        } else {
          session.plan = result.nextPlan;
        }
      } catch (error) {
        throw new SemanticCorrection(error instanceof Error ? error.message : String(error), output);
      }
      for (const atomicId of result.atomicUnitIds) session.atomicUnitIds.add(atomicId);
    }, signal);
    return { ok: true, value: undefined };
  });
}

export async function splitOversizedUnits(
  s: Services,
  initialPlan: Plan,
  base: Revision,
  signal: AbortSignal,
  initialAtomicIds: ReadonlySet<string> = new Set(),
): Promise<Plan> {
  const session: SplitSession = {
    plan: initialPlan,
    atomicUnitIds: new Set(initialAtomicIds),
  };
  for (let depth = 1; depth <= s.spec.budgets.maxSplitDepth; depth++) {
    signal.throwIfAborted();
    const oversized = session.plan.units.filter(
      unit => unit.tasks.length === 0 && isOversizedUnit(s.spec.budgets, unit, session.atomicUnitIds),
    );
    if (!oversized.length) break;

    s.onPhase?.('planning', `Splitting ${oversized.length} oversized unit(s) (depth ${depth})`);
    const oversizedIds = new Set(oversized.map(u => u.id));
    const ancestors = buildAncestorsMap(session.plan.units);
    const nodes: GraphNode<Services>[] = oversized.map(unit => task<Services>({
      id: unit.id,
      lane: 'unit',
      dependsOn: [...(ancestors.get(unit.id) ?? [])].filter(dep => oversizedIds.has(dep)).sort(),
      weight: Math.max(1, unit.sourceLines),
      run: ctx => splitCoarseUnit(s, session, unit.id, base, depth, ctx.signal),
    }));
    await runGraph(`split-depth-${depth}`, nodes, s, signal);
  }
  return session.plan;
}

export async function planMigration(s: Services, signal: AbortSignal): Promise<void> {
  if (getCheckpoint(s.writer.db, 'plan') && loadPlan(s.writer.db)) return;
  const initCp = getCheckpoint(s.writer.db, 'init');
  if (!initCp) throw new Error('Planning requires init checkpoint');
  const base: Revision = { commit: initCp.commit, tree: initCp.tree };

  s.onPhase?.('planning', 'Partitioning codebase into architectural units');
  const clusterGraph = await s.source.clusterGraph({
    maxClusters: DEFAULT_MAX_CLUSTERS,
    maxInlineFiles: Math.max(s.spec.budgets.maxUnitFiles, DEFAULT_MAX_CLUSTERS),
  });
  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;

  const partition = await retrySemanticPlan(maxAttempts, 'No valid architecture plan produced', signal, async (attempt, previousError) => {
    const { output } = await s.git.checkout(base, cwd => dispatchAttempt(s, {
      kind: 'plan',
      base,
      cwd,
      signal,
      assignment: {
        role: 'planner',
        job: 'plan-architecture',
        workId: 'plan-architecture',
        attempt,
        architecture: '',
        scope: [],
        guidance: activeGuidanceFor(s.writer.db),
        sourceContext: JSON.stringify(clusterGraph),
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
        if (candidate.status !== 'pass' || !candidate.architecturePlan) return;
        try {
          const validated = await validateUnitPartition(s.spec, s.source, candidate.architecturePlan);
          if (s.validatePlan) await s.validatePlan(s.spec, s.source, validated.plan);
        } catch (error) {
          throw new SemanticCorrection(error instanceof Error ? error.message : String(error), candidate);
        }
      },
    }));

    if (output.status !== 'pass' || !output.architecturePlan) {
      return { ok: false, error: output.summary || 'Planner returned failed status' };
    }
    const validated = await validateUnitPartition(s.spec, s.source, output.architecturePlan);
    const plan = s.validatePlan ? await s.validatePlan(s.spec, s.source, validated.plan) : validated.plan;
    return { ok: true, value: { plan, atomicUnitIds: validated.atomicUnitIds } };
  });

  const finalPlan = await splitOversizedUnits(s, partition.plan, base, signal, partition.atomicUnitIds);
  savePlan(s.writer, finalPlan);
  await s.git.setRef(`${s.git.runPrefix}/checkpoints/plan`, base);
  recordCheckpoint(s.writer, { name: 'plan', stage: 1, revision: base });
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
  const unitGraph = await s.source.unitGraph(unit.sources);
  const upstreamContracts = upstreamContractsFor(plan, unit);
  const downstreamContracts = downstreamContractsFor(plan, unit.id);
  const relevantBreaks = dependencyBreaksFor(plan, unit.id);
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
          unitSources: unit.sources,
          downstreamContracts,
          ...(relevantBreaks.length ? { dependencyBreaks: relevantBreaks } : {}),
          entryPoints: s.spec.source.entryPoints.filter(file => unit.sources.includes(file)),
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
      const remainingSources = latestUnit.sources.filter(file => !skippedSet.has(file));
      saveUnitTasks(s.writer, {
        unitId: unit.id,
        tasks: validated.tasks,
        skippedSources: validated.skippedSources,
        skippedSymbols: validated.skippedSymbols,
        sourceLines: computeUnitSourceLines(remainingSources, s.source.lines),
      });
    }, signal);
    return { ok: true, value: undefined };
  });

  const updated = loadPlan(s.writer.db)?.units.find(u => u.id === unit.id);
  if (!updated) throw new Error(`Unit ${unit.id} missing after plan-unit`);
  return updated;
}
