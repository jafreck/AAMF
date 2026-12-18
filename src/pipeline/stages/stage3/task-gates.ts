import { join } from 'node:path';
import { applyUnitEditWiring, wireUnitCandidate } from '../../units/wiring.js';
import type { DeclarativeWiringOptions } from '../../../languages/wiring.js';
import {
  asTaskId,
  asTreeOid,
  type AuthoredDelta,
  type DeclarativeWiringDelta,
  type TreeOid,
} from '../../../spec/index.js';
import {
  bindGate,
  buildDiagnosticPack,
  deferUnverifiedSymbolCoverage,
  recordGateResultsToLedger,
  symbolCoverageGate,
  type BoundGateStep,
} from '../../../verification/index.js';
import { manifestPolicyGates, verificationService } from '../../../verification/workspace/gates.js';
import { prepareVerificationTree, runCandidateGates } from '../../../verification/workspace/prepare.js';
import { taskVerificationScope } from '../../../verification/workspace/ledger.js';
import { CandidateWorkspace, type TreeDiffEntry } from '../../../workspace/index.js';
import { authoredDeltaFromDiffs, overlayScopedDelta } from '../../../workspace/paths.js';
import { bestEffortObservability, requireWorkspaceRestore } from '../../../util/error-policy.js';
import { writeAttemptOutput, type RunTaskOnBranchInput, type TaskAttemptState, type TaskSourceContext } from './task-context.js';
import {
  diagnosticPaths,
  matchesBaselineFailure,
  probeFailedTaskTest,
  probeUnitBaseline,
  sanitizeStepBLeafWiringDelta,
} from './task-wiring.js';

export interface PreparedTaskCandidate {
  readonly candidate: CandidateWorkspace;
  readonly candidateTreeOid: TreeOid;
  readonly diffs: readonly TreeDiffEntry[];
  readonly authoredDelta: AuthoredDelta;
  readonly effectiveWiringDelta?: DeclarativeWiringDelta;
  readonly manifests: Awaited<ReturnType<CandidateWorkspace['readManifests']>>;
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
): Promise<PreparedTaskCandidate | undefined> {
  const { ctx, unit, task, worktreePath, allowedWritePaths } = input;
  if (sourceCtx.ownsFullUnit) {
    await applyUnitEditWiring(ctx, worktreePath, unit.targetPath, wiringDelta, wiringOptions);
    await ctx.languagePack.syncModuleTree?.(join(worktreePath, unit.targetPath), ctx.logger);
  }

  const candidate = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher);
  const { treeOid: candidateTreeOid, diffs, violation: pathViolation } = await candidate.snapshotScoped(
    unit.id, state.checkpointTreeOid, allowedWritePaths, ctx.languagePack, state.diagnosticPack?.findings,
  );
  if (pathViolation) {
    state.lastError = pathViolation;
    ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${state.effectiveMaxAttempts} path violation: ${pathViolation}`);
    await requireWorkspaceRestore(
      `task ${task.id} restore after path violation`,
      () => ctx.gitRepo.materializeTreeToDir(state.lastValidAttemptTreeOid ?? state.checkpointTreeOid, worktreePath),
      { worktreePath, logger: ctx.logger },
    );
    state.diagnosticPack = { attempt, reason: pathViolation };
    return undefined;
  }

  const authoredDelta = authoredDeltaFromDiffs(diffs);
  const effectiveWiringDelta = sourceCtx.ownsFullUnit
    ? wiringDelta
    : sanitizeStepBLeafWiringDelta({
        delta: wiringDelta,
        unitTargetPath: unit.targetPath,
        allowedWritePaths,
        existingFiles: new Set((await candidate.entries()).keys()),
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

  return { candidate, candidateTreeOid, diffs, authoredDelta, effectiveWiringDelta, manifests, unifiedDiff, unitPkg };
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
  readonly verificationTreeOid: string;
}) {
  const { input, sourceCtx, state, prepared, attempt, generation, wiringOptions,
    livePriorLeafWiringDeltas, tempLeafWiringApplied, verificationTreeOid } = params;
  const { ctx, unit, task, worktreePath, env, cacheDir, allowedWritePaths } = input;
  const checkout = { path: worktreePath, env, cacheDir };
  const { candidate, candidateTreeOid, unifiedDiff, unitPkg } = prepared;
  const manifests = candidate.wiredTreeOid === candidateTreeOid
    ? prepared.manifests : await candidate.readManifests(ctx.languagePack, 'wired');
  const policy = ctx.spec.policy;
  const verification = verificationService(ctx);
  let deferredParallelTestRaceNote: string | undefined;

  const steps: BoundGateStep[] = [
    ...manifestPolicyGates(ctx, candidateTreeOid, manifests, input.workspacePackageNames),
    bindGate(
      symbolCoverageGate,
      {
        treeOid: candidateTreeOid,
        assignedSymbols: task.symbolNames,
        waivers: policy.waivers,
        allowEmptyAssigned: task.symbolNames.length === 0,
      },
      { gateKind: 'static', snapshotOnly: true },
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

  const recordedScope = taskVerificationScope(ctx, unit.id, task.id);
  const run = (steps: readonly BoundGateStep[]) => runCandidateGates(ctx, generation, checkout,
    { ...recordedScope, treeOid: candidateTreeOid, verificationTreeOid }, steps);
  const summary = await run(steps);
  const allResults = summary.results.map(deferUnverifiedSymbolCoverage);

  const failedTestIdx = allResults.findIndex((r) => !r.passed && r.gateName === `task-test:${task.id}`);
  if (failedTestIdx >= 0 && test) {
    const probed = await probeFailedTaskTest(
      input, sourceCtx.ownsFullUnit, allResults[failedTestIdx]!, summary.failedResults, common, run,
    );
    allResults[failedTestIdx] = probed.result;
    deferredParallelTestRaceNote = probed.deferredParallelTestRaceNote;
    if (deferredParallelTestRaceNote && taskLint && !allResults.some((r) => r.gateName === `task-lint:${task.id}`)) {
      const lintSummary = await run([taskLint]);
      allResults.push(...lintSummary.results);
    }
  }

  let remainingFailedResults = allResults.filter((r) => !r.passed);
  const failDecision = ctx.migrationPolicy.task.decideDeterministicGateFailure({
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

  const probe = (key: string, step: BoundGateStep) => probeUnitBaseline(ctx, key, async () => {
    const treeOid = state.checkpointTreeOid;
    const baseline = await wireUnitCandidate(ctx, worktreePath, unit.targetPath, treeOid, livePriorLeafWiringDeltas, wiringOptions);
    const verificationTreeOid = await prepareVerificationTree(ctx, checkout, baseline.treeOid);
    const result = await runCandidateGates(ctx, generation, checkout, { ...recordedScope, treeOid, verificationTreeOid }, [step]);
    return result.results[0]!;
  });
  if (failDecision.shouldProbeBaselineLint) {
    const lintKey = `${unit.id}:lint:${state.checkpointTreeOid}:${JSON.stringify(livePriorLeafWiringDeltas)}:${ctx.cacheKey ?? ''}`;
    const lintProbe = await probe(lintKey, scopedTaskLint(`base-lint-probe:${task.id}`, false, asTreeOid(state.checkpointTreeOid))!);
    // The audit must see the exact prepared checkout attested by the task gates.
    await ctx.gitRepo.materializeTreeToDir(verificationTreeOid, worktreePath);
    if (
      !ctx.signal?.aborted
      && !lintProbe.evidence?.['timedOut']
      && matchesBaselineFailure(remainingFailedResults[0]!, lintProbe)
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
    return { kind: 'passed' as const, allResults, deferredParallelTestRaceNote };
  }

  if (failDecision.shouldProbeBaselineBuild) {
    const failedBuild = remainingFailedResults.find((r) => r.gateName === `task-build:${task.id}`);
    const probeGate = verification.command({
      ...common, kind: 'build', name: `base-wiring-probe:${task.id}`, treeOid: state.checkpointTreeOid,
    })!;
    const key = `${unit.id}:build:${state.checkpointTreeOid}:${JSON.stringify(livePriorLeafWiringDeltas)}:${probeGate.command}:${ctx.cacheKey ?? ''}`;
    const probeResult = await probe(key, probeGate);
    const probePaths = diagnosticPaths(probeResult);
    if (failedBuild && !probeResult.evidence?.['timedOut'] && matchesBaselineFailure(failedBuild, probeResult)) {
      if (input.onBaselineRepair) {
        const repaired = await input.onBaselineRepair(key, probeResult, probePaths);
        if (repaired && repaired !== state.checkpointTreeOid) {
          state.lastValidAttemptTreeOid = await overlayScopedDelta(
            ctx.gitRepo, state.checkpointTreeOid, candidateTreeOid, repaired, allowedWritePaths,
          );
          state.checkpointTreeOid = repaired;
          await ctx.gitRepo.materializeTreeToDir(state.lastValidAttemptTreeOid, worktreePath);
          const pack = buildDiagnosticPack(remainingFailedResults);
          state.baselineRepairDiagnostics = {
            attempt,
            reason: `The checkpoint was repaired after a pre-existing baseline build failure: ${pack.summary}`,
            commandOutput: pack.commandOutput,
            findings: pack.findings,
          };
          return { kind: 'baseline-repaired' as const };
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
      return { kind: 'baseline-failed' as const, error: new Error(probeError) };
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
    () => ctx.gitRepo.pinAttemptTree(ctx.ledger, task.id, candidateTreeOid),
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
  state.diagnosticPack = {
    attempt,
    reason: pack.summary,
    commandOutput: pack.commandOutput ?? pack.summary,
    findings: pack.findings,
  };
  return { kind: 'retry' as const };
}
