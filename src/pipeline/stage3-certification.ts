import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  type PriorityWorkerPool,
  type PriorityWorkerLease,
  type Stage3SchedulePriorities,
  type WorkPriorityKey,
} from '../analysis/index.js';
import { type ApiChangeRequest } from '../agents/index.js';
import {
  resolvePolicySpec,
  type CompilationUnitSpec,
  type EvidenceClass,
  type FrozenPlan,
  type GateFinding,
  type GateResult,
} from '../spec/index.js';
import {
  GateRunner,
  bindGate,
  buildDiagnosticPack,
  buildUnitAuditShards,
  chunkAuditFindings,
  createCommandGate,
  determineUnitCertificationStatus,
  externalDepsGuardGate,
  extractChangedDiffInfo,
  filterCausalReauditFindings,
  getStructuralBlockingAuditFindings,
  isBlockingFinding,
  partitionSinglePassUnitAuditFiles,
  prohibitedDepsGate,
  routeAuditFindings,
  stubAndFfiPolicyGate,
  type AuditFileInfo,
  type BoundGateStep,
  type ChangedDiffInfo,
} from '../verification/index.js';
import { type WorktreeLease } from '../workspace/index.js';
import { type ApiEvolutionCoordinator, type ApiEvolutionBudget } from './api-evolution.js';
import {
  launchStageAgent,
  auditorOutputToGateResult,
  buildUnitWiringDepConstraints,
  expandUnitCommand,
  isPathInsidePrefix,
  overlayScopedDelta,
  resolveUnitPackageName,
  runWithSpan,
  type PipelineContext,
} from './types.js';
import {
  buildUnitStructuralGuidance,
  normPath,
  finalizeScopedUnitEdit,
  isPreservablePartialResolver,
  applyOffline,
  readFilesFromWorktree,
  readManifestFiles,
  recordGateResultsToLedger,
  launchUnitResolver,
} from './stage3-shared.js';

const UNIT_AUDIT_RESOLVER_CHUNK_SIZE = 8;
const MAX_UNIT_AUDIT_DET_REPAIR_ATTEMPTS = 2;
const UNIT_AUDIT_RECALL_SAMPLE_RATE = 0.15;

function buildApiEvolutionConstraintSection(
  notes: readonly string[],
): { readonly extraSections: Readonly<Record<string, string>> } | Record<string, never> {
  return notes.length > 0
    ? { extraSections: { 'API Evolution Constraints': notes.map((n) => `- ${n}`).join('\n') } }
    : {};
}

interface UnitGateOutcome {
  readonly certStatus: 'certified' | 'provisional';
  readonly evidenceClass: EvidenceClass;
  readonly treeOid: string;
  readonly checks: readonly GateResult[];
  readonly openAuditDebt: readonly GateFinding[];
}

async function collectUnitAuditFiles(
  ctx: PipelineContext,
  unit: CompilationUnitSpec,
  worktreePath: string,
  treeOid: string,
): Promise<AuditFileInfo[]> {
  const entries = await ctx.gitRepo.readTreeEntries(treeOid);
  const files: AuditFileInfo[] = [];
  for (const relPath of [...entries.keys()].sort()) {
    if (!isPathInsidePrefix(relPath, unit.targetPath)) continue;
    const base = basename(relPath);
    if (ctx.languagePack.manifestNames.includes(base)) continue;
    try {
      const text = await readFile(join(worktreePath, relPath), 'utf-8');
      files.push({ path: relPath, estimatedLines: text.split(/\r?\n/).length });
    } catch {
      // Binary file; skip
    }
  }
  return files;
}

interface UnitGateResults {
  readonly passed: boolean;
  readonly results: readonly GateResult[];
  readonly failedResults: readonly GateResult[];
  readonly evidenceClass: EvidenceClass;
}

export async function runUnitDeterministicGates(
  ctx: PipelineContext,
  unit: CompilationUnitSpec,
  worktreePath: string,
  treeOid: string,
  env: Readonly<Record<string, string>>,
  cacheDir: string | undefined,
  workspacePackageNames: readonly string[],
): Promise<UnitGateResults> {
  return runWithSpan(
    ctx,
    { stage: 3, kind: 'unit-gate-det', unitId: unit.id, label: `Unit deterministic gates: ${unit.id}` },
    () => runUnitDeterministicGatesImpl(ctx, unit, worktreePath, treeOid, env, cacheDir, workspacePackageNames),
  );
}

async function runUnitDeterministicGatesImpl(
  ctx: PipelineContext,
  unit: CompilationUnitSpec,
  worktreePath: string,
  treeOid: string,
  env: Readonly<Record<string, string>>,
  cacheDir: string | undefined,
  workspacePackageNames: readonly string[],
): Promise<UnitGateResults> {
  const policy = resolvePolicySpec(ctx.spec.policy);
  const unitPkg = await resolveUnitPackageName(ctx.languagePack, worktreePath, unit);
  const writableRoots = [worktreePath, ...(cacheDir ? [cacheDir] : [])];
  const manifests = await readManifestFiles(ctx, worktreePath, treeOid);

  // Collect unit source files for stub/FFI check
  const entries = await ctx.gitRepo.readTreeEntries(treeOid);
  const unitFilePaths = [...entries.keys()].filter((p) => isPathInsidePrefix(p, unit.targetPath));
  const unitFiles = await readFilesFromWorktree(worktreePath, unitFilePaths);

  const steps: BoundGateStep[] = [
    // Zero unresolved intra-unit placeholder obligations check
    {
      name: `unit-placeholders:${unit.id}`,
      tier: 0,
      gateKind: 'static',
      run: async (): Promise<GateResult> => {
        const start = Date.now();
        const openPlaceholders = ctx.obligationLedger.list({
          kind: 'skeleton-placeholder',
          unitId: unit.id,
          status: 'open',
        });
        const findings: GateFinding[] = openPlaceholders.map((ob) => ({
          id: `unit-placeholder:${ob.id}`,
          severity: 'critical',
          category: 'unresolved-placeholder',
          message: `Unresolved intra-unit placeholder obligation "${ob.id}" (${ob.subject}) must be discharged before unit certification`,
        }));
        return {
          gateName: `unit-placeholders:${unit.id}`,
          tier: 0,
          passed: findings.length === 0,
          treeOid,
          durationMs: Date.now() - start,
          findings,
          evidence: { gateKind: 'static', openPlaceholders: openPlaceholders.length },
        };
      },
    },
    bindGate(
      prohibitedDepsGate,
      {
        treeOid,
        manifests,
        prohibitedDependencies: policy.prohibitedDependencies,
        languagePack: ctx.languagePack,
        waivers: policy.waivers,
      },
      { gateKind: 'static' },
    ),
    bindGate(
      externalDepsGuardGate,
      {
        treeOid,
        manifests,
        allowExternalDependencies: policy.allowExternalDependencies,
        allowedDependencies: policy.allowedDependencies,
        workspacePackageNames,
        waivers: policy.waivers,
      },
      { gateKind: 'static' },
    ),
    bindGate(
      stubAndFfiPolicyGate,
      {
        treeOid,
        files: unitFiles,
        languagePack: ctx.languagePack,
        policy,
      },
      { gateKind: 'static' },
    ),
  ];

  const buildTpl = ctx.spec.target.commands.unitBuild ?? ctx.spec.target.commands.build;
  let unitBuildPassed = false;
  let unitBoundaryCheckPassed = true;
  const effectiveBuildCmd = buildTpl ? applyOffline(ctx, expandUnitCommand(buildTpl, unitPkg)) : undefined;
  if (effectiveBuildCmd) {
    const unitBuildGate = createCommandGate({
      name: `unit-build:${unit.id}`,
      tier: 2,
      kind: 'build',
      command: effectiveBuildCmd,
      cwd: worktreePath,
      sandbox: ctx.sandbox,
      env,
      writableRoots,
      timeoutMs: ctx.spec.verification.commandTimeoutMs,
      signal: ctx.signal,
      targetLanguage: ctx.spec.target.language,
      customPacks: ctx.spec.languages,
    });
    steps.push({
      name: unitBuildGate.name,
      tier: 2,
      gateKind: 'build',
      run: async (): Promise<GateResult> => {
        const res = await unitBuildGate.run({ treeOid });
        unitBuildPassed = res.passed;
        return res;
      },
    });
  }

  const boundaryCheckTpl = ctx.spec.target.commands.unitBoundaryCheck;
  if (boundaryCheckTpl && (unit.isPublicBoundary || Boolean(unit.externalContract))) {
    const boundaryCheckCmd = applyOffline(ctx, expandUnitCommand(boundaryCheckTpl, unitPkg));
    const boundaryCheckGate = createCommandGate({
      name: `unit-boundary-check:${unit.id}`,
      tier: 2,
      kind: 'build',
      command: boundaryCheckCmd,
      cwd: worktreePath,
      sandbox: ctx.sandbox,
      env: {
        ...env,
        AAMF_UNIT_ID: unit.id,
        AAMF_UNIT_PACKAGE: unitPkg,
        AAMF_UNIT_PATH: unit.targetPath,
      },
      writableRoots,
      timeoutMs: ctx.spec.verification.commandTimeoutMs,
      signal: ctx.signal,
      targetLanguage: ctx.spec.target.language,
      customPacks: ctx.spec.languages,
    });
    steps.push({
      name: boundaryCheckGate.name,
      tier: 2,
      gateKind: 'contract-witness',
      run: async (): Promise<GateResult> => {
        const res = await boundaryCheckGate.run({ treeOid });
        unitBoundaryCheckPassed = res.passed;
        return res;
      },
    });
  }

  const testTpl = ctx.spec.target.commands.unitTest ?? ctx.spec.target.commands.test;
  if (testTpl) {
    steps.push(
      bindGate(
        createCommandGate({
          name: `unit-test:${unit.id}`,
          tier: 2,
          kind: 'test',
          command: applyOffline(ctx, expandUnitCommand(testTpl, unitPkg)),
          cwd: worktreePath,
          sandbox: ctx.sandbox,
          env,
          writableRoots,
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
        }),
        { treeOid },
        { gateKind: 'test', waiverScope: unit.id },
      ),
    );
  }

  if (ctx.spec.target.commands.lint) {
    steps.push(
      bindGate(
        createCommandGate({
          name: `unit-lint:${unit.id}`,
          tier: 2,
          kind: 'lint',
          command: applyOffline(ctx, ctx.spec.target.commands.lint),
          cwd: worktreePath,
          sandbox: ctx.sandbox,
          env,
          writableRoots,
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
          unitPackageName: unitPkg,
          relaxDeadCode: !policy.strictDeadCodeLint,
        }),
        { treeOid },
        { gateKind: 'lint' },
      ),
    );
  }

  const baselineDir = ctx.oracleBaselineDir ?? join(ctx.stateDir, 'oracle-baseline');
  const hasSliceOracle = Boolean(ctx.spec.oracle.sliceCommands?.[unit.id]);
  const hasUnitOracle = Boolean(ctx.spec.oracle.unitCommand);

  if (hasSliceOracle) {
    steps.push({
      name: `oracle-slice:${unit.id}`,
      tier: 2,
      gateKind: 'oracle',
      run: () =>
        ctx.oracleRunner.verifyTarget(worktreePath, baselineDir, {
          treeOid,
          mode: 'slice',
          unitId: unit.id,
          sourceRoot: ctx.spec.source.path,
          sourceFingerprint: ctx.sourceIndex?.fingerprint,
          requireBaselineManifest: ctx.oracleBaselineDir !== undefined,
          env,
          signal: ctx.signal,
        }),
    });
  }

  if (hasUnitOracle) {
    steps.push({
      name: `oracle-unit:${unit.id}`,
      tier: 2,
      gateKind: 'oracle',
      run: () =>
        ctx.oracleRunner.verifyTarget(worktreePath, baselineDir, {
          treeOid,
          mode: 'unit',
          unitId: unit.id,
          sourceRoot: ctx.spec.source.path,
          sourceFingerprint: ctx.sourceIndex?.fingerprint,
          requireBaselineManifest: ctx.oracleBaselineDir !== undefined,
          env,
          signal: ctx.signal,
        }),
    });
  }

  if ((unit.externalContract || unit.isPublicBoundary) && effectiveBuildCmd) {
    steps.push({
      name: `contract-witness:${unit.id}`,
      tier: 2,
      gateKind: 'contract-witness',
      run: async (): Promise<GateResult> => {
        const witnessPassed = unitBuildPassed && unitBoundaryCheckPassed;
        return {
          gateName: `contract-witness:${unit.id}`,
          tier: 2,
          passed: witnessPassed,
          treeOid,
          durationMs: 0,
          findings: witnessPassed
            ? []
            : [{
                id: `contract-witness:${unit.id}:witness-failed`,
                severity: 'critical',
                category: 'contract-witness-failure',
                message: !unitBuildPassed
                  ? `Public boundary witness '${unit.id}' failed because unit-build did not pass`
                  : `Public boundary witness '${unit.id}' failed because unit-boundary-check did not pass`,
              }],
          evidence: {
            gateKind: 'contract-witness',
            boundaryId: unit.id,
            witnessCommand: effectiveBuildCmd,
            reusedGate: `unit-build:${unit.id}`,
            exitCode: witnessPassed ? 0 : 1,
          },
        };
      },
    });
  }

  const runner = new GateRunner({ waivers: policy.waivers });
  const summary = await runner.runAll(treeOid, steps);
  const slicePassed = hasSliceOracle && summary.results.some((r) => r.gateName === `oracle-slice:${unit.id}` && r.passed);
  const unitOraclePassed = hasUnitOracle && summary.results.some((r) => r.gateName === `oracle-unit:${unit.id}` && r.passed);
  const evidenceClass: EvidenceClass = slicePassed
    ? 'differential-oracle'
    : unitOraclePassed
      ? 'unit-oracle'
      : 'unit-tests-only';

  return {
    passed: summary.passed,
    results: summary.results,
    failedResults: summary.failedResults,
    evidenceClass,
  };
}

const NON_CODE_AUDIT_CATEGORIES: ReadonlySet<string> = new Set([
  'audit-error',
  'semantic-audit-incomplete-coverage',
  'semantic-audit-empty-coverage',
  'semantic-audit-not-checked',
]);

interface AuditSweepOptions {
  readonly frozenQueue?: readonly GateFinding[];
  /** Still-unresolved findings entering this re-audit round (defaults to `frozenQueue`). */
  readonly activeFindings?: readonly GateFinding[];
  readonly resolverChangedFiles?: ReadonlySet<string>;
  readonly resolverDiffInfo?: ChangedDiffInfo;
  readonly auditedFileBlobs?: Readonly<Record<string, string>>;
  /** Retry individual shards that fail with non-code auditor errors once before finalizing. */
  readonly retryFailedShardsOnce?: boolean;
  readonly workerPool: PriorityWorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
  /** Releases the caller's held unit slot (invoked once shard 0 completes in multi-shard sweeps). */
  readonly releaseSlot?: () => void;
  /** True when the caller currently holds a unit worker slot on entry. */
  readonly callerHoldsSlot?: boolean;
}

interface AuditSweepResult {
  readonly gateResults: readonly GateResult[];
  readonly inUnitBlockingFindings: readonly GateFinding[];
  readonly apiChangeRequests: readonly ApiChangeRequest[];
}

async function runShardedUnitAuditSweep(
  ctx: PipelineContext,
  plan: FrozenPlan,
  unit: CompilationUnitSpec,
  worktreePath: string,
  treeOid: string,
  attempt: number,
  options: AuditSweepOptions,
): Promise<AuditSweepResult> {
  return runWithSpan(
    ctx,
    {
      stage: 3,
      kind: 'unit-gate-audit',
      unitId: unit.id,
      label: `Unit audit sweep ${attempt}: ${unit.id}`,
      meta: { attempt },
    },
    (auditSpanId) => runShardedUnitAuditSweepImpl(ctx, plan, unit, worktreePath, treeOid, attempt, options, auditSpanId),
  );
}

async function runShardedUnitAuditSweepImpl(
  ctx: PipelineContext,
  plan: FrozenPlan,
  unit: CompilationUnitSpec,
  worktreePath: string,
  treeOid: string,
  attempt: number,
  options: AuditSweepOptions,
  auditSpanId: string,
): Promise<AuditSweepResult> {
  const generation = ctx.getGeneration();
  const auditFiles = await collectUnitAuditFiles(ctx, unit, worktreePath, treeOid);
  const isReaudit = options.frozenQueue !== undefined && options.frozenQueue.length > 0;
  const openUnitObligations = ctx.obligationLedger.list({ unitId: unit.id, status: 'open' });

  let filesForFullAudit: readonly AuditFileInfo[] = auditFiles;
  let skippedCleanAuditedFiles: readonly string[] = [];
  if (!isReaudit && options.auditedFileBlobs && Object.keys(options.auditedFileBlobs).length > 0) {
    const treeEntries = await ctx.gitRepo.readTreeEntries(treeOid);
    const blobOids = new Map<string, string>();
    for (const [rel, entry] of treeEntries) blobOids.set(rel, entry.oid);
    const partitioned = partitionSinglePassUnitAuditFiles({
      planHash: plan.planHash,
      unit,
      auditFiles,
      currentBlobOids: blobOids,
      auditedFileBlobs: options.auditedFileBlobs,
      unitRootBarrels: ctx.languagePack.unitRootBarrels,
      openUnitObligations,
      recallSampleRate: UNIT_AUDIT_RECALL_SAMPLE_RATE,
    });
    filesForFullAudit = partitioned.fullAuditFiles;
    skippedCleanAuditedFiles = partitioned.skippedCleanAuditedFiles;
    if (skippedCleanAuditedFiles.length > 0) {
      ctx.logger.info(
        `Stage 3 unit "${unit.id}" Sweep 1 single-pass partition: ${filesForFullAudit.length} file(s) in full audit, ${skippedCleanAuditedFiles.length} unchanged task-audited file(s) covered by Seam Audit (+${Math.round(UNIT_AUDIT_RECALL_SAMPLE_RATE * 100)}% recall sample)`,
      );
    }
  }

  const baseShards = filesForFullAudit.length > 0 ? buildUnitAuditShards(filesForFullAudit) : [];
  type InternalShard = {
    readonly shardIndex: number;
    readonly totalShards: number;
    readonly label: string;
    readonly files: readonly string[];
    readonly estimatedLines: number;
    readonly isSeamAudit?: boolean;
  };
  const allShards: InternalShard[] = baseShards.map((s) => ({ ...s }));
  if (skippedCleanAuditedFiles.length > 0) {
    const seamIndex = allShards.length;
    const total = seamIndex + 1;
    allShards.push({
      shardIndex: seamIndex,
      totalShards: total,
      label: `integration-seam (${total}/${total})`,
      files: [unit.targetPath],
      estimatedLines: 0,
      isSeamAudit: true,
    });
  }
  const shards: InternalShard[] =
    allShards.length > 0
      ? allShards.map((s, idx) => ({ ...s, shardIndex: idx, totalShards: allShards.length }))
      : buildUnitAuditShards(auditFiles);
  const gateResults: GateResult[] = [];
  const rawInUnitFindings: GateFinding[] = [];
  const apiChangeRequests: ApiChangeRequest[] = [];

  const activeReauditFindings = options.activeFindings ?? options.frozenQueue ?? [];

  // Multi-shard re-audit shard selection:
  // Scope to shards owning still-unresolved `activeFindings` OR files modified by this round's
  // resolver (never re-running already-clean Sweep-1 shards whose files were untouched).
  // Fall back fail-closed to ALL shards whenever any active finding lacks a filePath or nothing matches.
  let shardsToRun = shards;
  if (isReaudit && shards.length > 1) {
    const hasUnscopedActive = activeReauditFindings.some((f) => !f.filePath);
    if (!hasUnscopedActive) {
      const relevant = [
        ...activeReauditFindings.map((f) => f.filePath!).map(normPath),
        ...[...(options.resolverChangedFiles ?? [])].map(normPath),
      ];
      const matched = shards.filter((shard) =>
        shard.files.some((f) => {
          const nf = normPath(f);
          return relevant.some(
            (rel) => nf === rel || isPathInsidePrefix(nf, rel) || isPathInsidePrefix(rel, nf),
          );
        }),
      );
      if (matched.length > 0) {
        shardsToRun = matched;
      }
    }
  }

  if (shardsToRun.length > 1) {
    ctx.logger.info(
      `Stage 3 unit "${unit.id}" running ${shardsToRun.length} audit shard(s) concurrently`,
    );
  } else if (isReaudit && shards.length > 1 && shardsToRun.length === 1) {
    ctx.logger.info(
      `Stage 3 unit "${unit.id}" re-auditing 1/${shards.length} affected shard (${shardsToRun[0]!.label})`,
    );
  }

  const prepareShard = async (
    shard: InternalShard,
    shardAttempt: number,
    isShardRetry: boolean,
  ) => {
    const gateName = shard.isSeamAudit
      ? `unit-audit:${unit.id}:seam`
      : shards.length === 1
        ? `unit-audit:${unit.id}`
        : `unit-audit:${unit.id}:shard-${shard.shardIndex + 1}`;
    const prepared = { shard, gateName, shardAttempt, isShardRetry, auditStart: Date.now() };
    if (ctx.signal?.aborted) return { ...prepared, prompt: undefined };

    const extraSections: Record<string, string> = {
      'Unit Gate Scope': shard.isSeamAudit
        ? [
            `Cross-Task Integration & Seam Audit for compilation unit "${unit.id}" (${unit.name}) at \`${unit.targetPath}\` on pinned tree ${treeOid}.`,
            `The following ${skippedCleanAuditedFiles.length} file(s) already passed immediate task-level audit unchanged: ${skippedCleanAuditedFiles.join(', ')}.`,
            'Focus strictly on cross-module integration seams, public barrel re-exports, shared types/state consistency across sibling files, wiring completeness, and any unit-wide contract gaps rather than repeating single-file line-by-line reviews.',
          ].join('\n')
        : [
            `Audit compilation unit "${unit.id}" (${unit.name}) at \`${unit.targetPath}\` — shard ${shard.label} on pinned tree ${treeOid}.`,
            `Inspect ONLY files inside \`${unit.targetPath}\` (assigned shard files: ${shard.files.join(', ') || unit.targetPath}).`,
            isReaudit
              ? 'Re-audit ONLY the frozen finding queue F_0 below. Report a new finding ONLY if you provide a concrete `causedByChange` referencing a file/symbol modified by the resolver.'
              : 'Sweep 1: inspect EVERY assigned shard file and list all of them in `coverage.checkedFiles`; report EVERY genuine critical/major defect in this shard together in one complete batch.',
          ].join('\n'),
      ...buildUnitStructuralGuidance(unit),
    };
    if (isReaudit) {
      extraSections['Prior Unit Gate Audit Findings (Frozen Queue F_0)'] = activeReauditFindings
        .map((f) => `- [${f.severity}/${f.category}] \`${f.id}\`${f.filePath ? ` (${f.filePath}${f.line ? `:${f.line}` : ''})` : ''}: ${f.message}`)
        .join('\n');
    }
    if (isShardRetry) {
      extraSections['Audit Retry Context'] =
        'The previous read-only audit invocation for this shard failed with a transient runtime or provider error. Perform a standard defensive code-migration parity audit of the assigned shard files.';
    }

    const prompt = await ctx.promptAssembler.assemble({
      role: 'auditor',
      unitId: unit.id,
      taskContext: {
        targetFiles: shard.files.length > 0 ? [...shard.files] : [unit.targetPath],
        obligations: openUnitObligations,
        extraSections,
      },
    });

    return { ...prepared, prompt };
  };

  type PreparedShard = Awaited<ReturnType<typeof prepareShard>>;

  const executePreparedShard = async (prepared: PreparedShard, slot: 'held' | 'queued') => {
    const { shard, gateName, shardAttempt, isShardRetry, auditStart, prompt } = prepared;
    const run = async () => {
      if (!prompt || ctx.signal?.aborted) return undefined;
      return runWithSpan(
        ctx,
        {
          stage: 3,
          kind: 'unit-audit-shard',
          ...(auditSpanId ? { parentSpanId: auditSpanId } : {}),
          unitId: unit.id,
          label: `Audit shard ${shard.label}: ${unit.id}`,
          meta: {
            shardIndex: shard.shardIndex,
            totalShards: shard.totalShards,
            attempt: shardAttempt,
            retry: isShardRetry,
          },
        },
        () => launchStageAgent(ctx, {
          role: 'auditor',
          stage: 3,
          generation,
          prompt,
          workspace: worktreePath,
          unitId: unit.id,
          attempt: shardAttempt,
        }),
      );
    };
    let launched;
    try {
      if (slot === 'held') {
        launched = await run();
      } else if (!ctx.signal?.aborted) {
        const priority = options.schedulePriorities.getUnitGatePriority(
          unit.id,
          `audit:${shardAttempt}:${shard.shardIndex}${isShardRetry ? ':retry' : ''}`,
        );
        launched = await options.workerPool.run(priority, run, ctx.signal);
      }
    } catch (error) {
      if (!ctx.signal?.aborted) throw error;
    }
    return { shard, gateName, launched, durationMs: Date.now() - auditStart };
  };

  const evaluateShardOutcome = async (outcome: Awaited<ReturnType<typeof executePreparedShard>>) => {
    const { shard, gateName, launched, durationMs } = outcome;
    // Issue 1: Never pass !launched.ok audit-error through filterCausalReauditFindings;
    // treat launch failure or cancellation as a hard audit failure preserving frozenQueue as unresolved!
    if (!launched || !launched.ok) {
      const errMessage = launched ? launched.error : 'Audit shard cancelled';
      const errFinding: GateFinding = {
        id: `${gateName}:error`,
        severity: 'critical',
        category: 'audit-error',
        message: errMessage,
        ...(shard.files.length > 0 ? { filePath: shard.files[0] } : {}),
      };
      const failedResult: GateResult = {
        gateName,
        tier: 2,
        passed: false,
        treeOid,
        durationMs,
        findings: [errFinding],
        evidence: { gateKind: 'semantic-audit', status: 'failed' },
      };
      const cancelled = launched?.errorKind === 'cancelled' || Boolean(ctx.signal?.aborted);
      return {
        gateResults: [failedResult] as readonly GateResult[],
        blockingFindings: (isReaudit && activeReauditFindings.length > 0
          ? activeReauditFindings
          : [errFinding]) as readonly GateFinding[],
        outOfUnitFindings: [] as ReturnType<typeof routeAuditFindings>['outOfUnitFindings'],
        apiChangeRequest: undefined as ApiChangeRequest | undefined,
        retryableNonCodeCategories: cancelled ? [] : ['audit-error'],
      };
    }

    const rawResult = auditorOutputToGateResult(gateName, 2, treeOid, durationMs, launched.output);
    // Host-enforced finding routing: route ONLY critical/major out-of-unit findings (Issue 7)
    // BEFORE reaching this unit's resolver!
    const routed = routeAuditFindings(rawResult.findings, unit.targetPath, plan.units);

    // Apply causal re-audit filter on re-audit sweeps
    let effectiveInUnit = routed.inUnitFindings;
    if (isReaudit) {
      const frozenIds = new Set([
        ...(options.frozenQueue ?? []).map((f) => f.id),
        ...activeReauditFindings.map((f) => f.id),
      ]);
      effectiveInUnit = filterCausalReauditFindings(
        routed.inUnitFindings,
        frozenIds,
        options.resolverChangedFiles ?? new Set<string>(),
        options.resolverDiffInfo?.changedSymbols ?? new Set<string>(),
        options.resolverDiffInfo?.changedLinesByFile,
      ).retainedFindings;
    }

    const blockingInUnit = effectiveInUnit.filter(isBlockingFinding);
    const enforceFullShardCoverage = !isReaudit && !shard.isSeamAudit && shard.files.length > 6;
    const enforced = await new GateRunner({ waivers: ctx.spec.policy.waivers }).runAll(treeOid, [
      {
        name: gateName,
        tier: 2,
        gateKind: 'semantic-audit',
        ...(enforceFullShardCoverage ? { expectedCheckedFiles: shard.files } : {}),
        run: async () => ({
          ...rawResult,
          passed: blockingInUnit.length === 0,
          findings: [...effectiveInUnit],
        }),
      },
    ]);

    const enforcedBlocking = enforced.results.flatMap((r) =>
      r.findings.filter(isBlockingFinding),
    );
    const retryableNonCodeCategories =
      enforcedBlocking.length > 0 && enforcedBlocking.every((f) => NON_CODE_AUDIT_CATEGORIES.has(f.category))
        ? enforcedBlocking.map((f) => f.category)
        : [];

    return {
      gateResults: enforced.results,
      blockingFindings: enforcedBlocking,
      outOfUnitFindings: routed.outOfUnitFindings,
      apiChangeRequest: launched.output.apiChangeRequest,
      retryableNonCodeCategories,
    };
  };

  let slotStillHeld = Boolean(options.callerHoldsSlot);
  const launchShards = (prepared: readonly PreparedShard[]) => {
    const queued = (item: PreparedShard) => executePreparedShard(item, 'queued');
    if (!slotStillHeld || prepared.length === 0) return prepared.map(queued);

    // Enqueue siblings before starting shard zero. At concurrency one they
    // need its slot to finish; a sole shard keeps the slot through publication.
    const siblings = prepared.slice(1).map(queued);
    const first = executePreparedShard(prepared[0]!, 'held');
    if (siblings.length === 0) return [first];
    return [first.finally(() => {
      slotStillHeld = false;
      options.releaseSlot?.();
    }), ...siblings];
  };

  const preparedShards = await Promise.all(
    shardsToRun.map((shard) => prepareShard(shard, attempt, false)),
  );
  const shardLaunchPromises = launchShards(preparedShards);
  const evaluatedShards = await Promise.all(
    shardLaunchPromises.map(async (launchPromise, idx) => ({
      shard: shardsToRun[idx]!,
      evaluated: await evaluateShardOutcome(await launchPromise),
    })),
  );

  // Targeted per-shard retry on transient non-code auditor errors (e.g. provider refusal
  // or incomplete positive coverage evidence) without re-running healthy sibling shards.
  if (options.retryFailedShardsOnce && !ctx.signal?.aborted) {
    const failedIndices = evaluatedShards
      .map((entry, idx) => (entry.evaluated.retryableNonCodeCategories.length > 0 ? idx : -1))
      .filter((idx) => idx >= 0);

    if (failedIndices.length > 0) {
      const failedCategories = new Set(
        failedIndices.flatMap((idx) => evaluatedShards[idx]!.evaluated.retryableNonCodeCategories),
      );
      ctx.logger.warn(
        `Unit "${unit.id}" audit sweep ${attempt} hit non-code auditor failure on ${failedIndices.length}/${evaluatedShards.length} shard(s) (${[...failedCategories].join(', ')}); retrying failed shard(s) once without invoking resolver`,
      );
      const retriedPrepared = await Promise.all(
        failedIndices.map((idx) => prepareShard(evaluatedShards[idx]!.shard, attempt + 1, true)),
      );
      const retryLaunchPromises = launchShards(retriedPrepared);
      const retried = await Promise.all(
        retryLaunchPromises.map(async (p) => evaluateShardOutcome(await p)),
      );
      for (let i = 0; i < failedIndices.length; i++) {
        evaluatedShards[failedIndices[i]!]!.evaluated = retried[i]!;
      }
    }
  }

  // Phase 2: Sequential deterministic fan-in in ascending shardIndex order.
  for (const { evaluated } of evaluatedShards) {
    if (evaluated.apiChangeRequest) {
      apiChangeRequests.push(evaluated.apiChangeRequest);
    }

    for (const outFinding of evaluated.outOfUnitFindings) {
      if (outFinding.finding.severity === 'minor') continue;
      const obId = `routed-audit:${outFinding.target}:${outFinding.owningUnitId ?? 'stage4'}:${outFinding.finding.id}`;
      if (!ctx.obligationLedger.get(obId)) {
        const seeded = ctx.obligationLedger.seed([
          {
            id: obId,
            kind: 'audit-debt',
            subject: `${outFinding.finding.filePath ?? 'workspace'}: ${outFinding.finding.message}`,
            ...(outFinding.owningUnitId ? { unitId: outFinding.owningUnitId } : {}),
          },
        ]);
        for (const rec of seeded) ctx.ledger.upsertObligation(generation, rec);
      }
    }

    gateResults.push(...evaluated.gateResults);
    for (const f of evaluated.blockingFindings) {
      if (!rawInUnitFindings.some((x) => x.id === f.id)) {
        rawInUnitFindings.push(f);
      }
    }
  }

  return { gateResults, inUnitBlockingFindings: rawInUnitFindings, apiChangeRequests };
}

export async function runUnitGateOnBranch(input: {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly unit: CompilationUnitSpec;
  readonly ensureLease: (activeTreeOid: string) => Promise<WorktreeLease>;
  readonly releaseLease: () => Promise<void>;
  readonly acquireOrYieldSlot: (
    priority: WorkPriorityKey,
    onBeforeWait?: () => Promise<void> | void,
  ) => Promise<PriorityWorkerLease>;
  readonly releaseSlot: () => void;
  readonly currentTreeOid: string;
  readonly apiEvolution: ApiEvolutionCoordinator;
  readonly apiBudget: ApiEvolutionBudget;
  readonly onUnitRebased: (activeTreeOid: string) => Promise<{ readonly rebasedTreeOid: string }>;
  readonly onUnitTreeUpdated?: (updatedTreeOid: string, reason: string) => Promise<void>;
  readonly workspacePackageNames: readonly string[];
  readonly auditedFileBlobs?: Readonly<Record<string, string>>;
  readonly workerPool: PriorityWorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
}): Promise<UnitGateOutcome> {
  const {
    ctx,
    plan,
    unit,
    ensureLease,
    releaseLease,
    acquireOrYieldSlot,
    releaseSlot,
    workspacePackageNames,
    auditedFileBlobs,
    workerPool,
    schedulePriorities,
  } = input;
  const generation = ctx.getGeneration();
  const wiringOptions = buildUnitWiringDepConstraints(plan, unit);
  const maxDeterministicAttempts = 1 + ctx.spec.verification.maxUnitRetries;
  const maxAuditRounds = ctx.spec.verification.maxAuditRounds;
  const unitApiBudget = input.apiBudget;
  const unitGateBudgetScope = 'unit-gate';
  const apiEvolutionNotes: string[] = [];

  const dispatchUnitGateApiEvolution = async (
    req: ApiChangeRequest,
    attempt: number,
    sourceLabel: string,
  ): Promise<{ readonly merged: boolean; readonly rebasedTreeOid?: string; readonly note?: string }> => {
    const check = unitApiBudget.tryAcquire(req, unitGateBudgetScope);
    if (!check.allowed) {
      const note = `${check.reason!}. Resolve remaining issues strictly inside "${unit.targetPath}" without re-requesting this upstream API evolution.`;
      ctx.logger.warn(`Unit "${unit.id}" ${sourceLabel} apiChangeRequest not dispatched: ${check.reason}`);
      if (!apiEvolutionNotes.includes(note)) {
        apiEvolutionNotes.push(note);
      }
      return { merged: false, note };
    }
    await acquireOrYieldSlot(
      schedulePriorities.getUnitGatePriority(unit.id, `api-evo:${attempt}:${sourceLabel}`),
      releaseLease,
    );
    const evo = await runWithSpan(
      ctx,
      {
        stage: 3,
        kind: 'api-evolution',
        unitId: unit.id,
        label: `API evolution: ${unit.id} -> ${req.targetUnit}`,
        meta: { targetUnit: req.targetUnit, attempt, source: sourceLabel },
      },
      () => input.apiEvolution.evolve(unit.id, req, attempt),
    );
    unitApiBudget.recordOutcome(evo.merged, unitGateBudgetScope);
    if (evo.merged) {
      const rebased = await input.onUnitRebased(activeTreeOid);
      return { merged: true, rebasedTreeOid: rebased.rebasedTreeOid };
    }
    const note = `Upstream API evolution for "${req.targetUnit}" did not merge: ${evo.error ?? 'unknown error'}. Resolve remaining issues strictly inside "${unit.targetPath}".`;
    ctx.logger.warn(`Unit "${unit.id}" ${sourceLabel}: ${note}`);
    if (!apiEvolutionNotes.includes(note)) {
      apiEvolutionNotes.push(note);
    }
    return { merged: false, note };
  };

  let activeTreeOid = input.currentTreeOid;
  let lastDetError = `Unit deterministic gates failed for "${unit.id}"`;
  let detPassed = false;
  let detResults: readonly GateResult[] = [];
  let evidenceClass: EvidenceClass = 'unit-tests-only';

  // Phase 3A: Deterministic Gates (build, test, lint, static policy, placeholders, oracle slice)
  for (let attempt = 1; attempt <= maxDeterministicAttempts; attempt++) {
    if (attempt > 1) {
      await acquireOrYieldSlot(
        schedulePriorities.getUnitGatePriority(unit.id, `det-gate:${attempt}`),
        releaseLease,
      );
    }
    const detLease = await ensureLease(activeTreeOid);
    const det = await runUnitDeterministicGates(
      ctx,
      unit,
      detLease.path,
      activeTreeOid,
      detLease.env,
      detLease.cacheDir,
      workspacePackageNames,
    );
    detResults = det.results;
    evidenceClass = det.evidenceClass;
    recordGateResultsToLedger(ctx, generation, 'unit', unit.id, det.results);

    if (det.passed) {
      detPassed = true;
      break;
    }

    const pack = buildDiagnosticPack(det.failedResults);
    lastDetError = pack.summary;
    if (attempt >= maxDeterministicAttempts) break;

    for (let constraintRetry = 0; constraintRetry < 2; constraintRetry++) {
      await acquireOrYieldSlot(
        schedulePriorities.getUnitGatePriority(unit.id, `det-resolver:${attempt}:${constraintRetry}`),
        releaseLease,
      );
      const resolverLease = await ensureLease(activeTreeOid);
      const resolverPrompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        unitId: unit.id,
        taskContext: {
          targetFiles: [unit.targetPath],
          ...buildApiEvolutionConstraintSection(apiEvolutionNotes),
        },
        diagnosticPack: {
          attempt,
          reason: `Unit "${unit.id}" deterministic gate failure`,
          commandOutput: pack.commandOutput ?? pack.summary,
          findings: pack.findings,
        },
      });
      const resolved = await launchUnitResolver({
        ctx,
        unitId: unit.id,
        generation,
        prompt: resolverPrompt,
        worktreePath: resolverLease.path,
        cacheDir: resolverLease.cacheDir,
        env: resolverLease.env,
        attempt,
        label: `Unit deterministic resolver: ${unit.id} (attempt ${attempt})`,
        meta: { attempt, phase: 'deterministic' },
      });

      if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
        throw new Error(`Unit "${unit.id}" resolver cancelled: ${resolved.error}`);
      }
      const canPreservePartial = isPreservablePartialResolver(resolved);
      if (!resolved.ok && !canPreservePartial) {
        lastDetError = resolved.error;
        await ctx.gitRepo.materializeTreeToDir(activeTreeOid, resolverLease.path);
        break;
      }

      const resolverOut = resolved.ok ? resolved.output : resolved.output!;
      const finalized = await finalizeScopedUnitEdit({
        ctx,
        unit,
        worktreePath: resolverLease.path,
        baseTreeOid: activeTreeOid,
        allowedPaths: [unit.targetPath],
        wiringDelta: resolverOut.wiringDelta,
        wiringOptions,
      });
      const hasValidScopedEdits =
        finalized.violation === undefined && finalized.treeOid !== activeTreeOid;

      if (resolverOut.apiChangeRequest) {
        const evo = await dispatchUnitGateApiEvolution(
          resolverOut.apiChangeRequest,
          attempt,
          `deterministic resolver (attempt ${attempt})`,
        );
        if (evo.merged && evo.rebasedTreeOid) {
          let nextTreeOid = evo.rebasedTreeOid;
          const postEvoLease = await ensureLease(evo.rebasedTreeOid);
          if (hasValidScopedEdits) {
            nextTreeOid = await overlayScopedDelta(
              ctx.gitRepo,
              activeTreeOid,
              finalized.treeOid,
              evo.rebasedTreeOid,
              [unit.targetPath],
            );
            await ctx.gitRepo.materializeTreeToDir(nextTreeOid, postEvoLease.path);
            ctx.logger.info(
              `Unit "${unit.id}" deterministic resolver preserved and rebased ${finalized.diffs.length} scoped file edit(s) onto evolved upstream`,
            );
          }
          activeTreeOid = nextTreeOid;
          await input.onUnitTreeUpdated?.(activeTreeOid, 'unit-gate-det-rebase');
          break;
        }
        if (evo.note) lastDetError = evo.note;
        if (hasValidScopedEdits) {
          const postEvoLease = await ensureLease(finalized.treeOid);
          const recheckDet = await runUnitDeterministicGates(
            ctx,
            unit,
            postEvoLease.path,
            finalized.treeOid,
            postEvoLease.env,
            postEvoLease.cacheDir,
            workspacePackageNames,
          );
          recordGateResultsToLedger(ctx, generation, 'unit', unit.id, recheckDet.results);
          if (recheckDet.passed) {
            activeTreeOid = finalized.treeOid;
            detResults = recheckDet.results;
            evidenceClass = recheckDet.evidenceClass;
            detPassed = true;
            await input.onUnitTreeUpdated?.(activeTreeOid, 'unit-gate-det-resolver');
            ctx.logger.info(
              `Unit "${unit.id}" deterministic resolver apiChangeRequest rejected, but ${finalized.diffs.length} valid compiling scoped edit(s) passed gates — preserving edits`,
            );
            break;
          }
        }
        const resetLease = await ensureLease(activeTreeOid);
        await ctx.gitRepo.materializeTreeToDir(activeTreeOid, resetLease.path);
        if (constraintRetry === 0) {
          ctx.logger.info(
            `Unit "${unit.id}" retrying deterministic resolver (attempt ${attempt}) once with API Evolution Constraints injected`,
          );
          continue;
        }
        break;
      }

      if (finalized.violation === undefined) {
        if (finalized.treeOid !== activeTreeOid) {
          activeTreeOid = finalized.treeOid;
          await input.onUnitTreeUpdated?.(activeTreeOid, 'unit-gate-det-resolver');
          if (canPreservePartial) {
            ctx.logger.info(
              `Unit "${unit.id}" deterministic resolver reported partial progress on attempt ${attempt}; preserving ${finalized.diffs.length} scoped file edit(s) for next round`,
            );
          }
        } else if (!resolved.ok) {
          lastDetError = resolved.error;
        }
      } else {
        await ctx.gitRepo.materializeTreeToDir(activeTreeOid, resolverLease.path);
      }
      break;
    }
    if (detPassed) break;
  }

  if (!detPassed) {
    // Deterministic failure => BLOCKED
    ctx.ledger.upsertUnit(generation, {
      unitId: unit.id,
      packageName: unit.packageName,
      targetPath: unit.targetPath,
      status: 'blocked',
    });
    ctx.progress.onUnitFailed(unit.id);
    await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
    throw new Error(`Unit "${unit.id}" blocked on deterministic gate failure: ${lastDetError}`);
  }

  // Phase 3B: Sharded, Bounded, Causal Audit (Sweep 1 freezes F_0; <= maxAuditRounds resolver rounds)
  await acquireOrYieldSlot(
    schedulePriorities.getUnitGatePriority(unit.id, 'audit:1:0'),
    releaseLease,
  );
  const sweep1Lease = await ensureLease(activeTreeOid);
  const sweep1 = await runShardedUnitAuditSweep(ctx, plan, unit, sweep1Lease.path, activeTreeOid, 1, {
    ...(auditedFileBlobs ? { auditedFileBlobs } : {}),
    retryFailedShardsOnce: true,
    workerPool,
    schedulePriorities,
    releaseSlot,
    callerHoldsSlot: true,
  });
  recordGateResultsToLedger(ctx, generation, 'unit', unit.id, sweep1.gateResults);
  let latestAuditResults = sweep1.gateResults;
  let remainingFindings = sweep1.inUnitBlockingFindings;
  const frozenQueue = sweep1.inUnitBlockingFindings;

  // Dispatch any auditor-emitted apiChangeRequest from Sweep 1 before handing findings to resolver (Issue 8)
  for (const auditReq of sweep1.apiChangeRequests) {
    const evo = await dispatchUnitGateApiEvolution(auditReq, 1, 'Sweep 1 auditor');
    if (evo.merged && evo.rebasedTreeOid) {
      activeTreeOid = evo.rebasedTreeOid;
      await input.onUnitTreeUpdated?.(activeTreeOid, 'unit-gate-audit-rebase');
    } else if (unitApiBudget.isExhaustedOrStalled(unitGateBudgetScope)) {
      break;
    }
  }

  const resolveAuditFindingChunk = async (
    chunkFindings: readonly GateFinding[],
    round: number,
    chunkLabel: string,
    allowConstraintRetry = true,
  ): Promise<
    | {
        readonly status: 'rebased';
        readonly treeOid: string;
        readonly detResults?: readonly GateResult[];
        readonly evidenceClass?: EvidenceClass;
      }
    | { readonly status: 'skipped' }
    | {
        readonly status: 'landed';
        readonly treeOid: string;
        readonly changedPaths: readonly string[];
        readonly patch: string;
        readonly resolvedIds: readonly string[];
        readonly detResults: readonly GateResult[];
        readonly evidenceClass: EvidenceClass;
      }
  > => {
    await acquireOrYieldSlot(
      schedulePriorities.getUnitGatePriority(unit.id, `audit-resolver:${round}:${chunkLabel}`),
      releaseLease,
    );
    const chunkLease = await ensureLease(activeTreeOid);
    const resolverPrompt = await ctx.promptAssembler.assemble({
      role: 'resolver',
      unitId: unit.id,
      taskContext: {
        targetFiles: [unit.targetPath],
        ...buildApiEvolutionConstraintSection(apiEvolutionNotes),
      },
      diagnosticPack: {
        attempt: round,
        reason: `Resolve frozen Unit Gate audit queue F_0 for unit "${unit.id}"${chunkLabel}`,
        findings: chunkFindings,
      },
    });
    const resolved = await launchUnitResolver({
      ctx,
      unitId: unit.id,
      generation,
      prompt: resolverPrompt,
      worktreePath: chunkLease.path,
      cacheDir: chunkLease.cacheDir,
      env: chunkLease.env,
      attempt: round,
      label: `Unit audit resolver: ${unit.id}${chunkLabel}`,
      meta: { round, phase: 'audit' },
    });

    if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
      throw new Error(`Unit "${unit.id}" audit resolver cancelled: ${resolved.error}`);
    }
    const hasApiChangeRequest =
      !resolved.ok
      && resolved.errorKind === 'semantic'
      && resolved.output?.apiChangeRequest !== undefined;
    const isPartial =
      !resolved.ok
      && resolved.errorKind === 'semantic'
      && resolved.output !== undefined
      && resolved.output.resolvedFindingIds.length > 0;
    if (!resolved.ok && !isPartial && !hasApiChangeRequest) {
      await ctx.gitRepo.materializeTreeToDir(activeTreeOid, chunkLease.path);
      return { status: 'skipped' };
    }

    const resolverOut = resolved.ok ? resolved.output : resolved.output!;
    let finalized = await finalizeScopedUnitEdit({
      ctx,
      unit,
      worktreePath: chunkLease.path,
      baseTreeOid: activeTreeOid,
      allowedPaths: [unit.targetPath],
      wiringDelta: resolverOut.wiringDelta,
      wiringOptions,
    });

    if (resolverOut.apiChangeRequest) {
      const hasValidScopedEdits =
        finalized.violation === undefined && finalized.treeOid !== activeTreeOid;
      const evo = await dispatchUnitGateApiEvolution(
        resolverOut.apiChangeRequest,
        round,
        `audit resolver${chunkLabel}`,
      );
      if (evo.merged && evo.rebasedTreeOid) {
        if (hasValidScopedEdits) {
          const postEvoLease = await ensureLease(evo.rebasedTreeOid);
          const candidateWithEdits = await overlayScopedDelta(
            ctx.gitRepo,
            activeTreeOid,
            finalized.treeOid,
            evo.rebasedTreeOid,
            [unit.targetPath],
          );
          await ctx.gitRepo.materializeTreeToDir(candidateWithEdits, postEvoLease.path);
          const rebasedDet = await runUnitDeterministicGates(
            ctx,
            unit,
            postEvoLease.path,
            candidateWithEdits,
            postEvoLease.env,
            postEvoLease.cacheDir,
            workspacePackageNames,
          );
          recordGateResultsToLedger(ctx, generation, 'unit', unit.id, rebasedDet.results);
          if (rebasedDet.passed) {
            ctx.logger.info(
              `Unit "${unit.id}" audit resolver${chunkLabel} preserved and rebased ${finalized.diffs.length} compiling scoped edit(s) onto evolved upstream`,
            );
            return {
              status: 'rebased',
              treeOid: candidateWithEdits,
              detResults: rebasedDet.results,
              evidenceClass: rebasedDet.evidenceClass,
            };
          }
          ctx.logger.info(
            `Unit "${unit.id}" audit resolver${chunkLabel} partial edits did not pass deterministic gates after rebase onto evolved upstream; continuing from clean rebased tree`,
          );
          await ctx.gitRepo.materializeTreeToDir(evo.rebasedTreeOid, postEvoLease.path);
        }
        return { status: 'rebased', treeOid: evo.rebasedTreeOid };
      }

      if (hasValidScopedEdits) {
        const postEvoLease = await ensureLease(finalized.treeOid);
        const recheckDet = await runUnitDeterministicGates(
          ctx,
          unit,
          postEvoLease.path,
          finalized.treeOid,
          postEvoLease.env,
          postEvoLease.cacheDir,
          workspacePackageNames,
        );
        recordGateResultsToLedger(ctx, generation, 'unit', unit.id, recheckDet.results);
        if (recheckDet.passed) {
          const patch = await ctx.gitRepo.diffTreesPatch(activeTreeOid, finalized.treeOid).catch(() => '');
          ctx.logger.info(
            `Unit "${unit.id}" audit resolver${chunkLabel} apiChangeRequest rejected, but ${finalized.diffs.length} valid compiling scoped edit(s) passed deterministic gates — preserving edits`,
          );
          return {
            status: 'landed',
            treeOid: finalized.treeOid,
            changedPaths: finalized.diffs.map((d) => d.path),
            patch,
            resolvedIds:
              resolverOut.resolvedFindingIds.length > 0
                ? resolverOut.resolvedFindingIds
                : chunkFindings.map((f) => f.id),
            detResults: recheckDet.results,
            evidenceClass: recheckDet.evidenceClass,
          };
        }
      }

      const resetLease = await ensureLease(activeTreeOid);
      await ctx.gitRepo.materializeTreeToDir(activeTreeOid, resetLease.path);
      if (allowConstraintRetry) {
        ctx.logger.info(
          `Unit "${unit.id}" retrying audit resolver chunk${chunkLabel} once with API Evolution Constraints injected`,
        );
        return resolveAuditFindingChunk(chunkFindings, round, chunkLabel, false);
      }
      return { status: 'skipped' };
    }

    if (finalized.violation) {
      await ctx.gitRepo.materializeTreeToDir(activeTreeOid, chunkLease.path);
      return { status: 'skipped' };
    }

    // Re-verify deterministic gates, always recording results and attempting bounded localized
    // deterministic repair on `candidateTree` before rolling back semantic audit fixes.
    let recheckDet = await runUnitDeterministicGates(
      ctx,
      unit,
      chunkLease.path,
      finalized.treeOid,
      chunkLease.env,
      chunkLease.cacheDir,
      workspacePackageNames,
    );
    recordGateResultsToLedger(ctx, generation, 'unit', unit.id, recheckDet.results);

    for (
      let repairAttempt = 1;
      !recheckDet.passed && repairAttempt <= MAX_UNIT_AUDIT_DET_REPAIR_ATTEMPTS;
      repairAttempt++
    ) {
      await acquireOrYieldSlot(
        schedulePriorities.getUnitGatePriority(unit.id, `audit-det-repair:${round}:${repairAttempt}`),
        releaseLease,
      );
      const repairLease = await ensureLease(finalized.treeOid);
      const failPack = buildDiagnosticPack(recheckDet.failedResults);
      ctx.logger.warn(
        `Unit "${unit.id}" audit resolver edit${chunkLabel} failed deterministic recheck (${failPack.summary}); running localized deterministic repair ${repairAttempt}/${MAX_UNIT_AUDIT_DET_REPAIR_ATTEMPTS} on candidate tree`,
      );
      const repairPrompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        unitId: unit.id,
        taskContext: {
          targetFiles: [unit.targetPath],
          extraSections: {
            'Preserve Semantic Fixes':
              'Your semantic audit fixes are already materialized in this worktree. Keep all semantic fixes intact and make ONLY the minimal edits needed to fix the deterministic build/test/lint errors below. Do NOT emit `apiChangeRequest`.',
          },
        },
        diagnosticPack: {
          attempt: repairAttempt,
          reason: `Fix deterministic build/test/lint failure after Unit Gate audit resolution for "${unit.id}"${chunkLabel}`,
          commandOutput: failPack.commandOutput ?? failPack.summary,
          findings: failPack.findings,
        },
      });
      const repaired = await launchUnitResolver({
        ctx,
        unitId: unit.id,
        generation,
        prompt: repairPrompt,
        worktreePath: repairLease.path,
        cacheDir: repairLease.cacheDir,
        env: repairLease.env,
        attempt: round + repairAttempt,
        label: `Unit audit deterministic repair: ${unit.id}${chunkLabel}`,
        meta: { round, repairAttempt, phase: 'audit-det-repair' },
      });
      if (!repaired.ok && (repaired.errorKind === 'cancelled' || ctx.signal?.aborted)) {
        throw new Error(`Unit "${unit.id}" deterministic repair cancelled: ${repaired.error}`);
      }
      const canPreservePartialRepair = isPreservablePartialResolver(repaired);
      if (!repaired.ok && !canPreservePartialRepair) {
        await ctx.gitRepo.materializeTreeToDir(finalized.treeOid, repairLease.path);
        continue;
      }
      const repairOut = repaired.ok ? repaired.output : repaired.output!;
      const repairedFinalized = await finalizeScopedUnitEdit({
        ctx,
        unit,
        worktreePath: repairLease.path,
        baseTreeOid: activeTreeOid,
        allowedPaths: [unit.targetPath],
        wiringDelta: repairOut.wiringDelta,
        wiringOptions,
      });
      if (repairedFinalized.violation) {
        await ctx.gitRepo.materializeTreeToDir(finalized.treeOid, repairLease.path);
        continue;
      }
      finalized = repairedFinalized;
      recheckDet = await runUnitDeterministicGates(
        ctx,
        unit,
        repairLease.path,
        finalized.treeOid,
        repairLease.env,
        repairLease.cacheDir,
        workspacePackageNames,
      );
      recordGateResultsToLedger(ctx, generation, 'unit', unit.id, recheckDet.results);
    }

    if (!recheckDet.passed) {
      ctx.logger.warn(
        `Unit "${unit.id}" rolling back audit resolver chunk${chunkLabel} after deterministic repair failed`,
      );
      const rollbackLease = await ensureLease(activeTreeOid);
      await ctx.gitRepo.materializeTreeToDir(activeTreeOid, rollbackLease.path);
      return { status: 'skipped' };
    }

    const patch = await ctx.gitRepo.diffTreesPatch(activeTreeOid, finalized.treeOid).catch(() => '');
    return {
      status: 'landed',
      treeOid: finalized.treeOid,
      changedPaths: finalized.diffs.map((d) => d.path),
      patch,
      resolvedIds: isPartial ? resolverOut.resolvedFindingIds : chunkFindings.map((f) => f.id),
      detResults: recheckDet.results,
      evidenceClass: recheckDet.evidenceClass,
    };
  };

  const cumulativeRoundChangedFiles = new Set<string>();
  const cumulativeRoundPatches: string[] = [];
  const landedFindingIds = new Set<string>();

  for (let round = 1; round <= maxAuditRounds && remainingFindings.length > 0; round++) {
    // Non-code auditor errors (e.g., provider refusals or incomplete coverage) cannot be fixed by
    // the code resolver; keep them in `remainingFindings` as fail-closed debt / re-audit targets
    // while sending only actionable code findings to the resolver.
    const actionableFindings = remainingFindings.filter(
      (f) => !NON_CODE_AUDIT_CATEGORIES.has(f.category),
    );
    if (actionableFindings.length === 0) {
      break;
    }
    const pendingFindings = actionableFindings.filter((f) => !landedFindingIds.has(f.id));
    const activeBatch = pendingFindings.length > 0 ? pendingFindings : actionableFindings;
    const findingChunks = chunkAuditFindings(activeBatch, UNIT_AUDIT_RESOLVER_CHUNK_SIZE);
    let triggeredApiEvoRebase = false;
    let landedAnyChunk = cumulativeRoundChangedFiles.size > 0 || landedFindingIds.size > 0;

    if (findingChunks.length > 1) {
      ctx.logger.info(
        `Stage 3 unit "${unit.id}" audit round ${round}/${maxAuditRounds}: resolving ${activeBatch.length} finding(s) in ${findingChunks.length} incremental chunk(s) of <= ${UNIT_AUDIT_RESOLVER_CHUNK_SIZE}`,
      );
    }

    for (let chunkIdx = 0; chunkIdx < findingChunks.length; chunkIdx++) {
      const chunkLabel =
        findingChunks.length > 1
          ? ` (round ${round}/${maxAuditRounds}, chunk ${chunkIdx + 1}/${findingChunks.length})`
          : ` (round ${round}/${maxAuditRounds})`;
      const outcome = await resolveAuditFindingChunk(findingChunks[chunkIdx]!, round, chunkLabel);
      if (outcome.status === 'rebased') {
        activeTreeOid = outcome.treeOid;
        if (outcome.detResults) detResults = outcome.detResults;
        if (outcome.evidenceClass) evidenceClass = outcome.evidenceClass;
        await input.onUnitTreeUpdated?.(activeTreeOid, 'unit-gate-audit-rebase');
        triggeredApiEvoRebase = true;
        break;
      }
      if (outcome.status === 'landed') {
        for (const p of outcome.changedPaths) cumulativeRoundChangedFiles.add(p);
        if (outcome.patch) cumulativeRoundPatches.push(outcome.patch);
        for (const id of outcome.resolvedIds) landedFindingIds.add(id);
        activeTreeOid = outcome.treeOid;
        detResults = outcome.detResults;
        evidenceClass = outcome.evidenceClass;
        landedAnyChunk = true;
        await input.onUnitTreeUpdated?.(activeTreeOid, 'unit-gate-audit-resolver');
        ctx.logger.info(
          `Stage 3 unit "${unit.id}" landed audit resolver chunk${chunkLabel}: resolved ${outcome.resolvedIds.length} finding(s), ${outcome.changedPaths.length} file(s) changed`,
        );
      }
    }

    if (triggeredApiEvoRebase) {
      round -= 1;
      continue;
    }
    if (!landedAnyChunk) {
      continue;
    }

    // Build causal diff strictly from unit-scoped landed chunk patches (immune to upstream/sibling rebase diffs)
    const combinedUnitPatch = cumulativeRoundPatches.join('\n');
    const resolverDiffInfo = combinedUnitPatch ? extractChangedDiffInfo(combinedUnitPatch) : undefined;

    await acquireOrYieldSlot(
      schedulePriorities.getUnitGatePriority(unit.id, `audit:${round + 1}:0`),
      releaseLease,
    );
    const reauditLease = await ensureLease(activeTreeOid);
    const reaudit = await runShardedUnitAuditSweep(
      ctx,
      plan,
      unit,
      reauditLease.path,
      activeTreeOid,
      round + 1,
      {
        frozenQueue,
        activeFindings: remainingFindings,
        resolverChangedFiles: new Set(cumulativeRoundChangedFiles),
        resolverDiffInfo,
        workerPool,
        schedulePriorities,
        releaseSlot,
        callerHoldsSlot: true,
      },
    );
    cumulativeRoundChangedFiles.clear();
    cumulativeRoundPatches.length = 0;
    landedFindingIds.clear();
    recordGateResultsToLedger(ctx, generation, 'unit', unit.id, reaudit.gateResults);
    latestAuditResults = reaudit.gateResults;
    remainingFindings = reaudit.inUnitBlockingFindings;

    for (const auditReq of reaudit.apiChangeRequests) {
      const evo = await dispatchUnitGateApiEvolution(auditReq, round + 1, `re-audit round ${round} auditor`);
      if (evo.merged && evo.rebasedTreeOid) {
        activeTreeOid = evo.rebasedTreeOid;
        await input.onUnitTreeUpdated?.(activeTreeOid, 'unit-gate-audit-rebase');
      } else if (unitApiBudget.isExhaustedOrStalled(unitGateBudgetScope)) {
        break;
      }
    }
  }

  const certStatus = determineUnitCertificationStatus({
    deterministicPassed: true,
    remainingAuditFindings: remainingFindings,
    auditRoundsExhausted: true,
    waivers: ctx.spec.policy.waivers,
    unitId: unit.id,
  });

  if (certStatus === 'blocked') {
    const structuralBlockers = getStructuralBlockingAuditFindings(
      remainingFindings,
      ctx.spec.policy.waivers,
      unit.id,
    );
    const details = (structuralBlockers.length > 0 ? structuralBlockers : remainingFindings)
      .map((f) => `[${f.severity}/${f.category}] ${f.id}: ${f.message}`)
      .join('; ');
    ctx.ledger.upsertUnit(generation, {
      unitId: unit.id,
      packageName: unit.packageName,
      targetPath: unit.targetPath,
      status: 'blocked',
    });
    ctx.progress.onUnitFailed(unit.id);
    await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
    throw new Error(
      `Unit "${unit.id}" blocked on structural completeness audit finding(s) (cannot certify as provisional): ${details}`,
    );
  }

  return {
    certStatus: certStatus === 'provisional' ? 'provisional' : 'certified',
    evidenceClass,
    treeOid: activeTreeOid,
    checks: [...detResults, ...latestAuditResults],
    openAuditDebt: certStatus === 'provisional' ? remainingFindings : [],
  };
}
