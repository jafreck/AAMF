import { runWithSpan } from '../../runtime/context.js';
import { UnitRepairEngine } from '../../units/repair.js';
import { normalizeSourcePath } from '../../../analysis/index.js';
import { asTreeOid, type EvidenceClass, type GateFinding, type GateResult, type ReceiptUnitMetadata, type UnitCertificate } from '../../../spec/index.js';
import { buildDiagnosticPack } from '../../../verification/index.js';
import {
  CandidateWorkspace,
  authoredCandidate,
  certifyCandidate,
  isSemanticAuditGate,
  type UnitRebaseVerifyContext,
  type UnitRebaseVerifyResult,
} from '../../../workspace/index.js';
import { bestEffortCleanup, bestEffortObservability } from '../../../util/error-policy.js';
import { runUnitDeterministicGates } from './certification.js';
import { deferredTaskAuditPaths, uncoveredDeferredAuditPaths } from './deferred-audit.js';
import { prepareVerificationTree, verificationLockfileCommand } from '../../../verification/workspace/prepare.js';
import {
  computeProfileFingerprint,
  readUnitDependencyVersions,
  type UnitExecutionHandle,
} from './unit-lifecycle.js';

export interface PublishableUnitGateOutcome {
  readonly certStatus: 'certified' | 'provisional';
  readonly evidenceClass: EvidenceClass;
  readonly treeOid: string;
  readonly checks: readonly GateResult[];
  readonly openAuditDebt: readonly GateFinding[];
}

export async function publishCertifiedUnit(
  handle: UnitExecutionHandle,
  gateOutcome: PublishableUnitGateOutcome,
): Promise<UnitCertificate> {
  const {
    ctx, plan, unit, generation, runPlanHash, branch, state,
    workspacePackageNames, safeCuts, cutCounter, getUnitLease,
  } = handle;
  const unitVersion = await ctx.gitRepo.nextUnitVersion(unit.id, ctx.ledger.getUnit(unit.id)?.unitVersion);
  const profileFingerprint = computeProfileFingerprint(ctx);
  const prereqContracts: Record<string, string> = {};
  for (const depId of unit.dependsOn) {
    const depRow = ctx.ledger.getUnit(depId);
    if (depRow?.certTree) prereqContracts[depId] = depRow.certTree;
  }

  const pureTreeOid = asTreeOid(state.currentUnitTreeOid);
  const deferredPaths = gateOutcome.certStatus === 'certified' ? deferredTaskAuditPaths(ctx, unit.id) : new Set<string>();
  const checkDeferredCoverage = async (treeOid: string): Promise<string | undefined> => {
    if (deferredPaths.size === 0) return undefined;
    const entries = await ctx.gitRepo.readTreeEntries(treeOid);
    const uncovered = uncoveredDeferredAuditPaths(generation, deferredPaths, entries, gateOutcome.checks);
    return uncovered.length > 0 ? `Publication tree ${treeOid} lacks current deferred-task coverage for: ${uncovered.join(', ')}` : undefined;
  };
  const unitSourceSet = new Set(unit.sourceFiles.map((f) => normalizeSourcePath(f)));
  const certifiableGates = gateOutcome.checks.filter(
    (g) => !isSemanticAuditGate(g) || g.treeOid === pureTreeOid,
  );
  const historicalAuditGates = gateOutcome.checks.filter(
    (g) => isSemanticAuditGate(g) && g.treeOid !== pureTreeOid,
  );
  const verifiedCandidate = certifyCandidate(
    authoredCandidate(pureTreeOid),
    certifiableGates,
    { allowProvisionalAuditDebt: gateOutcome.certStatus === 'provisional' },
  );

  const publish = await runWithSpan(
    ctx,
    {
      stage: 3,
      kind: 'unit-publish',
      unitId: unit.id,
      label: `Unit publish: ${unit.id}`,
    },
    () =>
      ctx.mergeQueue.submitVerifiedCandidate({
        generation,
        planHash: runPlanHash,
        kind: 'unit-publish',
        unitId: unit.id,
        unitVersion,
        baseCommit: branch.forkCommit,
        candidate: verifiedCandidate,
        ...(historicalAuditGates.length > 0 ? { initialGateResults: historicalAuditGates } : {}),
        ...(gateOutcome.certStatus === 'provisional' ? { allowProvisionalAuditDebt: true } : {}),
        ownedUnitPaths: [unit.targetPath],
        pinnedDependencyVersions: state.pinnedDependencyVersions,
        cacheKey: ctx.cacheKey,
        subject: `aamf: unit ${unit.id}@v${unitVersion} (${gateOutcome.certStatus})`,
        getCurrentUpstreamTips: () => readUnitDependencyVersions(ctx, unit, branch.forkCommit),
        buildUnitMeta: ({ dependencyVersions, resultTreeOid }) => ({
          status: gateOutcome.certStatus,
          unitVersion,
          dependencyVersions: { ...dependencyVersions },
          profileFingerprint,
          evidenceClass: gateOutcome.evidenceClass,
          ...(gateOutcome.openAuditDebt.length > 0 ? { openAuditDebt: [...gateOutcome.openAuditDebt] } : {}),
          prerequisiteContracts: prereqContracts,
          targetPath: unit.targetPath,
          packageName: unit.packageName,
          taskAuthoredTreeOid: pureTreeOid,
          certificatePlanHash: plan.planHash,
          obligationEffects: publicationObligations(resultTreeOid),
        }),
        recordSafeCut: {
          nextCutName: () => {
            cutCounter.value += 1;
            return `cut-${cutCounter.value}`;
          },
          onRecorded: (sp) => {
            safeCuts.push(sp.name);
          },
        },
        prepareComposedTree: verificationLockfileCommand(ctx) && (async ({ treeOid, worktreePath, env, cacheDir }) => {
          const prepared = await prepareVerificationTree(ctx, { path: worktreePath, env, cacheDir }, treeOid);
          if (prepared === treeOid) return;
          const det = await runUnitDeterministicGates(ctx, unit, worktreePath, prepared, env, cacheDir, workspacePackageNames);
          return {
            passed: det.passed,
            gateResults: det.results,
            ...(det.passed ? { resolvedTreeOid: prepared } : { summary: buildDiagnosticPack(det.failedResults).summary }),
          };
        }),
        reverifyAfterRebase: async (rebaseCtx: UnitRebaseVerifyContext): Promise<UnitRebaseVerifyResult> => {
          ctx.logger.info(
            `Unit "${unit.id}" detected upstream API evolution (${rebaseCtx.staleUpstreamUnits.join(', ')}) while in flight; re-verifying on rebased tree`,
          );
          const detCheck = await runUnitDeterministicGates(
            ctx, unit, rebaseCtx.worktreePath, rebaseCtx.treeOid, rebaseCtx.env, rebaseCtx.cacheDir, workspacePackageNames,
          );
          if (detCheck.passed) {
            const missingCoverage = await checkDeferredCoverage(rebaseCtx.treeOid);
            return missingCoverage
              ? { passed: false, gateResults: detCheck.results, summary: missingCoverage }
              : { passed: true, gateResults: detCheck.results };
          }
          const pack = buildDiagnosticPack(detCheck.failedResults);
          const prompt = await ctx.promptAssembler.assemble({
            role: 'resolver',
            resolverProfile: 'local',
            unitId: unit.id,
            taskContext: {
              targetFiles: [unit.targetPath],
              extraSections: {
                'Upstream API Evolution Changelog':
                  rebaseCtx.upstreamChangelogDiff || `Upstream unit(s) evolved: ${rebaseCtx.staleUpstreamUnits.join(', ')}`,
              },
            },
            diagnosticPack: {
              attempt: 1,
              reason: `Unit "${unit.id}" failed build/test after rebasing onto evolved upstream unit(s): ${rebaseCtx.staleUpstreamUnits.join(', ')}`,
              commandOutput: pack.commandOutput ?? pack.summary,
              findings: pack.findings,
            },
          });
          const resolved = await new UnitRepairEngine(ctx).launch({
            unitId: unit.id,
            generation,
            prompt,
            worktreePath: rebaseCtx.worktreePath,
            cacheDir: rebaseCtx.cacheDir,
            env: rebaseCtx.env,
            attempt: 1,
            label: `Unit rebase resolver: ${unit.id}`,
            meta: { phase: 'publish-rebase' },
          });
          if (!resolved.ok) {
            return { passed: false, gateResults: detCheck.results, summary: resolved.error };
          }
          const resolvedCandidate = new CandidateWorkspace(ctx.gitRepo, rebaseCtx.worktreePath, ctx.excludeMatcher);
          const resolvedTreeOid = await resolvedCandidate.snapshot({
            baseTreeOid: rebaseCtx.treeOid,
            manifestPack: ctx.languagePack,
            lockfiles: { ownedPaths: [unit.targetPath], expectedPaths: [unit.targetPath] },
          });
          const recheck = await runUnitDeterministicGates(
            ctx, unit, rebaseCtx.worktreePath, resolvedTreeOid, rebaseCtx.env, rebaseCtx.cacheDir, workspacePackageNames,
          );
          const missingCoverage = recheck.passed ? await checkDeferredCoverage(resolvedTreeOid) : undefined;
          return {
            passed: recheck.passed && !missingCoverage,
            gateResults: recheck.results,
            ...(recheck.passed && !missingCoverage
              ? { resolvedTreeOid }
              : { summary: missingCoverage ?? buildDiagnosticPack(recheck.failedResults).summary }),
          };
        },
      }),
  );

  if (ctx.sessionId) ctx.ledger.recordSessionMergeMetrics(ctx.sessionId, ctx.mergeQueue.getMetrics());
  if (publish.status !== 'merged') {
    throw new Error(`Unit "${unit.id}" publication rejected: ${publish.reason}`);
  }

  await bestEffortCleanup(
    `clear published WIP ref for unit ${unit.id}`,
    () => ctx.gitRepo.clearUnitWip(unit.id, generation, branch.checkpoint.commit),
    ctx.logger,
  );

  const cert = ctx.ledger.getUnit(unit.id)?.cert;
  if (!cert || cert.commitOid !== publish.commitOid) {
    throw new Error(`Unit "${unit.id}" publication has no matching committed certificate`);
  }
  const unitMeta = publish.receipt.unitMeta;
  const obligationIds = new Set([
    ...(unitMeta?.obligationEffects ?? []).map(effect => effect.id),
    ...(unitMeta?.openAuditDebt ?? []).map(debt => `audit-debt:${unit.id}:${debt.id}`),
  ]);
  for (const id of obligationIds) {
    const record = ctx.ledger.getObligation(id);
    if (!record) throw new Error(`Unit "${unit.id}" publication has no committed obligation ${id}`);
    ctx.obligationLedger.synchronizeCommitted(record);
  }
  const unitLease = getUnitLease();
  if (ctx.languagePack.cacheSeed && ctx.cacheKey && unitLease?.cacheDir) {
    await ctx.worktreePool.promoteSeed(unitLease.cacheDir, ctx.cacheKey, ctx.languagePack.cacheSeed);
  }

  if (ctx.targetIndex) {
    const changed = [
      ...publish.receipt.authoredDelta.added,
      ...publish.receipt.authoredDelta.modified,
    ];
    void bestEffortObservability(
      `schedule target index update for unit ${unit.id}`,
      () => ctx.targetIndex!.scheduleUpdate({ generation, commitOid: publish.commitOid, changedFiles: changed }),
      ctx.logger,
    );
  }

  ctx.logger.info(
    `Stage 3 published unit "${unit.id}@v${unitVersion}" (${cert.status}, evidence=${cert.evidenceClass}, commit=${publish.commitOid.slice(0, 8)})`,
  );
  return cert;

  function publicationObligations(treeOid: string): NonNullable<ReceiptUnitMetadata['obligationEffects']> {
    const taskDebtPrefix = `audit-debt:${unit.id}:task:`;
    const effects: NonNullable<ReceiptUnitMetadata['obligationEffects']> = [];
    for (const ob of ctx.ledger.listObligations()) {
      if (ob.kind === 'source-file' && ob.status === 'open'
        && (ob.unitId === unit.id || unitSourceSet.has(normalizeSourcePath(ob.subject)))) {
        effects.push({ kind: ob.kind, id: ob.id });
      } else if (ob.kind === 'audit-debt' && ob.status === 'open' && ob.unitId === unit.id && ob.id.startsWith(taskDebtPrefix)) {
        effects.push({ kind: ob.kind, id: ob.id });
      } else if (ob.kind === 'skeleton-placeholder' && ob.status === 'discharged'
        && ob.unitId === unit.id && ob.evidenceTreeOid !== treeOid) {
        const originTask = ob.witness?.kind === 'task-completion' ? ob.witness.taskId : ob.ownerTaskId;
        effects.push({ kind: ob.kind, id: ob.id, ...(originTask ? { originTask } : {}) });
      }
    }
    return effects;
  }
}
