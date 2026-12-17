/**
 * Read-only node & entity inspection, O(1) live/historical agent output,
 * chronological execution traces, and exact runtime log filtering for the
 * AAMF migration visualizer.
 *
 * @module observability/node-inspector
 */

export { formatAgentOutputStream } from '@cadre-dev/framework/runtime';
export { formatCostUsd } from './visualizer-ui/format.js';
export { loadEntityInspection } from "./inspector/detail.js";
export type {
  ChronologicalTraceItem,
  EntityInspectionOptions,
  EntityInspectionPayload,
  EntityInspectionTaskItem,
  InspectionEntityKind,
  MigrationLogFilter,
  MigrationLogItem,
  NodeAttemptDetail,
  NodeGateDetail,
  NodeInvocationDetail,
  NodePlanMetadata,
  UnitActivityBreakdown,
} from "./inspector/types.js";
