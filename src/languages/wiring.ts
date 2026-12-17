import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AuthoredDelta, CompilationUnitSpec, DeclarativeWiringDelta, FrozenPlan } from '../spec/contracts.js';
import type { Logger } from '../logging/logger.js';
import { ensureDir } from '../util/fs.js';
import type { LanguagePack } from './types.js';
import { normalizeGenericLine } from './wiring/generic-barrel.js';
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

async function resolveUnitBarrelRelPath(unitRoot: string, pack: LanguagePack): Promise<string | undefined> {
  if (pack.unitRootBarrels.length === 0) return undefined;
  const candidates = pack.usesSrcSubdir
    ? [
        ...pack.unitRootBarrels.filter((b) => b.startsWith('src/')),
        ...pack.unitRootBarrels.filter((b) => !b.startsWith('src/')),
      ]
    : [...pack.unitRootBarrels];

  for (const rel of candidates) {
    try {
      await readFile(join(unitRoot, rel), 'utf-8');
      return rel;
    } catch {
      // Try next barrel candidate
    }
  }
  return candidates[0];
}

/**
 * Apply declarative `wiringDelta` inside a verification worktree (outside the
 * writer lock). Delegates root barrel merging to `pack.mergeBarrelWiring` when
 * available (falling back to safe line-normalized export deduplication without
 * injecting comment syntax), and applies manifest dependency additions
 * deterministically without giving workers direct write access to protected
 * manifests or root barrels.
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

  // 1. Barrel exports / module declarations (prefer active existing barrel on disk)
  const barrelRel = await resolveUnitBarrelRelPath(unitRoot, pack);
  if (barrelRel && ((delta.modules && delta.modules.length > 0) || (delta.exports && delta.exports.length > 0))) {
    const barrelPath = join(unitRoot, barrelRel);
    let existing = '';
    try {
      existing = await readFile(barrelPath, 'utf-8');
    } catch {
      await ensureDir(dirname(barrelPath));
    }

    if (pack.mergeBarrelWiring) {
      const merged = pack.mergeBarrelWiring({
        existingContent: existing,
        barrelRelPath: barrelRel,
        modules: delta.modules ?? [],
        exports: delta.exports ?? [],
      });
      for (const warning of merged.warnings) {
        if (/already (?:bound|declared|exported)/i.test(warning)) {
          logger?.debug(`Barrel wiring (${pack.id}:${barrelRel}): ${warning}`);
        } else {
          logger?.warn(`Barrel wiring (${pack.id}:${barrelRel}): ${warning}`);
        }
      }
      if (merged.changed) {
        await writeFile(barrelPath, merged.content, 'utf-8');
      }
    } else {
      if (delta.modules && delta.modules.length > 0) {
        logger?.debug(
          `Skipping declarative modules [${delta.modules.join(', ')}] for pack "${pack.id}" (no mergeBarrelWiring hook registered)`,
        );
      }
      const existingNormalized = new Set(
        existing
          .split(/\r?\n/)
          .map(normalizeGenericLine)
          .filter((l) => l.length > 0),
      );
      const linesToAppend: string[] = [];
      for (const exp of delta.exports ?? []) {
        const trimmed = exp.trim();
        if (!trimmed) continue;
        const normalized = normalizeGenericLine(trimmed);
        if (existingNormalized.has(normalized)) continue;
        existingNormalized.add(normalized);
        linesToAppend.push(trimmed);
      }
      if (linesToAppend.length > 0) {
        const sep = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
        await writeFile(barrelPath, `${existing}${sep}${linesToAppend.join('\n')}\n`, 'utf-8');
      }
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
