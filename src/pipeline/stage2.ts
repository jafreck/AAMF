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
import { defineFlow, FlowRunner, step } from '@cadre-dev/framework/flow';
import pLimit from 'p-limit';
import {
  freezeExecutablePlan,
  normalizeSourcePath,
  planProvisionalTasks,
  sliceUnitBoundaryContext,
  validateUnitContractOwnership,
  type ArchitectureProposal,
  type ContractOwnershipViolation,
  type OversizedSccCut,
  type ProposedUnit,
  type ProvisionalTaskSummary,
  type SkeletonInventory,
  type SkeletonPlaceholder,
  type SkeletonTaskMapping,
  type SubmoduleSplit,
} from '../analysis/index.js';
import type { ContractDesignerOutput } from '../agents/index.js';
import { applyOfflineVerifyFlag } from '../languages/registry.js';
import type { CompilationUnitSpec } from '../spec/contracts.js';
import type { ContractMode } from '../spec/schema.js';
import type { ScaffoldResult } from '../languages/types.js';
import { buildDiagnosticPack, createCommandGate, GateRunner, bindGate } from '../verification/index.js';
import { computeCacheSeedKey, hashLockfiles } from '../workspace/index.js';
import { ensureDir, fileExists, readJson, writeJson } from '../util/fs.js';
import { materializeDeclaredAssets, type PipelineContext, type Stage2Output } from './types.js';

interface Stage2UnitProgress {
  readonly skeletonFiles: readonly string[];
  readonly placeholders: readonly SkeletonPlaceholder[];
  readonly sourceFileMappings?: Readonly<Record<string, string>>;
  readonly taskTargetMappings?: readonly SkeletonTaskMapping[];
  readonly facadeFiles?: readonly string[];
}

interface Stage2ProgressSnapshot {
  readonly generation: number;
  readonly runPlanHash: string;
  readonly currentTreeOid: string;
  readonly units: Record<string, Stage2UnitProgress>;
}

const TRIVIAL_MAX_SOURCE_FILES = 5;
const STAGE2_MAX_BUILD_REPAIR_ROUNDS = 2;
const SHARED_LOCKFILE_BASENAMES = new Set([
  'Cargo.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'go.sum',
  'poetry.lock',
  'uv.lock',
]);

function isPathWithinUnit(relPath: string, unitTargetPath: string): boolean {
  const normPath = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  const normUnit = unitTargetPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normUnit || normUnit === '.') return true;
  return normPath === normUnit || normPath.startsWith(`${normUnit}/`);
}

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
 * Select the minimal subset of compilation units that genuinely require Stage 2
 * `contract-designer` boundary skeletons.
 *
 * Under v3.1 default (`contractMode: 'minimal'`), speculative upfront multi-unit
 * skeletons are eliminated: `contract-designer` is invoked ONLY for:
 *   1. External mandated ABI units (`externalContract` + `isPublicBoundary`), OR
 *   2. Units participating in an irreducible cross-unit cycle (`cycleBreaks` or
 *      cross-unit file SCCs that Stage 1 could not make acyclic).
 *
 * Under `contractMode: 'always'`, all units run `contract-designer` unless
 * `shouldSkipContracts` holds for a trivial single-unit acyclic plan.
 */
export function selectStage2ContractUnits(
  proposal: ArchitectureProposal,
  fileSccs: readonly (readonly string[])[],
  options: {
    readonly contractMode?: ContractMode;
    readonly skipContractsForTrivial?: boolean;
    readonly fileCount?: number;
  } = {},
): ProposedUnit[] {
  const mode = options.contractMode ?? 'minimal';
  const skipTrivial = options.skipContractsForTrivial ?? true;
  const fileCount =
    options.fileCount
    ?? new Set(proposal.units.flatMap((u) => u.sourceFiles.map((f) => normalizeSourcePath(f)))).size;

  if (mode === 'always') {
    if (shouldSkipContracts(proposal, fileCount, fileSccs.length, skipTrivial)) {
      return [];
    }
    return orderUnitsTopologically(proposal.units);
  }

  // Build file -> unit map to detect irreducible cross-unit SCCs
  const ownerOf = new Map<string, string>();
  for (const unit of proposal.units) {
    for (const file of unit.sourceFiles) {
      ownerOf.set(normalizeSourcePath(file), unit.id);
    }
  }

  const crossUnitCycleIds = new Set<string>();
  for (const cb of proposal.cycleBreaks ?? []) {
    crossUnitCycleIds.add(cb.fromUnit);
    crossUnitCycleIds.add(cb.toUnit);
  }
  for (const scc of fileSccs) {
    const touchedUnits = new Set(
      scc.map((f) => ownerOf.get(normalizeSourcePath(f))).filter((u): u is string => Boolean(u)),
    );
    if (touchedUnits.size > 1) {
      for (const uid of touchedUnits) crossUnitCycleIds.add(uid);
    }
  }

  const required = proposal.units.filter(
    (u) => Boolean(u.externalContract && u.isPublicBoundary) || crossUnitCycleIds.has(u.id),
  );
  return orderUnitsTopologically(required);
}

/**
 * Determine whether `contract-designer` can be auto-skipped in Stage 2:
 * true when no units require contract skeletons (e.g. trivial single-unit
 * acyclic plans or v3.1 minimal mode with no external ABI / cross-unit cycles).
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

function formatSccSeamContractsSection(cuts: readonly OversizedSccCut[]): string {
  const MAX_SEAMS = 150;
  const lines: string[] = [
    'This unit contains oversized intra-unit call SCC(s) that Stage 3 splits into bounded sub-clusters. Compile internal traits/signatures and shared-state facades for these broken seam calls so sibling tasks can implement in parallel against compiling stubs:',
    '',
  ];
  let renderedSeams = 0;
  let totalSeams = 0;
  for (let i = 0; i < cuts.length; i++) {
    const cut = cuts[i]!;
    totalSeams += cut.seams.length;
    lines.push(
      `### SCC ${i + 1} (${cut.sccFiles.length} files, ~${cut.totalLines} lines -> ${cut.clusters.length} clusters)`,
    );
    for (const c of cut.clusters) {
      lines.push(`- Cluster ${c.index + 1} (~${c.estimatedLines} lines): ${c.files.map((f) => `\`${f}\``).join(', ')}`);
    }
    if (cut.seams.length > 0) {
      lines.push('Cut seam calls:');
      for (const seam of cut.seams) {
        if (renderedSeams >= MAX_SEAMS) break;
        lines.push(
          `- \`${seam.fromFile}\` -> \`${seam.toFile}\`: \`${seam.calleeName}\`${seam.signature ? ` — \`${seam.signature}\`` : ''}`,
        );
        renderedSeams += 1;
      }
    }
    lines.push('');
  }
  if (totalSeams > renderedSeams) {
    lines.push(`*(and ${totalSeams - renderedSeams} additional seam call(s) across the same cluster boundaries)*`);
  }
  return lines.join('\n').trim();
}

function collectUnitSubmoduleSplits(
  unit: ProposedUnit,
  allSplits: Readonly<Record<string, readonly SubmoduleSplit[]>> | undefined,
): Record<string, readonly SubmoduleSplit[]> | undefined {
  if (!allSplits) return undefined;
  const unitFileSet = new Set(unit.sourceFiles.map((f) => normalizeSourcePath(f)));
  const matched: Record<string, readonly SubmoduleSplit[]> = {};
  for (const [rawFile, splits] of Object.entries(allSplits)) {
    const normFile = normalizeSourcePath(rawFile);
    if (unitFileSet.has(normFile) && splits.length > 0) {
      matched[normFile] = splits;
    }
  }
  return Object.keys(matched).length > 0 ? matched : undefined;
}

function formatProvisionalUnitTasksSection(tasks: readonly ProvisionalTaskSummary[]): string {
  const summary = tasks.map((t) => ({
    taskId: t.id,
    name: t.name,
    sourceFiles: t.sourceFiles,
    ...(t.sourceRanges ? { sourceRanges: t.sourceRanges } : {}),
    symbolNames: t.symbolNames.slice(0, 25),
    ...(t.symbolNames.length > 25 ? { totalSymbols: t.symbolNames.length } : {}),
    estimatedLines: t.estimatedLines,
    suggestedOwnedPaths: t.suggestedOwnedPaths,
    ...(t.dependsOn.length > 0 ? { dependsOn: t.dependsOn } : {}),
    ...(t.deferredCycleDeps && t.deferredCycleDeps.length > 0 ? { deferredCycleDeps: t.deferredCycleDeps } : {}),
    ...(t.sameLevelPeers.length > 0 ? { sameLevelPeers: t.sameLevelPeers } : {}),
  }));
  return [
    'Map EVERY provisional task below via `taskTargetMappings` (`{ taskId, ownedPaths, facadeFiles }`) inside this unit\'s target directory. Assign disjoint `ownedPaths` to `sameLevelPeers` so Stage 3 can run them concurrently. List any placeholder-free shared contract/type modules in `facadeFiles`. Never place `placeholders` in protected manifests, unit root barrels, or unit-level read-only `facadeFiles` — every placeholder must reside in a file listed in some task\'s `ownedPaths`.',
    '',
    '```json',
    JSON.stringify(summary, null, 2),
    '```',
  ].join('\n');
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

  const unitFiles: Record<string, string[]> = {};
  const placeholders: SkeletonPlaceholder[] = [];
  const sourceFileMappings: Record<string, string> = {};
  const taskTargetMappings: Record<string, SkeletonTaskMapping> = {};
  const unitFacadeFiles: Record<string, string[]> = {};
  const progressUnits: Record<string, Stage2UnitProgress> = {};
  const completedUnitIds = new Set<string>();
  let currentTreeOid = baseTreeOid;
  let skeletonTreeOid: string;
  let cacheKey: string | undefined;
  let cacheSeedPromoted = false;
  let skippedContracts = false;

  const provisionalPlan = planProvisionalTasks(
    ctx.proposal,
    ctx.sourceIndex.graph,
    ctx.spec,
    {
      maxLinesPerTask: ctx.spec.pipeline.maxLinesPerTask,
      coalesceSmallTasks: ctx.spec.pipeline.coalesceSmallTasks,
    },
  );
  const provisionalUnitById = new Map(provisionalPlan.units.map((u) => [u.id, u]));

  const planDir = join(ctx.stateDir, 'plan');
  const stage2ProgressPath = join(planDir, 'stage2-progress.json');
  await ensureDir(planDir);

  let resumedFromStage2Progress = false;
  if (await fileExists(stage2ProgressPath)) {
    try {
      const saved = await readJson<Stage2ProgressSnapshot>(stage2ProgressPath);
      if (
        saved.generation === generation
        && saved.runPlanHash === runPlanHash
        && saved.currentTreeOid
      ) {
        // Verify saved Git tree is still readable before trusting it
        const savedTreeEntries = await ctx.gitRepo.readTreeEntries(saved.currentTreeOid);
        const existingSavedFiles = new Set(
          [...savedTreeEntries.keys()].map((p) => normalizeSourcePath(p)),
        );
        currentTreeOid = saved.currentTreeOid;
        for (const [uid, entry] of Object.entries(saved.units)) {
          const provUnit = provisionalUnitById.get(uid);
          const provTasks = provisionalPlan.tasksByUnit.get(uid) ?? [];
          if (provUnit) {
            const ownershipCheck = validateUnitContractOwnership({
              unit: provUnit,
              provisionalTasks: provTasks,
              contractOutput: {
                skeletonFiles: entry.skeletonFiles,
                placeholders: entry.placeholders,
                sourceFileMappings: entry.sourceFileMappings,
                taskTargetMappings: entry.taskTargetMappings,
                facadeFiles: entry.facadeFiles,
              },
              languagePack: ctx.languagePack,
              existingFiles: existingSavedFiles,
            });
            if (!ownershipCheck.valid) {
              ctx.logger.warn(
                `Stage 2 ignoring incomplete/invalid resumed progress for unit "${uid}" (${ownershipCheck.violations.length} ownership violation(s)); will re-run contract-designer`,
              );
              continue;
            }
          }
          unitFiles[uid] = [...entry.skeletonFiles];
          for (const p of entry.placeholders) {
            placeholders.push(p);
          }
          for (const [src, dst] of Object.entries(entry.sourceFileMappings ?? {})) {
            sourceFileMappings[normalizeSourcePath(src)] = normalizeSourcePath(dst);
          }
          for (const mapping of entry.taskTargetMappings ?? []) {
            taskTargetMappings[mapping.taskId] = mapping;
          }
          if (entry.facadeFiles && entry.facadeFiles.length > 0) {
            unitFacadeFiles[uid] = [...entry.facadeFiles];
          }
          progressUnits[uid] = entry;
          completedUnitIds.add(uid);
        }
        resumedFromStage2Progress = true;
        ctx.logger.info(
          `Stage 2 resumed durable progress (${completedUnitIds.size} completed unit(s))`,
        );
      }
    } catch {
      // Ignore corrupt/stale Stage 2 progress and start cleanly from scaffold
    }
  }

  // 1. Scaffold manifests and buildable baseline in an isolated worktree (unless already resumed)
  if (!resumedFromStage2Progress) {
    const scaffoldLease = await ctx.worktreePool.acquire(baseCommit, {
      leaseId: `stage2-scaffold-${generation}-${Date.now()}`,
      cacheSeed: ctx.languagePack.cacheSeed,
    });
    try {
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
      const materializedAssets = await materializeDeclaredAssets(
        ctx.spec.source.path,
        ctx.spec.source.assets,
        scaffoldLease.path,
        ctx.logger,
      );
      if (materializedAssets.length > 0) {
        ctx.logger.info(
          `Stage 2 materialized ${materializedAssets.length} declared source asset(s): ${materializedAssets.join(', ')}`,
        );
      }
      currentTreeOid = await ctx.gitRepo.writeTreeFromDir(scaffoldLease.path, ctx.excludeMatcher);
    } finally {
      await scaffoldLease.release();
    }
  }

  // 2. Contract-designer DAG — v3.1 default skips speculative skeletons and runs
  //    ONLY for mandated external ABI boundaries or irreducible cross-unit cycles.
  const contractedUnits = selectStage2ContractUnits(
    ctx.proposal,
    ctx.sourceIndex.fileSccs,
    {
      contractMode: ctx.spec.pipeline.contractMode,
      skipContractsForTrivial: ctx.spec.pipeline.skipContractsForTrivial,
      fileCount: ctx.sourceIndex.graph.files.length,
    },
  );
  const contractedUnitIds = contractedUnits.map((u) => u.id);
  skippedContracts = contractedUnits.length === 0;

  if (skippedContracts) {
    ctx.logger.info(
      `Stage 2 skipping speculative contract-designer (contractMode=${ctx.spec.pipeline.contractMode}, 0 units require upfront boundary skeletons)`,
    );
  } else {
    const orderedUnits = contractedUnits;
    const unitIdSet = new Set(orderedUnits.map((u) => u.id));
    const oversizedSccs = provisionalPlan.oversizedSccs;
    const mergeLock = pLimit(1);
    const maxUnitAttempts = Math.max(3, 1 + ctx.spec.verification.maxUnitRetries);
    let completedUnits = orderedUnits.filter((u) => completedUnitIds.has(u.id)).length;

    ctx.logger.info(
      `Stage 2 launching minimal contract-designer DAG for ${orderedUnits.length}/${ctx.proposal.units.length} unit(s): [${contractedUnitIds.join(', ')}] (${completedUnits} already done, concurrency=${ctx.spec.agents.concurrency})`,
    );

    const nodes = orderedUnits.map((unit) => {
      const deps = unit.dependsOn
        .filter((d) => unitIdSet.has(d))
        .map((d) => `contract:${d}`)
        .sort();

      return step<PipelineContext, void>({
        id: `contract:${unit.id}`,
        name: `Contract Skeleton: ${unit.name}`,
        dependsOn: deps,
        run: async () => {
          if (completedUnitIds.has(unit.id)) {
            return;
          }

          const unitBaseTreeOid = currentTreeOid;
          const unitLease = await ctx.worktreePool.acquire(baseCommit, {
            leaseId: `stage2-${unit.id}-${generation}-${Date.now()}`,
            cacheSeed: ctx.languagePack.cacheSeed,
          });
          try {
            await ctx.gitRepo.materializeTreeToDir(unitBaseTreeOid, unitLease.path);

            let lastError = 'unknown error';
            let lastOwnershipViolations: readonly ContractOwnershipViolation[] = [];
            let successOutput: ContractDesignerOutput | undefined;
            let successTreeOid: string | undefined;

            const unitProvisionalTasks = provisionalPlan.tasksByUnit.get(unit.id) ?? [];
            const unitSccCuts = oversizedSccs.cutsByUnit.get(unit.id);
            const unitSplits = collectUnitSubmoduleSplits(unit, ctx.proposal?.submoduleSplits);
            const upstreamSkeletons: Record<string, string> = {};
            for (const depId of unit.dependsOn) {
              for (const relPath of unitFiles[depId] ?? []) {
                try {
                  upstreamSkeletons[relPath] = await readFile(join(unitLease.path, relPath), 'utf-8');
                } catch {
                  // Optional prerequisite skeleton file not present on disk
                }
              }
            }
            const boundaryPacket = sliceUnitBoundaryContext(
              unit,
              ctx.proposal!.units,
              ctx.sourceIndex!.graph,
              { upstreamSkeletons },
            );
            const hasBoundaryContext =
              Object.keys(boundaryPacket.outboundByUnit).length > 0
              || boundaryPacket.inboundSurface.length > 0
              || boundaryPacket.upstreamSkeletonExcerpts.length > 0;
            const contractExtraSections: Record<string, string> = {
              'Unit Specification': JSON.stringify(unit, null, 2),
              'Concurrency Boundary': `Write ONLY inside \`${unit.targetPath}\`. Do not modify sibling unit crates or root workspace manifests; prerequisite crates are already present read-only in the workspace.`,
              ...(unitProvisionalTasks.length > 0
                ? {
                    'Provisional Unit Tasks (Authoritative Ownership Mapping Required)':
                      formatProvisionalUnitTasksSection(unitProvisionalTasks),
                  }
                : {}),
              ...(hasBoundaryContext
                ? { 'Pre-Sliced Cross-Unit Boundary Context ($0 Lore)': JSON.stringify(boundaryPacket, null, 2) }
                : {}),
              ...(unitSccCuts && unitSccCuts.length > 0
                ? { 'Intra-Unit SCC Seam Contracts': formatSccSeamContractsSection(unitSccCuts) }
                : {}),
              ...(unitSplits
                ? { 'Requested Submodule Splits': JSON.stringify(unitSplits, null, 2) }
                : {}),
            };

            for (let attempt = 1; attempt <= maxUnitAttempts; attempt++) {
              const prompt = await ctx.promptAssembler.assemble({
                role: 'contract-designer',
                unitId: unit.id,
                unit: {
                  architecture: `Unit \`${unit.id}\` (${unit.name}) -> \`${unit.targetPath}\`\nDepends on: ${unit.dependsOn.join(', ') || 'none'}\nSource files: ${unit.sourceFiles.join(', ')}`,
                  charterMd: ctx.charterMd,
                  patternsMd: ctx.patternsMd,
                },
                taskContext: {
                  targetFiles: [unit.targetPath],
                  extraSections: contractExtraSections,
                },
                ...(attempt > 1
                  ? {
                      diagnosticPack: {
                        attempt: attempt - 1,
                        reason:
                          lastOwnershipViolations.length > 0
                            ? `Previous contract-designer output failed deterministic task/placeholder ownership validation. Fix the ownership mappings, facadeFiles, or placeholder locations below inside \`${unit.targetPath}\` and end your response with a valid fenced \`aamf-json\` block.`
                            : `Previous contract-designer attempt failed (${lastError}). Inspect any files already created in \`${unit.targetPath}\`, finish any missing skeleton files, and end your response with a valid fenced \`aamf-json\` block.`,
                        ...(lastOwnershipViolations.length > 0 ? { commandOutput: lastError } : {}),
                        findings:
                          lastOwnershipViolations.length > 0
                            ? lastOwnershipViolations.map((v, idx) => ({
                                id: `stage2:${unit.id}:${v.code}:${idx}`,
                                severity: 'critical' as const,
                                category: v.code,
                                message: v.message,
                                ...(v.filePath ? { filePath: v.filePath } : {}),
                              }))
                            : [
                                {
                                  id: `stage2:${unit.id}:retry:${attempt}`,
                                  severity: 'critical' as const,
                                  category: 'contract-designer-output',
                                  message: lastError,
                                },
                              ],
                      },
                    }
                  : {}),
              });

              const res = await ctx.launcher.launch({
                role: 'contract-designer',
                stage: 'stage2',
                generation,
                prompt,
                cwd: unitLease.path,
                writableDirs: [unitLease.path, ...(unitLease.cacheDir ? [unitLease.cacheDir] : [])],
                readOnlyDirs: [ctx.spec.source.path],
                unitId: unit.id,
                attempt,
                mcpServers: ctx.getMcpServers(),
                signal: ctx.signal,
                extraEnv: unitLease.env,
              });

              if (res.ok) {
                const candidateTreeOid = await ctx.gitRepo.writeTreeFromDir(
                  unitLease.path,
                  ctx.excludeMatcher,
                );
                const candidateEntries = await ctx.gitRepo.readTreeEntries(candidateTreeOid);
                const existingFiles = new Set(
                  [...candidateEntries.keys()].map((p) => normalizeSourcePath(p)),
                );
                const ownershipCheck = validateUnitContractOwnership({
                  unit: provisionalUnitById.get(unit.id) ?? unit,
                  provisionalTasks: unitProvisionalTasks,
                  contractOutput: res.output,
                  languagePack: ctx.languagePack,
                  existingFiles,
                });
                if (ownershipCheck.valid) {
                  successOutput = res.output;
                  successTreeOid = candidateTreeOid;
                  break;
                }
                lastError = ownershipCheck.summary;
                lastOwnershipViolations = ownershipCheck.violations;
                if (attempt < maxUnitAttempts) {
                  ctx.logger.warn(
                    `Stage 2 contract-designer unit "${unit.id}" failed ownership validation on attempt ${attempt}/${maxUnitAttempts} (${ownershipCheck.violations.length} violation(s)); retrying in same worktree`,
                  );
                }
                continue;
              }
              lastError = res.error;
              lastOwnershipViolations = [];
              if (attempt < maxUnitAttempts) {
                ctx.logger.warn(
                  `Stage 2 contract-designer unit "${unit.id}" failed attempt ${attempt}/${maxUnitAttempts} (${lastError}); retrying in same worktree`,
                );
              }
            }

            if (!successOutput || !successTreeOid) {
              throw new Error(
                `Stage 2 contract-designer failed for unit "${unit.id}" after ${maxUnitAttempts} attempt(s): ${lastError}`,
              );
            }

            const unitResultTreeOid = successTreeOid;
            const unitDiffs = await ctx.gitRepo.diffTrees(unitBaseTreeOid, unitResultTreeOid);

            await mergeLock(async () => {
              const [baseEntries, latestEntries, unitEntries] = await Promise.all([
                ctx.gitRepo.readTreeEntries(unitBaseTreeOid),
                ctx.gitRepo.readTreeEntries(currentTreeOid),
                ctx.gitRepo.readTreeEntries(unitResultTreeOid),
              ]);

              for (const diff of unitDiffs) {
                const inOwnedUnit = isPathWithinUnit(diff.path, unit.targetPath);
                const baseEntry = baseEntries.get(diff.path);
                const latestEntry = latestEntries.get(diff.path);
                const unchangedSinceBase = baseEntry?.oid === latestEntry?.oid && baseEntry?.mode === latestEntry?.mode;
                const basenameOnly = diff.path.split('/').pop() ?? '';

                if (!inOwnedUnit && !unchangedSinceBase) {
                  if (SHARED_LOCKFILE_BASENAMES.has(basenameOnly)) {
                    continue;
                  }
                  ctx.logger.warn(
                    `Stage 2 unit "${unit.id}" touched non-owned path "${diff.path}" concurrently; ignoring out-of-unit overwrite`,
                  );
                  continue;
                }

                if (diff.status === 'D') {
                  latestEntries.delete(diff.path);
                } else {
                  const entry = unitEntries.get(diff.path);
                  if (entry) latestEntries.set(diff.path, entry);
                }
              }

              currentTreeOid = await ctx.gitRepo.buildTreeFromEntries(latestEntries);
              const unitPlaceholders: SkeletonPlaceholder[] = successOutput.placeholders.map((p) => ({
                unitId: unit.id,
                filePath: normalizeSourcePath(p.filePath),
                symbolName: p.symbol,
                description: p.description,
                ...(p.ownerTaskId ? { ownerTaskId: p.ownerTaskId } : {}),
              }));
              const normalizedSkelFiles = [...new Set(successOutput.skeletonFiles.map((f) => normalizeSourcePath(f)))];
              const normalizedTaskMappings: SkeletonTaskMapping[] = (successOutput.taskTargetMappings ?? []).map((m) => ({
                taskId: m.taskId,
                ownedPaths: [...new Set(m.ownedPaths.map((p) => normalizeSourcePath(p)))],
                ...(m.facadeFiles && m.facadeFiles.length > 0
                  ? { facadeFiles: [...new Set(m.facadeFiles.map((f) => normalizeSourcePath(f)))] }
                  : {}),
              }));
              const normalizedUnitSourceMappings: Record<string, string> = {};
              for (const [src, dst] of Object.entries(successOutput.sourceFileMappings ?? {})) {
                const nSrc = normalizeSourcePath(src);
                const nDst = normalizeSourcePath(dst);
                normalizedUnitSourceMappings[nSrc] = nDst;
                sourceFileMappings[nSrc] = nDst;
              }
              const normalizedUnitFacades = [...new Set((successOutput.facadeFiles ?? []).map((f) => normalizeSourcePath(f)))];

              unitFiles[unit.id] = normalizedSkelFiles;
              placeholders.push(...unitPlaceholders);
              for (const mapping of normalizedTaskMappings) {
                taskTargetMappings[mapping.taskId] = mapping;
              }
              if (normalizedUnitFacades.length > 0) {
                unitFacadeFiles[unit.id] = normalizedUnitFacades;
              }
              progressUnits[unit.id] = {
                skeletonFiles: normalizedSkelFiles,
                placeholders: unitPlaceholders,
                ...(Object.keys(normalizedUnitSourceMappings).length > 0
                  ? { sourceFileMappings: normalizedUnitSourceMappings }
                  : {}),
                ...(normalizedTaskMappings.length > 0
                  ? { taskTargetMappings: normalizedTaskMappings }
                  : {}),
                ...(normalizedUnitFacades.length > 0 ? { facadeFiles: normalizedUnitFacades } : {}),
              };
              completedUnitIds.add(unit.id);
              completedUnits += 1;

              await ctx.gitRepo.storeBaseline('stage2-progress', currentTreeOid);
              const snapshot: Stage2ProgressSnapshot = {
                generation,
                runPlanHash,
                currentTreeOid,
                units: progressUnits,
              };
              await writeJson(stage2ProgressPath, snapshot);

              ctx.logger.info(
                `Stage 2 contract-designer completed unit "${unit.id}" (${completedUnits}/${orderedUnits.length})`,
              );
            });
          } finally {
            await unitLease.release();
          }
        },
      });
    });

    const stage2Flow = defineFlow<PipelineContext>(
      `stage2-contracts:${runPlanHash.slice(0, 12)}`,
      nodes,
      'Stage 2 parallel contract-designer unit DAG',
    );
    const stage2Result = await new FlowRunner<PipelineContext>().run(stage2Flow, ctx, {
      concurrentNodes: true,
      concurrency: ctx.spec.agents.concurrency,
      signal: ctx.signal,
    });
    if (stage2Result.status !== 'completed') {
      throw new Error(
        `Stage 2 contract-designer DAG ended with status "${stage2Result.status}": ${stage2Result.error?.message ?? 'unknown error'}`,
      );
    }
  }

  // 3. Materialize composed skeleton tree, sync modules, verify build, and promote CoW seed
  const verifyLease = await ctx.worktreePool.acquire(baseCommit, {
    leaseId: `stage2-verify-${generation}-${Date.now()}`,
    cacheSeed: ctx.languagePack.cacheSeed,
  });

  try {
    await ctx.gitRepo.materializeTreeToDir(currentTreeOid, verifyLease.path);

    if (!skippedContracts && ctx.languagePack.syncModuleTree) {
      await ctx.languagePack.syncModuleTree(verifyLease.path, ctx.logger);
    }

    skeletonTreeOid = await ctx.gitRepo.writeTreeFromDir(verifyLease.path, ctx.excludeMatcher);

    // Verify buildable baseline under offline-verify confinement (with bounded resolver repair)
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
      const maxAttempts = skippedContracts ? 1 : 1 + STAGE2_MAX_BUILD_REPAIR_ROUNDS;
      let lastBuildError = 'unknown error';
      let buildPassed = false;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const gateRunner = new GateRunner({
          waivers: ctx.spec.policy.waivers,
          onGateResult: (r) => {
            ctx.ledger.recordGateResult(generation, {
              id: `stage2:${r.gateName}:${attempt}:${Date.now()}`,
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
          cwd: verifyLease.path,
          sandbox: ctx.sandbox,
          env: verifyLease.env,
          writableRoots: [verifyLease.path, ...(verifyLease.cacheDir ? [verifyLease.cacheDir] : [])],
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
        });

        const summary = await gateRunner.runAll(skeletonTreeOid, [
          bindGate(buildGate, { treeOid: skeletonTreeOid }, { gateKind: 'build' }),
        ]);
        if (summary.passed) {
          buildPassed = true;
          break;
        }

        const pack = buildDiagnosticPack(summary.failedResults);
        lastBuildError = summary.failedResults
          .flatMap((r) => r.findings.map((f) => f.message))
          .join('; ');
        if (attempt >= maxAttempts) break;

        ctx.logger.warn(`Stage 2 skeleton build failed (attempt ${attempt}); invoking resolver`);
        const repairPrompt = await ctx.promptAssembler.assemble({
          role: 'resolver',
          taskContext: {
            targetFiles: ctx.proposal.units.map((u) => u.targetPath),
          },
          diagnosticPack: {
            attempt,
            reason: 'Stage 2 composed workspace skeleton failed to compile. Fix cross-crate signature/manifest mismatches so the skeleton workspace compiles cleanly.',
            commandOutput: pack.commandOutput ?? pack.summary,
            findings: pack.findings.map((f) => ({
              id: f.id,
              severity: f.severity,
              category: f.category,
              message: f.message,
              ...(f.filePath ? { filePath: f.filePath } : {}),
              ...(f.line !== undefined ? { line: f.line } : {}),
            })),
          },
        });

        const repaired = await ctx.launcher.launch({
          role: 'resolver',
          stage: 'stage2',
          generation,
          prompt: repairPrompt,
          cwd: verifyLease.path,
          writableDirs: [verifyLease.path, ...(verifyLease.cacheDir ? [verifyLease.cacheDir] : [])],
          readOnlyDirs: [ctx.spec.source.path],
          attempt,
          mcpServers: ctx.getMcpServers(),
          signal: ctx.signal,
          extraEnv: verifyLease.env,
        });
        if (!repaired.ok) {
          lastBuildError = `Stage 2 skeleton resolver failed: ${repaired.error}`;
          break;
        }
        if (ctx.languagePack.syncModuleTree) {
          await ctx.languagePack.syncModuleTree(verifyLease.path, ctx.logger);
        }
        skeletonTreeOid = await ctx.gitRepo.writeTreeFromDir(verifyLease.path, ctx.excludeMatcher);
      }

      if (!buildPassed) {
        throw new Error(`Stage 2 skeleton build verification failed: ${lastBuildError}`);
      }
    }

    // 4. Promote verified CoW build-cache seed if language pack declares cacheSeed
    if (ctx.languagePack.cacheSeed && verifyLease.cacheDir) {
      const lockfileHashes = await hashLockfiles(verifyLease.path, ctx.languagePack.cacheSeed.lockfiles);
      cacheKey = computeCacheSeedKey({
        toolchainVersion: ctx.languagePack.id,
        lockfileHashes,
        buildProfile: 'default',
      });
      cacheSeedPromoted = await ctx.worktreePool.promoteSeed(
        verifyLease.cacheDir,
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
          boundarySkeletons[relPath] = await readFile(join(verifyLease.path, relPath), 'utf-8');
        } catch {
          // Optional file missing on disk; omit from prefix
        }
      }
      ctx.promptAssembler.registerUnitPrefix(unit.id, {
        architecture: `Unit \`${unit.id}\` (${unit.name}) at \`${unit.targetPath}\`\nDepends on: ${unit.dependsOn.join(', ') || 'none'}`,
        boundarySkeletons,
        charterMd: ctx.charterMd,
        patternsMd: ctx.patternsMd,
      });
    }
  } finally {
    await verifyLease.release();
  }

  // 5. Freeze executable plan ONCE against real target skeleton layout
  const skeletonInventory: SkeletonInventory = {
    unitFiles,
    placeholders,
    ...(Object.keys(sourceFileMappings).length > 0 ? { sourceFileMappings } : {}),
    ...(Object.keys(taskTargetMappings).length > 0 ? { taskTargetMappings } : {}),
    ...(Object.keys(unitFacadeFiles).length > 0 ? { unitFacadeFiles } : {}),
  };
  const allUnitsContracted =
    !skippedContracts && contractedUnitIds.length === ctx.proposal.units.length;
  const frozen = freezeExecutablePlan(
    ctx.proposal,
    ctx.sourceIndex.graph,
    ctx.spec,
    skeletonInventory,
    {
      maxLinesPerTask: ctx.spec.pipeline.maxLinesPerTask,
      coalesceSmallTasks: ctx.spec.pipeline.coalesceSmallTasks,
      requireExplicitContractOwnership: allUnitsContracted,
    },
  );

  // Persist frozen units, tasks, and placeholder obligations into SQLite + ObligationLedger
  // (retiring any stale skeleton-placeholder obligations from prior generations/plans).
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
  for (const ob of frozen.placeholderObligations) {
    ctx.obligationLedger.seedPlaceholders([
      {
        id: ob.id,
        subject: ob.subject,
        ownerTaskId: ob.ownerTaskId,
        unitId: ob.unitId,
      },
    ]);
    ctx.ledger.upsertObligation(generation, ob);
  }

  // Track intra-unit cycle placeholder obligations when tasks carry deferredCycleDeps
  // without an upfront Stage 2 skeleton (must be discharged before unit certification).
  const contractedUnitSet = new Set(contractedUnitIds);
  for (const task of frozen.plan.tasks) {
    if (!task.deferredCycleDeps || task.deferredCycleDeps.length === 0) continue;
    if (contractedUnitSet.has(task.unitId)) continue;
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

  // Write frozen plan artifacts & pin plan baseline ref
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
    contractedUnitIds,
    ...(cacheKey !== undefined ? { cacheKey } : {}),
    cacheSeedPromoted,
  };
  ctx.stage2 = output;
  await ctx.progress.writeSnapshot(ctx.stateDir);
  return output;
}
