/**
 * Language-specific lint command adaptation policy for bottom-up migrations.
 *
 * Keeps compilation-unit-aware lint rewriting declarative inside Language Packs
 * so flow steps never hardcode language branches or compiler flags.
 *
 * @module languages/lint-policy
 */

import type { VerificationLockfileCommand } from './types.js';
import { isShellSafePackageName } from './unit-manifest.js';

export interface ShellToken {
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const CARGO_TOOLCHAIN_RE = /^\+[A-Za-z0-9._-]+$/;
const FORBIDDEN_UNCONDITIONAL_RE = /[`\r\n\0]|\$\(/;
const UNQUOTED_COMPOUND_OR_REDIRECT_RE = /[;|&<>()]/;

/**
 * Parse a single simple shell command into tokens with source offsets.
 * Returns `undefined` for empty commands, compound pipelines/lists (`&&`, `||`,
 * `;`, `|`), redirections, subshells, command substitutions (`` ` ``, `$(`),
 * or malformed quoting/escaping so rewrites fail safely without corrupting
 * arbitrary shell expressions.
 */
export function parseSimpleShellCommand(command: string): ShellToken[] | undefined {
  if (!command || FORBIDDEN_UNCONDITIONAL_RE.test(command)) {
    return undefined;
  }

  const tokens: ShellToken[] = [];
  let i = 0;
  const len = command.length;

  while (i < len) {
    while (i < len && /\s/.test(command[i]!)) {
      i++;
    }
    if (i >= len) break;

    const start = i;
    let value = '';
    let quote: '\'' | '"' | null = null;
    let escaped = false;

    while (i < len) {
      const ch = command[i]!;
      if (escaped) {
        value += ch;
        escaped = false;
        i++;
        continue;
      }
      if (quote === '\'') {
        if (ch === '\'') {
          quote = null;
        } else {
          value += ch;
        }
        i++;
        continue;
      }
      if (quote === '"') {
        if (ch === '\\') {
          escaped = true;
          i++;
          continue;
        }
        if (ch === '"') {
          quote = null;
          i++;
          continue;
        }
        value += ch;
        i++;
        continue;
      }

      if (/\s/.test(ch)) {
        break;
      }
      if (UNQUOTED_COMPOUND_OR_REDIRECT_RE.test(ch) || (ch === '#' && i === start)) {
        return undefined;
      }
      if (ch === '\\') {
        escaped = true;
        i++;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        quote = ch;
        i++;
        continue;
      }
      value += ch;
      i++;
    }

    if (quote !== null || escaped) {
      return undefined;
    }

    tokens.push({ value, start, end: i });
  }

  return tokens.length > 0 ? tokens : undefined;
}

function isCargoExecutable(token: string): boolean {
  const normalized = token.replaceAll('\\', '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  return base === 'cargo' || base === 'cargo.exe';
}

export function findCargoSubcommand(
  tokens: readonly ShellToken[],
  subcommand: string,
): { readonly cargoIndex: number; readonly subcommandIndex: number; readonly dashDashIndex: number } | undefined {
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx]!.value)) idx++;
  if (idx >= tokens.length || !isCargoExecutable(tokens[idx]!.value)) return undefined;
  const cargoIndex = idx++;
  if (idx < tokens.length && CARGO_TOOLCHAIN_RE.test(tokens[idx]!.value)) idx++;
  if (idx >= tokens.length || tokens[idx]!.value !== subcommand) return undefined;
  const dashDashIndex = tokens.findIndex((tok, pos) => pos > idx && tok.value === '--');
  return { cargoIndex, subcommandIndex: idx, dashDashIndex };
}

function normalizeRustLintName(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replaceAll('-', '_');
  return trimmed.startsWith('rust::') ? trimmed.slice('rust::'.length) : trimmed;
}

/**
 * Inspect rustc/clippy arguments after `--` to determine whether `dead_code`
 * is already allowed (no rewrite needed) or explicitly forbidden (cannot be
 * safely overridden with `-A dead_code`).
 */
function inspectRustDeadCodeDirective(
  rustcTokens: readonly ShellToken[],
): 'allowed' | 'forbidden' | 'active' {
  type DeadCodeState = 'allowed-dead-code' | 'allowed-warnings' | 'forbidden' | 'active';
  let state: DeadCodeState = 'active';
  const nextState = (
    current: DeadCodeState,
    level: 'allow' | 'warn' | 'deny' | 'forbid',
    rawLint: string,
  ): DeadCodeState => {
    const lint = normalizeRustLintName(rawLint);
    const matchesDeadCode = lint === 'dead_code' || lint === 'unused';
    const matchesAllWarnings = lint === 'warnings';
    if (level === 'forbid' && (matchesDeadCode || matchesAllWarnings)) {
      return 'forbidden';
    }
    if (current === 'forbidden') return 'forbidden';
    if (level === 'allow') {
      if (matchesDeadCode) return 'allowed-dead-code';
      if (matchesAllWarnings && current !== 'allowed-dead-code') return 'allowed-warnings';
    } else if (level === 'warn' || level === 'deny') {
      if (matchesDeadCode) return 'active';
      if (matchesAllWarnings && current === 'allowed-warnings') return 'active';
    }
    return current;
  };

  for (let i = 0; i < rustcTokens.length; i++) {
    const val = rustcTokens[i]!.value;
    if (val === '-A' || val === '--allow') {
      if (i + 1 < rustcTokens.length) state = nextState(state, 'allow', rustcTokens[++i]!.value);
    } else if (val.startsWith('--allow=')) {
      state = nextState(state, 'allow', val.slice('--allow='.length));
    } else if (val.startsWith('-A') && val.length > 2) {
      const rest = val.slice(2);
      state = nextState(state, 'allow', rest.startsWith('=') ? rest.slice(1) : rest);
    } else if (val === '-W' || val === '--warn') {
      if (i + 1 < rustcTokens.length) state = nextState(state, 'warn', rustcTokens[++i]!.value);
    } else if (val.startsWith('--warn=')) {
      state = nextState(state, 'warn', val.slice('--warn='.length));
    } else if (val.startsWith('-W') && val.length > 2) {
      const rest = val.slice(2);
      state = nextState(state, 'warn', rest.startsWith('=') ? rest.slice(1) : rest);
    } else if (val === '-D' || val === '--deny') {
      if (i + 1 < rustcTokens.length) state = nextState(state, 'deny', rustcTokens[++i]!.value);
    } else if (val.startsWith('--deny=')) {
      state = nextState(state, 'deny', val.slice('--deny='.length));
    } else if (val.startsWith('-D') && val.length > 2) {
      const rest = val.slice(2);
      state = nextState(state, 'deny', rest.startsWith('=') ? rest.slice(1) : rest);
    } else if (val === '-F' || val === '--forbid') {
      if (i + 1 < rustcTokens.length) state = nextState(state, 'forbid', rustcTokens[++i]!.value);
    } else if (val.startsWith('--forbid=')) {
      state = nextState(state, 'forbid', val.slice('--forbid='.length));
    } else if (val.startsWith('-F') && val.length > 2) {
      const rest = val.slice(2);
      state = nextState(state, 'forbid', rest.startsWith('=') ? rest.slice(1) : rest);
    }
  }
  return state === 'allowed-dead-code' || state === 'allowed-warnings' ? 'allowed' : state;
}

/**
 * Relax `dead_code` diagnostics for a simple `cargo clippy` command while
 * compilation units are still incomplete during bottom-up migration.
 *
 * Appends `-A dead_code` after `--` (or `-- -A dead_code` when no `--`
 * separator is present). Returns `undefined` when `command` is not a simple
 * `cargo clippy` invocation, contains compound shell syntax, or already
 * allows/forbids `dead_code`.
 */
export function relaxRustDeadCodeLintCommand(command: string): string | undefined {
  const trimmed = command.trim();
  const tokens = parseSimpleShellCommand(trimmed);
  if (!tokens) return undefined;

  const structure = findCargoSubcommand(tokens, 'clippy');
  if (!structure) return undefined;

  const rustcTokens = structure.dashDashIndex >= 0
    ? tokens.slice(structure.dashDashIndex + 1)
    : [];
  const directive = inspectRustDeadCodeDirective(rustcTokens);
  if (directive === 'allowed' || directive === 'forbidden') {
    return undefined;
  }

  return structure.dashDashIndex >= 0
    ? `${trimmed} -A dead_code`
    : `${trimmed} -- -A dead_code`;
}

/**
 * Derive a compilation-unit-scoped strict `cargo clippy` command from a simple
 * `cargo clippy --workspace ...` invocation by replacing `--workspace` with
 * `-p <packageName>`.
 *
 * An explicit selector for the same package is already scoped. Returns
 * `undefined` when the command is not simple, package selection conflicts,
 * or it cannot be scoped to this unit.
 */
export function scopeRustUnitLintCommand(
  command: string,
  packageName: string,
): string | undefined {
  if (!isShellSafePackageName(packageName)) {
    return undefined;
  }

  const trimmed = command.trim();
  const tokens = parseSimpleShellCommand(trimmed);
  if (!tokens) return undefined;

  const structure = findCargoSubcommand(tokens, 'clippy');
  if (!structure) return undefined;

  const cargoArgEnd = structure.dashDashIndex >= 0 ? structure.dashDashIndex : tokens.length;
  let workspaceToken: ShellToken | undefined;
  let selectedPackage: string | undefined;

  for (let i = structure.subcommandIndex + 1; i < cargoArgEnd; i++) {
    const tok = tokens[i]!;
    const val = tok.value;
    if (val === '-p' || val === '--package') {
      if (selectedPackage !== undefined || i + 1 >= cargoArgEnd) return undefined;
      selectedPackage = tokens[++i]!.value;
    } else if (val.startsWith('--package=')) {
      if (selectedPackage !== undefined) return undefined;
      selectedPackage = val.slice('--package='.length);
    } else if (val.startsWith('-p') && !val.startsWith('--')) {
      if (selectedPackage !== undefined) return undefined;
      selectedPackage = val.slice(2);
    } else if (
      val === '--exclude'
      || val.startsWith('--exclude=')
      || val === '--all'
    ) {
      return undefined;
    } else if (val === '--workspace') {
      if (workspaceToken) {
        return undefined;
      }
      workspaceToken = tok;
    }
  }

  if (selectedPackage !== undefined) {
    return selectedPackage === packageName && !workspaceToken ? trimmed : undefined;
  }
  if (!workspaceToken) {
    return undefined;
  }

  return `${trimmed.slice(0, workspaceToken.start)}-p ${packageName}${trimmed.slice(workspaceToken.end)}`;
}

const CARGO_GLOBAL_VALUE_OPTION = String.raw`(?:--(?:color|config)|-[CZ])\s+(?:"[^"]*"|'[^']*'|\S+)`;
const CARGO_GLOBAL_FLAG = String.raw`-[^\s=-][^\s]*|--[^\s=]+(?:=\S+)?`;
const CARGO_OFFLINE_SEGMENT_RE = new RegExp(
  String.raw`^(\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*)`
  + String.raw`(cargo(?:\s+\+[\w.-]+)?(?:\s+(?:${CARGO_GLOBAL_VALUE_OPTION}|${CARGO_GLOBAL_FLAG}))*\s+(?:build|test|clippy|check)(?:\s.*)?)$`,
);

function appendOfflineToCargoSegment(segment: string): string {
  if (/(?:^|\s)--offline(?:\s|$)/.test(segment)) return segment;
  const cargoMatch = CARGO_OFFLINE_SEGMENT_RE.exec(segment);
  if (!cargoMatch) return segment;
  const prefix = cargoMatch[1]!;
  const cargoCmd = cargoMatch[2]!;
  const sepIdx = cargoCmd.indexOf(' -- ');
  if (sepIdx >= 0) return `${prefix}${cargoCmd.slice(0, sepIdx)} --offline${cargoCmd.slice(sepIdx)}`;
  return `${prefix}${cargoCmd} --offline`;
}

export function applyCargoOfflineVerifyFlag(command: string): string {
  return command.split(/(\s*(?:&&|\|\||;)\s*)/)
    .map((part, idx) => (idx % 2 === 0 ? appendOfflineToCargoSegment(part) : part))
    .join('');
}

export function cargoVerificationLockfile(commands: readonly (string | undefined)[]): VerificationLockfileCommand | undefined {
  for (const command of commands) {
    const tokens = command && parseSimpleShellCommand(command);
    if (!tokens) continue;
    const cargo = findCargoSubcommand(tokens, 'build') ?? findCargoSubcommand(tokens, 'test');
    if (!cargo || cargo.cargoIndex !== 0 || tokens.some(token => /^(?:--manifest-path|--lockfile-path)(?:=|$)/.test(token.value))) continue;
    return {
      command: tokens[0]!.value,
      args: [...tokens.slice(1, cargo.subcommandIndex).map(token => token.value), 'update', '--workspace', '--offline'],
      manifest: 'Cargo.toml',
      lockfile: 'Cargo.lock',
    };
  }
}
