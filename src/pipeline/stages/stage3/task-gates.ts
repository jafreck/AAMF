import { join } from 'node:path';
import { UnitRepairEngine } from '../../units/repair.js';
import { applyTemporaryUnitWiring } from '../../units/wiring.js';
import { applyDeclarativeWiring, type DeclarativeWiringOptions } from '../../../languages/wiring.js';
import { getMigrationPolicy } from '../../../policy/index.js';
import {
  asTaskId,
  asTreeOid,
  resolvePolicySpec,
  type AuthoredDelta,
  type DeclarativeWiringDelta,
  type GateResult,
  type TreeOid,
} from '../../../spec/index.js';
import {
  GateRunner,
  bindGate,
  buildDiagnosticPack,
  recordGateResultsToLedger,
  stubAndFfiPolicyGate,
  symbolCoverageGate,
  type BoundGateStep,
} from '../../../verification/index.js';
import { manifestPolicyGates, verificationService, workspaceTreeGuard } from '../../../verification/workspace/gates.js';
import { prepareVerificationTree } from '../../../verification/workspace/prepare.js';
import { CandidateWorkspace, type TreeDiffEntry, type TreeEntry } from '../../../workspace/index.js';
import { authoredDeltaFromDiffs, overlayScopedDelta } from '../../../workspace/paths.js';
import { bestEffortObservability, requireWorkspaceRestore } from '../../../util/error-policy.js';
import { candidateTextReadOptions, withCandidateVerificationTree } from './shared.js';
import type { RunTaskOnBranchInput, TaskAttemptState, TaskSourceContext } from './task-context.js';
import {
  diagnosticPaths,
  probeFailedTaskTest,
  probeUnitBaseline,
  sanitizeStepBLeafWiringDelta,
} from './task-wiring.js';

export interface PreparedTaskCandidate {
  readonly candidate: CandidateWorkspace;
  readonly candidateTreeOid: TreeOid;
  readonly diffs: readonly TreeDiffEntry[];
  readonly authoredDelta: AuthoredDelta;
  readonly changedFiles: readonly { readonly path: string; readonly content: string }[];
  readonly candidateEntries?: ReadonlyMap<string, TreeEntry>;
  readonly effectiveWiringDelta?: DeclarativeWiringDelta;
  manifests: Awaited<ReturnType<CandidateWorkspace['readManifests']>>;
  readonly unifiedDiff: string;
  readonly unitPkg?: string;
}

export async function snapshotAndValidateTaskCandidate(
  input: RunTaskOnBranchInput,
  sourceCtx: TaskSourceContext,
  state: TaskAttemptState,
  attempt: number,
  wiringDelta: DeclarativeWiringDelta | undefined,
  wiringOptions: DeclarativeWiringOptions,
): Promise<{ readonly ok: true; readonly prepared: PreparedTaskCandidate } | { readonly ok: false }> {
  const { ctx, unit, task, worktreePath, allowedWritePaths } = input;
  if (sourceCtx.ownsFullUnit) {
    if (wiringDelta) {
      await applyDeclarativeWiring(
        worktreePath,
        wiringDelta,
        { added: [], modified: [], deleted: [] },
        ctx.languagePack,
        unit.targetPath,
        ctx.logger,
        wiringOptions,
      );
    }
    if (ctx.languagePack.syncModuleTree) {
      await ctx.languagePack.syncModuleTree(join(worktreePath, unit.targetPath), ctx.logger);
    }
  }

  const candidate = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher);
  const candidateTreeOid = await candidate.snapshot({
    baseTreeOid: state.checkpointTreeOid,
    manifestPack: ctx.languagePack,
    lockfiles: {
      ownedPaths: allowedWritePaths,
      expectedPaths: allowedWritePaths,
      findings: state.diagnosticPack?.findings,
    },
  });
  const diffs = await candidate.diff(state.checkpointTreeOid);

  const pathViolation = new UnitRepairEngine(ctx).validate(unit, diffs, allowedWritePaths);
  if (pathViolation) {
    state.lastError = pathViolation;
    ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts} path violation: ${pathViolation}`);
    await requireWorkspaceRestore(
      `task ${task.id} restore after path violation`,
      () => ctx.gitRepo.materializeTreeToDir(state.lastValidAttemptTreeOid ?? state.checkpointTreeOid, worktreePath),
      { worktreePath, logger: ctx.logger },
    );
    state.diagnosticPack = { attempt, reason: pathViolation };
    return { ok: false };
  }

  const authoredDelta = authoredDeltaFromDiffs(diffs);
  const changedPaths = [...authoredDelta.added, ...authoredDelta.modified];
  const changedFiles = (await Promise.all(changedPaths.map(async (path) => {
    const content = await candidate.read(path, 'pure', candidateTextReadOptions(ctx, path));
    return content === undefined ? [] : [{ path, content }];
  }))).flat();
  const candidateEntries = !sourceCtx.ownsFullUnit ? await candidate.entries() : undefined;
  const effectiveWiringDelta = sourceCtx.ownsFullUnit
    ? wiringDelta
    : sanitizeStepBLeafWiringDelta({
        delta: wiringDelta,
        unitTargetPath: unit.targetPath,
        allowedWritePaths,
        existingFiles: new Set(candidateEntries!.keys()),
        pack: ctx.languagePack,
        logger: ctx.logger,
        taskId: task.id,
      });
  const manifests = await candidate.readManifests(ctx.languagePack);
  const unifiedDiff = await candidate.diffPatch(state.checkpointTreeOid, allowedWritePaths, Number.MAX_SAFE_INTEGER);
  const unitPkg = await verificationService(ctx).resolvePackageName(
    unit,
    worktreePath,
    (p) => candidate.readUnitFile(unit.targetPath, p),
  );

  return {
    ok: true,
    prepared: {
      candidate,
      candidateTreeOid,
      diffs,
      authoredDelta,
      changedFiles,
      candidateEntries,
      effectiveWiringDelta,
      manifests,
      unifiedDiff,
      unitPkg,
    },
  };
}

export type TaskDeterministicGateOutcome =
  | {
      readonly kind: 'passed';
      readonly allResults: GateResult[];
      readonly verificationTreeOid: string;
      readonly deferredParallelTestRaceNote?: string;
    }
  | {
      readonly kind: 'baseline-repaired';
      readonly skipTempWiringRestore: true;
    }
  | {
      readonly kind: 'failed';
      readonly skipTempWiringRestore: boolean;
    };

async function runBaselineProbe(input: {
  readonly ctx: RunTaskOnBranchInput['ctx'];
  readonly generation: number;
  readonly recordedScope: ReturnType<typeof taskVerificationScope>;
  readonly worktreePath: string;
  readonly treeOid: string;
  readonly verificationTreeOid: string;
  readonly step: BoundGateStep;
}): Promise<GateResult> {
  const { ctx, generation, recordedScope, worktreePath, treeOid, verificationTreeOid, step } = input;
  const runner = new GateRunner({
    waivers: ctx.spec.policy.waivers,
    assertTreeUnchanged: workspaceTreeGuard(ctx, { path: worktreePath }, verificationTreeOid),
  });
  const summary = await runRecordedGateExecution(ctx, generation, { ...recordedScope, treeOid, verificationTreeOid },
    () => runner.runAll(treeOid, [withCandidateVerificationTree(step, verificationTreeOid)]));
  return summary.results[0]!;
}

export async function runTaskDeterministicGates(params: {
  readonly input: RunTaskOnBranchInput;
  readonly sourceCtx: TaskSourceContext;
  readonly state: TaskAttemptState;
  readonly prepared: PreparedTaskCandidate;
  readonly attempt: number;
  readonly generation: number;
  readonly wiringOptions: DeclarativeWiringOptions;
  readonly livePriorLeafWiringDeltas: readonly DeclarativeWiringDelta[];
  readonly tempLeafWiringApplied: boolean;
  readonly initialVerificationTreeOid: string;
  readonly applyCandidateTempWiring: () => ReturnType<typeof applyTemporaryUnitWiring>;
  readonly verification?: ReturnType<typeof verificationService>;
}): Promise<TaskDeterministicGateOutcome> {
  const {
    input,
    sourceCtx,
    state,
    prepared,
    attempt,
    generation,
    wiringOptions,
    livePriorLeafWiringDeltas,
    tempLeafWiringApplied,
    applyCandidateTempWiring,
  } = params;
  const { ctx, unit, task, worktreePath, env, cacheDir, allowedWritePaths } = input;
  const checkout = { path: worktreePath, env, cacheDir };
  const { candidate, candidateTreeOid, authoredDelta, changedFiles, manifests, unifiedDiff, unitPkg } = prepared;
  const policy = resolvePolicySpec(ctx.spec.policy);
  const policyEngine = getMigrationPolicy(ctx);
  const verification = params.verification ?? verificationService(ctx);
  const hasDeferredCycle = Boolean(task.deferredCycleDeps && task.deferredCycleDeps.length > 0);
  let verificationTreeOid = params.initialVerificationTreeOid;
  let deferredParallelTestRaceNote: string | undefined;

  const steps: BoundGateStep[] = [
    ...manifestPolicyGates(ctx, candidateTreeOid, manifests, input.workspacePackageNames),
    bindGate(
      stubAndFfiPolicyGate,
      {
        treeOid: candidateTreeOid,
        files: [...changedFiles],
        languagePack: ctx.languagePack,
        policy,
        allowTrackedStubs: hasDeferredCycle,
        ownedStubPaths: hasDeferredCycle ? [unit.targetPath] : undefined,
      },
      { gateKind: 'static' },
    ),
    bindGate(
      symbolCoverageGate,
      {
        treeOid: candidateTreeOid,
        assignedSymbols: task.symbolNames,
        mappedSymbols: new Set(task.symbolNames),
        waivers: policy.waivers,
        allowEmptyAssigned: task.symbolNames.length === 0,
      },
      { gateKind: 'static' },
    ),
  ];

  const scope = { kind: 'task', unit, taskId: task.id } as const;
  const common = { scope, tier: 1, treeOid: candidateTreeOid, worktreePath, env, cacheDir, packageName: unitPkg } as const;
  const build = verification.command({ ...common, kind: 'build', name: `task-build:${task.id}` });
  if (build) steps.push(build);
  const test = verification.command({ ...common, kind: 'test', name: `task-test:${task.id}` });
  if (test) steps.push(test);

  const scopedTaskLint = (name: string, strictDeadCode: boolean, treeOid = candidateTreeOid) => verification.command({
    ...common, kind: 'lint', name, requireUnitScope: true, strictDeadCode, treeOid,
  });
  const taskLint = scopedTaskLint(`task-lint:${task.id}`, task.id === `integrate:${unit.id}` && policy.strictDeadCodeLint);
  if (taskLint) steps.push(taskLint);

  const runner = new GateRunner({
    waivers: policy.waivers,
    assertTreeUnchanged: workspaceTreeGuard(ctx, { path: worktreePath }, verificationTreeOid),
  });
  const recordedScope = {
    ...taskVerificationScope(ctx, unit.id, task.id), treeOid: candidateTreeOid, verificationTreeOid,
  };
  const summary = await runRecordedGateExecution(ctx, generation, recordedScope,
    () => runner.runAll(candidateTreeOid, steps.map((step) => withCandidateVerificationTree(step, verificationTreeOid))));
  const allResults: GateResult[] = [...summary.results];

  const failedTestIdx = allResults.findIndex((r) => !r.passed && r.gateName === `task-test:${task.id}`);
  if (failedTestIdx >= 0 && test) {
    const probed = await probeFailedTaskTest({
      ctx,
      unit,
      task,
      allowedWritePaths,
      ownsFullUnit: sourceCtx.ownsFullUnit,
      failedResult: allResults[failedTestIdx]!,
      summaryFailedResults: summary.failedResults,
      candidateTreeOid,
      verificationTreeOid,
      runner,
      common,
    });
    allResults[failedTestIdx] = probed.result;
    deferredParallelTestRaceNote = probed.deferredParallelTestRaceNote;
    if (deferredParallelTestRaceNote && taskLint && !allResults.some((r) => r.gateName === `task-lint:${task.id}`)) {
      const lintSummary = await runRecordedGateExecution(ctx, generation, recordedScope, () => runner.runAll(candidateTreeOid, [
        withCandidateVerificationTree(taskLint, verificationTreeOid),
      ]));
      allResults.push(...lintSummary.results);
    }
  }

  let remainingFailedResults = allResults.filter((r) => !r.passed);
  const initialDecision = policyEngine.task.decideDeterministicGateFailure({
    taskId: task.id,
    ownsFullUnit: sourceCtx.ownsFullUnit,
    attempt,
    signalAborted: Boolean(ctx.signal?.aborted),
    hasTaskLint: Boolean(taskLint),
    hasTaskBuild: Boolean(build),
    remainingFailedResults,
    allowedWritePaths,
    hasPriorLeafWiringDeltas: livePriorLeafWiringDeltas.length > 0,
    tempLeafWiringApplied,
  });

  if (initialDecision.shouldProbeBaselineLint) {
    const lintKey = `${unit.id}:lint:${state.checkpointTreeOid}:${JSON.stringify(livePriorLeafWiringDeltas)}:${ctx.cacheKey ?? ''}`;
    const baseline = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher, state.checkpointTreeOid);
    const baselineWired = (await baseline.snapshotVerificationView(() => applyTemporaryUnitWiring({
      ctx, worktreePath, unitTargetPath: unit.targetPath, treeOid: state.checkpointTreeOid,
      wiringDeltas: livePriorLeafWiringDeltas, options: wiringOptions,
    }))).treeOid;
    const lintProbe = await probeUnitBaseline(ctx, lintKey, async () => runBaselineProbe({
      ctx, generation, recordedScope, treeOid: state.checkpointTreeOid,
      verificationTreeOid: await prepareVerificationTree(ctx, checkout, baselineWired), worktreePath,
      step: scopedTaskLint(`base-lint-probe:${task.id}`, false, asTreeOid(state.checkpointTreeOid))!,
    }));
    await candidate.restore();
    if (tempLeafWiringApplied) {
      verificationTreeOid = (await candidate.snapshotVerificationView(applyCandidateTempWiring)).treeOid;
    } else {
      verificationTreeOid = candidateTreeOid;
    }
    verificationTreeOid = await prepareVerificationTree(ctx, checkout, verificationTreeOid);
    const lintPaths = diagnosticPaths(remainingFailedResults[0]!);
    const baselineLintPaths = diagnosticPaths(lintProbe);
    if (
      !lintProbe.passed
      && !ctx.signal?.aborted
      && !lintProbe.evidence?.['timedOut']
      && (lintPaths.length === 0 || baselineLintPaths.length === 0 || lintPaths.some((path) => baselineLintPaths.includes(path)))
    ) {
      ctx.logger.info(
        `Step B leaf "${task.id}" deferred task-lint to Unit Gate due to pre-existing sibling/spine lint debt on base tree ${state.checkpointTreeOid.slice(0, 12)}`,
      );
      const lintIdx = allResults.findIndex((r) => r.gateName === `task-lint:${task.id}`);
      if (lintIdx >= 0) {
        allResults[lintIdx] = {
          ...allResults[lintIdx]!,
          passed: true,
          deferred: true,
          deferralReason: 'Pre-existing sibling/spine lint debt on base tree; deferred to Unit Gate',
          evidence: { ...allResults[lintIdx]!.evidence, baselineProbeReceiptId: lintProbe.gateReceiptId },
          findings: [],
        };
      }
      remainingFailedResults = allResults.filter((r) => !r.passed);
    }
  }

  if (remainingFailedResults.length === 0) {
    return {
      kind: 'passed',
      allResults,
      verificationTreeOid,
      ...(deferredParallelTestRaceNote !== undefined ? { deferredParallelTestRaceNote } : {}),
    };
  }

  const failDecision = policyEngine.task.decideDeterministicGateFailure({
    taskId: task.id,
    ownsFullUnit: sourceCtx.ownsFullUnit,
    attempt,
    signalAborted: Boolean(ctx.signal?.aborted),
    hasTaskLint: Boolean(taskLint),
    hasTaskBuild: Boolean(build),
    remainingFailedResults,
    allowedWritePaths,
    hasPriorLeafWiringDeltas: livePriorLeafWiringDeltas.length > 0,
    tempLeafWiringApplied,
  });

  if (failDecision.shouldProbeBaselineBuild) {
    const failedBuild = remainingFailedResults.find((r) => r.gateName === `task-build:${task.id}`);
    const failurePaths = failedBuild ? diagnosticPaths(failedBuild) : [];
    const probeGate = verification.command({
      ...common, kind: 'build', name: `base-wiring-probe:${task.id}`, treeOid: state.checkpointTreeOid,
    })!;
    const key = `${unit.id}:build:${state.checkpointTreeOid}:${JSON.stringify(livePriorLeafWiringDeltas)}:${probeGate.command}:${ctx.cacheKey ?? ''}`;
    const baseline = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher, state.checkpointTreeOid);
    const baselineWired = (await baseline.snapshotVerificationView(() => applyTemporaryUnitWiring({
      ctx, worktreePath, unitTargetPath: unit.targetPath, treeOid: state.checkpointTreeOid,
      wiringDeltas: livePriorLeafWiringDeltas, options: wiringOptions,
    }))).treeOid;
    const probeResult = await probeUnitBaseline(ctx, key, async () => runBaselineProbe({
      ctx, generation, recordedScope, treeOid: state.checkpointTreeOid,
      verificationTreeOid: await prepareVerificationTree(ctx, checkout, baselineWired), worktreePath,
      step: probeGate,
    }));
    const probePaths = diagnosticPaths(probeResult);
    if (
      !probeResult.passed
      && !probeResult.evidence?.['timedOut']
      && (failurePaths.length === 0 || probePaths.length === 0 || failurePaths.some((path) => probePaths.includes(path)))
    ) {
      if (input.onBaselineRepair && probePaths.length > 0) {
        const repaired = await input.onBaselineRepair(key, probeResult, probePaths);
        if (repaired && repaired !== state.checkpointTreeOid) {
          state.lastValidAttemptTreeOid = await overlayScopedDelta(
            ctx.gitRepo, state.checkpointTreeOid, candidateTreeOid, repaired, allowedWritePaths,
          );
          state.checkpointTreeOid = repaired;
          await ctx.gitRepo.materializeTreeToDir(state.lastValidAttemptTreeOid, worktreePath);
          state.priorAttemptFiles.splice(0, state.priorAttemptFiles.length, ...authoredDelta.added, ...authoredDelta.modified);
          return { kind: 'baseline-repaired', skipTempWiringRestore: true };
        }
      }
      const probeDiag = buildDiagnosticPack([probeResult]);
      const probeError =
        `Pre-existing host/prior-leaf wiring failure in unit "${unit.id}" (baseline build without leaf "${task.id}" failed on tree ${state.checkpointTreeOid.slice(0, 12)}): ${probeDiag.summary}`;
      await requireWorkspaceRestore(
        `task ${task.id} checkpoint restore after baseline probe failure`,
        () => ctx.gitRepo.materializeTreeToDir(state.checkpointTreeOid, worktreePath),
        { worktreePath, originalError: new Error(probeError), logger: ctx.logger },
      );
      ctx.logger.error(probeError);
      recordGateResultsToLedger(ctx, generation, recordedScope.kind, recordedScope.id, allResults);
      const err = new Error(probeError);
      (err as Error & { skipTempWiringRestore?: boolean }).skipTempWiringRestore = true;
      throw err;
    }
    await requireWorkspaceRestore(
      `task ${task.id} restore candidate tree after baseline probe`,
      () => ctx.gitRepo.materializeTreeToDir(candidateTreeOid, worktreePath),
      { worktreePath, logger: ctx.logger },
    );
  }

  recordGateResultsToLedger(ctx, generation, recordedScope.kind, recordedScope.id, allResults);
  const pack = buildDiagnosticPack(remainingFailedResults, { unifiedDiff });
  state.lastError = pack.summary;
  ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts} failed gates: ${pack.summary}`);
  state.lastFailureWasLocalized = failDecision.isLocalizedFailure;
  await bestEffortObservability(
    `pin attempt tree for task ${task.id}`,
    () => ctx.gitRepo.pinAttemptTree(task.id, candidateTreeOid),
    ctx.logger,
  );
  const attemptId = ctx.getActivity?.()?.attemptId;
  if (attemptId !== undefined) ctx.ledger.recordAttempt(generation, {
    attemptId,
    taskId: asTaskId(task.id),
    baseTreeOid: asTreeOid(state.checkpointTreeOid),
    authoredTree: candidateTreeOid,
    status: 'failed',
    diagnosticPath: await writeAttemptOutput(ctx, attemptId, pack.commandOutput),
    diagnostic: {
      reason: pack.summary,
      summary: pack.summary,
      failureKind: 'deterministic-gate',
      ownedPaths: task.ownedPaths,
      findings: pack.findings,
      ...(state.frozenTaskAuditQueue ? { frozenTaskAuditQueue: state.frozenTaskAuditQueue } : {}),
    },
  });
  state.lastValidAttemptTreeOid = candidateTreeOid;
  state.priorAttemptFiles.splice(0, state.priorAttemptFiles.length, ...authoredDelta.added, ...authoredDelta.modified);
  state.diagnosticPack = {
    attempt,
    reason: pack.summary,
    commandOutput: pack.commandOutput ?? pack.summary,
    findings: pack.findings,
  };
  return { kind: 'failed', skipTempWiringRestore: false };
}
import { runRecordedGateExecution, taskVerificationScope } from '../../../verification/workspace/ledger.js';
import { writeAttemptOutput } from './task-context.js';
