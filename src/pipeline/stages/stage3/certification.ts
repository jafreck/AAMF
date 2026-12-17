import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { UnitRepairEngine } from '../../units/repair.js';
import { getMigrationPolicy } from '../../../policy/index.js';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  type PriorityWorkerPool, type PriorityWorkerLease, type Stage3SchedulePriorities, type WorkPriorityKey, } from '../../../analysis/index.js';
import { type ApiChangeRequest } from '../../../agents/index.js';
import {
  resolvePolicySpec, type CompilationUnitSpec, type EvidenceClass, type FrozenPlan, type GateFinding, type GateResult, type UnitAuditWip, } from '../../../spec/index.js';
import {
  GateRunner, bindGate, buildDiagnosticPack, buildUnitAuditShards, partitionUnitAuditRepairs, reconcileAuditVerdicts, type UnitAuditShard, createCommandGate, determineUnitCertificationStatus, externalDepsGuardGate, extractChangedDiffInfo, filterCausalReauditFindings, getStructuralBlockingAuditFindings, isBlockingFinding, partitionSinglePassUnitAuditFiles, prohibitedDepsGate, recordGateResultsToLedger, routeAuditFindings, stubAndFfiPolicyGate, type AuditFileInfo, type BoundGateStep, type ChangedDiffInfo, } from '../../../verification/index.js';
import { type WorktreeLease } from '../../../workspace/index.js';
import { verificationService } from '../../../verification/workspace/gates.js';
import { type ApiEvolutionCoordinator, type ApiEvolutionBudget } from '../../units/api-evolution.js';
import {
  launchStageAgent, auditorOutputToGateResult, buildUnitWiringDepConstraints, expandUnitCommand, isPathInsidePrefix, overlayScopedDelta, resolveUnitPackageName } from '../../types.js';
import {
  buildUnitStructuralGuidance,
  normPath,
  applyOffline,
  readFilesFromWorktree,
  readManifestFiles,
} from './shared.js';

const MAX_UNIT_AUDIT_DET_REPAIR_ATTEMPTS = 2;
const UNIT_AUDIT_RECALL_SAMPLE_RATE = 0.15;

type AuditGroup = UnitAuditWip['groups'][number];
type AuditRequest = NonNullable<UnitAuditWip['apiRequests']>[number];

function transitionAuditGroup(state: UnitAuditWip, id: string, update: Partial<AuditGroup>): UnitAuditWip {
  return { ...state, groups: state.groups.map((group) => group.id === id ? { ...group, ...update } : group) };
}

function transitionAuditRequest(state: UnitAuditWip, request: AuditRequest): UnitAuditWip {
  const requests = state.apiRequests ?? [];
  const index = requests.findIndex((entry) => entry.id === request.id);
  return { ...state, apiRequests: index < 0 ? [...requests, request] : requests.map((entry, idx) => idx === index ? request : entry) };
}

function auditRequestId(request: ApiChangeRequest, attempt: number): string {
  return JSON.stringify([attempt, request.targetUnit.trim(), request.proposedApi.replace(/\r\n/g, '\n').trim()]);
}

function nextAuditRequestId(state: UnitAuditWip | undefined, request: ApiChangeRequest, attempt: number): string {
  const base = auditRequestId(request, attempt);
  if (!state?.apiRequests?.some((entry) => entry.id === base)) return base;
  const prior = state.apiRequests.find((entry) => entry.id === base)!;
  if (prior.status === 'pending' || prior.status === 'dispatched' || (prior.status === 'merged' && !prior.rebasedTreeOid)) return base;
  let occurrence = 2;
  while (state.apiRequests.some((entry) => entry.id === `${base}:${occurrence}`)) occurrence++;
  return `${base}:${occurrence}`;
}

function queueAuditRequests(state: UnitAuditWip, requests: readonly ApiChangeRequest[], attempt: number, source: string): UnitAuditWip {
  for (const request of requests) {
    const id = nextAuditRequestId(state, request, attempt);
    if (state.apiRequests?.some((entry) => entry.id === id && (entry.status === 'pending' || entry.status === 'dispatched'))) continue;
    state = transitionAuditRequest(state, { id, request, attempt, source, status: 'pending' });
  }
  return state;
}

async function runAuditRepairGroups<T>(input: {
  readonly ctx: PipelineContext;
  readonly unit: CompilationUnitSpec;
  readonly round: number;
  readonly chunks: readonly (readonly GateFinding[])[];
  readonly scoped: readonly number[];
  readonly workerPool: PriorityWorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
  readonly run: (index: number, isolated: boolean, lease?: WorktreeLease) => Promise<T>;
  readonly withIsolatedLease?: <R>(baseTreeOid: string, fn: (lease: WorktreeLease) => Promise<R>) => Promise<R>;
  readonly waveBase: string;
}): Promise<Map<number, T>> {
  const { ctx, unit, round, chunks, scoped, workerPool, schedulePriorities, run, withIsolatedLease, waveBase } = input;
  const conflicts = (left: readonly GateFinding[], right: readonly GateFinding[]): boolean =>
    left.some((a) => right.some((b) => {
      const ap = a.repairPaths?.length ? a.repairPaths : a.filePath ? [a.filePath] : [];
      const bp = b.repairPaths?.length ? b.repairPaths : b.filePath ? [b.filePath] : [];
      return ap.some((p) => bp.some((q) => normPath(p) === normPath(q) || isPathInsidePrefix(p, q) || isPathInsidePrefix(q, p)));
    }));
  const results = new Map<number, T>();
  const scheduled = new Set<number>();
  while (scheduled.size < scoped.length) {
    const spare = workerPool.capacityCount - workerPool.activeCount + 1;
    const parallel = workerPool.pendingCount === 0 ? Math.min(4, spare, scoped.length) : 1;
    const first = scoped.find((idx) => !scheduled.has(idx))!;
    const batch = [first];
    for (const idx of scoped.filter((idx) => !scheduled.has(idx) && idx !== first)) {
      if (batch.some((other) => conflicts(chunks[other]!, chunks[idx]!))) continue;
      if (batch.length >= Math.max(1, parallel)) break;
      batch.push(idx);
    }
    for (const idx of batch) scheduled.add(idx);
    for (const idx of scoped.filter((idx) => !scheduled.has(idx) && batch.some((other) => conflicts(chunks[other]!, chunks[idx]!)))) scheduled.add(idx);
    const settled = await Promise.allSettled(batch.map(async (idx, position) => {
      if (batch.length === 1 || !withIsolatedLease) {
        results.set(idx, await run(idx, false));
        return;
      }
      const isolated = () => withIsolatedLease(waveBase, (lease) => run(idx, true, lease));
      if (position === 0) results.set(idx, await isolated());
      else {
        const slot = await workerPool.acquire(schedulePriorities.getUnitGatePriority(unit.id, `audit-group:${round}:${idx}`), ctx.signal);
        try { results.set(idx, await isolated()); } finally { slot.release(); }
      }
    }));
    const failed = settled.find((entry) => entry.status === 'rejected');
    if (failed) throw failed.reason;
  }
  return results;
}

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
    const test = verificationService(ctx).command({
      scope: { kind: 'unit', unit }, kind: 'test', name: `unit-test:${unit.id}`, tier: 2, treeOid, worktreePath, env, cacheDir,
      command: testTpl, packageName: unitPkg, waiverScope: unit.id,
    });
    if (test) steps.push(test);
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
  readonly stableShards?: readonly UnitAuditShard[];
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
  readonly shards: readonly UnitAuditShard[];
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

  const baseShards: Array<Omit<UnitAuditShard, 'files'> & { files: string[] }> = options.stableShards ? options.stableShards.map((shard) => ({
    ...shard, files: [...shard.files.filter((path) => auditFiles.some((file) => file.path === path))],
  })) : filesForFullAudit.length > 0 ? buildUnitAuditShards(filesForFullAudit).map((shard) => ({ ...shard, files: [...shard.files] })) : [];
  if (options.stableShards) {
    const assigned = new Set(baseShards.flatMap((shard) => shard.files));
    for (const file of auditFiles.filter((f) => !assigned.has(f.path))) {
      const sameDir = baseShards.find((shard) => shard.files.some((path) => dirname(path) === dirname(file.path)));
      const shard = sameDir ?? baseShards[0];
      if (shard) shard.files.push(file.path);
    }
  }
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
  const explicitlyClosed = new Set<string>();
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
        ...activeReauditFindings.map((f) => normPath(f.filePath!)),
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
              ? 'Re-audit ONLY the frozen finding queue F_0 below. Return one verdict per assigned ID. Cite the exact checked repair file in evidence for confirmed-fixed or invalid. Report a new finding ONLY with a concrete `causedByChange` referencing a file/symbol modified by the resolver.'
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

    const assigned = activeReauditFindings.filter((finding) => {
      if (finding.category === 'audit-error') return finding.id.startsWith(`${gateName}:`);
      if (shardsToRun.length === 1) return true;
      const paths = finding.repairPaths?.length ? finding.repairPaths : finding.filePath ? [finding.filePath] : [];
      return !paths.length || paths.some((path) => shard.files.some((file) => isPathInsidePrefix(file, path)));
    });
    const effectiveFindings: GateFinding[] = isReaudit
      ? reconcileAuditVerdicts(assigned.filter((f) => f.category !== 'audit-error'), effectiveInUnit, launched.output)
      : [...effectiveInUnit];
    if (!rawResult.passed && !rawResult.findings.length && !effectiveFindings.some(isBlockingFinding)) {
      effectiveFindings.push({
        id: `${gateName}:error`, category: 'audit-error', severity: 'critical',
        message: `Audit failed without a blocking finding: ${launched.output.summary}`,
      });
    }
    const blockingInUnit = effectiveFindings.filter(isBlockingFinding);
    const enforceFullShardCoverage = !isReaudit && !shard.isSeamAudit && shard.files.length > 6;
    const enforced = await new GateRunner({ waivers: ctx.spec.policy.waivers }).runAll(treeOid, [
      {
        name: gateName,
        tier: 2,
        gateKind: 'semantic-audit',
        ...(enforceFullShardCoverage ? { expectedCheckedFiles: shard.files } : {}),
        run: async () => ({
          ...rawResult,
          passed: rawResult.passed && blockingInUnit.length === 0,
          findings: [...effectiveFindings],
        }),
      },
    ]);

    const enforcedBlocking = enforced.results.flatMap((r) =>
      r.findings.filter(isBlockingFinding),
    );
    if (isReaudit && enforced.passed && launched.output.status === 'completed'
      && launched.output.coverage.checkedFiles.length > 0) {
      for (const finding of assigned) explicitlyClosed.add(finding.id);
    }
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

  if (isReaudit) {
    for (const finding of activeReauditFindings) {
      if (!explicitlyClosed.has(finding.id) && !rawInUnitFindings.some((f) => f.id === finding.id)) rawInUnitFindings.push(finding);
    }
  }
  return { gateResults, inUnitBlockingFindings: rawInUnitFindings, apiChangeRequests, shards: baseShards };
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
  readonly onUnitTreeUpdated?: (updatedTreeOid: string, reason: string, auditWip?: UnitAuditWip) => Promise<void>;
  readonly workspacePackageNames: readonly string[];
  readonly auditedFileBlobs?: Readonly<Record<string, string>>;
  readonly workerPool: PriorityWorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
  readonly auditWip?: UnitAuditWip;
  readonly saveAuditWip?: (state: UnitAuditWip) => Promise<void>;
  readonly withIsolatedLease?: <T>(baseTreeOid: string, fn: (lease: WorktreeLease) => Promise<T>) => Promise<T>;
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
  const policyEngine = getMigrationPolicy(ctx);
  const repair = new UnitRepairEngine(ctx);
  const wiringOptions = buildUnitWiringDepConstraints(plan, unit);
  const maxDeterministicAttempts = 1 + ctx.spec.verification.maxUnitRetries;
  const maxAuditRounds = ctx.spec.verification.maxAuditRounds;
  const unitApiBudget = input.apiBudget;
  const unitGateBudgetScope = 'unit-gate';
  const apiEvolutionNotes: string[] = [];
  let auditWip: UnitAuditWip | undefined;

  const saveAudit = async (state: UnitAuditWip): Promise<void> => {
    auditWip = state;
    await input.saveAuditWip?.(state);
  };
  const updateAuditTree = async (treeOid: string, reason: string): Promise<void> => {
    if (auditWip) auditWip = { ...auditWip, checkpointTree: treeOid };
    await input.onUnitTreeUpdated?.(treeOid, reason, auditWip);
  };

  const dispatchUnitGateApiEvolution = async (
    req: ApiChangeRequest,
    attempt: number,
    sourceLabel: string,
    replay = false,
    persistedId?: string,
  ): Promise<{ readonly merged: boolean; readonly rebasedTreeOid?: string; readonly note?: string }> => {
    const baseId = persistedId ?? auditRequestId(req, attempt);
    const isAudit = sourceLabel !== 'deterministic resolver' && !sourceLabel.startsWith('deterministic resolver');
    let entry = isAudit ? auditWip?.apiRequests?.find((item) => item.id === baseId) : undefined;
    let id = baseId;
    if (entry && !replay && (entry.status === 'rejected' || (entry.status === 'merged' && entry.rebasedTreeOid))) {
      let occurrence = 2;
      while (auditWip?.apiRequests?.some((item) => item.id === `${baseId}:${occurrence}`)) occurrence++;
      id = `${baseId}:${occurrence}`;
      entry = undefined;
    }
    if (entry?.status === 'merged' && entry.rebasedTreeOid) {
      return { merged: true, rebasedTreeOid: entry.rebasedTreeOid };
    }
    if (entry?.status === 'rejected') {
      if (entry.note && !apiEvolutionNotes.includes(entry.note)) apiEvolutionNotes.push(entry.note);
      return { merged: false, ...(entry.note ? { note: entry.note } : {}) };
    }
    if (isAudit && auditWip && !entry) {
      entry = { id, request: req, attempt, source: sourceLabel, status: 'pending' };
      await saveAudit(transitionAuditRequest(auditWip, entry));
    }
    const record = async (update: Partial<AuditRequest>): Promise<void> => {
      if (auditWip && entry) {
        entry = { ...entry, ...update };
        await saveAudit(transitionAuditRequest(auditWip, entry));
      }
    };
    if (entry?.status === 'merged') {
      const rebased = await input.onUnitRebased(activeTreeOid);
      await record({ rebasedTreeOid: rebased.rebasedTreeOid });
      return { merged: true, rebasedTreeOid: rebased.rebasedTreeOid };
    }
    const check = unitApiBudget.tryAcquire(req, unitGateBudgetScope);
    if (!check.allowed) {
      const note = `${check.reason!}. Resolve remaining issues strictly inside "${unit.targetPath}" without re-requesting this upstream API evolution.`;
      ctx.logger.warn(`Unit "${unit.id}" ${sourceLabel} apiChangeRequest not dispatched: ${check.reason}`);
      if (!apiEvolutionNotes.includes(note)) {
        apiEvolutionNotes.push(note);
      }
      await record({ status: 'rejected', note });
      return { merged: false, note };
    }
    await record({ status: 'pending' });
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
      () => input.apiEvolution.evolve(unit.id, req, attempt, entry?.id),
    );
    unitApiBudget.recordOutcome(evo.merged, unitGateBudgetScope);
    if (evo.merged) {
      await record({ status: 'merged' });
      const rebased = await input.onUnitRebased(activeTreeOid);
      await record({ rebasedTreeOid: rebased.rebasedTreeOid });
      return { merged: true, rebasedTreeOid: rebased.rebasedTreeOid };
    }
    const note = `Upstream API evolution for "${req.targetUnit}" did not merge: ${evo.error ?? 'unknown error'}. Resolve remaining issues strictly inside "${unit.targetPath}".`;
    ctx.logger.warn(`Unit "${unit.id}" ${sourceLabel}: ${note}`);
    if (!apiEvolutionNotes.includes(note)) {
      apiEvolutionNotes.push(note);
    }
    await record({ status: 'rejected', note });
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
      const resolved = await repair.launch({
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

      const disposition = policyEngine.repair.disposition({ ...resolved, cancelled: ctx.signal?.aborted, mode: 'unit' });
      if (disposition === 'cancelled') {
        throw new Error(`Unit "${unit.id}" resolver cancelled: ${resolved.ok ? 'cancelled' : resolved.error}`);
      }
      const canPreservePartial = repair.preservable(resolved);
      if (disposition === 'skip') {
        lastDetError = resolved.ok ? 'Resolver skipped' : resolved.error;
        await ctx.gitRepo.materializeTreeToDir(activeTreeOid, resolverLease.path);
        break;
      }

      const resolverOut = resolved.ok ? resolved.output : resolved.output!;
      const finalized = await repair.finalize({
        unit,
        worktreePath: resolverLease.path,
        baseTreeOid: activeTreeOid,
        allowedPaths: [unit.targetPath],
        wiringDelta: resolverOut.wiringDelta,
        wiringOptions,
      });
      const hasValidScopedEdits =
        finalized.violation === undefined && finalized.treeOid !== activeTreeOid;

      if (disposition === 'dispatch-api' && resolverOut.apiChangeRequest) {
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
  // Health repairs and upstream rebases invalidate receipts for the previous tree.
  auditWip = input.auditWip?.checkpointTree === activeTreeOid ? input.auditWip : undefined;
  for (const request of auditWip?.apiRequests ?? []) {
    if (request.status === 'rejected' && request.note && !apiEvolutionNotes.includes(request.note)) apiEvolutionNotes.push(request.note);
  }
  const sweep1: AuditSweepResult = auditWip ? {
    gateResults: auditWip.shardReceipts, inUnitBlockingFindings: auditWip.remainingFindings,
    apiChangeRequests: [],
    shards: auditWip.shardAssignments ?? [],
  } : await runShardedUnitAuditSweep(ctx, plan, unit, sweep1Lease.path, activeTreeOid, 1, {
    ...(auditedFileBlobs ? { auditedFileBlobs } : {}),
    retryFailedShardsOnce: true,
    workerPool,
    schedulePriorities,
    releaseSlot,
    callerHoldsSlot: true,
  });
  if (!auditWip) recordGateResultsToLedger(ctx, generation, 'unit', unit.id, sweep1.gateResults);
  let latestAuditResults = sweep1.gateResults;
  let remainingFindings = sweep1.inUnitBlockingFindings;
  const frozenQueue = auditWip?.frozenFindings ?? remainingFindings;
  if (!auditWip && (frozenQueue.length > 0 || sweep1.apiChangeRequests.length > 0)) {
    await saveAudit(queueAuditRequests({
      checkpointTree: activeTreeOid, waveBaseTree: activeTreeOid, round: 1, groups: [],
      frozenFindings: [...frozenQueue], remainingFindings: [...remainingFindings],
      shardReceipts: [...sweep1.gateResults],
      shardAssignments: sweep1.shards.map((shard) => ({ ...shard, files: [...shard.files] })),
    }, sweep1.apiChangeRequests, 1, 'Sweep 1 auditor'));
  }

  const verifyRetainedTree = async (tree: string): Promise<void> => {
    const lease = await ensureLease(tree);
    await ctx.gitRepo.materializeTreeToDir(tree, lease.path);
    const det = await runUnitDeterministicGates(ctx, unit, lease.path, tree, lease.env, lease.cacheDir, workspacePackageNames);
    recordGateResultsToLedger(ctx, generation, 'unit', unit.id, det.results);
    if (!det.passed) throw new Error(`Unit "${unit.id}" failed verification after API rebase: ${buildDiagnosticPack(det.failedResults).summary}`);
    detResults = det.results;
    evidenceClass = det.evidenceClass;
  };

  // Dispatch any auditor-emitted apiChangeRequest from Sweep 1 before handing findings to resolver (Issue 8)
  const pendingRequests = (auditWip?.apiRequests ?? []).filter((entry) => entry.status === 'pending' || (entry.status === 'merged' && !entry.rebasedTreeOid));
  for (const entry of pendingRequests) {
    const evo = await dispatchUnitGateApiEvolution(entry.request, entry.attempt, entry.source, true, entry.id);
    if (evo.merged && evo.rebasedTreeOid) {
      activeTreeOid = evo.rebasedTreeOid;
      await verifyRetainedTree(activeTreeOid);
      await updateAuditTree(activeTreeOid, 'unit-gate-audit-rebase');
    } else if (unitApiBudget.isExhaustedOrStalled(unitGateBudgetScope)) {
      break;
    }
  }
  // Fresh Sweep 1 requests were registered in the same checkpoint above and dispatched by the replay loop.

  const resolveAuditFindingChunk = async (
    chunkFindings: readonly GateFinding[],
    round: number,
    chunkLabel: string,
    allowConstraintRetry = true,
    isolated = false,
    baseTreeOid = activeTreeOid,
    isolatedLease?: WorktreeLease,
  ): Promise<
    | {
        readonly status: 'rebased';
        readonly treeOid: string;
        readonly detResults?: readonly GateResult[];
        readonly evidenceClass?: EvidenceClass;
      }
    | { readonly status: 'skipped' }
    | { readonly status: 'api-pending'; readonly request: ApiChangeRequest; readonly candidateTree?: string; readonly paths: readonly string[] }
    | {
        readonly status: 'landed';
        readonly treeOid: string;
        readonly changedPaths: readonly string[];
        readonly resolvedIds: readonly string[];
      }
  > => {
    if (!isolated) await acquireOrYieldSlot(
      schedulePriorities.getUnitGatePriority(unit.id, `audit-resolver:${round}:${chunkLabel}`), releaseLease,
    );
    const getLease = (treeOid: string): Promise<WorktreeLease> => isolatedLease ? Promise.resolve(isolatedLease) : ensureLease(treeOid);
    const chunkLease = await getLease(baseTreeOid);
    await ctx.gitRepo.materializeTreeToDir(baseTreeOid, chunkLease.path);
    const paths = [...new Set(chunkFindings.flatMap((finding) => finding.repairPaths?.length ? finding.repairPaths : finding.filePath ? [finding.filePath] : []))];
    const allowedPaths = policyEngine.unit.repairPaths(unit, paths);
    const resolverPrompt = await ctx.promptAssembler.assemble({
      role: 'resolver',
      unitId: unit.id,
      taskContext: {
        targetFiles: allowedPaths,
        ...buildApiEvolutionConstraintSection(apiEvolutionNotes),
      },
      diagnosticPack: {
        attempt: round,
        reason: `Resolve frozen Unit Gate audit queue F_0 for unit "${unit.id}"${chunkLabel}`,
        findings: chunkFindings,
      },
    });
    const resolved = await repair.launch({
      unitId: unit.id,
      generation,
      prompt: resolverPrompt,
      worktreePath: chunkLease.path,
      cacheDir: chunkLease.cacheDir,
      env: chunkLease.env,
      attempt: round,
      label: `Unit audit resolver: ${unit.id}${chunkLabel}`,
      meta: { round, phase: 'audit' },
      ...(isolated ? { writablePaths: allowedPaths.map((path) => join(chunkLease.path, path)) } : {}),
    });

    const disposition = policyEngine.repair.disposition({ ...resolved, cancelled: ctx.signal?.aborted, mode: 'audit', isolated });
    if (disposition === 'cancelled') {
      throw new Error(`Unit "${unit.id}" audit resolver cancelled: ${resolved.ok ? 'cancelled' : resolved.error}`);
    }
    const isPartial =
      !resolved.ok
      && resolved.errorKind === 'semantic'
      && resolved.output !== undefined
      && resolved.output.resolvedFindingIds.length > 0;
    if (disposition === 'skip') {
      await ctx.gitRepo.materializeTreeToDir(baseTreeOid, chunkLease.path);
      return { status: 'skipped' };
    }

    const resolverOut = resolved.ok ? resolved.output : resolved.output!;
    let finalized = await repair.finalize({
      unit,
      worktreePath: chunkLease.path,
      baseTreeOid,
      allowedPaths,
      wiringDelta: resolverOut.wiringDelta,
      wiringOptions,
    });

    if (resolverOut.apiChangeRequest) {
      if (disposition === 'defer-api') {
        await ctx.gitRepo.materializeTreeToDir(baseTreeOid, chunkLease.path);
        return { status: 'api-pending', request: resolverOut.apiChangeRequest, paths: allowedPaths, ...(finalized.violation === undefined && finalized.treeOid !== baseTreeOid ? { candidateTree: finalized.treeOid } : {}) };
      }
      const hasValidScopedEdits =
        finalized.violation === undefined && finalized.treeOid !== activeTreeOid;
      const evo = await dispatchUnitGateApiEvolution(
        resolverOut.apiChangeRequest,
        round,
        `audit resolver${chunkLabel}`,
      );
      if (evo.merged && evo.rebasedTreeOid) {
        if (hasValidScopedEdits) {
          const postEvoLease = await getLease(evo.rebasedTreeOid);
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
        const postEvoLease = await getLease(finalized.treeOid);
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
          ctx.logger.info(
            `Unit "${unit.id}" audit resolver${chunkLabel} apiChangeRequest rejected, but ${finalized.diffs.length} valid compiling scoped edit(s) passed deterministic gates — preserving edits`,
          );
          return {
            status: 'landed',
            treeOid: finalized.treeOid,
            changedPaths: finalized.diffs.map((d) => d.path),
            resolvedIds:
              resolverOut.resolvedFindingIds.length > 0
                ? resolverOut.resolvedFindingIds
                : chunkFindings.map((f) => f.id),
          };
        }
      }

      const resetLease = await getLease(activeTreeOid);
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

    if (!recheckDet.passed) await repair.rounds(MAX_UNIT_AUDIT_DET_REPAIR_ATTEMPTS, async (repairAttempt) => {
      if (!isolated) await acquireOrYieldSlot(
        schedulePriorities.getUnitGatePriority(unit.id, `audit-det-repair:${round}:${repairAttempt}`),
        releaseLease,
      );
      const repairLease = await getLease(finalized.treeOid);
      if (isolated) await ctx.gitRepo.materializeTreeToDir(finalized.treeOid, repairLease.path);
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
      const repaired = await repair.launch({
        unitId: unit.id,
        generation,
        prompt: repairPrompt,
        worktreePath: repairLease.path,
        cacheDir: repairLease.cacheDir,
        env: repairLease.env,
        attempt: round + repairAttempt,
        label: `Unit audit deterministic repair: ${unit.id}${chunkLabel}`,
        meta: { round, repairAttempt, phase: 'audit-det-repair' },
        ...(isolated ? { writablePaths: allowedPaths.map((path) => join(repairLease.path, path)) } : {}),
      });
      if (!repaired.ok && (repaired.errorKind === 'cancelled' || ctx.signal?.aborted)) {
        throw new Error(`Unit "${unit.id}" deterministic repair cancelled: ${repaired.error}`);
      }
      const canPreservePartialRepair = repair.preservable(repaired);
      if (!repaired.ok && !canPreservePartialRepair) {
        await ctx.gitRepo.materializeTreeToDir(finalized.treeOid, repairLease.path);
        return { done: false };
      }
      const repairOut = repaired.ok ? repaired.output : repaired.output!;
      const repairedFinalized = await repair.finalize({
        unit,
        worktreePath: repairLease.path,
        baseTreeOid,
        allowedPaths,
        wiringDelta: repairOut.wiringDelta,
        wiringOptions,
      });
      if (repairedFinalized.violation) {
        await ctx.gitRepo.materializeTreeToDir(finalized.treeOid, repairLease.path);
        return { done: false };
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
      return recheckDet.passed ? { done: true, value: true } : { done: false };
    });

    if (!recheckDet.passed) {
      ctx.logger.warn(
        `Unit "${unit.id}" rolling back audit resolver chunk${chunkLabel} after deterministic repair failed`,
      );
      const rollbackLease = await getLease(activeTreeOid);
      await ctx.gitRepo.materializeTreeToDir(activeTreeOid, rollbackLease.path);
      return { status: 'skipped' };
    }

    return {
      status: 'landed',
      treeOid: finalized.treeOid,
      changedPaths: finalized.diffs.map((d) => d.path),
      resolvedIds: isPartial ? resolverOut.resolvedFindingIds : chunkFindings.map((f) => f.id),
    };
  };

  const landedFindingIds = new Set<string>();

  for (let round = auditWip?.round ?? 1; round <= maxAuditRounds && remainingFindings.length > 0; round++) {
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
    const findingChunks = partitionUnitAuditRepairs(activeBatch, unit.targetPath);
    let triggeredApiEvoRebase = false;
    let landedAnyChunk = landedFindingIds.size > 0;
    const waveBase = activeTreeOid;
    const groupId = (group: readonly GateFinding[]): string => group.map((f) => f.id).sort().join('+');
    const groups = findingChunks.map((group) => ({
      id: groupId(group), findingIds: group.map((f) => f.id), repairPaths: [...new Set(group.flatMap((f) => f.repairPaths?.length ? f.repairPaths : f.filePath ? [f.filePath] : []))], status: 'pending' as const,
    }));
    if (auditWip?.round === round && auditWip.groups.length > 0) {
      for (const group of auditWip.groups) if (group.status === 'landed') for (const id of group.findingIds) landedFindingIds.add(id);
      landedAnyChunk = landedAnyChunk || landedFindingIds.size > 0;
    } else {
      const priorGroups = auditWip?.groups ?? [];
      auditWip = { ...auditWip, round, checkpointTree: waveBase, frozenFindings: [...frozenQueue], remainingFindings: [...remainingFindings], waveBaseTree: waveBase, groups: groups.map((group) => {
        const failed = priorGroups.find((prior) => prior.id === group.id && prior.status === 'failed');
        return failed ? { ...group, ...(failed.candidateTree ? { candidateTree: failed.candidateTree } : {}), ...(failed.candidateBaseTree ? { candidateBaseTree: failed.candidateBaseTree } : {}), ...(failed.failure ? { failure: failed.failure } : {}) } : group;
      }), shardReceipts: [...latestAuditResults], shardAssignments: auditWip?.shardAssignments };
      await input.saveAuditWip?.(auditWip);
    }

    if (findingChunks.length > 1) {
      ctx.logger.info(
        `Stage 3 unit "${unit.id}" audit round ${round}/${maxAuditRounds}: resolving ${activeBatch.length} finding(s) in ${findingChunks.length} repair-footprint group(s)`,
      );
    }

    const runGroup = async (chunkIdx: number, isolated: boolean, lease?: WorktreeLease, base = waveBase) => {
      const chunkLabel =
        findingChunks.length > 1
          ? ` (round ${round}/${maxAuditRounds}, chunk ${chunkIdx + 1}/${findingChunks.length})`
          : ` (round ${round}/${maxAuditRounds})`;
      return resolveAuditFindingChunk(findingChunks[chunkIdx]!, round, chunkLabel, true, isolated, base, lease);
    };
    const pendingIndexes = findingChunks.map((_, idx) => idx).filter((idx) =>
      !auditWip?.groups.some((group) => group.id === groupId(findingChunks[idx]!) && group.status === 'landed'));
    const unscoped = pendingIndexes.filter((idx) => findingChunks[idx]!.some((f) => !(f.repairPaths?.length ? f.repairPaths : f.filePath ? [f.filePath] : []).length));
    const scoped = pendingIndexes.filter((idx) => !unscoped.includes(idx));
    await acquireOrYieldSlot(schedulePriorities.getUnitGatePriority(unit.id, `audit-repair:${round}`), releaseLease);
    const baseByIdx = new Map<number, string>();
    const replay = (idx: number): Awaited<ReturnType<typeof resolveAuditFindingChunk>> | undefined => {
      const group = auditWip?.groups.find((item) => item.id === groupId(findingChunks[idx]!));
      if (group?.apiRequestId && group.status === 'pending') {
        const request = auditWip?.apiRequests?.find((entry) => entry.id === group.apiRequestId);
        if (request) {
          baseByIdx.set(idx, group.candidateBaseTree ?? waveBase);
          return { status: 'api-pending', request: request.request, paths: group.repairPaths, ...(group.candidateTree ? { candidateTree: group.candidateTree } : {}) };
        }
      }
      if (group?.status !== 'failed' || !group.candidateTree) return undefined;
      const base = group.candidateBaseTree ?? waveBase;
      baseByIdx.set(idx, base);
      return { status: 'landed', treeOid: group.candidateTree, changedPaths: group.repairPaths, resolvedIds: group.findingIds };
    };
    const scopedToRun = scoped.filter((idx) => !replay(idx));
    const results = await runAuditRepairGroups({
      ctx, unit, round, chunks: findingChunks, scoped: scopedToRun, workerPool, schedulePriorities,
      waveBase, ...(input.withIsolatedLease ? { withIsolatedLease: input.withIsolatedLease } : {}),
      run: (idx, isolated, lease) => {
        baseByIdx.set(idx, waveBase);
        return runGroup(idx, isolated, lease);
      },
    });
    for (const idx of scoped) {
      const candidate = replay(idx);
      if (candidate) results.set(idx, candidate);
    }
    const ordered = [...scoped, ...unscoped].sort((a, b) => Number(results.get(a)?.status === 'api-pending') - Number(results.get(b)?.status === 'api-pending'));
    for (const idx of ordered) {
      const chunkLabel = ` (round ${round}/${maxAuditRounds}, chunk ${idx + 1}/${findingChunks.length})`;
      if (!results.has(idx)) {
        const candidate = replay(idx);
        if (candidate) results.set(idx, candidate);
        else {
          baseByIdx.set(idx, activeTreeOid);
          results.set(idx, await runGroup(idx, false, undefined, activeTreeOid));
        }
      }
      let outcome = results.get(idx)!;
      if (outcome.status === 'api-pending') {
        const group = auditWip?.groups.find((item) => item.id === groupId(findingChunks[idx]!));
        const requestId = group?.apiRequestId ?? nextAuditRequestId(auditWip, outcome.request, round);
        const replayRequest = group?.apiRequestId !== undefined;
        if (auditWip) {
          await saveAudit(transitionAuditGroup(auditWip, groupId(findingChunks[idx]!), {
            apiRequestId: requestId, ...(outcome.candidateTree ? { candidateTree: outcome.candidateTree, candidateBaseTree: baseByIdx.get(idx) ?? waveBase } : {}),
          }));
        }
        const evo = await dispatchUnitGateApiEvolution(outcome.request, round, `audit group ${idx + 1}`, replayRequest, replayRequest ? requestId : undefined);
        if (auditWip) await saveAudit(transitionAuditGroup(auditWip, groupId(findingChunks[idx]!), { apiRequestId: undefined }));
        if (evo.merged && evo.rebasedTreeOid) {
          activeTreeOid = evo.rebasedTreeOid;
          let overlayPassed = false;
          if (outcome.candidateTree) {
            const candidate = await overlayScopedDelta(ctx.gitRepo, baseByIdx.get(idx) ?? waveBase, outcome.candidateTree, activeTreeOid, outcome.paths);
            const lease = await ensureLease(candidate);
            await ctx.gitRepo.materializeTreeToDir(candidate, lease.path);
            const det = await runUnitDeterministicGates(ctx, unit, lease.path, candidate, lease.env, lease.cacheDir, workspacePackageNames);
            recordGateResultsToLedger(ctx, generation, 'unit', unit.id, det.results);
            if (det.passed) {
              overlayPassed = true;
              activeTreeOid = candidate;
              detResults = det.results;
              evidenceClass = det.evidenceClass;
            } else {
              if (auditWip) {
                await saveAudit(transitionAuditGroup(auditWip, groupId(findingChunks[idx]!), {
                  status: 'failed', candidateTree: candidate, candidateBaseTree: activeTreeOid, failure: buildDiagnosticPack(det.failedResults).summary,
                }));
              }
            }
          }
          if (!overlayPassed) await verifyRetainedTree(activeTreeOid);
          await updateAuditTree(activeTreeOid, 'unit-gate-audit-rebase');
          triggeredApiEvoRebase = true;
          break;
        }
        outcome = await runGroup(idx, false, undefined, activeTreeOid);
      }
      if (outcome.status === 'rebased') {
        activeTreeOid = outcome.treeOid;
        if (outcome.detResults && outcome.evidenceClass) {
          detResults = outcome.detResults;
          evidenceClass = outcome.evidenceClass;
        } else {
          await verifyRetainedTree(activeTreeOid);
        }
        await updateAuditTree(activeTreeOid, 'unit-gate-audit-rebase');
        triggeredApiEvoRebase = true;
        break;
      }
      if (outcome.status === 'skipped' && auditWip) {
        await saveAudit(transitionAuditGroup(auditWip, groupId(findingChunks[idx]!), { status: 'failed', failure: 'Resolver produced no verified candidate' }));
      }
      if (outcome.status === 'landed') {
        const combined = await ctx.gitRepo.mergeTrees(baseByIdx.get(idx) ?? waveBase, activeTreeOid, outcome.treeOid);
        if (!combined.clean || !combined.treeOid) {
          ctx.logger.warn(`Unit "${unit.id}" audit candidate ${chunkLabel} conflicts; preserving candidate ${outcome.treeOid}`);
          if (auditWip) {
            await saveAudit(transitionAuditGroup(auditWip, groupId(findingChunks[idx]!), {
              status: 'failed', candidateTree: outcome.treeOid, candidateBaseTree: baseByIdx.get(idx) ?? waveBase, failure: combined.conflictedPaths.join(', '),
            }));
          }
          continue;
        }
        const mergedTree = combined.treeOid;
        if (mergedTree !== activeTreeOid) {
          const lease = await ensureLease(mergedTree);
          await ctx.gitRepo.materializeTreeToDir(mergedTree, lease.path);
          const mergedDet = await runUnitDeterministicGates(ctx, unit, lease.path, mergedTree, lease.env, lease.cacheDir, workspacePackageNames);
          recordGateResultsToLedger(ctx, generation, 'unit', unit.id, mergedDet.results);
          if (!mergedDet.passed) {
            ctx.logger.warn(`Unit "${unit.id}" audit candidate ${chunkLabel} regressed combined verification; preserving candidate ${outcome.treeOid}`);
            if (auditWip) {
              await saveAudit(transitionAuditGroup(auditWip, groupId(findingChunks[idx]!), {
                status: 'failed', candidateTree: outcome.treeOid, candidateBaseTree: baseByIdx.get(idx) ?? waveBase, failure: buildDiagnosticPack(mergedDet.failedResults).summary,
              }));
            }
            await ctx.gitRepo.materializeTreeToDir(activeTreeOid, lease.path);
            continue;
          }
          detResults = mergedDet.results;
          evidenceClass = mergedDet.evidenceClass;
        }
        for (const id of outcome.resolvedIds) landedFindingIds.add(id);
        activeTreeOid = mergedTree;
        landedAnyChunk = true;
        if (auditWip) {
          auditWip = transitionAuditGroup(auditWip, groupId(findingChunks[idx]!), { status: 'landed', candidateTree: outcome.treeOid, candidateBaseTree: baseByIdx.get(idx) ?? waveBase });
        }
        await updateAuditTree(activeTreeOid, 'unit-gate-audit-resolver');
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

    // Reconstruct exactly the same cumulative diff after a mid-wave restart.
    const base = auditWip.waveBaseTree;
    const changedFiles = (await ctx.gitRepo.diffTrees(base, activeTreeOid))
      .map((d) => d.path).filter((path) => isPathInsidePrefix(path, unit.targetPath));
    const patch = await ctx.gitRepo.diffTreesPatch(base, activeTreeOid, [unit.targetPath], Number.MAX_SAFE_INTEGER);
    const resolverDiffInfo = extractChangedDiffInfo(patch);

    await acquireOrYieldSlot(
      schedulePriorities.getUnitGatePriority(unit.id, `audit:${round + 1}:0`),
      releaseLease,
    );
    const reauditLease = await ensureLease(activeTreeOid);
    await ctx.gitRepo.materializeTreeToDir(activeTreeOid, reauditLease.path);
    const reaudit = await runShardedUnitAuditSweep(
      ctx,
      plan,
      unit,
      reauditLease.path,
      activeTreeOid,
      round + 1,
      {
        frozenQueue,
        ...(sweep1.shards.length > 0 ? { stableShards: sweep1.shards } : {}),
        activeFindings: remainingFindings,
        resolverChangedFiles: new Set(changedFiles),
        resolverDiffInfo,
        workerPool,
        schedulePriorities,
        releaseSlot,
        callerHoldsSlot: true,
      },
    );
    landedFindingIds.clear();
    recordGateResultsToLedger(ctx, generation, 'unit', unit.id, reaudit.gateResults);
    latestAuditResults = reaudit.gateResults;
    remainingFindings = reaudit.inUnitBlockingFindings;
    auditWip = queueAuditRequests({
      ...auditWip, checkpointTree: activeTreeOid, waveBaseTree: activeTreeOid, round: round + 1,
      remainingFindings: [...remainingFindings], groups: [], shardReceipts: [...latestAuditResults],
      shardAssignments: reaudit.shards.map((shard) => ({ ...shard, files: [...shard.files] })),
    }, reaudit.apiChangeRequests, round + 1, `re-audit round ${round} auditor`);
    await input.saveAuditWip?.(auditWip);

    for (const entry of (auditWip.apiRequests ?? []).filter((item) => item.status === 'pending' && item.source === `re-audit round ${round} auditor`)) {
      const evo = await dispatchUnitGateApiEvolution(entry.request, entry.attempt, entry.source, true, entry.id);
      if (evo.merged && evo.rebasedTreeOid) {
        activeTreeOid = evo.rebasedTreeOid;
        await verifyRetainedTree(activeTreeOid);
        await updateAuditTree(activeTreeOid, 'unit-gate-audit-rebase');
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
