import { rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { PipelineContext } from '../../runtime/context.js';
import type { ApiEvolutionBudget, ApiEvolutionCoordinator } from '../../units/api-evolution.js';
import { applyTemporaryUnitWiring } from '../../units/wiring.js';
import {
  STAGE3_MAX_DYNAMIC_BYTES,
  type ApiChangeRequest,
  type DiagnosticPack as PromptDiagnosticPack,
  type SourceSnippet,
  type TaskContextPacket,
} from '../../../agents/index.js';
import { normalizeSourcePath, sliceTaskContext } from '../../../analysis/index.js';
import type { DeclarativeWiringOptions } from '../../../languages/wiring.js';
import type {
  AuthoredDelta,
  CompilationUnitSpec,
  DeclarativeWiringDelta,
  FrozenPlan,
  GateFinding,
  GateResult,
  TaskSpec,
  TreeOid,
} from '../../../spec/index.js';
import { isBlockingFinding } from '../../../verification/index.js';
import { isPathInsidePrefix } from '../../../workspace/paths.js';
import { ensureDir } from '../../../util/fs.js';
import { formatErrorMessage, requireWorkspaceRestore } from '../../../util/error-policy.js';
import {
  buildUnitStructuralGuidance,
  GENERIC_INDEX_BASENAMES,
  normPath,
  readTargetApiSignaturesForPrefixes,
} from './shared.js';

export class StepBDrainStopError extends Error {
  constructor() {
    super('Step B sibling leaf stopped during unit drain');
    this.name = 'StepBDrainStopError';
  }
}

export interface RunTaskOnBranchInput {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly unit: CompilationUnitSpec;
  readonly task: TaskSpec;
  readonly worktreePath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cacheDir?: string;
  readonly allowedWritePaths: readonly string[];
  readonly checkpointTreeOid: string;
  readonly apiEvolution: ApiEvolutionCoordinator;
  readonly apiBudget: ApiEvolutionBudget;
  readonly onUnitRebased?: (activeTreeOid: string) => Promise<{ readonly rebasedTreeOid: string }>;
  readonly onLocalSpineEvolution?: (
    req: ApiChangeRequest,
    attempt: number,
  ) => Promise<{
    readonly merged: boolean;
    readonly rebasedTreeOid?: string;
    readonly changelogDiff?: string;
    readonly error?: string;
  }>;
  readonly extraTaskSections?: Readonly<Record<string, string>>;
  readonly workspacePackageNames: readonly string[];
  /** Live getter for Step B prior leaf wiring deltas. */
  readonly getPriorLeafWiringDeltas?: () => readonly DeclarativeWiringDelta[];
  readonly onBaselineRepair?: (key: string, result: GateResult, paths: readonly string[]) => Promise<string | undefined>;
  /** Optional cooperative drain check for Wide-Unit Step B sibling leaves. */
  readonly shouldStop?: () => boolean;
  /** Optional already-materialized rebased tree for Step B leaf re-adaptation. */
  readonly initialMaterialized?: {
    readonly treeOid: string;
    readonly files: readonly string[];
    readonly diagnosticPack: PromptDiagnosticPack;
  };
}

export interface RunTaskOnBranchResult {
  readonly treeOid: TreeOid;
  readonly baseTreeOid: TreeOid;
  readonly authoredDelta: AuthoredDelta;
  readonly attempts: number;
  readonly audited: boolean;
  readonly dischargedObligationIds: readonly string[];
  readonly wiringDelta?: DeclarativeWiringDelta;
  readonly auditedFileBlobs?: Readonly<Record<string, string>>;
  readonly deferredParallelTestRaceNote?: string;
}

export interface TaskAttemptState {
  checkpointTreeOid: string;
  lastValidAttemptTreeOid?: string;
  lastAuditedTreeOid?: string;
  frozenTaskAuditQueue?: GateFinding[];
  diagnosticPack?: PromptDiagnosticPack;
  lastError: string;
  nonSemanticRetriesUsed: number;
  lastFailureWasLocalized: boolean;
  taskAuditFailures: number;
  totalTaskAudits: number;
  effectiveMaxAttempts: number;
  readonly priorAttemptFiles: string[];
}

const TaskRetryCheckpointSchema = z.object({
  attempt: z.number().int().positive(),
  effectiveMaxAttempts: z.number().int().positive(),
  nonSemanticRetriesUsed: z.number().int().nonnegative(),
  lastFailureWasLocalized: z.boolean(),
  taskAuditFailures: z.number().int().nonnegative(),
  totalTaskAudits: z.number().int().nonnegative(),
});

export function taskRetryCheckpoint(state: TaskAttemptState, attempt: number): z.infer<typeof TaskRetryCheckpointSchema> {
  const { effectiveMaxAttempts, nonSemanticRetriesUsed, lastFailureWasLocalized, taskAuditFailures, totalTaskAudits } = state;
  return { attempt, effectiveMaxAttempts, nonSemanticRetriesUsed, lastFailureWasLocalized, taskAuditFailures, totalTaskAudits };
}

export interface TaskSourceContext {
  readonly sourceFiles: readonly SourceSnippet[];
  readonly sourceCoverage: NonNullable<TaskContextPacket['sourceCoverage']>;
  readonly symbolSignatures: readonly string[];
  readonly ownsFullUnit: boolean;
  readonly baseExtraSections: Readonly<Record<string, string>>;
}

export interface PreLaunchWiringHandle {
  readonly preWireTreeOid: string;
  readonly preLaunchWiredTreeOid: string;
  readonly preWireRestores: ReadonlyMap<
    string,
    { readonly preLaunchOid: string | undefined; readonly restoreOid: string | undefined }
  >;
}

export function isUnmergedLeafSelfReference(
  req: ApiChangeRequest,
  allowedWritePaths: readonly string[],
): string | undefined {
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const rawPath of allowedWritePaths) {
    const np = normPath(rawPath);
    const file = basename(np);
    const stem = file.slice(0, file.length - extname(file).length);
    if (!file || !stem) continue;

    const pathRe = new RegExp(`(?:^|[^A-Za-z0-9_./-])${esc(np)}(?:$|[^A-Za-z0-9_./-])`);
    if (pathRe.test(req.proposedApi)) {
      return `Step B local spine request referenced the requesting leaf's own unmerged file "${np}" in proposedApi. Leaf files do not exist in the spine checkout yet; final leaf-to-spine wiring happens in Step C.`;
    }
    const directionalWireFileRe = new RegExp(
      `\\b(?:wire|wiring|import|re-?export|register|include|declare)\\b[^\\n]{0,40}${esc(np)}(?:$|[^A-Za-z0-9_./-])`,
      'i',
    );
    if (directionalWireFileRe.test(req.reason)) {
      return `Step B local spine request asked the spine to wire/import the requesting leaf's own unmerged file "${np}". Leaf files do not exist in the spine checkout yet; final leaf-to-spine wiring happens in Step C.`;
    }
    if (!GENERIC_INDEX_BASENAMES.has(file) && stem.length >= 2) {
      const codeImportRe = new RegExp(
        `(?:\\bmod\\s+${esc(stem)}\\b|\\buse\\s+(?:crate|self|super)::${esc(stem)}(?:::|\\b)|\\bimport\\b[^\\n]{0,40}['"\`][^'"\`]*\\b${esc(stem)}(?:\\.[A-Za-z]+)?['"\`])`,
      );
      if (codeImportRe.test(req.proposedApi) || codeImportRe.test(req.reason)) {
        return `Step B local spine request asked the spine to import/wire the requesting leaf's own unmerged module "${stem}" ("${np}"). Keep spine requests strictly limited to shared spine types, traits, helpers, or visibility.`;
      }
      if (file.includes('.')) {
        const directionalWireBaseRe = new RegExp(
          `\\b(?:wire|wiring|import|re-?export|register|include|declare)\\b[^\\n]{0,40}(?:^|[^A-Za-z0-9_./-])${esc(file)}(?:$|[^A-Za-z0-9_./-])`,
          'i',
        );
        if (directionalWireBaseRe.test(req.reason)) {
          return `Step B local spine request asked the spine to wire/import the requesting leaf's own unmerged file "${np}". Leaf files do not exist in the spine checkout yet; final leaf-to-spine wiring happens in Step C.`;
        }
      }
    }
  }
  return undefined;
}

export async function hydratePersistedFailedAttempt(
  input: RunTaskOnBranchInput,
  generation: number,
  state: TaskAttemptState,
): Promise<number> {
  const { ctx, task, worktreePath, allowedWritePaths } = input;
  const latestAttempt = input.initialMaterialized
    ? undefined
    : ctx.ledger.getLatestAttempt(task.id, generation);
  if (!latestAttempt || latestAttempt.status !== 'failed') {
    return 1;
  }

  const diag = latestAttempt.diagnostic;
  const savedRetry = diag?.['taskRetryCheckpoint'];
  const retry = savedRetry !== undefined ? TaskRetryCheckpointSchema.parse(savedRetry) : undefined;

  try {
    let hydratedTreeOid: string | undefined;
    if (latestAttempt.authoredTree) {
      const [treeEntries, diffs] = await Promise.all([
        ctx.gitRepo.readTreeEntries(latestAttempt.authoredTree),
        ctx.gitRepo.diffTrees(state.checkpointTreeOid, latestAttempt.authoredTree),
      ]);
      for (const diff of diffs) {
        if (!allowedWritePaths.some((p) => isPathInsidePrefix(diff.path, p))) continue;
        const absPath = join(worktreePath, diff.path);
        if (diff.status === 'D') {
          await rm(absPath, { force: true });
          continue;
        }
        const entry = treeEntries.get(diff.path);
        if (!entry) {
          throw new Error(`Persisted attempt tree is missing changed path "${diff.path}"`);
        }
        await ensureDir(dirname(absPath));
        await writeFile(absPath, await ctx.gitRepo.readBlob(entry.oid), 'utf-8');
        state.priorAttemptFiles.push(diff.path);
      }
      hydratedTreeOid = await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher);
      state.lastValidAttemptTreeOid = hydratedTreeOid;
    }

    const reason =
      typeof diag?.['reason'] === 'string' && diag['reason'].length > 0
        ? diag['reason']
        : 'Resumed from persisted failed attempt';
    const commandOutput =
      typeof diag?.['commandOutput'] === 'string' && diag['commandOutput'].length > 0
        ? diag['commandOutput']
        : undefined;
    const rawFindings = Array.isArray(diag?.['findings'])
      ? (diag['findings'] as GateFinding[]).filter(
          (f): f is GateFinding =>
            typeof f === 'object' && f !== null && typeof f.id === 'string' && typeof f.message === 'string',
        )
      : [];
    const rawFrozen = Array.isArray(diag?.['frozenTaskAuditQueue'])
      ? (diag['frozenTaskAuditQueue'] as GateFinding[]).filter(
          (f): f is GateFinding =>
            typeof f === 'object' && f !== null && typeof f.id === 'string' && typeof f.message === 'string',
        )
      : [];
    if (rawFrozen.length > 0) {
      state.frozenTaskAuditQueue = rawFrozen;
      if (hydratedTreeOid) state.lastAuditedTreeOid = hydratedTreeOid;
    } else if (reason.includes(`task-audit:${task.id}`) && rawFindings.length > 0) {
      const blocking = rawFindings.filter(isBlockingFinding);
      state.frozenTaskAuditQueue = blocking.length > 0 ? blocking : rawFindings;
      if (hydratedTreeOid) state.lastAuditedTreeOid = hydratedTreeOid;
    }
    state.diagnosticPack = {
      attempt: retry?.attempt ?? 1,
      reason,
      ...(commandOutput !== undefined ? { commandOutput } : {}),
      ...(rawFindings.length > 0 ? { findings: rawFindings } : {}),
    };
    ctx.logger.info(
      `Resuming task "${task.id}" from persisted failed attempt`
      + (latestAttempt.authoredTree ? ` tree (${latestAttempt.authoredTree.slice(0, 12)})` : '')
      + (state.frozenTaskAuditQueue ? ` with ${state.frozenTaskAuditQueue.length} frozen task-audit finding(s)` : ''),
    );
    state.taskAuditFailures = Math.max(retry?.taskAuditFailures ?? 0, state.frozenTaskAuditQueue ? 1 : 0);
    state.totalTaskAudits = Math.max(retry?.totalTaskAudits ?? 0, state.taskAuditFailures);
    if (retry && retry.attempt < retry.effectiveMaxAttempts) {
      state.effectiveMaxAttempts = retry.effectiveMaxAttempts;
      state.nonSemanticRetriesUsed = retry.nonSemanticRetriesUsed;
      state.lastFailureWasLocalized = retry.lastFailureWasLocalized;
      return retry.attempt + 1;
    }
    return 1;
  } catch (hydrationErr) {
    state.priorAttemptFiles.length = 0;
    state.lastValidAttemptTreeOid = undefined;
    state.lastAuditedTreeOid = undefined;
    state.frozenTaskAuditQueue = undefined;
    ctx.logger.warn(
      `Failed to hydrate persisted attempt tree for task "${task.id}"; restoring checkpoint: ${formatErrorMessage(hydrationErr)}`,
    );
    await requireWorkspaceRestore(
      `task ${task.id} checkpoint restore after hydration error`,
      () => ctx.gitRepo.materializeTreeToDir(state.checkpointTreeOid, worktreePath),
      { worktreePath, originalError: hydrationErr, logger: ctx.logger },
    );
    return 1;
  }
}

export function prepareTaskSourceContext(input: RunTaskOnBranchInput): TaskSourceContext {
  const { ctx, unit, task, allowedWritePaths } = input;
  const operatorGuidance = ctx.taskGuidanceOverrides?.[task.id];
  const sliced = ctx.sourceIndex
    ? sliceTaskContext(task, ctx.sourceIndex.graph, {
        sourceRoot: ctx.spec.source.path,
        spec: ctx.spec,
        includeNeighborSignatures: false,
        assignedInlineBytes: ctx.spec.pipeline.assignedSourceInlineBytes,
        assignedChunkLines: ctx.spec.pipeline.assignedSourceChunkLines,
      })
    : undefined;
  const sourceFiles = (sliced?.sourceSpans ?? [])
    .filter((sp) => sp.snippet !== undefined)
    .map((sp) => ({ filePath: sp.filePath, startLine: sp.startLine, endLine: sp.endLine, content: sp.snippet! }));
  const sourceCoverage = sliced?.assignedSourceCoverage.map((s) => ({
    ...s,
    chunks: sliced.sourceSpans.find(
      (sp) => sp.filePath === s.filePath && sp.startLine === s.startLine && sp.endLine === s.endLine,
    )?.chunks,
  })) ?? task.sourceFiles.map((filePath) => {
    const range = task.sourceRanges?.find((r) => normalizeSourcePath(r.filePath) === normalizeSourcePath(filePath));
    return { filePath, startLine: range?.startLine ?? 1, endLine: range?.endLine ?? 1, status: 'unavailable' as const };
  });
  const symbolSignatures = [
    ...(sliced?.sourceSpans.flatMap((sp) => sp.signatures) ?? []),
    ...(sliced?.oneHopCallees.filter((c) => c.signature).map((c) => `${c.sourceFile}:${c.line} ${c.symbolName}: ${c.signature}`) ?? []),
    ...(sliced?.referencedTypes.filter((t) => t.signature).map((t) => `${t.sourceFile}:${t.line} ${t.symbolName}: ${t.signature}`) ?? []),
  ];

  const ownsFullUnit = allowedWritePaths.some((p) => normPath(p) === normPath(unit.targetPath));
  const baseExtraSections: Record<string, string> = {
    'Writable Unit Ownership': `You own \`${allowedWritePaths.join('`, `')}\` on unit \`${unit.id}\`'s branch. Keep all edits strictly inside those paths (never edit upstream/sibling units or root workspace manifests).`,
    ...buildUnitStructuralGuidance(unit),
  };
  if (!ownsFullUnit) {
    baseExtraSections['Wide-Unit Leaf Wiring Policy'] = [
      'You are executing as a parallel Wide-Unit Step B leaf with scoped file ownership.',
      '- Your owned leaf module(s) and already-merged sibling modules are already temporarily wired in this worktree so you can run the unit\'s build, test, and lint commands directly before finishing.',
      '- Do NOT edit or format root barrel or manifest files outside your `allowedWritePaths` (the host strips temporary wiring automatically before committing your leaf delta; editing unowned files triggers a path-violation rejection).',
      '- Import sibling modules inside this unit directly by module path (do not rely on root barrel re-exports).',
      '- Do NOT emit `wiringDelta.exports` — public root barrel exports are curated exclusively in Step A (JIT spine) and Step C (final integration).',
      '- Emit `wiringDelta.manifestDeps` only if your leaf needs a new policy-compliant manifest dependency.',
      `- If a shared spine type, interface/trait, method, field, or package-internal visibility inside this unit is missing or private, emit \`apiChangeRequest\` with \`targetUnit: "${unit.id}"\` rather than editing files outside your \`ownedPaths\`.`,
      '- Scope any local spine `apiChangeRequest` strictly to shared spine types, interfaces, helpers, or visibility — NEVER ask the spine to import, register, or wire your own unmerged leaf files (your files do not exist in the spine checkout yet; final leaf-to-spine wiring happens automatically in Step C after all leaves merge).',
      `- If the unit root enforces a source-level dead-code-as-error pragma/attribute that rejects unwired unit-internal Step B handlers before Step C integration, emit a local spine \`apiChangeRequest\` (\`targetUnit: "${unit.id}"\`) to defer that dead-code pragma until Step C (or expose Step-C-wired entrypoints at unit-public visibility until Step C tightens them); the host Unit Gate lint enforces strict dead-code checks after Step C.`,
    ].join('\n');
  }
  if (sliced?.outOfLineDeclarations?.length) {
    baseExtraSections['Out-of-Line Declarations (SCIP Definition Provenance)'] = [
      'Preserve the target declaration/export without duplicating bodies owned by another task.',
      ...sliced.outOfLineDeclarations.map(
        (d) => `- \`${d.symbolName}\`: declared in \`${d.declarationFile}\`, defined in \`${d.definitionFile}\`.`,
      ),
    ].join('\n');
  }
  if (operatorGuidance) {
    baseExtraSections['Operator Retry Guidance'] = operatorGuidance;
  }
  if (task.deferredCycleDeps && task.deferredCycleDeps.length > 0) {
    baseExtraSections['Deferred Intra-Unit Cycle Seams'] = [
      `This task participates in an intra-unit call cycle with peer task(s): ${task.deferredCycleDeps.join(', ')}.`,
      'Author minimal compiling local stubs inside your unit branch for not-yet-implemented peer functions; the peer task discharges them before unit certification.',
    ].join('\n');
  }
  if (input.extraTaskSections) {
    Object.assign(baseExtraSections, input.extraTaskSections);
  }

  return { sourceFiles, sourceCoverage, symbolSignatures, ownsFullUnit, baseExtraSections };
}

export async function assembleImplementerPrompt(
  input: RunTaskOnBranchInput,
  sourceCtx: TaskSourceContext,
  state: TaskAttemptState,
): Promise<ReturnType<PipelineContext['promptAssembler']['assemble']>> {
  const { ctx, unit, task, allowedWritePaths } = input;
  const attemptExtraSections: Record<string, string> = { ...sourceCtx.baseExtraSections };
  if (state.priorAttemptFiles.length > 0) {
    attemptExtraSections['Prior Attempt Materialized'] =
      `Your previous failed attempt's files (${state.priorAttemptFiles.join(', ')}) are already materialized in the worktree. Edit them directly in-place to resolve the DiagnosticPack findings instead of rewriting from scratch.`;
  }
  let unitInternalSigs: string | undefined;
  try {
    unitInternalSigs = await readTargetApiSignaturesForPrefixes(
      ctx,
      state.checkpointTreeOid,
      [unit.targetPath],
      {
        maxBytes: 12 * 1024,
        includePackageInternal: true,
        ...(!sourceCtx.ownsFullUnit ? { excludePrefixes: allowedWritePaths } : {}),
      },
    );
  } catch (sigErr) {
    ctx.logger.debug(
      `Optional unit internal API signature extraction failed for task "${task.id}": ${formatErrorMessage(sigErr)}`,
    );
  }
  if (unitInternalSigs) {
    attemptExtraSections['Live Compiled Unit Spine & Sibling APIs'] = unitInternalSigs;
  }

  return ctx.promptAssembler.assemble({
    role: 'implementer',
    unitId: unit.id,
    maxDynamicBytes: STAGE3_MAX_DYNAMIC_BYTES,
    taskContext: {
      task,
      sourceFiles: [...sourceCtx.sourceFiles],
      sourceCoverage: [...sourceCtx.sourceCoverage],
      symbolSignatures: [...sourceCtx.symbolSignatures],
      targetFiles: [...allowedWritePaths],
      obligations: ctx.obligationLedger.list({ ownerTaskId: task.id, status: 'open' }),
      extraSections: attemptExtraSections,
    },
    diagnosticPack: state.diagnosticPack,
  });
}

export async function setupPreLaunchLeafWiring(
  input: RunTaskOnBranchInput,
  sourceCtx: TaskSourceContext,
  state: TaskAttemptState,
  wiringOptions: DeclarativeWiringOptions,
): Promise<PreLaunchWiringHandle> {
  const { ctx, unit, task, worktreePath, allowedWritePaths } = input;
  const preWireTreeOid = state.lastValidAttemptTreeOid ?? state.checkpointTreeOid;
  let preLaunchWiredTreeOid = preWireTreeOid;
  const preWireRestores = new Map<string, { preLaunchOid: string | undefined; restoreOid: string | undefined }>();

  if (!sourceCtx.ownsFullUnit) {
    try {
      const preWireEntries = await ctx.gitRepo.readTreeEntries(preWireTreeOid);
      const preWireKeys = [...preWireEntries.keys()];
      const wiringEntries = new Map<string, unknown>(preWireEntries);
      const seededSet = new Set<string>();
      for (const rawPath of allowedWritePaths) {
        const trimmed = rawPath.trim();
        if (!trimmed || /[/\\]$/.test(trimmed)) continue;
        const np = normPath(trimmed);
        if (!np || !isPathInsidePrefix(np, unit.targetPath) || !extname(basename(np))) continue;
        if (preWireEntries.has(np) || preWireKeys.some((k) => k.startsWith(`${np}/`))) continue;
        const absPath = join(worktreePath, np);
        if (await stat(absPath).catch(() => undefined)) continue;
        await ensureDir(dirname(absPath));
        await writeFile(absPath, '', 'utf-8');
        seededSet.add(np);
        wiringEntries.set(np, true);
      }
      await applyTemporaryUnitWiring({
        ctx,
        worktreePath,
        unitTargetPath: unit.targetPath,
        treeOid: preWireTreeOid,
        treeEntries: wiringEntries,
        wiringDeltas: input.getPriorLeafWiringDeltas?.() ?? [],
        options: wiringOptions,
      });
      preLaunchWiredTreeOid = await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher);
      const preLaunchDiffs = await ctx.gitRepo.diffTrees(preWireTreeOid, preLaunchWiredTreeOid);
      const preLaunchEntries = await ctx.gitRepo.readTreeEntries(preLaunchWiredTreeOid);
      for (const d of preLaunchDiffs) {
        if (!seededSet.has(d.path) && allowedWritePaths.some((p) => isPathInsidePrefix(d.path, p))) continue;
        preWireRestores.set(d.path, {
          preLaunchOid: preLaunchEntries.get(d.path)?.oid,
          restoreOid: preWireEntries.get(d.path)?.oid,
        });
      }
    } catch (err) {
      await requireWorkspaceRestore(
        `task ${task.id} pre-wire restore after temporary wiring error`,
        () => ctx.gitRepo.materializeTreeToDir(preWireTreeOid, worktreePath),
        { worktreePath, originalError: err, logger: ctx.logger },
      );
      throw err;
    }
  }

  return { preWireTreeOid, preLaunchWiredTreeOid, preWireRestores };
}

export async function stripUntouchedPreLaunchWiring(
  input: RunTaskOnBranchInput,
  handle: PreLaunchWiringHandle,
): Promise<void> {
  if (handle.preWireRestores.size === 0) return;
  const { ctx, unit, worktreePath } = input;
  const postEntries = await ctx.gitRepo.readTreeEntries(
    await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher),
  );
  const stopDir = resolve(worktreePath, unit.targetPath);
  for (const [relPath, { preLaunchOid, restoreOid }] of handle.preWireRestores) {
    if (postEntries.get(relPath)?.oid !== preLaunchOid) continue;
    const absPath = join(worktreePath, relPath);
    if (restoreOid !== undefined) {
      await ensureDir(dirname(absPath));
      await writeFile(absPath, await ctx.gitRepo.readBlob(restoreOid), 'utf-8');
    } else {
      await rm(absPath, { force: true });
      for (let d = dirname(resolve(absPath)); d.length > stopDir.length && d.startsWith(`${stopDir}${sep}`); d = dirname(d)) {
        try { await rmdir(d); } catch { break; }
      }
    }
  }
}
