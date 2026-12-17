import { runWithSpan } from '../../runtime/context.js';
import { UnitRepairEngine } from '../../units/repair.js';
import { normalizeSourcePath } from '../../../analysis/index.js';
import { asTreeOid, type EvidenceClass, type GateFinding, type GateResult, type UnitCertificate } from '../../../spec/index.js';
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
    ctx, plan, unit, generation, runPlanHash, unitTasks, branch, state,
    workspacePackageNames, safeCuts, cutCounter, getUnitLease,
  } = handle;
  const unitVersion = await ctx.gitRepo.nextUnitVersion(unit.id, ctx.ledger.getUnit(unit.id)?.unitVersion);
  const profileFingerprint = computeProfileFingerprint(ctx);
  const prereqContracts: Record<string, string> = {};
  for (const depId of unit.dependsOn) {
    const depRow = ctx.ledger.getUnit(depId);
    if (depRow?.certTree) prereqContracts[depId] = depRow.certTree;
  }

  let publishedCert: UnitCertificate | undefined;
  const pureTreeOid = asTreeOid(state.currentUnitTreeOid);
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
        buildUnitMeta: ({ dependencyVersions }) => ({
          status: gateOutcome.certStatus,
          unitVersion,
          dependencyVersions: { ...dependencyVersions },
          profileFingerprint,
          evidenceClass: gateOutcome.evidenceClass,
          ...(gateOutcome.openAuditDebt.length > 0 ? { openAuditDebt: [...gateOutcome.openAuditDebt] } : {}),
          prerequisiteContracts: prereqContracts,
        }),
        recordSafeCut: {
          nextCutName: () => {
            cutCounter.value += 1;
            return `cut-${cutCounter.value}`;
          },
          onRecorded: (sp) => {
            safeCuts.push(sp.name);
            ctx.progress.onSafePointRecorded(sp.name, sp.kind);
          },
        },
        reverifyAfterRebase: async (rebaseCtx: UnitRebaseVerifyContext): Promise<UnitRebaseVerifyResult> => {
          ctx.logger.info(
            `Unit "${unit.id}" detected upstream API evolution (${rebaseCtx.staleUpstreamUnits.join(', ')}) while in flight; re-verifying on rebased tree`,
          );
          const detCheck = await runUnitDeterministicGates(
            ctx, unit, rebaseCtx.worktreePath, rebaseCtx.treeOid, rebaseCtx.env, rebaseCtx.cacheDir, workspacePackageNames,
          );
          if (detCheck.passed) {
            return { passed: true, gateResults: detCheck.results };
          }
          const pack = buildDiagnosticPack(detCheck.failedResults);
          const prompt = await ctx.promptAssembler.assemble({
            role: 'resolver',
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
          return {
            passed: recheck.passed,
            gateResults: recheck.results,
            ...(recheck.passed ? { resolvedTreeOid } : { summary: buildDiagnosticPack(recheck.failedResults).summary }),
          };
        },
        onProject: ({ commitOid, treeOid, receipt, dependencyVersions }) => {
          for (const t of unitTasks) {
            const existing = ctx.ledger.getTask(t.id);
            ctx.ledger.upsertTask(generation, {
              taskId: t.id,
              unitId: unit.id,
              ownedPaths: existing?.ownedPaths ?? t.ownedPaths,
              dependsOn: existing?.dependsOn ?? t.dependsOn,
              status: 'integrated',
              integratedCommit: commitOid,
              authoredTree: state.currentUnitTreeOid,
              lastAttemptId: existing?.lastAttemptId,
              wipCompleted: false,
            });
          }

          const cert: UnitCertificate = {
            unitId: unit.id,
            generation,
            planHash: plan.planHash,
            treeOid,
            commitOid,
            status: gateOutcome.certStatus,
            unitVersion: receipt.unitMeta?.unitVersion ?? unitVersion,
            dependencyVersions: { ...dependencyVersions },
            profileFingerprint,
            evidenceClass: gateOutcome.evidenceClass,
            ...(gateOutcome.openAuditDebt.length > 0 ? { openAuditDebt: [...gateOutcome.openAuditDebt] } : {}),
            prerequisiteContracts: prereqContracts,
            checks: [...receipt.gateEvidence],
            certifiedAt: receipt.timestamp,
          };
          publishedCert = cert;
          ctx.ledger.recordUnitCertificate(generation, cert);

          const taskDebtPrefix = `audit-debt:${unit.id}:task:`;
          for (const ob of ctx.obligationLedger.list({ kind: 'audit-debt', status: 'open', unitId: unit.id })) {
            if (ob.id.startsWith(taskDebtPrefix)) {
              const updated = ctx.obligationLedger.discharge(ob.id, {
                kind: 'unit-certificate',
                treeOid,
                unitId: unit.id,
                unitVersion: cert.unitVersion,
                certCommitOid: cert.commitOid,
                evidenceClass: cert.evidenceClass,
                status: cert.status,
                summary: `Superseded by Unit Gate audit (${gateOutcome.certStatus}) for unit "${unit.id}"`,
              });
              ctx.ledger.upsertObligation(generation, updated);
            }
          }

          for (const debt of gateOutcome.openAuditDebt) {
            const obId = `audit-debt:${unit.id}:${debt.id}`;
            if (!ctx.obligationLedger.get(obId)) {
              const seeded = ctx.obligationLedger.seed([
                {
                  id: obId,
                  kind: 'audit-debt',
                  subject: `[${debt.category}] ${debt.filePath ?? unit.targetPath}: ${debt.message}`,
                  unitId: unit.id,
                },
              ]);
              for (const rec of seeded) ctx.ledger.upsertObligation(generation, rec);
            }
          }
        },
      }),
  );

  const sessionMergeMetrics = ctx.mergeQueue.getMetrics();
  if (ctx.sessionId) {
    try {
      ctx.ledger.heartbeatSession(ctx.sessionId, { mergeMetrics: sessionMergeMetrics });
      const cumulative = ctx.ledger.getCumulativeMergeMetrics();
      ctx.progress.updateMergeMetrics({
        mergeQueueWaitMs: Math.max(cumulative.mergeQueueWaitMs, sessionMergeMetrics.mergeQueueWaitMs),
        rebaseRetries: Math.max(cumulative.rebaseRetries, sessionMergeMetrics.rebaseRetries),
        discardedCandidates: Math.max(cumulative.discardedCandidates, sessionMergeMetrics.discardedCandidates),
      });
    } catch {
      ctx.progress.updateMergeMetrics(sessionMergeMetrics);
    }
  } else {
    ctx.progress.updateMergeMetrics(sessionMergeMetrics);
  }
  if (publish.status !== 'merged') {
    throw new Error(`Unit "${unit.id}" publication rejected: ${publish.reason}`);
  }

  await bestEffortCleanup(
    `clear published WIP ref for unit ${unit.id}`,
    () => ctx.gitRepo.clearUnitWip(unit.id, generation, branch.checkpoint.commit),
    ctx.logger,
  );

  const cert: UnitCertificate = publishedCert ?? ctx.ledger.getUnit(unit.id)!.cert!;
  const unitLease = getUnitLease();
  if (ctx.languagePack.cacheSeed && ctx.cacheKey && unitLease?.cacheDir) {
    await ctx.worktreePool.promoteSeed(unitLease.cacheDir, ctx.cacheKey, ctx.languagePack.cacheSeed);
  }

  const unitSourceSet = new Set(unit.sourceFiles.map((f) => normalizeSourcePath(f)));
  for (const ob of ctx.obligationLedger.list()) {
    const belongsSource =
      ob.status === 'open'
      && ob.kind === 'source-file'
      && (ob.unitId === unit.id || unitSourceSet.has(normalizeSourcePath(ob.subject)));
    if (belongsSource) {
      const updated = ctx.obligationLedger.discharge(ob.id, {
        kind: 'unit-certificate',
        treeOid: publish.treeOid,
        unitId: unit.id,
        unitVersion: cert.unitVersion,
        certCommitOid: cert.commitOid,
        evidenceClass: cert.evidenceClass,
        status: cert.status,
        summary: `Unit "${unit.id}@v${cert.unitVersion}" reached ${cert.status} (${cert.evidenceClass})`,
      });
      ctx.ledger.upsertObligation(generation, updated);
      continue;
    }
    if (
      ob.kind === 'skeleton-placeholder'
      && ob.unitId === unit.id
      && ob.status === 'discharged'
      && ob.evidenceTreeOid !== publish.treeOid
    ) {
      const originTask = ob.witness?.kind === 'task-completion' ? ob.witness.taskId : ob.ownerTaskId;
      const updated = ctx.obligationLedger.discharge(ob.id, {
        kind: 'unit-certificate',
        treeOid: publish.treeOid,
        unitId: unit.id,
        unitVersion: cert.unitVersion,
        certCommitOid: cert.commitOid,
        evidenceClass: cert.evidenceClass,
        status: cert.status,
        ...(originTask ? { provenance: `task:${originTask}` } : {}),
        summary: `Placeholder certified in unit "${unit.id}@v${cert.unitVersion}" (${cert.status})`,
      });
      ctx.ledger.upsertObligation(generation, updated);
    }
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

  ctx.progress.onUnitCertified(
    unit.id,
    cert.status === 'provisional' ? 'provisional' : 'certified',
  );
  ctx.logger.info(
    `Stage 3 published unit "${unit.id}@v${unitVersion}" (${cert.status}, evidence=${cert.evidenceClass}, commit=${publish.commitOid.slice(0, 8)})`,
  );
  await ctx.progress.writeSnapshot(ctx.stateDir);
  return cert;
}
