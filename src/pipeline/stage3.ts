/**
 * Stage 3: Continuous Ready-DAG Build, Optimistic Merge Queue, Unit Gates &
 * Global Verified Safe Cuts.
 *
 * Executes the frozen plan via Cadre's `runStage3Flow` (`concurrentNodes: true`)
 * with `LedgerCheckpointAdapter` (Git-receipt-derived completion authority).
 *
 * @module pipeline/stage3
 */

import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import pLimit from 'p-limit';
import { ensureDir } from '../util/fs.js';
import {
  computeEffectiveParallelWidth,
  normalizeSourcePath,
  runStage3Flow,
  sliceTaskContext,
} from '../analysis/index.js';
import {
  ContractAmendmentRequestSchema,
  type ContractAmendmentRequest,
  type DiagnosticPack as PromptDiagnosticPack,
} from '../agents/index.js';
import { GENERIC_MANIFEST_NAMES } from '../languages/metadata.js';
import {
  GateFindingSchema,
  resolvePolicySpec,
  type AuthoredDelta,
  type CompilationUnitSpec,
  type FrozenPlan,
  type GateFinding,
  type GateResult,
  type TaskSpec,
  type UnitCertificate,
} from '../spec/index.js';
import {
  GateRunner,
  bindGate,
  buildDiagnosticPack,
  createCommandGate,
  createContractWitnessGate,
  evaluateTaskRisk,
  ownedPathGuardGate,
  prohibitedDepsGate,
  stubAndFfiPolicyGate,
  symbolCoverageGate,
  type AuthoredFileContent,
  type ManifestFileContent,
} from '../verification/index.js';
import {
  OwnershipViolationError,
  SandboxService,
  type PostWireVerifyContext,
  type PostWireVerifyResult,
  type TreeEntry,
} from '../workspace/index.js';
import {
  LedgerCheckpointAdapter,
  STAGE3_FLOW_ID,
  collectActiveLineReceipts,
} from './checkpoint-adapter.js';
import {
  applyDeclarativeWiring,
  auditorOutputToGateResult,
  expandUnitCommand,
  parseStopBoundary,
  resolveUnitPackageName,
  type PipelineContext,
  type Stage3Output,
  type TaskExecutionOutput,
} from './types.js';

// ─── Global Verified Safe Cut Coordinator ────────────────────────────────────

export interface CutCoordinatorOptions {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly baselineCommit: string;
  readonly baselineTree: string;
}

/**
 * Separates per-unit `UnitCertificate`s from Global Safe Cuts (`safe/cut-<N>`).
 *
 * Guarantees every `safe/cut-<N>` contains ONLY a dependency-closed set of
 * certified units and ZERO uncertified bytes — either directly when
 * `integrationTip` is clean, or by deterministically replaying only certified
 * units' committed deltas onto the baseline tree and verifying that clean tree.
 */
export class CutCoordinator {
  private readonly ctx: PipelineContext;
  private readonly plan: FrozenPlan;
  private readonly baselineCommit: string;
  private readonly baselineTree: string;
  private readonly cutLock = pLimit(1);

  private readonly certifiedUnits = new Map<string, UnitCertificate>();
  private readonly startedUnits = new Set<string>();
  private readonly integratedTaskUnits = new Map<string, string>();
  private readonly cutUnitIds = new Set<string>();
  private readonly safeCuts: string[] = [];
  private readonly leadWaiters: Array<() => void> = [];
  private abortedError: Error | undefined;
  private cutIndex = 0;

  constructor(options: CutCoordinatorOptions) {
    this.ctx = options.ctx;
    this.plan = options.plan;
    this.baselineCommit = options.baselineCommit;
    this.baselineTree = options.baselineTree;

    // Seed from existing safe cuts / certified units on resume
    for (const sp of this.ctx.ledger.listSafePoints()) {
      if (sp.kind === 'cut' && sp.name.startsWith('cut-')) {
        const idx = Number.parseInt(sp.name.slice('cut-'.length), 10);
        if (Number.isFinite(idx) && idx > this.cutIndex) this.cutIndex = idx;
        this.safeCuts.push(sp.name);
        for (const c of sp.unitCerts) {
          this.certifiedUnits.set(c.unitId, c);
          this.cutUnitIds.add(c.unitId);
        }
      }
    }
    for (const unit of this.ctx.ledger.listUnits()) {
      if (unit.cert) {
        this.certifiedUnits.set(unit.unitId, unit.cert);
      }
    }
    for (const task of this.ctx.ledger.listTasks()) {
      if (task.status === 'integrated') {
        this.startedUnits.add(task.unitId);
        this.integratedTaskUnits.set(task.taskId, task.unitId);
      }
    }
  }

  getSafeCuts(): readonly string[] {
    return [...this.safeCuts];
  }

  getCertifiedUnits(): UnitCertificate[] {
    return [...this.certifiedUnits.values()].sort((a, b) => a.unitId.localeCompare(b.unitId));
  }

  /**
   * Abort the coordinator (e.g. on fatal sibling task/unit-gate failure) and
   * immediately wake all workers parked in `acquireSpeculativeSlot`.
   */
  abort(reason?: unknown): void {
    if (this.abortedError) return;
    this.abortedError = reason instanceof Error
      ? reason
      : new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Stage 3 flow aborted');
    while (this.leadWaiters.length > 0) {
      const wake = this.leadWaiters.shift();
      wake?.();
    }
  }

  /**
   * Enforce bounded speculative lead (`spec.verification.maxSpeculativeLead`)
   * without introducing static `levelsPerSync` straggler stalls. Tasks for
   * already-started units are never blocked so active units can always close.
   */
  async acquireSpeculativeSlot(unitId: string, signal?: AbortSignal): Promise<void> {
    const assertActive = (): void => {
      if (this.abortedError) {
        throw this.abortedError;
      }
      if (signal?.aborted) {
        throw new Error('Aborted while waiting for speculative lead window');
      }
    };

    assertActive();
    const maxLead = this.ctx.spec.verification.maxSpeculativeLead;
    if (this.startedUnits.has(unitId)) return;

    while (this.countUncertifiedIntegratedTasks() >= maxLead) {
      assertActive();
      await new Promise<void>((resolveWait) => {
        const onWake = (): void => {
          signal?.removeEventListener('abort', onAbort);
          resolveWait();
        };
        const onAbort = (): void => {
          const idx = this.leadWaiters.indexOf(onWake);
          if (idx >= 0) this.leadWaiters.splice(idx, 1);
          resolveWait();
        };
        this.leadWaiters.push(onWake);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    assertActive();
    this.startedUnits.add(unitId);
  }

  onTaskIntegrated(taskId: string, unitId: string): void {
    this.startedUnits.add(unitId);
    this.integratedTaskUnits.set(taskId, unitId);
  }

  async onUnitCertified(cert: UnitCertificate, signal?: AbortSignal): Promise<string | undefined> {
    return this.cutLock(async () => {
      this.certifiedUnits.set(cert.unitId, cert);
      const closedSet = this.computeDependencyClosedCertifiedUnits();
      const hasNewCertified = [...closedSet].some((id) => !this.cutUnitIds.has(id));
      if (!hasNewCertified) {
        return undefined;
      }

      const generation = this.ctx.getGeneration();
      const { receipts } = await collectActiveLineReceipts(this.ctx.gitRepo);

      // Filter receipts after baselineCommit
      const baselineIdx = receipts.findIndex((r) => r.commitOid === this.baselineCommit);
      const postBaselineReceipts = baselineIdx >= 0 ? receipts.slice(baselineIdx + 1) : receipts;

      // Determine whether integrationTip has zero uncertified bytes
      const hasUncertifiedBytes = postBaselineReceipts.some(
        (r) =>
          (r.receipt.kind === 'task' || r.receipt.kind === 'repair')
          && (!r.receipt.unitId || !closedSet.has(r.receipt.unitId)),
      );

      let cutCommitOid: string;
      let cutTreeOid: string;

      if (!hasUncertifiedBytes) {
        cutCommitOid = await this.ctx.gitRepo.getTipCommit();
        cutTreeOid = await this.ctx.gitRepo.getCommitTree(cutCommitOid);
      } else {
        // Deterministically replay ONLY certified-unit commits onto baselineTree
        const certifiedCommits = postBaselineReceipts.filter(
          (r) =>
            (r.receipt.kind === 'task' || r.receipt.kind === 'repair')
            && r.receipt.unitId !== undefined
            && closedSet.has(r.receipt.unitId),
        );
        cutTreeOid = await this.replayCertifiedCommitsOntoBaseline(certifiedCommits);

        // Verify constructed clean cut tree in an isolated worktree if build/test configured
        await this.verifyConstructedCutTree(cutTreeOid, closedSet, signal);

        cutCommitOid = await this.ctx.gitRepo.storeBaseline(
          `safe-cut-${this.cutIndex + 1}`,
          cutTreeOid,
        );
      }

      this.cutIndex += 1;
      const cutName = `cut-${this.cutIndex}`;
      const unitCerts = [...closedSet]
        .sort()
        .map((id) => this.certifiedUnits.get(id)!);

      const safePoint = await this.ctx.gitRepo.recordSafePoint(this.ctx.ledger, {
        generation,
        name: cutName,
        kind: 'cut',
        commitOid: cutCommitOid,
        treeOid: cutTreeOid,
        unitCerts,
      });

      for (const id of closedSet) {
        this.cutUnitIds.add(id);
      }
      this.safeCuts.push(safePoint.name);
      this.ctx.progress.onSafePointRecorded(safePoint.name, safePoint.kind);
      this.ctx.logger.info(
        `Recorded global safe cut "${safePoint.name}" (${unitCerts.length} certified unit(s), replayed=${hasUncertifiedBytes})`,
      );

      // Wake any workers waiting on bounded speculative lead
      while (this.leadWaiters.length > 0) {
        const wake = this.leadWaiters.shift();
        wake?.();
      }
      return safePoint.name;
    });
  }

  private countUncertifiedIntegratedTasks(): number {
    let count = 0;
    for (const unitId of this.integratedTaskUnits.values()) {
      if (!this.cutUnitIds.has(unitId)) count += 1;
    }
    return count;
  }

  private computeDependencyClosedCertifiedUnits(): Set<string> {
    const unitById = new Map<string, CompilationUnitSpec>(
      this.plan.units.map((u) => [u.id, u]),
    );
    const closed = new Set<string>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const unitId of this.certifiedUnits.keys()) {
        if (closed.has(unitId)) continue;
        const unit = unitById.get(unitId);
        if (!unit) continue;
        if (unit.dependsOn.every((dep) => closed.has(dep))) {
          closed.add(unitId);
          changed = true;
        }
      }
    }
    return closed;
  }

  private async replayCertifiedCommitsOntoBaseline(
    certifiedCommits: readonly { readonly commitOid: string }[],
  ): Promise<string> {
    const entries = new Map<string, TreeEntry>(
      await this.ctx.gitRepo.readTreeEntries(this.baselineTree),
    );

    for (const item of certifiedCommits) {
      const parents = await this.ctx.gitRepo.getCommitParents(item.commitOid);
      const parentTree = parents[0]
        ? await this.ctx.gitRepo.getCommitTree(parents[0])
        : await this.ctx.gitRepo.getEmptyTreeOid();
      const commitTree = await this.ctx.gitRepo.getCommitTree(item.commitOid);
      const diffs = await this.ctx.gitRepo.diffTrees(parentTree, commitTree);

      for (const d of diffs) {
        if (d.status === 'D') {
          entries.delete(d.path);
        } else {
          entries.set(d.path, { mode: d.newMode, oid: d.newOid });
        }
      }
    }

    return this.ctx.gitRepo.buildTreeFromEntries(entries);
  }

  private async verifyConstructedCutTree(
    cutTreeOid: string,
    closedUnits: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<void> {
    const buildCmd = this.ctx.spec.target.commands.build;
    const testCmd = this.ctx.spec.target.commands.test;
    if (!buildCmd && !testCmd) return;
    const effectiveSignal = signal ?? this.ctx.signal;

    const lease = await this.ctx.worktreePool.acquire(this.baselineCommit, {
      leaseId: `cut-verify-${Date.now()}-${randomUUID().slice(0, 6)}`,
      cacheSeed: this.ctx.languagePack.cacheSeed,
      cacheKey: this.ctx.cacheKey,
    });
    try {
      await this.ctx.gitRepo.materializeTreeToDir(cutTreeOid, lease.path);
      const steps = [];
      if (buildCmd) {
        steps.push(
          bindGate(
            createCommandGate({
              name: `cut-build:${[...closedUnits].sort().join('+')}`,
              tier: 2,
              kind: 'build',
              command: buildCmd,
              cwd: lease.path,
              sandbox: this.ctx.sandbox,
              env: lease.env,
              writableRoots: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
              timeoutMs: this.ctx.spec.verification.commandTimeoutMs,
              signal: effectiveSignal,
            }),
            { treeOid: cutTreeOid },
            { gateKind: 'build' },
          ),
        );
      }
      if (testCmd) {
        steps.push(
          bindGate(
            createCommandGate({
              name: `cut-test:${[...closedUnits].sort().join('+')}`,
              tier: 2,
              kind: 'test',
              command: testCmd,
              cwd: lease.path,
              sandbox: this.ctx.sandbox,
              env: lease.env,
              writableRoots: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
              timeoutMs: this.ctx.spec.verification.commandTimeoutMs,
              signal: effectiveSignal,
            }),
            { treeOid: cutTreeOid },
            { gateKind: 'test' },
          ),
        );
      }
      const runner = new GateRunner({ waivers: this.ctx.spec.policy.waivers });
      const summary = await runner.runAll(cutTreeOid, steps);
      if (!summary.passed) {
        const msg = summary.failedResults
          .flatMap((r) => r.findings.map((f) => f.message))
          .join('; ');
        throw new Error(`Constructed safe cut tree failed verification: ${msg}`);
      }
    } finally {
      await lease.release();
    }
  }
}

// ─── Helper Functions ────────────────────────────────────────────────────────

async function readChangedFiles(
  worktreePath: string,
  authoredDelta: AuthoredDelta,
): Promise<AuthoredFileContent[]> {
  const paths = [...authoredDelta.added, ...authoredDelta.modified];
  const files: AuthoredFileContent[] = [];
  for (const relPath of paths) {
    try {
      const content = await readFile(join(worktreePath, relPath), 'utf-8');
      files.push({ path: relPath, content });
    } catch {
      // Binary or removed file; skip
    }
  }
  return files;
}

async function readManifestFiles(
  ctx: PipelineContext,
  worktreePath: string,
  treeOid: string,
): Promise<ManifestFileContent[]> {
  const entries = await ctx.gitRepo.readTreeEntries(treeOid);
  const manifests: ManifestFileContent[] = [];
  for (const relPath of entries.keys()) {
    const base = basename(relPath);
    const ext = extname(base);
    if (
      ctx.languagePack.manifestNames.includes(base)
      || (ext.length > 0 && ctx.languagePack.manifestExtensions.includes(ext))
    ) {
      try {
        const content = await readFile(join(worktreePath, relPath), 'utf-8');
        manifests.push({ path: relPath, content });
      } catch {
        // Unreadable manifest; skip
      }
    }
  }
  return manifests;
}

function buildSyntheticUnifiedDiff(files: readonly AuthoredFileContent[]): string {
  if (files.length === 0) return '';
  return files
    .map((f) => {
      const lines = f.content.split(/\r?\n/).map((l) => `+${l}`).join('\n');
      return `diff --git a/${f.path} b/${f.path}\n+++ b/${f.path}\n@@ -0,0 +1,${f.content.split(/\r?\n/).length} @@\n${lines}`;
    })
    .join('\n');
}

async function computeWiringDiff(
  ctx: PipelineContext,
  baseCommit: string,
  worktreePath: string,
  wiringPaths: readonly string[],
): Promise<string | undefined> {
  if (wiringPaths.length === 0) return undefined;
  const baseTree = await ctx.gitRepo.getCommitTree(baseCommit);
  const baseEntries = await ctx.gitRepo.readTreeEntries(baseTree);
  const diffLines: string[] = [];

  for (const relPath of wiringPaths) {
    const oldEntry = baseEntries.get(relPath);
    const oldText = oldEntry ? await ctx.gitRepo.readBlob(oldEntry.oid).catch(() => '') : '';
    const newText = await readFile(join(worktreePath, relPath), 'utf-8').catch(() => '');
    const oldSet = new Set(oldText.split(/\r?\n/));
    const newSet = new Set(newText.split(/\r?\n/));
    for (const line of newText.split(/\r?\n/)) {
      if (line.trim() && !oldSet.has(line)) diffLines.push(`+${line}`);
    }
    for (const line of oldText.split(/\r?\n/)) {
      if (line.trim() && !newSet.has(line)) diffLines.push(`-${line}`);
    }
  }

  return diffLines.length > 0 ? diffLines.join('\n') : undefined;
}

function recordGateResultsToLedger(
  ctx: PipelineContext,
  generation: number,
  scopeKind: string,
  scopeId: string,
  results: readonly GateResult[],
): void {
  for (const r of results) {
    ctx.ledger.recordGateResult(generation, {
      id: `${scopeKind}:${scopeId}:${r.gateName}:${randomUUID().slice(0, 8)}`,
      scopeKind,
      scopeId,
      gateName: r.gateName,
      treeOid: r.treeOid,
      passed: r.passed,
      findings: r.findings,
      evidence: r.evidence,
      deferred: r.deferred,
      deferralReason: r.deferralReason,
    });
  }
}

function filterPlanForTargetUnit(plan: FrozenPlan, targetUnitId: string): FrozenPlan {
  const unitById = new Map(plan.units.map((u) => [u.id, u]));
  if (!unitById.has(targetUnitId)) {
    throw new Error(`Stop boundary unit "${targetUnitId}" does not exist in frozen plan`);
  }

  const neededUnits = new Set<string>();
  const visit = (id: string): void => {
    if (neededUnits.has(id)) return;
    neededUnits.add(id);
    const u = unitById.get(id);
    for (const dep of u?.dependsOn ?? []) visit(dep);
  };
  visit(targetUnitId);

  const units = plan.units.filter((u) => neededUnits.has(u.id));
  const tasks = plan.tasks.filter((t) => neededUnits.has(t.unitId));
  const width = computeEffectiveParallelWidth(tasks);
  return {
    ...plan,
    units,
    tasks,
    effectiveParallelWidth: width.effectiveParallelWidth,
    serializationRatio: width.serializationRatio,
  };
}

const AUTO_GENERATED_LOCKFILES = [
  'Cargo.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'go.sum',
  'poetry.lock',
  'uv.lock',
] as const;

/**
 * Restore auto-generated root lockfiles (e.g. `Cargo.lock` touched by local
 * `cargo test`) back to their exact `baseCommit` state before snapshotting a
 * worker's authored delta, so local build/test runs never trigger false
 * protected-manifest ownership violations and workers cannot smuggle lockfile edits.
 */
async function restoreAutoGeneratedLockfiles(
  ctx: PipelineContext,
  baseCommit: string,
  worktreePath: string,
): Promise<void> {
  const baseTreeOid = await ctx.gitRepo.getCommitTree(baseCommit);
  const baseEntries = await ctx.gitRepo.readTreeEntries(baseTreeOid);
  for (const lockName of AUTO_GENERATED_LOCKFILES) {
    const absPath = join(worktreePath, lockName);
    const baseEntry = baseEntries.get(lockName);
    if (baseEntry) {
      const content = await ctx.gitRepo.readBlob(baseEntry.oid);
      await writeFile(absPath, content, 'utf-8');
    } else {
      await rm(absPath, { force: true }).catch(() => undefined);
    }
  }
}

function computeEffectiveOwnedPaths(
  task: TaskSpec,
  unit: CompilationUnitSpec,
  plan: FrozenPlan,
  declaredTestFiles: readonly string[],
): string[] {
  const effective = new Set<string>(task.ownedPaths);
  const unitPrefix = unit.targetPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const testDirPrefix = unitPrefix ? `${unitPrefix}/tests/` : 'tests/';

  const otherOwned = new Set<string>();
  for (const other of plan.tasks) {
    if (other.id === task.id) continue;
    for (const p of other.ownedPaths) {
      otherOwned.add(p.replaceAll('\\', '/').replace(/^\.\//, ''));
    }
  }

  for (const raw of declaredTestFiles) {
    const norm = raw.replaceAll('\\', '/').replace(/^\.\//, '');
    if (!norm || norm.includes('..')) continue;
    if (!norm.startsWith(testDirPrefix)) continue;
    if (otherOwned.has(norm)) continue;
    effective.add(norm);
  }
  return [...effective];
}

// ─── Task Worker ─────────────────────────────────────────────────────────────

export async function executeTask(
  ctx: PipelineContext,
  plan: FrozenPlan,
  task: TaskSpec,
  unit: CompilationUnitSpec,
  cutCoordinator: CutCoordinator,
): Promise<TaskExecutionOutput> {
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const policy = resolvePolicySpec(ctx.spec.policy);
  const maxAttempts = 1 + ctx.spec.verification.maxTaskRetries;

  await cutCoordinator.acquireSpeculativeSlot(task.unitId, ctx.signal);
  ctx.progress.onTaskStarted(task.id, task.unitId);
  ctx.logger.info(
    `Stage 3 starting task "${task.id}" (unit=${task.unitId}, difficulty=${task.difficulty}, lines=${task.estimatedLines})`,
  );

  let diagnosticPack: PromptDiagnosticPack | undefined;
  let lastError = `Task ${task.id} failed`;
  let usedOwnershipRepair = false;
  let contractAmendmentsUsed = 0;
  let previousOwnedContents: Map<string, string> | undefined;
  let priorAuditSummary: string | undefined;
  let lastFailureWasLocalized = false;

  // Hydrate persisted failed attempt tree & diagnostics from the same generation
  // so crash/resume continues incrementally instead of restarting from scratch.
  const latestAttempt = ctx.ledger.getLatestAttempt(task.id, generation);
  if (latestAttempt && latestAttempt.status === 'failed' && latestAttempt.authoredTree) {
    try {
      const treeEntries = await ctx.gitRepo.readTreeEntries(latestAttempt.authoredTree);
      const diag = latestAttempt.diagnostic;
      const diagOwnedPaths =
        Array.isArray(diag?.['ownedPaths'])
          ? diag['ownedPaths'].filter((p): p is string => typeof p === 'string')
          : [];
      const restorableOwnedPaths = computeEffectiveOwnedPaths(task, unit, plan, diagOwnedPaths);
      const restored = new Map<string, string>();
      for (const rawPath of restorableOwnedPaths) {
        const normPath = rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
        const entry = treeEntries.get(normPath);
        if (entry) {
          restored.set(normPath, await ctx.gitRepo.readBlob(entry.oid));
        }
      }
      if (restored.size > 0) {
        previousOwnedContents = restored;
      }
      if (diag) {
        if (typeof diag['priorAuditSummary'] === 'string' && diag['priorAuditSummary'].length > 0) {
          priorAuditSummary = diag['priorAuditSummary'];
        }
        const hydratedFindings: GateFinding[] = [];
        if (Array.isArray(diag['findings'])) {
          for (const rawFinding of diag['findings']) {
            const parsed = GateFindingSchema.safeParse(rawFinding);
            if (parsed.success) hydratedFindings.push(parsed.data);
          }
        }
        const reason =
          typeof diag['reason'] === 'string' && diag['reason'].length > 0
            ? diag['reason']
            : typeof diag['error'] === 'string' && diag['error'].length > 0
              ? diag['error']
              : 'Resumed from persisted failed attempt';
        const commandOutput =
          typeof diag['commandOutput'] === 'string' && diag['commandOutput'].length > 0
            ? diag['commandOutput']
            : typeof diag['summary'] === 'string' && diag['summary'].length > 0
              ? diag['summary']
            : undefined;
        diagnosticPack = {
          attempt: 1,
          reason,
          ...(commandOutput !== undefined ? { commandOutput } : {}),
          ...(hydratedFindings.length > 0 ? { findings: hydratedFindings } : {}),
        };
      }
      ctx.logger.info(
        `Resuming task "${task.id}" from persisted failed attempt tree (${latestAttempt.authoredTree.slice(0, 12)})`,
      );
    } catch {
      // Unreadable or GC'd attempt tree; fall back cleanly to fresh attempt 1
    }
  }

  const operatorGuidance = ctx.taskGuidanceOverrides?.[task.id];

  try {
    await ctx.progress.writeSnapshot(ctx.stateDir);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (ctx.signal?.aborted) {
        throw new Error(`Task "${task.id}" aborted`);
      }
      const attemptId = `${task.id}:g${generation}:a${attempt}:${randomUUID().slice(0, 6)}`;
      const baseCommit = await ctx.gitRepo.getTipCommit();
      const lease = await ctx.worktreePool.acquire(baseCommit, {
        leaseId: `task-${task.id.replace(/[^A-Za-z0-9._-]+/g, '_')}-a${attempt}-${randomUUID().slice(0, 6)}`,
        cacheSeed: ctx.languagePack.cacheSeed,
        cacheKey: ctx.cacheKey,
      });

      let audited = false;

      try {
        // Carry forward the task's own authored files from the previous failed
        // attempt onto the latest integration tip so retries edit incrementally
        // instead of rewriting from an empty skeleton and oscillating.
        if (previousOwnedContents && previousOwnedContents.size > 0) {
          for (const [relPath, content] of previousOwnedContents) {
            const absPath = join(lease.path, relPath);
            await ensureDir(dirname(absPath));
            await writeFile(absPath, content, 'utf-8');
          }
        }
        // 1. $0 deterministic 1-hop context slice
        const pinnedSkeletons = [
          ...new Set([
            ...(ctx.skeletonInventory?.unitFiles?.[task.unitId] ?? []),
            ...(task.facadeFiles ?? []),
          ]),
        ];
        const sliced = ctx.sourceIndex
          ? sliceTaskContext(task, ctx.sourceIndex.graph, {
              sourceRoot: ctx.spec.source.path,
              spec: ctx.spec,
              skeletonFiles: pinnedSkeletons,
            })
          : undefined;

        const sourceFiles = (sliced?.sourceSpans ?? [])
          .filter((sp) => sp.snippet !== undefined)
          .map((sp) => ({ filePath: sp.filePath, content: sp.snippet! }));
        const symbolSignatures = [
          ...(sliced?.sourceSpans.flatMap((sp) => sp.signatures) ?? []),
          ...(sliced?.oneHopCallees.map((c) => `${c.symbolName}: ${c.signature ?? c.kind}`) ?? []),
          ...(sliced?.referencedTypes.map((t) => `${t.symbolName}: ${t.signature ?? t.kind}`) ?? []),
        ];

        const extraSections: Record<string, string> = {};
        const declarationContext = sliced?.outOfLineDeclarations?.length
          ? [
              'These are declarations, not ownership of their out-of-line implementation bodies. Preserve the target declaration/export through the compiled boundary contract; do not duplicate implementations assigned to another source file. Those implementation tasks may still have skeleton bodies until their unit gate.',
              ...sliced.outOfLineDeclarations.map((declaration) =>
                `- \`${declaration.symbolName}\`: declared in \`${declaration.declarationFile}\`, defined in \`${declaration.definitionFile}\`.`,
              ),
            ].join('\n')
          : undefined;
        if (declarationContext) {
          extraSections['Out-of-Line Declarations (SCIP Definition Provenance)'] = declarationContext;
        }
        if (operatorGuidance) {
          extraSections['Operator Retry Guidance'] = operatorGuidance;
        }
        if (task.deferredCycleDeps && task.deferredCycleDeps.length > 0) {
          extraSections['Deferred Cycle Seams'] = [
            `This task is part of a broken intra-unit call cycle. The following peer task(s) are NOT prerequisites and may still contain Stage 2 placeholder bodies: ${task.deferredCycleDeps.join(', ')}.`,
            'Program against their compiled Stage 2 seam contracts/signatures and isolate your Stage 3 unit tests from unimplemented peer bodies; the Unit Gate runs full cycle integration tests once all sibling tasks land.',
          ].join('\n');
        }
        if (previousOwnedContents && previousOwnedContents.size > 0) {
          extraSections['Prior Attempt Materialized'] =
            `Your previous attempt's files (${[...previousOwnedContents.keys()].join(', ')}) are already present in the worktree. Edit them directly to resolve ONLY the findings in the DiagnosticPack rather than rewriting from scratch.`;
        }

        // 2. Assemble 3-layer prefix-cached prompt
        const prompt = await ctx.promptAssembler.assemble({
          role: 'implementer',
          unitId: task.unitId,
          taskContext: {
            task,
            sourceFiles,
            symbolSignatures,
            targetFiles: task.ownedPaths,
            obligations: ctx.obligationLedger.list({ ownerTaskId: task.id, status: 'open' }),
            ...(Object.keys(extraSections).length > 0 ? { extraSections } : {}),
          },
          diagnosticPack,
        });

        // 3. Invoke implementer (code + focused unit tests in 1 hot session)
        const retryKind = attempt === 2 && lastFailureWasLocalized ? 'localized-fix' : 'full';
        let launched = await ctx.launcher.launch({
          role: 'implementer',
          stage: 'stage3',
          generation,
          prompt,
          cwd: lease.path,
          writableDirs: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
          readOnlyDirs: [ctx.spec.source.path],
          taskId: task.id,
          unitId: task.unitId,
          difficulty: task.difficulty,
          attempt,
          ...(attempt > 1 ? { retryKind } : {}),
          mcpServers: ctx.getMcpServers(),
          signal: ctx.signal,
          extraEnv: lease.env,
        });

        // 1-shot in-worktree format recovery when implementer already wrote code but omitted/malformed aamf-json
        if (!launched.ok && launched.errorKind === 'schema') {
          ctx.logger.warn(
            `Stage 3 implementer schema/format error on ${task.id} (${launched.error}); retrying once in same worktree`,
          );
          const formatRetryPrompt = await ctx.promptAssembler.assemble({
            role: 'implementer',
            unitId: task.unitId,
            taskContext: {
              task,
              sourceFiles,
              symbolSignatures,
              targetFiles: task.ownedPaths,
              obligations: ctx.obligationLedger.list({ ownerTaskId: task.id, status: 'open' }),
              extraSections: {
                ...extraSections,
                'Format Recovery':
                  `Your file edits from the previous turn are already present in this worktree. Do NOT rewrite everything — verify your edits inside ownedPaths and end your response with a single valid fenced \`aamf-json\` block.`,
              },
            },
            diagnosticPack: {
              attempt,
              reason: `Previous implementer response failed output parsing (${launched.error}). Emit a valid fenced \`aamf-json\` block.`,
            },
          });
          launched = await ctx.launcher.launch({
            role: 'implementer',
            stage: 'stage3',
            generation,
            prompt: formatRetryPrompt,
            cwd: lease.path,
            writableDirs: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
            readOnlyDirs: [ctx.spec.source.path],
            taskId: task.id,
            unitId: task.unitId,
            difficulty: task.difficulty,
            attempt,
            ...(attempt > 1 ? { retryKind } : {}),
            mcpServers: ctx.getMcpServers(),
            signal: ctx.signal,
            extraEnv: lease.env,
          });
        }

        if (!launched.ok) {
          if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
            throw new Error(`Task "${task.id}" cancelled: ${launched.error}`);
          }
          // Preserve any owned files already written on disk before failing this attempt
          const preservedOnLaunchErr = new Map<string, string>();
          for (const relPath of task.ownedPaths) {
            try {
              preservedOnLaunchErr.set(relPath, await readFile(join(lease.path, relPath), 'utf-8'));
            } catch {
              // File not yet created on disk; skip
            }
          }
          let failedTreeOid: string | undefined;
          if (preservedOnLaunchErr.size > 0) {
            previousOwnedContents = preservedOnLaunchErr;
            await restoreAutoGeneratedLockfiles(ctx, baseCommit, lease.path);
            failedTreeOid = await ctx.gitRepo.writeTreeFromDir(lease.path, ctx.excludeMatcher);
            await ctx.gitRepo.pinAttemptTree(task.id, failedTreeOid).catch(() => undefined);
          }
          lastFailureWasLocalized = false;
          lastError = launched.error;
          const launchReason = `Implementer invocation failed (${launched.errorKind}): ${launched.error}`;
          ctx.ledger.recordAttempt(generation, {
            attemptId,
            taskId: task.id,
            baseCommit,
            ...(failedTreeOid !== undefined ? { authoredTree: failedTreeOid } : {}),
            status: 'failed',
            diagnostic: {
              reason: launchReason,
              summary: launched.error,
              ownedPaths: task.ownedPaths,
              ...(priorAuditSummary !== undefined ? { priorAuditSummary } : {}),
              findings: [],
              errorKind: launched.errorKind,
              error: launched.error,
            },
          });
          diagnosticPack = {
            attempt,
            reason: launchReason,
          };
          continue;
        }

        await restoreAutoGeneratedLockfiles(ctx, baseCommit, lease.path);
        const effectiveOwnedPaths = computeEffectiveOwnedPaths(
          task,
          unit,
          plan,
          launched.output.testFiles,
        );

        // Controlled Stage 3 contract amendment requested explicitly by implementer
        if (launched.output.contractAmendment) {
          const preservedBeforeAmend = new Map<string, string>();
          for (const relPath of effectiveOwnedPaths) {
            try {
              preservedBeforeAmend.set(relPath, await readFile(join(lease.path, relPath), 'utf-8'));
            } catch {
              // File not yet created on disk; skip
            }
          }
          if (preservedBeforeAmend.size > 0) {
            previousOwnedContents = preservedBeforeAmend;
          }

          if (contractAmendmentsUsed >= MAX_CONTRACT_AMENDMENTS_PER_TASK || attempt >= maxAttempts) {
            lastError = `Contract amendment limit reached (${MAX_CONTRACT_AMENDMENTS_PER_TASK}) for ${task.id}: ${launched.output.contractAmendment.reason}`;
            diagnosticPack = {
              attempt,
              reason: `${lastError}. Implement cleanly within your ownedPaths (${effectiveOwnedPaths.join(', ')}) against the compiled contracts on disk.`,
            };
            continue;
          }

          contractAmendmentsUsed += 1;
          ctx.logger.info(
            `Stage 3 applying controlled contract amendment ${contractAmendmentsUsed}/${MAX_CONTRACT_AMENDMENTS_PER_TASK} requested by "${task.id}" (${launched.output.contractAmendment.targetFiles.join(', ')})`,
          );
          const amendRes = await attemptContractAmendment(
            ctx,
            plan,
            unit,
            task,
            launched.output.contractAmendment,
            attempt,
          );
          if (amendRes.merged) {
            usedOwnershipRepair = true;
            // Drop any owned file that the amendment updated on integration so the implementer sees the new signature
            if (previousOwnedContents) {
              for (const touched of amendRes.modifiedPaths) {
                previousOwnedContents.delete(touched);
              }
            }
            ctx.logger.info(
              `Stage 3 contract amendment merged for "${task.id}" (commit=${amendRes.commitOid.slice(0, 8)}, files=${amendRes.modifiedPaths.join(', ')})`,
            );
            lastFailureWasLocalized = false;
            diagnosticPack = {
              attempt,
              reason: `Contract amendment applied on integration (${amendRes.modifiedPaths.join(', ')}). Re-read the updated boundary contracts and finish implementing "${task.id}" inside your ownedPaths (${effectiveOwnedPaths.join(', ')}).`,
            };
          } else {
            ctx.logger.warn(
              `Stage 3 contract amendment rejected for "${task.id}": ${amendRes.error}`,
            );
            lastError = `Contract amendment rejected: ${amendRes.error}`;
            diagnosticPack = {
              attempt,
              reason: `${lastError}. Adjust your request or implement within your ownedPaths (${effectiveOwnedPaths.join(', ')}).`,
            };
          }
          continue;
        }

        const authoredTreeOid = await ctx.gitRepo.writeTreeFromDir(lease.path, ctx.excludeMatcher);
        const effectiveTask: TaskSpec =
          effectiveOwnedPaths.length === task.ownedPaths.length
            ? task
            : { ...task, ownedPaths: effectiveOwnedPaths };

        // 4. Submit candidate to optimistic MergeQueue
        const submission = await ctx.mergeQueue.submit({
          generation,
          planHash: runPlanHash,
          taskId: task.id,
          unitId: task.unitId,
          baseCommit,
          authoredTreeOid,
          ownedPaths: effectiveOwnedPaths,
          dependsOn: task.dependsOn,
          sequentialAfter: task.sequentialAfter,
          wiringDelta: launched.output.wiringDelta,
          cacheKey: ctx.cacheKey,
          applyWiring: async (worktreeDir, delta, authoredDelta) => {
            await applyDeclarativeWiring(
              worktreeDir,
              delta,
              authoredDelta,
              ctx.languagePack,
              unit.targetPath,
            );
          },
          verifyPostWire: async (verifyCtx: PostWireVerifyContext): Promise<PostWireVerifyResult> => {
            const changedFiles = await readChangedFiles(
              verifyCtx.worktreePath,
              verifyCtx.authoredDelta,
            );
            const manifests = await readManifestFiles(
              ctx,
              verifyCtx.worktreePath,
              verifyCtx.treeOid,
            );
            const unifiedDiff = buildSyntheticUnifiedDiff(changedFiles);
            const unitPkg = await resolveUnitPackageName(
              ctx.languagePack,
              verifyCtx.worktreePath,
              unit,
            );

            // Tier 0 static gates + Tier 1 incremental build/test
            const mappedSymbols = new Set<string>(task.symbolNames);
            const steps = [
              bindGate(
                ownedPathGuardGate,
                {
                  treeOid: verifyCtx.treeOid,
                  task: effectiveTask,
                  authoredDelta: verifyCtx.authoredDelta,
                  languagePack: ctx.languagePack,
                  unifiedDiff,
                  strictLintPolicy: policy.strictDeadCodeLint,
                },
                { gateKind: 'static' },
              ),
              bindGate(
                prohibitedDepsGate,
                {
                  treeOid: verifyCtx.treeOid,
                  manifests,
                  prohibitedDependencies: policy.prohibitedDependencies,
                  languagePack: ctx.languagePack,
                  waivers: policy.waivers,
                },
                { gateKind: 'static' },
              ),
              bindGate(
                stubAndFfiPolicyGate,
                {
                  treeOid: verifyCtx.treeOid,
                  files: changedFiles,
                  languagePack: ctx.languagePack,
                  policy,
                },
                { gateKind: 'static' },
              ),
              bindGate(
                symbolCoverageGate,
                {
                  treeOid: verifyCtx.treeOid,
                  assignedSymbols: task.symbolNames,
                  mappedSymbols,
                  waivers: policy.waivers,
                  allowEmptyAssigned: task.symbolNames.length === 0,
                },
                { gateKind: 'static' },
              ),
            ];

            const buildTpl = ctx.spec.target.commands.unitBuild ?? ctx.spec.target.commands.build;
            if (buildTpl) {
              steps.push(
                bindGate(
                  createCommandGate({
                    name: `task-build:${task.id}`,
                    tier: 1,
                    kind: 'build',
                    command: expandUnitCommand(buildTpl, unitPkg),
                    cwd: verifyCtx.worktreePath,
                    sandbox: ctx.sandbox,
                    env: verifyCtx.env,
                    writableRoots: [
                      verifyCtx.worktreePath,
                      ...(verifyCtx.cacheDir ? [verifyCtx.cacheDir] : []),
                    ],
                    timeoutMs: ctx.spec.verification.commandTimeoutMs,
                    signal: ctx.signal,
                    targetLanguage: ctx.spec.target.language,
                    customPacks: ctx.spec.languages,
                  }),
                  { treeOid: verifyCtx.treeOid },
                  { gateKind: 'build' },
                ),
              );
            }

            const testTpl = ctx.spec.target.commands.unitTest ?? ctx.spec.target.commands.test;
            if (testTpl) {
              steps.push(
                bindGate(
                  createCommandGate({
                    name: `task-test:${task.id}`,
                    tier: 1,
                    kind: 'test',
                    command: expandUnitCommand(testTpl, unitPkg),
                    cwd: verifyCtx.worktreePath,
                    sandbox: ctx.sandbox,
                    env: verifyCtx.env,
                    writableRoots: [
                      verifyCtx.worktreePath,
                      ...(verifyCtx.cacheDir ? [verifyCtx.cacheDir] : []),
                    ],
                    timeoutMs: ctx.spec.verification.commandTimeoutMs,
                    signal: ctx.signal,
                    targetLanguage: ctx.spec.target.language,
                    customPacks: ctx.spec.languages,
                  }),
                  { treeOid: verifyCtx.treeOid },
                  { gateKind: 'test', waiverScope: task.id },
                ),
              );
            }

            const gateRunner = new GateRunner({ waivers: policy.waivers });
            const summary = await gateRunner.runAll(verifyCtx.treeOid, steps);
            const allResults: GateResult[] = [...summary.results];

            if (!summary.passed) {
              recordGateResultsToLedger(ctx, generation, 'task', task.id, allResults);
              return {
                passed: false,
                gateResults: allResults,
                summary: buildDiagnosticPack(summary.failedResults, { unifiedDiff }).summary,
              };
            }

            // Host-deterministic risk evaluation -> immediate read-only auditor if high-risk or sampled
            const testResult = allResults.find((r) => r.evidence?.['gateKind'] === 'test');
            const independentTestsPassed =
              typeof testResult?.evidence?.['testsPassed'] === 'number'
                ? (testResult.evidence['testsPassed'] as number)
                : 0;

            const wiringDiff = await computeWiringDiff(
              ctx,
              verifyCtx.baseCommit,
              verifyCtx.worktreePath,
              verifyCtx.wiringPaths,
            );

            const risk = evaluateTaskRisk({
              planHash: plan.planHash,
              treeOid: verifyCtx.treeOid,
              task,
              auditMode: ctx.spec.verification.auditMode,
              sampleRate: ctx.spec.verification.sampleRate,
              authoredDelta: verifyCtx.authoredDelta,
              unifiedDiff,
              wiringPaths: verifyCtx.wiringPaths,
              ...(wiringDiff !== undefined ? { wiringDiff } : {}),
              independentTestsPassed,
              usedOwnershipRepair,
              languagePack: ctx.languagePack,
              maxLinesPerTask: ctx.spec.pipeline.maxLinesPerTask,
            });

            if (risk.requiresImmediateAudit) {
              audited = true;
              const auditStart = Date.now();
              const auditPrompt = await ctx.promptAssembler.assemble({
                role: 'auditor',
                unitId: task.unitId,
                taskContext: {
                  task,
                  targetFiles: [
                    ...verifyCtx.authoredDelta.added,
                    ...verifyCtx.authoredDelta.modified,
                  ],
                  extraSections: {
                    ...(declarationContext ? { 'Out-of-Line Declarations (SCIP Definition Provenance)': declarationContext } : {}),
                    'Audit Risk Triggers': risk.reasons.join(', '),
                    'Post-Wire Tree OID': verifyCtx.treeOid,
                    ...(priorAuditSummary ? { 'Prior Audit Findings (Verify Resolution & Regressions Only)': priorAuditSummary } : {}),
                  },
                },
              });

              let auditRes = await ctx.launcher.launch({
                role: 'auditor',
                stage: 'stage3',
                generation,
                prompt: auditPrompt,
                cwd: verifyCtx.worktreePath,
                readOnlyDirs: [verifyCtx.worktreePath, ctx.spec.source.path],
                taskId: task.id,
                unitId: task.unitId,
                attempt,
                mcpServers: ctx.getMcpServers(),
                signal: ctx.signal,
              });

              if (!auditRes.ok && auditRes.errorKind === 'schema') {
                ctx.logger.warn(
                  `Stage 3 auditor schema/format error on ${task.id} (${auditRes.error}); retrying auditor once`,
                );
                const retryAuditPrompt = await ctx.promptAssembler.assemble({
                  role: 'auditor',
                  unitId: task.unitId,
                  taskContext: {
                    task,
                    targetFiles: [
                      ...verifyCtx.authoredDelta.added,
                      ...verifyCtx.authoredDelta.modified,
                    ],
                    extraSections: {
                      ...(declarationContext ? { 'Out-of-Line Declarations (SCIP Definition Provenance)': declarationContext } : {}),
                      'Audit Risk Triggers': risk.reasons.join(', '),
                      'Post-Wire Tree OID': verifyCtx.treeOid,
                    },
                  },
                  diagnosticPack: {
                    attempt,
                    reason: `Previous auditor response failed output parsing (${auditRes.error}). End your response with a valid fenced \`aamf-json\` block.`,
                  },
                });
                auditRes = await ctx.launcher.launch({
                  role: 'auditor',
                  stage: 'stage3',
                  generation,
                  prompt: retryAuditPrompt,
                  cwd: verifyCtx.worktreePath,
                  readOnlyDirs: [verifyCtx.worktreePath, ctx.spec.source.path],
                  taskId: task.id,
                  unitId: task.unitId,
                  attempt,
                  mcpServers: ctx.getMcpServers(),
                  signal: ctx.signal,
                });
              }

              const auditGateResult: GateResult = auditRes.ok
                ? auditorOutputToGateResult(
                    `task-audit:${task.id}`,
                    1,
                    verifyCtx.treeOid,
                    Date.now() - auditStart,
                    auditRes.output,
                  )
                : {
                    gateName: `task-audit:${task.id}`,
                    tier: 1,
                    passed: false,
                    treeOid: verifyCtx.treeOid,
                    durationMs: Date.now() - auditStart,
                    findings: [
                      {
                        id: `task-audit:${task.id}:error`,
                        severity: 'critical',
                        category: 'audit-error',
                        message: auditRes.error,
                      },
                    ],
                    evidence: { gateKind: 'semantic-audit', status: 'failed' },
                  };

              const auditRunner = new GateRunner({ waivers: policy.waivers });
              const enforcedAudit = await auditRunner.runAll(verifyCtx.treeOid, [
                {
                  name: auditGateResult.gateName,
                  tier: 1,
                  gateKind: 'semantic-audit',
                  run: async () => auditGateResult,
                },
              ]);
              allResults.push(...enforcedAudit.results);
              recordGateResultsToLedger(ctx, generation, 'task', task.id, allResults);

              if (!enforcedAudit.passed) {
                return {
                  passed: false,
                  gateResults: allResults,
                  summary: buildDiagnosticPack(enforcedAudit.failedResults, { unifiedDiff }).summary,
                };
              }
            } else {
              allResults.push({
                gateName: `task-audit:${task.id}`,
                tier: 1,
                passed: true,
                treeOid: verifyCtx.treeOid,
                durationMs: 0,
                findings: [],
                deferred: true,
                ...(risk.deferralReason ? { deferralReason: risk.deferralReason } : {}),
                evidence: {
                  gateKind: 'semantic-audit',
                  status: 'deferred',
                  riskScore: risk.riskScore,
                  sampleHashValue: risk.sampleHashValue,
                  sampledForBenchmark: risk.sampledForBenchmark,
                },
              });
              recordGateResultsToLedger(ctx, generation, 'task', task.id, allResults);
            }

            return { passed: true, gateResults: allResults };
          },
        });

        ctx.progress.updateMergeMetrics(ctx.mergeQueue.getMetrics());

        if (submission.status === 'merged') {
          await ctx.gitRepo.clearAttemptRef(task.id).catch(() => undefined);
          ctx.ledger.recordAttempt(generation, {
            attemptId,
            taskId: task.id,
            baseCommit,
            authoredTree: authoredTreeOid,
            status: 'succeeded',
          });

          // Discharge task-owned placeholder obligations reported by implementer
          for (const placeholder of launched.output.dischargedPlaceholders) {
            const matching = ctx.obligationLedger
              .list({ kind: 'skeleton-placeholder', status: 'open' })
              .find((ob) => ob.id === placeholder || ob.subject === placeholder || ob.subject.endsWith(`:${placeholder}`));
            if (matching) {
              const updated = ctx.obligationLedger.discharge(
                matching.id,
                submission.treeOid,
                `Discharged by task ${task.id}`,
              );
              ctx.ledger.upsertObligation(generation, updated);
            }
          }

          // Trigger async generation-pinned advisory target index update (non-blocking)
          if (ctx.targetIndex) {
            const changed = [
              ...submission.receipt.authoredDelta.added,
              ...submission.receipt.authoredDelta.modified,
              ...submission.wiringPaths,
            ];
            void ctx.targetIndex
              .scheduleUpdate({
                generation,
                commitOid: submission.commitOid,
                changedFiles: changed,
              })
              .catch(() => undefined);
          }

          cutCoordinator.onTaskIntegrated(task.id, task.unitId);
          ctx.progress.onTaskCompleted(task.id, task.unitId);
          ctx.logger.info(
            `Stage 3 integrated task "${task.id}" (unit=${task.unitId}, attempt=${attempt}, audited=${audited}, commit=${submission.commitOid.slice(0, 8)})`,
          );
          await ctx.progress.writeSnapshot(ctx.stateDir);

          return {
            taskId: task.id,
            unitId: task.unitId,
            commitOid: submission.commitOid,
            treeOid: submission.treeOid,
            receipt: submission.receipt,
            attempts: attempt,
            audited,
          };
        }

        // Rejected candidate -> preserve task-owned files for incremental retry & build DiagnosticPack
        const preserved = new Map<string, string>();
        for (const relPath of effectiveOwnedPaths) {
          try {
            preserved.set(relPath, await readFile(join(lease.path, relPath), 'utf-8'));
          } catch {
            // File not yet created on disk; skip
          }
        }
        if (preserved.size > 0) {
          previousOwnedContents = preserved;
        }

        lastError = submission.reason;
        const pack = buildDiagnosticPack(submission.gateResults);
        const failedGateResults = submission.gateResults.filter((r) => !r.passed);
        const hasAuditFailure = failedGateResults.some(
          (r) => r.evidence?.['gateKind'] === 'semantic-audit',
        );
        const hasBuildOrTestFailure = failedGateResults.some(
          (r) => r.evidence?.['gateKind'] === 'build' || r.evidence?.['gateKind'] === 'test',
        );
        const hasNonCommandFailure = failedGateResults.some(
          (r) => r.evidence?.['gateKind'] !== 'build' && r.evidence?.['gateKind'] !== 'test',
        );
        const auditFindingsCount = failedGateResults
          .filter((r) => r.evidence?.['gateKind'] === 'semantic-audit')
          .reduce((sum, r) => sum + r.findings.length, 0);
        lastFailureWasLocalized =
          (!hasAuditFailure && hasBuildOrTestFailure && !hasNonCommandFailure)
          || (hasAuditFailure && auditFindingsCount > 0 && auditFindingsCount <= 2);

        if (hasAuditFailure) {
          const auditFindings = pack.findings
            .map((f) => `- [${f.severity}/${f.category}] ${f.id}${f.filePath ? ` (${f.filePath}${f.line !== undefined ? `:${f.line}` : ''})` : ''}: ${f.message}`)
            .join('\n');
          priorAuditSummary = auditFindings || pack.summary;
        }
        const mappedFindings = pack.findings.map((f) => ({
          id: f.id,
          severity: f.severity,
          category: f.category,
          message: f.message,
          ...(f.filePath ? { filePath: f.filePath } : {}),
          ...(f.line !== undefined ? { line: f.line } : {}),
          ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
        }));
        await ctx.gitRepo.pinAttemptTree(task.id, authoredTreeOid).catch(() => undefined);
        ctx.ledger.recordAttempt(generation, {
          attemptId,
          taskId: task.id,
          baseCommit,
          authoredTree: authoredTreeOid,
          status: 'failed',
          diagnostic: {
            reason: submission.reason,
            summary: pack.summary,
            ...(pack.commandOutput ? { commandOutput: pack.commandOutput } : {}),
            ownedPaths: effectiveOwnedPaths,
            ...(priorAuditSummary !== undefined ? { priorAuditSummary } : {}),
            findings: mappedFindings,
          },
        });
        diagnosticPack = {
          attempt,
          reason: submission.reason,
          commandOutput: pack.commandOutput ?? pack.summary,
          findings: mappedFindings,
        };

        // If the auditor identified a genuine Stage 2 seam omission via contractAmendment,
        // execute the serialized contract amendment before the implementer's next attempt.
        if (hasAuditFailure && contractAmendmentsUsed < MAX_CONTRACT_AMENDMENTS_PER_TASK && attempt < maxAttempts) {
          const rawAuditAmendment = failedGateResults
            .find((r) => r.evidence?.['gateKind'] === 'semantic-audit' && r.evidence?.['contractAmendment'] !== undefined)
            ?.evidence?.['contractAmendment'];
          const parsedAmendment = rawAuditAmendment !== undefined
            ? ContractAmendmentRequestSchema.safeParse(rawAuditAmendment)
            : undefined;
          if (parsedAmendment?.success) {
            contractAmendmentsUsed += 1;
            ctx.logger.info(
              `Stage 3 applying auditor-requested contract amendment ${contractAmendmentsUsed}/${MAX_CONTRACT_AMENDMENTS_PER_TASK} for "${task.id}" (${parsedAmendment.data.targetFiles.join(', ')})`,
            );
            const amendRes = await attemptContractAmendment(
              ctx,
              plan,
              unit,
              task,
              parsedAmendment.data,
              attempt,
            );
            if (amendRes.merged) {
              usedOwnershipRepair = true;
              if (previousOwnedContents) {
                for (const touched of amendRes.modifiedPaths) {
                  previousOwnedContents.delete(touched);
                }
              }
              ctx.logger.info(
                `Stage 3 auditor contract amendment merged for "${task.id}" (commit=${amendRes.commitOid.slice(0, 8)}, files=${amendRes.modifiedPaths.join(', ')})`,
              );
              diagnosticPack = {
                attempt,
                reason: `${submission.reason}. The host applied the auditor-requested contract amendment (${amendRes.modifiedPaths.join(', ')}) on integration; update your owned files to use the amended contract and resolve the findings.`,
                commandOutput: pack.commandOutput ?? pack.summary,
                findings: mappedFindings,
              };
            } else {
              ctx.logger.warn(
                `Stage 3 auditor contract amendment rejected for "${task.id}": ${amendRes.error}`,
              );
            }
          }
        }
      } catch (err) {
        lastFailureWasLocalized = false;
        if (err instanceof OwnershipViolationError && attempt < maxAttempts) {
          // Attempt narrow exclusive facade repair via resolver (zero self-waiver!)
          const allowedFacadePaths = err.violatedPaths.filter((p) => !p.includes('(symlink)'));
          if (allowedFacadePaths.length > 0) {
            try {
              const repairRes = await attemptFacadeRepair(
                ctx,
                plan,
                unit,
                task,
                allowedFacadePaths,
                err.message,
                attempt,
              );
              if (repairRes) {
                usedOwnershipRepair = true;
                ctx.logger.info(`Facade repair succeeded for ${task.id}; retrying task`);
              }
            } catch (repairErr) {
              ctx.logger.warn(
                `Facade repair attempt failed for ${task.id} (${repairErr instanceof Error ? repairErr.message : String(repairErr)}); retrying implementer`,
              );
            }
          }
          lastError = err.message;
          diagnosticPack = {
            attempt,
            reason: `Ownership violation: ${err.message}. Keep edits strictly inside ownedPaths (${task.ownedPaths.join(', ')}) or task-dedicated tests declared in testFiles, use wiringDelta for barrels/manifests, or emit contractAmendment for Stage 2 contract changes.`,
          };
          continue;
        }
        lastError = err instanceof Error ? err.message : String(err);
        if (attempt >= maxAttempts) throw err;
        diagnosticPack = { attempt, reason: lastError };
      } finally {
        await lease.release();
      }
    }

    ctx.progress.onTaskFailed(task.id, task.unitId, lastError);
    throw new Error(`Task "${task.id}" failed after ${maxAttempts} attempt(s): ${lastError}`);
  } catch (err) {
    ctx.progress.onTaskFailed(task.id, task.unitId, err instanceof Error ? err.message : String(err));
    await ctx.progress.writeSnapshot(ctx.stateDir);
    throw err;
  }
}

const MAX_CONTRACT_AMENDMENTS_PER_TASK = 2;

function isPathInsideDir(filePath: string, dirPath: string): boolean {
  const nf = normalizeSourcePath(filePath);
  const nd = normalizeSourcePath(dirPath).replace(/\/+$/, '');
  if (!nd || nd === '.') return true;
  return nf === nd || nf.startsWith(`${nd}/`);
}

function isProtectedContractPath(ctx: PipelineContext, filePath: string): boolean {
  const nf = normalizeSourcePath(filePath);
  const base = basename(nf);
  const ext = extname(base);
  const pack = ctx.languagePack;
  const isManifest =
    pack.manifestNames.includes(base)
    || GENERIC_MANIFEST_NAMES.includes(base)
    || (ext.length > 0 && pack.manifestExtensions.includes(ext));
  const isBarrel = pack.unitRootBarrels.some((b) => {
    const nb = normalizeSourcePath(b);
    return nf === nb || nf.endsWith(`/${nb}`);
  });
  return isManifest || isBarrel;
}

function resolveContractAmendmentPaths(
  ctx: PipelineContext,
  plan: FrozenPlan,
  unit: CompilationUnitSpec,
  task: TaskSpec,
  request: ContractAmendmentRequest,
): { readonly ok: true; readonly allowedPaths: readonly string[] } | { readonly ok: false; readonly error: string } {
  const unitById = new Map(plan.units.map((u) => [u.id, u]));
  const allowedUnitIds = new Set<string>([unit.id]);
  const visitAncestors = (uid: string): void => {
    for (const dep of unitById.get(uid)?.dependsOn ?? []) {
      if (!allowedUnitIds.has(dep)) {
        allowedUnitIds.add(dep);
        visitAncestors(dep);
      }
    }
  };
  visitAncestors(unit.id);
  const allowedUnitRoots = [...allowedUnitIds]
    .map((id) => unitById.get(id)?.targetPath)
    .filter((p): p is string => Boolean(p));

  const validatedRequested: string[] = [];
  for (const raw of request.targetFiles) {
    if (!raw || raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw) || raw.replaceAll('\\', '/').split('/').includes('..')) {
      return { ok: false, error: `Unsafe contractAmendment path "${raw}"` };
    }
    const nf = normalizeSourcePath(raw);
    if (isProtectedContractPath(ctx, nf)) {
      return { ok: false, error: `contractAmendment cannot edit protected manifest or unit root barrel "${nf}"` };
    }
    if (!allowedUnitRoots.some((root) => isPathInsideDir(nf, root))) {
      return {
        ok: false,
        error: `contractAmendment path "${nf}" is outside unit "${unit.id}" and its prerequisite units`,
      };
    }
    validatedRequested.push(nf);
  }

  // Include the requesting unintegrated task's own ownedPaths so resolver can keep any
  // skeleton stub signature in sync with the amended seam during workspace compilation.
  const combined = [...new Set([...validatedRequested, ...task.ownedPaths.map((p) => normalizeSourcePath(p))])].sort();
  return { ok: true, allowedPaths: combined };
}

async function refreshAmendedUnitPrefixes(
  ctx: PipelineContext,
  plan: FrozenPlan,
  treeOid: string,
  modifiedPaths: readonly string[],
): Promise<void> {
  if (modifiedPaths.length === 0) return;
  const affectedUnits = plan.units.filter((u) =>
    modifiedPaths.some((p) => isPathInsideDir(p, u.targetPath)),
  );
  if (affectedUnits.length === 0) return;

  const treeEntries = await ctx.gitRepo.readTreeEntries(treeOid);
  for (const u of affectedUnits) {
    const candidateFiles = new Set<string>([
      ...(ctx.skeletonInventory?.unitFiles?.[u.id] ?? []).map((f) => normalizeSourcePath(f)),
      ...modifiedPaths.filter((p) => isPathInsideDir(p, u.targetPath)),
    ]);
    const boundarySkeletons: Record<string, string> = {};
    for (const relPath of [...candidateFiles].sort()) {
      const entry = treeEntries.get(relPath);
      if (!entry) continue;
      try {
        boundarySkeletons[relPath] = await ctx.gitRepo.readBlob(entry.oid);
      } catch {
        // Ignore unreadable blob
      }
    }
    ctx.promptAssembler.registerUnitPrefix(u.id, {
      architecture: `Unit \`${u.id}\` (${u.name}) at \`${u.targetPath}\`\nDepends on: ${u.dependsOn.join(', ') || 'none'}`,
      boundarySkeletons,
      patternsMd: ctx.patternsMd,
    });
  }
}

async function attemptContractAmendment(
  ctx: PipelineContext,
  plan: FrozenPlan,
  unit: CompilationUnitSpec,
  task: TaskSpec,
  request: ContractAmendmentRequest,
  attempt: number,
): Promise<
  | { readonly merged: true; readonly commitOid: string; readonly modifiedPaths: readonly string[] }
  | { readonly merged: false; readonly error: string }
> {
  const scoped = resolveContractAmendmentPaths(ctx, plan, unit, task, request);
  if (!scoped.ok) {
    return { merged: false, error: scoped.error };
  }

  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();

  try {
    const res = await ctx.mergeQueue.submitFacadeRepair({
      generation,
      planHash: runPlanHash,
      unitId: unit.id,
      repairId: `contract-amend:${task.id}:a${attempt}`,
      allowedFacadePaths: scoped.allowedPaths,
      cacheKey: ctx.cacheKey,
      subject: `aamf: contract amendment for ${task.id}`,
      applyRepair: async ({ worktreePath, env, cacheDir }) => {
        const prompt = await ctx.promptAssembler.assemble({
          role: 'resolver',
          unitId: unit.id,
          taskContext: {
            task,
            targetFiles: scoped.allowedPaths,
            extraSections: {
              'Contract Amendment Scope': [
                `Only edit within: ${scoped.allowedPaths.join(', ')}`,
                `Requested by task "${task.id}" (unit "${unit.id}"):`,
                `- **Reason**: ${request.reason}`,
                `- **Proposed Change**: ${request.proposedChange}`,
                'Apply the minimal sound boundary/seam amendment (prefer additive accessors/methods over breaking existing signatures where possible). Keep the full workspace compiling and preserve all external public ABI contracts and existing unit tests. Leave deferred bodies as compiling placeholders.',
              ].join('\n'),
            },
          },
          diagnosticPack: {
            attempt,
            reason: `Controlled Stage 3 contract amendment requested for "${task.id}": ${request.reason}`,
          },
        });
        const launched = await ctx.launcher.launch({
          role: 'resolver',
          stage: 'stage3',
          generation,
          prompt,
          cwd: worktreePath,
          writableDirs: [worktreePath, ...(cacheDir ? [cacheDir] : [])],
          readOnlyDirs: [ctx.spec.source.path],
          taskId: task.id,
          unitId: unit.id,
          attempt,
          mcpServers: ctx.getMcpServers(),
          signal: ctx.signal,
          extraEnv: env,
        });
        if (!launched.ok) {
          throw new Error(`Resolver contract amendment failed: ${launched.error}`);
        }
      },
      recheck: async ({ worktreePath, treeOid, authoredDelta, env, cacheDir }) => {
        const writableRoots = [worktreePath, ...(cacheDir ? [cacheDir] : [])];
        const steps = [];

        // 1. Full workspace build so downstream skeletons and sibling crates never break
        const buildCmd = ctx.spec.target.commands.build ?? ctx.spec.target.commands.unitBuild;
        if (buildCmd) {
          const unitPkg = await resolveUnitPackageName(ctx.languagePack, worktreePath, unit);
          steps.push(
            bindGate(
              createCommandGate({
                name: `contract-amend-build:${task.id}`,
                tier: 2,
                kind: 'build',
                command: expandUnitCommand(buildCmd, unitPkg),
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
              { gateKind: 'build' },
            ),
          );
        }

        // 2. Unit tests for every affected unit that already has integrated tasks
        const unitTestTpl = ctx.spec.target.commands.unitTest;
        if (unitTestTpl) {
          const touched = [...authoredDelta.added, ...authoredDelta.modified, ...authoredDelta.deleted];
          const affectedUnits = plan.units.filter((u) =>
            touched.some((p) => isPathInsideDir(p, u.targetPath))
            && ctx.ledger.listTasks({ unitId: u.id, status: 'integrated' }).length > 0,
          );
          for (const affected of affectedUnits) {
            const pkg = await resolveUnitPackageName(ctx.languagePack, worktreePath, affected);
            steps.push(
              bindGate(
                createCommandGate({
                  name: `contract-amend-test:${affected.id}`,
                  tier: 1,
                  kind: 'test',
                  command: expandUnitCommand(unitTestTpl, pkg),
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
                { gateKind: 'test' },
              ),
            );
          }
        }

        const runner = new GateRunner({ waivers: ctx.spec.policy.waivers });
        const summary = await runner.runAll(treeOid, steps);
        const pack = summary.passed ? undefined : buildDiagnosticPack(summary.failedResults);
        return {
          passed: summary.passed,
          gateResults: summary.results,
          ...(pack ? { summary: pack.commandOutput ?? pack.summary } : {}),
        };
      },
    });

    if (res.status === 'merged') {
      const modifiedPaths = [
        ...new Set([
          ...res.receipt.authoredDelta.added,
          ...res.receipt.authoredDelta.modified,
          ...res.receipt.authoredDelta.deleted,
        ]),
      ].sort();
      await refreshAmendedUnitPrefixes(ctx, plan, res.treeOid, modifiedPaths);
      return { merged: true, commitOid: res.commitOid, modifiedPaths };
    }
    return { merged: false, error: res.reason };
  } catch (err) {
    return { merged: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function attemptFacadeRepair(
  ctx: PipelineContext,
  plan: FrozenPlan,
  unit: CompilationUnitSpec,
  task: TaskSpec,
  allowedFacadePaths: readonly string[],
  reason: string,
  attempt: number,
): Promise<boolean> {
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();

  const res = await ctx.mergeQueue.submitFacadeRepair({
    generation,
    planHash: runPlanHash,
    unitId: unit.id,
    repairId: `facade:${task.id}:a${attempt}`,
    allowedFacadePaths,
    cacheKey: ctx.cacheKey,
    applyRepair: async ({ worktreePath, env, cacheDir }) => {
      const prompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        unitId: unit.id,
        taskContext: {
          task,
          targetFiles: allowedFacadePaths,
          extraSections: {
            'Facade Repair Scope': `Only edit within: ${allowedFacadePaths.join(', ')}`,
          },
        },
        diagnosticPack: { attempt, reason },
      });
      const launched = await ctx.launcher.launch({
        role: 'resolver',
        stage: 'stage3',
        generation,
        prompt,
        cwd: worktreePath,
        writableDirs: [worktreePath, ...(cacheDir ? [cacheDir] : [])],
        readOnlyDirs: [ctx.spec.source.path],
        taskId: task.id,
        unitId: unit.id,
        attempt,
        mcpServers: ctx.getMcpServers(),
        signal: ctx.signal,
        extraEnv: env,
      });
      if (!launched.ok) {
        throw new Error(`Resolver facade repair failed: ${launched.error}`);
      }
    },
    recheck: async ({ worktreePath, treeOid, env, cacheDir }) => {
      const unitPkg = await resolveUnitPackageName(ctx.languagePack, worktreePath, unit);
      const buildTpl = ctx.spec.target.commands.unitBuild ?? ctx.spec.target.commands.build;
      const steps = [];
      if (buildTpl) {
        steps.push(
          bindGate(
            createCommandGate({
              name: `facade-recheck-build:${task.id}`,
              tier: 1,
              kind: 'build',
              command: expandUnitCommand(buildTpl, unitPkg),
              cwd: worktreePath,
              sandbox: ctx.sandbox,
              env,
              writableRoots: [worktreePath, ...(cacheDir ? [cacheDir] : [])],
              timeoutMs: ctx.spec.verification.commandTimeoutMs,
              signal: ctx.signal,
            }),
            { treeOid },
            { gateKind: 'build' },
          ),
        );
      }
      const runner = new GateRunner({ waivers: ctx.spec.policy.waivers });
      const summary = await runner.runAll(treeOid, steps);
      return { passed: summary.passed, gateResults: summary.results };
    },
  });

  if (res.status === 'merged') {
    const modifiedPaths = [
      ...res.receipt.authoredDelta.added,
      ...res.receipt.authoredDelta.modified,
      ...res.receipt.authoredDelta.deleted,
    ];
    await refreshAmendedUnitPrefixes(ctx, plan, res.treeOid, modifiedPaths);
    return true;
  }
  return false;
}

// ─── Unit Gate ───────────────────────────────────────────────────────────────

export async function executeUnitGate(
  ctx: PipelineContext,
  plan: FrozenPlan,
  unit: CompilationUnitSpec,
  cutCoordinator: CutCoordinator,
): Promise<UnitCertificate> {
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const baseMaxAttempts = 1 + ctx.spec.verification.maxUnitRetries;
  const maxProgressExtensions = Math.min(3, ctx.spec.verification.maxUnitRetries);
  let effectiveMaxAttempts = baseMaxAttempts;
  let progressExtensionsUsed = 0;

  let lastError = `Unit gate failed for ${unit.id}`;
  let priorAuditSummary: string | undefined;
  let priorRawAuditFindingIds: Set<string> | undefined;
  let priorNormAuditFindingIds: Set<string> | undefined;

  for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt++) {
    if (ctx.signal?.aborted) {
      throw new Error(`Unit gate "${unit.id}" aborted`);
    }
    const tipCommit = await ctx.gitRepo.getTipCommit();
    const treeOid = await ctx.gitRepo.getCommitTree(tipCommit);

    const lease = await ctx.worktreePool.acquire(tipCommit, {
      leaseId: `unit-gate-${unit.id.replace(/[^A-Za-z0-9._-]+/g, '_')}-a${attempt}-${randomUUID().slice(0, 6)}`,
      cacheSeed: ctx.languagePack.cacheSeed,
      cacheKey: ctx.cacheKey,
    });

    try {
      const unitPkg = await resolveUnitPackageName(ctx.languagePack, lease.path, unit);
      const steps = [];

      // 1. Manifest-resolved strict lint (dead-code enabled)
      const lintCmd = ctx.spec.target.commands.lint;
      if (lintCmd) {
        steps.push(
          bindGate(
            createCommandGate({
              name: `unit-lint:${unit.id}`,
              tier: 2,
              kind: 'lint',
              command: lintCmd,
              cwd: lease.path,
              sandbox: ctx.sandbox,
              env: lease.env,
              writableRoots: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
              timeoutMs: ctx.spec.verification.commandTimeoutMs,
              signal: ctx.signal,
              targetLanguage: ctx.spec.target.language,
              customPacks: ctx.spec.languages,
              unitPackageName: unitPkg,
              relaxDeadCode: false,
            }),
            { treeOid },
            { gateKind: 'lint' },
          ),
        );
      }

      // 2. Full unit tests
      const testTpl = ctx.spec.target.commands.unitTest ?? ctx.spec.target.commands.test;
      if (testTpl) {
        steps.push(
          bindGate(
            createCommandGate({
              name: `unit-test:${unit.id}`,
              tier: 2,
              kind: 'test',
              command: expandUnitCommand(testTpl, unitPkg),
              cwd: lease.path,
              sandbox: ctx.sandbox,
              env: lease.env,
              writableRoots: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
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

      // 3. Optional unit oracle
      if (ctx.spec.oracle.unitCommand && ctx.oracleBaselineDir) {
        const baselineDir = ctx.oracleBaselineDir;
        steps.push({
          name: `oracle-unit:${unit.id}`,
          tier: 2 as const,
          gateKind: 'oracle' as const,
          run: () =>
            ctx.oracleRunner.verifyTarget(lease.path, baselineDir, {
              treeOid,
              mode: 'unit',
              unitId: unit.id,
              sourceRoot: ctx.spec.source.path,
              requireBaselineManifest: ctx.hasCapturedBaseline ?? false,
              env: lease.env,
              signal: ctx.signal,
            }),
        });
      }

      // 4. Public contract/ABI witness check
      if (unit.externalContract || unit.isPublicBoundary) {
        const witnessCmd =
          (ctx.spec.target.commands.unitBuild
            ? expandUnitCommand(ctx.spec.target.commands.unitBuild, unitPkg)
            : undefined)
          ?? ctx.spec.target.commands.build;
        if (witnessCmd) {
          steps.push(
            bindGate(
              createContractWitnessGate({
                boundaryId: unit.id,
                cwd: lease.path,
                witnessCommand: witnessCmd,
                sandbox: ctx.sandbox,
                env: lease.env,
                writableRoots: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
                timeoutMs: ctx.spec.verification.commandTimeoutMs,
                signal: ctx.signal,
              }),
              { treeOid },
              { gateKind: 'contract-witness' },
            ),
          );
        }
      }

      // 5. Sharded read-only unit auditor
      steps.push({
        name: `unit-audit:${unit.id}`,
        tier: 2 as const,
        gateKind: 'semantic-audit' as const,
        run: async (): Promise<GateResult> => {
          const auditStart = Date.now();
          const unitTasks = plan.tasks.filter((t) => t.unitId === unit.id);
          const unitTargetFiles = [...new Set(unitTasks.flatMap((t) => t.ownedPaths))].sort();
          const auditPrompt = await ctx.promptAssembler.assemble({
            role: 'auditor',
            unitId: unit.id,
            taskContext: {
              targetFiles: unitTargetFiles,
              obligations: ctx.obligationLedger.list({ unitId: unit.id, status: 'open' }),
              extraSections: {
                'Unit Gate Scope': [
                  `Audit compilation unit "${unit.id}" (${unit.name}) at \`${unit.targetPath}\` on pinned tree ${treeOid}.`,
                  `Scope strictly to files inside \`${unit.targetPath}\` and unit-scoped obligations for "${unit.id}". Do NOT emit critical/major findings for workspace-root non-code assets (such as license/README/config files outside \`${unit.targetPath}\`), sibling/downstream units, or Stage 4 repo-wide deliverables; close any such prior finding as invalid/out-of-scope.`,
                  'Perform a complete sweep of all files in this unit and report EVERY genuine critical/major defect together in one comprehensive batch rather than stopping after the first defect.',
                ].join('\n'),
                ...(priorAuditSummary
                  ? {
                      'Prior Unit Gate Audit Findings (Verify Resolution & Report Any Remaining Genuine Defects)':
                        priorAuditSummary,
                    }
                  : {}),
              },
            },
          });
          const auditRes = await ctx.launcher.launch({
            role: 'auditor',
            stage: 'stage3',
            generation,
            prompt: auditPrompt,
            cwd: lease.path,
            readOnlyDirs: [lease.path, ctx.spec.source.path],
            unitId: unit.id,
            attempt,
            mcpServers: ctx.getMcpServers(),
            signal: ctx.signal,
          });
          if (!auditRes.ok) {
            return {
              gateName: `unit-audit:${unit.id}`,
              tier: 2,
              passed: false,
              treeOid,
              durationMs: Date.now() - auditStart,
              findings: [
                {
                  id: `unit-audit:${unit.id}:error`,
                  severity: 'critical',
                  category: 'audit-error',
                  message: auditRes.error,
                },
              ],
              evidence: { gateKind: 'semantic-audit', status: 'failed' },
            };
          }
          return auditorOutputToGateResult(
            `unit-audit:${unit.id}`,
            2,
            treeOid,
            Date.now() - auditStart,
            auditRes.output,
          );
        },
      });

      const runner = new GateRunner({ waivers: ctx.spec.policy.waivers });
      const summary = await runner.runAll(treeOid, steps);
      recordGateResultsToLedger(ctx, generation, 'unit', unit.id, summary.results);

      if (summary.passed) {
        const prereqContracts: Record<string, string> = {};
        for (const depId of unit.dependsOn) {
          const depRow = ctx.ledger.getUnit(depId);
          if (depRow?.certTree) prereqContracts[depId] = depRow.certTree;
        }

        const cert: UnitCertificate = {
          unitId: unit.id,
          generation,
          planHash: plan.planHash,
          treeOid,
          commitOid: tipCommit,
          prerequisiteContracts: prereqContracts,
          checks: [...summary.results],
          certifiedAt: new Date().toISOString(),
        };

        await ctx.gitRepo.recordUnitCertificate(ctx.ledger, { generation, cert });

        // Promote warm CoW cache seed after unit certification
        if (ctx.languagePack.cacheSeed && ctx.cacheKey && lease.cacheDir) {
          await ctx.worktreePool.promoteSeed(
            lease.cacheDir,
            ctx.cacheKey,
            ctx.languagePack.cacheSeed,
          );
        }

        // Discharge unit's source-file and skeleton-placeholder obligations
        const unitSourceSet = new Set(unit.sourceFiles);
        for (const ob of ctx.obligationLedger.list({ status: 'open' })) {
          const belongsToUnit =
            ob.unitId === unit.id
            || (ob.kind === 'source-file' && unitSourceSet.has(ob.subject));
          if (belongsToUnit) {
            const updated = ctx.obligationLedger.discharge(
              ob.id,
              treeOid,
              `Certified by unit gate ${unit.id}`,
            );
            ctx.ledger.upsertObligation(generation, updated);
          }
        }

        ctx.progress.onUnitCertified(unit.id);
        await cutCoordinator.onUnitCertified(cert, ctx.signal);
        await ctx.progress.writeSnapshot(ctx.stateDir);
        return cert;
      }

      if (ctx.signal?.aborted) {
        throw new Error(`Unit gate "${unit.id}" aborted`);
      }

      // Bounded resolver recovery on failure -> re-runs ALL unit gates on next iteration
      const pack = buildDiagnosticPack(summary.failedResults);
      lastError = pack.summary;

      const failedAuditGates = summary.failedResults.filter(
        (r) => r.evidence?.['gateKind'] === 'semantic-audit',
      );
      const onlyAuditFailed =
        failedAuditGates.length > 0 && failedAuditGates.length === summary.failedResults.length;
      const failedAuditFindings = failedAuditGates.flatMap((g) => g.findings);
      const onlyTransientAuditError =
        onlyAuditFailed
        && failedAuditFindings.length > 0
        && failedAuditFindings.every((f) => f.category === 'audit-error');

      if (onlyTransientAuditError) {
        if (attempt >= effectiveMaxAttempts) {
          break;
        }
        ctx.logger.warn(
          `Unit gate "${unit.id}" audit failed with non-code audit-error (attempt ${attempt}/${effectiveMaxAttempts}); skipping resolver and retrying unit gate`,
        );
        continue;
      }

      const currentRawAuditIds = new Set(
        failedAuditGates.flatMap((g) => g.findings.map((f) => f.id)),
      );
      const currentNormAuditIds = new Set(
        pack.findings.filter((f) => f.gateName === `unit-audit:${unit.id}`).map((f) => f.id),
      );
      const allPriorAuditResolved =
        onlyAuditFailed
        && priorRawAuditFindingIds !== undefined
        && priorRawAuditFindingIds.size > 0
        && currentRawAuditIds.size > 0
        && [...priorRawAuditFindingIds].every((id) => !currentRawAuditIds.has(id))
        && [...(priorNormAuditFindingIds ?? [])].every((id) => !currentNormAuditIds.has(id));

      if (failedAuditGates.length > 0) {
        const formattedFindings = pack.findings
          .filter((f) => f.gateName === `unit-audit:${unit.id}`)
          .map(
            (f) =>
              `- [${f.severity}/${f.category}] ${f.id}${f.filePath ? ` (${f.filePath}${f.line !== undefined ? `:${f.line}` : ''})` : ''}: ${f.message}`,
          )
          .join('\n');
        priorAuditSummary = formattedFindings || pack.summary;
        priorRawAuditFindingIds = currentRawAuditIds;
        priorNormAuditFindingIds = currentNormAuditIds;
      }

      if (attempt >= effectiveMaxAttempts) {
        if (allPriorAuditResolved && progressExtensionsUsed < maxProgressExtensions) {
          progressExtensionsUsed += 1;
          effectiveMaxAttempts += 1;
          ctx.logger.info(
            `Unit gate "${unit.id}" resolved all prior audit findings (new defect(s) surfaced); granting progress refinement round ${progressExtensionsUsed}/${maxProgressExtensions}`,
          );
        } else {
          break;
        }
      }

      ctx.logger.warn(`Unit gate "${unit.id}" failed (attempt ${attempt}); invoking resolver`);
      const resolverPrompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        unitId: unit.id,
        taskContext: {
          targetFiles: [unit.targetPath],
        },
        diagnosticPack: {
          attempt,
          reason: `Unit gate "${unit.id}" failed`,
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

      const resolved = await ctx.launcher.launch({
        role: 'resolver',
        stage: 'stage3',
        generation,
        prompt: resolverPrompt,
        cwd: lease.path,
        writableDirs: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
        readOnlyDirs: [ctx.spec.source.path],
        unitId: unit.id,
        attempt,
        mcpServers: ctx.getMcpServers(),
        signal: ctx.signal,
        extraEnv: lease.env,
      });

      if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
        throw new Error(`Unit gate "${unit.id}" resolver cancelled: ${resolved.error}`);
      }

      const canPreservePartialRepair =
        !resolved.ok
        && resolved.errorKind === 'semantic'
        && resolved.output !== undefined
        && resolved.output.resolvedFindingIds.length > 0;

      if (!resolved.ok && !canPreservePartialRepair) {
        lastError = `Unit resolver failed: ${resolved.error}`;
        continue;
      }

      if (!resolved.ok) {
        lastError = `Unit resolver left unresolved findings: ${resolved.error}`;
        ctx.logger.warn(
          `Unit gate "${unit.id}" resolver reported status="failed" after resolving ${resolved.output!.resolvedFindingIds.length} finding(s); preserving compiling in-unit edits`,
        );
      }

      await restoreAutoGeneratedLockfiles(ctx, tipCommit, lease.path);
      const repairedTree = await ctx.gitRepo.writeTreeFromDir(lease.path, ctx.excludeMatcher);
      if (repairedTree !== treeOid) {
        const resolverOutput = resolved.ok ? resolved.output : resolved.output!;
        const buildTpl = ctx.spec.target.commands.unitBuild ?? ctx.spec.target.commands.build;
        try {
          const repairSub = await ctx.mergeQueue.submit({
            generation,
            planHash: runPlanHash,
            kind: 'repair',
            taskId: `unit-repair:${unit.id}:a${attempt}`,
            unitId: unit.id,
            baseCommit: tipCommit,
            authoredTreeOid: repairedTree,
            ownedPaths: [unit.targetPath],
            allowUnitRootBarrel: true,
            wiringDelta: resolverOutput.wiringDelta,
            cacheKey: ctx.cacheKey,
            subject: `aamf: unit repair ${unit.id} attempt ${attempt}`,
            applyWiring: async (worktreeDir, delta, authoredDelta) => {
              await applyDeclarativeWiring(
                worktreeDir,
                delta,
                authoredDelta,
                ctx.languagePack,
                unit.targetPath,
              );
            },
            verifyPostWire: canPreservePartialRepair && buildTpl
              ? async (verifyCtx) => {
                  const postRunner = new GateRunner({ waivers: ctx.spec.policy.waivers });
                  const postSummary = await postRunner.runAll(verifyCtx.treeOid, [
                    bindGate(
                      createCommandGate({
                        name: `unit-repair-build:${unit.id}`,
                        tier: 2,
                        kind: 'build',
                        command: expandUnitCommand(buildTpl, unitPkg),
                        cwd: verifyCtx.worktreePath,
                        sandbox: ctx.sandbox,
                        env: verifyCtx.env,
                        writableRoots: [
                          verifyCtx.worktreePath,
                          ...(verifyCtx.cacheDir ? [verifyCtx.cacheDir] : []),
                        ],
                        timeoutMs: ctx.spec.verification.commandTimeoutMs,
                        signal: ctx.signal,
                        targetLanguage: ctx.spec.target.language,
                        customPacks: ctx.spec.languages,
                      }),
                      { treeOid: verifyCtx.treeOid },
                      { gateKind: 'build' },
                    ),
                  ]);
                  return {
                    passed: postSummary.passed,
                    gateResults: postSummary.results,
                    ...(postSummary.passed
                      ? {}
                      : { summary: buildDiagnosticPack(postSummary.failedResults).summary }),
                  };
                }
              : async () => ({ passed: true, gateResults: [] }),
          });
          if (repairSub.status !== 'merged') {
            lastError = `Unit repair publication rejected for ${unit.id}: ${repairSub.reason}`;
          }
        } catch (err) {
          lastError = `Unit repair publication failed for ${unit.id}: ${err instanceof Error ? err.message : String(err)}`;
          ctx.logger.warn(lastError);
        }
      }
    } finally {
      await lease.release();
    }
  }

  ctx.progress.onUnitFailed(unit.id);
  throw new Error(`Unit gate "${unit.id}" failed after ${effectiveMaxAttempts} attempt(s): ${lastError}`);
}

// ─── Stage 3 Orchestrator ────────────────────────────────────────────────────

/**
 * Execute Stage 3 via Cadre `runStage3Flow` (`concurrentNodes: true`) +
 * `LedgerCheckpointAdapter` (Git-receipt-derived completion authority).
 */
export async function runStage3(ctx: PipelineContext): Promise<Stage3Output> {
  if (!ctx.frozenPlan) {
    throw new Error('Stage 3 requires Stage 2 frozenPlan');
  }

  ctx.progress.setStage(3, 'Stage 3: Continuous Ready-DAG Build');
  ctx.logger.info('Starting Stage 3: Ready-DAG concurrent build & unit certification');

  const boundary = parseStopBoundary(ctx.until);
  const effectivePlan =
    boundary.kind === 'unit' && boundary.unitId
      ? filterPlanForTargetUnit(ctx.frozenPlan, boundary.unitId)
      : ctx.frozenPlan;

  for (const task of ctx.frozenPlan.tasks) {
    if (ctx.ledger.getTask(task.id)?.status === 'integrated') {
      ctx.progress.onTaskCompleted(task.id, task.unitId);
    }
  }
  for (const unit of ctx.frozenPlan.units) {
    if (ctx.ledger.getUnit(unit.id)?.cert) {
      ctx.progress.onUnitCertified(unit.id);
    }
  }
  await ctx.progress.writeSnapshot(ctx.stateDir);

  const skeletonSp = ctx.ledger.getSafePoint('skeleton');
  const baselineCommit = skeletonSp?.commitOid ?? (await ctx.gitRepo.getTipCommit());
  const baselineTree = skeletonSp?.treeOid ?? (await ctx.gitRepo.getCommitTree(baselineCommit));

  if (ctx.targetIndex) {
    try {
      const targetMcpUrl = await ctx.targetIndex.start({
        generation: ctx.getGeneration(),
        commitOid: baselineCommit,
      });
      if (targetMcpUrl && ctx.sandbox instanceof SandboxService) {
        try {
          const parsed = new URL(targetMcpUrl);
          if (parsed.port) {
            ctx.sandbox.addAllowedLoopbackPort(Number(parsed.port));
          }
        } catch {
          // Ignore non-URL MCP strings
        }
      }
    } catch (err) {
      ctx.logger.warn(
        `Advisory target index (aamf-kb-target) failed to start; continuing Stage 3 without target KB: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const cutCoordinator = new CutCoordinator({
    ctx,
    plan: effectivePlan,
    baselineCommit,
    baselineTree,
  });

  const unitById = new Map(effectivePlan.units.map((u) => [u.id, u]));
  const integratedTasks = new Set<string>();

  const checkpoint = new LedgerCheckpointAdapter<PipelineContext>({
    ledger: ctx.ledger,
    gitRepo: ctx.gitRepo,
    getExpectedGeneration: () => ctx.getGeneration(),
    stage3FlowId: STAGE3_FLOW_ID,
  });

  let result: Awaited<ReturnType<typeof runStage3Flow>>;
  try {
    result = await runStage3Flow(
      effectivePlan,
      ctx,
      {
        runTask: async (task, flowCtx) => {
          const unit = unitById.get(task.unitId)!;
          const nodeCtx: PipelineContext = { ...ctx, signal: flowCtx.signal };
          try {
            const out = await executeTask(nodeCtx, effectivePlan, task, unit, cutCoordinator);
            integratedTasks.add(task.id);
            return out;
          } catch (err) {
            cutCoordinator.abort(err);
            throw err;
          }
        },
        runUnitGate: async (unit, flowCtx) => {
          const nodeCtx: PipelineContext = { ...ctx, signal: flowCtx.signal };
          try {
            return await executeUnitGate(nodeCtx, effectivePlan, unit, cutCoordinator);
          } catch (err) {
            cutCoordinator.abort(err);
            throw err;
          }
        },
      },
      {
        concurrency: ctx.spec.agents.concurrency,
        checkpoint,
        signal: ctx.signal,
      },
      {
        flowId: STAGE3_FLOW_ID,
        gateUnitTasksOnPrerequisiteGates: ctx.stage2?.skippedContracts ?? false,
      },
    );
  } finally {
    cutCoordinator.abort(new Error('Stage 3 flow terminated'));
  }

  if (result.status !== 'completed') {
    throw new Error(
      `Stage 3 Ready-DAG flow ended with status "${result.status}": ${result.error?.message ?? 'unknown error'}`,
    );
  }

  // Include tasks that were already completed via Git receipt recovery
  for (const task of effectivePlan.tasks) {
    const row = ctx.ledger.getTask(task.id);
    if (row?.status === 'integrated') integratedTasks.add(task.id);
  }

  const output: Stage3Output = {
    integratedTasks: [...integratedTasks].sort(),
    certifiedUnits: cutCoordinator.getCertifiedUnits(),
    safeCuts: cutCoordinator.getSafeCuts(),
    ...(boundary.kind === 'unit' && boundary.unitId ? { stoppedAtUnit: boundary.unitId } : {}),
  };
  ctx.stage3 = output;
  await ctx.progress.writeSnapshot(ctx.stateDir);
  return output;
}
