/**
 * Stage 2: Deterministic `$0` Target Scaffolding, Asset Materialization & DAG Freeze.
 *
 * Scaffolds target manifests & crate roots via `LanguagePack.scaffold`,
 * materializes ONLY `deliverable` assets, verifies the scaffolded build baseline
 * under `offline-verify` confinement, promotes the warm CoW build-cache seed,
 * registers Layer 2 unit prefixes (`architecture`, `charter.md`, `patterns.md`),
 * freezes the executable task DAG directly from `ArchitectureProposal` +
 * `SourceIndex` (seeding intra-unit cycle placeholder obligations where needed),
 * and records restart safe point `skeleton`.
 *
 * @module pipeline/stages/stage2
 */

import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { join } from 'node:path';
import {
  buildFreezePlanOptions, freezeExecutablePlan, type ProposedUnit, } from '../../../analysis/index.js';
import { applyOfflineVerifyFlag } from '../../../languages/registry.js';
import { isScaffoldStatePath } from '../../../languages/scaffolders.js';
import type { ScaffoldResult } from '../../../languages/types.js';
import type { CompilationUnitSpec } from '../../../spec/contracts.js';
import { ensureDir, writeJson } from '../../../util/fs.js';
import { bindGate, createCommandGate, GateRunner } from '../../../verification/index.js';
import { computeCacheSeedKey, hashLockfiles } from '../../../workspace/index.js';
import {
  authoredDeltaFromDiffs, materializeDeclaredAssets, registerUnitPrefixesForPlan, type Stage2Output } from '../../types.js';

function toCompilationUnitSpecs(units: readonly ProposedUnit[]): CompilationUnitSpec[] {
  return units.map((u) => ({
    id: u.id,
    name: u.name,
    targetPath: u.targetPath,
    ...(u.packageName ? { packageName: u.packageName } : {}),
    sourceFiles: [...u.sourceFiles],
    dependsOn: [...u.dependsOn],
    ...(u.externalContract ? { externalContract: u.externalContract } : {}),
    ...(u.isPublicBoundary !== undefined ? { isPublicBoundary: u.isPublicBoundary } : {}),
  }));
}

/**
 * Execute Stage 2 (100% deterministic, zero LLM calls):
 * 1. Scaffolds target manifests & buildable baseline using `LanguagePack.scaffold`.
 * 2. Materializes ONLY `deliverable` assets into the target workspace.
 * 3. Verifies the materialized scaffold compiles cleanly under `SandboxService`
 *    (`offline-verify`) and promotes the verified CoW build-cache seed.
 * 4. Registers Layer 2 unit prefixes with `architecture`, `charter.md`, and `patterns.md`.
 * 5. Calls `freezeExecutablePlan` directly against `ArchitectureProposal` + `SourceIndex`,
 *    persists frozen units, tasks, and intra-unit cycle stub obligations, promotes
 *    the baseline commit, and records restart safe point `skeleton`.
 */
export async function runStage2(ctx: PipelineContext, input?: import('../../runtime/context.js').Stage2Input): Promise<Stage2Output> {
  const sourceIndex = input?.sourceIndex ?? ctx.sourceIndex;
  const proposal = input?.proposal ?? ctx.proposal;
  if (!sourceIndex || !proposal) {
    throw new Error('Stage 2 requires Stage 0 sourceIndex and Stage 1 proposal');
  }

  return runWithSpan(
    ctx,
    { stage: 2, kind: 'stage', label: 'Stage 2: Scaffold & Freeze DAG' },
    async (stageSpanId) => {
      ctx.progress.setStage(2, 'Stage 2: Scaffold & Freeze DAG');
      ctx.logger.info('Starting Stage 2: Deterministic target scaffolding and DAG freeze');

      const generation = ctx.getGeneration();
      const runPlanHash = ctx.getRunPlanHash();
      const baseCommit = await ctx.gitRepo.getTipCommit();
      const baseTreeOid = await ctx.gitRepo.getCommitTree(baseCommit);

      const planDir = join(ctx.stateDir, 'plan');
      await ensureDir(planDir);

      let baselineTreeOid = baseTreeOid;
      let cacheKey: string | undefined;
      let cacheSeedPromoted = false;

      const scaffoldLease = await ctx.worktreePool.acquire(baseCommit, {
        leaseId: `stage2-scaffold-${generation}-${Date.now()}`,
        cacheSeed: ctx.languagePack.cacheSeed,
      });

      try {
        await runWithSpan(
          ctx,
          {
            stage: 2,
            kind: 'stage2-scaffold',
            ...(stageSpanId ? { parentSpanId: stageSpanId } : {}),
            label: 'Target scaffolding & asset materialization',
          },
          async () => {
            const scaffoldResult: ScaffoldResult = {
              filesCreated: 0,
              dirsCreated: 0,
              filesSkipped: 0,
            };
            if (ctx.languagePack.scaffold) {
              await ctx.languagePack.scaffold(
                {
                  outputPath: scaffoldLease.path,
                  targetLanguage: ctx.spec.target.language,
                  targetFramework: ctx.spec.target.framework,
                  projectName: ctx.spec.projectName,
                  compilationUnits: toCompilationUnitSpecs(proposal.units),
                  buildCommand: ctx.spec.target.commands.build,
                  customPacks: ctx.spec.languages,
                  sandbox: ctx.sandbox,
                  env: scaffoldLease.env,
                  writableRoots: scaffoldLease.cacheDir ? [scaffoldLease.cacheDir] : [],
                  commandTimeoutMs: ctx.spec.verification.commandTimeoutMs,
                  signal: ctx.signal,
                },
                scaffoldResult,
                ctx.logger,
              );
            }

            const materializedAssets = await materializeDeclaredAssets(
              ctx.spec.source.path,
              ctx.spec.source.assets,
              scaffoldLease.path,
              ctx.logger,
            );
            if (materializedAssets.length > 0) {
              ctx.logger.info(
                `Stage 2 materialized ${materializedAssets.length} deliverable source asset(s): ${materializedAssets.join(', ')}`,
              );
            }
          },
        );

        baselineTreeOid = await ctx.gitRepo.writeTreeFromDir(
          scaffoldLease.path,
          (path, isDir) => isScaffoldStatePath(path) || (ctx.excludeMatcher?.(path, isDir) ?? false),
        );

        // Verify materialized scaffold builds cleanly under offline-verify confinement
        const rawBuildCmd = ctx.spec.target.commands.build;
        const buildCmd = rawBuildCmd
          ? applyOfflineVerifyFlag(
              ctx.spec.target.language,
              rawBuildCmd,
              ctx.spec.verification.offlineVerify,
              ctx.spec.languages,
            )
          : undefined;
        if (buildCmd) {
          await runWithSpan(
            ctx,
            {
              stage: 2,
              kind: 'stage2-build',
              ...(stageSpanId ? { parentSpanId: stageSpanId } : {}),
              label: 'Scaffold build verification',
            },
            async () => {
              const gateRunner = new GateRunner({
                waivers: ctx.spec.policy.waivers,
                onGateResult: (r) => {
                  ctx.ledger.recordGateResult(generation, {
                    id: `stage2:${r.gateName}:${Date.now()}`,
                    scopeKind: 'stage',
                    scopeId: 'stage2',
                    gateName: r.gateName,
                    treeOid: r.treeOid,
                    passed: r.passed,
                    findings: r.findings,
                    evidence: r.evidence,
                    deferred: r.deferred,
                    deferralReason: r.deferralReason,
                    durationMs: r.durationMs,
                    sessionId: ctx.sessionId,
                  });
                },
              });
              const buildGate = createCommandGate({
                name: 'stage2-scaffold-build',
                tier: 1,
                kind: 'build',
                command: buildCmd,
                cwd: scaffoldLease.path,
                sandbox: ctx.sandbox,
                env: scaffoldLease.env,
                writableRoots: [scaffoldLease.path, ...(scaffoldLease.cacheDir ? [scaffoldLease.cacheDir] : [])],
                timeoutMs: ctx.spec.verification.commandTimeoutMs,
                signal: ctx.signal,
                targetLanguage: ctx.spec.target.language,
                customPacks: ctx.spec.languages,
              });

              const summary = await gateRunner.runAll(baselineTreeOid, [
                bindGate(buildGate, { treeOid: baselineTreeOid }, { gateKind: 'build' }),
              ]);
              if (!summary.passed) {
                const msg = summary.failedResults
                  .flatMap((r) => r.findings.map((f) => f.message))
                  .join('; ');
                throw new Error(`Stage 2 scaffold build verification failed: ${msg}`);
              }
            },
          );
        }

        // Promote verified CoW build-cache seed when language pack declares cacheSeed
        if (ctx.languagePack.cacheSeed && scaffoldLease.cacheDir) {
          const lockfileHashes = await hashLockfiles(scaffoldLease.path, ctx.languagePack.cacheSeed.lockfiles);
          cacheKey = computeCacheSeedKey({
            toolchainVersion: ctx.languagePack.id,
            lockfileHashes,
            buildProfile: 'default',
          });
          cacheSeedPromoted = await ctx.worktreePool.promoteSeed(
            scaffoldLease.cacheDir,
            cacheKey,
            ctx.languagePack.cacheSeed,
          );
        }
      } finally {
        await scaffoldLease.release();
      }

      // Freeze executable task DAG directly from ArchitectureProposal + SourceIndex
      const frozen = freezeExecutablePlan(
        proposal,
        sourceIndex.graph,
        ctx.spec,
        buildFreezePlanOptions(ctx.spec),
      );

      // Register Layer 2 unit prefixes with unit architecture, cross-unit seam/cycle-break
      // contracts, charter.md, and patterns.md
      registerUnitPrefixesForPlan(ctx.promptAssembler, frozen.plan, {
        charterMd: ctx.charterMd,
        patternsMd: ctx.patternsMd,
        fallbackCycleBreaks: proposal.cycleBreaks,
      });

      // Persist frozen units, tasks, and intra-unit cycle stub obligations
      ctx.ledger.clearPlanProjections(generation);
      ctx.obligationLedger.clearByKind('skeleton-placeholder');
      for (const unit of frozen.plan.units) {
        ctx.ledger.upsertUnit(generation, {
          unitId: unit.id,
          packageName: unit.packageName,
          targetPath: unit.targetPath,
          status: 'pending',
        });
      }
      for (const task of frozen.plan.tasks) {
        ctx.ledger.upsertTask(generation, {
          taskId: task.id,
          unitId: task.unitId,
          ownedPaths: task.ownedPaths,
          dependsOn: task.dependsOn,
          status: 'pending',
        });
      }

      // Track intra-unit cycle placeholder obligations when tasks carry deferredCycleDeps
      for (const task of frozen.plan.tasks) {
        if (!task.deferredCycleDeps || task.deferredCycleDeps.length === 0) continue;
        for (const deferredPeerId of task.deferredCycleDeps) {
          const obId = `intra-cycle-stub:${task.unitId}:${task.id}->${deferredPeerId}`;
          if (ctx.obligationLedger.get(obId)) continue;
          const seeded = ctx.obligationLedger.seedPlaceholders([
            {
              id: obId,
              subject: `${task.unitId}::${deferredPeerId} (intra-unit cycle stub authored for ${task.id})`,
              ownerTaskId: deferredPeerId,
              unitId: task.unitId,
            },
          ]);
          for (const rec of seeded) {
            ctx.ledger.upsertObligation(generation, rec);
          }
        }
      }

      await Promise.all([
        writeJson(join(planDir, 'frozen-plan.json'), frozen.plan),
        writeJson(join(planDir, 'parallel-width.json'), frozen.widthReport),
      ]);
      const frozenPlanTreeOid = await ctx.gitRepo.writeTreeFromDir(planDir);
      await ctx.gitRepo.storeBaseline('frozen-plan', frozenPlanTreeOid);

      const diffs = await ctx.gitRepo.diffTrees(baseTreeOid, baselineTreeOid);
      const authoredDelta = authoredDeltaFromDiffs(diffs);

      const promoted = await ctx.gitRepo.promote(ctx.ledger, {
        generation,
        planHash: runPlanHash,
        kind: 'stage',
        expectedParentCommit: baseCommit,
        resultTreeOid: baselineTreeOid,
        authoredDelta,
        subject: 'aamf: stage2 scaffold baseline',
      });

      const safePoint = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
        generation,
        name: 'skeleton',
        kind: 'stage',
        commitOid: promoted.commitOid,
        treeOid: promoted.treeOid,
        unitCerts: [],
      });

      ctx.frozenPlan = frozen.plan;
      ctx.cacheKey = cacheKey;
      ctx.progress.setPlanSummary(frozen.plan);
      ctx.progress.onSafePointRecorded(safePoint.name, safePoint.kind);

      ctx.logger.info(
        `Stage 2 complete: ${frozen.plan.units.length} unit(s), ${frozen.plan.tasks.length} task(s), effectiveParallelWidth=${frozen.widthReport.effectiveParallelWidth}`,
      );

      const output: Stage2Output = {
        safePointCommit: safePoint.commitOid,
        safePointTree: safePoint.treeOid,
        plan: frozen.plan,
        ...(cacheKey !== undefined ? { cacheKey } : {}),
        cacheSeedPromoted,
      };
      ctx.stage2 = output;
      await ctx.progress.writeSnapshot(ctx.stateDir);
      return output;
    },
  );
}
