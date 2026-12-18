import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AuditorOutput } from '../../../agents/index.js';
import { usableAuditOutput } from '../../../agents/launcher.js';
import { PromptBudgetError, type AssemblePromptRequest, type AssembledPrompt } from '../../../agents/prompt-assembler.js';
import type { ObligationRecord, Stage5ObligationVerdictEvidence } from '../../../spec/contracts.js';
import { resolveSourceAssetRole } from '../../../spec/schema.js';
import { isBlockingFinding } from '../../../policy/repair.js';
import { formatErrorMessage } from '../../../util/error-policy.js';
import { digestSourceAsset } from '../../../workspace/assets.js';
import { BinaryTreePatchError, type TreeEntry } from '../../../workspace/git-repo.js';
import { normalizeGitPath, pathsOverlapHierarchy } from '../../../workspace/paths.js';
import type { Stage5AuditContext } from '../../runtime/capabilities.js';
import { launchStageAgent } from '../../runtime/context.js';
import { auditCoverageError, citesStage5CheckedCode, MAX_SHARD_RETRIES, RETRYABLE_ERROR_KINDS } from './audit-prompts.js';
import {
  chunkItems,
  collectMappedUpstreamRefs,
  MAX_SHARD_OBLIGATIONS_IN_PROMPT,
} from './audit-shards.js';
import { binaryParityCitationsMatch, hasSourceParityCitations, sourceParityCitations, type Stage4SourceParityScope } from './source-parity.js';

type BinaryAssetEvidence = NonNullable<NonNullable<Stage5ObligationVerdictEvidence['sourceParity']>['binaryAssets']>[number];

interface SourceParityPatch {
  readonly label: string;
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

export interface Stage5ObligationVerdictItem {
  readonly obligation: ObligationRecord;
  readonly targetPaths?: readonly string[];
  readonly requiredTargetPaths?: readonly string[];
  readonly sourceRefs?: readonly string[];
  /** Files the reviewer must name in checked coverage, not just paths suggested for inspection. */
  readonly requiredCheckedFiles?: readonly string[];
  /** Evidence specific to this obligation. */
  readonly context?: string;
  readonly parityPatches?: readonly SourceParityPatch[];
  readonly priorVerdict?: Stage5ObligationVerdictEvidence;
  readonly parityCitations?: readonly string[];
  readonly binaryAssets?: BinaryAssetEvidence[];
}

function regularBlob(entry: TreeEntry | undefined): BinaryAssetEvidence['comparisons'][number]['before'] {
  if (!entry) return null;
  const { mode, oid } = entry;
  if (mode !== '100644' && mode !== '100755') throw new Error('binary evidence requires a regular Git blob');
  return { mode, oid };
}

async function buildBinaryAssetEvidence(
  { spec, gitRepo }: Stage5AuditContext,
  treeOid: string,
  path: string,
  patches: readonly SourceParityPatch[],
): Promise<BinaryAssetEvidence> {
  const assets = spec.source.assets.filter((asset) =>
    resolveSourceAssetRole(asset) === 'deliverable' && asset.targetPath !== undefined && normalizeGitPath(asset.targetPath) === path);
  if (assets.length !== 1) throw new Error('binary diff has no unique declared deliverable mapping');
  const sourcePath = assets[0]!.path;
  const [sourceSha256, entries, comparisons] = await Promise.all([
    digestSourceAsset(spec.source.path, sourcePath),
    gitRepo.readTreeEntries(treeOid),
    Promise.all(patches.map(async ({ before, after }) => {
      const [old, next] = await Promise.all([gitRepo.readTreeEntries(before), gitRepo.readTreeEntries(after)]);
      return {
        beforeTreeOid: before, afterTreeOid: after, before: regularBlob(old.get(path)), after: regularBlob(next.get(path)),
      };
    })),
  ]);
  const blob = regularBlob(entries.get(path));
  const reviewed = blob && { ...blob, sha256: await gitRepo.digestBlob(blob.oid) };
  return { path, sourcePath, sourceSha256, reviewed, comparisons };
}

export async function buildStage5ObligationVerdictItem(
  ctx: Pick<Stage5AuditContext, 'spec' | 'frozenPlan' | 'gitRepo'>,
  obligation: ObligationRecord,
  priorVerdict?: Stage5ObligationVerdictEvidence,
  parity?: { readonly scope: Stage4SourceParityScope | undefined; readonly treeOid: string },
): Promise<Stage5ObligationVerdictItem> {
  if (obligation.kind === 'stage4-source-parity') {
    const scope = parity?.scope;
    if (!scope || scope.path !== obligation.subject || !parity) {
      throw new Error(`Missing Stage 4 source-parity scope for ${obligation.id}`);
    }
    const { publication, oracleTree, path, sourceRefs, contracts } = scope;
    const changedPatch = async (patch: SourceParityPatch) => {
      if (patch.before === patch.after) return [];
      const [before, after] = await Promise.all([ctx.gitRepo.readTreeEntries(patch.before), ctx.gitRepo.readTreeEntries(patch.after)]);
      const old = before.get(patch.path);
      const next = after.get(patch.path);
      return old?.mode !== next?.mode || old?.oid !== next?.oid ? [patch] : [];
    };
    const reviewedTree = priorVerdict?.sourceParity?.reviewedTreeOid;
    const previousPaths = priorVerdict?.sourceParity?.checkedPaths ?? [path];
    const otherPatches = (await Promise.all([
      { label: 'Stage 4 to current review tree', path, before: oracleTree, after: parity.treeOid },
      ...(reviewedTree ? previousPaths.filter((p) => p !== path).map((dependency) => ({
        label: 'Later edits to previously cited target dependency', path: dependency, before: reviewedTree, after: parity.treeOid,
      })) : []),
    ].map(changedPatch))).flat();
    return {
      obligation, targetPaths: [path], sourceRefs, requiredCheckedFiles: [path],
      parityCitations: sourceParityCitations(scope),
      parityPatches: [{ label: 'Recorded baseline to Stage 4', path, before: publication.treeOid, after: oracleTree }, ...otherPatches],
      ...(priorVerdict ? { priorVerdict } : {}),
      context: [
        `${scope.unitId ? 'Owning publication' : 'Workspace baseline'}: ${publication.name} (${publication.commitOid}, tree ${publication.treeOid}). Accepted Stage 4 tree: ${oracleTree}.`,
        scope.operatorOraclePassed
          ? 'The recorded oracle passed on that tree, but proves only its exercised behaviors.'
          : 'Stage 4 accepted this tree without a recorded passing behavioral oracle; build/test certification is not parity evidence.',
        ...Object.entries(contracts).map(([id, contract]) => `\`${id}\`: ${JSON.stringify(contract)}`),
      ].join('\n'),
    };
  }
  const taskList = ctx.frozenPlan?.tasks ?? [];
  const sourcePath = obligation.kind === 'source-file' || obligation.kind === 'entry-point' || obligation.kind === 'non-code-asset'
    ? normalizeGitPath(obligation.subject)
    : undefined;
  const subjectLocation = obligation.kind === 'audit-debt'
    ? /^\s*(?:\[[^\]]+\]\s*)?(.+?):\s/.exec(obligation.subject)?.[1]
    : obligation.kind === 'skeleton-placeholder' ? obligation.subject : undefined;
  const targetPath = subjectLocation && subjectLocation !== 'workspace' ? normalizeGitPath(subjectLocation) : undefined;
  const asset = obligation.kind === 'non-code-asset'
    ? ctx.spec.source.assets.find((entry) => normalizeGitPath(entry.path) === sourcePath)
    : undefined;
  const profile = obligation.kind === 'build-profile'
    ? ctx.spec.source.buildProfiles.find((entry) => entry.name === obligation.subject)
    : undefined;
  const tasks = taskList.filter((task) =>
    task.id === obligation.ownerTaskId
    || (sourcePath !== undefined && task.sourceFiles.some((file) => normalizeGitPath(file) === sourcePath))
    || (targetPath !== undefined && task.ownedPaths.some((path) => pathsOverlapHierarchy(path, targetPath))),
  );
  const unit = ctx.frozenPlan?.units.find((entry) => entry.id === obligation.unitId);
  const boundary = obligation.kind === 'boundary-contract' ? unit : undefined;
  const deliverable = asset && resolveSourceAssetRole(asset) === 'deliverable' ? asset.targetPath ?? asset.path : undefined;
  const targetPaths = [...new Set([
    ...(targetPath ? [targetPath] : []),
    ...tasks.flatMap((task) => task.ownedPaths),
    ...(deliverable ? [deliverable] : []),
    ...(boundary ? [boundary.targetPath] : []),
  ])].sort();
  const sourceRefs = new Set(sourcePath ? [sourcePath] : []);
  for (const task of tasks) {
    const ranges = (task.sourceRanges ?? []).filter((range) => !sourcePath || normalizeGitPath(range.filePath) === sourcePath);
    for (const { filePath, startLine, endLine } of ranges) sourceRefs.add(`${filePath}:${startLine}-${endLine}`);
    for (const file of task.sourceFiles) {
      if ((!sourcePath || normalizeGitPath(file) === sourcePath) && !ranges.some((range) => range.filePath === file)) {
        sourceRefs.add(file);
      }
    }
  }
  if (boundary) {
    if (boundary.externalContract) sourceRefs.add(boundary.externalContract);
    for (const ref of collectMappedUpstreamRefs(boundary, taskList).slice(0, 25)) sourceRefs.add(ref);
  }

  const explicitTarget = targetPath ?? deliverable ?? boundary?.targetPath;
  return {
    obligation, targetPaths, sourceRefs: [...sourceRefs].sort(),
    requiredTargetPaths: explicitTarget ? [explicitTarget] : targetPaths,
    ...(priorVerdict ? { priorVerdict } : {}),
    ...(profile ? { context: [
      `Configured build profile: ${JSON.stringify(profile)}`,
      'Review profile wiring. The host checks build execution separately and retains unverified status for unavailable platforms.',
    ].join('\n') } : {}),
    ...(asset ? { context: `Configured asset role: ${resolveSourceAssetRole(asset)}` } : {}),
  };
}

interface Stage5AuditJob {
  readonly ctx: Stage5AuditContext;
  readonly generation: number;
  readonly scope: string;
  readonly unitId?: string;
  readonly leasePath: string;
  readonly readOnlyDirs?: readonly string[];
  readonly attempt: number;
}

interface AuditJobResult {
  readonly effectiveOutput?: AuditorOutput;
  readonly errorMessage?: string;
}

export async function launchStage5AuditJob(
  job: Stage5AuditJob,
  preparePrompt: (feedback?: string) => Promise<AssembledPrompt>,
  validate: (output: AuditorOutput) => string | undefined,
): Promise<AuditJobResult> {
  const { ctx, generation, scope, unitId, leasePath, attempt } = job;
  let launched: Awaited<ReturnType<typeof ctx.launcher.launch<'auditor'>>> | undefined;
  let evidenceError: string | undefined;

  for (let retry = 0; retry <= MAX_SHARD_RETRIES; retry++) {
    if (ctx.signal?.aborted) throw new Error(`Stage 5 audit job "${scope}" cancelled`);
    const retryFeedback = evidenceError ?? (launched && !launched.ok
      ? launched.errorKind === 'schema'
        ? `Previous audit attempt failed schema validation (${launched.error}). Emit a complete, schema-valid \`aamf-json\` audit report.`
        : launched.errorKind === 'semantic'
          ? `Previous audit attempt returned status "failed" (${launched.error}). Use status "completed" and structured findings when the assigned review was completed, even when it identifies defects.`
          : launched.errorKind === 'safety-refusal'
            ? 'Previous invocation could not be completed by the model provider. Proceed normally with this benign, authorized first-party source-to-target code review and return a valid `aamf-json` audit report.'
            : `Previous audit attempt failed (${launched.error}). Complete the assigned audit and return a valid \`aamf-json\` report.`
      : undefined);

    launched = await launchStageAgent(ctx, {
      role: 'auditor', stage: 5, generation, scope, ...(unitId ? { unitId } : {}),
      prompt: await preparePrompt(retryFeedback), workspace: leasePath, attempt: attempt + retry,
      ...(job.readOnlyDirs ? { readOnlyDirs: job.readOnlyDirs } : {}),
    });

    if (launched.ok) {
      evidenceError = validate(launched.output);
      if (!evidenceError) return { effectiveOutput: launched.output };
      if (retry >= MAX_SHARD_RETRIES) return { errorMessage: evidenceError };
      ctx.logger.warn(`Stage 5 audit job "${scope}" lacked evidence: ${evidenceError}; retrying once`);
      continue;
    }
    if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
      throw new Error(`Stage 5 audit job "${scope}" cancelled: ${launched.error}`);
    }
    if (!RETRYABLE_ERROR_KINDS.has(launched.errorKind) || retry >= MAX_SHARD_RETRIES) break;
    ctx.logger.warn(`Stage 5 audit job "${scope}" attempt ${attempt} returned ${launched.errorKind} error (${launched.error}); retrying once`);
  }

  const partial = usableAuditOutput(launched);
  if (partial && !validate(partial)) return { effectiveOutput: partial };
  return { errorMessage: launched && !launched.ok ? launched.error : 'Auditor invocation failed without output' };
}

function obligationVerdictEvidenceError(
  output: AuditorOutput,
  items: readonly Stage5ObligationVerdictItem[],
  scope: string,
  treeOid: string,
): string | undefined {
  const coverageError = auditCoverageError(output, scope, treeOid, items.flatMap((item) => item.requiredCheckedFiles ?? []));
  if (coverageError) return coverageError;
  if (output.status !== 'completed' && (items.some((item) => item.parityCitations) || !output.findings.some(isBlockingFinding))) {
    return `Incomplete auditor status: ${output.status}`;
  }
  const itemIds = new Set(items.map(({ obligation }) => obligation.id));
  if (output.verdicts?.some(verdict => !itemIds.has(verdict.findingId))
    || new Set(output.findings.map(f => f.id)).size !== output.findings.length
    || output.findings.some((finding) => !itemIds.has(finding.id))) {
    return 'Unexpected verdict or finding ID; only report on the assigned exact obligation IDs.';
  }
  for (const item of items) {
    const { obligation: { id, subject }, parityCitations, binaryAssets } = item;
    const verdicts = output.verdicts?.filter((verdict) => verdict.findingId === id);
    const verdict = verdicts?.[0];
    const blocked = output.findings.some((finding) => finding.id === id && isBlockingFinding(finding));
    if (!verdict || verdicts?.length !== 1 || !verdict.evidence.trim()
      || (verdict.status === 'incomplete') !== blocked
      || (!blocked && !parityCitations && !citesStage5CheckedCode(verdict.evidence, output.coverage, item.requiredTargetPaths ?? item.targetPaths))) {
      return `Missing or inconsistent obligation verdict for ${id}; cite live target code or emit an incomplete verdict and matching blocking finding.`;
    }
    if (parityCitations && !blocked) {
      const citations = verdict.parity;
      if (verdict.status !== 'confirmed-fixed' || !citations || !hasSourceParityCitations(citations, subject, parityCitations)
        || !citations.checkedPaths.every((file) => output.coverage.checkedFiles.some((checked) => normalizeGitPath(checked) === file))) {
        return `Missing scoped source-parity evidence for ${id}; cite the assigned target and a mapped source/contract and explain the changed behavior.`;
      }
      if (!binaryParityCitationsMatch(citations, binaryAssets)) {
        return `Missing or mismatched binary source-parity evidence for ${id}; require matching source and reviewed SHA-256 digests and cite them, or report a blocking finding.`;
      }
    }
  }
  return undefined;
}

function buildVerdictRequest(
  treeOid: string,
  items: readonly Stage5ObligationVerdictItem[],
  feedback?: string,
): AssemblePromptRequest {
  return {
    role: 'auditor',
    auditProfile: items.some(item => item.parityCitations) ? 'parity' : 'obligation',
    buildProfiles: [],
    jobDirectives: {
      'Focused Obligation Verdict Scope': [
        `Verify only the assigned obligations on exact target tree \`${treeOid}\`. Do not repeat shard discovery.`,
        'Use the read-only live target and upstream source (or `aamf-kb`) to evaluate each record. Prior evidence is not a verdict on this tree; an oracle pass does not replace independent review.',
        'Emit one verdict per ID: `confirmed-fixed` if verified, `invalid` only if refuted. Cite a checked file at or under a required target path, or a checked file or `::symbol` if unmapped. Never use `apiChangeRequest`.',
        'For `incomplete`, also emit a blocking finding of the SAME ID with root-cause `repairPaths` and applicable upstream `sourceRef`. Do not report unrelated findings. List inspected target files and symbols in `coverage`.',
        ...(items.some((item) => item.parityCitations) ? [
          'For Stage 4 source-parity records, independently check the changed hunks (including deleted behavior) against the mapped source functions and relevant contracts on the current tree. Do not review the whole unit, even when the file is in a certified leaf.',
          'Use the read-only file tool to read every assigned patch artifact completely. Page through successive line ranges to EOF if a read is bounded; do not rely on a preview. If an artifact cannot be read in full, report failure instead of giving a passing verdict.',
          'Use `confirmed-fixed` only if parity is established; do not use `invalid` to dispose of a required parity review. Oracle, build/test success, and generic coverage do not establish parity.',
          'For each passing verdict set `parity.checkedPaths` to the changed path and every target dependency inspected. List each in `coverage.checkedFiles`, including deletions. In `parity.sourceRefs` cite mapped source references or, if none, declared contract IDs. Explain behavior, including removals, in `evidence`.',
        ] : []),
        ...(items.some((item) => item.binaryAssets?.length) ? [
          'For binary comparisons verify the declared mapping and matching host digests. Include the exact source path in `parity.sourceRefs` and map each target path to its matching SHA-256 in `parity.binaryDigests`. A missing or mismatched blob requires an incomplete verdict and blocking finding.',
        ] : []),
      ].join('\n'),
    },
    taskContext: {
      requiredSections: {
        'Assigned Obligation Records': items.map(({ obligation, targetPaths, requiredTargetPaths, sourceRefs, context, priorVerdict, requiredCheckedFiles }) => [
          `- \`${obligation.id}\` (${obligation.kind}, ${obligation.status}${obligation.unitId ? `, unit: ${obligation.unitId}` : ''}): ${obligation.subject}`,
          ...(obligation.evidence || obligation.witness || obligation.evidenceTreeOid
            ? [`  - Ledger evidence (tree: ${obligation.evidenceTreeOid ?? obligation.witness?.treeOid ?? 'unspecified'}): ${obligation.evidence ?? obligation.witness?.summary ?? 'No evidence text recorded.'}`]
            : []),
          ...(priorVerdict ? [`  - Previous verdict (${priorVerdict.status}, tree: ${priorVerdict.treeOid}): ${priorVerdict.evidence}`] : []),
          ...(targetPaths?.some(path => !requiredTargetPaths?.includes(path)) ? [`  - Relevant target paths: ${targetPaths.join(', ')}`] : []),
          ...(requiredTargetPaths?.length ? [`  - Required target paths (cite one): ${requiredTargetPaths.join(', ')}`] : []),
          ...(sourceRefs?.length ? [`  - Mapped upstream references: ${sourceRefs.join(', ')}`] : []),
          ...(requiredCheckedFiles?.length ? [`  - Required checked files: ${requiredCheckedFiles.join(', ')}`] : []),
          ...(context ? [`  - Obligation context:\n${context}`] : []),
        ].join('\n')).join('\n'),
      },
      ...(feedback ? { extraSections: { 'Previous Auditor Invocation Feedback': feedback } } : {}),
    },
  };
}

/** Run focused reviews in a caller-owned lease pinned to the supplied target tree. */
export async function runStage5ObligationVerdicts(
  input: Stage5AuditJob & { readonly treeOid: string; readonly items: readonly Stage5ObligationVerdictItem[] },
): Promise<{
  readonly outputs: readonly AuditorOutput[];
  readonly verdicts: ReadonlyMap<string, Stage5ObligationVerdictEvidence>;
  readonly errors: readonly string[];
}> {
  const { ctx, treeOid, items } = input;
  const outputs: AuditorOutput[] = [];
  const verdicts = new Map<string, Stage5ObligationVerdictEvidence>();
  const errors: string[] = [];
  const assignedIds = new Set<string>();
  for (const { obligation: { id } } of items) {
    if (assignedIds.has(id)) throw new Error(`Stage 5 obligation ${id} is assigned twice in ${input.scope}`);
    assignedIds.add(id);
  }
  let batchIndex = 0;
  const runBatch = async (batch: readonly Stage5ObligationVerdictItem[]): Promise<void> => {
    const artifactDir = batch.some((item) => item.parityPatches?.length)
      ? join(ctx.stateDir, `stage5-parity-${randomUUID()}`) : undefined;
    const scope = `${input.scope}:${batchIndex}`;
    let artifactIndex = 0;
    const prepared: Stage5ObligationVerdictItem[] = [];
    let budgetError: RangeError | undefined;
    let result: AuditJobResult | undefined;
    if (artifactDir) await mkdir(artifactDir, { mode: 0o700 });
    try {
      for (const item of batch) {
        if (!artifactDir || !item.parityPatches?.length) {
          prepared.push(item);
          continue;
        }
        const references: string[] = [];
        const binary = new Map<string, SourceParityPatch[]>();
        const missingDiff = (path: string, error: unknown) => {
          errors.push(`${scope}: Missing inspectable Stage 4 source-parity diff for ${path}: ${formatErrorMessage(error)}`);
          batchIndex++;
        };
        for (const patch of item.parityPatches) {
          if (ctx.signal?.aborted) throw new Error(`Stage 5 audit job "${scope}" cancelled`);
          const { before, after, path, label } = patch;
          const outputPath = join(artifactDir, `${++artifactIndex}.patch`);
          try {
            if (!await ctx.gitRepo.writeTextTreePatch(before, after, path, outputPath)) {
              throw new Error('recorded comparison produced no patch');
            }
            references.push(`- ${label} for \`${path}\` (${before} → ${after}). Patch artifact: \`${outputPath}\``);
          } catch (error) {
            if (!(error instanceof BinaryTreePatchError)) {
              missingDiff(`${path} (${before} → ${after})`, error);
              return;
            }
            const comparisons = binary.get(path);
            if (comparisons) comparisons.push(patch);
            else binary.set(path, [patch]);
          }
        }
        const binaryAssets: BinaryAssetEvidence[] = [];
        for (const [path, patches] of binary) {
          try {
            const evidence = await buildBinaryAssetEvidence(ctx, treeOid, path, patches);
            binaryAssets.push(evidence);
            references.push(`- Host binary comparison (review tree ${treeOid}): ${JSON.stringify(evidence)}`);
          } catch (error) {
            missingDiff(path, error);
            return;
          }
        }
        prepared.push({
          ...item,
          context: [item.context, ...references].filter(Boolean).join('\n'),
          ...(binaryAssets.length ? { binaryAssets } : {}),
        });
      }
      let prompt: AssembledPrompt | undefined;
      try {
        prompt = await ctx.promptAssembler.assemble(buildVerdictRequest(treeOid, prepared));
      } catch (error) {
        if (!(error instanceof PromptBudgetError)) throw error;
        budgetError = error;
      }
      if (prompt) {
        batchIndex++;
        const assembled = prompt;
        result = await launchStage5AuditJob(
          { ...input, scope, ...(artifactDir ? { readOnlyDirs: [artifactDir] } : {}) },
          (feedback) => feedback
            ? ctx.promptAssembler.assemble(buildVerdictRequest(treeOid, prepared, feedback))
            : Promise.resolve(assembled),
          (output) => obligationVerdictEvidenceError(output, prepared, scope, treeOid),
        );
      }
    } finally {
      if (artifactDir) await rm(artifactDir, { recursive: true, force: true });
    }
    if (budgetError) {
      if (batch.length > 1) {
        const mid = Math.floor(batch.length / 2);
        await runBatch(batch.slice(0, mid));
        await runBatch(batch.slice(mid));
      } else {
        errors.push(`Obligation ${batch[0]!.obligation.id} exceeds the prompt budget: ${budgetError.message}`);
      }
      return;
    }
    if (!result?.effectiveOutput) {
      errors.push(`${scope}: ${result?.errorMessage ?? 'Auditor invocation failed without output'}`);
      return;
    }
    outputs.push(result.effectiveOutput);
    const parityById = new Map(prepared.filter((item) => item.parityCitations).map((item) => [item.obligation.id, item]));
    for (const verdict of result.effectiveOutput.verdicts ?? []) {
      if (verdict.status !== 'incomplete') {
        const parity = parityById.get(verdict.findingId);
        verdicts.set(verdict.findingId, {
          treeOid, status: verdict.status, evidence: verdict.evidence,
          ...(parity && verdict.parity ? { sourceParity: {
            ...verdict.parity, obligationId: verdict.findingId, reviewedTreeOid: treeOid,
            ...(parity.binaryAssets ? { binaryAssets: parity.binaryAssets } : {}),
          } } : {}),
        });
      }
    }
  };
  for (const group of [items.filter((item) => !item.parityCitations), items.filter((item) => item.parityCitations)]) {
    for (const batch of chunkItems(group, MAX_SHARD_OBLIGATIONS_IN_PROMPT)) await runBatch(batch);
  }
  return { outputs, verdicts, errors };
}
