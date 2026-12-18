import { join } from 'node:path';
import { buildScipSharedTypeInventory } from '../../../analysis/index.js';
import { applyDeclarativeWiring } from '../../../languages/wiring.js';
import type { UnitTransition } from '../../../policy/unit.js';
import type { DeclarativeWiringDelta, TaskSpec } from '../../../spec/index.js';
import { runPreparedUnitChecks } from '../../../verification/workspace/prepare.js';
import { CandidateWorkspace, UnitLocalMergeQueue } from '../../../workspace/index.js';
import { runUnitTaskDag } from './ready-units.js';
import {
  acceptVerifiedTask,
  runAndMergeStepBLeaf,
  runTaskOnUnitBranch,
} from './task.js';
import {
  readUnitDependencyVersions,
  verifyAndRepairWipUnit,
  type UnitExecutionHandle,
} from './unit-lifecycle.js';
import { createSpineEvolutionCoalescer } from './unit-spine-evolution.js';

async function runWideUnitSpinePhase(handle: UnitExecutionHandle): Promise<void> {
  const {
    ctx, plan, unit, unitTasks, revisions, apiEvolution, unitApiBudget,
    workspacePackageNames, ensureUnitLease, onUnitRebased,
  } = handle;
  const sortedLeaves = [...unitTasks].sort((a, b) => a.id.localeCompare(b.id));
  const leafOwnershipLines = sortedLeaves.map((t) => {
    const paths = t.ownedPaths.length > 0 ? [...t.ownedPaths].sort() : [unit.targetPath];
    return `- \`${t.id}\`: ${paths.map((p) => `\`${p}\``).join(', ')} (source: ${t.sourceFiles.join(', ')})`;
  });
  const scipSharedTypes = buildScipSharedTypeInventory(ctx.sourceIndex?.graph, unit);
  const spineExtraSections: Record<string, string> = {
    'Wide-Unit Step B Leaf Ownership & Spine Visibility Contract': [
      'Planned Step B leaf tasks and their exclusive `ownedPaths`:',
      ...leafOwnershipLines,
      '',
      'Spine contract rules:',
      '1. **Package/unit-internal visibility**: Expose shared spine types, accessors, interfaces, and helper functions so Step B leaves in any planned `ownedPaths` subdirectory can access them.',
      ...(ctx.languagePack.promptHints?.spineVisibility ? [ctx.languagePack.promptHints.spineVisibility] : []),
      '2. **No path collisions with planned leaf files**: Do not create conflicting sibling or directory module structures or put stub handlers in a different directory than the planned leaf paths.',
      '3. **Minimal compiling spine**: Keep shared spine definitions minimal and compiling so Step B leaves can implement their owned modules concurrently.',
      '4. **Defer source-level dead-code hard-errors to Step C / Unit Gate**: Do NOT place source-level dead-code-as-error pragmas or attributes in the unit root during Step A, because Step B leaves implement unit-internal handlers whose callers are wired in Step C; the host Unit Gate lint enforces dead-code policy on the completed unit.',
    ].join('\n'),
    ...(scipSharedTypes ? { 'SCIP Intra-Unit Shared Types & Constants': scipSharedTypes.markdown } : {}),
  };
  const spineTask: TaskSpec = {
    id: `spine:${unit.id}`,
    unitId: unit.id,
    name: `JIT Unit Spine: ${unit.name}`,
    description: `Author internal state/dispatch spine for wide unit "${unit.id}" against live compiled upstream APIs so parallel leaf tasks can implement concurrently.`,
    ...(scipSharedTypes?.assignment ?? { sourceFiles: [], symbolNames: [] }),
    ownedPaths: [unit.targetPath],
    dependsOn: [],
    difficulty: 'high',
    estimatedLines: 200,
    acceptanceCriteria: [`Unit "${unit.id}" compiles cleanly with internal state/dispatch spine ready for leaf tasks`],
  };

  const spineLease = await ensureUnitLease();
  const spineRes = await runTaskOnUnitBranch({
    ctx,
    plan,
    unit,
    task: spineTask,
    worktreePath: spineLease.path,
    env: spineLease.env,
    cacheDir: spineLease.cacheDir,
    allowedWritePaths: [unit.targetPath],
    checkpointTreeOid: revisions.treeOid,
    apiEvolution,
    apiBudget: unitApiBudget,
    onUnitRebased,
    extraTaskSections: spineExtraSections,
    workspacePackageNames,
  });

  await acceptVerifiedTask(handle, 'spine', spineTask.id, spineRes);
}

export async function runWideUnitPhases(handle: UnitExecutionHandle, phases: readonly UnitTransition[]): Promise<void> {
  const {
    ctx, plan, unit, generation, effectiveMode, unitTasks, revisions,
    wiringOptions, apiEvolution, unitApiBudget, workspacePackageNames, workerPool,
    schedulePriorities, ensureBaseInitialized, releaseUnitLease, releaseUnitSlot,
    withTempUnitLease,
  } = handle;
  const policyEngine = ctx.migrationPolicy;

  // WIP recovery may still own a checkout and worker. Cadre admits each phase itself.
  await releaseUnitLease();
  releaseUnitSlot();

  let localQueuePromise: Promise<UnitLocalMergeQueue> | undefined;
  const ensureStepBQueue = (): Promise<UnitLocalMergeQueue> => {
    if (!localQueuePromise) {
      localQueuePromise = (async () => {
        await ensureBaseInitialized();
        return new UnitLocalMergeQueue({
          gitRepo: ctx.gitRepo,
          unitId: unit.id,
          unitTargetPath: unit.targetPath,
          initialCommit: revisions.commit ?? revisions.state.forkCommit,
          initialTreeOid: revisions.treeOid,
          initialForkCommit: revisions.state.forkCommit,
          initialForkTreeOid: revisions.state.forkTreeOid,
        });
      })();
    }
    return localQueuePromise;
  };

  const getPriorLeafWiringDeltas = (): readonly DeclarativeWiringDelta[] =>
    revisions.progress.wiringDeltas;

  let stepBRebaseChain: Promise<void> = Promise.resolve();
  const rebaseUnitStepB = (): Promise<{ readonly treeOid: string; readonly epoch: number }> => {
    const run = async (): Promise<{ readonly treeOid: string; readonly epoch: number }> => {
      const localQueue = await ensureStepBQueue();
      const preRebaseDeps = await readUnitDependencyVersions(ctx, unit);
      const liveTip = ctx.ledger.getHead();
      const liveTipTree = await ctx.gitRepo.getCommitTree(liveTip);
      const res = await localQueue.rebaseOntoFreshTip({
        newBaseCommit: liveTip,
        newBaseTreeOid: liveTipTree,
        onRebased: async ({ prevForkTreeOid, newBaseCommit, newBaseTreeOid, rebasedTreeOid }) => {
          const upstreamChangelogDiff = await ctx.gitRepo.diffTreesPatch(prevForkTreeOid, newBaseTreeOid);
          const health = await withTempUnitLease(newBaseCommit, 'rebase', (tempLease) =>
            verifyAndRepairWipUnit({
              ctx,
              unit,
              mode: effectiveMode,
              integrateDone: revisions.progress.integrateDone,
              worktreePath: tempLease.path,
              env: tempLease.env,
              cacheDir: tempLease.cacheDir,
              pureTreeOid: rebasedTreeOid,
              wiringDeltas: revisions.progress.wiringDeltas,
              wiringOptions,
              upstreamChangelogDiff,
            }),
          );
          const savedCommit = await revisions.rebase(
            health.treeOid,
            health.repaired ? `aamf: unit-wip ${unit.id} step-b rebase and repair` : `aamf: unit-wip ${unit.id} step-b rebase`,
            { forkCommit: newBaseCommit, forkTreeOid: newBaseTreeOid, dependencyVersions: preRebaseDeps },
          );
          return { treeOid: health.treeOid, commitOid: savedCommit };
        },
      });
      return { treeOid: res.treeOid, epoch: res.epoch };
    };
    const chained = stepBRebaseChain.then(run, run);
    stepBRebaseChain = chained.then(() => undefined, () => undefined);
    return chained;
  };

  let stepBSignal: AbortSignal | undefined;
  const shouldStopStepB = (): boolean =>
    policyEngine.unit.decideStepBDrain({
      hasFatalError: Boolean(stepBSignal?.aborted),
      signalAborted: Boolean(ctx.signal?.aborted),
    }) === 'stop-drain';

  const evolveLocalSpine = createSpineEvolutionCoalescer({
    ctx,
    unit,
    withWorktreeLease: async (fn) => {
      const localQueue = await ensureStepBQueue();
      return withTempUnitLease(localQueue.getTip().forkCommit, 'spine-evo', fn);
    },
    getLocalQueue: ensureStepBQueue,
    getWiringDeltas: getPriorLeafWiringDeltas,
    wiringOptions,
    persistWipCheckpoint: (treeOid, subject) => revisions.repair(treeOid, subject),
    shouldStop: shouldStopStepB,
  });

  const integrate = phases.includes('integrate');
  await runUnitTaskDag(phases.includes('leaves') ? unitTasks : [], async (task, signal) => {
    // Cadre stops the group on failure. Use that signal for cooperative drain, not to
    // cancel an already-running attempt or discard its verified result.
    stepBSignal ??= signal;
    const localQueue = await ensureStepBQueue();
    await runAndMergeStepBLeaf({
      ctx,
      plan,
      unit,
      task,
      generation,
      localQueue,
      apiEvolution,
      apiBudget: unitApiBudget,
      workspacePackageNames,
      getPriorLeafWiringDeltas,
      rebaseUnitStepB,
      evolveLocalSpine,
      shouldStop: shouldStopStepB,
      onPersistBaselineRepair: (treeOid) => revisions.repair(treeOid, `aamf: unit ${unit.id} shared baseline repair`),
      onPersistLeafMerge: (leafRes, nextTreeOid) =>
        acceptVerifiedTask(handle, 'task', task.id, leafRes, nextTreeOid),
    });
  }, {
    unitId: unit.id,
    signal: ctx.signal,
    completed: revisions.progress.tasks,
    admission: {
      workerPool,
      schedulePriorities,
      spine: phases.includes('spine') ? async () => {
        await runWideUnitSpinePhase(handle);
        await releaseUnitLease();
      } : undefined,
      integrate: integrate ? () => runWideUnitIntegratePhase(handle) : undefined,
    },
  });
}

async function runWideUnitIntegratePhase(handle: UnitExecutionHandle): Promise<void> {
  const {
    ctx, plan, unit, generation, effectiveZeroSpine, unitTasks, revisions,
    wiringOptions, apiEvolution, unitApiBudget, workspacePackageNames,
    ensureUnitLease, onUnitRebased,
  } = handle;
  const policy = ctx.migrationPolicy;
  const lease = await ensureUnitLease();

  let stepCPreWired = false;
  const { wiringDeltas, parallelTestRaceNotes } = revisions.progress;
  if (wiringDeltas.length > 0) {
    for (const delta of wiringDeltas) {
      await applyDeclarativeWiring(
        lease.path,
        delta,
        { added: [], modified: [], deleted: [] },
        ctx.languagePack,
        unit.targetPath,
        ctx.logger,
        wiringOptions,
      );
    }
    stepCPreWired = true;
  }
  if (ctx.languagePack.syncModuleTree) {
    const syncRes = await ctx.languagePack.syncModuleTree(join(lease.path, unit.targetPath), ctx.logger);
    if (syncRes.filesUpdated.length > 0) stepCPreWired = true;
  }
  const integrationTree = stepCPreWired
    ? await new CandidateWorkspace(ctx.gitRepo, lease.path, ctx.excludeMatcher).snapshot()
    : revisions.treeOid;

  const canSkipStepCLlm = policy.unit.skipWideIntegration({
    zeroSpine: effectiveZeroSpine,
    raceNotes: parallelTestRaceNotes,
    hasModuleSync: Boolean(ctx.languagePack.syncModuleTree),
    requiresExplicitBarrelIntegration: Boolean(ctx.languagePack.requiresExplicitBarrelIntegration),
  });
  if (canSkipStepCLlm) {
    const detStepC = await runPreparedUnitChecks(ctx, generation, { stage: 3, kind: 'unit', id: unit.id }, {
      unit,
      worktreePath: lease.path,
      treeOid: integrationTree,
      env: lease.env,
      cacheDir: lease.cacheDir,
      namePrefix: 'zero-spine-integrate',
      tier: 1,
    });
    if (detStepC.passed) {
      ctx.logger.info(
        `Stage 3 unit "${unit.id}" Zero-Spine deterministic Step C passed build/tests; skipping LLM integration pass`,
      );
      await revisions.accept(integrationTree, `aamf: unit ${unit.id} zero-spine deterministic integration`, {
        kind: 'integrate', taskId: `integrate:${unit.id}`,
      });
      return;
    }
  }

  const mergedDelta = await ctx.gitRepo.diffTrees(revisions.state.forkTreeOid, integrationTree);
  const integrateExtraSections: Record<string, string> =
    parallelTestRaceNotes.length > 0
      ? {
          'Deferred Cross-Module Parallel Test Races': [
            'One or more Step B leaf tasks encountered a cross-module parallel `task-test` race (passing serially with single-threaded execution and passing in leaf-scoped parallel execution, while failing under full parallel unit tests).',
            'Locate and serialize all unguarded process-global state mutations in this unit\'s tests so the full parallel suite passes reliably at Step C and Unit Gate:',
            ...(ctx.languagePack.promptHints?.testRaceRepair ? [ctx.languagePack.promptHints.testRaceRepair] : []),
            ...parallelTestRaceNotes.map((note) => `- ${note}`),
          ].join('\n'),
        }
      : {};
  integrateExtraSections['Merged Wide-Unit Changes'] = [
    `Against fork ${revisions.state.forkTreeOid}, current tree ${integrationTree}:`,
    ...mergedDelta.map(change => `- ${change.status} ${JSON.stringify(change.path)}`),
  ].join('\n');

  const integrateTask: TaskSpec = {
    id: `integrate:${unit.id}`,
    unitId: unit.id,
    name: `Final Unit Integration: ${unit.name}`,
    description: `Wire and clean up all internal seams across "${unit.targetPath}" after parallel leaf merges so the unit builds and passes all unit tests cohesively.`,
    sourceFiles: [],
    symbolNames: [],
    ownedPaths: [unit.targetPath],
    dependsOn: unitTasks.map((t) => t.id),
    difficulty: 'medium',
    estimatedLines: 150,
    acceptanceCriteria: [`All leaf modules in "${unit.id}" are wired and pass unit tests`],
  };
  const intRes = await runTaskOnUnitBranch({
    ctx,
    plan,
    unit,
    task: integrateTask,
    worktreePath: lease.path,
    env: lease.env,
    cacheDir: lease.cacheDir,
    allowedWritePaths: [unit.targetPath],
    checkpointTreeOid: integrationTree,
    apiEvolution,
    apiBudget: unitApiBudget,
    onUnitRebased,
    extraTaskSections: integrateExtraSections,
    workspacePackageNames,
  });

  await acceptVerifiedTask(handle, 'integrate', integrateTask.id, intRes);
}
