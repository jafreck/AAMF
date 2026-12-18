import { launchStageAgent, runWithSpan } from '../runtime/context.js';
import type {
  ConvergenceVerificationContext,
  GitRepoContext,
  GitTreeContext,
  LanguagePackContext,
  LedgerContext,
  RemediationExecutionContext,
  RunPlanContext,
  SessionContext,
} from '../runtime/capabilities.js';
import type { WorkspaceGitRepo } from '../../workspace/git-repo.js';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GateFinding, GateResult } from '../../spec/contracts.js';
import { ensureDir } from '../../util/fs.js';
import { bestEffortCleanup, formatErrorMessage } from '../../util/error-policy.js';
import { buildDiagnosticPack, runRecordedGateExecution } from '../../verification/index.js';
import type { TreeDiffEntry, WorktreeLease } from '../../workspace/index.js';
import { convergenceWaiverOptions, runConvergenceGates, runWarmDeterministicGates } from '../../verification/workspace/gates.js';
import { isEditableManifestPath, snapshotWithManifestAwareLockfiles } from '../../workspace/manifests.js';
import type { SnapshotLockfileOptions } from '../../workspace/lockfiles.js';
import { runFullVerification, runVerificationInLease } from './helpers.js';
import { getMigrationPolicy } from '../../policy/index.js';
import { formatFullStage4Diagnostics } from '../../verification/workspace/diagnostics.js';
import { authoredDeltaFromDiffs } from '../../workspace/paths.js';
import { publish } from '../../workspace/publication-gateway.js';
import { buildStage4WorkspaceUnitPrefix } from '../../agents/unit-prefix.js';
import { buildRemediationSourceContext, formatRawFindingBlock, MAX_GATE_ERROR_CHARS, type RemediationKind, type RemediationStage } from './repair-planning.js';

const MAX_INLINE_MERGE_PATCH_CHARS = 12_000;
const MAX_FULL_MERGE_PATCH_CHARS = 256 * 1024;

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

export async function verifyRepairCandidate(
  ctx: ConvergenceVerificationContext,
  stage: RemediationStage,
  scopeLabel: string,
  lease: WorktreeLease,
  treeOid: string,
  changedManifestPaths: readonly string[],
  label: string,
  oracle: boolean,
): Promise<CandidateVerificationResult> {
  if (oracle) {
    const result = await runVerificationInLease(ctx, lease, treeOid, scopeLabel, {
      stage,
      warmCache: true,
      changedManifestPaths,
      promoteCacheSeed: true,
    });
    return { ...result, treeOid, coverage: 'candidate' };
  }
  const waiver = convergenceWaiverOptions(stage);
  const result = await runRecordedGateExecution(ctx, ctx.getGeneration(),
    { stage, kind: 'stage', id: scopeLabel, treeOid },
    () => runWarmDeterministicGates(ctx, lease, treeOid, label, changedManifestPaths, waiver.waiverScope, true));
  return { ...result, treeOid, coverage: 'candidate' };
}

export async function verifyWorkspaceRepair(
  ctx: RemediationExecutionContext,
  stage: RemediationStage,
  mode: 'manifest-only' | 'cold',
  scopeLabel: string,
  baseCommit: string,
  treeOid: string,
  changedManifestPaths: readonly string[],
  parentSpanId?: string,
): Promise<CandidateVerificationResult> {
  if (mode === 'cold') {
    const checkpoint = await ctx.gitRepo.createLocalCheckpointCommit(baseCommit, treeOid, 'aamf: cold repair candidate');
    const result = await runFullVerification(ctx, checkpoint, treeOid, scopeLabel, { stage, warmCache: false, parentSpanId });
    return { ...result, treeOid, coverage: 'candidate' };
  }
  const result = await runRecordedGateExecution(ctx, ctx.getGeneration(),
    { stage, kind: 'stage', id: scopeLabel, treeOid },
    async () => {
      const { passed, results, executionResults } = await runConvergenceGates(ctx, treeOid, [], {
        changedManifestPaths, failFast: true, assertTreeUnchanged: () => Promise.resolve(), includeExecutionResults: true,
      });
      return { passed, results: executionResults ?? results };
    });
  return { treeOid, passed: result.passed, results: result.results, coverage: 'manifest-only' };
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

/** Publish admitted repair candidates after workers and merge reconciliation finish. */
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

export interface MergeCandidateWithResolutionInput {
  readonly ctx: RemediationExecutionContext;
  readonly stage: RemediationStage;
  readonly kind: RemediationKind;
  readonly label: string;
  readonly candidateId: string;
  readonly scopeLabel: string;
  readonly round: number;
  readonly baseTree: string;
  readonly mergedCommit: string;
  readonly mergedTree: string;
  readonly candidateTree: string;
  /**
   * Optional verification result already obtained on `baseTree -> candidateTree`.
   * Reused on the fast path (`mergedTree === baseTree`) to avoid redundant runs.
   */
  readonly preVerifiedCheck?: CandidateVerificationResult;
  /** Lazily acquired warm check lease provider (reused across candidates). */
  readonly getCheckLease: () => Promise<WorktreeLease>;
  /** Full verification inside the check lease (manifest Tier 0 guards + build/lint/test/+oracle). */
  readonly verifyInLease: (
    lease: WorktreeLease,
    treeOid: string,
    changedManifestPaths: readonly string[],
    suffix: string,
  ) => Promise<CandidateVerificationResult>;
  readonly lockfileOptions?: SnapshotLockfileOptions;
  readonly assignedFindings?: readonly GateFinding[];
  readonly targetUnitIds?: readonly string[];
  readonly extraContextPaths?: readonly string[];
  readonly diagDir?: string;
  readonly extraReadOnlyDirs?: readonly string[];
  readonly parentSpanId?: string;
  readonly extraContractLines?: readonly string[];
  /** Optional post-snapshot check (e.g. sibling-boundary guard); return error message to reject. */
  readonly validateResolvedPaths?: (changedPaths: readonly string[]) => string | undefined;
  readonly cancelMessage?: string;
  readonly oracleInVerification?: boolean;
}

export type MergeCandidateWithResolutionResult =
  | {
      readonly status: 'merged';
      readonly commitOid: string;
      readonly treeOid: string;
      readonly modifiedFiles: readonly string[];
      readonly diffs: readonly TreeDiffEntry[];
      readonly resolvedByAgent: boolean;
      readonly initialFailureWasLintOnly: boolean;
      readonly verify: CandidateVerificationResult;
      readonly durationMs: number;
      readonly costUsd: number;
    }
  | {
      readonly status: 'no-edits';
      readonly durationMs: number;
      readonly costUsd: number;
    }
  | {
      readonly status: 'conflicted' | 'regressed';
      readonly conflictedPaths?: readonly string[];
      readonly failedGates?: readonly string[];
      readonly verify?: CandidateVerificationResult;
      readonly error: string;
      readonly durationMs: number;
      readonly costUsd: number;
    };

function isLintOnlyFailure(results: readonly GateResult[]): boolean {
  const failed = results.filter((r) => !r.passed);
  return (
    failed.length > 0
    && failed.every((r) => r.evidence?.['gateKind'] === 'lint' || /-lint$/.test(r.gateName))
  );
}

export async function listChangedManifestPaths(
  ctx: GitRepoContext & LanguagePackContext,
  fromTree: string,
  toTree: string,
): Promise<string[]> {
  const diffs = await ctx.gitRepo.diffTrees(fromTree, toTree);
  return diffs
    .filter((d) => d.status !== 'D' && isEditableManifestPath(d.path, ctx.languagePack))
    .map((d) => d.path);
}

/**
 * Shared merge-and-reconcile helper used by BOTH Stage 4 parallel waves and
 * Stage 4/5 parallel remediation batches:
 *   1. Fast-path when `mergedTree === baseTree` (no 3-way merge needed).
 *   2. `$0` `git merge-tree` when `mergedTree !== baseTree`, followed by full
 *      in-lease verification before promotion.
 *   3. On `git merge-tree` conflict OR post-merge verification failure, NEVER
 *      silently discards the worker's work — launches a bounded Merge-Resolution
 *      `resolver` agent (bounded by policy) with the
 *      candidate diff patch, conflict/gate diagnostics, assigned findings, and
 *      `Upstream Source Context`, verifies inside the lease, and returns the
 *      reconciled tree preserving BOTH workers' edits for the coordinator.
 */
export async function mergeCandidateWithResolution(
  input: MergeCandidateWithResolutionInput,
): Promise<MergeCandidateWithResolutionResult> {
  const {
    ctx,
    stage,
    kind,
    label,
    candidateId,
    scopeLabel,
    round,
    baseTree,
    mergedCommit,
    mergedTree,
    candidateTree,
    preVerifiedCheck,
    getCheckLease,
    verifyInLease,
    lockfileOptions,
    assignedFindings = [],
    targetUnitIds,
    extraContextPaths,
    diagDir,
    extraReadOnlyDirs = [],
    parentSpanId,
    extraContractLines = [],
    validateResolvedPaths,
    cancelMessage,
    oracleInVerification = false,
  } = input;

  const cancelledError = (detail?: string): Error =>
    new Error(
      cancelMessage
        ?? `Stage ${stage} merge reconciliation (${label}) cancelled${detail ? `: ${detail}` : ''}`,
    );

  if (ctx.signal?.aborted) {
    throw cancelledError();
  }

  const stageTag = `stage${stage}`;
  const generation = ctx.getGeneration();

  const verifiedTree = async (
    resultTreeOid: string,
    verify: CandidateVerificationResult,
    resolvedByAgent: boolean,
    initialFailureWasLintOnly: boolean,
    durationMs: number,
    costUsd: number,
  ): Promise<MergeCandidateWithResolutionResult> => {
    const diffs = await ctx.gitRepo.diffTrees(mergedTree, resultTreeOid);
    const modifiedFiles = diffs.map((d) => d.path);
    return {
      status: 'merged',
      commitOid: mergedCommit,
      treeOid: resultTreeOid,
      modifiedFiles,
      diffs,
      resolvedByAgent,
      initialFailureWasLintOnly,
      verify,
      durationMs,
      costUsd,
    };
  };

  let trigger: 'merge-conflict' | 'post-merge-verification-failed' | undefined;
  let conflictedPaths: readonly string[] = [];
  let proposedTree: string | undefined;
  let latestVerify: CandidateVerificationResult | undefined;
  let initialFailureWasLintOnly = false;
  let checkLease: WorktreeLease | undefined;

  if (mergedTree === baseTree) {
    if (candidateTree === mergedTree) {
      return { status: 'no-edits', durationMs: 0, costUsd: 0 };
    }
    if (preVerifiedCheck?.passed && preVerifiedCheck.treeOid === candidateTree) {
      return verifiedTree(candidateTree, preVerifiedCheck, false, false, 0, 0);
    }
    proposedTree = candidateTree;
    checkLease = await getCheckLease();
    await ctx.gitRepo.materializeTreeToDir(proposedTree, checkLease.path);
    const changedManifests = await listChangedManifestPaths(ctx, mergedTree, proposedTree);
    latestVerify = await verifyInLease(checkLease, proposedTree, changedManifests, '');
    if (ctx.signal?.aborted) {
      throw cancelledError();
    }
    if (latestVerify.passed) {
      return verifiedTree(proposedTree, latestVerify, false, false, 0, 0);
    }
    trigger = 'post-merge-verification-failed';
    initialFailureWasLintOnly = isLintOnlyFailure(latestVerify.results);
  } else {
    const mergeRes = await ctx.gitRepo.mergeTrees(baseTree, mergedTree, candidateTree);
    if (mergeRes.clean && mergeRes.treeOid) {
      if (mergeRes.treeOid === mergedTree) {
        return { status: 'no-edits', durationMs: 0, costUsd: 0 };
      }
      proposedTree = mergeRes.treeOid;
      checkLease = await getCheckLease();
      await ctx.gitRepo.materializeTreeToDir(proposedTree, checkLease.path);
      const changedManifests = await listChangedManifestPaths(ctx, mergedTree, proposedTree);
      latestVerify = await verifyInLease(checkLease, proposedTree, changedManifests, '');
      if (ctx.signal?.aborted) {
        throw cancelledError();
      }
      if (latestVerify.passed) {
        return verifiedTree(proposedTree, latestVerify, false, false, 0, 0);
      }
      trigger = 'post-merge-verification-failed';
      initialFailureWasLintOnly = isLintOnlyFailure(latestVerify.results);
    } else {
      trigger = 'merge-conflict';
      conflictedPaths = mergeRes.conflictedPaths;
      checkLease = await getCheckLease();
      await ctx.gitRepo.materializeTreeToDir(mergedTree, checkLease.path);
    }
  }

  // Merge conflict or post-merge verification failure -> launch bounded
  // Merge-Resolution `resolver` agent instead of silently discarding work!
  let candidateDiffFull = '';
  try {
    candidateDiffFull = await ctx.gitRepo.diffTreesPatch(
      baseTree,
      candidateTree,
      undefined,
      MAX_FULL_MERGE_PATCH_CHARS,
    );
  } catch (err) {
    ctx.logger.warn(
      `Merge resolution diff patch failed between ${baseTree.slice(0, 12)} and ${candidateTree.slice(0, 12)}: ${formatErrorMessage(err)}`,
    );
  }
  const diffExceedsInline = candidateDiffFull.length > MAX_INLINE_MERGE_PATCH_CHARS;
  const inlinePatch = diffExceedsInline
    ? `${candidateDiffFull.slice(0, MAX_INLINE_MERGE_PATCH_CHARS)}\n... [truncated ${candidateDiffFull.length - MAX_INLINE_MERGE_PATCH_CHARS} chars; see full patch file]`
    : candidateDiffFull;

  let ephemeralPatchDir: string | undefined;
  let fullPatchFilePath: string | undefined;
  if (diffExceedsInline && candidateDiffFull.length > 0) {
    const targetDir =
      diagDir ?? join(ctx.stateDir, 'merge-diagnostics', `${stageTag}-${randomUUID().slice(0, 8)}`);
    if (!diagDir) {
      ephemeralPatchDir = targetDir;
    }
    await ensureDir(targetDir);
    const safeId = candidateId.replace(/[^A-Za-z0-9._-]+/g, '_');
    fullPatchFilePath = join(targetDir, `candidate-${safeId}-r${round}.patch`);
    await writeFile(fullPatchFilePath, candidateDiffFull, 'utf-8');
  }

  const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
  const candidateAuthoredPaths = (await ctx.gitRepo.diffTrees(baseTree, candidateTree)).map(
    (d) => d.path,
  );
  const earlierDiffs = mergedTree === baseTree ? [] : await ctx.gitRepo.diffTrees(baseTree, mergedTree);
  const candidatePaths = new Set(candidateAuthoredPaths);
  const earlierPaths = new Set(earlierDiffs.map((d) => d.path));
  const assertPreservedEdits = async (resultTree: string): Promise<string | undefined> => {
    if (earlierPaths.size === 0) return undefined;
    const remaining = new Set((await ctx.gitRepo.diffTrees(baseTree, resultTree)).map((d) => d.path));
    const reverted = [...earlierPaths].filter((path) => !remaining.has(path));
    if (reverted.length > 0) return `Merge-resolution reverted earlier edits: ${reverted.join(', ')}`;
    const conflicts = conflictedPaths.filter((path) => earlierPaths.has(path) && candidatePaths.has(path));
    if (conflicts.length === 0) return undefined;
    const earlierUnchanged = new Set((await ctx.gitRepo.diffTrees(mergedTree, resultTree)).map((d) => d.path));
    const candidateUnchanged = new Set((await ctx.gitRepo.diffTrees(candidateTree, resultTree)).map((d) => d.path));
    const chosen = conflicts.filter((path) => !earlierUnchanged.has(path) || !candidateUnchanged.has(path));
    return chosen.length > 0 ? `Merge-resolution chose only one side of conflicted edits: ${chosen.join(', ')}` : undefined;
  };
  const sourceContextSection = buildRemediationSourceContext(ctx, kind, {
    targetUnitIds,
    findings: assignedFindings,
    extraPaths: [...(extraContextPaths ?? []), ...candidateAuthoredPaths],
  });
  const mergeSpanKind = stage === 4 ? 'stage4-merge-resolve' : 'stage5-merge-resolve';
  const { repair } = getMigrationPolicy(ctx);
  const maxMergeAttempts = repair.convergence.mergeRetries;

  let totalDurationMs = 0;
  let totalCostUsd = 0;
  let lastError =
    trigger === 'merge-conflict'
      ? `3-way merge conflict${conflictedPaths.length > 0 ? `: ${conflictedPaths.slice(0, 4).join(', ')}` : ''}`
      : `Post-merge verification failed (${(latestVerify?.results ?? []).filter((r) => !r.passed).map((r) => r.gateName).join(', ') || 'unknown'})`;

  ctx.logger.warn(
    `Stage ${stage} (${scopeLabel}, round ${round}) candidate "${label}" hit ${trigger === 'merge-conflict' ? `3-way merge conflict (${conflictedPaths.join(', ') || 'unknown paths'})` : `post-merge verification failure [${(latestVerify?.results ?? []).filter((r) => !r.passed).map((r) => r.gateName).join(', ')}]`}; launching bounded merge-resolution agent (up to ${maxMergeAttempts} attempt(s))`,
  );

  const accumulatedMergeVerifyFindings: GateFinding[] = [];
  try {
    for (
      let mergeAttempt = 1;
      mergeAttempt <= maxMergeAttempts && !ctx.signal?.aborted;
      mergeAttempt++
    ) {
      if (latestVerify) {
        accumulatedMergeVerifyFindings.push(
          ...latestVerify.results.filter((r) => !r.passed).flatMap((r) => r.findings),
        );
      }
      const failedGatesNow = (latestVerify?.results ?? [])
        .filter((r) => !r.passed)
        .map((r) => r.gateName);
      const gateDiagnostics = latestVerify
        ? formatFullStage4Diagnostics(latestVerify.results, MAX_GATE_ERROR_CHARS)
        : '';
      const gatePack = latestVerify ? buildDiagnosticPack(latestVerify.results) : undefined;

      const reasonSummary =
        trigger === 'merge-conflict' && mergeAttempt === 1
          ? `3-way git merge-tree conflicted on path(s): ${conflictedPaths.join(', ') || '(see candidate diff)'}. The worktree currently holds the clean already-landed \`mergedTree\` with zero conflict markers.`
          : `Post-merge verification failed on gate(s): ${failedGatesNow.join(', ') || 'unknown'}. The worktree currently holds the merged candidate code.`;

      const contractLines = [
        `You are executing in **Stage ${stage} Merge-Resolution Mode** (attempt ${mergeAttempt}/${maxMergeAttempts}) for candidate \`${label}\` (\`${candidateId}\`).`,
        '**CRITICAL CONTRACT — PRESERVE ALREADY-LANDED CHANGES**: The current worktree contains already-verified changes from earlier parallel workers in `mergedTree`. You MUST **preserve ALL already-landed changes** while integrating this worker\'s verified fix from the Candidate Diff below.',
        `Reason reconciliation is required: ${reasonSummary}`,
        '**NEVER revert earlier sibling fixes, NEVER weaken assertions, and NEVER emit `apiChangeRequest`.**',
        ...(fullPatchFilePath
          ? [`Full untruncated candidate patch is available read-only at: \`${fullPatchFilePath}\``]
          : []),
        ...extraContractLines,
        `Verify all workspace gates (${oracleInVerification ? 'build, lint, test, and oracle' : 'build, lint, and test'}) pass cleanly before finishing.`,
      ];

      const extraSections: Record<string, string> = {
        [`Stage ${stage} Merge-Resolution Mode`]: contractLines.join('\n'),
      };
      if (inlinePatch.trim().length > 0) {
        extraSections['Verified Candidate Diff Patch (Integrate onto Current Worktree)'] =
          `\`\`\`diff\n${inlinePatch.trimEnd()}\n\`\`\``;
      }
      if (assignedFindings.length > 0) {
        extraSections['Assigned Findings for This Candidate'] = assignedFindings
          .map(formatRawFindingBlock)
          .join('\n');
      }
      if (sourceContextSection) {
        extraSections['Upstream Source Context'] = sourceContextSection;
      }

      const diagFindings =
        gatePack && gatePack.findings.length > 0
          ? gatePack.findings.map((f) => ({
              id: f.id,
              severity: f.severity,
              category: f.category,
              message: f.message,
              ...(f.filePath ? { filePath: f.filePath } : {}),
              ...(f.line !== undefined ? { line: f.line } : {}),
              ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
            }))
          : assignedFindings;

      const prompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        ...(workspaceUnit ? { unit: workspaceUnit } : {}),
        taskContext: { extraSections },
        diagnosticPack: {
          attempt: mergeAttempt,
          reason:
            trigger === 'merge-conflict' && mergeAttempt === 1
              ? `Stage ${stage} merge conflict integrating candidate "${label}" (${conflictedPaths.join(', ') || 'shared files'})`
              : `Stage ${stage} post-merge verification failure integrating candidate "${label}" (${failedGatesNow.join(', ') || 'verification failed'})`,
          commandOutput:
            gateDiagnostics
            || gatePack?.commandOutput
            || gatePack?.summary
            || (conflictedPaths.length > 0
              ? `Conflicted paths during 3-way merge: ${conflictedPaths.join(', ')}`
              : '3-way merge conflict'),
          findings: diagFindings,
        },
      });

      const resolved = await runWithSpan(
        ctx,
        {
          stage,
          kind: mergeSpanKind,
          ...(parentSpanId ? { parentSpanId } : {}),
          label: `Stage ${stage} merge-resolve ${label} (${mergeAttempt}/${maxMergeAttempts})`,
          meta: {
            round,
            attempt: mergeAttempt,
            scopeLabel,
            candidateId,
            label,
            trigger,
            ...(conflictedPaths.length > 0 ? { conflictedPaths: [...conflictedPaths] } : {}),
          },
        },
        async () => {
          return launchStageAgent(ctx, {
            role: 'resolver',
            stage,
            generation,
            prompt,
            workspace: checkLease!,
            readOnlyDirs: [
              ...extraReadOnlyDirs,
              ...(diagDir ? [diagDir] : []),
              ...(ephemeralPatchDir ? [ephemeralPatchDir] : []),
            ],
            attempt: mergeAttempt,
            retryKind: 'localized-fix',
          });
        },
      );

      totalDurationMs += resolved.invocation.durationMs;
      totalCostUsd += resolved.invocation.costUsd;

      const decision = repair.disposition({ ...resolved, mode: 'workspace', cancelled: ctx.signal?.aborted });
      if (decision === 'cancelled') throw cancelledError(resolved.ok ? undefined : resolved.error);
      if (!resolved.ok && decision !== 'candidate') {
        lastError = `Merge-resolution agent failed: ${resolved.error}`;
        ctx.logger.warn(
          `Stage ${stage} merge-resolution (${label}, attempt ${mergeAttempt}/${maxMergeAttempts}) failed: ${resolved.error}`,
        );
        continue;
      }

      const mergeLockfileOptions: SnapshotLockfileOptions = {
        ...(lockfileOptions?.expectedPaths ? { expectedPaths: lockfileOptions.expectedPaths } : {}),
        findings: [
          ...(lockfileOptions?.findings ?? []),
          ...accumulatedMergeVerifyFindings,
        ],
      };
      const snap = await snapshotRepairCandidate(
        ctx,
        mergedTree,
        checkLease!,
        mergeLockfileOptions,
      );
      if (snap.treeOid === mergedTree) {
        lastError = 'Merge-resolution agent produced zero promotable edits relative to mergedTree';
        ctx.logger.warn(
          `Stage ${stage} merge-resolution (${label}, attempt ${mergeAttempt}/${maxMergeAttempts}) made zero edits; keeping earlier edits`,
        );
        continue;
      }

      const preservationError = await assertPreservedEdits(snap.treeOid);
      if (preservationError) {
        lastError = preservationError;
        ctx.logger.warn(`Stage ${stage} merge-resolution (${label}, attempt ${mergeAttempt}/${maxMergeAttempts}) rejected: ${preservationError}`);
        await ctx.gitRepo.materializeTreeToDir(proposedTree ?? mergedTree, checkLease!.path);
        continue;
      }

      if (validateResolvedPaths) {
        const deltaPaths = (await ctx.gitRepo.diffTrees(mergedTree, snap.treeOid)).map(
          (d) => d.path,
        );
        const violation = validateResolvedPaths(deltaPaths);
        if (violation) {
          lastError = violation;
          ctx.logger.warn(
            `Stage ${stage} merge-resolution (${label}, attempt ${mergeAttempt}/${maxMergeAttempts}) rejected: ${violation}`,
          );
          break;
        }
      }

      const recheck = await verifyInLease(
        checkLease!,
        snap.treeOid,
        snap.changedManifestPaths,
        `-merge-resolve-a${mergeAttempt}`,
      );
      if (ctx.signal?.aborted) {
        throw cancelledError();
      }

      latestVerify = recheck;
      if (recheck.passed) {
        ctx.logger.info(
          `Stage ${stage} merge-resolution (${label}) succeeded on attempt ${mergeAttempt}/${maxMergeAttempts}; verified reconciled tree`,
        );
        return verifiedTree(
          snap.treeOid,
          recheck,
          true,
          initialFailureWasLintOnly,
          totalDurationMs,
          totalCostUsd,
        );
      }

      const failedNames = recheck.results
        .filter((r) => !r.passed)
        .map((r) => r.gateName)
        .join(', ');
      lastError = `Post-reconciliation verification failed [${failedNames || 'unknown'}]`;
      ctx.logger.warn(
        `Stage ${stage} merge-resolution (${label}, attempt ${mergeAttempt}/${maxMergeAttempts}) still failed verification [${failedNames}]`,
      );
    }

    const failedGates = (latestVerify?.results ?? [])
      .filter((r) => !r.passed)
      .map((r) => r.gateName);

    return {
      status: trigger === 'merge-conflict' ? 'conflicted' : 'regressed',
      ...(conflictedPaths.length > 0 ? { conflictedPaths } : {}),
      ...(failedGates.length > 0 ? { failedGates } : {}),
      ...(latestVerify ? { verify: latestVerify } : {}),
      error: lastError,
      durationMs: totalDurationMs,
      costUsd: totalCostUsd,
    };
  } finally {
    if (ephemeralPatchDir) {
      await bestEffortCleanup(
        `remove ephemeral merge patch directory ${ephemeralPatchDir}`,
        () => rm(ephemeralPatchDir, { recursive: true, force: true }),
        ctx.logger,
      );
    }
  }
}
