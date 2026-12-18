import { dirname, join } from 'node:path';
import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import type { ApiEvolutionBudget, ApiEvolutionCoordinator } from '../../units/api-evolution.js';
import type { Stage3SchedulePriorities, WorkPriorityKey } from '../../../analysis/index.js';
import { buildUnitWiringDepConstraints } from '../../../languages/wiring.js';
import {
  resolvePolicySpec,
  type CompilationUnitSpec,
  type EvidenceClass,
  type FrozenPlan,
  type GateFinding,
  type GateResult,
  type UnitAuditWip,
} from '../../../spec/index.js';
import {
  GateRunner,
  extractChangedDiffInfo,
  type BoundGateStep,
  withVerificationTree,
} from '../../../verification/index.js';
import { auditorOutputToGateResult } from '../../../verification/workspace/diagnostics.js';
import { bindResolvedDependencyGate } from '../../../verification/resolved-dependencies.js';
import { bindSourcePolicyGate } from '../../../verification/source-policy.js';
import { manifestPolicyGates, verificationService, workspaceTreeGuard } from '../../../verification/workspace/gates.js';
import { withPreparedVerificationTree } from '../../../verification/workspace/prepare.js';
import { CandidateWorkspace, type WorktreeLease } from '../../../workspace/index.js';
import { isPathInsidePrefix } from '../../../workspace/paths.js';
import { verificationProfileId } from '../../convergence/helpers.js';
import type { Stage3WorkerLease, Stage3WorkerPool } from './ready-units.js';
import {
  NON_CODE_AUDIT_CATEGORIES,
  runShardedUnitAuditSweep,
  type AuditSweepResult,
} from './certification-audit.js';
import { deferredTaskAuditPaths, uncoveredDeferredAuditPaths } from './deferred-audit.js';
import {
  dispatchPendingAuditRequests,
  runUnitDeterministicGatePhase,
  type UnitGateOutcome,
  type UnitGateResults,
  type UnitGateRuntime,
} from './certification-deterministic.js';
import {
  finalizeUnitCertification,
  runAuditRemediationRound,
} from './certification-remediation.js';

export type { UnitGateOutcome, UnitGateResults };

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
    () => withPreparedVerificationTree(ctx, { path: worktreePath, env, cacheDir }, treeOid,
      prepared => runUnitDeterministicGatesImpl(ctx, unit, worktreePath, treeOid, env, cacheDir, workspacePackageNames, prepared)),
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
  verificationTreeOid: string,
): Promise<UnitGateResults> {
  const policy = resolvePolicySpec(ctx.spec.policy);
  const candidate = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher, treeOid);
  const verification = verificationService(ctx);
  const unitPkg = await verification.resolvePackageName(unit, worktreePath, (p) => candidate.readUnitFile(unit.targetPath, p));
  const manifests = await candidate.readManifests(ctx.languagePack);

  const steps: BoundGateStep[] = [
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
    ...manifestPolicyGates(ctx, treeOid, manifests, workspacePackageNames),
  ];

  const common = { scope: { kind: 'unit', unit }, tier: 2, treeOid, worktreePath, env, cacheDir, packageName: unitPkg } as const;
  const build = verification.command({ ...common, kind: 'build', name: `unit-build:${unit.id}` });
  const boundaryCheck = verification.boundaryCheck({ unit, treeOid, worktreePath, env, cacheDir, packageName: unitPkg });
  if (build) steps.push(build);
  if (boundaryCheck) steps.push(boundaryCheck);
  const test = verification.command({ ...common, kind: 'test', name: `unit-test:${unit.id}` });
  if (test) steps.push(test);
  const lint = verification.command({ ...common, kind: 'lint', name: `unit-lint:${unit.id}` });
  if (lint) steps.push(lint);
  const commands = [build, boundaryCheck, test, lint].flatMap(step => step ? [step.command] : []);
  const profileId = verificationProfileId(ctx.spec, commands);
  steps.push(bindSourcePolicyGate(ctx, { leaseRoot: dirname(worktreePath) }, treeOid, { unit, verificationTreeOid, profileId, commands }));
  steps.push(...bindResolvedDependencyGate({ ctx, treeOid, verificationTreeOid, profileId, worktreePath, env, commands }));

  const baselineDir = ctx.oracleBaselineDir ?? join(ctx.stateDir, 'oracle-baseline');
  const assertTreeUnchanged = workspaceTreeGuard(ctx, { path: worktreePath }, verificationTreeOid);
  const hasSliceOracle = Boolean(ctx.spec.oracle.sliceCommands?.[unit.id]);
  const hasUnitOracle = Boolean(ctx.spec.oracle.unitCommand);

  for (const [mode, enabled] of [['slice', hasSliceOracle], ['unit', hasUnitOracle]] as const) {
    if (!enabled) continue;
    const name = `oracle-${mode}:${unit.id}`;
    steps.push({
      name,
      tier: 2,
      gateKind: 'oracle',
      run: () =>
        ctx.oracleRunner.verifyTarget(worktreePath, baselineDir, {
          treeOid,
          mode,
          unitId: unit.id,
          sourceRoot: ctx.spec.source.path,
          sourceFingerprint: ctx.sourceIndex?.fingerprint,
          requireBaselineManifest: ctx.oracleBaselineDir !== undefined,
          onCommandComplete: () => assertTreeUnchanged(name),
          env,
          signal: ctx.signal,
        }),
    });
  }

  const runner = new GateRunner({ waivers: policy.waivers, assertTreeUnchanged });
  const summary = await runRecordedGateExecution(ctx, ctx.getGeneration(),
    { stage: 3, kind: 'unit', id: unit.id, treeOid, verificationTreeOid, profileId }, () => runner.runAll(treeOid, steps),
    outcome => outcome.results.map(result => withVerificationTree(result, verificationTreeOid)));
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

export interface RunUnitGateOnBranchInput {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly unit: CompilationUnitSpec;
  readonly ensureLease: (activeTreeOid: string) => Promise<WorktreeLease>;
  readonly releaseLease: () => Promise<void>;
  readonly acquireOrYieldSlot: (
    priority: WorkPriorityKey,
    onBeforeWait?: () => Promise<void> | void,
  ) => Promise<Stage3WorkerLease>;
  readonly releaseSlot: () => void;
  readonly currentTreeOid: string;
  readonly apiEvolution: ApiEvolutionCoordinator;
  readonly apiBudget: ApiEvolutionBudget;
  readonly onUnitRebased: (activeTreeOid: string) => Promise<{ readonly rebasedTreeOid: string }>;
  readonly onUnitTreeUpdated?: (updatedTreeOid: string, reason: string, auditWip?: UnitAuditWip) => Promise<void>;
  readonly workspacePackageNames: readonly string[];
  readonly auditedFileBlobs?: Readonly<Record<string, string>>;
  readonly workerPool: Stage3WorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
  readonly auditWip?: UnitAuditWip;
  readonly saveAuditWip?: (state: UnitAuditWip) => Promise<void>;
  readonly withIsolatedLease: <T>(baseTreeOid: string, fn: (lease: WorktreeLease) => Promise<T>) => Promise<T>;
}

function createUnitGateRuntime(input: RunUnitGateOnBranchInput): UnitGateRuntime {
  const { ctx, plan, unit, workspacePackageNames } = input;
  return {
    ctx,
    plan,
    unit,
    generation: ctx.getGeneration(),
    wiringOptions: buildUnitWiringDepConstraints(plan, unit),
    ensureLease: input.ensureLease,
    releaseLease: input.releaseLease,
    acquireOrYieldSlot: input.acquireOrYieldSlot,
    releaseSlot: input.releaseSlot,
    apiEvolution: input.apiEvolution,
    unitApiBudget: input.apiBudget,
    onUnitRebased: input.onUnitRebased,
    onUnitTreeUpdated: input.onUnitTreeUpdated,
    saveAuditWip: input.saveAuditWip,
    withIsolatedLease: input.withIsolatedLease,
    workspacePackageNames,
    workerPool: input.workerPool,
    schedulePriorities: input.schedulePriorities,
    apiEvolutionNotes: [],
    runDeterministicGates: (worktreePath, treeOid, env, cacheDir) =>
      runUnitDeterministicGates(ctx, unit, worktreePath, treeOid, env, cacheDir, workspacePackageNames),
    activeTreeOid: input.currentTreeOid,
    detResults: [],
    evidenceClass: 'unit-tests-only',
  };
}

async function runPostRepairUnitReaudit(params: {
  readonly runtime: UnitGateRuntime;
  readonly auditWip: UnitAuditWip;
  readonly round: number;
  readonly frozenQueue: readonly GateFinding[];
  readonly remainingFindings: readonly GateFinding[];
  readonly sweep1Shards: AuditSweepResult['shards'];
  readonly apiRecheck?: boolean;
}): Promise<UnitAuditWip> {
  const { runtime, auditWip, round, frozenQueue, remainingFindings, sweep1Shards } = params;
  const { ctx, plan, unit, acquireOrYieldSlot, releaseLease, ensureLease, workerPool, schedulePriorities, releaseSlot } = runtime;
  const base = auditWip.waveBaseTree;
  const changedFiles = (await ctx.gitRepo.diffTrees(base, runtime.activeTreeOid))
    .map((d) => d.path)
    .filter((path) => isPathInsidePrefix(path, unit.targetPath));
  const patch = await ctx.gitRepo.diffTreesPatch(base, runtime.activeTreeOid, [unit.targetPath], Number.MAX_SAFE_INTEGER);
  const resolverDiffInfo = extractChangedDiffInfo(patch);

  await acquireOrYieldSlot(schedulePriorities.getUnitGatePriority(unit.id, `audit-prepare:${round + 1}`), releaseLease);
  const reauditLease = await ensureLease(runtime.activeTreeOid);
  await ctx.gitRepo.materializeTreeToDir(runtime.activeTreeOid, reauditLease.path);
  const reaudit = await runShardedUnitAuditSweep(
    ctx, plan, unit, reauditLease.path, runtime.activeTreeOid, round + 1,
    {
      frozenQueue,
      ...(sweep1Shards.length > 0 ? { stableShards: sweep1Shards } : {}),
      activeFindings: remainingFindings,
      resolverChangedFiles: new Set(changedFiles),
      resolverDiffInfo,
      workerPool,
      schedulePriorities,
      releaseSlot,
      formatAuditResult: auditorOutputToGateResult,
    },
  );
  if (params.apiRecheck && reaudit.apiChangeRequests.length) {
    throw new Error(`Unit "${unit.id}" API request remains unresolved after audit recheck`);
  }
  const nextAuditWip: UnitAuditWip = {
    ...auditWip,
    checkpointTree: runtime.activeTreeOid,
    waveBaseTree: runtime.activeTreeOid,
    round: params.apiRecheck ? round : round + 1,
    frozenFindings: frozenQueue.length ? [...frozenQueue] : [...reaudit.inUnitBlockingFindings],
    remainingFindings: [...reaudit.inUnitBlockingFindings],
    groups: [],
    shardReceipts: [...reaudit.gateResults],
    pendingApiChangeRequests: [...reaudit.apiChangeRequests],
    shardAssignments: reaudit.shards.map((shard) => ({ ...shard, files: [...shard.files] })),
  };
  await runtime.saveAuditWip?.(nextAuditWip);
  return params.apiRecheck ? nextAuditWip : dispatchAndRecheckAuditRequests(runtime, nextAuditWip);
}

async function dispatchAndRecheckAuditRequests(runtime: UnitGateRuntime, checkpoint: UnitAuditWip): Promise<UnitAuditWip> {
  const state = await dispatchPendingAuditRequests(runtime, checkpoint);
  // An API-only report has no local repair to trigger the usual post-repair audit.
  // Its receipt remains pending even across a crash just after dispatch.
  if (!state.shardReceipts.some(gate => gate.evidence?.['apiChangeRequest'])
    || state.shardReceipts.some(gate => gate.findings.some(f => f.severity !== 'minor'))) return state;
  return runPostRepairUnitReaudit({
    runtime, auditWip: state, round: state.round, frozenQueue: state.frozenFindings,
    remainingFindings: state.remainingFindings, sweep1Shards: state.shardAssignments ?? [], apiRecheck: true,
  });
}

export async function runUnitGateOnBranch(input: RunUnitGateOnBranchInput): Promise<UnitGateOutcome> {
  const { ctx, plan, unit, ensureLease, releaseLease, acquireOrYieldSlot, releaseSlot, auditedFileBlobs, workerPool, schedulePriorities } = input;
  const policyEngine = ctx.migrationPolicy;
  const maxAuditRounds = ctx.spec.verification.maxAuditRounds;
  const runtime = createUnitGateRuntime(input);

  // Phase 3A: Deterministic Gates
  await runUnitDeterministicGatePhase(runtime);

  // Phase 3B: Sharded, Bounded, Causal Audit (Sweep 1 freezes F_0; <= maxAuditRounds resolver rounds)
  await acquireOrYieldSlot(schedulePriorities.getUnitGatePriority(unit.id, 'audit-prepare:1'), releaseLease);
  const canResumeAudit = input.auditWip?.checkpointTree === runtime.activeTreeOid
    && input.auditWip.pendingApiChangeRequests !== undefined;
  if (input.auditWip && !canResumeAudit) await dispatchPendingAuditRequests(runtime, input.auditWip);
  let auditWip = canResumeAudit ? await dispatchAndRecheckAuditRequests(runtime, input.auditWip) : undefined;

  const sweep1: AuditSweepResult = auditWip
    ? {
        gateResults: auditWip.shardReceipts,
        inUnitBlockingFindings: auditWip.remainingFindings,
        apiChangeRequests: [],
        shards: auditWip.shardAssignments ?? [],
      }
    : await runShardedUnitAuditSweep(
        ctx, plan, unit, (await ensureLease(runtime.activeTreeOid)).path, runtime.activeTreeOid, 1,
        {
          ...(auditedFileBlobs ? { auditedFileBlobs } : {}),
          retryFailedShardsOnce: true,
          workerPool,
          schedulePriorities,
          releaseSlot,
          formatAuditResult: auditorOutputToGateResult,
        },
      );
  let latestAuditResults = sweep1.gateResults;
  let remainingFindings = sweep1.inUnitBlockingFindings;
  let frozenQueue = auditWip?.frozenFindings ?? remainingFindings;

  if (!auditWip && (frozenQueue.length > 0 || sweep1.apiChangeRequests.length > 0)) {
    auditWip = {
      checkpointTree: runtime.activeTreeOid,
      waveBaseTree: runtime.activeTreeOid,
      round: 1,
      groups: [],
      frozenFindings: [...frozenQueue],
      remainingFindings: [...remainingFindings],
      shardReceipts: [...sweep1.gateResults],
      pendingApiChangeRequests: [...sweep1.apiChangeRequests],
      shardAssignments: sweep1.shards.map((shard) => ({ ...shard, files: [...shard.files] })),
    };
    await input.saveAuditWip?.(auditWip);
    auditWip = await dispatchAndRecheckAuditRequests(runtime, auditWip);
    latestAuditResults = auditWip.shardReceipts;
    remainingFindings = auditWip.remainingFindings;
    frozenQueue = auditWip.frozenFindings;
  }

  const landedFindingIds = new Set<string>();
  for (let round = auditWip?.round ?? 1; round <= maxAuditRounds && remainingFindings.length > 0; round++) {
    const entry = policyEngine.unit.decideAuditRoundEntry({
      round,
      maxAuditRounds,
      remainingFindings,
      pendingApiChangeRequests: auditWip?.pendingApiChangeRequests,
      landedFindingIds,
      nonCodeCategories: NON_CODE_AUDIT_CATEGORIES,
    });
    if (entry.kind === 'dispatch-pending-api' && auditWip) {
      auditWip = await dispatchPendingAuditRequests(runtime, auditWip);
      round -= 1;
      continue;
    }
    if (entry.kind !== 'grouped-repair') break;

    const roundOutcome = await runAuditRemediationRound({
      runtime, round, maxAuditRounds, activeBatch: entry.activeBatch,
      frozenQueue, remainingFindings, latestAuditResults, landedFindingIds, initialAuditWip: auditWip,
    });
    auditWip = roundOutcome.auditWip;

    const postDecision = policyEngine.unit.decideAuditPostRepair({
      triggeredApiEvoRebase: roundOutcome.triggeredApiEvoRebase,
      landedAnyChunk: roundOutcome.landedAnyChunk,
    });
    if (postDecision.kind === 'repeat-round') { round -= 1; continue; }
    if (postDecision.kind === 'advance-round') continue;

    auditWip = await runPostRepairUnitReaudit({
      runtime, auditWip, round, frozenQueue, remainingFindings, sweep1Shards: sweep1.shards,
    });
    landedFindingIds.clear();
    latestAuditResults = auditWip.shardReceipts;
    remainingFindings = auditWip.remainingFindings;
    frozenQueue = auditWip.frozenFindings;
  }

  const required = deferredTaskAuditPaths(ctx, unit.id);
  if (remainingFindings.length === 0 && required.size > 0) {
    const entries = await ctx.gitRepo.readTreeEntries(runtime.activeTreeOid);
    const uncovered = uncoveredDeferredAuditPaths(runtime.generation, required, entries, latestAuditResults);
    if (uncovered.length > 0) {
      const finding: GateFinding = {
        id: `positive-evidence:deferred-task-audit:${unit.id}`,
        category: 'semantic-audit-incomplete-coverage',
        severity: 'critical',
        message: `No verified deferred-task coverage matches the final unit tree for: ${uncovered.join(', ')}`,
      };
      remainingFindings = [finding];
    }
  }
  return finalizeUnitCertification(runtime, remainingFindings, latestAuditResults);
}
import { runRecordedGateExecution } from '../../../verification/workspace/ledger.js';
