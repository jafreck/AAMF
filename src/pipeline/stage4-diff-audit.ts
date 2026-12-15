/**
 * Stage 4 Incremental Diff-Scoped Parity Audit.
 *
 * Triggered deterministically after high-risk, cross-unit, or public-boundary
 * Stage 4 oracle-fixing promotions to surface behavioral regressions early and
 * hand off any unresolved blocking findings to Stage 5 Sweep 1.
 *
 * @module pipeline/stage4-diff-audit
 */

import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { LanguagePackMetadata } from '../languages/types.js';
import type { CompilationUnitSpec, GateFinding, GateResult } from '../spec/contracts.js';
import {
  auditFindingToWaiverTarget,
  detectProductionDiffHardRisk,
  findMatchingObligationWaiver,
  isTestFilePath,
} from '../verification/index.js';
import type { TreeDiffEntry } from '../workspace/index.js';
import { buildSourceContextSection } from './remediation-batch.js';
import { matchPathToCompilationUnit } from './stage4-waves.js';
import {
  auditorOutputToGateResult,
  buildStage4WorkspaceUnitPrefix,
  runWithSpan,
  type PipelineContext,
} from './types.js';

const MAX_DIFF_AUDIT_FILES_LISTED = 40;
const MAX_DIFF_AUDIT_PATCH_CHARS = 16_000;

export interface Stage4DiffAuditTriggerResult {
  readonly shouldAudit: boolean;
  readonly reasons: readonly string[];
  readonly changedProductionFiles: readonly string[];
}

export interface RunStage4DiffAuditInput {
  readonly ctx: PipelineContext;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly scopeLabel: string;
  readonly round: number;
  readonly changedProductionFiles: readonly string[];
  readonly triggerReasons: readonly string[];
  readonly patch: string;
  readonly parentSpanId?: string;
}

export interface RunStage4DiffAuditResult {
  readonly blockingFindings: readonly GateFinding[];
  readonly gateResult?: GateResult;
}

function normalizeRelPath(p: string): string {
  const norm = posix.normalize(p.replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');
  return norm === '.' ? '' : norm;
}

function cleanPathForUnitMatch(rawPath: string): string {
  return rawPath.replace(/:\d+(?::\d+)?$/, '').trim();
}

function isBlockingFinding(f: GateFinding): boolean {
  return f.severity === 'critical' || f.severity === 'major';
}

function stripTestFileDiffSections(patch: string): string {
  if (!patch.includes('diff --git ')) return patch;
  const kept: string[] = [];
  let skipping = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
      const rawPath = m?.[2] && m[2] !== 'dev/null' ? m[2] : m?.[1];
      const filePath = rawPath ? normalizeRelPath(rawPath) : undefined;
      skipping = filePath !== undefined && isTestFilePath(filePath);
    }
    if (!skipping) {
      kept.push(line);
    }
  }
  return kept.join('\n');
}

function truncateDiffPatch(patch: string, maxChars: number): string {
  const productionPatch = stripTestFileDiffSections(patch);
  if (productionPatch.length <= maxChars) return productionPatch;
  let cut = maxChars;
  if (cut > 0) {
    const lastCode = productionPatch.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${productionPatch.slice(0, cut)}\n... [truncated ${productionPatch.length - cut} chars]`;
}

/**
 * Pure deterministic structural + hard-risk trigger for Stage 4 incremental
 * diff-scoped parity audits on non-deleted production file changes.
 */
export function evaluateStage4DiffAuditTrigger(
  diffs: readonly Pick<TreeDiffEntry, 'path' | 'status'>[],
  diffText: string,
  units?: readonly CompilationUnitSpec[],
  languagePack?: Pick<LanguagePackMetadata, 'policyPatterns'>,
): Stage4DiffAuditTriggerResult {
  const prodDiffs = diffs
    .map((d) => ({ path: normalizeRelPath(d.path), status: d.status }))
    .filter((d) => d.status !== 'D' && d.path.length > 0 && !isTestFilePath(d.path));

  const changedProductionFiles = [...new Set(prodDiffs.map((d) => d.path))].sort((a, b) =>
    a.localeCompare(b),
  );
  if (changedProductionFiles.length === 0) {
    return { shouldAudit: false, reasons: [], changedProductionFiles: [] };
  }

  const reasons: string[] = [];

  if (prodDiffs.some((d) => d.status === 'A')) {
    reasons.push('new-production-file');
  }

  const touchedUnits = new Map<string, CompilationUnitSpec>();
  for (const filePath of changedProductionFiles) {
    const matched = matchPathToCompilationUnit(filePath, units);
    if (matched) touchedUnits.set(matched.id, matched);
  }
  if (touchedUnits.size >= 2) {
    reasons.push('cross-unit-seam-edit');
  }
  if ([...touchedUnits.values()].some((u) => u.isPublicBoundary === true)) {
    reasons.push('public-boundary-edit');
  }

  if (diffText.trim().length > 0) {
    const diffRisk = detectProductionDiffHardRisk(diffText, languagePack);
    if (diffRisk.hasWireOrAbi) {
      reasons.push('wire-format-or-external-abi');
    }
    if (diffRisk.hasConcurrencyUnsafeOrPlatform) {
      reasons.push('concurrency-unsafe-or-platform');
    }
  }

  return {
    shouldAudit: reasons.length > 0,
    reasons,
    changedProductionFiles,
  };
}

/**
 * Format blocking diff-scoped parity audit findings from the previous round
 * into a concise prompt section for the next round's remediation.
 */
export function formatDiffAuditFindingsSection(
  findings: readonly GateFinding[],
): string | undefined {
  if (findings.length === 0) return undefined;
  const lines = [
    "An incremental diff-scoped parity audit of the previous round's promoted production diff flagged the following blocking defect(s). Address them directly while resolving the remaining failures:",
    ...findings.map((f) => {
      const loc = f.filePath
        ? ` (${f.filePath}${f.line !== undefined ? `:${f.line}` : ''})`
        : '';
      const repairHint =
        f.repairPaths && f.repairPaths.length > 0
          ? ` [repair: ${f.repairPaths.join(', ')}]`
          : '';
      const fix = f.suggestedFix ? ` — Suggested fix: ${f.suggestedFix}` : '';
      return `- [${f.severity.toUpperCase()}/${f.category}] \`${f.id}\`${loc}${repairHint}: ${f.message}${fix}`;
    }),
  ];
  return lines.join('\n');
}

/**
 * Run a focused, resilient, advisory diff-scoped Stage 4 parity audit on a
 * newly promoted high-risk or seam-spanning oracle-fix diff.
 */
export async function runStage4DiffAudit(
  input: RunStage4DiffAuditInput,
): Promise<RunStage4DiffAuditResult> {
  const {
    ctx,
    commitOid,
    treeOid,
    scopeLabel,
    round,
    changedProductionFiles,
    triggerReasons,
    patch,
    parentSpanId,
  } = input;

  if (ctx.signal?.aborted) {
    throw new Error(`Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) cancelled`);
  }

  const reasonList = triggerReasons.join(', ') || 'production-diff';

  return runWithSpan(
    ctx,
    {
      stage: 4,
      kind: 'stage4-diff-audit',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Diff-scoped parity audit (${scopeLabel}, round ${round})`,
      meta: {
        scopeLabel,
        round,
        triggerReasons: [...triggerReasons],
        changedProductionFileCount: changedProductionFiles.length,
      },
    },
    async () => {
      const start = Date.now();
      const gateName = `${scopeLabel}-diff-audit`;
      ctx.logger.info(
        `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) triggered by [${reasonList}] across ${changedProductionFiles.length} production file(s)`,
      );
      const lease = await ctx.worktreePool.acquire(commitOid, {
        leaseId: `stage4-diff-audit-${scopeLabel}-r${round}-${randomUUID().slice(0, 6)}`,
      });

      try {
        const listedFiles = changedProductionFiles.slice(0, MAX_DIFF_AUDIT_FILES_LISTED);
        const omittedFiles = changedProductionFiles.length - listedFiles.length;
        const boundedPatch = truncateDiffPatch(patch, MAX_DIFF_AUDIT_PATCH_CHARS);

        const extraSections: Record<string, string> = {
          'Diff-Scoped Stage 4 Parity Audit Scope': [
            `Incremental diff-scoped Stage 4 parity audit of ${changedProductionFiles.length} changed production file(s) on tree \`${treeOid}\` (round ${round}; triggered by: ${reasonList}).`,
            `Changed production files: ${listedFiles.map((f) => `\`${f}\``).join(', ')}${omittedFiles > 0 ? `, ... (+${omittedFiles} more)` : ''}`,
            'Inspect **strictly** for critical or major parity/correctness regressions introduced by this diff:',
            '- Behavioral divergence from the mapped upstream source files or boundary contracts.',
            '- Test-specific special cases, stubs, or silent error / no-op fallback defaults masking real behavior.',
            '- Missing production hooks, registrations, or cross-unit seam wiring.',
            '- Lock/mutex deadlocks, re-entrancy hazards, resource leaks, or unchecked panics on reachable inputs.',
            'Do NOT re-audit untouched code or report minor style nits.',
            '',
            '```diff',
            boundedPatch,
            '```',
          ].join('\n'),
        };

        const sourceContext = buildSourceContextSection(ctx, {
          extraPaths: changedProductionFiles,
        });
        if (sourceContext) {
          extraSections['Upstream Source Context'] = sourceContext;
        }

        const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
        const prompt = await ctx.promptAssembler.assemble({
          role: 'auditor',
          ...(workspaceUnit ? { unit: workspaceUnit } : {}),
          taskContext: {
            targetFiles: [...changedProductionFiles],
            extraSections,
          },
        });

        ctx.progress.notify();
        let launched: Awaited<ReturnType<typeof ctx.launcher.launch<'auditor'>>>;
        try {
          launched = await ctx.launcher.launch({
            role: 'auditor',
            stage: 'stage4',
            generation: ctx.getGeneration(),
            taskId: `stage4-diff-audit-${scopeLabel}-r${round}`,
            prompt,
            cwd: lease.path,
            readOnlyDirs: [lease.path, ctx.spec.source.path],
            attempt: round,
            mcpServers: ctx.getMcpServers(),
            signal: ctx.signal,
          });
        } catch (err) {
          if (ctx.signal?.aborted) throw err;
          ctx.logger.warn(
            `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) threw transiently (${err instanceof Error ? err.message : String(err)}); continuing convergence`,
          );
          return { blockingFindings: [] };
        }

        if (!launched.ok && (launched.errorKind === 'cancelled' || ctx.signal?.aborted)) {
          throw new Error(
            `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) cancelled: ${launched.error}`,
          );
        }

        const effectiveOutput = launched.ok
          ? launched.output
          : launched.errorKind === 'semantic'
              && launched.output
              && !launched.output.passed
              && launched.output.findings.length > 0
            ? launched.output
            : undefined;

        if (!effectiveOutput) {
          ctx.logger.warn(
            `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) failed transiently (${launched.ok ? 'no output' : launched.error}); continuing convergence`,
          );
          return { blockingFindings: [] };
        }

        const durationMs = Date.now() - start;
        const rawGate = auditorOutputToGateResult(gateName, 3, treeOid, durationMs, effectiveOutput);
        const waivers = ctx.spec.policy.waivers;

        const unwaivedFindings = rawGate.findings.filter((f) => {
          const matchedUnitId = f.filePath
            ? matchPathToCompilationUnit(cleanPathForUnitMatch(f.filePath), ctx.frozenPlan?.units)?.id
            : undefined;
          return (
            findMatchingObligationWaiver(waivers, auditFindingToWaiverTarget(f, matchedUnitId))
            === undefined
          );
        });
        const waivedCount = rawGate.findings.length - unwaivedFindings.length;
        if (waivedCount > 0) {
          ctx.logger.info(
            `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) waived ${waivedCount} finding(s) via policy.waivers`,
          );
        }

        const blockingFindings = unwaivedFindings.filter(isBlockingFinding);
        const passed = blockingFindings.length === 0;

        if (blockingFindings.length > 0) {
          ctx.logger.warn(
            `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}, triggers: ${reasonList}) flagged ${blockingFindings.length} blocking finding(s) across ${changedProductionFiles.length} production file(s); forwarding to next round`,
          );
        }

        const gateResult: GateResult = {
          ...rawGate,
          passed,
          findings: blockingFindings,
          evidence: {
            ...(rawGate.evidence ?? {}),
            gateKind: 'diff-audit',
            status: passed ? 'passed' : 'failed',
            round,
            triggerReasons: [...triggerReasons],
            changedProductionFiles: [...changedProductionFiles],
            waivedCount,
          },
        };

        return { blockingFindings, gateResult };
      } finally {
        await lease.release();
      }
    },
  );
}
