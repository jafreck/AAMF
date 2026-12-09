/**
 * Stage 2: Scaffold, Compile Boundaries & Freeze Executable DAG.
 *
 * Scaffolds the target workspace, optionally compiles public/SCC boundary
 * skeletons via `contract-designer` (or auto-skips for trivial single-unit
 * acyclic plans), verifies clean compilation under `offline-verify`, promotes
 * the verified CoW build-cache seed, freezes the executable task DAG ONCE
 * against the real target layout, and records restart safe point `skeleton`.
 *
 * @module pipeline/stage2
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  freezeExecutablePlan,
  type ArchitectureProposal,
  type ProposedUnit,
  type SkeletonInventory,
  type SkeletonPlaceholder,
} from '../analysis/index.js';
import type { CompilationUnitSpec } from '../spec/contracts.js';
import type { ScaffoldResult } from '../languages/types.js';
import { createCommandGate, GateRunner, bindGate } from '../verification/index.js';
import { computeCacheSeedKey, hashLockfiles } from '../workspace/index.js';
import { ensureDir, writeJson } from '../util/fs.js';
import type { PipelineContext, Stage2Output } from './types.js';

const TRIVIAL_MAX_SOURCE_FILES = 5;

function toCompilationUnitSpecs(units: readonly ProposedUnit[]): CompilationUnitSpec[] {
  return units.map((u) => ({
    id: u.id,
    name: u.name,
    targetPath: u.targetPath,
    sourceFiles: [...u.sourceFiles],
    dependsOn: [...u.dependsOn],
  }));
}

function orderUnitsTopologically(units: readonly ProposedUnit[]): ProposedUnit[] {
  const byId = new Map<string, ProposedUnit>(units.map((u) => [u.id, u]));
  const inDegree = new Map<string, number>(units.map((u) => [u.id, 0]));
  const dependents = new Map<string, string[]>(units.map((u) => [u.id, []]));

  for (const unit of units) {
    for (const dep of unit.dependsOn) {
      if (!byId.has(dep)) continue;
      inDegree.set(unit.id, (inDegree.get(unit.id) ?? 0) + 1);
      dependents.get(dep)!.push(unit.id);
    }
  }

  const ready = units
    .filter((u) => (inDegree.get(u.id) ?? 0) === 0)
    .map((u) => u.id)
    .sort();
  const ordered: ProposedUnit[] = [];

  while (ready.length > 0) {
    const id = ready.shift()!;
    ordered.push(byId.get(id)!);
    for (const child of dependents.get(id) ?? []) {
      const deg = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, deg);
      if (deg === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }

  return ordered.length === units.length ? ordered : [...units];
}

/**
 * Determine whether `contract-designer` can be auto-skipped in Stage 2:
 * ONLY when `spec.pipeline.skipContractsForTrivial` is true AND plan is small,
 * single-unit, acyclic, with no external API/ABI contract.
 */
export function shouldSkipContracts(
  proposal: ArchitectureProposal,
  fileCount: number,
  fileSccCount: number,
  skipContractsForTrivial: boolean,
): boolean {
  if (!skipContractsForTrivial) return false;
  if (proposal.units.length !== 1) return false;
  if (fileSccCount > 0) return false;
  if (fileCount > TRIVIAL_MAX_SOURCE_FILES) return false;
  const sole = proposal.units[0]!;
  if (sole.externalContract || sole.isPublicBoundary) return false;
  if ((proposal.cycleBreaks?.length ?? 0) > 0) return false;
  return true;
}

/**
 * Execute Stage 2:
 * 1. Scaffolds target manifests & buildable baseline using `LanguagePack.scaffold`.
 * 2. Auto-skips `contract-designer` only for trivial single-unit acyclic plans,
 *    otherwise runs `contract-designer` in dependency-ordered batches.
 * 3. Verifies target compiles cleanly under `SandboxService` (`offline-verify`)
 *    and promotes verified CoW build-cache seed via `WorktreePool`.
 * 4. Calls `freezeExecutablePlan` ONCE against real target layout; persists
 *    frozen units, tasks, and placeholder obligations into `RunLedger` +
 *    `ObligationLedger`; promotes skeleton commit and records safe point `skeleton`.
 */
export async function runStage2(ctx: PipelineContext): Promise<Stage2Output> {
  if (!ctx.sourceIndex || !ctx.proposal) {
    throw new Error('Stage 2 requires Stage 0 sourceIndex and Stage 1 proposal');
  }

  ctx.progress.setStage(2, 'Stage 2: Scaffold, Boundaries & Freeze DAG');
  ctx.logger.info('Starting Stage 2: Scaffolding, boundary compilation, and DAG freeze');

  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const baseCommit = await ctx.gitRepo.getTipCommit();
  const baseTreeOid = await ctx.gitRepo.getCommitTree(baseCommit);

  const lease = await ctx.worktreePool.acquire(baseCommit, {
    leaseId: `stage2-${generation}-${Date.now()}`,
    cacheSeed: ctx.languagePack.cacheSeed,
  });

  const unitFiles: Record<string, string[]> = {};
  const placeholders: SkeletonPlaceholder[] = [];
  let skeletonTreeOid: string;
  let cacheKey: string | undefined;
  let cacheSeedPromoted = false;
  let skippedContracts = false;

  try {
    // 1. Scaffold manifests and buildable baseline
    const scaffoldResult: ScaffoldResult = {
      filesCreated: 0,
      dirsCreated: 0,
      filesSkipped: 0,
    };
    if (ctx.languagePack.scaffold) {
      await ctx.languagePack.scaffold(
        {
          outputPath: lease.path,
          targetLanguage: ctx.spec.target.language,
          targetFramework: ctx.spec.target.framework,
          projectName: ctx.spec.projectName,
          compilationUnits: toCompilationUnitSpecs(ctx.proposal.units),
          buildCommand: ctx.spec.target.commands.build,
          customPacks: ctx.spec.languages,
          commandTimeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
        },
        scaffoldResult,
        ctx.logger,
      );
    }

    // 2. Contract-designer (or explicit trivial auto-skip)
    skippedContracts = shouldSkipContracts(
      ctx.proposal,
      ctx.sourceIndex.graph.files.length,
      ctx.sourceIndex.fileSccs.length,
      ctx.spec.pipeline.skipContractsForTrivial,
    );

    if (skippedContracts) {
      ctx.logger.info('Stage 2 auto-skipping contract-designer for trivial single-unit acyclic plan');
    } else {
      const orderedUnits = orderUnitsTopologically(ctx.proposal.units);
      for (const unit of orderedUnits) {
        const prompt = await ctx.promptAssembler.assemble({
          role: 'contract-designer',
          unitId: unit.id,
          unit: {
            architecture: `Unit \`${unit.id}\` (${unit.name}) -> \`${unit.targetPath}\`\nDepends on: ${unit.dependsOn.join(', ') || 'none'}\nSource files: ${unit.sourceFiles.join(', ')}`,
            patternsMd: ctx.patternsMd,
          },
          taskContext: {
            extraSections: {
              'Unit Specification': JSON.stringify(unit, null, 2),
            },
          },
        });

        const res = await ctx.launcher.launch({
          role: 'contract-designer',
          stage: 'stage2',
          generation,
          prompt,
          cwd: lease.path,
          writableDirs: [lease.path],
          readOnlyDirs: [ctx.spec.source.path],
          unitId: unit.id,
          attempt: 1,
          mcpServers: ctx.getMcpServers(),
          signal: ctx.signal,
        });

        if (!res.ok) {
          throw new Error(
            `Stage 2 contract-designer failed for unit "${unit.id}": ${res.error}`,
          );
        }

        unitFiles[unit.id] = [...res.output.skeletonFiles];
        for (const p of res.output.placeholders) {
          placeholders.push({
            unitId: unit.id,
            filePath: p.filePath,
            symbolName: p.symbol,
            description: p.description,
          });
        }
      }

      if (ctx.languagePack.syncModuleTree) {
        await ctx.languagePack.syncModuleTree(lease.path, ctx.logger);
      }
    }

    // Snapshot candidate tree before build check
    skeletonTreeOid = await ctx.gitRepo.writeTreeFromDir(lease.path, ctx.excludeMatcher);

    // 3. Verify buildable baseline under offline-verify confinement
    const buildCmd = ctx.spec.target.commands.build;
    if (buildCmd) {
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
          });
        },
      });
      const buildGate = createCommandGate({
        name: 'stage2-skeleton-build',
        tier: 1,
        kind: 'build',
        command: buildCmd,
        cwd: lease.path,
        sandbox: ctx.sandbox,
        env: lease.env,
        writableRoots: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
        timeoutMs: ctx.spec.verification.commandTimeoutMs,
        signal: ctx.signal,
        targetLanguage: ctx.spec.target.language,
        customPacks: ctx.spec.languages,
      });

      const summary = await gateRunner.runAll(skeletonTreeOid, [
        bindGate(buildGate, { treeOid: skeletonTreeOid }, { gateKind: 'build' }),
      ]);
      if (!summary.passed) {
        const detail = summary.failedResults
          .flatMap((r) => r.findings.map((f) => f.message))
          .join('; ');
        throw new Error(`Stage 2 skeleton build verification failed: ${detail}`);
      }
    }

    // 4. Promote verified CoW build-cache seed if language pack declares cacheSeed
    if (ctx.languagePack.cacheSeed && lease.cacheDir) {
      const lockfileHashes = await hashLockfiles(lease.path, ctx.languagePack.cacheSeed.lockfiles);
      cacheKey = computeCacheSeedKey({
        toolchainVersion: ctx.languagePack.id,
        lockfileHashes,
        buildProfile: 'default',
      });
      cacheSeedPromoted = await ctx.worktreePool.promoteSeed(
        lease.cacheDir,
        cacheKey,
        ctx.languagePack.cacheSeed,
      );
    }

    // Pre-register unit Layer 2 prefixes with compiled skeleton file contents
    for (const unit of ctx.proposal.units) {
      const skelFiles = unitFiles[unit.id] ?? [];
      const boundarySkeletons: Record<string, string> = {};
      for (const relPath of skelFiles) {
        try {
          boundarySkeletons[relPath] = await readFile(join(lease.path, relPath), 'utf-8');
        } catch {
          // Optional file missing on disk; omit from prefix
        }
      }
      ctx.promptAssembler.registerUnitPrefix(unit.id, {
        architecture: `Unit \`${unit.id}\` (${unit.name}) at \`${unit.targetPath}\`\nDepends on: ${unit.dependsOn.join(', ') || 'none'}`,
        boundarySkeletons,
        patternsMd: ctx.patternsMd,
      });
    }
  } finally {
    await lease.release();
  }

  // 5. Freeze executable plan ONCE against real target skeleton layout
  const skeletonInventory: SkeletonInventory = {
    unitFiles,
    placeholders,
  };
  const frozen = freezeExecutablePlan(
    ctx.proposal,
    ctx.sourceIndex.graph,
    ctx.spec,
    skeletonInventory,
  );

  // Persist frozen units, tasks, and placeholder obligations into SQLite + ObligationLedger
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
  for (const ob of frozen.placeholderObligations) {
    if (!ctx.obligationLedger.get(ob.id)) {
      ctx.obligationLedger.seedPlaceholders([
        {
          id: ob.id,
          subject: ob.subject,
          ownerTaskId: ob.ownerTaskId,
          unitId: ob.unitId,
        },
      ]);
    }
    ctx.ledger.upsertObligation(generation, ob);
  }

  // Write frozen plan artifacts & pin plan baseline ref
  const planDir = join(ctx.stateDir, 'plan');
  await ensureDir(planDir);
  await Promise.all([
    writeJson(join(planDir, 'frozen-plan.json'), frozen.plan),
    writeJson(join(planDir, 'skeleton-inventory.json'), skeletonInventory),
    writeJson(join(planDir, 'parallel-width.json'), frozen.widthReport),
  ]);
  const frozenPlanTreeOid = await ctx.gitRepo.writeTreeFromDir(planDir);
  await ctx.gitRepo.storeBaseline('frozen-plan', frozenPlanTreeOid);

  // Promote skeleton tree to integration ref
  const diffs = await ctx.gitRepo.diffTrees(baseTreeOid, skeletonTreeOid);
  const authoredDelta = {
    added: diffs.filter((d) => d.status === 'A').map((d) => d.path),
    modified: diffs.filter((d) => d.status === 'M' || d.status === 'T').map((d) => d.path),
    deleted: diffs.filter((d) => d.status === 'D').map((d) => d.path),
  };

  const promoted = await ctx.gitRepo.promote(ctx.ledger, {
    generation,
    planHash: runPlanHash,
    kind: 'stage',
    expectedParentCommit: baseCommit,
    resultTreeOid: skeletonTreeOid,
    authoredDelta,
    subject: 'aamf: stage2 skeleton baseline',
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
  ctx.skeletonInventory = skeletonInventory;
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
    skeletonInventory,
    skippedContracts,
    ...(cacheKey !== undefined ? { cacheKey } : {}),
    cacheSeedPromoted,
  };
  ctx.stage2 = output;
  await ctx.progress.writeSnapshot(ctx.stateDir);
  return output;
}
