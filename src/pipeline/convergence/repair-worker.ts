import { randomUUID } from 'node:crypto';
import { buildUnitPrefix } from '../../agents/unit-prefix.js';
import type { RemediationBatch } from '../../spec/contracts.js';
import { launchStageAgent, runWithSpan } from '../runtime/context.js';
import { resolveConvergenceCacheKey } from './helpers.js';
import { snapshotRepairCandidate } from './repair-merge.js';
import {
  buildSourceContextSection,
  formatFindingHistorySection,
  formatRawFindingBlock,
  requestedRepairPaths,
  resolveSourceRefSnippetsSection,
  unownedRepairPaths,
  type RemediationContext,
} from './repair-planning.js';

type ResolverReport = {
  readonly invocationId: string;
  readonly summary: string;
  readonly notes?: string;
  readonly unresolvedFindingIds: readonly string[];
  readonly scopeRequests: ReadonlyMap<string, readonly string[]>;
};

export type WorkPackageWorkerOutcome = ResolverReport & (
  | { readonly status: 'candidate'; readonly treeOid: string; readonly modifiedFiles: readonly string[] }
  | { readonly status: 'agent-failed' | 'no-edits' | 'gate-failed'; readonly reason: string; readonly modifiedFiles: readonly string[] }
);

export async function runRepairWorker(
  input: RemediationContext,
  batch: RemediationBatch,
  wpIdx: number,
  baseCommit: string,
  baseTree: string,
): Promise<WorkPackageWorkerOutcome> {
  const { ctx, stage, scopeLabel, findingHistory, parentSpanId, roundLabel } = input;
  const pkg = batch.packages[wpIdx]!;
  const round = batch.sourceRound;
  const cold = batch.verification === 'cold';
  const workspaceWide = pkg.affectedPaths.includes('.');
  const attempts = pkg.findingIds.flatMap((id) => Object.hasOwn(findingHistory, id) ? findingHistory[id] ?? [] : []);
  const modelAttempt = 1 + new Set(attempts.map(({ round }) => round)).size;
  const cancelMessage = `Stage ${stage} remediation (${scopeLabel}) cancelled during ${pkg.id}`;
  if (ctx.signal?.aborted) throw new Error(cancelMessage);

  return runWithSpan(ctx, {
    stage,
    kind: stage === 4 ? 'stage4-wave-worker' : 'stage5-resolver',
    parentSpanId,
    label: `Stage ${stage} WP ${wpIdx + 1}/${batch.packages.length}: ${pkg.title}`,
    meta: {
      round, attempt: round, scopeLabel, workPackageId: pkg.id, clusterId: pkg.id, clusterIndex: wpIdx,
      targetUnits: pkg.targetUnits, findingIds: pkg.findingIds, affectedPaths: pkg.affectedPaths, itemCount: pkg.findingIds.length,
    },
  }, async () => {
    const lease = await ctx.worktreePool.acquire(baseCommit, {
      leaseId: `stage${stage}-wp-${scopeLabel}-r${round}-${pkg.id}-${randomUUID().slice(0, 6)}`,
      ...(ctx.languagePack.cacheSeed && !cold
        ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: resolveConvergenceCacheKey(ctx) }
        : {}),
    });
    try {
      const findingById = new Map(batch.findings.map((finding) => [finding.id, finding]));
      const findings = pkg.findingIds.map((id) => {
        const finding = findingById.get(id);
        if (!finding) throw new Error(`Remediation batch ${batch.batchId} is missing finding ${id}`);
        return finding;
      });
      const sourceContext = buildSourceContextSection(ctx, {
        targetUnitIds: pkg.targetUnits,
        findings,
        extraPaths: pkg.affectedPaths.filter((path) => path !== '.'),
      });
      const sourceSnippets = await resolveSourceRefSnippetsSection(ctx, findings);
      const history = formatFindingHistorySection(pkg.findingIds, findingHistory);
      const resultsHeading = stage === 4 || cold ? 'Assigned Verification Findings' : 'Assigned Raw Audit Findings';
      const unit = buildUnitPrefix(ctx, pkg.targetUnits);
      const attempt = batch.coldAttempt ?? round;
      const prompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        resolverProfile: (stage === 4 && !workspaceWide) || cold ? 'wave' : 'workspace',
        ...(unit ? { unit } : {}),
        jobDirectives: {
          'Repair Write Scope': [
            `Write scope: ${workspaceWide ? 'workspace-wide' : pkg.affectedPaths.map((path) => `\`${path}\``).join(', ')}.`,
            'Shared helpers, wiring, manifests and retained lockfiles must also be within this scope. Scope requests are reviewed for a later round; they do not authorize any additional writes in this run.',
            'Use a focused reproduction or regression test for the assigned findings. AAMF runs the workspace acceptance checks.',
            ...(batch.failingTest ? [
              `Fix the production defect. These reproduced tests are read-only: ${batch.failingTest.paths.join(', ')}.`,
              `E2E report: ${batch.failingTest.notes}`,
            ] : []),
          ].join('\n'),
        },
        taskContext: { requiredSections: {
          'Assigned Work Package': `\`${pkg.id}\` — ${pkg.title}${roundLabel ? ` (${roundLabel})` : ''}\n\nScope: \`${scopeLabel}\``,
          ...(cold ? { 'Cold Verification Repair': 'Preserve the audited behavior and prior finalization changes.' } : {}),
          [resultsHeading]: findings.map(formatRawFindingBlock).join('\n'),
        }, extraSections: {
          ...(sourceContext ? { 'Upstream Source Context': sourceContext } : {}),
          ...(sourceSnippets ? { 'Upstream Source Reference Snippets': sourceSnippets } : {}),
          ...(history ? { 'Prior Remediation Attempt History': history } : {}),
        } },
      });
      const resolved = await launchStageAgent(ctx, {
        role: 'resolver',
        stage,
        generation: ctx.getGeneration(),
        scope: `${scopeLabel}:round-${round}:${pkg.id}`,
        prompt,
        workspace: lease,
        subjectTree: baseTree,
        attempt,
        modelAttempt,
        ...(cold ? { retryKind: 'localized-fix' as const } : {}),
      });
      const disposition = ctx.migrationPolicy.repair.disposition({ ...resolved, mode: 'workspace', cancelled: ctx.signal?.aborted });
      if (disposition === 'cancelled') throw new Error(cancelMessage);
      const output = resolved.output;
      const report: ResolverReport = {
        invocationId: resolved.invocation.id,
        summary: output?.summary ?? '',
        notes: output?.notes,
        unresolvedFindingIds: output?.unresolvedFindingIds ?? [],
        scopeRequests: requestedRepairPaths(pkg, output?.blockedFindings ?? []),
      };
      if (!resolved.ok && disposition !== 'candidate') {
        return { ...report, status: 'agent-failed', reason: resolved.error, modifiedFiles: [] };
      }

      const snap = await snapshotRepairCandidate(ctx, baseTree, lease, { expectedPaths: pkg.affectedPaths });
      if (snap.treeOid === baseTree) {
        return { ...report, status: 'no-edits', reason: 'Resolver produced zero file edits', modifiedFiles: [] };
      }
      const modifiedFiles = (await ctx.gitRepo.diffTrees(baseTree, snap.treeOid)).map(({ path }) => path);
      const violations = modifiedFiles.filter(path => batch.failingTest?.paths.includes(path));
      violations.push(...unownedRepairPaths(pkg, modifiedFiles));
      if (violations.length > 0) {
        return { ...report, status: 'gate-failed', reason: `Out-of-scope write(s): ${violations.join(', ')}`, modifiedFiles };
      }
      return { ...report, status: 'candidate', treeOid: snap.treeOid, modifiedFiles };
    } finally {
      await lease.release();
    }
  });
}
