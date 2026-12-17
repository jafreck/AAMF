/**
 * Shared TypeScript types for the browser visualizer application.
 *
 * Imports server-side view-model and layout contracts directly from
 * `src/observability/` via `import type` so zero Node.js code enters the bundle.
 *
 * @module visualizer/types
 */

import type {
  EdgeVisualState,
  GraphEdge,
  StateVisualStyle,
  TaskGraphLayout,
  TaskGraphNode,
  TaskVisualState,
  UnitGraphLayout,
  UnitGraphNode,
  UnitGroupBox,
  UnitVisualState,
} from '../../src/observability/layout/types.js';
import type {
  EntityInspectionPayload,
  InspectionEntityKind,
  NodeInvocationDetail,
} from '../../src/observability/inspector/types.js';
import type {
  ActiveAgentSummary,
  ProgressSnapshot,
  RunProcessStatus,
  Stage4ProgressView,
  StageProgressSummary,
} from '../../src/observability/progress-types.js';
import type {
  HistoryInvocationItem,
  HistoryPayload,
  TimelineBreakdownEntry,
  TimelinePayload,
} from '../../src/observability/projector/types.js';
import type {
  Stage4GateLabelRule,
  Stage4StatusPresentation,
  Stage4WaveOutcomePresentation,
} from '../../src/observability/visualizer-ui/html/convergence-html.js';
import type {
  DefaultStageMeta,
  RunStatusPresentation,
} from '../../src/observability/visualizer-ui/html/header.js';

export interface VisualizerPayload {
  readonly snapshot: ProgressSnapshot;
  readonly taskLayout: TaskGraphLayout;
  readonly unitLayout: UnitGraphLayout;
  readonly topologyHash: string;
}

export type {
  ActiveAgentSummary as ActiveAgentView,
  DefaultStageMeta,
  EdgeVisualState,
  EntityInspectionPayload,
  GraphEdge,
  HistoryInvocationItem,
  HistoryPayload,
  InspectionEntityKind,
  NodeInvocationDetail,
  ProgressSnapshot,
  RunProcessStatus,
  RunStatusPresentation,
  Stage4GateLabelRule,
  Stage4ProgressView,
  Stage4StatusPresentation,
  Stage4WaveOutcomePresentation,
  StageProgressSummary,
  StateVisualStyle,
  TaskGraphLayout,
  TaskGraphNode,
  TaskVisualState,
  TimelineBreakdownEntry,
  TimelinePayload,
  UnitGraphLayout,
  UnitGraphNode,
  UnitGroupBox,
  UnitVisualState,
};

export type PrimaryView = 'graph' | 'timeline' | 'history';
export type GraphScope = 'units' | 'tasks' | 'unit-tasks';
export type InspectorTab = 'overview' | 'trace' | 'output' | 'logs';
export type HistorySubTab = 'sessions' | 'invocations' | 'obligations';
export type TimelineGranularity = 'stages' | 'units';
export type TimelineSort = 'start' | 'duration' | 'cost';
export type InvocationSort = 'newest' | 'duration' | 'cost';
export type ObligationStatusFilter = 'open' | 'discharged' | 'waived' | 'unverified' | 'all';
export type ConnectionState = 'live' | 'reconnecting' | 'static';

export interface BreadcrumbItem {
  readonly kind: InspectionEntityKind;
  readonly id: string;
  readonly label: string;
}

export interface SelectedEntity {
  readonly kind: InspectionEntityKind;
  readonly id: string;
  title: string;
  crumbs: BreadcrumbItem[];
}

export interface VisualizerConfig extends VisualizerPayload {
  readonly initialScope?: 'units' | 'tasks';
  readonly liveEndpoint?: string | null;
  readonly pollEndpoint?: string | null;
  readonly taskStyles: Readonly<Record<string, StateVisualStyle>>;
  readonly unitStyles: Readonly<Record<string, StateVisualStyle>>;
  readonly taskOrder: readonly TaskVisualState[];
  readonly unitOrder: readonly UnitVisualState[];
  readonly edgeColors: Readonly<Record<string, string>>;
  readonly runStatusMeta?: Readonly<Record<string, RunStatusPresentation>>;
  readonly stage4StatusMeta?: Readonly<Record<string, Stage4StatusPresentation>>;
  readonly stage4WaveOutcomeMeta?: Readonly<Record<string, Stage4WaveOutcomePresentation>>;
  readonly stage4GateLabels?: readonly Stage4GateLabelRule[];
  readonly defaultStages: readonly DefaultStageMeta[];
}

export interface RenderWorkspaceOptions {
  readonly liveTick?: boolean;
  readonly dataChanged?: boolean;
}

export interface InspectEntityOptions {
  readonly silent?: boolean;
  readonly tab?: InspectorTab;
  readonly invocationId?: string;
}

export interface VisualizerState {
  readonly config: VisualizerConfig;
  current: VisualizerPayload;
  primaryView: PrimaryView;
  focusedStage: number;
  graphScope: GraphScope;
  scopedUnitId: string | null;
  scopedUnitLayout: TaskGraphLayout | null;
  readonly collapsedGroups: Set<string>;
  collapseDoneUnits: boolean;

  legendFilter: string | null;
  unitFilter: string;
  searchQuery: string;

  selectedEntity: SelectedEntity | null;
  inspectedDetail: EntityInspectionPayload | null;
  inspectorLedgerError: string;
  inspectorTab: InspectorTab;
  includePriorGenerations: boolean;
  selectedInvocationId: string | null;
  outputFormatted: boolean;
  outputSearch: string;
  outputFollowTail: boolean;
  logsWarnErrorOnly: boolean;
  activeNowOpen: boolean;

  timelineData: TimelinePayload | null;
  timelineLedgerError: string;
  timelineGranularity: TimelineGranularity;
  timelineSort: TimelineSort;

  historyData: HistoryPayload | null;
  historyLedgerError: string;
  historySubTab: HistorySubTab;
  invSearch: string;
  invStageFilter: string;
  invRoleFilter: string;
  invStatusFilter: string;
  invSort: InvocationSort;
  obStatusFilter: ObligationStatusFilter;

  stage4ObUnitFilter: string;
  stage4ObKindFilter: string;
  minimapDismissed: boolean;
  stageEarlyDetail: EntityInspectionPayload | null;
  stageEarlyLedgerError: string;
  stageEarlyLoadedStage: number | null;
  stageEarlyLoadedSig: string;
  stageEarlyReqSeq: number;

  lastRenderedTopologyHash: string;
  lastRenderedScope: string;
  lastRenderedScopedUnitId: string | null;
  scale: number;
  panX: number;
  panY: number;
  hasFittedOnce: boolean;
  draggingCanvas: boolean;
  dragStartX: number;
  dragStartY: number;
  dragMoved: boolean;
  connectionState: ConnectionState;
  snapshotReceivedAtMs: number;
  inspectReqSeq: number;
  unitLayoutReqSeq: number;
  lastInspectedDetailJson: string;
  readonly openDetailsKeys: Set<string>;
  readonly closedDetailsKeys: Set<string>;
  pollTimer: ReturnType<typeof setInterval> | null;
  pollInFlight: boolean;
}
