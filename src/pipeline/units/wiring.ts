import { join } from 'node:path';
import type { AuthoredDelta, DeclarativeWiringDelta } from '../../spec/contracts.js';
import type { LanguagePack } from '../../languages/types.js';
import type { Logger } from '../../logging/logger.js';
import type { GitTreeEntryReader } from '../../workspace/git-repo.js';
import { isPathInsidePrefix } from '../../workspace/paths.js';
import { applyDeclarativeWiring, type DeclarativeWiringOptions } from '../../languages/wiring.js';
import { CandidateWorkspace } from '../../workspace/candidate.js';
import type { UnitEditFinalizeContext } from '../runtime/capabilities.js';

/** A freshly snapshotted edit is already materialized; a pinned tree must be checked out first. */
export async function wireUnitCandidate(
  ctx: UnitEditFinalizeContext, worktreePath: string, unitTargetPath: string,
  base: string | CandidateWorkspace, wiringDeltas: readonly DeclarativeWiringDelta[],
  options?: DeclarativeWiringOptions, activeWiringDelta?: { delta: DeclarativeWiringDelta; authoredDelta: AuthoredDelta },
) {
  const candidate = typeof base === 'string'
    ? new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher, base)
    : base;
  const view = await candidate.snapshotVerificationView(async () => applyTemporaryUnitWiring({
    ctx, worktreePath, unitTargetPath, treeOid: candidate.pureTreeOid,
    treeEntries: ctx.languagePack.syncModuleTree ? await candidate.entries() : undefined,
    wiringDeltas, options, activeWiringDelta,
  }), { worktreeIsPure: typeof base !== 'string' });
  return { candidate, ...view };
}

export async function applyUnitEditWiring(
  ctx: TemporaryUnitWiringContext, worktreePath: string, unitTargetPath: string,
  delta: DeclarativeWiringDelta | undefined, options?: DeclarativeWiringOptions,
) {
  if (delta) await applyDeclarativeWiring(
    worktreePath, delta, { added: [], modified: [], deleted: [] }, ctx.languagePack, unitTargetPath, ctx.logger, options,
  );
}

export interface TemporaryUnitWiringContext {
  readonly gitRepo: GitTreeEntryReader;
  readonly languagePack: LanguagePack;
  readonly logger: Logger;
}

function hasManifestWiring(delta: DeclarativeWiringDelta): boolean {
  return Boolean((delta.manifestDeps && Object.keys(delta.manifestDeps).length > 0)
    || (delta.manifestEntries && Object.keys(delta.manifestEntries).length > 0));
}

/**
 * Temporarily apply declarative wiring deltas and scoped `syncModuleTree`
 * inside a verification worktree (for Wide-Unit Step B leaves or unwired WIP
 * verification) without mutating committed Git trees.
 */
export async function applyTemporaryUnitWiring(input: {
  readonly ctx: TemporaryUnitWiringContext;
  readonly worktreePath: string;
  readonly unitTargetPath: string;
  readonly treeOid: string;
  readonly treeEntries?: ReadonlyMap<string, unknown>;
  readonly wiringDeltas: readonly DeclarativeWiringDelta[];
  readonly activeWiringDelta?: {
    readonly delta: DeclarativeWiringDelta;
    readonly authoredDelta: AuthoredDelta;
  };
  readonly options?: DeclarativeWiringOptions;
}): Promise<{ readonly applied: boolean; readonly manifestWiringApplied: boolean }> {
  const { ctx, worktreePath, unitTargetPath, treeOid, wiringDeltas, activeWiringDelta, options } = input;
  let applied = false;
  let manifestWiringApplied = false;

  for (const delta of wiringDeltas) {
    await applyUnitEditWiring(ctx, worktreePath, unitTargetPath, delta, options);
    applied = true;
    if (hasManifestWiring(delta)) manifestWiringApplied = true;
  }
  if (activeWiringDelta) {
    await applyDeclarativeWiring(
      worktreePath,
      activeWiringDelta.delta,
      activeWiringDelta.authoredDelta,
      ctx.languagePack,
      unitTargetPath,
      ctx.logger,
      options,
    );
    applied = true;
    if (hasManifestWiring(activeWiringDelta.delta)) manifestWiringApplied = true;
  }
  if (ctx.languagePack.syncModuleTree) {
    const entries = input.treeEntries ?? (await ctx.gitRepo.readTreeEntries(treeOid));
    const unitAbsFiles = [...entries.keys()]
      .filter((p) => isPathInsidePrefix(p, unitTargetPath))
      .map((p) => join(worktreePath, p));
    if (unitAbsFiles.length > 0) {
      await ctx.languagePack.syncModuleTree(worktreePath, ctx.logger, {
        onlyFiles: unitAbsFiles,
      });
      applied = true;
    }
  }
  return { applied, manifestWiringApplied };
}
