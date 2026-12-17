/**
 * Read-only node & entity inspection, O(1) live/historical agent output,
 * chronological execution traces, and exact runtime log filtering for the
 * AAMF migration visualizer.
 *
 * @module observability/node-inspector
 */

export {
  clearAgentMetaCache,
  computeInvocationStartedAt,
  formatAgentOutputStream,
  formatAgentOutputText,
  formatCostUsd,
  isAgentMetaLive,
  isPendingDispatchLive,
  parseStageNumber,
  readAgentMetaById,
  readCleanAgentOutputTail,
  readRecentAgentMetaFiles,
  type AgentMetaLivenessContext,
} from "./inspector/agent-output.js";
export { loadRecentMigrationLogs } from "./inspector/artifacts.js";
export { loadEntityInspection } from "./inspector/stage-detail.js";
export { loadNodeDetail } from "./inspector/unit-task-detail.js";
export type {
  AgentLogMetaExtended,
  AgentMetaFileEntry,
  ChronologicalTraceItem,
  CleanAgentOutputTail,
  EntityInspectionOptions,
  EntityInspectionPayload,
  EntityInspectionTaskItem,
  InspectionEntityKind,
  MigrationLogFilter,
  MigrationLogItem,
  NodeAttemptDetail,
  NodeDetailPayload,
  NodeGateDetail,
  NodeInvocationDetail,
  NodePlanMetadata,
  StageArtifactSummary,
  UnitActivityBreakdown,
} from "./inspector/types.js";
