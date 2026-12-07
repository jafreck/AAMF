/**
 * Manifest-aware compilation-unit command template resolution.
 *
 * Delegates target-language manifest inspection to the resolved Language Pack
 * through a host-sandboxed reader while enforcing root containment and
 * shell-safe package-name validation generically, falling back to `unitId`
 * when no manifest exists or the language has no unit-manifest resolver.
 *
 * @module flow/steps/unit-command
 */

import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, posix, resolve } from 'node:path';
import {
  isShellSafePackageName,
  resolveTargetLanguagePack,
  type LanguagePackOverrides,
  type LanguageUnitPackageNameFn,
  type UnitManifestReader,
} from '../../languages/index.js';
import { fileExists, isPathInsideRoot } from '../../util/fs.js';

export interface ResolveUnitCommandOptions {
  targetRoot: string;
  unitId: string;
  unitTargetPath?: string;
  targetLanguage: string;
  customPacks?: LanguagePackOverrides;
}

function createUnitManifestReader(
  targetRootAbs: string,
  unitDir: string,
): UnitManifestReader {
  return {
    async readUnitFile(relativePath: string): Promise<string | undefined> {
      const cleaned = relativePath.replace(/\\/g, '/').trim();
      if (!cleaned || cleaned.includes('\0') || posix.isAbsolute(cleaned) || isAbsolute(cleaned)) {
        return undefined;
      }
      const normalized = posix.normalize(cleaned).replace(/\/+$/, '');
      if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
        return undefined;
      }
      const candidatePath = resolve(unitDir, normalized);
      if (
        !isPathInsideRoot(unitDir, candidatePath)
        || !isPathInsideRoot(targetRootAbs, candidatePath)
      ) {
        return undefined;
      }
      if (!(await fileExists(candidatePath))) {
        return undefined;
      }
      try {
        const [realRoot, realUnitDir, realCandidate] = await Promise.all([
          realpath(targetRootAbs),
          realpath(unitDir),
          realpath(candidatePath),
        ]);
        if (
          !isPathInsideRoot(realRoot, realUnitDir)
          || !isPathInsideRoot(realRoot, realCandidate)
        ) {
          return undefined;
        }
        return await readFile(realCandidate, 'utf-8');
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Run a Language Pack unit-package-name resolver under host-enforced path
 * containment and shell-safety invariants, falling back to `options.unitId`.
 */
export async function resolveUnitPackageNameWithResolver(
  resolver: LanguageUnitPackageNameFn | undefined,
  options: ResolveUnitCommandOptions,
): Promise<string> {
  if (!resolver || !options.unitTargetPath || !options.unitTargetPath.trim()) {
    return options.unitId;
  }

  const cleaned = options.unitTargetPath.replace(/\\/g, '/').trim();
  if (cleaned.includes('\0') || posix.isAbsolute(cleaned) || isAbsolute(cleaned)) {
    return options.unitId;
  }
  const normalized = posix.normalize(cleaned).replace(/\/+$/, '');
  const targetRootAbs = resolve(options.targetRoot);
  const unitDir = !normalized || normalized === '.'
    ? targetRootAbs
    : resolve(targetRootAbs, normalized);

  if (unitDir !== targetRootAbs && !isPathInsideRoot(targetRootAbs, unitDir)) {
    return options.unitId;
  }

  const reader = createUnitManifestReader(targetRootAbs, unitDir);
  const candidate = await resolver(reader);
  if (candidate !== undefined && isShellSafePackageName(candidate)) {
    return candidate;
  }
  return options.unitId;
}

/**
 * Resolve the package name to substitute for `{unit}` by delegating to the
 * target Language Pack's manifest resolver when available, falling back to `unitId`.
 */
export async function resolveUnitPackageName(
  options: ResolveUnitCommandOptions,
): Promise<string> {
  const pack = resolveTargetLanguagePack(options.targetLanguage, options.customPacks);
  return resolveUnitPackageNameWithResolver(pack.resolveUnitPackageName, options);
}

/**
 * Expand `{unit}` and `{unitPath}` placeholders in a compilation-unit command template.
 */
export async function resolveUnitCommandTemplate(
  template: string,
  options: ResolveUnitCommandOptions,
): Promise<string> {
  let command = template;
  if (command.includes('{unit}')) {
    const pkgName = await resolveUnitPackageName(options);
    command = command.replaceAll('{unit}', pkgName);
  }
  if (command.includes('{unitPath}')) {
    command = command.replaceAll('{unitPath}', options.unitTargetPath ?? options.unitId);
  }
  return command;
}
