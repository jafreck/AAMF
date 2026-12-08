/**
 * @module flow
 *
 * Declarative, runtime-owned migration flow.
 */

export { createMigrationFlow, migrationFlow, buildFlowUpToPhase } from './migration-flow.js';
export {
  nodeIdToPhase,
  PHASE_BOUNDARY_NODE_IDS,
  PHASE_NAMES,
  MAX_PHASE,
  MIGRATION_FLOW_ID,
} from './phase-registry.js';
export { AamfFlowCheckpointAdapter, Phase4CheckpointAdapter, SubflowCheckpointAdapter } from './checkpoint-adapter.js';
export type { MigrationFlowContext } from './context.js';
export type { TaskGraphOutput } from './steps/task-graph.js';
export type {
  ParityResultData,
  RetryTargetDetails,
  TerminalExhaustionDetails,
  CommandExecutionResult,
  EpochValidationResult,
  QualityGateMode,
} from './context.js';

// Re-export errors for backwards compatibility
export { TerminalExhaustionError, MigrationError, classifyError, type ClassifyErrorOptions } from './steps/shared.js';
