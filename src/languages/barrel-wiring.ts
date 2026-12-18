/**
 * Language-specific idempotent root barrel wiring mergers and module-candidate resolvers.
 *
 * Implementations live in focused modules under `src/languages/wiring/`; this
 * entry point exports the implementations.
 *
 * @module languages/barrel-wiring
 */

import { resolveGenericModuleCandidates } from './wiring/generic-barrel.js';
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
  resolveRustModuleCandidates,
};
