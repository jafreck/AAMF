import { join } from 'node:path';
import { buildScipSharedTypeInventory } from '../../../analysis/index.js';
import { applyDeclarativeWiring } from '../../../languages/wiring.js';
import { getMigrationPolicy } from '../../../policy/index.js';
import type { DeclarativeWiringDelta, TaskSpec } from '../../../spec/index.js';
import { runRecordedGateExecution } from '../../../verification/workspace/ledger.js';
import { verificationService, workspaceTreeGuard } from '../../../verification/workspace/gates.js';
import { CandidateWorkspace, UnitLocalMergeQueue } from '../../../workspace/index.js';
import {
  StepBDrainStopError,
  finalizeVerifiedTask,
  runAndMergeStepBLeaf,
  runTaskOnUnitBranch,
} from './task.js';
import {
  backfillDependencyVersions,
  readUnitDependencyVersions,
  verifyAndRepairWipUnit,
  type UnitExecutionHandle,
} from './unit-lifecycle.js';
import { createSpineEvolutionCoalescer } from './unit-spine-evolution.js';

export async function runWideUnitSpinePhase(handle: UnitExecutionHandle): Promise<void> {
  const {
    ctx, plan, unit, generation, unitTasks, branch, state, apiEvolution, unitApiBudget,
    workspacePackageNames, schedulePriorities, acquireOrYieldUnitSlot, releaseUnitLease,
    ensureUnitLease, persistWipCheckpoint, onUnitRebased,
  } = handle;
  const sortedLeaves = [...unitTasks].sort((a, b) => a.id.localeCompare(b.id));
  const leafOwnershipLines = sortedLeaves.map((t) => {
    const paths = t.ownedPaths.length > 0 ? [...t.ownedPaths].sort() : [unit.targetPath];
    return `- \`${t.id}\`: ${paths.map((p) => `\`${p}\``).join(', ')}`;
  });
  const scipSharedTypes = buildScipSharedTypeInventory(ctx.sourceIndex?.graph, unit);
  const spineExtraSections: Record<string, string> = {
    'Wide-Unit Step B Leaf Ownership & Spine Visibility Contract': [
      'Planned Step B leaf tasks and their exclusive `ownedPaths`:',
      ...leafOwnershipLines,
      '',
      'Spine contract rules:',
      '1. **Package/unit-internal visibility**: Expose all shared spine types, state fields/accessors, traits/interfaces, and helper functions at package/crate-internal visibility (e.g., `pub(crate)` in Rust, exported in TypeScript/Python/Go) so Step B leaves located in ANY of the planned `ownedPaths` subdirectories can access them without visibility errors.',
      '2. **No path collisions with planned leaf files**: Do NOT pre-create conflicting sibling or directory module structures that collide with leaf `ownedPaths` (e.g., never create `<dir>/mod.rs` when a leaf owns `<dir>.rs`, and do not place stub handler implementations in a different directory than the planned leaf paths).',
      '3. **Minimal compiling spine**: Keep shared spine definitions minimal and compiling so Step B leaves can implement their owned modules concurrently.',
      '4. **Defer source-level dead-code hard-errors to Step C / Unit Gate**: Do NOT place source-level dead-code-as-error pragmas or attributes in the unit root during Step A, because Step B leaves implement unit-internal handlers whose callers are wired in Step C; the host Unit Gate lint enforces dead-code policy on the completed unit.',
    ].join('\n'),
    ...(scipSharedTypes ? { 'SCIP Intra-Unit Shared Types & Constants': scipSharedTypes } : {}),
  };
  const spineTask: TaskSpec = {
    id: `spine:${unit.id}`,
    unitId: unit.id,
    name: `JIT Unit Spine: ${unit.name}`,
    description: `Author internal state/dispatch spine for wide unit "${unit.id}" against live compiled upstream APIs so parallel leaf tasks can implement concurrently.`,
    sourceFiles: unit.sourceFiles.slice(0, 8),
    symbolNames: [],
    ownedPaths: [unit.targetPath],
    dependsOn: [],
    difficulty: 'high',
    estimatedLines: 200,
    acceptanceCriteria: [`Unit "${unit.id}" compiles cleanly with internal state/dispatch spine ready for leaf tasks`],
  };

  const spinePriority = schedulePriorities.getWideSpinePriority(unit.id);
  ctx.logger.debug(
    `Stage 3 scheduling wide-unit spine for "${unit.id}" (cpTail=${spinePriority.criticalPathTail}, serialSteps=${spinePriority.remainingSerialSteps})`,
  );
  await acquireOrYieldUnitSlot(spinePriority, releaseUnitLease);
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
    checkpointTreeOid: state.currentUnitTreeOid,
    apiEvolution,
    apiBudget: unitApiBudget,
    onUnitRebased,
    extraTaskSections: spineExtraSections,
    workspacePackageNames,
  });

  const candidateDischarged = new Set(branch.dischargedObligations);
  for (const obId of spineRes.dischargedObligationIds) candidateDischarged.add(obId);
  state.currentUnitCommit = await persistWipCheckpoint(
    spineRes.treeOid,
    `aamf: unit ${unit.id} jit-spine`,
    {
      spineDone: true,
      dischargedObligationIds: [...candidateDischarged],
    },
  );
  branch.setSpineDone(true);
  for (const obId of spineRes.dischargedObligationIds) branch.discharge(obId);
  state.currentUnitTreeOid = spineRes.treeOid;
  await finalizeVerifiedTask({
    ctx,
    generation,
    unitId: unit.id,
    taskId: spineTask.id,
    res: spineRes,
    checkpointTreeOid: state.currentUnitTreeOid,
  });
}

export async function runWideUnitLeavesPhase(handle: UnitExecutionHandle): Promise<void> {
  const {
    ctx, plan, unit, generation, effectiveMode, unitTasks, unitTaskIdSet, branch, state,
    wiringOptions, apiEvolution, unitApiBudget, workspacePackageNames, workerPool,
    schedulePriorities, ensureBaseInitialized, releaseUnitLease, releaseUnitSlot,
    withTempUnitLease, persistWipCheckpoint, refreshUpstreamLayer2Signatures,
  } = handle;
  const policyEngine = getMigrationPolicy(ctx);
  const completedTaskSet = branch.completedTaskIds;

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
          initialCommit: state.currentUnitCommit,
          initialTreeOid: state.currentUnitTreeOid,
          initialForkCommit: branch.forkCommit,
          initialForkTreeOid: branch.forkTreeOid,
        });
      })();
    }
    return localQueuePromise;
  };

  const getPriorLeafWiringDeltas = (): readonly DeclarativeWiringDelta[] =>
    branch.wiringEntries.map((entry) => entry.delta);

  let stepBRebaseChain: Promise<void> = Promise.resolve();
  const rebaseUnitStepB = (): Promise<{ readonly treeOid: string; readonly epoch: number }> => {
    const run = async (): Promise<{ readonly treeOid: string; readonly epoch: number }> => {
      const localQueue = await ensureStepBQueue();
      const preRebaseDeps = await readUnitDependencyVersions(ctx, unit, '');
      const liveTip = await ctx.gitRepo.getTipCommit();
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
              integrateDone: branch.integrateDone,
              worktreePath: tempLease.path,
              env: tempLease.env,
              cacheDir: tempLease.cacheDir,
              pureTreeOid: rebasedTreeOid,
              wiringEntries: branch.wiringEntries,
              wiringOptions,
              upstreamChangelogDiff,
            }),
          );
          const savedCommit = await persistWipCheckpoint(
            health.treeOid,
            health.repaired ? `aamf: unit-wip ${unit.id} step-b rebase and repair` : `aamf: unit-wip ${unit.id} step-b rebase`,
            { forkCommit: newBaseCommit, forkTreeOid: newBaseTreeOid },
          );
          branch.setForkCommit(newBaseCommit);
          branch.setForkTree(newBaseTreeOid);
          state.pinnedDependencyVersions = backfillDependencyVersions(preRebaseDeps, branch.forkCommit);
          await refreshUpstreamLayer2Signatures(health.treeOid);
          return { treeOid: health.treeOid, commitOid: savedCommit };
        },
      });
      return { treeOid: res.treeOid, epoch: res.epoch };
    };
    const chained = stepBRebaseChain.then(run, run);
    stepBRebaseChain = chained.then(() => undefined, () => undefined);
    return chained;
  };

  const intraRemainingDeps = new Map<string, Set<string>>();
  const intraDependents = new Map<string, TaskSpec[]>(unitTasks.map((t) => [t.id, []]));
  for (const task of unitTasks) {
    if (completedTaskSet.has(task.id)) continue;
    const pending = new Set<string>();
    for (const dep of new Set(task.dependsOn)) {
      if (!unitTaskIdSet.has(dep)) continue;
      intraDependents.get(dep)!.push(task);
      if (!completedTaskSet.has(dep)) pending.add(dep);
    }
    intraRemainingDeps.set(task.id, pending);
  }

  const activeLeafPromises = new Set<Promise<void>>();
  let stepBFatalError: unknown;
  const stepBQueueAbort = new AbortController();
  const stepBQueueSignal = ctx.signal
    ? AbortSignal.any([ctx.signal, stepBQueueAbort.signal])
    : stepBQueueAbort.signal;
  const recordStepBFatalError = (err: unknown): void => {
    if (stepBFatalError === undefined) {
      stepBFatalError = err;
      stepBQueueAbort.abort(new StepBDrainStopError());
    }
  };
  const shouldStopStepB = (): boolean =>
    policyEngine.unit.decideStepBDrain({
      hasFatalError: stepBFatalError !== undefined,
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
    getWiringEntries: () => branch.wiringEntries,
    wiringOptions,
    persistWipCheckpoint: (treeOid, subject) => persistWipCheckpoint(treeOid, subject),
    shouldStop: shouldStopStepB,
  });

  const submitStepBLeaf = (task: TaskSpec): void => {
    if (shouldStopStepB()) return;
    const leafPriority = schedulePriorities.getWideLeafPriority(unit.id, task.id);
    ctx.logger.debug(
      `Stage 3 scheduling wide-unit leaf "${task.id}" in unit "${unit.id}" (cpTail=${leafPriority.criticalPathTail}, serialSteps=${leafPriority.remainingSerialSteps})`,
    );
    const wrapped = workerPool
      .run(
        leafPriority,
        async () => {
          if (shouldStopStepB()) return;
          const localQueue = await ensureStepBQueue();
          try {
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
              onPersistBaselineRepair: (treeOid) => persistWipCheckpoint(treeOid, `aamf: unit ${unit.id} shared baseline repair`),
              onPersistLeafMerge: async (leafRes, nextTreeOid) => {
                const candidateCompleted = completedTaskSet.has(task.id)
                  ? [...completedTaskSet]
                  : [...completedTaskSet, task.id];
                const candidateWiring = leafRes.wiringDelta
                  ? [...branch.wiringEntries, { taskId: task.id, delta: leafRes.wiringDelta }]
                  : [...branch.wiringEntries];
                const candidateDischarged = new Set(branch.dischargedObligations);
                for (const obId of leafRes.dischargedObligationIds) candidateDischarged.add(obId);
                const candidateAuditedBlobs = leafRes.auditedFileBlobs
                  ? { ...branch.auditedFileBlobs, ...leafRes.auditedFileBlobs }
                  : { ...branch.auditedFileBlobs };
                const newRaceNote =
                  leafRes.deferredParallelTestRaceNote
                  && !branch.parallelTestRaceNotes.includes(leafRes.deferredParallelTestRaceNote)
                    ? leafRes.deferredParallelTestRaceNote
                    : undefined;

                const commitOid = await persistWipCheckpoint(
                  nextTreeOid,
                  `aamf: unit ${unit.id} leaf ${task.id}`,
                  {
                    completedTaskIds: candidateCompleted,
                    wiringDeltas: candidateWiring,
                    dischargedObligationIds: [...candidateDischarged],
                    auditedFileBlobs: candidateAuditedBlobs,
                    parallelTestRaceNotes: newRaceNote
                      ? [...branch.parallelTestRaceNotes, newRaceNote]
                      : branch.parallelTestRaceNotes,
                  },
                );

                branch.completeTask(task.id);
                if (leafRes.wiringDelta) branch.addWiring({ taskId: task.id, delta: leafRes.wiringDelta });
                for (const obId of leafRes.dischargedObligationIds) branch.discharge(obId);
                if (leafRes.auditedFileBlobs) branch.recordAuditedBlobs(leafRes.auditedFileBlobs);
                if (newRaceNote) branch.recordRaceNote(newRaceNote);
                return commitOid;
              },
            });
          } catch (err) {
            recordStepBFatalError(err);
            throw err;
          }
          if (!shouldStopStepB()) {
            for (const depTask of intraDependents.get(task.id) ?? []) {
              const pending = intraRemainingDeps.get(depTask.id);
              if (!pending) continue;
              pending.delete(task.id);
              if (pending.size === 0) submitStepBLeaf(depTask);
            }
          }
        },
        stepBQueueSignal,
      )
      .catch((err) => {
        if (
          err instanceof StepBDrainStopError
          || (stepBQueueAbort.signal.aborted && stepBFatalError !== undefined)
        ) {
          return;
        }
        recordStepBFatalError(err);
      })
      .finally(() => {
        activeLeafPromises.delete(wrapped);
      });
    activeLeafPromises.add(wrapped);
  };

  for (const task of unitTasks) {
    if (completedTaskSet.has(task.id)) continue;
    if ((intraRemainingDeps.get(task.id)?.size ?? 0) === 0) {
      submitStepBLeaf(task);
    }
  }
  while (activeLeafPromises.size > 0) {
    await Promise.all([...activeLeafPromises]);
  }
  if (stepBFatalError !== undefined) throw stepBFatalError;
  if (ctx.signal?.aborted) throw new Error(`Unit "${unit.id}" aborted during Step B`);

  if (localQueuePromise) {
    const mergedTip = (await localQueuePromise).getTip();
    branch.setForkCommit(mergedTip.forkCommit);
    branch.setForkTree(mergedTip.forkTreeOid);
    state.currentUnitCommit = mergedTip.commitOid;
    state.currentUnitTreeOid = mergedTip.treeOid;
  }
}

export async function runWideUnitIntegratePhase(handle: UnitExecutionHandle): Promise<void> {
  const {
    ctx, plan, unit, generation, effectiveZeroSpine, unitTasks, branch, state,
    wiringOptions, apiEvolution, unitApiBudget, workspacePackageNames,
    schedulePriorities, acquireOrYieldUnitSlot, releaseUnitLease, ensureUnitLease,
    persistWipCheckpoint, onUnitRebased,
  } = handle;
  const policy = getMigrationPolicy(ctx);
  const integratePriority = schedulePriorities.getWideIntegratePriority(unit.id);
  ctx.logger.debug(
    `Stage 3 scheduling wide-unit integration for "${unit.id}" (cpTail=${integratePriority.criticalPathTail}, serialSteps=${integratePriority.remainingSerialSteps})`,
  );
  await acquireOrYieldUnitSlot(integratePriority, releaseUnitLease);
  const lease = await ensureUnitLease();

  let stepCPreWired = false;
  if (branch.wiringEntries.length > 0) {
    for (const entry of branch.wiringEntries) {
      await applyDeclarativeWiring(
        lease.path,
        entry.delta,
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
  if (stepCPreWired) {
    state.currentUnitTreeOid = await new CandidateWorkspace(ctx.gitRepo, lease.path, ctx.excludeMatcher).snapshot();
  }

  const canSkipStepCLlm = policy.unit.skipWideIntegration({
    zeroSpine: effectiveZeroSpine,
    raceNotes: branch.parallelTestRaceNotes,
    hasModuleSync: Boolean(ctx.languagePack.syncModuleTree),
    requiresExplicitBarrelIntegration: Boolean(ctx.languagePack.requiresExplicitBarrelIntegration),
  });
  if (canSkipStepCLlm) {
    const detStepC = await runRecordedGateExecution(ctx, generation, { stage: 3, kind: 'unit', id: unit.id, treeOid: state.currentUnitTreeOid },
      () => verificationService(ctx).unit({
      ctx,
      unit,
      worktreePath: lease.path,
      treeOid: state.currentUnitTreeOid,
      env: lease.env,
      cacheDir: lease.cacheDir,
      namePrefix: 'zero-spine-integrate',
      assertTreeUnchanged: workspaceTreeGuard(ctx, lease, state.currentUnitTreeOid),
      tier: 1,
      }));
    if (detStepC.passed) {
      ctx.logger.info(
        `Stage 3 unit "${unit.id}" Zero-Spine deterministic Step C passed build/tests; skipping LLM integration pass`,
      );
      state.currentUnitCommit = await persistWipCheckpoint(
        state.currentUnitTreeOid,
        `aamf: unit ${unit.id} zero-spine deterministic integration`,
        { integrateDone: true },
      );
      branch.setIntegrateDone(true);
      return;
    }
  }

  const integrateExtraSections: Record<string, string> | undefined =
    branch.parallelTestRaceNotes.length > 0
      ? {
          'Deferred Cross-Module Parallel Test Races': [
            'One or more Step B leaf tasks encountered a cross-module parallel `task-test` race (passing serially with single-threaded execution and passing in leaf-scoped parallel execution, while failing under full parallel unit tests).',
            'Locate and serialize all unguarded process-global state mutations in this unit\'s tests (including `src/lib.rs` / spine tests and sibling leaf tests, e.g. via a shared `Mutex` test guard) so full parallel unit tests pass reliably at Step C and Unit Gate:',
            ...branch.parallelTestRaceNotes.map((note) => `- ${note}`),
          ].join('\n'),
        }
      : undefined;

  const integrateTask: TaskSpec = {
    id: `integrate:${unit.id}`,
    unitId: unit.id,
    name: `Final Unit Integration: ${unit.name}`,
    description: `Wire and clean up all internal seams across "${unit.targetPath}" after parallel leaf merges so the unit builds and passes all unit tests cohesively.`,
    sourceFiles: unit.sourceFiles.slice(0, 8),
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
    checkpointTreeOid: state.currentUnitTreeOid,
    apiEvolution,
    apiBudget: unitApiBudget,
    onUnitRebased,
    ...(integrateExtraSections ? { extraTaskSections: integrateExtraSections } : {}),
    workspacePackageNames,
  });

  const candidateDischarged = new Set(branch.dischargedObligations);
  for (const obId of intRes.dischargedObligationIds) candidateDischarged.add(obId);
  state.currentUnitCommit = await persistWipCheckpoint(
    intRes.treeOid,
    `aamf: unit ${unit.id} final-integration`,
    {
      integrateDone: true,
      dischargedObligationIds: [...candidateDischarged],
    },
  );
  branch.setIntegrateDone(true);
  for (const obId of intRes.dischargedObligationIds) branch.discharge(obId);
  state.currentUnitTreeOid = intRes.treeOid;
  await finalizeVerifiedTask({
    ctx,
    generation,
    unitId: unit.id,
    taskId: integrateTask.id,
    res: intRes,
    checkpointTreeOid: state.currentUnitTreeOid,
  });
}
