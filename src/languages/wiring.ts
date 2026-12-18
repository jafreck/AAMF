import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AuthoredDelta, CompilationUnitSpec, DeclarativeWiringDelta, FrozenPlan } from '../spec/contracts.js';
import type { Logger } from '../logging/logger.js';
import { ensureDir } from '../util/fs.js';
import type { LanguagePack } from './types.js';
import {
  mergeCargoManifestWiring,
  mergeJsManifestWiring,
  validateLocalManifestDepPath,
} from './wiring/manifest-hooks.js';

export { mergeCargoManifestWiring, mergeJsManifestWiring };

export interface DeclarativeWiringOptions {
  readonly allowedLocalDepPaths?: readonly string[];
  readonly disallowedWorkspaceDepNames?: readonly string[];
}

/**
 * Compute declarative `manifestDeps` constraints for `unit` from the frozen
 * unit DAG: only transitive upstream prerequisite units may be referenced as
 * local path dependencies, and all non-upstream units (including `unit` itself)
 * are disallowed as workspace/package references.
 */
export function buildUnitWiringDepConstraints(
  plan: FrozenPlan,
  unit: CompilationUnitSpec,
): DeclarativeWiringOptions {
  const unitById = new Map(plan.units.map((u) => [u.id, u]));
  const upstreamIds = new Set<string>();
  const visit = (id: string): void => {
    for (const depId of unitById.get(id)?.dependsOn ?? []) {
      if (depId === unit.id || upstreamIds.has(depId)) continue;
      upstreamIds.add(depId);
      visit(depId);
    }
  };
  visit(unit.id);

  const allowedLocalDepPaths: string[] = [];
  const disallowedWorkspaceDepNames = new Set<string>();
  for (const candidate of plan.units) {
    if (upstreamIds.has(candidate.id)) {
      allowedLocalDepPaths.push(candidate.targetPath);
    } else {
      disallowedWorkspaceDepNames.add(candidate.id);
      if (candidate.packageName) {
        disallowedWorkspaceDepNames.add(candidate.packageName);
      }
    }
  }
  return {
    allowedLocalDepPaths,
    disallowedWorkspaceDepNames: [...disallowedWorkspaceDepNames],
  };
}

async function readUnitBarrel(unitRoot: string, pack: LanguagePack): Promise<{ rel: string; content: string } | undefined> {
  const candidates = pack.usesSrcSubdir
    ? [
        ...pack.unitRootBarrels.filter((b) => b.startsWith('src/')),
        ...pack.unitRootBarrels.filter((b) => !b.startsWith('src/')),
      ]
    : [...pack.unitRootBarrels];

  for (const rel of candidates) {
    try {
      return { rel, content: await readFile(join(unitRoot, rel), 'utf-8') };
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  const [rel] = candidates;
  return rel ? { rel, content: '' } : undefined;
}

/**
 * Apply declarative wiring through the resolved pack without giving workers
 * direct write access to protected manifests or root barrels.
 */
export async function applyDeclarativeWiring(
  worktreeDir: string,
  delta: DeclarativeWiringDelta,
  _authoredDelta: AuthoredDelta,
  pack: LanguagePack,
  unitTargetPath?: string,
  logger?: Logger,
  options?: DeclarativeWiringOptions,
): Promise<void> {
  const unitRoot = unitTargetPath ? join(worktreeDir, unitTargetPath) : worktreeDir;

  const { modules = [], exports = [] } = delta;
  if (modules.length > 0 || exports.length > 0) {
    const barrel = await readUnitBarrel(unitRoot, pack);
    if (barrel) {
      const barrelPath = join(unitRoot, barrel.rel);
      const merged = pack.mergeBarrelWiring({
        existingContent: barrel.content, barrelRelPath: barrel.rel, modules, exports,
      });
      for (const warning of merged.warnings) {
        if (/already (?:bound|declared|exported)/i.test(warning)) {
          logger?.debug(`Barrel wiring (${pack.id}:${barrel.rel}): ${warning}`);
        } else {
          logger?.warn(`Barrel wiring (${pack.id}:${barrel.rel}): ${warning}`);
        }
      }
      if (merged.changed) {
        await ensureDir(dirname(barrelPath));
        await writeFile(barrelPath, merged.content, 'utf-8');
      }
    } else {
      logger?.warn(`Barrel wiring (${pack.id}): no unit root barrel declared`);
    }
  }

  const dependencies = delta.manifestDeps ?? {};
  const entries = delta.manifestEntries ?? {};
  if (Object.keys(dependencies).length > 0 || Object.keys(entries).length > 0) {
    if (pack.mergeManifestWiring) {
      await pack.mergeManifestWiring({
        languageId: pack.id, worktreeDir, unitRoot, dependencies, entries, logger,
        disallowedWorkspaceDepNames: options?.disallowedWorkspaceDepNames,
        validateLocalPath: (path) => validateLocalManifestDepPath(path, worktreeDir, unitRoot, options?.allowedLocalDepPaths),
      });
    } else {
      logger?.warn(`Manifest wiring (${pack.id}): no manifest wiring hook registered; skipping ${[...Object.keys(dependencies), ...Object.keys(entries)].join(', ')}`);
    }
  }
}
