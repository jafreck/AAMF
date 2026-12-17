/**
 * Public entry point for the AAMF 6-stage pipeline runtime.
 *
 * @module pipeline
 */

export * from './types.js';
export * from './runtime/index.js';
export * from './stages/index.js';
export * from './convergence/index.js';
export * from './units/index.js';
export * from './flow.js';
export {
  boundLine, deriveGenericFamilyStem, extractStage4FailureItems, formatFullStage4Diagnostics,
  isPureTimeoutOracleFailure, normalizeStage4DiagnosticText, type Stage4FailureItem,
} from '../verification/workspace/diagnostics.js';
export { extractGateRawStreams, type GateRawStream } from '../verification/diagnostic-pack.js';
export { buildStage4DeterministicGateSteps } from '../verification/workspace/gates.js';
export { matchPathToCompilationUnit, normalizeRepoRelativePath } from '../workspace/paths.js';
export { getMigrationPolicy, migrationPolicy, type MigrationPolicy } from '../policy/index.js';
