/**
 * Manifest-aware compilation-unit command template resolution.
 *
 * Resolves `{unit}` from the actual target package manifest on disk when
 * available (e.g. `[package].name` in `Cargo.toml` or `name` in `package.json`),
 * falling back to `unitId` when no manifest exists or the language has no
 * manifest package-name convention.
 *
 * @module flow/steps/unit-command
 */

import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { resolveLanguageMetadata } from '../../languages/metadata.js';
import type { LanguagePackOverrides } from '../../languages/types.js';
import { fileExists, isPathInsideRoot } from '../../util/fs.js';

const CARGO_PACKAGE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const PACKAGE_JSON_NAME_RE = /^(@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TOML_SECTION_HEADER_RE = /^\s*(\[{1,2})\s*([^\]]+?)\s*(\]{1,2})\s*(?:#.*)?$/;
const TOML_NAME_ASSIGN_RE = /^\s*name\s*=\s*(?:"([^"\\]+)"|'([^']+)')\s*(?:#.*)?$/;

type TomlMultilineState = 'basic' | 'literal' | null;

function advanceTomlMultilineState(
  line: string,
  state: TomlMultilineState,
): TomlMultilineState {
  let current = state;
  let i = 0;
  const len = line.length;

  while (i < len) {
    if (current === 'basic') {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        let count = 3;
        while (i + count < len && line[i + count] === '"' && count < 5) {
          count++;
        }
        i += count;
        current = null;
        continue;
      }
      i++;
      continue;
    }

    if (current === 'literal') {
      if (line.startsWith("'''", i)) {
        let count = 3;
        while (i + count < len && line[i + count] === "'" && count < 5) {
          count++;
        }
        i += count;
        current = null;
        continue;
      }
      i++;
      continue;
    }

    const ch = line[i];
    if (ch === '#') {
      break;
    }
    if (line.startsWith('"""', i)) {
      current = 'basic';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      current = 'literal';
      i += 3;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < len) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < len) {
        if (line[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    i++;
  }

  return current;
}

export interface ResolveUnitCommandOptions {
  targetRoot: string;
  unitId: string;
  unitTargetPath?: string;
  targetLanguage: string;
  customPacks?: LanguagePackOverrides;
}

/**
 * Extract the Cargo `[package].name` from a `Cargo.toml` file.
 *
 * Ignores `name = ...` declarations in other TOML tables such as `[lib]`,
 * `[[bin]]`, `[workspace.package]`, `[package.metadata]`, and `[dependencies]`,
 * as well as section-like or key-like text inside multi-line TOML strings.
 */
export function parseCargoPackageName(content: string): string | undefined {
  let inPackageSection = false;
  let multilineState: TomlMultilineState = null;

  for (const line of content.split(/\r?\n/)) {
    if (multilineState !== null) {
      multilineState = advanceTomlMultilineState(line, multilineState);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const headerMatch = TOML_SECTION_HEADER_RE.exec(line);
    if (headerMatch) {
      const openBrackets = headerMatch[1];
      const headerName = headerMatch[2]?.trim();
      const closeBrackets = headerMatch[3];
      inPackageSection = openBrackets === '[' && closeBrackets === ']' && headerName === 'package';
      continue;
    }

    if (inPackageSection) {
      const nameMatch = TOML_NAME_ASSIGN_RE.exec(line);
      if (nameMatch) {
        const candidate = nameMatch[1] ?? nameMatch[2];
        if (candidate && CARGO_PACKAGE_NAME_RE.test(candidate)) {
          return candidate;
        }
        return undefined;
      }
    }

    multilineState = advanceTomlMultilineState(line, multilineState);
  }
  return undefined;
}

/**
 * Extract a shell-safe top-level `name` from a `package.json` file.
 */
export function parsePackageJsonName(content: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    const name = (parsed as Record<string, unknown>).name;
    if (typeof name === 'string' && PACKAGE_JSON_NAME_RE.test(name)) {
      return name;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function readManifestInsideRoot(
  targetRootAbs: string,
  manifestPath: string,
): Promise<string | undefined> {
  if (!(await fileExists(manifestPath))) {
    return undefined;
  }
  try {
    const [realRoot, realManifest] = await Promise.all([
      realpath(targetRootAbs),
      realpath(manifestPath),
    ]);
    if (!isPathInsideRoot(realRoot, realManifest)) {
      return undefined;
    }
    return await readFile(realManifest, 'utf-8');
  } catch {
    return undefined;
  }
}

/**
 * Resolve the package name to substitute for `{unit}` by inspecting the
 * target unit's manifest on disk when available, falling back to `unitId`.
 */
export async function resolveUnitPackageName(
  options: ResolveUnitCommandOptions,
): Promise<string> {
  if (!options.unitTargetPath || !options.unitTargetPath.trim()) {
    return options.unitId;
  }

  const cleaned = options.unitTargetPath.replace(/\\/g, '/').trim();
  if (posix.isAbsolute(cleaned) || isAbsolute(cleaned)) {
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

  const langId = resolveLanguageMetadata(options.targetLanguage, options.customPacks).id;

  if (langId === 'rust') {
    const content = await readManifestInsideRoot(targetRootAbs, join(unitDir, 'Cargo.toml'));
    return content !== undefined ? (parseCargoPackageName(content) ?? options.unitId) : options.unitId;
  }

  if (langId === 'typescript' || langId === 'javascript') {
    const content = await readManifestInsideRoot(targetRootAbs, join(unitDir, 'package.json'));
    return content !== undefined ? (parsePackageJsonName(content) ?? options.unitId) : options.unitId;
  }

  return options.unitId;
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
