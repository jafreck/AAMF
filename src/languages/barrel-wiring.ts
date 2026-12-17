/**
 * Language-specific idempotent root barrel wiring mergers and module-candidate resolvers.
 *
 * Implementations live in focused modules under `src/languages/wiring/`; this
 * entry point preserves the public API and built-in lookup maps.
 *
 * @module languages/barrel-wiring
 */

import type { LanguageBarrelWiringMergeFn, LanguageModuleCandidatesFn } from './types.js';
import {
  resolveGenericModuleCandidates,
  resolveModuleCandidatesForPack,
} from './wiring/generic-barrel.js';
import {
  mergeRustBarrelWiring,
  normalizeRustTopLevelModuleIdent,
  resolveRustModuleCandidates,
} from './wiring/rust-barrel.js';
import { mergeTypeScriptBarrelWiring } from './wiring/ts-barrel.js';
import { mergePythonBarrelWiring } from './wiring/python-barrel.js';

export {
  mergePythonBarrelWiring,
  mergeRustBarrelWiring,
  mergeTypeScriptBarrelWiring,
  normalizeRustTopLevelModuleIdent,
  resolveGenericModuleCandidates,
  resolveModuleCandidatesForPack,
  resolveRustModuleCandidates,
};

/** Built-in idempotent barrel wiring mergers indexed by canonical Language Pack ID. */
export const BUILT_IN_BARREL_WIRING_MERGERS: Readonly<Record<string, LanguageBarrelWiringMergeFn>> = {
  rust: mergeRustBarrelWiring,
  typescript: mergeTypeScriptBarrelWiring,
  javascript: mergeTypeScriptBarrelWiring,
  python: mergePythonBarrelWiring,
};

/** Built-in module-reference-to-path-candidate resolvers indexed by canonical Language Pack ID. */
export const BUILT_IN_MODULE_CANDIDATE_RESOLVERS: Readonly<Record<string, LanguageModuleCandidatesFn>> = {
  rust: resolveRustModuleCandidates,
};
