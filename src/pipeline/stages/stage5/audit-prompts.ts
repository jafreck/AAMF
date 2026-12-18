/**
 * Stage 5 discovery & diff-confirmation prompt assembly, evidence guards,
 * confirmation verdict guardrails, and inner diff-anchored confirmation runner.
 *
 * @module pipeline/stages/stage5/audit-prompts
 */

import { randomUUID } from 'node:crypto';
import type { AuditorFindingVerdict, AuditorOutput } from '../../../agents/index.js';
import { auditorReportsNoBlockers } from '../../../agents/role-schemas.js';
import { buildStage4WorkspaceUnitPrefix } from '../../../agents/unit-prefix.js';
import type {
  GateFinding,
  Stage5InvalidFinding,
  Stage5ResolverFeedback,
} from '../../../spec/contracts.js';
import type { OperatorWaiver } from '../../../spec/schema.js';
import { formatErrorMessage } from '../../../util/error-policy.js';
import { runRecordedGateExecution } from '../../../verification/workspace/ledger.js';
import {
  STRUCTURAL_BLOCKING_AUDIT_CATEGORIES,
  auditFindingToWaiverTarget,
  enforcePositiveEvidence,
  findMatchingObligationWaiver,
  findingIdentityKey,
  uniqueFindingId,
} from '../../../verification/index.js';
import { isBlockingFinding } from '../../../policy/repair.js';
import {
  effectiveRepairPaths,
  isPathInsidePrefix,
  normalizeGitPath,
  normalizeRepoRelativePath,
} from '../../../workspace/paths.js';
import { isEditableManifestPath } from '../../../workspace/manifests.js';
import { resolveSourceRefSnippetsSection } from '../../convergence/repair-planning.js';
import type { Stage5AuditContext } from '../../runtime/capabilities.js';
import { launchStageAgent, runWithSpan } from '../../runtime/context.js';
import {
  formatBoundedList,
  isAuditCandidateFile,
  type Stage5CrossUnitAuditShard,
} from './audit-shards.js';

export const MAX_SHARD_RETRIES = 1;
const MAX_CONFIRMATION_DIFF_CHARS = 24_000;
export const RETRYABLE_ERROR_KINDS = new Set([
  'schema',
  'semantic',
  'timeout',
  'transport',
  'cli',
  'safety-refusal',
]);
const LIVE_TARGET_CITATION_RE =
  /(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+\.[A-Za-z0-9_]+|::[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*::|\b[A-Za-z0-9_.-]+\.(?:rs|ts|tsx|js|jsx|mjs|cjs|go|py|cs|java|kt|c|h|cc|cpp|hpp|zig|toml|json|yaml|yml)\b)/;

export interface ApplyStage5DiffConfirmationGuardrailsInput {
  readonly openFindings: readonly GateFinding[];
  readonly auditorOutput: Pick<AuditorOutput, 'verdicts' | 'findings'>;
  readonly changedFiles: ReadonlySet<string>;
  readonly resolverFeedback?: readonly Stage5ResolverFeedback[];
  readonly waivers?: readonly OperatorWaiver[];
}

export interface ApplyStage5DiffConfirmationGuardrailsResult {
  readonly remainingOpenFindings: readonly GateFinding[];
  readonly confirmedFixedIds: readonly string[];
  readonly newlyInvalidFindings: readonly Stage5InvalidFinding[];
  readonly omittedVerdictIds: readonly string[];
  readonly rejectedInvalidIds: readonly string[];
  readonly newlyAddedRegressions: readonly GateFinding[];
  readonly droppedUnlinkedNewFindings: readonly GateFinding[];
}

export interface RunStage5DiffConfirmationInput {
  readonly ctx: Stage5AuditContext;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly preRoundTree: string;
  readonly scopeLabel: string;
  readonly round: number;
  readonly openFindings: readonly GateFinding[];
  readonly operatorOraclePassed: boolean;
  readonly resolverFeedback?: readonly Stage5ResolverFeedback[];
  readonly parentSpanId?: string;
}

export interface RunStage5DiffConfirmationResult {
  readonly ok: boolean;
  readonly remainingOpenFindings: readonly GateFinding[];
  readonly confirmedFixedIds: readonly string[];
  readonly newlyInvalidFindings: readonly Stage5InvalidFinding[];
  readonly omittedVerdictIds: readonly string[];
  readonly rejectedInvalidIds: readonly string[];
  readonly newlyAddedRegressions: readonly GateFinding[];
  readonly droppedUnlinkedNewFindings: readonly GateFinding[];
  readonly checkedFiles: readonly string[];
  readonly checkedSymbols: readonly string[];
  readonly resolvedEvidence?: ReadonlyMap<string, string>;
  readonly changedFiles: ReadonlySet<string>;
  readonly durationMs: number;
  readonly gateReceiptId?: string;
  readonly errorMessage?: string;
}

function formatOpenFindingLine(f: GateFinding): string {
  const loc = f.filePath ? ` (${f.filePath}${f.line !== undefined ? `:${f.line}` : ''})` : '';
  const repair =
    f.repairPaths && f.repairPaths.length > 0
      ? ` [repairPaths: ${f.repairPaths.join(', ')}]`
      : '';
  const srcRef = f.sourceRef ? ` [sourceRef: ${f.sourceRef}]` : '';
  return `- \`${f.id}\` [${f.severity}/${f.category}]${loc}${repair}${srcRef}: ${f.message}`;
}

export function buildStage5AuditShardPromptSections(input: {
  readonly shard: Stage5CrossUnitAuditShard;
  readonly treeOid: string;
  readonly discoveryPass?: number;
  readonly operatorOraclePassed: boolean;
  readonly invalidFindings?: readonly Stage5InvalidFinding[];
  readonly retryFeedback?: string;
}): Record<string, string> {
  const {
    shard,
    treeOid,
    discoveryPass = 1,
    operatorOraclePassed,
    invalidFindings,
    retryFeedback,
  } = input;
  const scopeLines =
    shard.kind === 'workspace'
      ? [`${shard.scopeInstructions} (exact tree \`${treeOid}\`, discovery pass ${discoveryPass})`]
      : [
          `Shard \`${shard.label}\` (${shard.kind}) on exact tree \`${treeOid}\` (discovery pass ${discoveryPass}):`,
          shard.scopeInstructions,
          ...(shard.watchedPaths.length > 0 && !shard.watchedPaths.includes('*')
            ? [`Watched paths: ${shard.watchedPaths.map((p) => `\`${p}\``).join(', ')}`]
            : []),
        ];

  scopeLines.push(
    'Finding atomicity: emit one atomic, concrete finding per distinct defect (never bundle multiple unrelated missing symbols or behaviors into a single catch-all umbrella finding such as "Examples span ...").',
    'Include `sourceRef` (`path`, `path::symbol`, or `path:start-end`) on every behavioral, parity, or ABI finding referencing the corresponding upstream source code.',
  );

  const sections: Record<string, string> = { 'Cross-Unit Final Audit Scope': scopeLines.join('\n') };

  if (operatorOraclePassed) {
    sections['External Oracle Status'] = [
      `The external verification and differential oracle suite has already PASSED on this exact tree (\`${treeOid.slice(0, 12)}\`).`,
      'Do NOT duplicate external oracle checks or demand in-crate copies of external oracle harnesses; focus strictly on cross-unit seams, public boundary completeness, build-profile feature flags, deliverable assets, and routed obligations.',
    ].join('\n');
  }

  if (invalidFindings && invalidFindings.length > 0) {
    sections['Previously Closed as Invalid'] = [
      'The following findings were already evaluated and closed as invalid in Pass 1. Do NOT re-raise them (under the same or a renamed ID) unless you explicitly cite concrete evidence in the live code that refutes the stated closure evidence:',
      ...invalidFindings.map((inv) => `- \`${inv.findingId}\`: ${inv.evidence}`),
    ].join('\n');
  }

  if (shard.routedObligations.length > 0) {
    sections['Routed Out-of-Unit Findings Requiring Verification'] = [
      'Review each prior audit obligation below against the live code, even if the oracle passed. Emit one `verdicts` entry per exact obligation ID with concrete file/symbol evidence. Use `confirmed-fixed` or `invalid` only for verified closures. For `incomplete`, also emit a blocking finding with the SAME ID and root-cause repairPaths.',
      ...shard.routedObligations.map((o) => `- \`${o.id}\`${o.unitId ? ` (unit: ${o.unitId})` : ''}: ${o.subject}`),
    ].join('\n');
  }
  if (retryFeedback) {
    sections['Previous Auditor Invocation Feedback'] = retryFeedback;
  }
  return sections;
}

export function buildStage5DiffConfirmationPromptSections(input: {
  readonly scopeLabel: string;
  readonly treeOid: string;
  readonly preRoundTree: string;
  readonly round: number;
  readonly openFindings: readonly GateFinding[];
  readonly diffPatch: string;
  readonly changedFiles: ReadonlySet<string>;
  readonly operatorOraclePassed: boolean;
  readonly resolverFeedback?: readonly Stage5ResolverFeedback[];
  readonly sourceRefSnippets?: string;
  readonly retryFeedback?: string;
}): Record<string, string> {
  const {
    scopeLabel,
    treeOid,
    preRoundTree,
    round,
    openFindings,
    diffPatch,
    changedFiles,
    operatorOraclePassed,
    resolverFeedback,
    sourceRefSnippets,
    retryFeedback,
  } = input;

  const sections: Record<string, string> = {
    'Cross-Unit Final Audit Scope': [
      `Diff-Anchored Confirmation (${scopeLabel}, round ${round}) on exact tree \`${treeOid}\` (comparing against pre-round tree \`${preRoundTree.slice(0, 12)}\`).`,
      'You are mounted read-only on the live target workspace and upstream source root with `aamf-kb` MCP available — inspect the live code directly, do not rely on the diff alone.',
      'Required output contract:',
      '- Emit an explicit `verdicts` entry (`{ findingId, status: "confirmed-fixed" | "incomplete" | "invalid", evidence }`) for EVERY open finding ID listed below. Any omitted finding ID fails closed and stays open.',
      '- Inspect all added production files and modified manifests, and list them in `coverage.checkedFiles` using repository-relative paths.',
      '- Use `"confirmed-fixed"` only after a promoted change that touches the finding\'s target or repair paths, when specified. Use `"invalid"` ONLY for findings explicitly contested in Resolver Feedback below, with concrete live-code `evidence` (for `unwired-integration` / `missing-export`, cite the exact live target file path or `::` symbol).',
      '- Emit entries in `findings` ONLY for concrete regressions newly introduced by the promoted diff below (unlinked pre-existing discoveries are dropped during inner confirmation).',
    ].join('\n'),
    'Open Blocking Findings Requiring Verdict': openFindings.map(formatOpenFindingLine).join('\n'),
  };

  if (sourceRefSnippets) {
    sections['Upstream Source Reference Snippets'] = sourceRefSnippets;
  }

  if (changedFiles.size > 0) {
    const sortedChanged = [...changedFiles].sort((a, b) => a.localeCompare(b));
    sections['Promoted Git Diff'] = [
      `Changed files (${sortedChanged.length}): ${formatBoundedList(sortedChanged, 40)}`,
      ...(diffPatch.trim().length > 0 ? ['```diff', diffPatch.trimEnd(), '```'] : []),
    ].join('\n');
  } else {
    sections['Promoted Git Diff'] =
      'No code edits were promoted in this round (`preRoundTree === activeTree`). Re-evaluate the contested open finding(s) objectively against the live workspace and upstream source.';
  }

  if (operatorOraclePassed) {
    sections['External Oracle Status'] =
      `The external verification and differential oracle suite has PASSED on this tree (\`${treeOid.slice(0, 12)}\`).`;
  }

  if (resolverFeedback && resolverFeedback.length > 0) {
    sections['Resolver Feedback on Contested / Unresolved Findings'] = [
      'The resolver explicitly contested the following finding(s). Verify each claim against the live code and upstream source — close as `"invalid"` with concrete file/symbol evidence if factually false, already fixed, out of scope, or contradicting policy; otherwise mark `"incomplete"`:',
      ...resolverFeedback.map(
        (entry) =>
          `- Round ${entry.round} (${entry.findingIds.map((id) => `\`${id}\``).join(', ')}): ${entry.summary}`,
      ),
    ].join('\n');
  }

  if (retryFeedback) {
    sections['Previous Auditor Invocation Feedback'] = retryFeedback;
  }
  return sections;
}

function findingIntersectsChangedFiles(
  finding: Pick<GateFinding, 'filePath' | 'repairPaths'>,
  changedFiles: ReadonlySet<string>,
): boolean {
  if (changedFiles.size === 0) return false;
  const candidatePaths = [
    ...effectiveRepairPaths({ repairPaths: finding.repairPaths }),
    ...(finding.filePath ? [normalizeGitPath(finding.filePath), normalizeRepoRelativePath(finding.filePath)] : []),
  ];
  for (const cand of candidatePaths) {
    if (cand && [...changedFiles].some((changed) => isPathInsidePrefix(changed, cand))) return true;
  }
  return false;
}

export function applyStage5DiffConfirmationGuardrails(
  input: ApplyStage5DiffConfirmationGuardrailsInput,
): ApplyStage5DiffConfirmationGuardrailsResult {
  const { openFindings, auditorOutput, changedFiles, resolverFeedback, waivers } = input;
  const contestedIds = new Set<string>((resolverFeedback ?? []).flatMap((fb) => fb.findingIds));

  const verdictById = new Map<string, AuditorFindingVerdict>();
  for (const v of auditorOutput.verdicts ?? []) {
    const existing = verdictById.get(v.findingId);
    if (existing && existing.status !== v.status) {
      verdictById.set(v.findingId, { ...v, status: 'incomplete' });
    } else if (!existing) {
      verdictById.set(v.findingId, v);
    }
  }

  const remainingOpenFindings: GateFinding[] = [];
  const confirmedFixedIds: string[] = [];
  const newlyInvalidFindings: Stage5InvalidFinding[] = [];
  const omittedVerdictIds: string[] = [];
  const rejectedInvalidIds: string[] = [];
  const openIds = new Set<string>(openFindings.map((f) => f.id));

  for (const finding of openFindings) {
    const verdict = verdictById.get(finding.id);
    if (!verdict) {
      omittedVerdictIds.push(finding.id);
      remainingOpenFindings.push(finding);
      continue;
    }
    if (verdict.status === 'confirmed-fixed') {
      const findingHasPath = Boolean(finding.filePath) || effectiveRepairPaths(finding).length > 0;
      if (changedFiles.size === 0 || !verdict.evidence.trim()
        || (findingHasPath && !findingIntersectsChangedFiles(finding, changedFiles))) {
        remainingOpenFindings.push(finding);
        continue;
      }
      confirmedFixedIds.push(finding.id);
      continue;
    }
    if (verdict.status === 'incomplete') {
      remainingOpenFindings.push(finding);
      continue;
    }
    const evidence = verdict.evidence.trim();
    const isContested = contestedIds.has(finding.id);
    const structuralOk =
      !STRUCTURAL_BLOCKING_AUDIT_CATEGORIES.has(finding.category)
      || LIVE_TARGET_CITATION_RE.test(evidence);
    if (isContested && evidence.length > 0 && structuralOk) {
      newlyInvalidFindings.push({ findingId: finding.id, evidence });
    } else {
      rejectedInvalidIds.push(finding.id);
      remainingOpenFindings.push(finding);
    }
  }

  const newlyAddedRegressions: GateFinding[] = [];
  const droppedUnlinkedNewFindings: GateFinding[] = [];
  const seen = new Set(remainingOpenFindings.map(findingIdentityKey));

  for (const nf of auditorOutput.findings) {
    if (!isBlockingFinding(nf) || seen.has(findingIdentityKey(nf))) continue;
    if (
      waivers
      && waivers.length > 0
      && findMatchingObligationWaiver(waivers, auditFindingToWaiverTarget(nf)) !== undefined
    ) {
      continue;
    }
    if (findingIntersectsChangedFiles(nf, changedFiles)) {
      seen.add(findingIdentityKey(nf));
      const id = uniqueFindingId(nf.id, 'regression', openIds);
      const regression = id === nf.id ? nf : { ...nf, id };
      newlyAddedRegressions.push(regression);
      remainingOpenFindings.push(regression);
    } else {
      droppedUnlinkedNewFindings.push(nf);
    }
  }

  return {
    remainingOpenFindings,
    confirmedFixedIds,
    newlyInvalidFindings,
    omittedVerdictIds,
    rejectedInvalidIds,
    newlyAddedRegressions,
    droppedUnlinkedNewFindings,
  };
}

export function auditCoverageError(
  output: AuditorOutput,
  gateName: string,
  treeOid: string,
  expectedCheckedFiles?: readonly string[],
): string | undefined {
  const coverage = enforcePositiveEvidence(
    {
      gateName,
      treeOid,
      tier: 3,
      passed: true,
      durationMs: 0,
      findings: [],
      evidence: output.coverage,
    },
    { expectedTreeOid: treeOid, gateKind: 'semantic-audit', expectedCheckedFiles },
  );
  return coverage.findings[0]?.message;
}

export function discoveryEvidenceError(
  output: AuditorOutput,
  shard: Stage5CrossUnitAuditShard,
  treeOid: string,
): string | undefined {
  const error = auditCoverageError(output, shard.id, treeOid, shard.assignedFiles);
  if (error) return error;
  if (output.status !== 'completed' && !output.findings.some(isBlockingFinding)) {
    return `Incomplete auditor status: ${output.status}`;
  }
  for (const ob of shard.routedObligations) {
    const verdicts = output.verdicts?.filter((v) => v.findingId === ob.id);
    const verdict = verdicts?.[0];
    const blocked = output.findings.some((f) => f.id === ob.id && isBlockingFinding(f));
    const citesCoverage = verdict && (
      output.coverage.checkedFiles.some((file) => file.trim() && verdict.evidence.includes(file))
      || output.coverage.checkedSymbols.some((symbol) => symbol.trim() && verdict.evidence.includes(`::${symbol}`))
    );
    if (
      !verdict
      || verdicts?.length !== 1
      || !verdict.evidence.trim()
      || (verdict.status === 'incomplete') !== blocked
      || (!blocked && !citesCoverage)
    ) {
      return `Missing or inconsistent obligation verdict for ${ob.id}; cite live target code or emit an incomplete verdict and matching blocking finding.`;
    }
  }
  return undefined;
}

export async function runStage5DiffConfirmation(
  input: RunStage5DiffConfirmationInput,
): Promise<RunStage5DiffConfirmationResult> {
  const {
    ctx,
    commitOid,
    treeOid,
    preRoundTree,
    scopeLabel,
    round,
    openFindings,
    operatorOraclePassed,
    resolverFeedback,
    parentSpanId,
  } = input;
  const start = Date.now();
  const generation = ctx.getGeneration();

  return runWithSpan(
    ctx,
    {
      stage: 5,
      kind: 'stage5-audit',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Diff-anchored confirmation (${scopeLabel}, round ${round})`,
      meta: { scopeLabel, round, openFindingCount: openFindings.length, confirmation: true },
    },
    async () => {
      const execute = async (): Promise<RunStage5DiffConfirmationResult> => {
      const diffs = preRoundTree !== treeOid ? await ctx.gitRepo.diffTrees(preRoundTree, treeOid) : [];
      const changedFiles = new Set(diffs.map((d) => d.path));
      const requiredFiles = diffs
        .filter((d) =>
          d.status !== 'D'
          && (isEditableManifestPath(d.path, ctx.languagePack)
            || (d.status === 'A' && isAuditCandidateFile(d.path, ctx.languagePack))),
        )
        .map((d) => d.path);
      let diffPatch = '';
      if (preRoundTree !== treeOid) {
        try {
          diffPatch = await ctx.gitRepo.diffTreesPatch(
            preRoundTree,
            treeOid,
            undefined,
            MAX_CONFIRMATION_DIFF_CHARS,
          );
        } catch (err) {
          ctx.logger.warn(
            `Stage 5 confirmation diff patch failed between ${preRoundTree.slice(0, 12)} and ${treeOid.slice(0, 12)}: ${formatErrorMessage(err)}`,
          );
        }
      }
      const sourceRefSnippets = await resolveSourceRefSnippetsSection(ctx, openFindings);
      const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);

      const lease = await ctx.worktreePool.acquire(commitOid, {
        leaseId: `stage5-confirm-${scopeLabel}-r${round}-${randomUUID().slice(0, 6)}`,
      });

      try {
        let launched: Awaited<ReturnType<typeof ctx.launcher.launch<'auditor'>>> | undefined;
        let evidenceError: string | undefined;
        for (let retry = 0; retry <= MAX_SHARD_RETRIES; retry++) {
          if (ctx.signal?.aborted) {
            throw new Error(`Stage 5 diff-anchored confirmation (${scopeLabel}) cancelled`);
          }

          const retryFeedback =
            evidenceError
            ?? (retry > 0 && launched && !launched.ok
              ? `Previous confirmation attempt failed (${launched.error}). Emit a schema-valid \`aamf-json\` report with explicit \`verdicts\` for every open finding ID.`
              : undefined);

          const prompt = await ctx.promptAssembler.assemble({
            role: 'auditor',
            ...(workspaceUnit ? { unit: workspaceUnit } : {}),
            taskContext: {
              extraSections: buildStage5DiffConfirmationPromptSections({
                scopeLabel,
                treeOid,
                preRoundTree,
                round,
                openFindings,
                diffPatch,
                changedFiles,
                operatorOraclePassed,
                ...(resolverFeedback && resolverFeedback.length > 0 ? { resolverFeedback } : {}),
                ...(sourceRefSnippets ? { sourceRefSnippets } : {}),
                ...(retryFeedback ? { retryFeedback } : {}),
              }),
            },
          });

          launched = await launchStageAgent(ctx, {
            role: 'auditor',
            stage: 5,
            generation,
            scope: `${scopeLabel}:diff-confirmation`,
            prompt,
            workspace: lease.path,
            attempt: round + retry,
          });

          if (launched.ok) {
            evidenceError =
              launched.output.status !== 'completed'
                ? `Confirmation returned status ${launched.output.status}; complete the audit before closing findings.`
                : auditCoverageError(launched.output, 'diff-confirmation', treeOid, requiredFiles);
            if (!evidenceError) break;
            ctx.logger.warn(`Stage 5 confirmation (${scopeLabel}) rejected: ${evidenceError}`);
            continue;
          }
          if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
            throw new Error(`Stage 5 diff-anchored confirmation (${scopeLabel}) cancelled: ${launched.error}`);
          }
          if (!RETRYABLE_ERROR_KINDS.has(launched.errorKind) || retry >= MAX_SHARD_RETRIES) break;
          ctx.logger.warn(
            `Stage 5 diff-anchored confirmation (${scopeLabel}, round ${round}) returned ${launched.errorKind} error (${launched.error}); retrying once`,
          );
        }

        const effectiveOutput = launched?.ok && !evidenceError ? launched.output : undefined;

        if (!effectiveOutput) {
          return {
            ok: false,
            remainingOpenFindings: [...openFindings],
            confirmedFixedIds: [],
            newlyInvalidFindings: [],
            omittedVerdictIds: openFindings.map((f) => f.id),
            rejectedInvalidIds: [],
            newlyAddedRegressions: [],
            droppedUnlinkedNewFindings: [],
            checkedFiles: [],
            checkedSymbols: [],
            changedFiles,
            durationMs: Date.now() - start,
            errorMessage:
              launched && !launched.ok
                ? launched.error
                : evidenceError ?? 'Diff-anchored confirmation auditor invocation failed without output',
          };
        }

        const guarded = applyStage5DiffConfirmationGuardrails({
          openFindings,
          auditorOutput: effectiveOutput,
          changedFiles,
          ...(resolverFeedback && resolverFeedback.length > 0 ? { resolverFeedback } : {}),
          waivers: ctx.spec.policy.waivers,
        });

        if (guarded.omittedVerdictIds.length > 0) {
          ctx.logger.warn(
            `Stage 5 diff-anchored confirmation (${scopeLabel}, round ${round}) failed closed on ${guarded.omittedVerdictIds.length} omitted verdict(s): ${guarded.omittedVerdictIds.join(', ')}`,
          );
        }
        if (guarded.rejectedInvalidIds.length > 0) {
          ctx.logger.warn(
            `Stage 5 diff-anchored confirmation (${scopeLabel}, round ${round}) rejected ${guarded.rejectedInvalidIds.length} invalid closure(s) (uncontested or missing target citation): ${guarded.rejectedInvalidIds.join(', ')}`,
          );
        }
        if (guarded.droppedUnlinkedNewFindings.length > 0) {
          ctx.logger.info(
            `Stage 5 diff-anchored confirmation (${scopeLabel}, round ${round}) dropped ${guarded.droppedUnlinkedNewFindings.length} out-of-diff discovery finding(s): ${guarded.droppedUnlinkedNewFindings.map((f) => f.id).join(', ')}`,
          );
        }

        const contradicted =
          !auditorReportsNoBlockers(effectiveOutput)
          && guarded.remainingOpenFindings.length === 0
          && !effectiveOutput.findings.some(isBlockingFinding);
        const closedIds = new Set([
          ...guarded.confirmedFixedIds,
          ...guarded.newlyInvalidFindings.map((v) => v.findingId),
        ]);
        return {
          ok: !contradicted,
          ...(contradicted
            ? { errorMessage: 'Confirmation reported failure without any remaining actionable finding' }
            : {}),
          ...guarded,
          resolvedEvidence: new Map(
            (effectiveOutput.verdicts ?? [])
              .filter((v) => closedIds.has(v.findingId))
              .map((v) => [v.findingId, v.evidence]),
          ),
          checkedFiles: [...effectiveOutput.coverage.checkedFiles],
          checkedSymbols: [...effectiveOutput.coverage.checkedSymbols],
          changedFiles,
          durationMs: Date.now() - start,
        };
      } finally {
        await lease.release();
      }
      };
      const gateName = `${scopeLabel}-diff-confirmation`;
      const recorded = await runRecordedGateExecution(ctx, generation, { stage: 5, kind: 'stage', id: scopeLabel, treeOid }, async () => {
        const outcome = await execute();
        const passed = outcome.ok && outcome.remainingOpenFindings.length === 0;
        return { outcome, passed, results: [{
          gateName, treeOid, tier: 3, passed, durationMs: outcome.durationMs,
          findings: [...outcome.remainingOpenFindings, ...(outcome.errorMessage ? [{
            id: `${gateName}:error`, severity: 'critical' as const, category: 'audit-error', message: outcome.errorMessage,
          }] : [])],
          evidence: {
            gateKind: 'semantic-audit', auditScope: 'confirmation', preRoundTree,
            checkedFiles: outcome.checkedFiles, checkedSymbols: outcome.checkedSymbols,
            confirmedFixedIds: outcome.confirmedFixedIds, omittedVerdictIds: outcome.omittedVerdictIds,
            rejectedInvalidIds: outcome.rejectedInvalidIds, newlyInvalidFindings: outcome.newlyInvalidFindings,
          },
        }] };
      });
      return { ...recorded.outcome, gateReceiptId: recorded.results[0]!.gateReceiptId };
    },
  );
}
