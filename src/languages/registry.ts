/**
 * Runtime Language Pack resolution & hook dispatch.
 *
 * Binds built-in scaffolders and post-generation module-tree synchronization
 * hooks onto declarative metadata from `src/languages/metadata.ts`.
 *
 * @module languages/registry
 */

import { syncRustModuleTree } from '../core/rust-module-sync.js';
import type { Logger } from '../logging/logger.js';
import {
  BUILT_IN_DEAD_CODE_LINT_RELAXERS,
  BUILT_IN_UNIT_LINT_SCOPERS,
} from './lint-policy.js';
import { resolveLanguageMetadata } from './metadata.js';
import { BUILT_IN_SCAFFOLDERS, scaffoldGeneric } from './scaffolders.js';
import { BUILT_IN_UNIT_PACKAGE_NAME_RESOLVERS } from './unit-manifest.js';
import type {
  LanguageModuleSyncFn,
  LanguagePack,
  LanguagePackOverrides,
  ModuleSyncResult,
  SyncModuleTreeOptions,
} from './types.js';

const BUILT_IN_MODULE_SYNCS: Readonly<Record<string, LanguageModuleSyncFn>> = {
  rust: syncRustModuleTree,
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
    scaffold: BUILT_IN_SCAFFOLDERS[metadata.id] ?? scaffoldGeneric,
    syncModuleTree: BUILT_IN_MODULE_SYNCS[metadata.id],
    resolveUnitPackageName: BUILT_IN_UNIT_PACKAGE_NAME_RESOLVERS[metadata.id],
    relaxDeadCodeLintCommand: BUILT_IN_DEAD_CODE_LINT_RELAXERS[metadata.id],
    scopeUnitLintCommand: BUILT_IN_UNIT_LINT_SCOPERS[metadata.id],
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
 * Target-language module-tree synchronization hook run at exclusive quiescent
 * barriers between parallel code generation and verification. Dispatches
 * through the resolved target language pack (no-op for languages without a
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

/**
 * Synchronize module declarations ONLY for files newly added in the currently
 * active target transaction. Prevents serial recovery/fix phases from
 * re-declaring pre-existing files whose module declarations an agent
 * intentionally removed (e.g., profile-excluded legacy/platform modules).
 */
export async function syncTransactionAddedTargetModules(
  targetLanguage: string,
  targetRoot: string,
  targetChanges?: { listAddedFilesInActiveTransaction(): Promise<string[] | undefined> },
  logger?: Logger,
  customPacks?: LanguagePackOverrides,
): Promise<ModuleSyncResult> {
  const pack = resolveTargetLanguagePack(targetLanguage, customPacks);
  if (!pack.syncModuleTree) {
    return { ...EMPTY_MODULE_SYNC_RESULT, filesUpdated: [] };
  }
  const addedFiles = await targetChanges?.listAddedFilesInActiveTransaction();
  if (addedFiles === undefined) {
    logger?.warn(
      `Skipping transaction-scoped ${pack.id} module sync: no active target transaction found (failing closed to preserve excluded modules)`,
    );
    return { ...EMPTY_MODULE_SYNC_RESULT, filesUpdated: [] };
  }
  return pack.syncModuleTree(targetRoot, logger, { onlyFiles: addedFiles });
}
