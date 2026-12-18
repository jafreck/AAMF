/**
 * Runtime Language Pack resolution & hook dispatch.
 *
 * Binds built-in scaffolders and post-generation module-tree synchronization
 * hooks onto declarative metadata from `src/languages/metadata.ts`.
 *
 * @module languages/registry
 */

import { syncRustModuleTree } from './rust-module-sync.js';
import { mergeCargoManifestWiring, mergeJsManifestWiring } from './wiring.js';
import type { Logger } from '../logging/logger.js';
import {
  BUILT_IN_BARREL_WIRING_MERGERS,
  BUILT_IN_MODULE_CANDIDATE_RESOLVERS,
} from './barrel-wiring.js';
import {
  BUILT_IN_DEAD_CODE_LINT_RELAXERS,
  BUILT_IN_UNIT_LINT_SCOPERS,
  findCargoSubcommand,
  parseSimpleShellCommand,
} from './lint-policy.js';
import {
  BUILT_IN_SCOPED_TEST_BUILDERS,
  BUILT_IN_SERIAL_TEST_BUILDERS,
} from './test-policy.js';
import { resolveLanguageMetadata } from './metadata.js';
import { BUILT_IN_SCAFFOLDERS, scaffoldGeneric } from './scaffolders.js';
import type {
  LanguageModuleSyncFn,
  LanguageManifestWiringFn,
  LanguageOfflineVerifyFlagFn,
  LanguagePack,
  LanguagePackOverrides,
  ModuleSyncResult,
  SyncModuleTreeOptions,
  VerificationLockfileCommand,
} from './types.js';

const BUILT_IN_MODULE_SYNCS: Readonly<Record<string, LanguageModuleSyncFn>> = {
  rust: syncRustModuleTree,
};

const BUILT_IN_MANIFEST_WIRING: Readonly<Record<string, LanguageManifestWiringFn>> = {
  rust: mergeCargoManifestWiring,
  typescript: mergeJsManifestWiring,
  javascript: mergeJsManifestWiring,
};

// Cargo global options that consume the following token as their value.
const CARGO_GLOBAL_VALUE_OPTION = String.raw`(?:--(?:color|config)|-[CZ])\s+(?:"[^"]*"|'[^']*'|\S+)`;
const CARGO_GLOBAL_FLAG = String.raw`-[^\s=-][^\s]*|--[^\s=]+(?:=\S+)?`;
const CARGO_OFFLINE_SEGMENT_RE = new RegExp(
  // Optional leading env assignments (e.g. `RUSTFLAGS="-D warnings" cargo test ...`),
  // an optional `+toolchain` override, and global options before the subcommand.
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
  if (sepIdx >= 0) {
    return `${prefix}${cargoCmd.slice(0, sepIdx)} --offline${cargoCmd.slice(sepIdx)}`;
  }
  return `${prefix}${cargoCmd} --offline`;
}

function applyCargoOfflineVerifyFlag(command: string): string {
  // Split on shell command separators while keeping separators intact
  const parts = command.split(/(\s*(?:&&|\|\||;)\s*)/);
  return parts
    .map((part, idx) => (idx % 2 === 0 ? appendOfflineToCargoSegment(part) : part))
    .join('');
}

const BUILT_IN_OFFLINE_VERIFY_HOOKS: Readonly<Record<string, LanguageOfflineVerifyFlagFn>> = {
  rust: applyCargoOfflineVerifyFlag,
};

function cargoVerificationLockfile(commands: readonly (string | undefined)[]): VerificationLockfileCommand | undefined {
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

const EMPTY_MODULE_SYNC_RESULT: ModuleSyncResult = {
  cratesScanned: 0,
  filesUpdated: [],
  declarationsAdded: 0,
};

/**
 * Resolve a complete target Language Pack (declarative metadata + runtime hooks)
 * for `language`, applying any config-defined `customPacks` overrides.
 */
export function resolveTargetLanguagePack(
  language: string,
  customPacks?: LanguagePackOverrides,
): LanguagePack {
  const metadata = resolveLanguageMetadata(language, customPacks);
  return {
    ...metadata,
    scaffold: BUILT_IN_SCAFFOLDERS[metadata.id] ?? scaffoldGeneric,
    syncModuleTree: BUILT_IN_MODULE_SYNCS[metadata.id],
    relaxDeadCodeLintCommand: BUILT_IN_DEAD_CODE_LINT_RELAXERS[metadata.id],
    scopeUnitLintCommand: BUILT_IN_UNIT_LINT_SCOPERS[metadata.id],
    mergeBarrelWiring: BUILT_IN_BARREL_WIRING_MERGERS[metadata.id],
    mergeManifestWiring: BUILT_IN_MANIFEST_WIRING[metadata.id],
    buildSerialTestCommand: BUILT_IN_SERIAL_TEST_BUILDERS[metadata.id],
    buildScopedTestCommand: BUILT_IN_SCOPED_TEST_BUILDERS[metadata.id],
    ...(metadata.id === 'rust' ? { verificationLockfile: cargoVerificationLockfile } : {}),
    resolveModuleCandidates: BUILT_IN_MODULE_CANDIDATE_RESOLVERS[metadata.id],
    applyOfflineVerifyFlag: BUILT_IN_OFFLINE_VERIFY_HOOKS[metadata.id],
  };
}

/**
 * Dispatch the target Language Pack's dead-code lint relaxation hook.
 */
export function relaxDeadCodeLintCommand(
  targetLanguage: string,
  command: string,
  customPacks?: LanguagePackOverrides,
): string | undefined {
  const pack = resolveTargetLanguagePack(targetLanguage, customPacks);
  return pack.relaxDeadCodeLintCommand?.(command);
}

/**
 * Append language-specific offline verification flags (e.g. Cargo `--offline`)
 * to a verification command when offline verification is active.
 */
export function applyOfflineVerifyFlag(
  targetLanguage: string,
  command: string,
  offlineVerify: boolean,
  customPacks?: LanguagePackOverrides,
): string {
  if (!offlineVerify) return command;
  const pack = resolveTargetLanguagePack(targetLanguage, customPacks);
  return pack.applyOfflineVerifyFlag ? pack.applyOfflineVerifyFlag(command) : command;
}

/**
 * Dispatch the target Language Pack's unit-scoped lint derivation hook.
 */
export function scopeUnitLintCommand(
  targetLanguage: string,
  command: string,
  packageName: string,
  customPacks?: LanguagePackOverrides,
): string | undefined {
  const pack = resolveTargetLanguagePack(targetLanguage, customPacks);
  return pack.scopeUnitLintCommand?.(command, packageName);
}

/**
 * Target-language module-tree synchronization hook. Dispatches through the
 * resolved target language pack (no-op for languages without a
 * `syncModuleTree` hook).
 */
export async function syncTargetModuleTree(
  targetLanguage: string,
  targetRoot: string,
  logger?: Logger,
  options?: SyncModuleTreeOptions,
  customPacks?: LanguagePackOverrides,
): Promise<ModuleSyncResult> {
  const pack = resolveTargetLanguagePack(targetLanguage, customPacks);
  if (!pack.syncModuleTree) {
    return { ...EMPTY_MODULE_SYNC_RESULT, filesUpdated: [] };
  }
  return pack.syncModuleTree(targetRoot, logger, options);
}
