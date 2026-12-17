import { launchStageAgent, runWithSpan } from '../runtime/context.js';
import type {
  UnitEditFinalizeContext,
  UnitRepairContext,
  UnitResolverLaunchContext,
} from '../runtime/capabilities.js';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AssembledPrompt } from '../../agents/index.js';
import type { CompilationUnitSpec, DeclarativeWiringDelta, GateFinding } from '../../spec/index.js';
import { buildDiagnosticPack, formatDiagnosticExcerpt, withVerificationTree } from '../../verification/index.js';
import { runRecordedGateExecution } from '../../verification/workspace/ledger.js';
import { verificationService, workspaceTreeGuard } from '../../verification/workspace/gates.js';
import { getMigrationPolicy } from '../../policy/index.js';
import { isPathInsideRoot } from '../../util/fs.js';
import { requireWorkspaceRestore } from '../../util/error-policy.js';
import { CandidateWorkspace } from '../../workspace/index.js';
import { applyDeclarativeWiring, type DeclarativeWiringOptions } from '../../languages/wiring.js';
import { isPathInsidePrefix, overlayScopedDelta } from '../../workspace/paths.js';

export async function finalizeScopedUnitEdit(input: {
  readonly ctx: UnitEditFinalizeContext;
  readonly unit: CompilationUnitSpec;
  readonly worktreePath: string;
  readonly baseTreeOid: string;
  readonly allowedPaths: readonly string[];
  readonly wiringDelta?: DeclarativeWiringDelta;
  readonly wiringOptions?: DeclarativeWiringOptions;
}): Promise<{
  readonly treeOid: string;
  readonly diffs: readonly { readonly path: string; readonly status: string }[];
  readonly violation?: string;
}> {
  const { ctx, unit, worktreePath, baseTreeOid, allowedPaths, wiringDelta, wiringOptions } = input;
  if (wiringDelta) {
    await applyDeclarativeWiring(
      worktreePath,
      wiringDelta,
      { added: [], modified: [], deleted: [] },
      ctx.languagePack,
      unit.targetPath,
      ctx.logger,
      wiringOptions,
    );
  }
  const candidate = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher);
  const treeOid = await candidate.snapshot({
    baseTreeOid, manifestPack: ctx.languagePack, lockfiles: { ownedPaths: allowedPaths, expectedPaths: allowedPaths },
  });
  const diffs = await candidate.diff(baseTreeOid);
  const violation = validateUnitScopedDiffs(unit, diffs, allowedPaths);
  return { treeOid, diffs, ...(violation ? { violation } : {}) };
}

export function validateUnitScopedDiffs(
  unit: CompilationUnitSpec,
  diffs: readonly { readonly path: string; readonly oldMode: string; readonly newMode: string }[],
  allowedPaths: readonly string[],
): string | undefined {
  const symlinks: string[] = [];
  const outside: string[] = [];
  for (const d of diffs) {
    if (d.newMode === '120000' || d.oldMode === '120000') {
      symlinks.push(d.path);
      continue;
    }
    const inAllowed = allowedPaths.some((p) => isPathInsidePrefix(d.path, p));
    if (!inAllowed) {
      outside.push(d.path);
    }
  }
  if (symlinks.length > 0) {
    return `Symlinks are prohibited in unit "${unit.id}": ${symlinks.join(', ')}`;
  }
  if (outside.length > 0) {
    return `Task edited files outside allowed paths (${allowedPaths.join(', ')}): ${outside.join(', ')}`;
  }
  return undefined;
}

export async function launchUnitResolver(input: {
  readonly ctx: UnitResolverLaunchContext;
  readonly unitId: string;
  readonly generation: number;
  readonly prompt: AssembledPrompt;
  readonly worktreePath: string;
  readonly writablePaths?: readonly string[];
  readonly cacheDir?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly attempt: number;
  readonly label: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}) {
  const writablePaths = input.writablePaths && await Promise.all(input.writablePaths.map(async (path) => {
    if (!isPathInsideRoot(input.worktreePath, path)) throw new Error(`Repair path outside worktree: ${path}`);
    let current = path;
    while (current !== input.worktreePath) {
      try {
        await stat(current);
        return current;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        current = dirname(current);
      }
    }
    return current;
  }));
  return runWithSpan(
    input.ctx,
    {
      stage: 3,
      kind: 'unit-resolver',
      unitId: input.unitId,
      label: input.label,
      ...(input.meta ? { meta: input.meta } : {}),
    },
    () =>
      launchStageAgent(input.ctx, {
        role: 'resolver',
        stage: 3,
        generation: input.generation,
        prompt: input.prompt,
        workspace: { path: input.worktreePath, cacheDir: input.cacheDir, env: input.env, writablePaths },
        unitId: input.unitId,
        attempt: input.attempt,
      }),
  );
}

/**
 * Shared bounded unit-scoped resolver loop (max 2 rounds, no `apiChangeRequest`
 * dispatch). Validates diffs strictly inside `unit.targetPath`, runs `unitBuild`
 * + `unitTest`, overlays ONLY the resolver's diffs onto `pureTreeOid` (zero
 * temp-wiring leakage), and fails closed by restoring `pureTreeOid` on error.
 */
export async function runBoundedUnitResolver(input: {
  readonly ctx: UnitRepairContext;
  readonly unit: CompilationUnitSpec;
  readonly label: string;
  readonly gatePrefix: string;
  readonly worktreePath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cacheDir?: string;
  readonly pureTreeOid: string;
  readonly wiredTreeOid: string;
  readonly extraSections: Readonly<Record<string, string>>;
  readonly initialReason: string;
  readonly initialCommandOutput: string;
  readonly initialFindings?: readonly GateFinding[];
  readonly requireDiff?: boolean;
  readonly allowedPaths?: readonly string[];
}): Promise<string> {
  const { ctx, unit, label, gatePrefix, worktreePath, env, cacheDir, pureTreeOid, wiredTreeOid } = input;
  const generation = ctx.getGeneration();
  const maxRounds = 2;
  let currentWiredTreeOid = wiredTreeOid;
  let lastError = input.initialReason;
  let lastCommandOutput: string | undefined = input.initialCommandOutput;
  let lastFindings: readonly GateFinding[] | undefined = input.initialFindings;
  const temporaryPaths = new Set((await ctx.gitRepo.diffTrees(pureTreeOid, wiredTreeOid)).map((d) => d.path));

  for (let round = 1; round <= maxRounds; round++) {
    const prompt = await ctx.promptAssembler.assemble({
      role: 'resolver',
      unitId: unit.id,
      taskContext: { targetFiles: input.allowedPaths ?? [unit.targetPath], extraSections: input.extraSections },
      diagnosticPack: {
        attempt: round,
        reason: `${label} for unit "${unit.id}" (round ${round}/${maxRounds}): ${lastError}`,
        commandOutput: lastCommandOutput ?? lastError,
        ...(lastFindings && lastFindings.length > 0 ? { findings: lastFindings } : {}),
      },
    });
    const resolved = await launchUnitResolver({
      ctx,
      unitId: unit.id,
      generation,
      prompt,
      worktreePath,
      cacheDir,
      env,
      attempt: round,
      label: `${label}: ${unit.id} (round ${round}/${maxRounds})`,
      meta: { round, phase: gatePrefix },
    });
    const disposition = getMigrationPolicy(ctx).repair.disposition({ ...resolved, cancelled: ctx.signal?.aborted, mode: 'bounded' });
    if (disposition === 'cancelled') {
      const cancelError = new Error(
        `${label} for unit "${unit.id}" cancelled: ${resolved.ok ? 'cancelled' : resolved.error}`,
      );
      await requireWorkspaceRestore(
        `${label} pure-tree restore on cancellation for unit "${unit.id}"`,
        () => ctx.gitRepo.materializeTreeToDir(pureTreeOid, worktreePath),
        { worktreePath, originalError: cancelError, logger: ctx.logger },
      );
      throw cancelError;
    }
    if (disposition === 'skip') {
      lastError = resolved.ok ? 'Resolver skipped' : resolved.error;
      lastCommandOutput = undefined;
      lastFindings = undefined;
      await requireWorkspaceRestore(
        `${label} wired-tree restore after skipped round for unit "${unit.id}"`,
        () => ctx.gitRepo.materializeTreeToDir(currentWiredTreeOid, worktreePath),
        { worktreePath, logger: ctx.logger },
      );
      continue;
    }
    if (disposition === 'reject-api') {
      lastError = `apiChangeRequest is disallowed during ${label} for unit "${unit.id}"; all fixes must stay inside "${unit.targetPath}"`;
      lastCommandOutput = undefined;
      lastFindings = undefined;
      ctx.logger.warn(lastError);
      await requireWorkspaceRestore(
        `${label} wired-tree restore after rejected apiChangeRequest for unit "${unit.id}"`,
        () => ctx.gitRepo.materializeTreeToDir(currentWiredTreeOid, worktreePath),
        { worktreePath, logger: ctx.logger },
      );
      continue;
    }

    const candidate = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher);
    const candidateWiredTreeOid = await candidate.snapshot({
      baseTreeOid: wiredTreeOid, manifestPack: ctx.languagePack,
      lockfiles: { ownedPaths: input.allowedPaths ?? [unit.targetPath], expectedPaths: input.allowedPaths ?? [unit.targetPath] },
    });
    const diffs = await candidate.diff(wiredTreeOid);
    const roundDiffs = await candidate.diff(currentWiredTreeOid);
    const temporaryEdits = diffs.filter((d) => temporaryPaths.has(d.path)).map((d) => d.path);
    const violation = validateUnitScopedDiffs(unit, diffs, input.allowedPaths ?? [unit.targetPath])
      ?? (temporaryEdits.length > 0
        ? `Resolver edited temporary verification wiring in unit "${unit.id}": ${temporaryEdits.join(', ')}`
        : undefined);
    if (violation || (input.requireDiff && diffs.length === 0) || (!resolved.ok && roundDiffs.length === 0)) {
      lastError =
        violation
        ?? (!resolved.ok ? resolved.error : `Resolver produced no edits inside "${unit.targetPath}"`);
      lastCommandOutput = undefined;
      lastFindings = undefined;
      ctx.logger.warn(`${label} round ${round}/${maxRounds} for unit "${unit.id}": ${lastError}`);
      await requireWorkspaceRestore(
        `${label} wired-tree restore after invalid edit for unit "${unit.id}"`,
        () => ctx.gitRepo.materializeTreeToDir(currentWiredTreeOid, worktreePath),
        { worktreePath, logger: ctx.logger },
      );
      continue;
    }

    const evolvedPureTreeOid = await overlayScopedDelta(ctx.gitRepo, wiredTreeOid, candidateWiredTreeOid, pureTreeOid, input.allowedPaths ?? [unit.targetPath]);
    const gates = await runRecordedGateExecution(ctx, generation, {
      stage: 3, kind: 'unit', id: unit.id, treeOid: evolvedPureTreeOid, verificationTreeOid: candidateWiredTreeOid,
    },
      () => verificationService(ctx).unit({
      ctx,
      unit,
      worktreePath,
      treeOid: evolvedPureTreeOid,
      assertTreeUnchanged: workspaceTreeGuard(ctx, { path: worktreePath }, candidateWiredTreeOid),
      readUnitFile: (path) => candidate.readUnitFile(unit.targetPath, path),
      env,
      cacheDir,
      namePrefix: gatePrefix,
      tier: 1,
      includeLint: false,
      }), summary => summary.results.map(result => withVerificationTree(result, candidateWiredTreeOid)));
    const results = gates.results;
    if (gates.passed) {
      await requireWorkspaceRestore(
        `${label} pure-tree restore after passing repair for unit "${unit.id}"`,
        () => ctx.gitRepo.materializeTreeToDir(evolvedPureTreeOid, worktreePath),
        { worktreePath, logger: ctx.logger },
      );
      return evolvedPureTreeOid;
    }

    currentWiredTreeOid = candidateWiredTreeOid;
    const pack = buildDiagnosticPack(results.filter((result) => !result.passed));
    const excerpt = formatDiagnosticExcerpt(pack);
    ctx.logger.warn(
      `${label} round ${round}/${maxRounds} for unit "${unit.id}" failed gates: ${pack.summary}${excerpt ? ` | ${excerpt}` : ''}`,
    );
    lastError = pack.summary;
    lastCommandOutput = pack.commandOutput;
    lastFindings = pack.findings;
  }

  const exhaustError = new Error(
    `${label} failed for unit "${unit.id}" after ${maxRounds} round(s): ${lastError}`,
  );
  await requireWorkspaceRestore(
    `${label} pure-tree restore after exhausting rounds for unit "${unit.id}"`,
    () => ctx.gitRepo.materializeTreeToDir(pureTreeOid, worktreePath),
    { worktreePath, originalError: exhaustError, logger: ctx.logger },
  );
  throw exhaustError;
}

/** Unit repair policy: bounded resolver, strict ownership, pure-tree overlay, and fail-closed restoration. */
export class UnitRepairEngine {
  constructor(private readonly ctx: UnitRepairContext) {}

  launch(input: Omit<Parameters<typeof launchUnitResolver>[0], 'ctx'>) {
    return launchUnitResolver({ ...input, ctx: this.ctx });
  }

  bounded(input: Omit<Parameters<typeof runBoundedUnitResolver>[0], 'ctx'>) {
    return runBoundedUnitResolver({ ...input, ctx: this.ctx });
  }

  finalize(input: Omit<Parameters<typeof finalizeScopedUnitEdit>[0], 'ctx'>) {
    return finalizeScopedUnitEdit({ ...input, ctx: this.ctx });
  }

  validate(unit: CompilationUnitSpec, diffs: Parameters<typeof validateUnitScopedDiffs>[1], allowedPaths: readonly string[]) {
    return validateUnitScopedDiffs(unit, diffs, allowedPaths);
  }

}
