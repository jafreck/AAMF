import { basename, dirname } from 'node:path';
import { launchStageAgent, runWithSpan } from '../../runtime/context.js';
import { usableAuditOutput } from '../../../agents/launcher.js';
import type { UnitAuditSweepContext, UnitTargetContext } from '../../runtime/capabilities.js';
import type { Stage3SchedulePriorities } from '../../../analysis/index.js';
import type { ApiChangeRequest, AuditorOutput } from '../../../agents/index.js';
import type { CompilationUnitSpec, FrozenPlan, GateFinding, GateResult } from '../../../spec/index.js';
import {
  GateRunner,
  auditAssignmentError,
  buildUnitAuditShards,
  filterCausalReauditFindings,
  partitionSinglePassUnitAuditFiles,
  reconcileAuditVerdicts,
  routeAuditFindings,
  type AuditFileInfo,
  type ChangedDiffInfo,
  type UnitAuditShard,
} from '../../../verification/index.js';
import { isBlockingFinding } from '../../../policy/repair.js';
import { CandidateWorkspace } from '../../../workspace/index.js';
import { effectiveRepairPaths, isPathInsidePrefix, matchPathToCompilationUnit } from '../../../workspace/paths.js';
import { workspaceTreeGuard } from '../../../verification/workspace/gates.js';
import { deferredAuditFileIdentity, deferredTaskAuditPaths } from './deferred-audit.js';
import { runStage3FanOut, type Stage3WorkerPool } from './ready-units.js';
import { buildUnitStructuralGuidance, candidateTextReadOptions, normPath } from './shared.js';

export const UNIT_AUDIT_RECALL_SAMPLE_RATE = 0.15;

export const NON_CODE_AUDIT_CATEGORIES: ReadonlySet<string> = new Set([
  'audit-error',
  'semantic-audit-incomplete-coverage',
  'semantic-audit-empty-coverage',
  'semantic-audit-not-checked',
]);

export type UnitAuditGateResultFormatter = (
  gateName: string,
  tier: 1 | 2 | 3,
  treeOid: string,
  durationMs: number,
  output: AuditorOutput,
) => GateResult;

export interface AuditSweepOptions {
  readonly stableShards?: readonly UnitAuditShard[];
  readonly frozenQueue?: readonly GateFinding[];
  /** Still-unresolved findings entering this re-audit round (defaults to `frozenQueue`). */
  readonly activeFindings?: readonly GateFinding[];
  readonly resolverChangedFiles?: ReadonlySet<string>;
  readonly resolverDiffInfo?: ChangedDiffInfo;
  readonly auditedFileBlobs?: Readonly<Record<string, string>>;
  /** Retry individual shards that fail with non-code auditor errors once before finalizing. */
  readonly retryFailedShardsOnce?: boolean;
  readonly workerPool: Stage3WorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
  readonly releaseSlot: () => void;
  readonly formatAuditResult: UnitAuditGateResultFormatter;
}

export interface AuditSweepResult {
  readonly shards: readonly UnitAuditShard[];
  readonly gateResults: readonly GateResult[];
  readonly inUnitBlockingFindings: readonly GateFinding[];
  readonly apiChangeRequests: readonly ApiChangeRequest[];
}

export async function collectUnitAuditFiles(
  ctx: UnitTargetContext,
  unit: CompilationUnitSpec,
  worktreePath: string,
  treeOid: string,
  units: readonly CompilationUnitSpec[],
): Promise<AuditFileInfo[]> {
  const candidate = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher, treeOid);
  const entries = await candidate.entries();
  const files: AuditFileInfo[] = [];
  for (const relPath of [...entries.keys()].sort()) {
    if (matchPathToCompilationUnit(relPath, units)?.id !== unit.id) continue;
    const base = basename(relPath);
    if (ctx.languagePack.manifestNames.includes(base)) continue;
    const text = await candidate.read(relPath, 'pure', candidateTextReadOptions(ctx, relPath));
    if (text !== undefined) files.push({ path: relPath, estimatedLines: text.split(/\r?\n/).length });
  }
  return files;
}

export async function runShardedUnitAuditSweep(
  ctx: UnitAuditSweepContext,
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
  ctx: UnitAuditSweepContext,
  plan: FrozenPlan,
  unit: CompilationUnitSpec,
  worktreePath: string,
  treeOid: string,
  attempt: number,
  options: AuditSweepOptions,
  auditSpanId: string,
): Promise<AuditSweepResult> {
  const generation = ctx.getGeneration();
  const auditFiles = await collectUnitAuditFiles(ctx, unit, worktreePath, treeOid, plan.units);
  const requiredDeferredPaths = deferredTaskAuditPaths(ctx, unit.id);
  const deferredTreeEntries = requiredDeferredPaths.size > 0 ? await ctx.gitRepo.readTreeEntries(treeOid) : undefined;
  if (deferredTreeEntries) {
    const assigned = new Set(auditFiles.map(file => file.path));
    for (const path of requiredDeferredPaths) {
      if (deferredTreeEntries.has(path) && !assigned.has(path)) {
        throw new Error(`Deferred task audit requires downstream coverage of "${path}" on ${treeOid}, but this file cannot be audited`);
      }
    }
  }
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
      auditedFileBlobs: Object.fromEntries(Object.entries(options.auditedFileBlobs)
        .filter(([path]) => !requiredDeferredPaths.has(path))),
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

  const baseShards: Array<Omit<UnitAuditShard, 'files'> & { files: string[] }> = options.stableShards
    ? options.stableShards.map((shard) => ({
        ...shard,
        files: [...shard.files.filter((path) => auditFiles.some((file) => file.path === path))],
      }))
    : filesForFullAudit.length > 0
      ? buildUnitAuditShards(filesForFullAudit).map((shard) => ({ ...shard, files: [...shard.files] }))
      : [];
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
  const deferredFilesFor = (shard: InternalShard) => shard.isSeamAudit ? []
    : shard.files.filter(path => requiredDeferredPaths.has(path));

  let shardsToRun = shards;
  if (isReaudit && shards.length > 1) {
    const hasUnscopedActive = activeReauditFindings.some((f) => !f.filePath);
    if (!hasUnscopedActive) {
      const relevant = [
        ...activeReauditFindings.map((f) => normPath(f.filePath!)),
        ...[...(options.resolverChangedFiles ?? [])].map(normPath),
      ];
      const matched = shards.filter((shard) =>
        deferredFilesFor(shard).length > 0 || shard.files.some((f) => {
          const nf = normPath(f);
          return relevant.some(
            (rel) => nf === rel || isPathInsidePrefix(nf, rel) || isPathInsidePrefix(rel, nf),
          );
        }),
      );
      if (matched.length > 0) shardsToRun = matched;
    }
  }

  if (shardsToRun.length > 1) {
    ctx.logger.info(`Stage 3 unit "${unit.id}" running ${shardsToRun.length} audit shard(s) concurrently`);
  } else if (isReaudit && shards.length > 1 && shardsToRun.length === 1) {
    ctx.logger.info(
      `Stage 3 unit "${unit.id}" re-auditing 1/${shards.length} affected shard (${shardsToRun[0]!.label})`,
    );
  }

  const assignments = new Map(shardsToRun.map(shard => {
    const assigned = activeReauditFindings.filter(finding => {
      if (finding.category === 'audit-error') return false;
      const paths = effectiveRepairPaths(finding);
      return shardsToRun.length === 1 || !paths.length || paths.some(path => shard.files.some(file => isPathInsidePrefix(file, path)));
    });
    const deferred = deferredFilesFor(shard);
    const repairPaths = assigned.flatMap(effectiveRepairPaths);
    const expectedCheckedFiles = shard.isSeamAudit ? [] : !isReaudit ? shard.files
      : shard.files.filter(file => deferred.includes(file) || options.resolverChangedFiles?.has(file)
        || repairPaths.some(path => isPathInsidePrefix(file, path)));
    return [shard, { assigned, deferred, expectedCheckedFiles }];
  }));

  const prepareShard = async (shard: InternalShard, shardAttempt: number, isShardRetry: boolean) => {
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
            `Inspect ONLY files inside \`${unit.targetPath}\`.`,
            isReaudit
              ? 'Re-audit the frozen finding queue F_0. Return one verdict per assigned ID. Cite the exact checked repair file in evidence. For a newly introduced regression, set `causedByChange` to the exact changed target `filePath` and, when available, the new-side changed `line`. Do not report unrelated observations.'
              : 'Sweep 1: inspect EVERY assigned shard file and list all of them in `coverage.checkedFiles`; report EVERY genuine critical/major defect in this shard together in one complete batch.',
          ].join('\n'),
      ...buildUnitStructuralGuidance(unit),
    };
    const { assigned, expectedCheckedFiles } = assignments.get(shard)!;
    const requiredSections: Record<string, string> = {};
    if (assigned.length) {
      requiredSections['Prior Unit Gate Audit Findings (Frozen Queue F_0)'] = assigned
        .map(f => `- ${JSON.stringify(f)}`)
        .join('\n');
    }
    if (expectedCheckedFiles.length) {
      requiredSections['Required Unit Coverage'] = [
        'Inspect these files on the pinned tree and list each in `coverage.checkedFiles`:',
        ...expectedCheckedFiles.map(path => `- \`${path}\``),
      ].join('\n');
    }
    if (isShardRetry) {
      extraSections['Audit Retry Context'] =
        'The previous read-only audit invocation for this shard failed with a transient runtime or provider error. Perform a standard defensive code-migration parity audit of the assigned shard files.';
    }

    const prompt = await ctx.promptAssembler.assemble({
      role: 'auditor',
      auditProfile: 'unit',
      unitId: unit.id,
      jobDirectives: { 'Unit Gate Scope': extraSections['Unit Gate Scope']! },
      taskContext: {
        requiredSections,
        targetFiles: expectedCheckedFiles.length ? expectedCheckedFiles : [unit.targetPath],
        obligations: openUnitObligations,
        extraSections: Object.fromEntries(Object.entries(extraSections).filter(([title]) => title !== 'Unit Gate Scope')),
      },
    });
    return { ...prepared, prompt };
  };

  type PreparedShard = Awaited<ReturnType<typeof prepareShard>>;

  const executePreparedShard = async (prepared: PreparedShard, signal: AbortSignal) => {
    const { shard, gateName, shardAttempt, isShardRetry, auditStart, prompt } = prepared;
    signal.throwIfAborted();
    if (!prompt) return evaluateShardOutcome({ shard, gateName, launched: undefined, durationMs: 0 });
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
      async () => {
        const recorded = await runRecordedGateExecution(ctx, generation, { stage: 3, kind: 'unit', id: unit.id, treeOid }, async () => {
          const assertTree = deferredFilesFor(shard).length > 0
            ? workspaceTreeGuard(ctx, { path: worktreePath }, treeOid) : undefined;
          await assertTree?.();
          signal.throwIfAborted();
          const launched = await launchStageAgent({ ...ctx, signal }, {
            role: 'auditor', stage: 3, generation, scope: gateName, prompt, workspace: worktreePath, unitId: unit.id, attempt: shardAttempt,
            subjectTree: treeOid,
          });
          await assertTree?.(gateName);
          const evaluated = await evaluateShardOutcome({ shard, gateName, launched, durationMs: Date.now() - auditStart });
          return { evaluated, passed: evaluated.gateResults.every(result => result.passed), results: evaluated.gateResults };
        });
        return { ...recorded.evaluated, gateResults: recorded.results };
      },
    );
  };

  const evaluateShardOutcome = async (outcome: {
    shard: InternalShard; gateName: string; launched?: Awaited<ReturnType<typeof launchStageAgent<'auditor'>>>; durationMs: number;
  }) => {
    const { shard, gateName, launched, durationMs } = outcome;
    const { assigned, deferred: assignedDeferredFiles, expectedCheckedFiles } = assignments.get(shard)!;
    const auditOutput = usableAuditOutput(launched);
    if (!auditOutput) {
      const errMessage = launched && !launched.ok ? launched.error : 'Audit shard cancelled';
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
      const retryable = launched && !launched.ok && !ctx.signal?.aborted
        && (launched.errorKind === 'schema' || launched.errorKind === 'semantic');
      return {
        gateResults: [failedResult] as readonly GateResult[],
        blockingFindings: (isReaudit && assigned.length > 0
          ? assigned
          : [errFinding]) as readonly GateFinding[],
        outOfUnitFindings: [] as ReturnType<typeof routeAuditFindings>['outOfUnitFindings'],
        apiChangeRequest: undefined as ApiChangeRequest | undefined,
        retryableNonCodeCategories: retryable ? ['audit-error'] : [],
      };
    }

    const rawResult = options.formatAuditResult(gateName, 2, treeOid, durationMs, auditOutput);
    const routed = routeAuditFindings(rawResult.findings, unit.targetPath, plan.units);

    let effectiveInUnit = routed.inUnitFindings;
    if (isReaudit) {
      const frozenIds = new Set(assigned.map(f => f.id));
      effectiveInUnit = filterCausalReauditFindings(
        routed.inUnitFindings,
        frozenIds,
        options.resolverChangedFiles ?? new Set<string>(),
        options.resolverDiffInfo,
      ).retainedFindings;
    }

    const effectiveFindings: GateFinding[] = isReaudit
      ? reconcileAuditVerdicts(assigned, effectiveInUnit, auditOutput)
      : [...effectiveInUnit];
    const assignmentError = auditAssignmentError(auditOutput, assigned);
    if (assignmentError) effectiveFindings.push({
      id: `${gateName}:error`, category: 'audit-error', severity: 'critical', message: assignmentError,
    });
    const checkedFiles = new Set(auditOutput.coverage.checkedFiles);
    const omittedDeferredFiles = assignedDeferredFiles.filter(file => !checkedFiles.has(file));
    const deferredCoverage = Object.fromEntries(assignedDeferredFiles.flatMap(file => {
      const entry = deferredTreeEntries?.get(file);
      return entry && checkedFiles.has(file) ? [[file, deferredAuditFileIdentity(entry)]] : [];
    }));
    if (omittedDeferredFiles.length > 0) {
      effectiveFindings.push({
        id: `positive-evidence:audit-incomplete-shard-coverage:${gateName}`,
        category: 'semantic-audit-incomplete-coverage',
        severity: 'critical',
        message: `Auditor did not report exact coverage for deferred task file(s): ${omittedDeferredFiles.join(', ')}`,
      });
    }
    if (!rawResult.passed && !auditOutput.apiChangeRequest && !rawResult.findings.length && !effectiveFindings.some(isBlockingFinding)) {
      effectiveFindings.push({
        id: `${gateName}:error`,
        category: 'audit-error',
        severity: 'critical',
        message: `Audit failed without a blocking finding: ${auditOutput.summary}`,
      });
    }
    const blockingInUnit = effectiveFindings.filter(isBlockingFinding);
    const enforced = await new GateRunner({ waivers: ctx.spec.policy.waivers }).runAll(treeOid, [
      {
        name: gateName,
        tier: 2,
        gateKind: 'semantic-audit',
        ...(expectedCheckedFiles.length ? { expectedCheckedFiles } : {}),
        run: async () => ({
          ...rawResult,
          passed: !auditOutput.apiChangeRequest && auditOutput.status === 'completed' && blockingInUnit.length === 0
            && !auditOutput.verdicts?.some(verdict => verdict.status === 'incomplete'),
          findings: [...effectiveFindings],
          ...(assignedDeferredFiles.length > 0 ? { evidence: {
            ...rawResult.evidence, deferredCoverage, deferredCoverageGeneration: generation,
          } } : {}),
        }),
      },
    ]);

    const enforcedBlocking = enforced.results.flatMap((r) => r.findings.filter(isBlockingFinding));
    if (
      isReaudit
      && enforced.passed
      && auditOutput.status === 'completed'
      && auditOutput.coverage.checkedFiles.length > 0
    ) {
      for (const finding of assigned) explicitlyClosed.add(finding.id);
      for (const finding of activeReauditFindings) {
        if (finding.category === 'audit-error' && finding.id.startsWith(`${gateName}:`)) explicitlyClosed.add(finding.id);
      }
    }
    const retryableNonCodeCategories =
      enforcedBlocking.length > 0 && enforcedBlocking.every((f) => NON_CODE_AUDIT_CATEGORIES.has(f.category))
        ? enforcedBlocking.map((f) => f.category)
        : [];

    return {
      gateResults: enforced.results,
      blockingFindings: enforcedBlocking,
      outOfUnitFindings: routed.outOfUnitFindings,
      apiChangeRequest: assignmentError ? undefined : auditOutput.apiChangeRequest,
      retryableNonCodeCategories,
    };
  };

  const runReaders = async (prepared: readonly PreparedShard[]) => {
    const results = await runStage3FanOut(
      prepared.map(({ shard }, index) => ({ key: `audit-${shard.shardIndex}`, payload: index })),
      (index, signal) => executePreparedShard(prepared[index]!, signal), {
        flowName: `Unit "${unit.id}" audit sweep ${attempt}`,
        signal: ctx.signal,
        admission: {
          workerPool: options.workerPool,
          getPriority: index => {
            const { shard, shardAttempt, isShardRetry } = prepared[index]!;
            // Yield the preparation slot inside Cadre's frontier batch, before
            // any reader acquires it. Releasing earlier wakes lower-priority waiters.
            if (!isShardRetry && index === 0) options.releaseSlot();
            return options.schedulePriorities.getUnitGatePriority(
              unit.id, `audit:${shardAttempt}:${shard.shardIndex}${isShardRetry ? ':retry' : ''}`,
            );
          },
        },
      },
    );
    return prepared.map(({ shard }, index) => ({ shard, evaluated: results.get(index)! }));
  };

  const preparedShards = await Promise.all(shardsToRun.map((shard) => prepareShard(shard, attempt, false)));
  const evaluatedShards = await runReaders(preparedShards);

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
      const retried = await runReaders(retriedPrepared);
      for (let i = 0; i < failedIndices.length; i++) {
        evaluatedShards[failedIndices[i]!] = retried[i]!;
      }
    }
  }

  ctx.obligationLedger.edit(generation, draft => {
    for (const { evaluated } of evaluatedShards) {
      for (const outFinding of evaluated.outOfUnitFindings) {
        if (outFinding.finding.severity === 'minor') continue;
        const scope = outFinding.target === 'owning-unit' ? `owning-unit:${outFinding.owningUnitId}` : 'workspace';
        const obId = `routed-audit:${scope}:${outFinding.finding.id}`;
        if (!draft.get(obId)) {
          draft.seed([{
            id: obId,
            kind: 'audit-debt',
            subject: `${outFinding.finding.filePath ?? 'workspace'}: ${outFinding.finding.message}`,
            targetPath: outFinding.finding.filePath,
            ...(outFinding.owningUnitId ? { unitId: outFinding.owningUnitId } : {}),
          }]);
        }
      }
    }
  });
  for (const { evaluated } of evaluatedShards) {
    if (evaluated.apiChangeRequest) apiChangeRequests.push(evaluated.apiChangeRequest);

    gateResults.push(...evaluated.gateResults);
    for (const f of evaluated.blockingFindings) {
      if (!rawInUnitFindings.some((x) => x.id === f.id)) rawInUnitFindings.push(f);
    }
  }

  if (isReaudit) {
    for (const finding of activeReauditFindings) {
      if (!explicitlyClosed.has(finding.id) && !rawInUnitFindings.some((f) => f.id === finding.id)) {
        rawInUnitFindings.push(finding);
      }
    }
  }
  return { gateResults, inUnitBlockingFindings: rawInUnitFindings, apiChangeRequests, shards: baseShards };
}
import { runRecordedGateExecution } from '../../../verification/workspace/ledger.js';
