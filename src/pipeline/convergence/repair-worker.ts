import { launchStageAgent, runWithSpan } from '../runtime/context.js';
import { randomUUID } from 'node:crypto';
import type { GateFinding, RemediationBatch, RemediationPackage } from '../../spec/contracts.js';
import { buildDiagnosticPack } from '../../verification/index.js';
import type { WorktreeLease } from '../../workspace/index.js';
import { resolveConvergenceCacheKey } from './helpers.js';
import type { SnapshotLockfileOptions } from './policy.js';
import { formatFullStage4Diagnostics } from '../../verification/workspace/diagnostics.js';
import { buildStage4WorkspaceUnitPrefix } from '../../agents/unit-prefix.js';
import { buildRemediationSourceContext, formatFindingHistorySection, formatRawFindingBlock, MAX_GATE_ERROR_CHARS, MAX_WP_GATE_RETRIES, resolveSourceRefSnippetsSection, type RemediationContext } from './repair-planning.js';
import { snapshotRepairCandidate, type CandidateVerificationResult } from './repair-merge.js';

export interface RepairWorkerInput extends RemediationContext {
  readonly batch: RemediationBatch;
  readonly deferOracleToWaveEnd: boolean;
  readonly verifyTreeInLease: (lease: WorktreeLease, treeOid: string, changedManifestPaths: readonly string[], pkgId: string, suffix: string) => Promise<CandidateVerificationResult>;
}

export function repairCandidatePolicy(input: RemediationContext, pendingCount: number): { parallel: boolean; concurrency: number; oracle: boolean } {
  const policy = input.policy ?? {
    parallelism: input.stage === 4 ? input.ctx.spec.verification.stage4ParallelWidth : input.ctx.spec.agents.concurrency,
    verification: input.stage === 4 ? 'deterministic' : 'full',
    oracle: input.stage === 4 ? 'none' : 'wave-end',
  };
  const concurrency = Math.min(input.ctx.spec.agents.concurrency, policy.parallelism, pendingCount);
  const parallel = !input.forceSerial && concurrency >= 2;
  return { parallel, concurrency, oracle: policy.verification === 'full' && (policy.oracle === 'per-candidate' || (policy.oracle === 'wave-end' && !parallel)) };
}

export type WorkPackageWorkerOutcome =
  | {
      readonly wpIdx: number;
      readonly pkg: RemediationPackage;
      readonly assignedFindings: readonly GateFinding[];
      readonly status: 'candidate';
      readonly candidateTreeOid: string;
      readonly verifyCheck: CandidateVerificationResult;
      readonly summary: string;
      readonly notes?: string;
      readonly unresolvedFindingIds: readonly string[];
    }
  | {
      readonly wpIdx: number;
      readonly pkg: RemediationPackage;
      readonly assignedFindings: readonly GateFinding[];
      readonly status: 'no-edits';
      readonly reason: string;
      readonly summary: string;
      readonly notes?: string;
      readonly unresolvedFindingIds: readonly string[];
    }
  | {
      readonly wpIdx: number;
      readonly pkg: RemediationPackage;
      readonly assignedFindings: readonly GateFinding[];
      readonly status: 'gate-failed';
      readonly reason: string;
      readonly summary: string;
      readonly attemptedFiles: readonly string[];
    }
  | {
      readonly wpIdx: number;
      readonly pkg: RemediationPackage;
      readonly assignedFindings: readonly GateFinding[];
      readonly status: 'agent-failed';
      readonly reason: string;
    };

export async function runRepairWorker(input: RepairWorkerInput, wpIdx: number, baseCommit: string, baseTree: string): Promise<WorkPackageWorkerOutcome> {
  const { ctx, stage, scopeLabel, batch, findingHistory, parentSpanId, roundLabel, pendingOwnershipHandoffSection, roundDiagDir, diagLogPath, failureSummaryPath, failureManifestPath, oracleCommandOutput, verifyTreeInLease, deferOracleToWaveEnd } = input;
  const globalRound = batch.sourceRound;
  const kind = stage === 4 ? 'oracle' : 'audit';
  const stageTag = `stage${stage}`;
  const resolverSpanKind = stage === 4 ? 'stage4-resolver' : 'stage5-resolver';
  const generation = ctx.getGeneration();
  const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const blockingFindingsById = new Map(batch.findings.map((f) => [f.id, f]));
  const totalPackages = batch.packages.length;
  const pkg = batch.packages[wpIdx]!;
  const taskId = `${stageTag}-wp-${pkg.id}-r${globalRound}`;
  if (ctx.signal?.aborted) {
    throw new Error(
      `Stage ${stage} remediation batch (${scopeLabel}) cancelled before ${pkg.id}`,
    );
  }

  return runWithSpan(
    ctx,
    {
      stage,
      kind: resolverSpanKind,
      taskId,
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Stage ${stage} WP ${wpIdx + 1}/${totalPackages}: ${pkg.title}`,
      meta: {
        round: globalRound,
        attempt: globalRound,
        scopeLabel,
        kind,
        workPackageId: pkg.id,
        workPackageIndex: wpIdx,
        totalWorkPackages: totalPackages,
        title: pkg.title,
        findingIds: [...pkg.findingIds],
      },
    },
    async (): Promise<WorkPackageWorkerOutcome> => {
      const lease = await ctx.worktreePool.acquire(baseCommit, {
        leaseId: `${stageTag}-wp-${scopeLabel}-r${globalRound}-${pkg.id}-${randomUUID().slice(0, 6)}`,
        ...(ctx.languagePack.cacheSeed
          ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey }
          : {}),
      });

      try {
        const assignedFindings = pkg.findingIds.map((id) => {
          const finding = blockingFindingsById.get(id);
          if (!finding) throw new Error(`Remediation batch ${batch.batchId} is missing finding ${id}`);
          return finding;
        });
        const historySection = formatFindingHistorySection(pkg.findingIds, findingHistory);
        const sourceContextSection = buildRemediationSourceContext(ctx, kind, {
          targetUnitIds: pkg.targetUnits,
          findings: assignedFindings,
          extraPaths: pkg.affectedPaths,
        });
        const sourceRefSnippetsSection = await resolveSourceRefSnippetsSection(ctx, assignedFindings);

        const wpLines = [
          `**Work Package**: \`${pkg.id}\` — ${pkg.title}`,
          ...(pkg.targetUnits.length > 0
            ? [`**Target Units**: ${pkg.targetUnits.map((u) => `\`${u}\``).join(', ')}`]
            : []),
          ...(pkg.affectedPaths.length > 0
            ? [`**Affected Paths**: ${pkg.affectedPaths.map((p) => `\`${p}\``).join(', ')}`]
            : []),
          '',
          '#### Architectural Design Brief',
          pkg.designBrief,
          '',
          '#### Anti-Patterns to Avoid',
          ...pkg.antiPatterns.map((ap) => `- ${ap}`),
          '',
          '#### Verification Hint',
          pkg.verificationHint,
        ];

        const rawFindingLines = assignedFindings.map(formatRawFindingBlock);

        const extraSections: Record<string, string> = {
          [`Stage ${stage} Full-Workspace Architectural Remediation`]: [
            'You are executing in **Full-Workspace Mode** with write access to ALL compilation units and workspace manifests.',
            '**Cross-unit refactoring of internal traits, locking/ownership seams, and shared helpers is explicitly authorized.**',
            '**NEVER emit `apiChangeRequest`** — edit upstream and downstream units directly so the root cause is fixed cleanly across the shared seam.',
            'Do NOT bolt on per-callsite band-aid caches, snapshots, stubs, test-specific special cases, or suppressions when refactoring the shared internal seam solves the defect class cleanly.',
            ...(kind === 'audit'
              ? [
                  'If an assigned audit finding is already fixed, factually false, out of scope, or contradicts active policy, do NOT apply a harmful workaround — leave it unedited (or fix other assigned findings), list its ID in `unresolvedFindingIds`, and explain your concrete rationale in `summary` / `notes` so the auditor re-evaluates it on the next sweep.',
                ]
              : []),
            'Ensure workspace build, lint, and tests pass cleanly before finishing.',
          ].join('\n'),
          [`Assigned Work Package (${pkg.id})`]: wpLines.join('\n'),
          [kind === 'oracle' ? 'Assigned Oracle Failure Items' : 'Assigned Raw Audit Findings']:
            rawFindingLines.join('\n'),
        };
        if (sourceContextSection) {
          extraSections['Upstream Source Context'] = sourceContextSection;
        }
        if (sourceRefSnippetsSection) {
          extraSections['Upstream Source Reference Snippets'] = sourceRefSnippetsSection;
        }
        if (kind === 'oracle' && diagLogPath && failureSummaryPath && failureManifestPath) {
          extraSections['Full Untruncated Verification Log & Failure Map'] = [
            `- Grouped failure summary: \`${failureSummaryPath}\` (structured JSON: \`${failureManifestPath}\`)`,
            `- Full untruncated verification/oracle log: \`${diagLogPath}\``,
          ].join('\n');
        }
        if (pendingOwnershipHandoffSection) {
          extraSections['Ownership-Blocked Findings From Prior Parallel Wave'] =
            pendingOwnershipHandoffSection;
        }
        if (historySection) {
          extraSections['Prior Remediation Attempt History'] = historySection;
        }

        const prompt = await ctx.promptAssembler.assemble({
          role: 'resolver',
          ...(workspaceUnit ? { unit: workspaceUnit } : {}),
          taskContext: { extraSections },
          diagnosticPack: {
            attempt: globalRound,
            reason: `Stage ${stage} ${kind} remediation Work Package ${pkg.id}: ${pkg.title}${roundLabel ? ` (${roundLabel})` : ''}`,
            ...(kind === 'oracle' && oracleCommandOutput
              ? { commandOutput: oracleCommandOutput }
              : {}),
            findings: assignedFindings,
          },
        });

        ctx.progress.notify();
        const resolved = await launchStageAgent(ctx, {
          role: 'resolver',
          stage,
          generation,
          taskId,
          prompt,
          workspace: lease,
          readOnlyDirs: [...(roundDiagDir ? [roundDiagDir] : [])],
          attempt: globalRound,
        });

        if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
          throw new Error(`Stage ${stage} remediation WP ${pkg.id} cancelled: ${resolved.error}`);
        }
        const canPreservePartial =
          !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
        if (!resolved.ok && !canPreservePartial) {
          return {
            wpIdx,
            pkg,
            assignedFindings,
            status: 'agent-failed',
            reason: resolved.error,
          };
        }

        const initialOutput = resolved.ok ? resolved.output : resolved.output!;
        let resolverSummary = initialOutput.summary;
        let resolverNotes = initialOutput.notes;
        let resolverUnresolved = [...initialOutput.unresolvedFindingIds];
        const lockfileOpts: SnapshotLockfileOptions = {
          expectedPaths: pkg.affectedPaths,
          findings: assignedFindings,
        };
        let snap = await snapshotRepairCandidate(ctx, baseTree, lease, lockfileOpts);

        const makeNoEdit = (
          baseNoEditReason: string,
          revertedLockfiles: readonly string[],
        ): WorkPackageWorkerOutcome => ({
          wpIdx,
          pkg,
          assignedFindings,
          status: 'no-edits',
          reason:
            revertedLockfiles.length > 0
              ? `Only auto-generated lockfile(s) [${revertedLockfiles.join(', ')}] changed and were reverted because no manifest or lockfile finding targeted them`
              : baseNoEditReason,
          summary: resolverSummary,
          ...(resolverNotes ? { notes: resolverNotes } : {}),
          unresolvedFindingIds: resolverUnresolved,
        });

        if (snap.treeOid === baseTree) {
          return makeNoEdit('Resolver produced zero file edits', snap.revertedLockfiles);
        }

        let verifyCheck = await verifyTreeInLease(
          lease,
          snap.treeOid,
          snap.changedManifestPaths,
          pkg.id,
          '',
        );
        if (ctx.signal?.aborted) {
          throw new Error(`Stage ${stage} remediation WP ${pkg.id} cancelled during gate verification`);
        }

        const retryVerifyFindings: GateFinding[] = [];
        for (
          let retryIdx = 0;
          !verifyCheck.passed && retryIdx < MAX_WP_GATE_RETRIES;
          retryIdx++
        ) {
          retryVerifyFindings.push(
            ...verifyCheck.results.filter((r) => !r.passed).flatMap((r) => r.findings),
          );
          const failedNames = verifyCheck.results
            .filter((r) => !r.passed)
            .map((r) => r.gateName)
            .join(', ');
          ctx.logger.warn(
            `Stage ${stage} remediation WP ${wpIdx + 1}/${totalPackages} (${pkg.id}) failed verification gate(s) [${failedNames}]; running in-lease repair retry ${retryIdx + 1}/${MAX_WP_GATE_RETRIES}`,
          );
          const gateErrorOutput = formatFullStage4Diagnostics(
            verifyCheck.results,
            MAX_GATE_ERROR_CHARS,
          );
          const gatePack = buildDiagnosticPack(verifyCheck.results);

          const retryExtraSections: Record<string, string> = {
            [`Stage ${stage} Work Package Gate Repair Retry`]: [
              `Your edits for Work Package \`${pkg.id}\` (**${pkg.title}**) failed verification gate(s): ${failedNames || 'unknown'} (retry ${retryIdx + 1}/${MAX_WP_GATE_RETRIES}).`,
              `Fix the policy, build, lint, test${kind === 'audit' && !deferOracleToWaveEnd ? ', or oracle' : ''} errors in-place **while preserving the full architectural remediation described below** — never revert the audit/oracle fix or weaken assertions just to make verification green.`,
              '**Do NOT emit `apiChangeRequest`.**',
            ].join('\n'),
            [`Assigned Work Package (${pkg.id})`]: wpLines.join('\n'),
            [kind === 'oracle' ? 'Assigned Oracle Failure Items' : 'Assigned Raw Audit Findings']:
              rawFindingLines.join('\n'),
          };
          if (sourceContextSection) {
            retryExtraSections['Upstream Source Context'] = sourceContextSection;
          }
          if (sourceRefSnippetsSection) {
            retryExtraSections['Upstream Source Reference Snippets'] = sourceRefSnippetsSection;
          }

          const retryPrompt = await ctx.promptAssembler.assemble({
            role: 'resolver',
            ...(workspaceUnit ? { unit: workspaceUnit } : {}),
            taskContext: { extraSections: retryExtraSections },
            diagnosticPack: {
              attempt: retryIdx + 1,
              reason: `Stage ${stage} WP ${pkg.id} verification failure (${failedNames})`,
              commandOutput: gateErrorOutput || gatePack.summary,
              findings: gatePack.findings.map((f) => ({
                id: f.id,
                severity: f.severity,
                category: f.category,
                message: f.message,
                ...(f.filePath ? { filePath: f.filePath } : {}),
                ...(f.line !== undefined ? { line: f.line } : {}),
                ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
              })),
            },
          });

          const repaired = await launchStageAgent(ctx, {
            role: 'resolver',
            stage,
            generation,
            taskId: `${stageTag}-wp-${pkg.id}-r${globalRound}-retry${retryIdx + 1}`,
            prompt: retryPrompt,
            workspace: lease,
            readOnlyDirs: [...(roundDiagDir ? [roundDiagDir] : [])],
            attempt: retryIdx + 1,
            retryKind: 'localized-fix',
          });
          if (!repaired.ok && (repaired.errorKind === 'cancelled' || ctx.signal?.aborted)) {
            throw new Error(`Stage ${stage} remediation WP ${pkg.id} retry cancelled: ${repaired.error}`);
          }
          if (repaired.ok || (repaired.errorKind === 'semantic' && repaired.output)) {
            const repairOut = repaired.ok ? repaired.output : repaired.output!;
            resolverSummary = repairOut.summary;
            resolverNotes = repairOut.notes;
            resolverUnresolved = [...repairOut.unresolvedFindingIds];
            snap = await snapshotRepairCandidate(ctx, baseTree, lease, {
              ...lockfileOpts,
              findings: [...assignedFindings, ...retryVerifyFindings],
            });
            if (snap.treeOid === baseTree) break;
            verifyCheck = await verifyTreeInLease(
              lease,
              snap.treeOid,
              snap.changedManifestPaths,
              pkg.id,
              `-retry${retryIdx + 1}`,
            );
            if (ctx.signal?.aborted) {
              throw new Error(`Stage ${stage} remediation WP ${pkg.id} cancelled during retry gate verification`);
            }
          }
        }

        const candidateTree = snap.treeOid;
        if (candidateTree === baseTree) {
          return makeNoEdit('Resolver reverted all edits during gate repair retry', snap.revertedLockfiles);
        }

        if (!verifyCheck.passed) {
          const failedNames = verifyCheck.results
            .filter((r) => !r.passed)
            .map((r) => r.gateName)
            .join(', ');
          const gatePack = buildDiagnosticPack(verifyCheck.results);
          const reason = `Failed verification gate(s) [${failedNames}]: ${gatePack.summary}`;
          const attemptedFiles = (await ctx.gitRepo.diffTrees(baseTree, candidateTree)).map(
            (d) => d.path,
          );
          return {
            wpIdx,
            pkg,
            assignedFindings,
            status: 'gate-failed',
            reason,
            summary: resolverSummary,
            attemptedFiles,
          };
        }

        if (lease.cacheDir && ctx.languagePack.cacheSeed) {
          await ctx.worktreePool
            .promoteSeed(lease.cacheDir, cacheKey, ctx.languagePack.cacheSeed)
            .catch(() => undefined);
        }

        return {
          wpIdx,
          pkg,
          assignedFindings,
          status: 'candidate',
          candidateTreeOid: candidateTree,
          verifyCheck,
          summary: resolverSummary,
          ...(resolverNotes ? { notes: resolverNotes } : {}),
          unresolvedFindingIds: resolverUnresolved,
        };
      } finally {
        await lease.release();
        await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
      }
    },
  );
}
