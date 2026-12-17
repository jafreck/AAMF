/**
 * Deterministic left-to-right hierarchical compound-graph DAG layout engine
 * backed by the Eclipse Layout Kernel (`elkjs`).
 *
 * @module observability/graph-layout
 */

export {
  TASK_STATE_ORDER,
  TASK_STATE_STYLES,
  UNIT_STATE_ORDER,
  UNIT_STATE_STYLES,
  type DagLayoutOptions,
  type EdgeVisualState,
  type GraphEdge,
  type GraphLayoutTelemetry,
  type LayoutNodeBase,
  type StateVisualStyle,
  type TaskGraphLayout,
  type TaskGraphNode,
  type TaskNodeKind,
  type TaskNodeTelemetry,
  type TaskVisualState,
  type UnitExecutionModeVisual,
  type UnitGraphLayout,
  type UnitGraphNode,
  type UnitGroupBox,
  type UnitNodeTelemetry,
  type UnitVisualState,
} from "./layout/types.js";
export {
  disambiguateTaskLabel,
  disambiguateUnitTaskLabels,
} from "./layout/labels.js";
export {
  augmentWideUnitLifecycleTasks,
  inferUnitExecutionModeDecisions,
  inferUnitExecutionModes,
  resolveEffectiveTaskStates,
} from "./layout/lifecycle.js";
export {
  computeTaskGraphLayout,
  computeUnitGraphLayout,
  computeUnitScopedTaskGraphLayout,
  createEmptyTaskGraphLayout,
  createEmptyUnitGraphLayout,
} from "./layout/render-layouts.js";
