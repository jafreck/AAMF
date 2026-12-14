/**
 * Language-specific test command adaptation policy for parallel test-race
 * probing during Stage 3 execution.
 *
 * @module languages/test-policy
 */

import { posix } from 'node:path';
import {
  CARGO_TOOLCHAIN_RE,
  ENV_ASSIGNMENT_RE,
  isCargoExecutable,
  parseSimpleShellCommand,
  type ShellToken,
} from './lint-policy.js';
import type { LanguageBuildScopedTestFn, LanguageBuildSerialTestFn } from './types.js';

const RUST_MODULE_SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RUST_UNESCAPABLE_KEYWORDS = new Set(['crate', 'self', 'Self', 'super']);

function findCargoTestStructure(
  tokens: readonly ShellToken[],
): { readonly cargoIndex: number; readonly testIndex: number; readonly dashDashIndex: number } | undefined {
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx]!.value)) {
    idx++;
  }
  if (idx >= tokens.length || !isCargoExecutable(tokens[idx]!.value)) {
    return undefined;
  }
  const cargoIndex = idx;
  idx++;
  if (idx < tokens.length && CARGO_TOOLCHAIN_RE.test(tokens[idx]!.value)) {
    idx++;
  }
  if (idx >= tokens.length || tokens[idx]!.value !== 'test') {
    return undefined;
  }
  const testIndex = idx;
  const dashDashIndex = tokens.findIndex((tok, pos) => pos > testIndex && tok.value === '--');
  return { cargoIndex, testIndex, dashDashIndex };
}

function hasTestThreadsFlag(tokens: readonly ShellToken[], startIndex: number): boolean {
  for (let i = startIndex; i < tokens.length; i++) {
    const val = tokens[i]!.value;
    if (val === '--test-threads' || val.startsWith('--test-threads=')) {
      return true;
    }
  }
  return false;
}

/**
 * Rewrite a simple `cargo test` command to run tests serially with
 * `--test-threads=1`. Returns `undefined` for non-`cargo test` commands,
 * compound shell expressions, or commands that already specify `--test-threads`
 * or `RUST_TEST_THREADS=1`.
 */
export function buildRustSerialTestCommand(command: string): string | undefined {
  const trimmed = command.trim();
  const tokens = parseSimpleShellCommand(trimmed);
  if (!tokens) return undefined;

  const structure = findCargoTestStructure(tokens);
  if (!structure) return undefined;

  if (
    tokens.slice(0, structure.cargoIndex).some((tok) => tok.value === 'RUST_TEST_THREADS=1')
    || hasTestThreadsFlag(tokens, structure.testIndex + 1)
  ) {
    return undefined;
  }

  return structure.dashDashIndex >= 0
    ? `${trimmed} --test-threads=1`
    : `${trimmed} -- --test-threads=1`;
}

function normalizePosixRel(raw: string): string {
  return posix.normalize(raw.trim().replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');
}

/**
 * Derive a leaf-scoped parallel `cargo test` command for `ownedPaths` inside
 * `<unitTargetPath>/src/` (e.g. `cargo test -p clr-gc --lib -- heap::plan_relocate_compact::`).
 *
 * Conservative fail-closed behavior: returns `undefined` if `command` is not a
 * simple `cargo test` invocation, excludes library unit tests (e.g. `--doc`,
 * `--bin`, `--test <name>`), passes `--exact`/`--list` after `--`, `ownedPaths`
 * is empty, or ANY owned path is a crate entry root (`lib.rs`, `main.rs`,
 * `mod.rs`), under `src/bin/`, outside `<unitTargetPath>/src/`, not a `.rs`
 * file (e.g. directory prefix), or has non-identifier / unescapable-keyword
 * segments.
 */
export function buildRustScopedTestCommand(
  command: string,
  ownedPaths: readonly string[],
  unitTargetPath: string,
): string | undefined {
  if (ownedPaths.length === 0) return undefined;

  const trimmed = command.trim();
  const tokens = parseSimpleShellCommand(trimmed);
  if (!tokens) return undefined;

  const structure = findCargoTestStructure(tokens);
  if (!structure) return undefined;

  const normUnit = normalizePosixRel(unitTargetPath);
  const srcPrefix = normUnit && normUnit !== '.' ? `${normUnit}/src/` : 'src/';

  const filters: string[] = [];
  const seen = new Set<string>();

  for (const rawPath of ownedPaths) {
    if (!rawPath || rawPath.trim().endsWith('/') || rawPath.trim().endsWith('\\')) {
      return undefined;
    }
    const np = normalizePosixRel(rawPath);
    if (!np.startsWith(srcPrefix) || !np.endsWith('.rs')) {
      return undefined;
    }
    const relInSrc = np.slice(srcPrefix.length);
    if (
      relInSrc === 'lib.rs'
      || relInSrc === 'main.rs'
      || relInSrc === 'mod.rs'
      || relInSrc.startsWith('bin/')
    ) {
      return undefined;
    }
    let stem = relInSrc.slice(0, -'.rs'.length);
    if (stem.endsWith('/mod')) {
      stem = stem.slice(0, -'/mod'.length);
    }
    if (!stem) return undefined;

    const segments = stem.split('/');
    if (
      segments.some(
        (seg) => !RUST_MODULE_SEGMENT_RE.test(seg) || RUST_UNESCAPABLE_KEYWORDS.has(seg),
      )
    ) {
      return undefined;
    }
    const filter = `${segments.join('::')}::`;
    if (!seen.has(filter)) {
      seen.add(filter);
      filters.push(filter);
    }
  }

  if (filters.length === 0) return undefined;

  const cargoArgEnd = structure.dashDashIndex >= 0 ? structure.dashDashIndex : tokens.length;
  let hasLibCompatibleTargetSelection = false;
  for (let i = structure.testIndex + 1; i < cargoArgEnd; i++) {
    const val = tokens[i]!.value;
    if (val === '--lib' || val === '--tests' || val === '--all-targets') {
      hasLibCompatibleTargetSelection = true;
      continue;
    }
    if (
      val === '--bins'
      || val === '--bin'
      || val.startsWith('--bin=')
      || val === '--test'
      || val.startsWith('--test=')
      || val === '--doc'
      || val === '--examples'
      || val === '--example'
      || val.startsWith('--example=')
      || val === '--benches'
      || val === '--bench'
      || val.startsWith('--bench=')
    ) {
      return undefined;
    }
  }

  if (structure.dashDashIndex >= 0) {
    for (let i = structure.dashDashIndex + 1; i < tokens.length; i++) {
      const val = tokens[i]!.value;
      if (val === '--exact' || val === '--list') {
        return undefined;
      }
    }
  }

  const filterSuffix = filters.join(' ');
  const libPart = hasLibCompatibleTargetSelection ? '' : ' --lib';
  if (structure.dashDashIndex >= 0) {
    const dashTok = tokens[structure.dashDashIndex]!;
    const beforeDash = trimmed.slice(0, dashTok.start).trimEnd();
    const fromDash = trimmed.slice(dashTok.start);
    return `${beforeDash}${libPart} ${fromDash} ${filterSuffix}`;
  }

  return `${trimmed}${libPart} -- ${filterSuffix}`;
}

export const BUILT_IN_SERIAL_TEST_BUILDERS: Readonly<Record<string, LanguageBuildSerialTestFn>> = {
  rust: buildRustSerialTestCommand,
};

export const BUILT_IN_SCOPED_TEST_BUILDERS: Readonly<Record<string, LanguageBuildScopedTestFn>> = {
  rust: buildRustScopedTestCommand,
};
