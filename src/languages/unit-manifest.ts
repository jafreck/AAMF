/**
 * Compilation-unit package-name resolution through Language Pack manifest formats.
 *
 * Flow steps expand `{unit}` placeholders from the package name each pack's
 * structured manifest reader declares, without hardcoding language branches
 * or manifest filenames.
 *
 * @module languages/unit-manifest
 */

import { join, posix } from 'node:path';
import { readFile } from 'node:fs/promises';
import type { CompilationUnitSpec } from '../spec/contracts.js';
import type { LanguagePack, UnitManifestReader } from './types.js';

const SHELL_SAFE_PACKAGE_NAME_RE =
  /^(?:@[A-Za-z0-9_][A-Za-z0-9._-]*\/)?[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/**
 * Return true when `name` is safe to interpolate into a shell command template
 * (rejects whitespace, NUL/control characters, shell metacharacters, leading
 * `-` flags, `.`/`..` path segments, and unscoped slashes).
 */
export function isShellSafePackageName(name: string): boolean {
  return SHELL_SAFE_PACKAGE_NAME_RE.test(name) && !name.includes('..');
}

/**
 * Resolve the package name declared by the first shell-safe manifest in the
 * compilation unit's directory, as read by the pack's manifest formats.
 */
export async function readUnitManifestPackageName(
  pack: Pick<LanguagePack, 'manifestFormats'>,
  reader: UnitManifestReader,
): Promise<string | undefined> {
  for (const format of pack.manifestFormats ?? []) {
    if (!format.read) continue;
    const content = await reader.readUnitFile(format.name);
    const packageName = content === undefined ? undefined : format.read(content).packageName;
    if (packageName && isShellSafePackageName(packageName)) return packageName;
  }
  return undefined;
}

/**
 * Resolve a compilation unit's package name from manifest files on disk via
 * the pack's manifest formats, falling back to `unit.packageName` or `unit.id`.
 */
export async function resolveUnitPackageName(
  pack: Pick<LanguagePack, 'manifestFormats'>,
  worktreeRoot: string,
  unit: CompilationUnitSpec,
  readUnitFile?: UnitManifestReader['readUnitFile'],
): Promise<string> {
  const unitDir = join(worktreeRoot, unit.targetPath);
  const resolved = await readUnitManifestPackageName(pack, {
    readUnitFile: readUnitFile ?? (async (relativePath: string) => {
      const clean = posix.normalize(relativePath.replaceAll('\\', '/'));
      if (clean.startsWith('..') || clean.startsWith('/')) return undefined;
      try {
        return await readFile(join(unitDir, clean), 'utf-8');
      } catch {
        return undefined;
      }
    }),
  });
  return resolved ?? unit.packageName ?? unit.id;
}

/** Expand `{unit}` placeholder in unit-scoped commands safely. */
export function expandUnitCommand(template: string, packageName: string): string {
  return template.replaceAll('{unit}', packageName);
}
