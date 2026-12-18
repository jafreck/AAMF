import { randomUUID } from 'node:crypto';
import type { GateResult } from '../../spec/contracts.js';
import { runRecordedGateExecution } from '../../verification/index.js';
import { convergenceWaiverOptions, runConvergenceGates, runWarmDeterministicGates } from '../../verification/workspace/gates.js';
import type { TreeDiffEntry, WorktreeLease } from '../../workspace/index.js';
import type { WorkspaceGitRepo } from '../../workspace/git-repo.js';
import type { SnapshotLockfileOptions } from '../../workspace/lockfiles.js';
import { isEditableManifestPath, snapshotWithManifestAwareLockfiles } from '../../workspace/manifests.js';
import { authoredDeltaFromDiffs } from '../../workspace/paths.js';
import { publish } from '../../workspace/publication-gateway.js';
import type {
  GitTreeContext, LanguagePackContext, LedgerContext, RemediationExecutionContext, RunPlanContext, SessionContext,
} from '../runtime/capabilities.js';
import { resolveConvergenceCacheKey, runFullVerification } from './helpers.js';
import type { RemediationStage } from './repair-planning.js';

export interface CandidateVerificationResult {
  readonly coverage: 'manifest-only' | 'candidate';
  readonly treeOid: string;
  readonly passed: boolean;
  readonly results: readonly GateResult[];
}

export function snapshotRepairCandidate(
  ctx: GitTreeContext & LanguagePackContext,
  baseTree: string,
  lease: WorktreeLease,
  options: SnapshotLockfileOptions,
) {
  return snapshotWithManifestAwareLockfiles(ctx, baseTree, lease.path, options);
}

export async function verifyMergedRepair(
  ctx: RemediationExecutionContext,
  stage: RemediationStage,
  mode: 'manifest-only' | 'cold' | undefined,
  scopeLabel: string,
  baseCommit: string,
  treeOid: string,
  diffs: readonly TreeDiffEntry[],
  parentSpanId?: string,
): Promise<CandidateVerificationResult> {
  if (stage === 5 || mode === 'cold') {
    const checkpoint = await ctx.gitRepo.createLocalCheckpointCommit(baseCommit, treeOid, 'aamf: verify repair candidate');
    const result = await runFullVerification(ctx, checkpoint, treeOid, scopeLabel, { stage, warmCache: mode !== 'cold', parentSpanId });
    return { ...result, treeOid, coverage: 'candidate' };
  }
  const changedManifestPaths = changedRepairManifests(ctx, diffs);
  const result = await runRecordedGateExecution(ctx, ctx.getGeneration(),
    { stage, kind: 'stage', id: scopeLabel, treeOid },
    async () => {
      if (mode === 'manifest-only') {
        const { passed, results, executionResults } = await runConvergenceGates(ctx, treeOid, [], {
          changedManifestPaths, failFast: true, assertTreeUnchanged: () => Promise.resolve(), includeExecutionResults: true,
        });
        return { passed, results: executionResults ?? results };
      }
      return verifyDeterministicRepair(ctx, stage, `stage${stage}-repair`, baseCommit, treeOid, changedManifestPaths);
    });
  return { ...result, treeOid, coverage: mode === 'manifest-only' ? 'manifest-only' : 'candidate' };
}

function changedRepairManifests(ctx: LanguagePackContext, diffs: readonly TreeDiffEntry[]): string[] {
  return diffs.filter(({ status, path }) =>
    status !== 'D' && isEditableManifestPath(path, ctx.languagePack)).map(({ path }) => path);
}

async function verifyDeterministicRepair(
  ctx: RemediationExecutionContext,
  stage: RemediationStage,
  scopeLabel: string,
  baseCommit: string,
  treeOid: string,
  changedManifestPaths: readonly string[],
) {
  const lease = await ctx.worktreePool.acquire(baseCommit, {
    ...(ctx.languagePack.cacheSeed ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: resolveConvergenceCacheKey(ctx) } : {}),
  });
  try {
    await ctx.gitRepo.materializeTreeToDir(treeOid, lease.path);
    const { waiverScope } = convergenceWaiverOptions(stage);
    return await runWarmDeterministicGates(ctx, lease, treeOid, scopeLabel, changedManifestPaths, waiverScope, true);
  } finally {
    await lease.release();
  }
}

/** Diagnostic probe only; its receipts cannot stand in for full Stage 5 candidate verification. */
export async function probeStage5RepairDeterministicGates(
  ctx: RemediationExecutionContext,
  scopeLabel: string,
  packageKey: string,
  baseCommit: string,
  baseTree: string,
  treeOid: string,
): Promise<readonly GateResult[]> {
  const diffs = await ctx.gitRepo.diffTrees(baseTree, treeOid);
  const result = await runRecordedGateExecution(ctx, ctx.getGeneration(),
    { stage: 5, kind: 'stage', id: packageKey, treeOid },
    () => verifyDeterministicRepair(ctx, 5, scopeLabel, baseCommit, treeOid, changedRepairManifests(ctx, diffs)));
  return result.failedResults;
}

export interface RepairPromotionInput {
  readonly operationKey: string;
  readonly baseCommit: string;
  readonly baseTree: string;
  readonly resultTree: string;
  readonly subject: string;
  readonly diffs?: readonly TreeDiffEntry[];
  readonly verification: CandidateVerificationResult;
  readonly repairPackageFiles?: Readonly<Record<string, readonly string[]>>;
}

export function repairPromotionKey(opId: string): string | undefined {
  const suffix = /:attempt:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.exec(opId);
  return suffix && suffix.index > 0 ? opId.slice(0, suffix.index) : undefined;
}

export class RepairPromotionCoordinator {
  constructor(private readonly ctx: LedgerContext & RunPlanContext & SessionContext & {
    readonly gitRepo: Pick<WorkspaceGitRepo, 'diffTrees' | 'promote'>;
  }) {}

  async promote(input: RepairPromotionInput): Promise<{ commitOid: string; treeOid: string; modifiedFiles: string[] }> {
    if (!input.verification.passed || input.verification.treeOid !== input.resultTree
      || input.verification.results.some((gate) => !gate.passed || gate.treeOid !== input.resultTree)) {
      throw new Error(`Cannot promote repair ${input.operationKey}: verification did not pass on tree ${input.resultTree}`);
    }
    const diffs = input.diffs ?? await this.ctx.gitRepo.diffTrees(input.baseTree, input.resultTree);
    const request = {
      // Aborted SQLite intents retain their IDs; a retry shares the logical key, not the intent ID.
      opId: `${input.operationKey}:attempt:${randomUUID()}`,
      generation: this.ctx.getGeneration(),
      planHash: this.ctx.getRunPlanHash(),
      kind: 'repair' as const,
      expectedParentCommit: input.baseCommit,
      resultTreeOid: input.resultTree,
      authoredDelta: authoredDeltaFromDiffs(diffs),
      ...(input.repairPackageFiles ? { repairPackageFiles: input.repairPackageFiles } : {}),
      subject: input.subject,
    };
    const promoted = await publish(this.ctx.gitRepo, this.ctx.ledger,
      input.verification.coverage === 'candidate' && input.verification.results.length > 0
        ? { type: 'verified', verification: input.verification, request }
        : { type: 'administrative', purpose: 'repair-input', request });
    return { commitOid: promoted.commitOid, treeOid: promoted.treeOid, modifiedFiles: diffs.map((d) => d.path) };
  }
}
