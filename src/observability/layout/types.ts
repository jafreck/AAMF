/**
 * Pure TypeScript layout types, state visual styles, and geometry constants
 * for the ELK migration DAG layout engine (browser-safe; zero Node.js imports).
 *
 * @module observability/layout/types
 */

import type {
  ProgressSnapshot,
  ProgressTaskNodeTelemetry,
  ProgressUnitNodeTelemetry,
  TaskProgressEntry,
  TaskProgressStatus,
  UnitProgressEntry,
  UnitProgressStatus,
} from "../progress-types.js";

export type TaskVisualState = TaskProgressStatus | 'ready' | 'blocked';

export type UnitVisualState = UnitProgressStatus;

/** `unrecorded` marks a recorded run whose scheduler has not selected a Stage 3 mode for the unit. */
export type UnitExecutionModeVisual = 'stateful-unit-branch' | 'wide-unit' | 'unrecorded';

export interface UnitExecutionView {
  readonly mode: UnitExecutionModeVisual;
  readonly maxParallelWidth?: number;
  readonly zeroSpine?: boolean;
}

export type TaskNodeKind = 'task' | 'spine' | 'integrate';

export type EdgeVisualState = 'satisfied' | 'active' | 'blocked' | 'pending';

export interface StateVisualStyle {
  readonly state: string;
  readonly label: string;
  readonly description: string;
  readonly symbol: string;
  readonly fill: string;
  readonly stroke: string;
  readonly accent: string;
  readonly badgeBg: string;
  readonly badgeText: string;
  readonly edgeStroke: string;
}

export const TASK_STATE_ORDER: readonly TaskVisualState[] = Object.freeze([
  'integrated',
  'prepared',
  'running',
  'unknown',
  'interrupted',
  'ready',
  'pending',
  'blocked',
  'failed',
]);

export const UNIT_STATE_ORDER: readonly UnitVisualState[] = Object.freeze([
  'certified',
  'provisional',
  'in-progress',
  'pending',
  'failed',
]);

export const TASK_STATE_STYLES: Readonly<Record<TaskVisualState, StateVisualStyle>> = Object.freeze({
  integrated: {
    state: 'integrated',
    label: 'Integrated',
    description: 'Verified and integrated into the migration branch',
    symbol: '✓',
    fill: '#0b2e26',
    stroke: '#34d399',
    accent: '#10b981',
    badgeBg: '#065f46',
    badgeText: '#d1fae5',
    edgeStroke: '#10b981',
  },
  prepared: {
    state: 'prepared', label: 'Prepared', description: 'Candidate verified; no task integration receipt recorded',
    symbol: '◈', fill: '#0c2d38', stroke: '#22d3ee', accent: '#06b6d4',
    badgeBg: '#155e75', badgeText: '#cffafe', edgeStroke: '#22d3ee',
  },
  running: {
    state: 'running',
    label: 'Running',
    description: 'Currently executing on an active worker',
    symbol: '●',
    fill: '#0f2544',
    stroke: '#60a5fa',
    accent: '#3b82f6',
    badgeBg: '#1d4ed8',
    badgeText: '#dbeafe',
    edgeStroke: '#60a5fa',
  },
  unknown: {
    state: 'unknown', label: 'Liveness unknown', description: 'Started with no terminal record',
    symbol: '?', fill: '#0f2544', stroke: '#60a5fa', accent: '#3b82f6',
    badgeBg: '#1e3a8a', badgeText: '#dbeafe', edgeStroke: '#60a5fa',
  },
  interrupted: {
    state: 'interrupted', label: 'Interrupted', description: 'Retired by a recorded handoff or rewind',
    symbol: '–', fill: '#312e45', stroke: '#a78bfa', accent: '#8b5cf6',
    badgeBg: '#4c1d95', badgeText: '#ede9fe', edgeStroke: '#a78bfa',
  },
  ready: {
    state: 'ready',
    label: 'Ready',
    description: 'All dependencies integrated; eligible to start',
    symbol: '◎',
    fill: '#0c2d38',
    stroke: '#22d3ee',
    accent: '#06b6d4',
    badgeBg: '#155e75',
    badgeText: '#cffafe',
    edgeStroke: '#22d3ee',
  },
  pending: {
    state: 'pending',
    label: 'Pending',
    description: 'Waiting on upstream task dependencies',
    symbol: '○',
    fill: '#1e293b',
    stroke: '#475569',
    accent: '#64748b',
    badgeBg: '#334155',
    badgeText: '#cbd5e1',
    edgeStroke: '#475569',
  },
  blocked: {
    state: 'blocked',
    label: 'Blocked',
    description: 'Blocked because an upstream dependency failed',
    symbol: '⊘',
    fill: '#26143a',
    stroke: '#c084fc',
    accent: '#a855f7',
    badgeBg: '#6b21a8',
    badgeText: '#f3e8ff',
    edgeStroke: '#a855f7',
  },
  failed: {
    state: 'failed',
    label: 'Failed',
    description: 'Exhausted retries or rejected by verification gates',
    symbol: '✕',
    fill: '#381216',
    stroke: '#f87171',
    accent: '#ef4444',
    badgeBg: '#991b1b',
    badgeText: '#fee2e2',
    edgeStroke: '#ef4444',
  },
});

export const UNIT_STATE_STYLES: Readonly<Record<UnitVisualState, StateVisualStyle>> = Object.freeze({
  certified: {
    state: 'certified',
    label: 'Certified',
    description: 'Unit gates and audits passed cleanly',
    symbol: '✓',
    fill: '#0b2e26',
    stroke: '#34d399',
    accent: '#10b981',
    badgeBg: '#065f46',
    badgeText: '#d1fae5',
    edgeStroke: '#10b981',
  },
  provisional: {
    state: 'provisional',
    label: 'Provisional',
    description: 'Unit published with open audit debt tracked for Stage 4',
    symbol: '▲',
    fill: '#33220a',
    stroke: '#fbbf24',
    accent: '#f59e0b',
    badgeBg: '#92400e',
    badgeText: '#fef3c7',
    edgeStroke: '#f59e0b',
  },
  'in-progress': {
    state: 'in-progress',
    label: 'In Progress',
    description: 'Tasks in this compilation unit are running',
    symbol: '●',
    fill: '#0f2544',
    stroke: '#60a5fa',
    accent: '#3b82f6',
    badgeBg: '#1d4ed8',
    badgeText: '#dbeafe',
    edgeStroke: '#60a5fa',
  },
  pending: {
    state: 'pending',
    label: 'Pending',
    description: 'Waiting to start',
    symbol: '○',
    fill: '#1e293b',
    stroke: '#475569',
    accent: '#64748b',
    badgeBg: '#334155',
    badgeText: '#cbd5e1',
    edgeStroke: '#475569',
  },
  failed: {
    state: 'failed',
    label: 'Failed',
    description: 'Blocked on deterministic gate or task failure',
    symbol: '✕',
    fill: '#381216',
    stroke: '#f87171',
    accent: '#ef4444',
    badgeBg: '#991b1b',
    badgeText: '#fee2e2',
    edgeStroke: '#ef4444',
  },
});

type TaskMetrics = Omit<ProgressTaskNodeTelemetry, 'lastRole' | 'lastModel'>;
export type TaskNodeTelemetry = TaskMetrics & Pick<TaskProgressEntry, 'ownedPaths'>;
export type UnitNodeTelemetry = ProgressUnitNodeTelemetry;

export interface GraphLayoutTelemetry {
  readonly tasks?: ReadonlyMap<string, TaskNodeTelemetry> | Readonly<Record<string, TaskNodeTelemetry>>;
  readonly units?: ReadonlyMap<string, UnitNodeTelemetry> | Readonly<Record<string, UnitNodeTelemetry>>;
}

export interface DagLayoutOptions {
  readonly nodeWidth?: number;
  readonly nodeHeight?: number;
  readonly columnGap?: number;
  readonly rowGap?: number;
  readonly paddingX?: number;
  readonly paddingY?: number;
  readonly telemetry?: GraphLayoutTelemetry;
}

export interface GraphLinks {
  readonly dependsOn: readonly string[];
  readonly dependents: readonly string[];
}

export interface LayoutNodeBase extends NodeCoord, GraphLinks {
  readonly id: string;
}

export interface TaskGraphNode extends LayoutNodeBase, TaskMetrics, Omit<UnitExecutionView, 'mode'>,
  Omit<TaskProgressEntry, 'status' | 'ownedPaths'> {
  readonly unitName: string;
  readonly unitExecutionMode: UnitExecutionModeVisual;
  readonly taskKind?: TaskNodeKind;
  readonly displayName: string;
  readonly state: TaskVisualState;
  readonly rawStatus: TaskProgressStatus;
  readonly waitReason?: string;
  readonly externalDependsOn?: readonly string[];
  readonly externalDependents?: readonly string[];
}

interface UnitSummary extends Omit<UnitProgressEntry, 'status' | 'targetPath' | 'dependsOn'>,
  Omit<UnitExecutionView, 'mode'> {
  readonly state: UnitVisualState;
  readonly executionMode: UnitExecutionModeVisual;
}

export interface UnitGroupBox extends BoxGeometry, UnitSummary,
  Omit<UnitNodeTelemetry, 'gateMs' | 'invocations' | 'openObligationsCount'> {
  readonly headerHeight: number;
}

export interface UnitGraphNode extends LayoutNodeBase, UnitSummary, UnitNodeTelemetry {
  readonly targetPath?: string;
}

export interface GraphEdge extends DirectEdgeRef, EdgeGeometry {
  readonly kind?: 'task' | 'unit';
  readonly state: EdgeVisualState;
}

export interface LayoutDimensions {
  readonly width: number;
  readonly height: number;
  readonly columnCount: number;
}

interface GraphLayout<Node extends { readonly state: string }> extends LayoutDimensions {
  readonly nodes: readonly Node[];
  readonly edges: readonly GraphEdge[];
  readonly stateCounts: Readonly<Record<Node['state'], number>>;
}

export interface TaskGraphLayout extends GraphLayout<TaskGraphNode> {
  readonly groups: readonly UnitGroupBox[];
  readonly plannedStateCounts: Readonly<Record<TaskVisualState, number>>;
  readonly lifecycleCount: number;
}

export type UnitGraphLayout = GraphLayout<UnitGraphNode>;

export interface VisualizerPayload {
  readonly snapshot: ProgressSnapshot;
  readonly taskLayout: TaskGraphLayout;
  readonly unitLayout: UnitGraphLayout;
  readonly topologyHash: string;
}


export interface BoxGeometry {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}


export interface NodeCoord extends BoxGeometry {
  readonly column: number;
  readonly row: number;
}


export interface EdgeGeometry {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly path: string;
}


export interface DirectEdgeRef {
  readonly id: string;
  readonly from: string;
  readonly to: string;
}


export type LayoutGeometryConfig = Required<Omit<DagLayoutOptions, 'telemetry'>>;


export interface ElkSpacing {
  readonly betweenLayers: number;
  readonly nodeNode: number;
  readonly edgeNode: number;
  readonly edgeEdge: number;
}


export const DEFAULT_LAYOUT: LayoutGeometryConfig = Object.freeze({
  nodeWidth: 244,
  nodeHeight: 76,
  columnGap: 56,
  rowGap: 18,
  paddingX: 28,
  paddingY: 28,
});


export const DEFAULT_UNIT_LAYOUT: LayoutGeometryConfig = Object.freeze({
  ...DEFAULT_LAYOUT,
  nodeHeight: 84,
});


export const GROUP_HEADER_HEIGHT = 42;
export const GROUP_PAD_X = 20;
export const GROUP_PAD_Y = 16;
export const CORNER_RADIUS = 8;
export const MAX_GEOMETRY_CACHE = 16;
export const MIN_MEANINGFUL_LABEL_CHARS = 4;
export const MIN_SHARED_PREFIX_CHARS = 12;
export const LEADING_LABEL_SEP_RE = /^[\s:\-—–/_|·•]+/;
export const UNIT_STOPWORDS = new Set(['the', 'a', 'an', 'of', 'in', 'for', 'and', 'to', 'on', 'with', 'by']);

export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const roundCoord = (n: number): number => Math.round(n * 10) / 10;


export function resolveGeometryConfig(
  defaults: LayoutGeometryConfig,
  options?: DagLayoutOptions,
): LayoutGeometryConfig {
  return {
    nodeWidth: options?.nodeWidth ?? defaults.nodeWidth,
    nodeHeight: options?.nodeHeight ?? defaults.nodeHeight,
    columnGap: options?.columnGap ?? defaults.columnGap,
    rowGap: options?.rowGap ?? defaults.rowGap,
    paddingX: options?.paddingX ?? defaults.paddingX,
    paddingY: options?.paddingY ?? defaults.paddingY,
  };
}


export function lookupTelemetry<T>(
  source: ReadonlyMap<string, T> | Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined {
  if (!source) return undefined;
  if (source instanceof Map) return source.get(key);
  return Object.prototype.hasOwnProperty.call(source, key)
    ? (source as Readonly<Record<string, T>>)[key]
    : undefined;
}

export const EDGE_COLORS: Readonly<Record<EdgeVisualState, string>> = Object.freeze({
  satisfied: '#10b981',
  active: '#60a5fa',
  blocked: '#a855f7',
  pending: '#475569',
});
