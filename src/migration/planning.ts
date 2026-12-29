import { task, type GraphNode } from '@cadre-dev/framework/graph';
import {
  SemanticCorrection,
  type Plan,
  type Revision,
  type Unit,
} from '../contracts.ts';
import { DEFAULT_MAX_CLUSTERS } from '../knowledge/graph.ts';
import {
  validateAndSpliceSplit,
  validateUnitPartition,
  validateUnitTasks,
} from '../knowledge/plan.ts';
import {
  activeGuidanceFor,
  getCheckpoint,
  getUnit,
  loadPlan,
  promoteUnitToLeaf,
  recordCheckpoint,
  saveUnitPartition,
  saveUnitTasks,
  setRunStatus,
  spliceUnitSplit,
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

function isOversizedUnit(s: Services, unit: Unit): boolean {
  if (unit.atomicReason || unit.sources.length <= 1) return false;
  return unit.sources.length > s.spec.budgets.maxUnitFiles
    || unit.sourceLines > s.spec.budgets.maxUnitLines;
}

function transitiveAncestors(units: readonly Unit[]): Map<string, Set<string>> {
  const byId = new Map(units.map(unit => [unit.id, unit]));
  const memo = new Map<string, Set<string>>();
  function walk(id: string, visiting: Set<string>): Set<string> {
    const cached = memo.get(id);
    if (cached) return cached;
    const result = new Set<string>();
    if (visiting.has(id)) return result;
    visiting.add(id);
    const unit = byId.get(id);
    if (unit) {
      for (const dep of unit.dependsOn) {
        result.add(dep);
        for (const anc of walk(dep, visiting)) result.add(anc);
      }
    }
    visiting.delete(id);
    memo.set(id, result);
    return result;
  }
  for (const unit of units) walk(unit.id, new Set());
  return memo;
}

async function splitCoarseUnit(
  s: Services,
  parentId: string,
  base: Revision,
  depth: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const initialPlan = loadPlan(s.writer.db);
  const initialParent = initialPlan?.units.find(u => u.id === parentId);
  if (!initialPlan || !initialParent || initialParent.planState !== 'coarse') return;
  if (!isOversizedUnit(s, initialParent)) {
    promoteUnitToLeaf(s.writer, initialParent.id);
    return;
  }

  const subGraph = await s.source.clusterGraph({
    files: initialParent.sources,
    maxClusters: DEFAULT_MAX_CLUSTERS,
    maxInlineFiles: Math.max(s.spec.budgets.maxUnitFiles, DEFAULT_MAX_CLUSTERS),
  });
  const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;

  await retrySemanticPlan(maxAttempts, `No valid split produced for ${initialParent.id}`, signal, async (attempt, previousError) => {
    const currentPlan = loadPlan(s.writer.db) ?? initialPlan;
    const parent = currentPlan.units.find(u => u.id === parentId);
    if (!parent || parent.planState !== 'coarse') return { ok: true, value: undefined };
    const upstreamContracts = upstreamContractsFor(currentPlan, parent);
    const downstreamContracts = downstreamContractsFor(currentPlan, parent.id);
    const relevantBreaks = dependencyBreaksFor(currentPlan, parent.id);
    const guidance = activeGuidanceFor(s.writer.db, parent.id);

    const { output } = await s.git.checkout(base, cwd => dispatchAttempt(s, {
      kind: 'split-unit',
      unitId: parent.id,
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
          ...(parent.sourceRanges ? { parentSourceRanges: parent.sourceRanges } : {}),
          maxUnitFiles: s.spec.budgets.maxUnitFiles,
          maxUnitLines: s.spec.budgets.maxUnitLines,
          downstreamContracts,
          ...(relevantBreaks.length ? { dependencyBreaks: relevantBreaks } : {}),
          entryPoints: s.spec.source.entryPoints.filter(file => parent.sources.includes(file)),
          canInlineTasks: Boolean(subGraph.fileDeclarations),
        },
        previousError,
      },
      validate: async candidate => {
        if (candidate.status !== 'pass' || !candidate.unitSplit) return;
        try {
          const snapshot = loadPlan(s.writer.db) ?? currentPlan;
          const preview = await validateAndSpliceSplit(s.spec, s.source, snapshot, parent.id, candidate.unitSplit);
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
      const freshPlan = loadPlan(s.writer.db);
      if (!freshPlan) throw new Error('Missing plan while splicing unit split');
      let result: Awaited<ReturnType<typeof validateAndSpliceSplit>>;
      try {
        result = await validateAndSpliceSplit(s.spec, s.source, freshPlan, parent.id, split);
        if (s.validatePlan) await s.validatePlan(s.spec, s.source, result.nextPlan);
      } catch (error) {
        throw new SemanticCorrection(error instanceof Error ? error.message : String(error), output);
      }
      spliceUnitSplit(s.writer, {
        parentId: parent.id,
        children: result.children,
        rewiredDeps: result.rewiredDeps,
        skippedSources: result.nextPlan.skippedSources,
        skippedScopes: result.nextPlan.skippedScopes,
        skippedSymbols: result.nextPlan.skippedSymbols,
        dependencyBreaks: result.nextPlan.dependencyBreaks,
      });
    }, signal);
    return { ok: true, value: undefined };
  });
}

export async function planMigration(s: Services, signal: AbortSignal): Promise<void> {
  if (getCheckpoint(s.writer.db, 'plan') && loadPlan(s.writer.db)) return;
  const initCp = getCheckpoint(s.writer.db, 'init');
  if (!initCp) throw new Error('Planning requires init checkpoint');
  const base: Revision = { commit: initCp.commit, tree: initCp.tree };

  if (!loadPlan(s.writer.db)) {
    s.onPhase?.('planning', 'Partitioning codebase into architectural units');
    const clusterGraph = await s.source.clusterGraph({
      maxClusters: DEFAULT_MAX_CLUSTERS,
      maxInlineFiles: Math.max(s.spec.budgets.maxUnitFiles, DEFAULT_MAX_CLUSTERS),
    });
    const maxAttempts = 1 + s.spec.budgets.maxRepairAttempts;

    await retrySemanticPlan(maxAttempts, 'No valid architecture plan produced', signal, async (attempt, previousError) => {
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
            if (s.validatePlan) await s.validatePlan(s.spec, s.source, validated);
          } catch (error) {
            throw new SemanticCorrection(error instanceof Error ? error.message : String(error), candidate);
          }
        },
      }));

      if (output.status !== 'pass' || !output.architecturePlan) {
        return { ok: false, error: output.summary || 'Planner returned failed status' };
      }
      let validated = await validateUnitPartition(s.spec, s.source, output.architecturePlan);
      if (s.validatePlan) validated = await s.validatePlan(s.spec, s.source, validated);
      saveUnitPartition(s.writer, validated);
      return { ok: true, value: undefined };
    });
  }

  for (let depth = 1; depth <= s.spec.budgets.maxSplitDepth; depth++) {
    signal.throwIfAborted();
    const plan = loadPlan(s.writer.db);
    if (!plan) throw new Error('Missing plan during recursive unit splitting');
    const oversized: Unit[] = [];
    for (const unit of plan.units) {
      if (unit.planState !== 'coarse') continue;
      if (!isOversizedUnit(s, unit)) {
        promoteUnitToLeaf(s.writer, unit.id);
      } else {
        oversized.push(unit);
      }
    }
    if (!oversized.length) break;

    s.onPhase?.('planning', `Splitting ${oversized.length} oversized unit(s) (depth ${depth})`);
    const oversizedIds = new Set(oversized.map(u => u.id));
    const ancestors = transitiveAncestors(plan.units);
    const nodes: GraphNode<Services>[] = oversized.map(unit => task<Services>({
      id: unit.id,
      lane: 'unit',
      dependsOn: [...(ancestors.get(unit.id) ?? [])].filter(dep => oversizedIds.has(dep)).sort(),
      weight: Math.max(1, unit.sourceLines),
      run: ctx => splitCoarseUnit(s, unit.id, base, depth, ctx.signal),
    }));
    await runGraph(`split-depth-${depth}`, nodes, s, signal);
  }

  const finalPlan = loadPlan(s.writer.db);
  if (!finalPlan) throw new Error('Planning produced no plan');
  for (const unit of finalPlan.units) {
    if (unit.planState === 'coarse') promoteUnitToLeaf(s.writer, unit.id);
  }
  setRunStatus(s.writer, 'planned');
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
  const currentRecord = getUnit(s.writer.db, unit.id);
  if (currentRecord?.planState === 'planned') {
    const fresh = loadPlan(s.writer.db)?.units.find(u => u.id === unit.id);
    if (fresh) return fresh;
  }

  s.onPhase?.('planning', `Planning tasks for unit ${unit.id}`);
  const unitGraph = await s.source.unitGraph(unit.sources, unit.sourceRanges);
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
          ...(unit.sourceRanges ? { sourceRanges: unit.sourceRanges } : {}),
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
      saveUnitTasks(s.writer, {
        unitId: unit.id,
        tasks: validated.tasks,
        skippedSources: validated.skippedSources,
        skippedSymbols: validated.skippedSymbols,
      });
    }, signal);
    return { ok: true, value: undefined };
  });

  const updated = loadPlan(s.writer.db)?.units.find(u => u.id === unit.id);
  if (!updated) throw new Error(`Unit ${unit.id} missing after plan-unit`);
  return updated;
}
