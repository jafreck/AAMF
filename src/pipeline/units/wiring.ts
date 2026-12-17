import { rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { AuthoredDelta, DeclarativeWiringDelta } from '../../spec/contracts.js';
import { isPathInsidePrefix } from '../../workspace/paths.js';
import { applyDeclarativeWiring, type DeclarativeWiringOptions } from '../../languages/wiring.js';
import { ensureDir } from '../../util/fs.js';
import type { PipelineContext } from '../types.js';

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
  readonly ctx: PipelineContext;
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
    await applyDeclarativeWiring(
      worktreePath,
      delta,
      { added: [], modified: [], deleted: [] },
      ctx.languagePack,
      unitTargetPath,
      ctx.logger,
      options,
    );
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

export async function withScopedUnitWiring<T>(
  input: Parameters<typeof applyTemporaryUnitWiring>[0],
  run: (wiring: Awaited<ReturnType<typeof applyTemporaryUnitWiring>>) => Promise<T>,
  restore: () => boolean = () => true,
): Promise<T> {
  const guard = createScopedUnitWiringGuard(input);
  try {
    return await run(await guard.apply());
  } finally {
    if (restore()) await guard.restore();
  }
}

export function createScopedUnitWiringGuard(input: Parameters<typeof applyTemporaryUnitWiring>[0]): {
  readonly apply: () => Promise<Awaited<ReturnType<typeof applyTemporaryUnitWiring>>>;
  readonly restore: () => Promise<void>;
} {
  let applied = input.wiringDeltas.length > 0 || Boolean(input.activeWiringDelta) || Boolean(input.ctx.languagePack.syncModuleTree);
  return {
    async apply() {
      const wiring = await applyTemporaryUnitWiring(input);
      applied ||= wiring.applied;
      return wiring;
    },
    async restore() {
      if (applied) await input.ctx.gitRepo.materializeTreeToDir(input.treeOid, input.worktreePath);
    },
  };
}

/** Seed only missing leaf paths, remembering untouched host overlays without hiding agent edits. */
export async function prepareScopedLeafWiring(input: {
  readonly ctx: PipelineContext;
  readonly worktreePath: string;
  readonly unitTargetPath: string;
  readonly treeOid: string;
  readonly allowedPaths: readonly string[];
  readonly wiringDeltas: readonly DeclarativeWiringDelta[];
  readonly options?: DeclarativeWiringOptions;
}): Promise<{ readonly wiredTreeOid: string; readonly restoreUntouched: () => Promise<void> }> {
  const { ctx, worktreePath, unitTargetPath, treeOid, allowedPaths } = input;
  const entries = await ctx.gitRepo.readTreeEntries(treeOid);
  const wiringEntries = new Map<string, unknown>(entries);
  const seeded = new Set<string>();
  for (const rawPath of allowedPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed || /[/\\]$/.test(trimmed)) continue;
    const path = trimmed.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!path || !isPathInsidePrefix(path, unitTargetPath) || !path.split('/').at(-1)?.includes('.')) continue;
    if (entries.has(path) || [...entries.keys()].some((key) => key.startsWith(`${path}/`))) continue;
    const abs = join(worktreePath, path);
    if (await stat(abs).catch(() => undefined)) continue;
    await ensureDir(dirname(abs));
    await writeFile(abs, '', 'utf-8');
    seeded.add(path);
    wiringEntries.set(path, true);
  }
  await applyTemporaryUnitWiring({
    ctx, worktreePath, unitTargetPath, treeOid, treeEntries: wiringEntries, wiringDeltas: input.wiringDeltas, options: input.options,
  });
  const wiredTreeOid = await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher);
  const diffs = await ctx.gitRepo.diffTrees(treeOid, wiredTreeOid);
  const wiredEntries = await ctx.gitRepo.readTreeEntries(wiredTreeOid);
  const restores = new Map<string, { readonly wired?: string; readonly original?: string }>();
  for (const diff of diffs) {
    if (!seeded.has(diff.path) && allowedPaths.some((path) => isPathInsidePrefix(diff.path, path))) continue;
    restores.set(diff.path, { wired: wiredEntries.get(diff.path)?.oid, original: entries.get(diff.path)?.oid });
  }
  return {
    wiredTreeOid,
    restoreUntouched: async () => {
      if (restores.size === 0) return;
      const post = await ctx.gitRepo.readTreeEntries(await ctx.gitRepo.writeTreeFromDir(worktreePath, ctx.excludeMatcher));
      const stop = resolve(worktreePath, unitTargetPath);
      for (const [path, { wired, original }] of restores) {
        if (post.get(path)?.oid !== wired) continue;
        const abs = join(worktreePath, path);
        if (original !== undefined) {
          await ensureDir(dirname(abs));
          await writeFile(abs, await ctx.gitRepo.readBlob(original), 'utf-8');
        } else {
          await rm(abs, { force: true });
          for (let dir = dirname(resolve(abs)); dir.length > stop.length && dir.startsWith(`${stop}${sep}`); dir = dirname(dir)) {
            try { await rmdir(dir); } catch { break; }
          }
        }
      }
    },
  };
}
