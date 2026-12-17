/**
 * Language-specific test command adaptation policy for parallel test-race
 * probing during Stage 3 execution.
 *
 * @module languages/test-policy
 */

import { posix } from 'node:path';
import { findCargoSubcommand, parseSimpleShellCommand } from './lint-policy.js';
import type { LanguageAuthoredTestAttributionFn, LanguageBuildScopedTestFn, LanguageBuildSerialTestFn } from './types.js';
import { stripRustCommentsAndLiterals } from './wiring/rust-barrel.js';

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

function addedTestLines(diff: string, testPaths: ReadonlySet<string>): Map<string, Set<number>> {
  const added = new Map<string, Set<number>>();
  let lines: Set<number> | undefined;
  let lineNo = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      lines = undefined;
      lineNo = 0;
    } else if (lineNo === 0 && line.startsWith('+++ b/')) {
      const path = line.slice(6).replace(/\t$/, '');
      if (testPaths.has(path)) added.set(path, lines = new Set());
    } else if (lines) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) lineNo = Number(hunk[1]);
      else if (lineNo !== 0 && line.startsWith('+')) lines.add(lineNo++);
      else if (lineNo !== 0 && line.startsWith(' ')) lineNo++;
    }
  }
  return added;
}

interface RustTestScope {
  readonly close?: string;
  readonly module?: string;
  itemStart: number;
}

function collectPassingRustDeclarations(
  content: string, module: string, added: ReadonlySet<number>, matches: Map<string, boolean>, passing: ReadonlySet<string>,
): void {
  const source = stripRustCommentsAndLiterals(content);
  const scopes: RustTestScope[] = [{ module, itemStart: 0 }];
  let line = 1;
  for (const token of source.matchAll(/[\n{}()[\];]/g)) {
    const mark = token[0];
    if (mark === '\n') {
      line++;
      continue;
    }
    const scope = scopes.at(-1)!;
    const end = token.index;
    if (mark === '{' && scope.module !== undefined) {
      const header = source.slice(scope.itemStart, end);
      const attributes = /^(?:\s*#\s*!?\s*\[[^[\]]*\])*\s*/.exec(header)![0];
      const item = header.slice(attributes.length);
      const decl = item.replace(/^pub(?:\s*\([^)]*\))?\s+/, '');
      const nested = /^mod\s+(?:r#)?([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(decl)?.[1];
      const name = /^fn\s+(?:r#)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(decl)?.[1];
      const test = /#\s*\[\s*test\s*\]/.exec(attributes);
      const id = name && `${scope.module}::${name}`;
      if (id && passing.has(id)) {
        const headerLine = line - (header.match(/\n/g)?.length ?? 0);
        const fnLine = headerLine + (attributes.match(/\n/g)?.length ?? 0);
        const attrLine = test && headerLine + (attributes.slice(0, test.index).match(/\n/g)?.length ?? 0);
        // libtest reports the qualified name, not which cfg-selected declaration ran.
        matches.set(id, !matches.has(id) && attrLine !== null && added.has(attrLine)
          && added.has(fnLine) && !/#\s*\[\s*ignore\b/.test(attributes));
      }
      scopes.push({ close: '}', module: nested ? `${scope.module}::${nested}` : undefined, itemStart: end + 1 });
    } else if (mark === '{' || mark === '(' || mark === '[') {
      scopes.push({ close: mark === '{' ? '}' : mark === '(' ? ')' : ']', itemStart: end + 1 });
    } else if (mark === scope.close) {
      scopes.pop();
      if (mark === '}') scopes.at(-1)!.itemStart = end + 1;
    } else if (mark === ';' && scope.module !== undefined) {
      scope.itemStart = end + 1;
    }
  }
}

/** Attribute a passing result to the module scope and added declaration in the immutable candidate. */
export const hasPassingAuthoredRustTest: LanguageAuthoredTestAttributionFn = (diff, testFiles, unitTargetPath, passedTestNames) => {
  if (testFiles.length === 0 || passedTestNames.length === 0) return false;
  const passing = new Set(passedTestNames);
  const added = addedTestLines(diff, new Set(testFiles.map(({ path }) => path)));
  const matches = new Map<string, boolean>();
  const noAddedLines = new Set<number>();
  for (const { path, content } of testFiles) {
    const module = rustModulePath(path, unitTargetPath);
    if (module !== undefined) collectPassingRustDeclarations(content, module, added.get(path) ?? noAddedLines, matches, passing);
  }
  return [...matches.values()].some(Boolean);
};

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
