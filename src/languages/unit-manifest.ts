import { join, posix } from 'node:path';
import { readFile } from 'node:fs/promises';
import type { CompilationUnitSpec } from '../spec/contracts.js';
import type { LanguagePack } from './types.js';
/**
 * Language-specific compilation-unit manifest parsers and package-name resolvers.
 *
 * Registered on built-in Language Packs in `src/languages/registry.ts` so flow
 * steps can expand `{unit}` placeholders without hardcoding language branches
 * or manifest filenames.
 *
 * @module languages/unit-manifest
 */

import type { LanguageUnitPackageNameFn, UnitManifestReader } from './types.js';

const SHELL_SAFE_PACKAGE_NAME_RE =
  /^(?:@[A-Za-z0-9_][A-Za-z0-9._-]*\/)?[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const CARGO_PACKAGE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const PACKAGE_JSON_NAME_RE = /^(@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PYTHON_PACKAGE_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

const TOML_SECTION_HEADER_RE = /^\s*(\[{1,2})\s*([^\]]+?)\s*(\]{1,2})\s*(?:#.*)?$/;
const TOML_KEY_STRING_ASSIGN_RE =
  /^\s*([A-Za-z0-9_-]+)\s*=\s*(?:"([^"\\]+)"|'([^']+)')\s*(?:#.*)?$/;

type TomlMultilineState = 'basic' | 'literal' | null;

/**
 * Return true when `name` is safe to interpolate into a shell command template
 * (rejects whitespace, NUL/control characters, shell metacharacters, leading
 * `-` flags, `.`/`..` path segments, and unscoped slashes).
 */
export function isShellSafePackageName(name: string): boolean {
  return SHELL_SAFE_PACKAGE_NAME_RE.test(name) && !name.includes('..');
}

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

/**
 * Extract a single-line string value for `keyName` within a single-bracket
 * TOML table `[sectionName]`, tracking multi-line basic (`"""`) and literal
 * (`'''`) strings so embedded headers or assignments are ignored.
 */
function parseTomlSectionStringValue(
  content: string,
  sectionName: string,
  keyName: string,
): string | undefined {
  let inTargetSection = false;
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
      inTargetSection =
        openBrackets === '[' && closeBrackets === ']' && headerName === sectionName;
      continue;
    }

    if (inTargetSection) {
      const assignMatch = TOML_KEY_STRING_ASSIGN_RE.exec(line);
      if (assignMatch && assignMatch[1] === keyName) {
        return assignMatch[2] ?? assignMatch[3];
      }
    }

    multilineState = advanceTomlMultilineState(line, multilineState);
  }
  return undefined;
}

/**
 * Extract the Cargo `[package].name` from a `Cargo.toml` file.
 *
 * Ignores `name = ...` declarations in other TOML tables such as `[lib]`,
 * `[[bin]]`, `[workspace.package]`, `[package.metadata]`, and `[dependencies]`,
 * as well as section-like or key-like text inside multi-line TOML strings.
 */
export function parseCargoPackageName(content: string): string | undefined {
  const candidate = parseTomlSectionStringValue(content, 'package', 'name');
  if (candidate && CARGO_PACKAGE_NAME_RE.test(candidate)) {
    return candidate;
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
    if (
      typeof name === 'string'
      && PACKAGE_JSON_NAME_RE.test(name)
      && isShellSafePackageName(name)
    ) {
      return name;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract a PEP 508 distribution `[project].name` from a `pyproject.toml` file.
 */
export function parsePyprojectPackageName(content: string): string | undefined {
  const candidate = parseTomlSectionStringValue(content, 'project', 'name');
  if (
    candidate
    && PYTHON_PACKAGE_NAME_RE.test(candidate)
    && isShellSafePackageName(candidate)
  ) {
    return candidate;
  }
  return undefined;
}

export async function resolveRustUnitPackageName(
  reader: UnitManifestReader,
): Promise<string | undefined> {
  const content = await reader.readUnitFile('Cargo.toml');
  return content !== undefined ? parseCargoPackageName(content) : undefined;
}

export async function resolvePackageJsonUnitPackageName(
  reader: UnitManifestReader,
): Promise<string | undefined> {
  const content = await reader.readUnitFile('package.json');
  return content !== undefined ? parsePackageJsonName(content) : undefined;
}

export async function resolvePythonUnitPackageName(
  reader: UnitManifestReader,
): Promise<string | undefined> {
  const content = await reader.readUnitFile('pyproject.toml');
  return content !== undefined ? parsePyprojectPackageName(content) : undefined;
}

export const BUILT_IN_UNIT_PACKAGE_NAME_RESOLVERS: Readonly<Record<string, LanguageUnitPackageNameFn>> = {
  rust: resolveRustUnitPackageName,
  typescript: resolvePackageJsonUnitPackageName,
  javascript: resolvePackageJsonUnitPackageName,
  python: resolvePythonUnitPackageName,
};

/**
 * Resolve a compilation unit's package name from manifest files on disk via
 * `LanguagePack.resolveUnitPackageName`, falling back to `unit.packageName` or
 * `unit.id`.
 */
export async function resolveUnitPackageName(
  pack: LanguagePack,
  worktreeRoot: string,
  unit: CompilationUnitSpec,
  readUnitFile?: UnitManifestReader['readUnitFile'],
): Promise<string> {
  if (pack.resolveUnitPackageName) {
    const unitDir = join(worktreeRoot, unit.targetPath);
    const resolved = await pack.resolveUnitPackageName({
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
    if (resolved) return resolved;
  }
  return unit.packageName ?? unit.id;
}

/** Expand `{unit}` in unit-scoped shell commands; unsafe package names are rejected before interpolation. */
export function expandUnitCommand(template: string, packageName: string): string {
  if (!template.includes('{unit}')) return template;
  if (!isShellSafePackageName(packageName)) throw new Error(`Unsafe unit package name '${packageName}' for command template`);
  return template.replaceAll('{unit}', packageName);
}
