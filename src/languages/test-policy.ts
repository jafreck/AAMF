/**
 * Language-specific test command adaptation policy for parallel test-race
 * probing during Stage 3 execution.
 *
 * @module languages/test-policy
 */

import { posix } from 'node:path';
import { findCargoSubcommand, parseSimpleShellCommand } from './lint-policy.js';
import type { LanguageBuildScopedTestFn, LanguageBuildSerialTestFn } from './types.js';

const RUST_MODULE_SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RUST_UNESCAPABLE_KEYWORDS = new Set(['crate', 'self', 'Self', 'super']);
const LIB_COMPATIBLE_TARGET_FLAGS = new Set(['--lib', '--tests', '--all-targets']);
const NON_LIB_TARGET_FLAG_RE = /^--(bins|doc|examples|benches|(?:bin|test|example|bench)(?:=.*)?)$/;

const normalizePosixRel = (raw: string): string =>
  posix.normalize(raw.trim().replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');

function rustModulePath(path: string, unitTargetPath: string): string | undefined {
  const normUnit = normalizePosixRel(unitTargetPath);
  const srcPrefix = normUnit && normUnit !== '.' ? `${normUnit}/src/` : 'src/';
  if (!path || /[/\\]$/.test(path.trim())) return undefined;
  const np = normalizePosixRel(path);
  if (!np.startsWith(srcPrefix) || !np.endsWith('.rs')) return undefined;
  const rel = np.slice(srcPrefix.length);
  if (rel === 'lib.rs' || rel === 'main.rs' || rel === 'mod.rs' || rel.startsWith('bin/')) return undefined;
  const segments = rel.slice(0, -3).replace(/\/mod$/, '').split('/');
  if (segments.some((s) => !RUST_MODULE_SEGMENT_RE.test(s) || RUST_UNESCAPABLE_KEYWORDS.has(s))) return undefined;
  return segments.join('::');
}

/** Match new test declarations in authored, conventional Rust modules against exact passing libtest IDs. */
export function hasPassingAuthoredRustTest(
  diff: string,
  testFiles: readonly string[],
  unitTargetPath: string,
  passedTestNames: readonly string[],
): boolean {
  const names = new Set(passedTestNames);
  if (names.size === 0) return false;
  const testPaths = new Set(testFiles);
  let module: string | undefined;
  let pendingTestAttribute = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) module = undefined;
    if (line.startsWith('+++ b/')) {
      const path = line.slice(6).replace(/\t$/, '');
      module = testPaths.has(path) ? rustModulePath(path, unitTargetPath) : undefined;
    }
    if (!module || !line.startsWith('+') || line.startsWith('+++')) {
      pendingTestAttribute = false;
      continue;
    }
    const text = line.slice(1).trim();
    const inlineModule = /^#\[\s*cfg\(test\)\s*\]\s*mod\s+tests\s*\{\s*/.exec(text);
    const attribute = /^#\[\s*test\s*\]\s*/.exec(text.slice(inlineModule?.[0].length ?? 0));
    const declaration: string = attribute
      ? text.slice((inlineModule?.[0].length ?? 0) + attribute[0].length)
      : pendingTestAttribute ? text : '';
    const name = /^fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(declaration)?.[1];
    if (name && (names.has(`${module}::tests::${name}`) || (!inlineModule && names.has(`${module}::${name}`)))) return true;
    pendingTestAttribute = Boolean(attribute && !declaration);
  }
  return false;
}

/**
 * Rewrite a simple `cargo test` command to run serially (`--test-threads=1`).
 * Fails closed (`undefined`) on non-`cargo test` / compound shell commands or
 * when `--test-threads` / `RUST_TEST_THREADS=1` is already present.
 */
export function buildRustSerialTestCommand(command: string): string | undefined {
  const trimmed = command.trim();
  const tokens = parseSimpleShellCommand(trimmed);
  const parsed = tokens && findCargoSubcommand(tokens, 'test');
  if (!parsed) return undefined;

  if (
    tokens.slice(0, parsed.cargoIndex).some((t) => t.value === 'RUST_TEST_THREADS=1')
    || tokens
      .slice(parsed.subcommandIndex + 1)
      .some((t) => t.value === '--test-threads' || t.value.startsWith('--test-threads='))
  ) {
    return undefined;
  }

  return parsed.dashDashIndex >= 0
    ? `${trimmed} --test-threads=1`
    : `${trimmed} -- --test-threads=1`;
}

/**
 * Derive a leaf-scoped parallel `cargo test` command for concrete `.rs` files
 * under `<unitTargetPath>/src/` (e.g. `src/a/b.rs` -> `a::b::`, `src/a/mod.rs`
 * -> `a::`). Fails closed (`undefined`) on compound/non-`cargo test` commands,
 * non-library target flags, `--exact`/`--list`, crate roots, `src/bin/*`,
 * non-`.rs` paths, paths outside `<unitTargetPath>/src/`, or invalid/keyword segments.
 */
export function buildRustScopedTestCommand(
  command: string,
  ownedPaths: readonly string[],
  unitTargetPath: string,
): string | undefined {
  if (ownedPaths.length === 0) return undefined;
  const trimmed = command.trim();
  const tokens = parseSimpleShellCommand(trimmed);
  const parsed = tokens && findCargoSubcommand(tokens, 'test');
  if (!parsed) return undefined;

  const cargoArgEnd = parsed.dashDashIndex >= 0 ? parsed.dashDashIndex : tokens.length;
  let hasLibTarget = false;
  for (let i = parsed.subcommandIndex + 1; i < cargoArgEnd; i++) {
    const val = tokens[i]!.value;
    if (LIB_COMPATIBLE_TARGET_FLAGS.has(val)) hasLibTarget = true;
    else if (NON_LIB_TARGET_FLAG_RE.test(val)) return undefined;
  }
  if (
    parsed.dashDashIndex >= 0
    && tokens.slice(parsed.dashDashIndex + 1).some((t) => t.value === '--exact' || t.value === '--list')
  ) {
    return undefined;
  }

  const filters = new Set<string>();
  for (const rawPath of ownedPaths) {
    const module = rustModulePath(rawPath, unitTargetPath);
    if (!module) return undefined;
    filters.add(`${module}::`);
  }

  const filterSuffix = [...filters].join(' ');
  const libPart = hasLibTarget ? '' : ' --lib';
  if (parsed.dashDashIndex >= 0) {
    const dashStart = tokens[parsed.dashDashIndex]!.start;
    return `${trimmed.slice(0, dashStart).trimEnd()}${libPart} ${trimmed.slice(dashStart)} ${filterSuffix}`;
  }
  return `${trimmed}${libPart} -- ${filterSuffix}`;
}

export const BUILT_IN_SERIAL_TEST_BUILDERS: Readonly<Record<string, LanguageBuildSerialTestFn>> = {
  rust: buildRustSerialTestCommand,
};

export const BUILT_IN_SCOPED_TEST_BUILDERS: Readonly<Record<string, LanguageBuildScopedTestFn>> = {
  rust: buildRustScopedTestCommand,
};
