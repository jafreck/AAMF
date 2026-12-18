import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { launchStageAgent, runWithSpan } from '../runtime/context.js';
import type { UnitRepairContext, UnitResolverLaunchContext } from '../runtime/capabilities.js';
import type { AssembledPrompt } from '../../agents/index.js';
import type { CompilationUnitSpec, GateFinding } from '../../spec/index.js';
import { buildDiagnosticPack, formatDiagnosticExcerpt } from '../../verification/index.js';
import { runPreparedUnitChecks } from '../../verification/workspace/prepare.js';
import { isPathInsideRoot } from '../../util/fs.js';
import { requireWorkspaceRestore } from '../../util/error-policy.js';
import { CandidateWorkspace, type CandidateView } from '../../workspace/index.js';

interface UnitCheckout {
  readonly worktreePath: string;
  readonly cacheDir?: string;
  readonly env: Readonly<Record<string, string>>;
}

export async function launchUnitResolver(input: UnitCheckout & {
  readonly ctx: UnitResolverLaunchContext;
  readonly subjectTree: string;
  readonly unitId: string;
  readonly generation: number;
  readonly prompt: AssembledPrompt;
  readonly writablePaths?: readonly string[];
  readonly attempt: number;
  readonly label: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}) {
  const { ctx, unitId, label, meta, worktreePath, cacheDir, env, generation, prompt, subjectTree, attempt } = input;
  const writablePaths = input.writablePaths && await Promise.all(input.writablePaths.map(async (path) => {
    if (!isPathInsideRoot(worktreePath, path)) throw new Error(`Repair path outside worktree: ${path}`);
    let current = path;
    while (current !== worktreePath) {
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
  return runWithSpan(ctx, { stage: 3, kind: 'unit-resolver', unitId, label, meta }, () =>
    launchStageAgent(ctx, {
      role: 'resolver', stage: 3, generation, prompt, subjectTree, unitId, attempt,
      workspace: { path: worktreePath, cacheDir, env, writablePaths },
    }));
}

export function runUnitHealth(
  ctx: UnitRepairContext, generation: number, unit: CompilationUnitSpec, candidate: CandidateWorkspace,
  checkout: Pick<UnitCheckout, 'env' | 'cacheDir'>, scope: { kind: 'task' | 'unit'; id: string },
  namePrefix: string,
) {
  return runPreparedUnitChecks(ctx, generation, { stage: 3, ...scope }, {
    unit, worktreePath: candidate.worktreePath, treeOid: candidate.pureTreeOid, namePrefix, tier: 1,
    env: checkout.env, cacheDir: checkout.cacheDir,
    readUnitFile: path => candidate.readUnitFile(unit.targetPath, path, 'wired'),
  }, candidate.wiredTreeOid);
}

/**
 * Bounded local repair cannot dispatch API requests or edit temporary wiring.
 * Each round builds on the last valid edit, but ownership and pure-tree overlay
 * always use the original wired base, so partial progress survives retries.
 */
export async function runBoundedUnitResolver(input: Pick<UnitCheckout, 'env' | 'cacheDir'> & {
  readonly ctx: UnitRepairContext;
  readonly unit: CompilationUnitSpec;
  readonly label: string;
  readonly gatePrefix: string;
  readonly base: CandidateWorkspace;
  readonly extraSections: Readonly<Record<string, string>>;
  readonly initialReason: string;
  readonly initialCommandOutput: string;
  readonly initialFindings?: readonly GateFinding[];
  readonly requireDiff?: boolean;
  readonly allowedPaths?: readonly string[];
}): Promise<string> {
  const { ctx, unit, label, gatePrefix, env, cacheDir, base } = input;
  const { worktreePath } = base;
  const generation = ctx.getGeneration();
  const maxRounds = 2;
  const allowedPaths = input.allowedPaths ?? [unit.targetPath];
  let current = base;
  let reason = input.initialReason;
  let commandOutput: string | undefined = input.initialCommandOutput;
  let findings = input.initialFindings;
  const restore = (candidate: CandidateWorkspace, view: CandidateView, originalError?: unknown) => requireWorkspaceRestore(
    `${label} ${view}-tree restore for unit "${unit.id}"`,
    () => candidate.restore(view),
    { worktreePath, originalError, logger: ctx.logger },
  );

  try {
    for (let round = 1; round <= maxRounds; round++) {
      const subjectTree = current.wiredTreeOid;
      const prompt = await ctx.promptAssembler.assemble({
        role: 'resolver', resolverProfile: 'local', unitId: unit.id,
        taskContext: { targetFiles: allowedPaths, extraSections: input.extraSections },
        diagnosticPack: {
          attempt: round, reason: `${label} for unit "${unit.id}" (round ${round}/${maxRounds}): ${reason}`,
          commandOutput: commandOutput ?? reason,
          ...(findings?.length ? { findings } : {}),
        },
      });
      const resolved = await launchUnitResolver({
        ctx, subjectTree, unitId: unit.id, generation, prompt, worktreePath, cacheDir, env,
        attempt: round, label: `${label}: ${unit.id} (round ${round}/${maxRounds})`, meta: { round, phase: gatePrefix },
      });
      const disposition = ctx.migrationPolicy.repair.disposition({ ...resolved, cancelled: ctx.signal?.aborted, mode: 'bounded' });
      if (disposition === 'cancelled') {
        throw new Error(`${label} for unit "${unit.id}" cancelled: ${resolved.ok ? 'cancelled' : resolved.error}`);
      }
      commandOutput = undefined;
      findings = undefined;
      if (disposition !== 'candidate') {
        reason = disposition === 'reject-api'
          ? `apiChangeRequest is disallowed during ${label} for unit "${unit.id}"; all fixes must stay inside "${unit.targetPath}"`
          : resolved.ok ? 'Resolver skipped' : resolved.error;
        if (disposition === 'reject-api') ctx.logger.warn(reason);
        await restore(current, 'wired');
        continue;
      }

      const candidate = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher);
      const { violation, diffs } = await candidate.snapshotScoped(unit.id, base, allowedPaths, ctx.languagePack);
      const noProgress = !resolved.ok && !(await candidate.diff(subjectTree, 'wired')).length;
      if (violation || (input.requireDiff && !diffs.length) || noProgress) {
        reason = violation ?? (!resolved.ok ? resolved.error : `Resolver produced no edits inside "${unit.targetPath}"`);
        ctx.logger.warn(`${label} round ${round}/${maxRounds} for unit "${unit.id}": ${reason}`);
        await restore(current, 'wired');
        continue;
      }

      const gates = await runUnitHealth(ctx, generation, unit, candidate, input, { kind: 'unit', id: unit.id }, gatePrefix);
      if (gates.passed) {
        await restore(candidate, 'pure');
        return candidate.pureTreeOid;
      }
      current = candidate;
      const pack = buildDiagnosticPack(gates.failedResults);
      const excerpt = formatDiagnosticExcerpt(pack);
      ctx.logger.warn(`${label} round ${round}/${maxRounds} for unit "${unit.id}" failed gates: ${pack.summary}${excerpt ? ` | ${excerpt}` : ''}`);
      reason = pack.summary;
      commandOutput = pack.commandOutput;
      findings = pack.findings;
    }
    throw new Error(`${label} failed for unit "${unit.id}" after ${maxRounds} round(s): ${reason}`);
  } catch (error) {
    await restore(base, 'pure', error);
    throw error;
  }
}
