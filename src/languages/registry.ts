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
  splitShellCommandSegments,
} from './lint-policy.js';
import {
  BUILT_IN_SCOPED_TEST_BUILDERS,
  BUILT_IN_SERIAL_TEST_BUILDERS,
} from './test-policy.js';
import { resolveLanguageMetadata } from './metadata.js';
import { BUILT_IN_SCAFFOLDERS, scaffoldGeneric } from './scaffolders.js';
import { withScaffoldCommand } from './scaffold-command.js';
import { BUILT_IN_UNIT_PACKAGE_NAME_RESOLVERS } from './unit-manifest.js';
import type {
  LanguageModuleSyncFn,
  LanguageManifestWiringFn,
  LanguageOfflineVerifyFlagFn,
  LanguagePack,
  LanguagePackOverrides,
  ModuleSyncResult,
  SyncModuleTreeOptions,
} from './types.js';

const BUILT_IN_MODULE_SYNCS: Readonly<Record<string, LanguageModuleSyncFn>> = {
  rust: syncRustModuleTree,
};

const BUILT_IN_MANIFEST_WIRING: Readonly<Record<string, LanguageManifestWiringFn>> = {
  rust: mergeCargoManifestWiring,
  typescript: mergeJsManifestWiring,
  javascript: mergeJsManifestWiring,
};

function appendOfflineToCargoSegment(segment: string): string {
  const tokens = parseSimpleShellCommand(segment);
  if (!tokens) return segment;
  const structure = ['build', 'test', 'clippy', 'check']
    .map(subcommand => findCargoSubcommand(tokens, subcommand))
    .find(value => value !== undefined);
  if (!structure) return segment;
  const argEnd = structure.dashDashIndex >= 0 ? structure.dashDashIndex : tokens.length;
  if (tokens.slice(structure.subcommandIndex + 1, argEnd).some(token => token.value === '--offline')) return segment;
  if (structure.dashDashIndex >= 0) {
    const insertion = tokens[structure.dashDashIndex]!.start;
    return `${segment.slice(0, insertion)}--offline ${segment.slice(insertion)}`;
  }
  const insertion = tokens[tokens.length - 1]!.end;
  return `${segment.slice(0, insertion)} --offline${segment.slice(insertion)}`;
}

/** Append `--offline` to every Cargo build/test/clippy/check in a quote-aware shell list or pipeline. */
function applyCargoOfflineVerifyFlag(command: string): string {
  return splitShellCommandSegments(command)
    .map(({ text, separator }) => `${appendOfflineToCargoSegment(text)}${separator}`)
    .join('');
}

const BUILT_IN_OFFLINE_VERIFY_HOOKS: Readonly<Record<string, LanguageOfflineVerifyFlagFn>> = {
  rust: applyCargoOfflineVerifyFlag,
};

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
    scaffold: withScaffoldCommand(metadata.scaffoldCommand, BUILT_IN_SCAFFOLDERS[metadata.id] ?? scaffoldGeneric),
    syncModuleTree: BUILT_IN_MODULE_SYNCS[metadata.id],
    resolveUnitPackageName: BUILT_IN_UNIT_PACKAGE_NAME_RESOLVERS[metadata.id],
    relaxDeadCodeLintCommand: BUILT_IN_DEAD_CODE_LINT_RELAXERS[metadata.id],
    scopeUnitLintCommand: BUILT_IN_UNIT_LINT_SCOPERS[metadata.id],
    mergeBarrelWiring: BUILT_IN_BARREL_WIRING_MERGERS[metadata.id],
    mergeManifestWiring: BUILT_IN_MANIFEST_WIRING[metadata.id],
    buildSerialTestCommand: BUILT_IN_SERIAL_TEST_BUILDERS[metadata.id],
    buildScopedTestCommand: BUILT_IN_SCOPED_TEST_BUILDERS[metadata.id],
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
