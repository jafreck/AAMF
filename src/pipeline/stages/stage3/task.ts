import { launchStageAgent, runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { UnitRepairEngine } from '../../units/repair.js';
import { verificationService } from '../../../verification/workspace/gates.js';
import { randomUUID } from 'node:crypto';
import { rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { ensureDir } from '../../../util/fs.js';
import { normalizeSourcePath, sliceTaskContext } from '../../../analysis/index.js';
import {
  STAGE3_MAX_DYNAMIC_BYTES, type ApiChangeRequest, type DiagnosticPack as PromptDiagnosticPack, } from '../../../agents/index.js';
import {
  normalizeRustTopLevelModuleIdent, scopeUnitLintCommand, type LanguagePack, } from '../../../languages/index.js';
import { type Logger } from '../../../logging/logger.js';
import {
  resolvePolicySpec, type AuthoredDelta, type CompilationUnitSpec, type DeclarativeWiringDelta, type FrozenPlan, type GateFinding, type GateResult, type TaskSpec, } from '../../../spec/index.js';
import {
  GateRunner, bindGate, buildDiagnosticPack, createCommandGate, evaluateTaskRisk, externalDepsGuardGate, extractChangedDiffInfo, filterCausalReauditFindings, formatDiagnosticExcerpt, isBlockingFinding, prohibitedDepsGate, recordGateResultsToLedger, resolveUnitPublicBoundaryPaths, stubAndFfiPolicyGate, symbolCoverageGate, withVerificationTree, type BoundGateStep, type ChangedDiffInfo, } from '../../../verification/index.js';
import { CandidateWorkspace, StaleUnitEpochError, UnitLocalMergeQueue } from '../../../workspace/index.js';
import { type ApiEvolutionCoordinator, type ApiEvolutionBudget } from '../../units/api-evolution.js';
import {
  authoredDeltaFromDiffs, applyDeclarativeWiring, applyTemporaryUnitWiring, auditorOutputToGateResult, buildUnitWiringDepConstraints, expandUnitCommand, isPathInsidePrefix, overlayScopedDelta, resolveUnitPackageName } from '../../types.js';
import {
  buildUnitStructuralGuidance,
  normPath,
  GENERIC_INDEX_BASENAMES,
  readTargetApiSignaturesForPrefixes,
  applyOffline,
  candidateTextReadOptions,
  withCandidateVerificationTree,
} from './shared.js';

const MAX_NON_SEMANTIC_SCHEMA_RETRIES = 2;

export const GLOB_REEXPORT_MODULE_PACKS: ReadonlySet<string> = new Set(['typescript', 'javascript']);

function extractGateCommandOutput(result: GateResult | undefined): string {
  if (!result?.evidence) return '';
  return ['stderr', 'stdout']
    .map((k) => (typeof result.evidence?.[k] === 'string' ? (result.evidence[k] as string).trim() : ''))
    .filter(Boolean)
    .join('\n');
}

export class StepBDrainStopError extends Error {
  constructor() {
    super('Step B sibling leaf stopped during unit drain');
    this.name = 'StepBDrainStopError';
  }
}

function isUnmergedLeafSelfReference(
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

export interface SanitizeStepBLeafWiringInput {
  readonly delta: DeclarativeWiringDelta | undefined;
  readonly unitTargetPath: string;
  readonly allowedWritePaths: readonly string[];
  readonly existingFiles: ReadonlySet<string>;
  readonly pack: LanguagePack;
  readonly logger?: Logger;
  readonly taskId?: string;
}

function moduleMapsToOwnedExistingFile(
  rawModule: string,
  unitTargetPath: string,
  allowedWritePaths: readonly string[],
  existingFiles: ReadonlySet<string>,
  pack: LanguagePack,
): boolean {
  const nu = normPath(unitTargetPath);
  const prefixBases: string[] = [];
  if (pack.usesSrcSubdir) {
    prefixBases.push(nu && nu !== '.' ? `${nu}/src` : 'src');
  }
  prefixBases.push(nu && nu !== '.' ? nu : '');

  const exactCandidates = new Set<string>();
  const dirCandidates: string[] = [];

  if (pack.id === 'rust') {
    const modIdent = normalizeRustTopLevelModuleIdent(rawModule);
    if (!modIdent) return false;
    const bare = modIdent.startsWith('r#') ? modIdent.slice(2) : modIdent;
    for (const base of prefixBases) {
      const joinBase = (sub: string) => (base ? `${base}/${sub}` : sub);
      exactCandidates.add(normPath(joinBase(`${bare}.rs`)));
      exactCandidates.add(normPath(joinBase(`${bare}/mod.rs`)));
      dirCandidates.push(normPath(joinBase(bare)));
    }
  } else {
    const ext = pack.sourceExtension;
    const extRe = new RegExp(`${ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    const cleaned = rawModule
      .trim()
      .replace(/^from\s+\.\s+import\s+/, '')
      .replace(/^import\s+/, '')
      .replaceAll('\\', '/')
      .replace(/^\.+\/?/, '')
      .replace(extRe, '')
      .trim();
    if (!cleaned) return false;
    const relMod = cleaned.replaceAll('::', '/').replaceAll('.', '/');
    for (const base of prefixBases) {
      const joinBase = (sub: string) => (base ? `${base}/${sub}` : sub);
      exactCandidates.add(normPath(joinBase(`${relMod}${ext}`)));
      dirCandidates.push(normPath(joinBase(relMod)));
    }
  }

  for (const rawFile of existingFiles) {
    const file = normPath(rawFile);
    if (!isPathInsidePrefix(file, unitTargetPath)) continue;
    if (!allowedWritePaths.some((p) => isPathInsidePrefix(file, p))) continue;
    if (exactCandidates.has(file)) return true;
    if (dirCandidates.some((d) => file.startsWith(`${d}/`))) return true;
  }
  return false;
}

/**
 * Pure sanitizer enforcing Wide-Unit Step B leaf invariants on newly authored
 * `wiringDelta` payloads:
 * - Always drops `exports` (public root barrel curation belongs to Step A & Step C).
 * - Drops `modules` for glob-reexport packs (`typescript`, `javascript`), and
 *   otherwise retains only modules mapping to an existing file inside both
 *   `unitTargetPath` and `allowedWritePaths`.
 * - Retains non-empty `manifestDeps` and `manifestEntries` as-is.
 * - Returns `undefined` when no non-empty fields remain.
 */
export function sanitizeStepBLeafWiringDelta(
  input: SanitizeStepBLeafWiringInput,
): DeclarativeWiringDelta | undefined {
  const { delta, unitTargetPath, allowedWritePaths, existingFiles, pack, logger, taskId } = input;
  if (!delta) return undefined;

  const tag = taskId ? `task "${taskId}"` : 'Step B leaf';

  if (delta.exports && delta.exports.length > 0) {
    logger?.debug(
      `Dropping ${delta.exports.length} Step B wiringDelta.exports entry(s) from ${tag} (public root barrel exports belong to Step A/C)`,
    );
  }

  let keptModules: string[] | undefined;
  if (delta.modules && delta.modules.length > 0) {
    if (GLOB_REEXPORT_MODULE_PACKS.has(pack.id)) {
      logger?.debug(
        `Dropping ${delta.modules.length} Step B wiringDelta.modules entry(s) from ${tag} for glob-reexport pack "${pack.id}"`,
      );
    } else {
      const filtered: string[] = [];
      for (const mod of delta.modules) {
        if (moduleMapsToOwnedExistingFile(mod, unitTargetPath, allowedWritePaths, existingFiles, pack)) {
          filtered.push(mod);
        } else {
          logger?.debug(
            `Dropping unowned or missing Step B wiringDelta.modules entry "${mod}" from ${tag}`,
          );
        }
      }
      if (filtered.length > 0) keptModules = filtered;
    }
  }

  const keptManifestDeps =
    delta.manifestDeps && Object.keys(delta.manifestDeps).length > 0
      ? { ...delta.manifestDeps }
      : undefined;
  const keptManifestEntries =
    delta.manifestEntries && Object.keys(delta.manifestEntries).length > 0
      ? { ...delta.manifestEntries }
      : undefined;

  if (!keptModules && !keptManifestDeps && !keptManifestEntries) {
    return undefined;
  }

  return {
    ...(keptModules ? { modules: keptModules } : {}),
    ...(keptManifestDeps ? { manifestDeps: keptManifestDeps } : {}),
    ...(keptManifestEntries ? { manifestEntries: keptManifestEntries } : {}),
  };
}

const baselineProbes = new WeakMap<PipelineContext, Map<string, Promise<GateResult>>>();
const baselineRepairs = new WeakMap<PipelineContext, Map<string, Promise<string | undefined>>>();

function probeUnitBaseline(ctx: PipelineContext, key: string, run: () => Promise<GateResult>): Promise<GateResult> {
  let probes = baselineProbes.get(ctx);
  if (!probes) { probes = new Map(); baselineProbes.set(ctx, probes); }
  let promise = probes.get(key);
  if (!promise) {
    promise = run().catch((error: unknown) => { probes!.delete(key); throw error; });
    probes.set(key, promise);
  }
  return promise;
}

function diagnosticPaths(result: GateResult): string[] {
  const paths = result.evidence?.['diagnosticPaths'];
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : [];
}

interface RunTaskOnBranchInput {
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

interface RunTaskOnBranchResult {
  readonly treeOid: string;
  readonly baseTreeOid: string;
  readonly authoredDelta: AuthoredDelta;
  readonly attempts: number;
  readonly audited: boolean;
  readonly dischargedObligationIds: readonly string[];
  readonly wiringDelta?: DeclarativeWiringDelta;
  readonly auditedFileBlobs?: Readonly<Record<string, string>>;
  readonly deferredParallelTestRaceNote?: string;
}

export async function runTaskOnUnitBranch(input: RunTaskOnBranchInput): Promise<RunTaskOnBranchResult> {
  const kind = input.task.id.startsWith('spine:')
    ? 'spine'
    : input.task.id.startsWith('integrate:')
      ? 'integrate'
      : 'task';
  return runWithSpan(
    input.ctx,
    {
      stage: 3,
      kind,
      unitId: input.unit.id,
      taskId: input.task.id,
      label: input.task.name,
    },
    () => runTaskOnUnitBranchImpl(input),
  );
}

async function runTaskOnUnitBranchImpl(input: RunTaskOnBranchInput): Promise<RunTaskOnBranchResult> {
  const { ctx, plan, unit, task, worktreePath, env, cacheDir, allowedWritePaths } = input;
  const generation = ctx.getGeneration();
  const policy = resolvePolicySpec(ctx.spec.policy);
  const wiringOptions = buildUnitWiringDepConstraints(plan, unit);
  const maxAttempts = 1 + ctx.spec.verification.maxTaskRetries;
  const operatorGuidance = ctx.taskGuidanceOverrides?.[task.id];

  ctx.progress.onTaskStarted(task.id, unit.id, {
    name: task.name,
    dependsOn: task.dependsOn,
    difficulty: task.difficulty,
    estimatedLines: task.estimatedLines,
  });
  await ctx.progress.writeSnapshot(ctx.stateDir);
  ctx.logger.info(
    `Stage 3 starting task "${task.id}" in unit "${unit.id}" (~${task.estimatedLines} lines, ${task.sourceFiles.length} source file(s))`,
  );
  let checkpointTreeOid = input.checkpointTreeOid;
  let lastValidAttemptTreeOid: string | undefined = input.initialMaterialized?.treeOid;
  let lastAuditedTreeOid: string | undefined;
  let frozenTaskAuditQueue: GateFinding[] | undefined;
  let diagnosticPack: PromptDiagnosticPack | undefined = input.initialMaterialized?.diagnosticPack;
  let lastError = `Task "${task.id}" failed`;
  const { apiBudget } = input;
  const apiBudgetScope = task.id;
  let nonSemanticRetriesUsed = 0;
  let lastFailureWasLocalized = false;
  let taskAuditFailures = 0;
  let totalTaskAudits = 0;
  let effectiveMaxAttempts = maxAttempts;

  // Hydrate persisted failed attempt tree from same generation on crash/resume
  // (skipped when caller already materialized a fresh rebased tree for re-adaptation)
  const priorAttemptFiles: string[] = [...(input.initialMaterialized?.files ?? [])];
  const latestAttempt = input.initialMaterialized
    ? undefined
    : ctx.ledger.getLatestAttempt(task.id, generation);
  if (latestAttempt && latestAttempt.status === 'failed' && latestAttempt.authoredTree) {
    try {
      const treeEntries = await ctx.gitRepo.readTreeEntries(latestAttempt.authoredTree);
      for (const [relPath, entry] of treeEntries) {
        if (!allowedWritePaths.some((p) => isPathInsidePrefix(relPath, p))) continue;
        const absPath = join(worktreePath, relPath);
        await ensureDir(dirname(absPath));
        await writeFile(absPath, await ctx.gitRepo.readBlob(entry.oid), 'utf-8');
        priorAttemptFiles.push(relPath);
      }
      if (priorAttemptFiles.length > 0) {
        // Snapshot the hydrated worktree onto the current checkpointTreeOid so
        // retry rollbacks and re-audit diffs preserve newer sibling/upstream
        // unit files merged after the failed attempt was originally pinned.
        const hydratedTreeOid = await ctx.gitRepo.writeTreeFromDir(
          worktreePath,
          ctx.excludeMatcher,
        );
        lastValidAttemptTreeOid = hydratedTreeOid;
        const diag = latestAttempt.diagnostic;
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
          frozenTaskAuditQueue = rawFrozen;
          lastAuditedTreeOid = hydratedTreeOid;
          taskAuditFailures = 1;
        } else if (reason.includes(`task-audit:${task.id}`) && rawFindings.length > 0) {
          frozenTaskAuditQueue = rawFindings.filter(isBlockingFinding);
          if (frozenTaskAuditQueue.length === 0) frozenTaskAuditQueue = rawFindings;
          lastAuditedTreeOid = hydratedTreeOid;
          taskAuditFailures = 1;
        }
        diagnosticPack = {
          attempt: 1,
          reason,
          ...(commandOutput !== undefined ? { commandOutput } : {}),
          ...(rawFindings.length > 0 ? { findings: rawFindings } : {}),
        };
        ctx.logger.info(
          `Resuming task "${task.id}" from persisted failed attempt tree (${latestAttempt.authoredTree.slice(0, 12)})`
          + (frozenTaskAuditQueue ? ` with ${frozenTaskAuditQueue.length} frozen task-audit finding(s)` : ''),
        );
      }
    } catch {
      // Cleanly restore checkpoint tree so partial writes never leak on hydration error
      priorAttemptFiles.length = 0;
      lastValidAttemptTreeOid = undefined;
      lastAuditedTreeOid = undefined;
      frozenTaskAuditQueue = undefined;
      await ctx.gitRepo.materializeTreeToDir(checkpointTreeOid, worktreePath).catch(() => undefined);
    }
  }

  // Build $0 1-hop context slice once per task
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
    chunks: sliced.sourceSpans.find((sp) => sp.filePath === s.filePath && sp.startLine === s.startLine && sp.endLine === s.endLine)?.chunks,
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

  const dispatchApiChangeRequest = async (
    req: ApiChangeRequest,
    attempt: number,
  ): Promise<{
    readonly merged: boolean;
    readonly nextCheckpointTreeOid: string;
    readonly summaryNote: string;
    readonly changelogDiff?: string;
    readonly error?: string;
  }> => {
    if (input.shouldStop?.()) {
      throw new StepBDrainStopError();
    }
    if (req.targetUnit === unit.id && input.onLocalSpineEvolution) {
      const res = await input.onLocalSpineEvolution(req, attempt);
      if (!res.merged) {
        return {
          merged: false,
          nextCheckpointTreeOid: checkpointTreeOid,
          summaryNote: '',
          ...(res.error ? { error: res.error } : {}),
        };
      }
      return {
        merged: true,
        nextCheckpointTreeOid: res.rebasedTreeOid ?? checkpointTreeOid,
        summaryNote: `Local spine for wide unit "${unit.id}" evolved`,
        ...(res.changelogDiff ? { changelogDiff: res.changelogDiff } : {}),
      };
    }
    const evo = await runWithSpan(
      ctx,
      {
        stage: 3,
        kind: 'api-evolution',
        unitId: unit.id,
        taskId: task.id,
        label: `API evolution: ${unit.id} -> ${req.targetUnit}`,
        meta: { targetUnit: req.targetUnit, attempt },
      },
      () => input.apiEvolution.evolve(unit.id, req, attempt),
    );
    if (!evo.merged) {
      return {
        merged: false,
        nextCheckpointTreeOid: checkpointTreeOid,
        summaryNote: '',
        ...(evo.error ? { error: evo.error } : {}),
      };
    }
    let nextCheckpointTreeOid = checkpointTreeOid;
    if (input.onUnitRebased) {
      const rebased = await input.onUnitRebased(checkpointTreeOid);
      nextCheckpointTreeOid = rebased.rebasedTreeOid;
    }
    return {
      merged: true,
      nextCheckpointTreeOid,
      summaryNote: `Upstream unit "${evo.targetUnit}" evolved to v${evo.newVersion} (${evo.path})`,
      ...(evo.changelogDiff ? { changelogDiff: evo.changelogDiff } : {}),
    };
  };

  for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt++) {
    if (ctx.signal?.aborted) {
      throw new Error(`Task "${task.id}" aborted`);
    }
    if (attempt > 1 && input.shouldStop?.()) {
      throw new StepBDrainStopError();
    }

    const attemptExtraSections: Record<string, string> = { ...baseExtraSections };
    if (priorAttemptFiles.length > 0) {
      attemptExtraSections['Prior Attempt Materialized'] =
        `Your previous failed attempt's files (${priorAttemptFiles.join(', ')}) are already materialized in the worktree. Edit them directly in-place to resolve the DiagnosticPack findings instead of rewriting from scratch.`;
    }
    const unitInternalSigs = await readTargetApiSignaturesForPrefixes(
      ctx,
      checkpointTreeOid,
      [unit.targetPath],
      {
        maxBytes: 12 * 1024,
        includePackageInternal: true,
        ...(!ownsFullUnit ? { excludePrefixes: allowedWritePaths } : {}),
      },
    ).catch(() => undefined);
    if (unitInternalSigs) {
      attemptExtraSections['Live Compiled Unit Spine & Sibling APIs'] = unitInternalSigs;
    }

    const prompt = await ctx.promptAssembler.assemble({
      role: 'implementer',
      unitId: unit.id,
      maxDynamicBytes: STAGE3_MAX_DYNAMIC_BYTES,
      taskContext: {
        task,
        sourceFiles,
        ...(sourceCoverage ? { sourceCoverage } : {}),
        symbolSignatures,
        targetFiles: [...allowedWritePaths],
        obligations: ctx.obligationLedger.list({ ownerTaskId: task.id, status: 'open' }),
        extraSections: attemptExtraSections,
      },
      diagnosticPack,
    });

    const preWireTreeOid = lastValidAttemptTreeOid ?? checkpointTreeOid;
    let preLaunchWiredTreeOid = preWireTreeOid;
    const preWireRestores = new Map<string, { preLaunchOid: string | undefined; restoreOid: string | undefined }>();
    if (!ownsFullUnit) {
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
        await ctx.gitRepo.materializeTreeToDir(preWireTreeOid, worktreePath).catch(() => undefined);
        throw err;
      }
    }

    const semanticAttempt = Math.max(1, attempt - nonSemanticRetriesUsed);
    const retryKind = semanticAttempt === 2 && lastFailureWasLocalized ? 'localized-fix' : 'full';
    const launched = await launchStageAgent(ctx, {
      role: 'implementer',
      stage: 3,
      generation,
      prompt,
      workspace: { path: worktreePath, cacheDir, env },
      taskId: task.id,
      unitId: unit.id,
      difficulty: task.difficulty,
      attempt: semanticAttempt,
      ...(semanticAttempt > 1 ? { retryKind } : {}),
    });

    if (!launched.ok) {
      if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
        throw new Error(`Task "${task.id}" cancelled: ${launched.error}`);
      }
      lastError = launched.error;

      let grantedZeroProgressRetry = false;
      if (
        (launched.errorKind === 'schema' || launched.errorKind === 'transport')
        && nonSemanticRetriesUsed < MAX_NON_SEMANTIC_SCHEMA_RETRIES
      ) {
        const postFailTreeOid = await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher);
        const failDiffs = await ctx.gitRepo.diffTrees(preLaunchWiredTreeOid, postFailTreeOid);
        if (!failDiffs.some((d) => allowedWritePaths.some((p) => isPathInsidePrefix(d.path, p)))) {
          nonSemanticRetriesUsed += 1;
          effectiveMaxAttempts += 1;
          grantedZeroProgressRetry = true;
        }
      }

      ctx.logger.warn(
        grantedZeroProgressRetry
          ? `Task "${task.id}" attempt ${attempt}/${effectiveMaxAttempts} failed (${launched.errorKind}) with zero owned-file changes; non-semantic retry ${nonSemanticRetriesUsed}/${MAX_NON_SEMANTIC_SCHEMA_RETRIES}: ${launched.error}`
          : `Task "${task.id}" attempt ${attempt}/${effectiveMaxAttempts} implementer failed (${launched.errorKind}): ${launched.error}`,
      );
      await ctx.gitRepo.materializeTreeToDir(preWireTreeOid, worktreePath);
      if (!(grantedZeroProgressRetry && diagnosticPack !== undefined)) {
        diagnosticPack = {
          attempt,
          reason: `Implementer invocation failed (${launched.errorKind}): ${launched.error}`,
        };
      }
      continue;
    }

    // Handle first-class cross-unit or intra-unit spine ApiChangeRequest (Pillar 3)
    if (launched.output.apiChangeRequest) {
      const req = launched.output.apiChangeRequest;
      if (!ownsFullUnit && req.targetUnit === unit.id) {
        const selfRefErr = isUnmergedLeafSelfReference(req, allowedWritePaths);
        if (selfRefErr) {
          lastError = selfRefErr;
          ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${effectiveMaxAttempts}: host rejected invalid local spine request at $0: ${selfRefErr}`);
          await ctx.gitRepo.materializeTreeToDir(lastValidAttemptTreeOid ?? checkpointTreeOid, worktreePath);
          diagnosticPack = { attempt, reason: selfRefErr };
          continue;
        }
      }
      const budgetCheck = apiBudget.tryAcquire(req, apiBudgetScope);
      if (!budgetCheck.allowed) {
        lastError = budgetCheck.reason!;
        ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${effectiveMaxAttempts}: ${lastError}`);
        await ctx.gitRepo.materializeTreeToDir(lastValidAttemptTreeOid ?? checkpointTreeOid, worktreePath);
        diagnosticPack = {
          attempt,
          reason:
            `${lastError}. Do NOT emit another \`apiChangeRequest\` for this API; implement this task directly inside your owned paths (\`${allowedWritePaths.join('`, `')}\`) using the currently available APIs, and leave cross-module or leaf-to-spine wiring to Step C.`,
        };
        continue;
      }
      const oldCheckpointTreeOid = checkpointTreeOid;
      const evo = await dispatchApiChangeRequest(req, attempt);
      apiBudget.recordOutcome(evo.merged, apiBudgetScope);
      if (evo.merged) {
        checkpointTreeOid = evo.nextCheckpointTreeOid;
        if (lastValidAttemptTreeOid) {
          const rebasedPriorTree = await overlayScopedDelta(
            ctx.gitRepo,
            oldCheckpointTreeOid,
            lastValidAttemptTreeOid,
            checkpointTreeOid,
            allowedWritePaths,
          );
          await ctx.gitRepo.materializeTreeToDir(rebasedPriorTree, worktreePath);
          lastValidAttemptTreeOid = rebasedPriorTree;
          if (lastAuditedTreeOid) {
            lastAuditedTreeOid = rebasedPriorTree;
          }
        } else {
          await ctx.gitRepo.materializeTreeToDir(checkpointTreeOid, worktreePath);
          lastAuditedTreeOid = undefined;
          frozenTaskAuditQueue = undefined;
          priorAttemptFiles.length = 0;
        }
        effectiveMaxAttempts += 1;
        diagnosticPack = {
          attempt,
          reason: `${evo.summaryNote}. Continue implementing "${task.id}" against the updated API.`,
          ...(evo.changelogDiff ? { failedDiff: evo.changelogDiff } : {}),
        };
      } else {
        await ctx.gitRepo.materializeTreeToDir(lastValidAttemptTreeOid ?? checkpointTreeOid, worktreePath);
        lastError = `API change request for "${req.targetUnit}" rejected: ${evo.error ?? 'unknown error'}`;
        ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${effectiveMaxAttempts}: ${lastError}`);
        diagnosticPack = { attempt, reason: lastError };
      }
      continue;
    }

    // Strip untouched pre-wiring/placeholders while preserving unauthorized unowned edits for validation.
    if (preWireRestores.size > 0) {
      const postEntries = await ctx.gitRepo.readTreeEntries(
        await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher),
      );
      const stopDir = resolve(worktreePath, unit.targetPath);
      for (const [relPath, { preLaunchOid, restoreOid }] of preWireRestores) {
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

    // Apply declarative wiring & module-tree sync when task owns the full unit directory;
    // in Wide-Unit Step B leaf mode, validate leaf diffs first and forward sanitized wiringDelta to Step C.
    if (ownsFullUnit) {
      if (launched.output.wiringDelta) {
        await applyDeclarativeWiring(
          worktreePath,
          launched.output.wiringDelta,
          { added: [], modified: [], deleted: [] },
          ctx.languagePack,
          unit.targetPath,
          ctx.logger,
          wiringOptions,
        );
      }
      if (ctx.languagePack.syncModuleTree) {
        await ctx.languagePack.syncModuleTree(join(worktreePath, unit.targetPath), ctx.logger);
      }
    }

    const candidate = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher);
    const candidateTreeOid = await candidate.snapshot({
      baseTreeOid: checkpointTreeOid,
      manifestPack: ctx.languagePack,
      lockfiles: { ownedPaths: allowedWritePaths, expectedPaths: allowedWritePaths, findings: diagnosticPack?.findings },
    });
    const diffs = await candidate.diff(checkpointTreeOid);

    const pathViolation = new UnitRepairEngine(ctx).validate(unit, diffs, allowedWritePaths);
    if (pathViolation) {
      lastError = pathViolation;
      ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${effectiveMaxAttempts} path violation: ${pathViolation}`);
      await ctx.gitRepo.materializeTreeToDir(lastValidAttemptTreeOid ?? checkpointTreeOid, worktreePath);
      diagnosticPack = { attempt, reason: pathViolation };
      continue;
    }

    const authoredDelta = authoredDeltaFromDiffs(diffs);

    // Tier 0 deterministic gates (including pre-build externalDepsGuardGate!) + Tier 1 unitBuild & unitTest
    const changedPaths = [...authoredDelta.added, ...authoredDelta.modified];
    const changedFiles = (await Promise.all(changedPaths.map(async (path) => {
      const content = await candidate.read(path, 'pure', candidateTextReadOptions(ctx, path));
      return content === undefined ? [] : [{ path, content }];
    }))).flat();
    const candidateEntries = !ownsFullUnit
      ? await candidate.entries()
      : undefined;
    const effectiveWiringDelta = ownsFullUnit
      ? launched.output.wiringDelta
      : sanitizeStepBLeafWiringDelta({
          delta: launched.output.wiringDelta,
          unitTargetPath: unit.targetPath,
          allowedWritePaths,
          existingFiles: new Set(candidateEntries!.keys()),
          pack: ctx.languagePack,
          logger: ctx.logger,
          taskId: task.id,
        });
    let manifests = await candidate.readManifests(ctx.languagePack);
    const unifiedDiff = await candidate.diffPatch(checkpointTreeOid, allowedWritePaths, Number.MAX_SAFE_INTEGER);
    const unitPkg = await resolveUnitPackageName(ctx.languagePack, worktreePath, unit, (p) => candidate.readUnitFile(unit.targetPath, p));
    const writableRoots = [worktreePath, ...(cacheDir ? [cacheDir] : [])];
    const hasDeferredCycle = Boolean(task.deferredCycleDeps && task.deferredCycleDeps.length > 0);

    // In Wide-Unit Step B leaf mode (!ownsFullUnit), temporarily wire the unit's merged
    // sibling leaf modules and this leaf's modules into the isolated worktree so `unitBuild`,
    // `unitTest`, and `task-audit` actually compile and verify the leaf code against sibling
    // unit modules, then restore `candidateTreeOid` afterward so UnitLocalMergeQueue and any
    // retries see only the pure disjoint leaf delta.
    let tempLeafWiringApplied = false;
    let verificationTreeOid = candidateTreeOid;
    let skipTempWiringRestore = false;
    let audited = false;
    let taskAuditPassedCleanly = false;
    let deferredParallelTestRaceNote: string | undefined;
    const livePriorLeafWiringDeltas = !ownsFullUnit ? (input.getPriorLeafWiringDeltas?.() ?? []) : [];
    const applyCandidateTempWiring = () =>
      applyTemporaryUnitWiring({
        ctx,
        worktreePath,
        unitTargetPath: unit.targetPath,
        treeOid: candidateTreeOid,
        treeEntries: candidateEntries,
        wiringDeltas: livePriorLeafWiringDeltas,
        ...(effectiveWiringDelta
          ? { activeWiringDelta: { delta: effectiveWiringDelta, authoredDelta } }
          : {}),
        options: wiringOptions,
      });
    try {
      if (!ownsFullUnit) {
        const tempWiring = await candidate.snapshotVerificationView(applyCandidateTempWiring, { worktreeIsPure: true });
        tempLeafWiringApplied = tempWiring.applied;
        verificationTreeOid = tempWiring.treeOid;
        if (verificationTreeOid !== candidateTreeOid) {
          manifests = await candidate.readManifests(ctx.languagePack, 'wired');
        }
      }

    const steps: BoundGateStep[] = [
      bindGate(
        prohibitedDepsGate,
        {
          treeOid: candidateTreeOid,
          manifests,
          prohibitedDependencies: policy.prohibitedDependencies,
          languagePack: ctx.languagePack,
          waivers: policy.waivers,
        },
        { gateKind: 'static' },
      ),
      bindGate(
        externalDepsGuardGate,
        {
          treeOid: candidateTreeOid,
          manifests,
          allowExternalDependencies: policy.allowExternalDependencies,
          allowedDependencies: policy.allowedDependencies,
          workspacePackageNames: input.workspacePackageNames,
          waivers: policy.waivers,
        },
        { gateKind: 'static' },
      ),
      bindGate(
        stubAndFfiPolicyGate,
        {
          treeOid: candidateTreeOid,
          files: changedFiles,
          languagePack: ctx.languagePack,
          policy,
          allowTrackedStubs: hasDeferredCycle,
          ownedStubPaths: hasDeferredCycle ? [unit.targetPath] : undefined,
        },
        { gateKind: 'static' },
      ),
      bindGate(
        symbolCoverageGate,
        {
          treeOid: candidateTreeOid,
          assignedSymbols: task.symbolNames,
          mappedSymbols: new Set(task.symbolNames),
          waivers: policy.waivers,
          allowEmptyAssigned: task.symbolNames.length === 0,
        },
        { gateKind: 'static' },
      ),
    ];

    const buildTpl = ctx.spec.target.commands.unitBuild ?? ctx.spec.target.commands.build;
    if (buildTpl) {
      const build = verificationService(ctx).command({
        scope: { kind: 'task', unit, taskId: task.id }, kind: 'build', name: `task-build:${task.id}`,
        tier: 1, treeOid: candidateTreeOid, worktreePath, env, cacheDir, command: buildTpl, packageName: unitPkg,
      });
      if (build) steps.push(build);
    }

    const testTpl = ctx.spec.target.commands.unitTest ?? ctx.spec.target.commands.test;
    const expandedTestCmd = testTpl ? applyOffline(ctx, expandUnitCommand(testTpl, unitPkg)) : undefined;
    const createTaskTestGate = (name: string, command: string) =>
      createCommandGate({
        name,
        tier: 1,
        kind: 'test',
        command,
        cwd: worktreePath,
        sandbox: ctx.sandbox,
        env,
        writableRoots,
        timeoutMs: ctx.spec.verification.commandTimeoutMs,
        signal: ctx.signal,
        targetLanguage: ctx.spec.target.language,
        customPacks: ctx.spec.languages,
      });
    if (expandedTestCmd) {
      const test = verificationService(ctx).command({
        scope: { kind: 'task', unit, taskId: task.id }, kind: 'test', name: `task-test:${task.id}`,
        tier: 1, treeOid: candidateTreeOid, worktreePath, env, cacheDir, command: expandedTestCmd, packageName: unitPkg,
      });
      if (test) steps.push(test);
    }

    // Run scoped unit lint at task time when the language pack supports unit-scoped linting
    // (e.g. `cargo clippy -p <unit>`), catching clippy debt per task instead of piling up at Unit Gate.
    // Always relax `dead_code` on non-integration tasks; strict `dead_code` runs at Unit Gate.
    const hasScopedTaskLint =
      Boolean(ctx.spec.target.commands.lint)
      && scopeUnitLintCommand(ctx.spec.target.language, ctx.spec.target.commands.lint!, unitPkg, ctx.spec.languages) !== undefined;
    const createScopedTaskLintGate = (name: string, relaxDeadCode: boolean) =>
      createCommandGate({
        name,
        tier: 1,
        kind: 'lint',
        command: applyOffline(ctx, ctx.spec.target.commands.lint!),
        cwd: worktreePath,
        sandbox: ctx.sandbox,
        env,
        writableRoots,
        timeoutMs: ctx.spec.verification.commandTimeoutMs,
        signal: ctx.signal,
        targetLanguage: ctx.spec.target.language,
        customPacks: ctx.spec.languages,
        unitPackageName: unitPkg,
        relaxDeadCode,
      });
    if (hasScopedTaskLint) {
      steps.push(
        bindGate(
          createScopedTaskLintGate(
            `task-lint:${task.id}`,
            task.id !== `integrate:${unit.id}` || !policy.strictDeadCodeLint,
          ),
          { treeOid: candidateTreeOid },
          { gateKind: 'lint' },
        ),
      );
    }

    const runner = new GateRunner({ waivers: policy.waivers });
    const summary = await runner.runAll(candidateTreeOid, steps.map((step) => withCandidateVerificationTree(step, verificationTreeOid)));
    const allResults: GateResult[] = [...summary.results];

    const failedTestIdx = allResults.findIndex((r) => !r.passed && r.gateName === `task-test:${task.id}`);
    const probeFailedTest = async (failedResult: GateResult): Promise<GateResult> => {
      const isZeroTests =
        failedResult.evidence?.['exitCode'] === 0
        && failedResult.findings.some((f) => f.category === 'zero-tests-discovered' || f.category === 'zero-tests-passed');
      const serialCmd =
        expandedTestCmd && !isZeroTests && !ctx.signal?.aborted && !failedResult.evidence?.['timedOut']
          ? ctx.languagePack.buildSerialTestCommand?.(expandedTestCmd)
          : undefined;
      if (!serialCmd) return failedResult;

      const serialSummary = await runner.runAll(candidateTreeOid, [
        withCandidateVerificationTree(bindGate(createTaskTestGate(`serial-test-probe:${task.id}`, serialCmd), { treeOid: candidateTreeOid }, { gateKind: 'test', waiverScope: task.id }), verificationTreeOid),
      ]);
      const serialRes = serialSummary.results[0];
      if (!serialSummary.passed || ctx.signal?.aborted || serialRes?.evidence?.['timedOut']) {
        const serialOutput = extractGateCommandOutput(serialRes);
        if (!serialOutput) return failedResult;
        const prevStdout = typeof failedResult.evidence?.['stdout'] === 'string' ? failedResult.evidence['stdout'] : '';
        const excerpt = serialOutput.length > 2000 ? `${serialOutput.slice(0, 2000)}...` : serialOutput;
        return {
          ...failedResult,
          findings: [
            ...failedResult.findings,
            { id: `task-test:${task.id}:serial-probe-failed`, severity: 'critical', category: 'test-failure', message: `Deterministic serial test probe (${serialCmd}) also failed:\n${excerpt}` },
          ],
          evidence: {
            ...failedResult.evidence,
            serialProbePassed: false,
            stdout: [prevStdout.trim(), `--- serial-test-probe (${serialCmd}) ---\n${serialOutput}`].filter(Boolean).join('\n\n'),
          },
        };
      }

      const annotateRace = (message: string, extraEvidence?: Record<string, unknown>, extraStderr?: string): GateResult => {
        const prevStderr = typeof failedResult.evidence?.['stderr'] === 'string' ? failedResult.evidence['stderr'] : '';
        return {
          ...failedResult,
          findings: [
            { id: `task-test:${task.id}:parallel-test-race`, severity: 'critical', category: 'parallel-test-race', message },
            ...failedResult.findings,
          ],
          evidence: {
            ...failedResult.evidence,
            serialProbePassed: true,
            ...extraEvidence,
            stderr: [message, extraStderr ?? '', prevStderr.trim()].filter(Boolean).join('\n\n'),
          },
        };
      };

      if (ownsFullUnit) {
        return annotateRace(
          `Parallel test-isolation race in unit "${unit.id}": \`task-test\` failed under parallel execution while passing serially (\`${serialCmd}\`). Locate and serialize shared process-global test state (e.g. via a \`Mutex\` guard) across this unit's tests (including root/spine tests) so full parallel unit tests pass deterministically.`,
        );
      }
      if (summary.failedResults.length !== 1 || summary.failedResults[0]!.gateName !== `task-test:${task.id}`) {
        return failedResult;
      }

      const scopedCmd = ctx.languagePack.buildScopedTestCommand?.(expandedTestCmd!, allowedWritePaths, unit.targetPath);
      if (!scopedCmd) {
        return annotateRace(
          `Parallel test-isolation race: \`task-test\` failed under parallel execution while serial execution (\`${serialCmd}\`) passed, and leaf-scoped test filtering was unavailable for \`${allowedWritePaths.join(', ')}\`. Serialize shared process-global test state (e.g. via a \`Mutex\` guard) so parallel tests pass deterministically.`,
        );
      }

      const leafRes = withVerificationTree(await createTaskTestGate(`leaf-parallel-test-probe:${task.id}`, scopedCmd).run({ treeOid: candidateTreeOid }), verificationTreeOid);
      const leafFailed = typeof leafRes.evidence?.['testsFailed'] === 'number' ? (leafRes.evidence['testsFailed'] as number) : 0;
      if (!leafRes.passed || leafFailed !== 0 || ctx.signal?.aborted || leafRes.evidence?.['timedOut']) {
        const leafOut = extractGateCommandOutput(leafRes);
        return annotateRace(
          `Parallel test-isolation race inside leaf "${task.id}": full parallel \`task-test\` failed AND leaf-scoped parallel tests (\`${scopedCmd}\`) also failed while serial execution (\`${serialCmd}\`) passed. Serialize shared process-global state inside your leaf's tests (e.g. via a \`Mutex\` guard) so parallel tests pass deterministically.`,
          { leafScopedParallelPassed: false },
          leafOut ? `--- leaf-parallel-test-probe (${scopedCmd}) ---\n${leafOut}` : undefined,
        );
      }

      ctx.logger.warn(`Step B leaf "${task.id}" deferred task-test to Step C: confirmed cross-module parallel test race (serial probe and leaf-scoped parallel probe both passed)`);
      const orig = failedResult.findings[0]?.message ?? 'parallel unit test failure';
      const compactOrig = orig.length > 300 ? `${orig.slice(0, 300).trimEnd()}...` : orig;
      deferredParallelTestRaceNote = `Step B leaf \`${task.id}\` (\`${allowedWritePaths.join('`, `')}\`) hit a cross-module parallel \`task-test\` race (serial \`${serialCmd}\` and leaf-scoped parallel \`${scopedCmd}\` both passed; full parallel failure: ${compactOrig}). Serialize shared process-global state mutations in this unit's tests (including root/spine and sibling tests).`;
      return {
        ...failedResult,
        passed: true,
        deferred: true,
        deferralReason: 'Cross-module parallel test race (serial probe and leaf-scoped parallel probe passed); deferred to Step C',
        findings: [],
        evidence: {
          ...failedResult.evidence,
          parallelRaceDeferred: true,
          ...(typeof serialRes?.evidence?.['testsPassed'] === 'number' ? { testsPassed: serialRes.evidence['testsPassed'] } : {}),
          ...(typeof serialRes?.evidence?.['testsDiscovered'] === 'number' ? { testsDiscovered: serialRes.evidence['testsDiscovered'] } : {}),
        },
      };
    };

    if (failedTestIdx >= 0 && expandedTestCmd) {
      allResults[failedTestIdx] = await probeFailedTest(allResults[failedTestIdx]!);
      if (deferredParallelTestRaceNote && hasScopedTaskLint && !allResults.some((r) => r.gateName === `task-lint:${task.id}`)) {
        const lintSummary = await runner.runAll(candidateTreeOid, [
          withCandidateVerificationTree(bindGate(
            createScopedTaskLintGate(`task-lint:${task.id}`, task.id !== `integrate:${unit.id}` || !policy.strictDeadCodeLint),
            { treeOid: candidateTreeOid },
            { gateKind: 'lint' },
          ), verificationTreeOid),
        ]);
        allResults.push(...lintSummary.results);
      }
    }

    // If a scoped Step B leaf passed build & tests (or deferred a cross-module test race) and failed
    // ONLY `task-lint` (not aborted/timed out), probe the baseline tree without this leaf; defer
    // `task-lint` if pre-existing sibling/spine lint debt fails.
    let remainingFailedResults = allResults.filter((r) => !r.passed);
    let effectiveSummaryPassed = remainingFailedResults.length === 0;
    const onlyFailedTaskLint =
      !effectiveSummaryPassed
      && !ownsFullUnit
      && hasScopedTaskLint
      && !ctx.signal?.aborted
      && remainingFailedResults.length === 1
      && remainingFailedResults[0]!.gateName === `task-lint:${task.id}`
      && !remainingFailedResults[0]!.evidence?.['timedOut'];
    if (onlyFailedTaskLint && !diagnosticPaths(remainingFailedResults[0]!).some((path) => allowedWritePaths.some((owned) => isPathInsidePrefix(path, owned)))) {
      const lintKey = `${unit.id}:lint:${checkpointTreeOid}:${JSON.stringify(livePriorLeafWiringDeltas)}:${ctx.cacheKey ?? ''}`;
      const baseline = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher, checkpointTreeOid);
      const baselineWired = (await baseline.snapshotVerificationView(() => applyTemporaryUnitWiring({
        ctx, worktreePath, unitTargetPath: unit.targetPath, treeOid: checkpointTreeOid,
        wiringDeltas: livePriorLeafWiringDeltas, options: wiringOptions,
      }))).treeOid;
      const lintProbe = await probeUnitBaseline(ctx, lintKey, async () => withVerificationTree(
        await createScopedTaskLintGate(`base-lint-probe:${task.id}`, true).run({ treeOid: checkpointTreeOid }),
        baselineWired,
      ));
      await candidate.restore();
      if (tempLeafWiringApplied) {
        const wired = await candidate.snapshotVerificationView(applyCandidateTempWiring);
        verificationTreeOid = wired.treeOid;
      }
      const lintPaths = diagnosticPaths(remainingFailedResults[0]!);
      const baselineLintPaths = diagnosticPaths(lintProbe);
      if (!lintProbe.passed && !ctx.signal?.aborted && !lintProbe.evidence?.['timedOut'] && (lintPaths.length === 0 || baselineLintPaths.length === 0 || lintPaths.some((path) => baselineLintPaths.includes(path)))) {
        ctx.logger.info(
          `Step B leaf "${task.id}" deferred task-lint to Unit Gate due to pre-existing sibling/spine lint debt on base tree ${checkpointTreeOid.slice(0, 12)}`,
        );
        const lintIdx = allResults.findIndex((r) => r.gateName === `task-lint:${task.id}`);
        if (lintIdx >= 0) {
          allResults[lintIdx] = {
            ...allResults[lintIdx]!,
            passed: true,
            deferred: true,
            deferralReason: 'Pre-existing sibling/spine lint debt on base tree; deferred to Unit Gate',
            findings: [],
          };
        }
        remainingFailedResults = allResults.filter((r) => !r.passed);
        effectiveSummaryPassed = remainingFailedResults.length === 0;
      }
    }

    if (!effectiveSummaryPassed) {
      // Lazy, language-agnostic baseline probe: if Step B attempt 1 fails `task-build`
      // and prior leaf wiring deltas were applied, test whether the base tree + prior
      // wiring already fails to compile without this leaf's changes so we fail fast
      // instead of burning retries on an innocent leaf.
      const buildFailed = remainingFailedResults.some((r) => r.gateName === `task-build:${task.id}`);
      const failedBuild = remainingFailedResults.find((r) => r.gateName === `task-build:${task.id}`);
      const failurePaths = failedBuild ? diagnosticPaths(failedBuild) : [];
      const unownedFailure = failurePaths.length > 0 && failurePaths.some((path) => !allowedWritePaths.some((owned) => isPathInsidePrefix(path, owned)));
      const authoredFailure = failurePaths.some((path) => allowedWritePaths.some((owned) => isPathInsidePrefix(path, owned)));
      if (
        !ownsFullUnit
        && attempt === 1
        && buildFailed
        && buildTpl
        && !authoredFailure
        && (livePriorLeafWiringDeltas.length > 0 || tempLeafWiringApplied || unownedFailure)
      ) {
        const probeGate = createCommandGate({
          name: `base-wiring-probe:${task.id}`,
          tier: 1,
          kind: 'build',
          command: applyOffline(ctx, expandUnitCommand(buildTpl, unitPkg)),
          cwd: worktreePath,
          sandbox: ctx.sandbox,
          env,
          writableRoots,
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
        });
        const key = `${unit.id}:build:${checkpointTreeOid}:${JSON.stringify(livePriorLeafWiringDeltas)}:${applyOffline(ctx, expandUnitCommand(buildTpl, unitPkg))}:${ctx.cacheKey ?? ''}`;
        const baseline = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher, checkpointTreeOid);
        const baselineWired = (await baseline.snapshotVerificationView(() => applyTemporaryUnitWiring({
          ctx, worktreePath, unitTargetPath: unit.targetPath, treeOid: checkpointTreeOid,
          wiringDeltas: livePriorLeafWiringDeltas, options: wiringOptions,
        }))).treeOid;
        const probeResult = await probeUnitBaseline(ctx, key, async () => withVerificationTree(
          await probeGate.run({ treeOid: checkpointTreeOid }),
          baselineWired,
        ));
        const probePaths = diagnosticPaths(probeResult);
        if (!probeResult.passed && !probeResult.evidence?.['timedOut'] && (failurePaths.length === 0 || probePaths.length === 0 || failurePaths.some((path) => probePaths.includes(path)))) {
          if (input.onBaselineRepair && probePaths.length > 0) {
            const repaired = await input.onBaselineRepair(key, probeResult, probePaths);
            if (repaired && repaired !== checkpointTreeOid) {
              lastValidAttemptTreeOid = await overlayScopedDelta(
                ctx.gitRepo, checkpointTreeOid, candidateTreeOid, repaired, allowedWritePaths,
              );
              checkpointTreeOid = repaired;
              skipTempWiringRestore = true;
              await ctx.gitRepo.materializeTreeToDir(lastValidAttemptTreeOid, worktreePath);
              priorAttemptFiles.splice(0, priorAttemptFiles.length, ...authoredDelta.added, ...authoredDelta.modified);
              attempt -= 1;
              continue;
            }
          }
          await ctx.gitRepo.materializeTreeToDir(checkpointTreeOid, worktreePath).catch(() => undefined);
          skipTempWiringRestore = true;
          const probeDiag = buildDiagnosticPack([probeResult]);
          const probeError =
            `Pre-existing host/prior-leaf wiring failure in unit "${unit.id}" (baseline build without leaf "${task.id}" failed on tree ${checkpointTreeOid.slice(0, 12)}): ${probeDiag.summary}`;
          ctx.logger.error(probeError);
          recordGateResultsToLedger(ctx, generation, 'task', task.id, [...allResults, probeResult]);
          ctx.progress.onTaskFailed(task.id, unit.id, probeError);
          await ctx.progress.writeSnapshot(ctx.stateDir);
          throw new Error(probeError);
        }
        await ctx.gitRepo.materializeTreeToDir(candidateTreeOid, worktreePath);
      }

      recordGateResultsToLedger(ctx, generation, 'task', task.id, allResults);
      const pack = buildDiagnosticPack(remainingFailedResults, { unifiedDiff });
      lastError = pack.summary;
      ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${effectiveMaxAttempts} failed gates: ${pack.summary}`);
      const failedBuildOrTestOnly = remainingFailedResults.every(
        (r) =>
          r.evidence?.['gateKind'] === 'build'
          || r.evidence?.['gateKind'] === 'test'
          || r.evidence?.['gateKind'] === 'lint',
      );
      lastFailureWasLocalized = failedBuildOrTestOnly;
      await ctx.gitRepo.pinAttemptTree(task.id, candidateTreeOid).catch(() => undefined);
      ctx.ledger.recordAttempt(generation, {
        attemptId: `${task.id}:g${generation}:a${attempt}:${randomUUID().slice(0, 6)}`,
        taskId: task.id,
        baseCommit: checkpointTreeOid,
        authoredTree: candidateTreeOid,
        status: 'failed',
        diagnostic: {
          reason: pack.summary,
          summary: pack.summary,
          ...(pack.commandOutput ? { commandOutput: pack.commandOutput } : {}),
          ownedPaths: task.ownedPaths,
          findings: pack.findings,
          ...(frozenTaskAuditQueue ? { frozenTaskAuditQueue } : {}),
        },
      });
      // Keep the unit-scoped candidate tree materialized in worktreePath so the next
      // attempt patches files in-place instead of rewriting from scratch.
      lastValidAttemptTreeOid = candidateTreeOid;
      priorAttemptFiles.splice(0, priorAttemptFiles.length, ...authoredDelta.added, ...authoredDelta.modified);
      diagnosticPack = {
        attempt,
        reason: pack.summary,
        commandOutput: pack.commandOutput ?? pack.summary,
        findings: pack.findings,
      };
      continue;
    }

    // Calibrated Pillar 4 task risk evaluation (hard-risk signals only!)
    const testResult = allResults.find((r) => r.evidence?.['gateKind'] === 'test');
    let independentTestsPassed = (task.id.startsWith('spine:') || task.id.startsWith('integrate:'))
      && typeof testResult?.evidence?.['testsPassed'] === 'number' ? testResult.evidence['testsPassed'] as number : 0;
    if (testResult?.passed && launched.output.testFiles.length > 0) {
      const names = testResult.evidence?.['testNames'];
      if (Array.isArray(names) && names.some((name) => typeof name === 'string' && launched.output.testFiles.some((path) => name.includes(basename(path, extname(path)))))) {
        independentTestsPassed = 1;
      }
    }
    const publicBoundaryPaths = resolveUnitPublicBoundaryPaths(plan, unit, manifests);
    const risk = evaluateTaskRisk({
      planHash: plan.planHash,
      treeOid: candidateTreeOid,
      task,
      auditMode: ctx.spec.verification.auditMode,
      sampleRate: ctx.spec.verification.sampleRate,
      authoredDelta,
      unifiedDiff,
      independentTestsPassed,
      languagePack: ctx.languagePack,
      publicBoundaryPaths,
      preferLiveDiffForConcurrency: true,
    });

    if (risk.requiresImmediateAudit) {
      audited = true;
      totalTaskAudits += 1;
      const auditStart = Date.now();
      const isTaskReaudit = frozenTaskAuditQueue !== undefined && frozenTaskAuditQueue.length > 0;
      const auditExtraSections: Record<string, string> = {
        'Audit Risk Triggers': risk.reasons.join(', '),
        'Tree OID': candidateTreeOid,
        ...buildUnitStructuralGuidance(unit),
      };
      if (!ownsFullUnit) {
        auditExtraSections['Wide-Unit Leaf Wiring'] =
          `This task is a parallel Wide-Unit Step B leaf restricted to its owned files (\`${allowedWritePaths.join('`, `')}\`). Crate-root module declarations have been temporarily wired in this worktree for leaf build/test verification and will be finalized in Step C. Do NOT fail this task for crate-root re-exports or barrel edits outside its owned paths.`;
      }
      if (isTaskReaudit) {
        auditExtraSections['Task Re-Audit Scope'] =
          'Re-audit ONLY the frozen finding queue F_0 below. Verify whether each finding in F_0 has been resolved. Report a new finding ONLY if you provide a concrete `causedByChange` referencing a file/symbol modified in the implementer retry diff — unlinked pre-existing findings are dropped by the host.';
        auditExtraSections['Prior Task Audit Findings (Frozen Queue F_0)'] = frozenTaskAuditQueue!
          .map((f) => `- [${f.severity}/${f.category}] \`${f.id}\`${f.filePath ? ` (${f.filePath}${f.line ? `:${f.line}` : ''})` : ''}: ${f.message}`)
          .join('\n');
      }
      const auditPrompt = await ctx.promptAssembler.assemble({
        role: 'auditor',
        unitId: unit.id,
        maxDynamicBytes: STAGE3_MAX_DYNAMIC_BYTES,
        taskContext: {
          task,
          ...(sourceFiles.length > 0 ? { sourceFiles } : {}),
          ...(sourceCoverage ? { sourceCoverage } : {}),
          targetFiles: [...authoredDelta.added, ...authoredDelta.modified],
          extraSections: auditExtraSections,
        },
      });
      const auditRes = await launchStageAgent(ctx, {
        role: 'auditor',
        stage: 3,
        generation,
        prompt: auditPrompt,
        workspace: worktreePath,
        taskId: task.id,
        unitId: unit.id,
        attempt,
      });

      let rawAudit: GateResult = withVerificationTree(auditRes.ok
        ? auditorOutputToGateResult(`task-audit:${task.id}`, 1, candidateTreeOid, Date.now() - auditStart, auditRes.output)
        : {
            gateName: `task-audit:${task.id}`,
            tier: 1,
            passed: false,
            treeOid: candidateTreeOid,
            durationMs: Date.now() - auditStart,
            findings: [{ id: `task-audit:${task.id}:error`, severity: 'critical', category: 'audit-error', message: auditRes.error }],
            evidence: { gateKind: 'semantic-audit', status: 'failed' },
          }, verificationTreeOid);

      if (auditRes.ok && isTaskReaudit) {
        const retryDiffs = lastAuditedTreeOid
          ? await ctx.gitRepo.diffTrees(lastAuditedTreeOid, candidateTreeOid)
          : diffs;
        const retryPatch = lastAuditedTreeOid
          ? await ctx.gitRepo.diffTreesPatch(lastAuditedTreeOid, candidateTreeOid).catch(() => '')
          : '';
        const diffInfo: ChangedDiffInfo | undefined = retryPatch ? extractChangedDiffInfo(retryPatch) : undefined;
        const retryChangedFiles = new Set<string>(
          retryDiffs.length > 0
            ? retryDiffs.map((d) => d.path)
            : [...authoredDelta.added, ...authoredDelta.modified],
        );
        const frozenIds = new Set(frozenTaskAuditQueue!.map((f) => f.id));
        const causal = filterCausalReauditFindings(
          rawAudit.findings,
          frozenIds,
          retryChangedFiles,
          diffInfo?.changedSymbols ?? new Set<string>(),
          diffInfo?.changedLinesByFile,
        );
        const blockingRetained = causal.retainedFindings.filter(isBlockingFinding);
        rawAudit = {
          ...rawAudit,
          passed: blockingRetained.length === 0,
          findings: [...causal.retainedFindings],
        };
      }

      const auditRunner = new GateRunner({ waivers: policy.waivers });
      const enforcedAudit = await auditRunner.runAll(candidateTreeOid, [
        { name: rawAudit.gateName, tier: 1, gateKind: 'semantic-audit', run: async () => rawAudit },
      ]);
      allResults.push(...enforcedAudit.results);
      recordGateResultsToLedger(ctx, generation, 'task', task.id, allResults);

      if (enforcedAudit.passed) {
        taskAuditPassedCleanly = true;
      }

      if (!enforcedAudit.passed) {
        // Dispatch auditor-requested cross-unit ApiChangeRequest (Issue 8) before retrying task
        const auditorApiReq = auditRes.ok ? auditRes.output.apiChangeRequest : undefined;
        let apiEvoNote = '';
        let apiEvoChangelogDiff: string | undefined;
        let rebasedOnAuditorRequest = false;
        let effectiveCandidateTreeOid = candidateTreeOid;
        const auditorSelfRefErr =
          auditorApiReq && !ownsFullUnit && auditorApiReq.targetUnit === unit.id
            ? isUnmergedLeafSelfReference(auditorApiReq, allowedWritePaths)
            : undefined;
        if (auditorSelfRefErr) {
          ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${effectiveMaxAttempts}: rejected invalid auditor local spine request at $0: ${auditorSelfRefErr}`);
          apiEvoNote = ` ${auditorSelfRefErr}`;
        } else if (auditorApiReq) {
          const budgetCheck = apiBudget.tryAcquire(auditorApiReq, apiBudgetScope);
          if (!budgetCheck.allowed) {
            ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${effectiveMaxAttempts}: auditor apiChangeRequest not dispatched: ${budgetCheck.reason}`);
            apiEvoNote = ` ${budgetCheck.reason!}. Resolve the audit findings strictly within your owned files.`;
          } else {
            const oldCheckpointTreeOid = checkpointTreeOid;
            const evo = await dispatchApiChangeRequest(auditorApiReq, attempt);
            apiBudget.recordOutcome(evo.merged, apiBudgetScope);
            if (evo.merged) {
              checkpointTreeOid = evo.nextCheckpointTreeOid;
              const rebasedCandidateTreeOid = await overlayScopedDelta(
                ctx.gitRepo,
                oldCheckpointTreeOid,
                candidateTreeOid,
                checkpointTreeOid,
                allowedWritePaths,
              );
              await ctx.gitRepo.materializeTreeToDir(rebasedCandidateTreeOid, worktreePath);
              effectiveCandidateTreeOid = rebasedCandidateTreeOid;
              rebasedOnAuditorRequest = true;
              apiEvoChangelogDiff = evo.changelogDiff;
              effectiveMaxAttempts += 1;
              apiEvoNote = ` ${evo.summaryNote} per auditor request.`;
            } else {
              const rejectMsg = `Auditor API change request for "${auditorApiReq.targetUnit}" rejected: ${evo.error ?? 'unknown error'}. Resolve the audit findings strictly within your owned files.`;
              ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${effectiveMaxAttempts}: ${rejectMsg}`);
              apiEvoNote = ` ${rejectMsg}`;
            }
          }
        }
        const pack = buildDiagnosticPack(enforcedAudit.failedResults, { unifiedDiff });
        lastError = pack.summary;
        const findingCount = enforcedAudit.failedResults.reduce((s, r) => s + r.findings.length, 0);
        lastFailureWasLocalized = findingCount > 0 && findingCount <= 2;
        const blocking = auditRes.ok
          ? enforcedAudit.failedResults
              .flatMap((r) => r.findings)
              .filter(
                (f) =>
                  isBlockingFinding(f)
                  && f.category !== 'audit-error'
                  && f.category !== 'empty-coverage',
              )
          : [];
        if (auditRes.ok) {
          if (!rebasedOnAuditorRequest) {
            taskAuditFailures += 1;
          }
          // Freeze F_0 once on Sweep 1 so re-audit cannot expand or replace the frozen queue
          if (!frozenTaskAuditQueue && blocking.length > 0) {
            frozenTaskAuditQueue = blocking;
          }
          lastAuditedTreeOid = effectiveCandidateTreeOid;
        }
        const maxTaskAuditRounds = ctx.spec.verification.maxAuditRounds;
        const maxTotalTaskAudits = maxTaskAuditRounds + 2;
        const deferContestedAuditToUnitGate =
          auditRes.ok
          && !rebasedOnAuditorRequest
          && blocking.length > 0
          && (
            taskAuditFailures > maxTaskAuditRounds
            || totalTaskAudits >= maxTotalTaskAudits
            || (attempt >= effectiveMaxAttempts && taskAuditFailures >= 2)
          );

        if (deferContestedAuditToUnitGate) {
          for (const f of blocking) {
            const obId = `audit-debt:${unit.id}:task:${task.id}:${f.id}`;
            if (!ctx.obligationLedger.get(obId)) {
              const seeded = ctx.obligationLedger.seed([
                {
                  id: obId,
                  kind: 'audit-debt',
                  subject: `[${f.category}] ${f.filePath ?? unit.targetPath}: ${f.message}`,
                  ownerTaskId: task.id,
                  unitId: unit.id,
                },
              ]);
              for (const rec of seeded) ctx.ledger.upsertObligation(generation, rec);
            }
          }
          ctx.logger.warn(
            `Task "${task.id}" deterministic gates passed; deferring ${blocking.length} contested task-audit finding(s) to unit "${unit.id}" Unit Gate as tracked audit-debt after ${taskAuditFailures} audit sweep(s)`,
          );
        } else {
          ctx.logger.warn(`Task "${task.id}" attempt ${attempt}/${effectiveMaxAttempts} failed task-audit: ${pack.summary}`);
          await ctx.gitRepo.pinAttemptTree(task.id, effectiveCandidateTreeOid).catch(() => undefined);
          ctx.ledger.recordAttempt(generation, {
            attemptId: `${task.id}:g${generation}:a${attempt}:${randomUUID().slice(0, 6)}`,
            taskId: task.id,
            baseCommit: checkpointTreeOid,
            authoredTree: effectiveCandidateTreeOid,
            status: 'failed',
            diagnostic: {
              reason: `${pack.summary}${apiEvoNote}`,
              summary: pack.summary,
              ...(pack.commandOutput ? { commandOutput: pack.commandOutput } : {}),
              ownedPaths: task.ownedPaths,
              findings: pack.findings,
              ...(frozenTaskAuditQueue ? { frozenTaskAuditQueue } : {}),
            },
          });
          if (rebasedOnAuditorRequest) {
            skipTempWiringRestore = true;
          }
          // Keep candidate files materialized in worktreePath so the next attempt patches
          // the frozen F_0 audit findings directly instead of rewriting from scratch.
          lastValidAttemptTreeOid = effectiveCandidateTreeOid;
          priorAttemptFiles.splice(0, priorAttemptFiles.length, ...authoredDelta.added, ...authoredDelta.modified);
          diagnosticPack = {
            attempt,
            reason: `${pack.summary}${apiEvoNote}`,
            commandOutput: pack.commandOutput ?? pack.summary,
            findings: pack.findings,
            ...(apiEvoChangelogDiff ? { failedDiff: apiEvoChangelogDiff } : {}),
          };
          continue;
        }
      }
    } else {
      allResults.push(withVerificationTree({
        gateName: `task-audit:${task.id}`,
        tier: 1,
        passed: true,
        treeOid: candidateTreeOid,
        durationMs: 0,
        findings: [],
        deferred: true,
        ...(risk.deferralReason ? { deferralReason: risk.deferralReason } : {}),
        evidence: {
          gateKind: 'semantic-audit',
          status: 'deferred',
          riskScore: risk.riskScore,
          sampleHashValue: risk.sampleHashValue,
        },
      }, verificationTreeOid));
      recordGateResultsToLedger(ctx, generation, 'task', task.id, allResults);
    }
    } finally {
      if (tempLeafWiringApplied && !skipTempWiringRestore) {
        await candidate.restore().catch(() => undefined);
      }
    }

    // Identify placeholder obligations satisfied by this task (discharged only after
    // the durable unit WIP checkpoint commits so a crash never leaves orphaned discharges).
    const dischargedObligationIds: string[] = [];
    for (const ob of ctx.obligationLedger.list({ kind: 'skeleton-placeholder', status: 'open', unitId: unit.id })) {
      const matchesExplicit = launched.output.dischargedPlaceholders.some(
        (p) => ob.id === p || ob.subject === p || ob.subject.endsWith(`:${p}`),
      );
      const ownedByThisTask = ob.ownerTaskId === task.id;
      if (matchesExplicit || ownedByThisTask) {
        dischargedObligationIds.push(ob.id);
      }
    }

    let auditedFileBlobs: Record<string, string> | undefined;
    if (taskAuditPassedCleanly) {
      const finalEntries = candidateEntries ?? (await ctx.gitRepo.readTreeEntries(candidateTreeOid));
      const blobs: Record<string, string> = {};
      for (const rel of [...authoredDelta.added, ...authoredDelta.modified]) {
        const entry = finalEntries.get(rel);
        if (entry) blobs[normPath(rel)] = entry.oid;
      }
      if (Object.keys(blobs).length > 0) auditedFileBlobs = blobs;
    }

    return {
      treeOid: candidateTreeOid,
      baseTreeOid: checkpointTreeOid,
      authoredDelta,
      attempts: attempt,
      audited,
      dischargedObligationIds,
      ...(effectiveWiringDelta !== undefined ? { wiringDelta: effectiveWiringDelta } : {}),
      ...(auditedFileBlobs !== undefined ? { auditedFileBlobs } : {}),
      ...(deferredParallelTestRaceNote !== undefined ? { deferredParallelTestRaceNote } : {}),
    };
  }

  await ctx.gitRepo.materializeTreeToDir(checkpointTreeOid, worktreePath).catch(() => undefined);
  ctx.progress.onTaskFailed(task.id, unit.id, lastError);
  await ctx.progress.writeSnapshot(ctx.stateDir);
  throw new Error(`Task "${task.id}" in unit "${unit.id}" failed after ${effectiveMaxAttempts} attempt(s): ${lastError}`);
}

/**
 * Commit post-checkpoint side effects for a task whose tree has already been
 * durably saved onto `gen-<G>/unit-wip/<unitId>`. Safe to replay on resume.
 */
export async function finalizeVerifiedTask(input: {
  readonly ctx: PipelineContext;
  readonly generation: number;
  readonly unitId: string;
  readonly taskId: string;
  readonly res: RunTaskOnBranchResult;
  readonly checkpointTreeOid: string;
}): Promise<void> {
  const { ctx, generation, unitId, taskId, res, checkpointTreeOid } = input;
  for (const obId of res.dischargedObligationIds) {
    const ob = ctx.obligationLedger.get(obId);
    if (ob && ob.status === 'open') {
      const updated = ctx.obligationLedger.discharge(ob.id, checkpointTreeOid, `Discharged by task ${taskId}`);
      ctx.ledger.upsertObligation(generation, updated);
    }
  }
  ctx.ledger.recordAttempt(generation, {
    attemptId: `${taskId}:g${generation}:a${res.attempts}:passed:${randomUUID().slice(0, 6)}`,
    taskId,
    baseCommit: res.baseTreeOid,
    authoredTree: res.treeOid,
    status: 'passed',
  });
  ctx.ledger.markTaskWipCompleted(generation, taskId, unitId, true);
  await ctx.gitRepo.clearAttemptRef(taskId).catch(() => undefined);
  ctx.progress.onTaskCompleted(taskId, unitId);
  await ctx.progress.writeSnapshot(ctx.stateDir);
  ctx.logger.info(
    `Stage 3 completed task "${taskId}" in unit "${unitId}" in ${res.attempts} attempt(s)${res.audited ? ' (audited)' : ' (audit deferred)'}`,
  );
}

/**
 * Execute a Wide-Unit Step B leaf task in an isolated worktree and merge its
 * delta into `localQueue`, handling concurrent `StaleUnitEpochError` rebases
 * via deterministic `$0`-LLM re-verification and bounded re-adaptation.
 */
export async function runAndMergeStepBLeaf(input: {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly unit: CompilationUnitSpec;
  readonly task: TaskSpec;
  readonly generation: number;
  readonly localQueue: UnitLocalMergeQueue;
  readonly apiEvolution: ApiEvolutionCoordinator;
  readonly apiBudget: ApiEvolutionBudget;
  readonly workspacePackageNames: readonly string[];
  readonly getPriorLeafWiringDeltas: () => readonly DeclarativeWiringDelta[];
  readonly rebaseUnitStepB: () => Promise<{ readonly treeOid: string; readonly epoch: number }>;
  readonly evolveLocalSpine: (
    requestingTaskId: string,
    req: ApiChangeRequest,
  ) => Promise<{
    readonly merged: boolean;
    readonly treeOid?: string;
    readonly epoch?: number;
    readonly changelogDiff?: string;
    readonly error?: string;
  }>;
  readonly onPersistLeafMerge: (leafRes: RunTaskOnBranchResult, nextTreeOid: string) => Promise<string>;
  readonly onPersistBaselineRepair?: (treeOid: string) => Promise<string>;
  readonly shouldStop?: () => boolean;
}): Promise<void> {
  const {
    ctx,
    plan,
    unit,
    task,
    generation,
    localQueue,
    apiEvolution,
    apiBudget,
    workspacePackageNames,
    getPriorLeafWiringDeltas,
    rebaseUnitStepB,
    evolveLocalSpine,
    onPersistLeafMerge,
    shouldStop,
  } = input;
  const wiringOptions = buildUnitWiringDepConstraints(plan, unit);
  const maxEpochRetries = apiBudget.maxEvolutions + 2;
  const tip = localQueue.getTip();
  let leafEpoch = tip.epoch;
  let leafBaseTreeOid = tip.treeOid;
  const leafAllowedPaths = task.ownedPaths.length > 0 ? task.ownedPaths : [unit.targetPath];
  const leafLease = await ctx.worktreePool.acquire(tip.forkCommit, {
    leaseId: `leaf-${task.id.replace(/[^A-Za-z0-9._-]+/g, '_')}-${randomUUID().slice(0, 6)}`,
    cacheSeed: ctx.languagePack.cacheSeed,
    cacheKey: ctx.cacheKey,
  });
  if (leafLease.cacheDir) {
    await ensureDir(leafLease.cacheDir);
  }

  try {
    const stepBOnUnitRebased = async (): Promise<{ readonly rebasedTreeOid: string }> => {
      const res = await rebaseUnitStepB();
      leafBaseTreeOid = res.treeOid;
      leafEpoch = res.epoch;
      await ctx.gitRepo.materializeTreeToDir(leafBaseTreeOid, leafLease.path);
      return { rebasedTreeOid: leafBaseTreeOid };
    };
    const stepBOnLocalSpineEvolution = async (
      req: ApiChangeRequest,
    ): Promise<{
      readonly merged: boolean;
      readonly rebasedTreeOid?: string;
      readonly changelogDiff?: string;
      readonly error?: string;
    }> => {
      const res = await evolveLocalSpine(task.id, req);
      if (!res.merged || !res.treeOid || res.epoch === undefined) {
        return { merged: false, ...(res.error ? { error: res.error } : {}) };
      }
      leafBaseTreeOid = res.treeOid;
      leafEpoch = res.epoch;
      await ctx.gitRepo.materializeTreeToDir(leafBaseTreeOid, leafLease.path);
      return {
        merged: true,
        rebasedTreeOid: res.treeOid,
        ...(res.changelogDiff ? { changelogDiff: res.changelogDiff } : {}),
      };
    };

    await ctx.gitRepo.materializeTreeToDir(leafBaseTreeOid, leafLease.path);
    let activeLeafRes = await runTaskOnUnitBranch({
      ctx,
      plan,
      unit,
      task,
      worktreePath: leafLease.path,
      env: leafLease.env,
      cacheDir: leafLease.cacheDir,
      allowedWritePaths: leafAllowedPaths,
      checkpointTreeOid: leafBaseTreeOid,
      apiEvolution,
      apiBudget,
      onUnitRebased: stepBOnUnitRebased,
      onLocalSpineEvolution: stepBOnLocalSpineEvolution,
      workspacePackageNames,
      getPriorLeafWiringDeltas,
      shouldStop,
      onBaselineRepair: async (key, result, paths) => {
        let repairs = baselineRepairs.get(ctx);
        if (!repairs) { repairs = new Map(); baselineRepairs.set(ctx, repairs); }
        const existing = repairs.get(key);
        if (existing) return existing.then((repaired) => {
          if (repaired) { leafBaseTreeOid = repaired; leafEpoch = localQueue.getTip().epoch; }
          return repaired;
        });
        const repair = (async () => {
          const owner = plan.tasks.find((candidate) => candidate.unitId === unit.id && candidate.id !== task.id && candidate.ownedPaths.some((owned) => paths.some((path) => isPathInsidePrefix(path, owned))));
          const seam = paths.filter((path) => isPathInsidePrefix(path, unit.targetPath) && /(?:^|\/)(?:lib|mod)\.[^/]+$/.test(path));
          if (!owner && seam.length === 0) return undefined;
          const ownedPaths = owner?.ownedPaths.filter((owned) => paths.some((path) => isPathInsidePrefix(path, owned))) ?? seam;
          const base = localQueue.getTip();
          await ctx.gitRepo.materializeTreeToDir(base.treeOid, leafLease.path);
          await applyTemporaryUnitWiring({ ctx, worktreePath: leafLease.path, unitTargetPath: unit.targetPath, treeOid: base.treeOid, wiringDeltas: getPriorLeafWiringDeltas(), options: wiringOptions });
          const wired = await ctx.gitRepo.writeTreeFromDir(leafLease.path, ctx.excludeMatcher);
          const repaired = await new UnitRepairEngine(ctx).bounded({
            unit, label: 'Shared baseline repair', gatePrefix: 'baseline-repair', worktreePath: leafLease.path,
            env: leafLease.env, cacheDir: leafLease.cacheDir, pureTreeOid: base.treeOid, wiredTreeOid: wired,
            extraSections: { 'Shared Baseline': 'Repair only the attributed owning task or shared seam; do not modify the innocent leaf.' },
            initialReason: `Shared baseline failure: ${buildDiagnosticPack([result]).summary}`, initialCommandOutput: buildDiagnosticPack([result]).commandOutput ?? '',
            initialFindings: result.findings, requireDiff: true, allowedPaths: ownedPaths,
          });
          const merged = await localQueue.mergeLeafDelta({
            taskId: owner?.id ?? `spine:${unit.id}`, baseTreeOid: base.treeOid, leafTreeOid: repaired, ownedPaths,
            ...(input.onPersistBaselineRepair ? { onBeforeAdvance: ({ nextTreeOid }) => input.onPersistBaselineRepair!(nextTreeOid) } : {}),
          });
          leafBaseTreeOid = merged.treeOid;
          leafEpoch = localQueue.getTip().epoch;
          return merged.treeOid;
        })();
        repairs.set(key, repair);
        return repair;
      },
    });

    for (let epochAttempt = 0; epochAttempt <= maxEpochRetries; epochAttempt++) {
      try {
        const merged = await localQueue.mergeLeafDelta({
          taskId: task.id,
          baseTreeOid: leafBaseTreeOid,
          leafTreeOid: activeLeafRes.treeOid,
          ownedPaths: task.ownedPaths,
          expectedEpoch: leafEpoch,
          onBeforeAdvance: ({ nextTreeOid }) => onPersistLeafMerge(activeLeafRes, nextTreeOid),
        });
        await finalizeVerifiedTask({
          ctx,
          generation,
          unitId: unit.id,
          taskId: task.id,
          res: activeLeafRes,
          checkpointTreeOid: merged.treeOid,
        });
        return;
      } catch (err) {
        if (!(err instanceof StaleUnitEpochError) || epochAttempt >= maxEpochRetries) {
          throw err;
        }
        ctx.logger.info(
          `Step B leaf "${task.id}" in unit "${unit.id}" hit stale unit epoch (expected=${err.expectedEpoch}, actual=${err.actualEpoch}); rebasing and re-verifying against updated unit tip`,
        );
        const freshTip = err.currentTip;
        const rebasedLeafTreeOid = await overlayScopedDelta(
          ctx.gitRepo,
          leafBaseTreeOid,
          activeLeafRes.treeOid,
          freshTip.treeOid,
          leafAllowedPaths,
        );
        await ctx.gitRepo.materializeTreeToDir(rebasedLeafTreeOid, leafLease.path);
        const rebasedCandidate = new CandidateWorkspace(ctx.gitRepo, leafLease.path, ctx.excludeMatcher, rebasedLeafTreeOid);
        const wired = await rebasedCandidate.snapshotVerificationView(() => applyTemporaryUnitWiring({
          ctx,
          worktreePath: leafLease.path,
          unitTargetPath: unit.targetPath,
          treeOid: rebasedLeafTreeOid,
          wiringDeltas: getPriorLeafWiringDeltas(),
          ...(activeLeafRes.wiringDelta
            ? { activeWiringDelta: { delta: activeLeafRes.wiringDelta, authoredDelta: activeLeafRes.authoredDelta } }
            : {}),
          options: wiringOptions,
        }));

        const health = await verificationService(ctx).unit({
          ctx,
          unit,
          worktreePath: leafLease.path,
          treeOid: rebasedLeafTreeOid,
          packageName: await resolveUnitPackageName(ctx.languagePack, leafLease.path, unit, (path) => rebasedCandidate.readUnitFile(unit.targetPath, path, 'wired')),
          env: leafLease.env,
          cacheDir: leafLease.cacheDir,
          namePrefix: 'wip-health',
          tier: 1,
        });
        if (health.results.length > 0) {
          recordGateResultsToLedger(ctx, generation, 'task', task.id, health.results.map((result) => withVerificationTree(result, wired.treeOid)));
        }
        await rebasedCandidate.restore();

        leafBaseTreeOid = freshTip.treeOid;
        leafEpoch = freshTip.epoch;

        if (health.passed) {
          const rebasedDiffs = await ctx.gitRepo.diffTrees(freshTip.treeOid, rebasedLeafTreeOid);
          activeLeafRes = {
            ...activeLeafRes,
            baseTreeOid: freshTip.treeOid,
            treeOid: rebasedLeafTreeOid,
            authoredDelta: authoredDeltaFromDiffs(rebasedDiffs),
          };
          continue;
        }

        const failPack = buildDiagnosticPack(health.failedResults);
        const failExcerpt = formatDiagnosticExcerpt(failPack);
        ctx.logger.warn(
          `Step B leaf "${task.id}" failed deterministic re-verification after unit rebase: ${failPack.summary}${failExcerpt ? ` | ${failExcerpt}` : ''}`,
        );
        if (shouldStop?.()) {
          ctx.logger.info(
            `Step B leaf "${task.id}" skipping bounded re-adaptation during unit "${unit.id}" drain`,
          );
          return;
        }
        activeLeafRes = await runTaskOnUnitBranch({
          ctx,
          plan,
          unit,
          task,
          worktreePath: leafLease.path,
          env: leafLease.env,
          cacheDir: leafLease.cacheDir,
          allowedWritePaths: leafAllowedPaths,
          checkpointTreeOid: leafBaseTreeOid,
          apiEvolution,
          apiBudget,
          onUnitRebased: stepBOnUnitRebased,
          onLocalSpineEvolution: stepBOnLocalSpineEvolution,
          workspacePackageNames,
          getPriorLeafWiringDeltas,
          shouldStop,
          initialMaterialized: {
            treeOid: rebasedLeafTreeOid,
            files: [...activeLeafRes.authoredDelta.added, ...activeLeafRes.authoredDelta.modified],
            diagnosticPack: {
              attempt: 1,
              reason: `Unit "${unit.id}" rebased onto evolved upstream API while leaf "${task.id}" was in flight; adapt your already-materialized files to pass build/test: ${failPack.summary}`,
              commandOutput: failPack.commandOutput ?? failPack.summary,
              findings: failPack.findings,
            },
          },
        });
      }
    }
  } catch (err) {
    if (err instanceof StepBDrainStopError) {
      ctx.logger.info(
        `Step B leaf "${task.id}" in unit "${unit.id}" stopped cooperatively during sibling drain`,
      );
      return;
    }
    throw err;
  } finally {
    await leafLease.release();
  }
}
