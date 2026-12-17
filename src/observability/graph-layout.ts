/**
 * Deterministic left-to-right hierarchical compound-graph DAG layout engine
 * backed by the Eclipse Layout Kernel (`elkjs`).
 *
 * Computes effective task/unit visual states, materializes wide-unit
 * `spine:` / `integrate:` lifecycle dependencies, groups tasks visually inside
 * compilation-unit compound containers, and routes direct (non-transitive)
 * edges orthogonally through inter-unit channels without crossing unit boxes.
 *
 * @module observability/graph-layout
 */

import ELKModule, { type ELK, type ElkEdgeSection, type ElkExtendedEdge, type ElkNode } from 'elkjs';
import type { TaskDifficulty } from '../spec/contracts.js';
import { projectUnitExecutionModes, type UnitExecutionModeDecision, type WideUnitModeThresholds } from '../analysis/dag-scheduler.js';
import type {
  ProgressSnapshot,
  TaskProgressEntry,
  UnitProgressEntry,
  UnitProgressStatus,
} from './progress.js';

export type TaskVisualState =
  | 'integrated'
  | 'running'
  | 'ready'
  | 'pending'
  | 'blocked'
  | 'failed';

export type UnitVisualState = UnitProgressStatus;

export type UnitExecutionModeVisual = 'stateful-unit-branch' | 'wide-unit';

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
  'running',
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

export interface TaskNodeTelemetry {
  readonly durationMs?: number;
  readonly computeMs?: number;
  readonly costUsd?: number;
  readonly attempts?: number;
  readonly invocations?: number;
  readonly wipCompleted?: boolean;
  readonly ownedPaths?: readonly string[];
}

export interface UnitNodeTelemetry {
  readonly activeWallMs?: number;
  readonly computeMs?: number;
  readonly gateMs?: number;
  readonly costUsd?: number;
  readonly invocations?: number;
  readonly activePhase?: string;
  readonly activeAgentCount?: number;
  readonly wipCompletedTasks?: number;
  readonly publishedTasks?: number;
  readonly openDebtCount?: number;
  readonly openObligationsCount?: number;
}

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

export interface LayoutNodeBase {
  readonly id: string;
  readonly column: number;
  readonly row: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly dependsOn: readonly string[];
  readonly dependents: readonly string[];
}

export interface TaskGraphNode extends LayoutNodeBase {
  readonly taskId: string;
  readonly unitId: string;
  readonly unitName: string;
  readonly unitExecutionMode: UnitExecutionModeVisual;
  readonly maxParallelWidth?: number;
  readonly zeroSpine?: boolean;
  readonly taskKind?: TaskNodeKind;
  readonly name: string;
  readonly displayName: string;
  readonly state: TaskVisualState;
  readonly rawStatus: TaskProgressEntry['status'];
  readonly waitReason?: string;
  readonly difficulty?: TaskDifficulty;
  readonly estimatedLines?: number;
  readonly lastError?: string;
  readonly externalDependsOn?: readonly string[];
  readonly externalDependents?: readonly string[];
  readonly durationMs?: number;
  readonly computeMs?: number;
  readonly costUsd?: number;
  readonly attempts?: number;
  readonly invocations?: number;
  readonly wipCompleted?: boolean;
}

export interface UnitGroupBox {
  readonly unitId: string;
  readonly name: string;
  readonly state: UnitVisualState;
  readonly executionMode: UnitExecutionModeVisual;
  readonly maxParallelWidth?: number;
  readonly zeroSpine?: boolean;
  readonly totalTasks: number;
  readonly completedTasks: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly headerHeight: number;
  readonly activeWallMs?: number;
  readonly computeMs?: number;
  readonly costUsd?: number;
  readonly activePhase?: string;
  readonly activeAgentCount?: number;
  readonly wipCompletedTasks?: number;
  readonly publishedTasks?: number;
  readonly openDebtCount?: number;
}

export interface UnitGraphNode extends LayoutNodeBase {
  readonly unitId: string;
  readonly name: string;
  readonly targetPath?: string;
  readonly state: UnitVisualState;
  readonly executionMode: UnitExecutionModeVisual;
  readonly maxParallelWidth?: number;
  readonly zeroSpine?: boolean;
  readonly totalTasks: number;
  readonly completedTasks: number;
  readonly activeWallMs?: number;
  readonly computeMs?: number;
  readonly gateMs?: number;
  readonly costUsd?: number;
  readonly invocations?: number;
  readonly activePhase?: string;
  readonly activeAgentCount?: number;
  readonly wipCompletedTasks?: number;
  readonly publishedTasks?: number;
  readonly openDebtCount?: number;
  readonly openObligationsCount?: number;
}

export interface GraphEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind?: 'task' | 'unit';
  readonly state: EdgeVisualState;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly path: string;
}

export interface TaskGraphLayout {
  readonly width: number;
  readonly height: number;
  readonly columnCount: number;
  readonly nodes: readonly TaskGraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly groups: readonly UnitGroupBox[];
  readonly stateCounts: Readonly<Record<TaskVisualState, number>>;
  readonly plannedStateCounts: Readonly<Record<TaskVisualState, number>>;
  readonly lifecycleCount: number;
}

export interface UnitGraphLayout {
  readonly width: number;
  readonly height: number;
  readonly columnCount: number;
  readonly nodes: readonly UnitGraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly stateCounts: Readonly<Record<UnitVisualState, number>>;
}

interface BoxGeometry {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface NodeCoord extends BoxGeometry {
  readonly column: number;
  readonly row: number;
}

interface EdgeGeometry {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly path: string;
}

interface DirectEdgeRef {
  readonly id: string;
  readonly from: string;
  readonly to: string;
}

interface RoutedEdge extends DirectEdgeRef {
  readonly geom: EdgeGeometry;
}

interface CachedFlatGeometry {
  readonly width: number;
  readonly height: number;
  readonly columnCount: number;
  readonly orderedNodeIds: readonly string[];
  readonly nodeCoords: ReadonlyMap<string, NodeCoord>;
  readonly edges: readonly RoutedEdge[];
}

interface CachedTaskGeometry {
  readonly width: number;
  readonly height: number;
  readonly columnCount: number;
  readonly orderedNodeIds: readonly string[];
  readonly nodeCoords: ReadonlyMap<string, NodeCoord>;
  readonly groupCoords: ReadonlyMap<string, BoxGeometry>;
  readonly orderedGroupIds: readonly string[];
  readonly intraEdges: readonly RoutedEdge[];
  readonly unitEdges: readonly RoutedEdge[];
}

interface LayoutGeometryConfig {
  readonly nodeWidth: number;
  readonly nodeHeight: number;
  readonly columnGap: number;
  readonly rowGap: number;
  readonly paddingX: number;
  readonly paddingY: number;
}

interface ElkSpacing {
  readonly betweenLayers: number;
  readonly nodeNode: number;
  readonly edgeNode: number;
  readonly edgeEdge: number;
}

const DEFAULT_LAYOUT: LayoutGeometryConfig = Object.freeze({
  nodeWidth: 244,
  nodeHeight: 76,
  columnGap: 56,
  rowGap: 18,
  paddingX: 28,
  paddingY: 28,
});

const DEFAULT_UNIT_LAYOUT: LayoutGeometryConfig = Object.freeze({
  ...DEFAULT_LAYOUT,
  nodeHeight: 84,
});

const GROUP_HEADER_HEIGHT = 42;
const GROUP_PAD_X = 20;
const GROUP_PAD_Y = 16;
const CORNER_RADIUS = 8;
const MAX_GEOMETRY_CACHE = 16;
const MIN_MEANINGFUL_LABEL_CHARS = 4;
const MIN_SHARED_PREFIX_CHARS = 12;
const LEADING_LABEL_SEP_RE = /^[\s:\-—–/_|·•]+/;
const UNIT_STOPWORDS = new Set(['the', 'a', 'an', 'of', 'in', 'for', 'and', 'to', 'on', 'with', 'by']);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const roundCoord = (n: number): number => Math.round(n * 10) / 10;

function resolveGeometryConfig(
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

function lookupTelemetry<T>(
  source: ReadonlyMap<string, T> | Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined {
  if (!source) return undefined;
  if (source instanceof Map) return source.get(key);
  return Object.prototype.hasOwnProperty.call(source, key)
    ? (source as Readonly<Record<string, T>>)[key]
    : undefined;
}

function stripLeadingSeparators(value: string): string {
  return value.replace(LEADING_LABEL_SEP_RE, '').trim();
}

function extractPrimaryFileStem(ownedPaths?: readonly string[]): string | undefined {
  if (!ownedPaths || ownedPaths.length === 0) return undefined;
  let fallback: string | undefined;
  for (const rawPath of ownedPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(/[/\\]+/).filter((s) => s.length > 0);
    const base = segments[segments.length - 1];
    if (!base) continue;
    const dotIdx = base.lastIndexOf('.');
    const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
    if (!stem) continue;
    if (fallback === undefined) fallback = stem;
    const lower = stem.toLowerCase();
    if (lower !== 'mod' && lower !== 'lib' && lower !== 'index') {
      return stem;
    }
  }
  return fallback;
}

function isWordBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || !/[a-zA-Z0-9]/.test(ch);
}

/**
 * Produce a concise, card-friendly display label for a single task by stripping
 * redundant leading prefixes shared with `unitName` (when the remaining text is
 * still meaningful, >= 4 chars), falling back to the primary owned file stem or
 * `taskId` when `taskName` is blank.
 */
export function disambiguateTaskLabel(
  taskName: string,
  unitName: string,
  taskId: string,
  ownedPaths?: readonly string[],
): string {
  const trimmed = taskName.trim();
  if (trimmed.length === 0) {
    return extractPrimaryFileStem(ownedPaths) ?? taskId;
  }

  const trimmedUnit = unitName.trim();
  if (trimmedUnit.length === 0) return trimmed;

  const lowerTask = trimmed.toLowerCase();
  const lowerUnit = trimmedUnit.toLowerCase();

  // 1. Exact leading match against full unitName at a word boundary
  if (lowerTask.startsWith(lowerUnit) && isWordBoundaryChar(trimmed[trimmedUnit.length])) {
    const remainder = stripLeadingSeparators(trimmed.slice(trimmedUnit.length));
    if (remainder.length >= MIN_MEANINGFUL_LABEL_CHARS) return remainder;
  }

  // 2. Leading match against non-stopword tokens of unitName
  const unitWords = new Set(
    lowerUnit
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 0 && !UNIT_STOPWORDS.has(w)),
  );
  if (unitWords.size === 0) return trimmed;

  let cursor = 0;
  let matchedWords = 0;
  while (cursor < trimmed.length) {
    const wordMatch = /^[a-zA-Z0-9]+/.exec(trimmed.slice(cursor));
    if (!wordMatch) break;
    const word = wordMatch[0]!;
    if (!unitWords.has(word.toLowerCase())) break;
    cursor += word.length;
    matchedWords += 1;
    const sepMatch = LEADING_LABEL_SEP_RE.exec(trimmed.slice(cursor));
    if (!sepMatch) break;
    cursor += sepMatch[0]!.length;
  }

  if (matchedWords > 0) {
    const remainder = stripLeadingSeparators(trimmed.slice(cursor));
    if (remainder.length >= MIN_MEANINGFUL_LABEL_CHARS) return remainder;
  }

  return trimmed;
}

interface LabelToken {
  readonly key: string;
  readonly end: number;
}

interface PrefixTrieNode {
  readonly depth: number;
  readonly indices: number[];
  readonly children: Map<string, PrefixTrieNode>;
}

function tokenizeLabelWords(label: string): LabelToken[] {
  const tokens: LabelToken[] = [];
  const re = /[^\s:/—–|·•]+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(label)) !== null) {
    const raw = match[0];
    const key = raw.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '').toLowerCase();
    if (key.length > 0) {
      tokens.push({ key, end: match.index + raw.length });
    }
  }
  return tokens;
}

function stripSharedWordPrefixes(labels: string[]): void {
  const tokenized = labels.map((label) => tokenizeLabelWords(label));
  const root: PrefixTrieNode = { depth: 0, indices: [], children: new Map() };

  for (let i = 0; i < tokenized.length; i += 1) {
    let curr = root;
    for (const token of tokenized[i]!) {
      let next = curr.children.get(token.key);
      if (!next) {
        next = { depth: curr.depth + 1, indices: [], children: new Map() };
        curr.children.set(token.key, next);
      }
      next.indices.push(i);
      curr = next;
    }
  }

  const getPrefixCharLen = (node: PrefixTrieNode): number =>
    tokenized[node.indices[0]!]![node.depth - 1]!.end;

  const stripAtDepth = (idx: number, depth: number): string =>
    stripLeadingSeparators(labels[idx]!.slice(tokenized[idx]![depth - 1]!.end));

  const visit = (node: PrefixTrieNode): void => {
    for (const child of node.children.values()) {
      if (child.indices.length < 2) continue;

      const chain: PrefixTrieNode[] = [child];
      let curr = child;
      while (curr.children.size === 1) {
        const onlyChild = curr.children.values().next().value!;
        if (onlyChild.indices.length !== child.indices.length) break;
        chain.push(onlyChild);
        curr = onlyChild;
      }

      if (getPrefixCharLen(curr) < MIN_SHARED_PREFIX_CHARS) {
        visit(curr);
        continue;
      }

      // Prefer the deepest prefix >= 12 chars that preserves a >= 4-char remainder for every task in the group;
      // otherwise use the deepest prefix >= 12 chars and only strip tasks whose remainder is >= 4 chars.
      let chosen: PrefixTrieNode | undefined;
      for (let k = chain.length - 1; k >= 0; k -= 1) {
        const cand = chain[k]!;
        if (getPrefixCharLen(cand) < MIN_SHARED_PREFIX_CHARS) break;
        if (cand.indices.every((idx) => stripAtDepth(idx, cand.depth).length >= MIN_MEANINGFUL_LABEL_CHARS)) {
          chosen = cand;
          break;
        }
      }
      chosen ??= curr;

      for (const idx of chosen.indices) {
        const rem = stripAtDepth(idx, chosen.depth);
        if (rem.length >= MIN_MEANINGFUL_LABEL_CHARS) {
          labels[idx] = rem;
        }
      }
    }
  };

  visit(root);
}

/**
 * Batch-disambiguate task display labels within a single compilation unit:
 * 1. Strips redundant leading prefixes shared with `unitName`.
 * 2. Detects >= 2 tasks sharing a long common word prefix (>= 12 chars) and
 *    strips that boilerplate prefix so each card's distinguishing suffix is visible.
 * 3. Falls back to the primary target file stem from `ownedPaths` or `taskId`
 *    when a stripped label is empty or collides with another task in the unit.
 */
export function disambiguateUnitTaskLabels(
  tasks: readonly { readonly taskId: string; readonly name: string; readonly ownedPaths?: readonly string[] }[],
  unitName: string,
): ReadonlyMap<string, string> {
  if (tasks.length === 0) return new Map();

  const labels = tasks.map((t) => disambiguateTaskLabel(t.name, unitName, t.taskId, t.ownedPaths));
  if (tasks.length >= 2) {
    stripSharedWordPrefixes(labels);
  }

  const labelCounts = new Map<string, number>();
  for (const label of labels) {
    const key = label.toLowerCase();
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }

  // First fallback pass: replace empty or colliding labels with primary owned file stem or taskId
  const needsFallback = new Set<number>();
  for (let i = 0; i < labels.length; i += 1) {
    const label = labels[i]!;
    if (label.length === 0 || (labelCounts.get(label.toLowerCase()) ?? 0) > 1) {
      needsFallback.add(i);
      labels[i] = extractPrimaryFileStem(tasks[i]!.ownedPaths) ?? tasks[i]!.taskId;
    }
  }

  // Second pass: if a file-stem fallback still collides within the unit, fall back to taskId
  if (needsFallback.size > 0) {
    const resolvedCounts = new Map<string, number>();
    for (const label of labels) {
      const key = label.toLowerCase();
      resolvedCounts.set(key, (resolvedCounts.get(key) ?? 0) + 1);
    }
    for (const idx of needsFallback) {
      if ((resolvedCounts.get(labels[idx]!.toLowerCase()) ?? 0) > 1) {
        labels[idx] = tasks[idx]!.taskId;
      }
    }
  }

  const result = new Map<string, string>();
  for (let i = 0; i < tasks.length; i += 1) {
    result.set(tasks[i]!.taskId, labels[i]!);
  }
  return result;
}

const ElkCtor =
  (ELKModule as unknown as { readonly default?: new () => ELK }).default
  ?? (ELKModule as unknown as new () => ELK);
const elkInstance: ELK = new ElkCtor();

const taskGeometryCache = new Map<string, CachedTaskGeometry>();
const flatGeometryCache = new Map<string, CachedFlatGeometry>();

function setCached<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.size >= MAX_GEOMETRY_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function getTaskNodeKind(taskId: string): TaskNodeKind {
  if (taskId.startsWith('spine:')) return 'spine';
  if (taskId.startsWith('integrate:')) return 'integrate';
  return 'task';
}

function isLifecycleTaskId(taskId: string): boolean {
  return getTaskNodeKind(taskId) !== 'task';
}

function groupLeafTasksByUnit(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
): {
  readonly leavesByUnit: Map<string, TaskProgressEntry[]>;
  readonly explicitWideUnits: Set<string>;
} {
  const leavesByUnit = new Map<string, TaskProgressEntry[]>(units.map((u) => [u.unitId, []]));
  const explicitWideUnits = new Set<string>();
  for (const task of tasks) {
    if (isLifecycleTaskId(task.taskId)) {
      explicitWideUnits.add(task.unitId);
      continue;
    }
    const list = leavesByUnit.get(task.unitId);
    if (list) list.push(task);
    else leavesByUnit.set(task.unitId, [task]);
  }
  return { leavesByUnit, explicitWideUnits };
}

function buildLifecycleEntry(opts: {
  readonly taskId: string;
  readonly unitId: string;
  readonly defaultName: string;
  readonly defaultLines: number;
  readonly dependsOn: readonly string[];
  readonly status: TaskProgressEntry['status'];
  readonly existing?: TaskProgressEntry;
}): TaskProgressEntry {
  const { existing } = opts;
  return {
    taskId: opts.taskId,
    unitId: opts.unitId,
    name: existing?.name && existing.name !== opts.taskId ? existing.name : opts.defaultName,
    dependsOn: opts.dependsOn,
    ...(existing?.difficulty !== undefined ? { difficulty: existing.difficulty } : {}),
    estimatedLines: existing?.estimatedLines ?? opts.defaultLines,
    status: opts.status,
    ...(existing?.lastError !== undefined ? { lastError: existing.lastError } : {}),
  };
}

/**
 * Infer each compilation unit's Stage 3 execution mode (`stateful-unit-branch`
 * vs `wide-unit`) using the same intra-unit max-parallel-width, critical-path,
 * and estimated-lines rule as `classifyUnitExecutionMode`.
 */
export function inferUnitExecutionModes(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
  thresholds?: WideUnitModeThresholds,
): ReadonlyMap<string, UnitExecutionModeVisual> {
  return new Map([...inferUnitExecutionModeDecisions(tasks, units, thresholds)].map(([id, decision]) => [id, decision.mode]));
}

export function inferUnitExecutionModeDecisions(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
  thresholds?: WideUnitModeThresholds,
): ReadonlyMap<string, UnitExecutionModeDecision> {
  return projectUnitExecutionModes(tasks.map((t) => ({
    id: t.taskId, unitId: t.unitId, dependsOn: t.dependsOn,
    ...(t.estimatedLines !== undefined ? { estimatedLines: t.estimatedLines } : {}),
    ...(t.ownedPaths !== undefined ? { ownedPaths: t.ownedPaths } : {}),
  })), units.map((u) => u.unitId), thresholds);
}

/**
 * Materialize wide-unit lifecycle nodes (`spine:<unitId>` and
 * `integrate:<unitId>`) and wire their dependencies so:
 * - every leaf task in a wide unit depends on `spine:<unitId>`,
 * - `integrate:<unitId>` depends on every leaf task in that unit, and
 * - downstream unit entry tasks depend on upstream `integrate:<depUnit>` nodes.
 */
export function augmentWideUnitLifecycleTasks(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
  unitModes?: ReadonlyMap<string, UnitExecutionModeVisual>,
  lifecycleStatuses?: Readonly<Record<string, TaskProgressEntry['status']>>,
  thresholds?: WideUnitModeThresholds,
): readonly TaskProgressEntry[] {
  if (units.length === 0 || tasks.length === 0) return tasks;

  const decisions = inferUnitExecutionModeDecisions(tasks, units, thresholds);
  const modes = unitModes ?? new Map([...decisions].map(([id, d]) => [id, d.mode]));
  const taskById = new Map<string, TaskProgressEntry>(tasks.map((t) => [t.taskId, t]));
  const unitById = new Map<string, UnitProgressEntry>(units.map((u) => [u.unitId, u]));
  const { leavesByUnit } = groupLeafTasksByUnit(tasks, units);

  const wideUnits = new Set(
    units
      .filter((u) => modes.get(u.unitId) === 'wide-unit' && (leavesByUnit.get(u.unitId)?.length ?? 0) > 0)
      .map((u) => u.unitId),
  );
  if (wideUnits.size === 0) return tasks;

  const nonWideSinks = new Map<string, readonly string[]>();
  for (const unit of units) {
    if (wideUnits.has(unit.unitId)) continue;
    const uTasks = leavesByUnit.get(unit.unitId) ?? [];
    if (uTasks.length === 0) continue;
    const inUnit = new Set(uTasks.map((t) => t.taskId));
    const dependedOn = new Set<string>();
    for (const t of uTasks) {
      for (const dep of t.dependsOn) {
        if (inUnit.has(dep) && dep !== t.taskId) dependedOn.add(dep);
      }
    }
    const sinks = uTasks.filter((t) => !dependedOn.has(t.taskId)).map((t) => t.taskId);
    nonWideSinks.set(unit.unitId, (sinks.length > 0 ? sinks : uTasks.map((t) => t.taskId)).sort(cmp));
  }

  const result: TaskProgressEntry[] = [];
  const emittedLifecycleIds = new Set<string>();

  for (const unit of units) {
    if (!wideUnits.has(unit.unitId)) continue;
    const leaves = leavesByUnit.get(unit.unitId)!;
    const spineId = `spine:${unit.unitId}`;
    const integrateId = `integrate:${unit.unitId}`;
    const unitDone = unit.status === 'certified' || unit.status === 'provisional';
    const anyLeafStarted = leaves.some((t) => t.status !== 'pending');

    const existingSpine = taskById.get(spineId);
    const spineDeps = new Set<string>(existingSpine?.dependsOn ?? []);
    for (const depUnitId of unit.dependsOn) {
      if (wideUnits.has(depUnitId)) {
        spineDeps.add(`integrate:${depUnitId}`);
      } else {
        for (const sinkId of nonWideSinks.get(depUnitId) ?? []) spineDeps.add(sinkId);
      }
    }
    spineDeps.delete(spineId);

    const spineStatus: TaskProgressEntry['status'] = unitDone
      ? 'integrated'
      : lifecycleStatuses?.[spineId] ?? existingSpine?.status
        ?? (decisions.get(unit.unitId)?.zeroSpine || anyLeafStarted ? 'integrated' : 'pending');

    result.push(
      buildLifecycleEntry({
        taskId: spineId,
        unitId: unit.unitId,
        defaultName: decisions.get(unit.unitId)?.zeroSpine ? 'No LLM Spine' : 'JIT Unit Spine',
        defaultLines: 200,
        dependsOn: [...spineDeps].sort(cmp),
        status: spineStatus,
        existing: existingSpine,
      }),
    );

    const existingIntegrate = taskById.get(integrateId);
    const integrateDeps = new Set<string>([
      ...(existingIntegrate?.dependsOn ?? []),
      ...leaves.map((l) => l.taskId),
    ]);
    integrateDeps.delete(integrateId);

    const integrateStatus: TaskProgressEntry['status'] = unitDone
      ? 'integrated'
      : lifecycleStatuses?.[integrateId] ?? existingIntegrate?.status ?? 'pending';

    result.push(
      buildLifecycleEntry({
        taskId: integrateId,
        unitId: unit.unitId,
        defaultName: 'Final Unit Integration',
        defaultLines: 150,
        dependsOn: [...integrateDeps].sort(cmp),
        status: integrateStatus,
        existing: existingIntegrate,
      }),
    );

    emittedLifecycleIds.add(spineId);
    emittedLifecycleIds.add(integrateId);
  }

  for (const task of tasks) {
    if (emittedLifecycleIds.has(task.taskId)) continue;
    const deps = new Set<string>(task.dependsOn);
    if (wideUnits.has(task.unitId) && !isLifecycleTaskId(task.taskId)) {
      deps.add(`spine:${task.unitId}`);
    } else if (!wideUnits.has(task.unitId)) {
      for (const depUnitId of unitById.get(task.unitId)?.dependsOn ?? []) {
        if (wideUnits.has(depUnitId)) deps.add(`integrate:${depUnitId}`);
      }
    }
    deps.delete(task.taskId);
    result.push({ ...task, dependsOn: [...deps].sort(cmp) });
  }

  return result;
}

interface ResolvedTaskStateInfo {
  readonly state: TaskVisualState;
  readonly waitReason?: string;
}

function resolveEffectiveTaskStateDetails(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[] = [],
  unitModes?: ReadonlyMap<string, UnitExecutionModeVisual>,
): ReadonlyMap<string, ResolvedTaskStateInfo> {
  const byId = new Map<string, TaskProgressEntry>(tasks.map((t) => [t.taskId, t]));
  const unitById = new Map<string, UnitProgressEntry>(units.map((u) => [u.unitId, u]));
  const modes = unitModes ?? inferUnitExecutionModes(tasks, units);

  const runningByUnit = new Map<string, string[]>();
  for (const t of tasks) {
    if (t.status === 'running') {
      const list = runningByUnit.get(t.unitId) ?? [];
      list.push(t.taskId);
      runningByUnit.set(t.unitId, list);
    }
  }
  for (const list of runningByUnit.values()) list.sort(cmp);

  const failedUpstreamUnitsCache = new Map<string, string[]>();
  const visitingUnits = new Set<string>();
  const getFailedUpstreamUnits = (unitId: string): string[] => {
    const cached = failedUpstreamUnitsCache.get(unitId);
    if (cached) return cached;
    if (visitingUnits.has(unitId)) return [];
    visitingUnits.add(unitId);
    const failed = new Set<string>();
    for (const depUnitId of unitById.get(unitId)?.dependsOn ?? []) {
      const depUnit = unitById.get(depUnitId);
      if (!depUnit) continue;
      if (depUnit.status === 'failed') failed.add(depUnitId);
      else for (const anc of getFailedUpstreamUnits(depUnitId)) failed.add(anc);
    }
    visitingUnits.delete(unitId);
    const sorted = [...failed].sort(cmp);
    failedUpstreamUnitsCache.set(unitId, sorted);
    return sorted;
  };

  const resolved = new Map<string, ResolvedTaskStateInfo>();
  const visiting = new Set<string>();

  const compute = (taskId: string): ResolvedTaskStateInfo => {
    const cached = resolved.get(taskId);
    if (cached !== undefined) return cached;

    const entry = byId.get(taskId);
    if (!entry) return { state: 'pending' };

    const finish = (info: ResolvedTaskStateInfo): ResolvedTaskStateInfo => {
      visiting.delete(taskId);
      resolved.set(taskId, info);
      return info;
    };

    if (entry.status === 'failed' || entry.status === 'integrated' || entry.status === 'running') {
      return finish({ state: entry.status });
    }
    if (visiting.has(taskId)) return { state: 'pending' };
    visiting.add(taskId);

    const owningUnit = unitById.get(entry.unitId);
    if (owningUnit?.status === 'failed') {
      return finish({ state: 'blocked', waitReason: `Blocked: owning unit "${entry.unitId}" failed` });
    }
    const failedUnits = getFailedUpstreamUnits(entry.unitId);
    if (failedUnits.length > 0) {
      return finish({ state: 'blocked', waitReason: `Blocked by failed upstream unit(s): ${failedUnits.join(', ')}` });
    }

    const failedDeps: string[] = [];
    const incompleteDeps: string[] = [];
    for (const depId of entry.dependsOn) {
      if (!byId.has(depId)) continue;
      const depState = compute(depId).state;
      if (depState === 'failed' || depState === 'blocked') failedDeps.push(depId);
      else if (depState !== 'integrated') incompleteDeps.push(depId);
    }

    if (failedDeps.length > 0) {
      return finish({ state: 'blocked', waitReason: `Blocked by failed task(s): ${failedDeps.sort(cmp).join(', ')}` });
    }

    const uncertifiedUpstreamUnits = (owningUnit?.dependsOn ?? [])
      .map((depId) => unitById.get(depId))
      .filter((u): u is UnitProgressEntry =>
        u !== undefined && u.status !== 'certified' && u.status !== 'provisional',
      );
    if (uncertifiedUpstreamUnits.length > 0) {
      const desc = uncertifiedUpstreamUnits.map((u) => `${u.unitId} (${u.status})`).sort(cmp).join(', ');
      return finish({ state: 'pending', waitReason: `Waiting on upstream unit(s): ${desc}` });
    }

    if (incompleteDeps.length > 0) {
      return finish({ state: 'pending', waitReason: `Waiting on task(s): ${incompleteDeps.sort(cmp).join(', ')}` });
    }

    if (units.length > 0) {
      const unitMode = modes.get(entry.unitId) ?? 'stateful-unit-branch';
      const activeInUnit = runningByUnit.get(entry.unitId) ?? [];
      if (unitMode === 'stateful-unit-branch' && activeInUnit.length > 0) {
        return finish({
          state: 'pending',
          waitReason: `Queued on sequential unit branch (${entry.unitId}): waiting for ${activeInUnit.join(', ')}`,
        });
      }
    }

    return finish({ state: 'ready', waitReason: 'Eligible to run immediately' });
  };

  for (const task of tasks) compute(task.taskId);
  return resolved;
}

/**
 * Derive effective visual state for each task, accounting for task-level
 * dependencies, wide-unit spine/integration lifecycle gates, unit-DAG
 * publication gates, and sequential unit-branch serialization.
 */
export function resolveEffectiveTaskStates(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[] = [],
  thresholds?: WideUnitModeThresholds,
): ReadonlyMap<string, TaskVisualState> {
  const unitModes = inferUnitExecutionModes(tasks, units, thresholds);
  const effectiveTasks = augmentWideUnitLifecycleTasks(tasks, units, unitModes, undefined, thresholds);
  const details = resolveEffectiveTaskStateDetails(effectiveTasks, units, unitModes);
  return new Map([...details.entries()].map(([id, info]) => [id, info.state]));
}

function buildCleanGraphDeps<T>(
  items: readonly T[],
  getId: (item: T) => string,
  getDeps: (item: T) => readonly string[],
): {
  readonly depsById: Map<string, string[]>;
  readonly dependentsById: Map<string, string[]>;
} {
  const idSet = new Set(items.map(getId));
  const depsById = new Map<string, string[]>();
  const dependentsById = new Map<string, string[]>(items.map((item) => [getId(item), []]));
  for (const item of items) {
    const id = getId(item);
    const cleanDeps = [...new Set(getDeps(item).filter((d) => d !== id && idSet.has(d)))].sort(cmp);
    depsById.set(id, cleanDeps);
    for (const dep of cleanDeps) dependentsById.get(dep)!.push(id);
  }
  for (const list of dependentsById.values()) list.sort(cmp);
  return { depsById, dependentsById };
}

function computeTransitiveEdges(
  ids: readonly string[],
  depsById: ReadonlyMap<string, readonly string[]>,
): ReadonlySet<string> {
  const ancestors = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  const getAncestors = (id: string): Set<string> => {
    const cached = ancestors.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return new Set();
    visiting.add(id);
    const set = new Set<string>();
    for (const dep of depsById.get(id) ?? []) {
      set.add(dep);
      for (const anc of getAncestors(dep)) set.add(anc);
    }
    visiting.delete(id);
    ancestors.set(id, set);
    return set;
  };

  for (const id of ids) getAncestors(id);

  const transitive = new Set<string>();
  for (const id of ids) {
    const deps = depsById.get(id) ?? [];
    for (const depId of deps) {
      if (deps.some((other) => other !== depId && ancestors.get(other)?.has(depId))) {
        transitive.add(`${depId}->${id}`);
      }
    }
  }
  return transitive;
}

function extractDirectEdges(
  ids: readonly string[],
  depsById: ReadonlyMap<string, readonly string[]>,
  idPrefix = '',
): DirectEdgeRef[] {
  const transitive = computeTransitiveEdges(ids, depsById);
  const edges: DirectEdgeRef[] = [];
  for (const id of ids) {
    for (const dep of depsById.get(id) ?? []) {
      const key = `${dep}->${id}`;
      if (!transitive.has(key)) {
        edges.push({ id: `${idPrefix}${key}`, from: dep, to: id });
      }
    }
  }
  return edges;
}

function computeLongestPathColumns(
  ids: readonly string[],
  depsById: ReadonlyMap<string, readonly string[]>,
): { readonly columnById: ReadonlyMap<string, number>; readonly columnCount: number } {
  const columnById = new Map<string, number>();
  const visiting = new Set<string>();

  const assign = (id: string): number => {
    const existing = columnById.get(id);
    if (existing !== undefined) return existing;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let col = 0;
    for (const dep of depsById.get(id) ?? []) {
      col = Math.max(col, assign(dep) + 1);
    }
    visiting.delete(id);
    columnById.set(id, col);
    return col;
  };

  let maxCol = -1;
  for (const id of ids) maxCol = Math.max(maxCol, assign(id));
  return { columnById, columnCount: maxCol + 1 };
}

function buildElkLayeredOptions(opts: {
  readonly padTop: number;
  readonly padX: number;
  readonly padBottom?: number;
  readonly spacing: ElkSpacing;
  readonly extra?: Readonly<Record<string, string>>;
}): Record<string, string> {
  return {
    'elk.algorithm': 'layered',
    'elk.direction': 'RIGHT',
    'elk.edgeRouting': 'ORTHOGONAL',
    'elk.padding': `[top=${opts.padTop},left=${opts.padX},bottom=${opts.padBottom ?? opts.padTop},right=${opts.padX}]`,
    'elk.layered.spacing.nodeNodeBetweenLayers': String(opts.spacing.betweenLayers),
    'elk.spacing.nodeNode': String(opts.spacing.nodeNode),
    'elk.spacing.edgeNode': String(opts.spacing.edgeNode),
    'elk.spacing.edgeEdge': String(opts.spacing.edgeEdge),
    'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
    'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
    ...opts.extra,
  };
}

function sortLaidChildren(children: readonly ElkNode[] | undefined): ElkNode[] {
  return [...(children ?? [])].sort((a, b) => (a.x ?? 0) - (b.x ?? 0) || (a.y ?? 0) - (b.y ?? 0));
}

function collectChildCoords(
  children: readonly ElkNode[] | undefined,
  columnById: ReadonlyMap<string, number>,
  nodeCoords: Map<string, NodeCoord>,
  orderedNodeIds: string[],
  colOffset = 0,
  offsetX = 0,
  offsetY = 0,
): void {
  const rowCounts = new Map<number, number>();
  for (const child of sortLaidChildren(children)) {
    const localCol = columnById.get(child.id)!;
    const row = rowCounts.get(localCol) ?? 0;
    rowCounts.set(localCol, row + 1);
    nodeCoords.set(child.id, {
      x: roundCoord(offsetX + child.x!),
      y: roundCoord(offsetY + child.y!),
      width: roundCoord(child.width!),
      height: roundCoord(child.height!),
      column: colOffset + localCol,
      row,
    });
    orderedNodeIds.push(child.id);
  }
}

function buildOrthogonalSvgPath(
  sections: readonly ElkEdgeSection[] | undefined,
  offsetX: number,
  offsetY: number,
  fallbackFrom: BoxGeometry,
  fallbackTo: BoxGeometry,
): EdgeGeometry {
  const sec = sections?.[0];
  const rawPoints = sec
    ? [sec.startPoint, ...(sec.bendPoints ?? []), sec.endPoint].map((p) => ({
        x: roundCoord(p.x + offsetX),
        y: roundCoord(p.y + offsetY),
      }))
    : [
        { x: roundCoord(fallbackFrom.x + fallbackFrom.width), y: roundCoord(fallbackFrom.y + fallbackFrom.height / 2) },
        { x: roundCoord(fallbackTo.x), y: roundCoord(fallbackTo.y + fallbackTo.height / 2) },
      ];

  const pts: Array<{ readonly x: number; readonly y: number }> = [];
  for (const p of rawPoints) {
    const prev = pts[pts.length - 1];
    if (!prev || Math.abs(prev.x - p.x) > 0.2 || Math.abs(prev.y - p.y) > 0.2) {
      pts.push(p);
    }
  }

  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  if (pts.length <= 2) {
    return { x1: first.x, y1: first.y, x2: last.x, y2: last.y, path: `M ${first.x} ${first.y} L ${last.x} ${last.y}` };
  }

  const cmds: string[] = [`M ${first.x} ${first.y}`];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const prev = pts[i - 1]!;
    const curr = pts[i]!;
    const next = pts[i + 1]!;
    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    const r = Math.min(CORNER_RADIUS, len1 / 2, len2 / 2);
    if (r < 0.5) {
      cmds.push(`L ${curr.x} ${curr.y}`);
      continue;
    }
    const pInX = roundCoord(curr.x - (dx1 / len1) * r);
    const pInY = roundCoord(curr.y - (dy1 / len1) * r);
    const pOutX = roundCoord(curr.x + (dx2 / len2) * r);
    const pOutY = roundCoord(curr.y + (dy2 / len2) * r);
    cmds.push(`L ${pInX} ${pInY} Q ${curr.x} ${curr.y} ${pOutX} ${pOutY}`);
  }
  cmds.push(`L ${last.x} ${last.y}`);

  return { x1: first.x, y1: first.y, x2: last.x, y2: last.y, path: cmds.join(' ') };
}

function mapElkEdges(
  directEdges: readonly DirectEdgeRef[],
  elkEdges: readonly ElkExtendedEdge[] | undefined,
  fromBoxes: ReadonlyMap<string, BoxGeometry>,
  toBoxes: ReadonlyMap<string, BoxGeometry>,
  offsetX = 0,
  offsetY = 0,
): RoutedEdge[] {
  const byId = new Map<string, ElkExtendedEdge>((elkEdges ?? []).map((e) => [e.id, e]));
  return directEdges.map((e) => ({
    ...e,
    geom: buildOrthogonalSvgPath(
      byId.get(e.id)?.sections,
      offsetX,
      offsetY,
      fromBoxes.get(e.from)!,
      toBoxes.get(e.to)!,
    ),
  }));
}

function resolveTaskEdgeState(fromState: TaskVisualState, toState: TaskVisualState): EdgeVisualState {
  if (fromState === 'failed' || fromState === 'blocked' || toState === 'blocked') return 'blocked';
  if (toState === 'running') return 'active';
  if (fromState === 'integrated') return 'satisfied';
  return 'pending';
}

function resolveUnitEdgeState(fromState: UnitVisualState, toState: UnitVisualState): EdgeVisualState {
  if (fromState === 'failed' || toState === 'failed') return 'blocked';
  if (toState === 'in-progress') return 'active';
  if (fromState === 'certified' || fromState === 'provisional') return 'satisfied';
  return 'pending';
}

async function computeFlatGeometryElk(
  cachePrefix: readonly unknown[],
  ids: readonly string[],
  depsById: ReadonlyMap<string, readonly string[]>,
  cfg: LayoutGeometryConfig,
  spacing: ElkSpacing,
): Promise<CachedFlatGeometry> {
  const directEdges = extractDirectEdges(ids, depsById);
  const cacheKey = JSON.stringify([...cachePrefix, cfg, ids, directEdges.map((e) => e.id)]);
  const cached = flatGeometryCache.get(cacheKey);
  if (cached) return cached;

  const laid = await elkInstance.layout<ElkNode>({
    id: 'root',
    layoutOptions: buildElkLayeredOptions({ padTop: cfg.paddingY, padX: cfg.paddingX, spacing }),
    children: ids.map((id) => ({ id, width: cfg.nodeWidth, height: cfg.nodeHeight })),
    edges: directEdges.map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
  });

  const { columnById, columnCount } = computeLongestPathColumns(ids, depsById);
  const nodeCoords = new Map<string, NodeCoord>();
  const orderedNodeIds: string[] = [];
  collectChildCoords(laid.children, columnById, nodeCoords, orderedNodeIds);

  const result: CachedFlatGeometry = {
    width: Math.max(cfg.paddingX * 2 + cfg.nodeWidth, Math.ceil(laid.width!)),
    height: Math.max(cfg.paddingY * 2 + cfg.nodeHeight, Math.ceil(laid.height!)),
    columnCount,
    orderedNodeIds,
    nodeCoords,
    edges: mapElkEdges(directEdges, laid.edges, nodeCoords, nodeCoords),
  };
  setCached(flatGeometryCache, cacheKey, result);
  return result;
}

async function computeTaskGeometryElk(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
  depsById: ReadonlyMap<string, readonly string[]>,
  cfg: LayoutGeometryConfig,
): Promise<CachedTaskGeometry> {
  // Flat ELK layout when no units are declared
  if (units.length === 0) {
    const ids = tasks.map((t) => t.taskId).sort(cmp);
    const flat = await computeFlatGeometryElk(['flat'], ids, depsById, cfg, {
      betweenLayers: cfg.columnGap,
      nodeNode: cfg.rowGap,
      edgeNode: 14,
      edgeEdge: 10,
    });
    return {
      width: flat.width,
      height: flat.height,
      columnCount: flat.columnCount,
      orderedNodeIds: flat.orderedNodeIds,
      nodeCoords: flat.nodeCoords,
      groupCoords: new Map(),
      orderedGroupIds: [],
      intraEdges: flat.edges,
      unitEdges: [],
    };
  }

  // Compound ELK layout: each compilation unit is a compound box with internal orthogonal task layout,
  // and direct inter-unit edges route orthogonally around all unit boxes.
  const unitById = new Map<string, UnitProgressEntry>(units.map((u) => [u.unitId, u]));
  const taskById = new Map<string, TaskProgressEntry>(tasks.map((t) => [t.taskId, t]));
  const tasksByUnit = new Map<string, TaskProgressEntry[]>();
  for (const task of tasks) {
    const list = tasksByUnit.get(task.unitId);
    if (list) list.push(task);
    else tasksByUnit.set(task.unitId, [task]);
  }
  const activeUnitIds = [...tasksByUnit.keys()].sort(cmp);
  const activeUnitSet = new Set(activeUnitIds);

  const taskIdsByUnit = new Map<string, readonly string[]>();
  const intraEdgesByUnit = new Map<string, readonly DirectEdgeRef[]>();
  const localColsByUnit = new Map<string, { readonly columnById: ReadonlyMap<string, number>; readonly columnCount: number }>();

  for (const unitId of activeUnitIds) {
    const uIds = tasksByUnit.get(unitId)!.map((t) => t.taskId).sort(cmp);
    const uSet = new Set(uIds);
    const localDeps = new Map<string, readonly string[]>(
      uIds.map((id) => [id, (depsById.get(id) ?? []).filter((d) => uSet.has(d))]),
    );
    taskIdsByUnit.set(unitId, uIds);
    intraEdgesByUnit.set(unitId, extractDirectEdges(uIds, localDeps));
    localColsByUnit.set(unitId, computeLongestPathColumns(uIds, localDeps));
  }

  const macroDeps = new Map<string, string[]>();
  for (const unitId of activeUnitIds) {
    const deps = new Set<string>();
    for (const d of unitById.get(unitId)?.dependsOn ?? []) {
      if (d !== unitId && activeUnitSet.has(d)) deps.add(d);
    }
    for (const t of tasksByUnit.get(unitId)!) {
      for (const depTaskId of depsById.get(t.taskId) ?? []) {
        const depUnit = taskById.get(depTaskId)?.unitId;
        if (depUnit && depUnit !== unitId && activeUnitSet.has(depUnit)) deps.add(depUnit);
      }
    }
    macroDeps.set(unitId, [...deps].sort(cmp));
  }

  const directUnitEdges = extractDirectEdges(activeUnitIds, macroDeps, 'unit:');
  const cacheKey = JSON.stringify([
    'compound',
    cfg,
    activeUnitIds.map((u) => [u, taskIdsByUnit.get(u)!, intraEdgesByUnit.get(u)!.map((e) => e.id)]),
    directUnitEdges.map((e) => e.id),
  ]);
  const cached = taskGeometryCache.get(cacheKey);
  if (cached) return cached;

  const laid = await elkInstance.layout<ElkNode>({
    id: 'root',
    layoutOptions: buildElkLayeredOptions({
      padTop: cfg.paddingY,
      padX: cfg.paddingX,
      spacing: { betweenLayers: 96, nodeNode: 44, edgeNode: 24, edgeEdge: 14 },
      extra: {
        'elk.layered.spacing.edgeNodeBetweenLayers': '26',
        'elk.layered.spacing.edgeEdgeBetweenLayers': '14',
        'elk.layered.mergeEdges': 'false',
      },
    }),
    children: activeUnitIds.map((unitId) => ({
      id: `unit:${unitId}`,
      layoutOptions: buildElkLayeredOptions({
        padTop: GROUP_HEADER_HEIGHT + GROUP_PAD_Y,
        padX: GROUP_PAD_X,
        padBottom: GROUP_PAD_Y,
        spacing: { betweenLayers: cfg.columnGap, nodeNode: cfg.rowGap, edgeNode: 14, edgeEdge: 10 },
      }),
      children: taskIdsByUnit.get(unitId)!.map((id) => ({ id, width: cfg.nodeWidth, height: cfg.nodeHeight })),
      edges: intraEdgesByUnit.get(unitId)!.map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
    })),
    edges: directUnitEdges.map((e) => ({ id: e.id, sources: [`unit:${e.from}`], targets: [`unit:${e.to}`] })),
  });

  // Compute global longest-path columns so every dependency sits strictly left of its dependent
  const { columnById: macroColByUnit, columnCount: macroColCount } = computeLongestPathColumns(
    activeUnitIds,
    macroDeps,
  );
  const maxLocalColsPerMacro = Array.from({ length: macroColCount }, () => 1);
  for (const unitId of activeUnitIds) {
    const mc = macroColByUnit.get(unitId)!;
    maxLocalColsPerMacro[mc] = Math.max(maxLocalColsPerMacro[mc]!, localColsByUnit.get(unitId)!.columnCount);
  }
  const globalColOffset: number[] = [];
  let totalColumns = 0;
  for (let c = 0; c < macroColCount; c += 1) {
    globalColOffset.push(totalColumns);
    totalColumns += maxLocalColsPerMacro[c]!;
  }

  const groupCoords = new Map<string, BoxGeometry>();
  const orderedGroupIds: string[] = [];
  const nodeCoords = new Map<string, NodeCoord>();
  const orderedNodeIds: string[] = [];
  const intraEdges: RoutedEdge[] = [];

  for (const grp of sortLaidChildren(laid.children)) {
    const unitId = grp.id.slice('unit:'.length);
    const gx = roundCoord(grp.x!);
    const gy = roundCoord(grp.y!);
    groupCoords.set(unitId, { x: gx, y: gy, width: roundCoord(grp.width!), height: roundCoord(grp.height!) });
    orderedGroupIds.push(unitId);

    collectChildCoords(
      grp.children,
      localColsByUnit.get(unitId)!.columnById,
      nodeCoords,
      orderedNodeIds,
      globalColOffset[macroColByUnit.get(unitId)!]!,
      gx,
      gy,
    );
    intraEdges.push(...mapElkEdges(intraEdgesByUnit.get(unitId)!, grp.edges, nodeCoords, nodeCoords, gx, gy));
  }

  const result: CachedTaskGeometry = {
    width: Math.max(cfg.paddingX * 2 + cfg.nodeWidth, Math.ceil(laid.width!)),
    height: Math.max(cfg.paddingY * 2 + cfg.nodeHeight, Math.ceil(laid.height!)),
    columnCount: totalColumns,
    orderedNodeIds,
    nodeCoords,
    groupCoords,
    orderedGroupIds,
    intraEdges,
    unitEdges: mapElkEdges(directUnitEdges, laid.edges, groupCoords, groupCoords),
  };
  setCached(taskGeometryCache, cacheKey, result);
  return result;
}

function createEmptyTaskStateCounts(): Record<TaskVisualState, number> {
  return { integrated: 0, running: 0, ready: 0, pending: 0, blocked: 0, failed: 0 };
}

function createEmptyUnitStateCounts(): Record<UnitVisualState, number> {
  return { certified: 0, provisional: 0, 'in-progress': 0, pending: 0, failed: 0 };
}

export function createEmptyTaskGraphLayout(options?: DagLayoutOptions): TaskGraphLayout {
  const cfg = resolveGeometryConfig(DEFAULT_LAYOUT, options);
  return {
    width: cfg.paddingX * 2 + cfg.nodeWidth,
    height: cfg.paddingY * 2 + cfg.nodeHeight,
    columnCount: 0,
    nodes: [],
    edges: [],
    groups: [],
    stateCounts: createEmptyTaskStateCounts(),
    plannedStateCounts: createEmptyTaskStateCounts(),
    lifecycleCount: 0,
  };
}

export function createEmptyUnitGraphLayout(options?: DagLayoutOptions): UnitGraphLayout {
  const cfg = resolveGeometryConfig(DEFAULT_UNIT_LAYOUT, options);
  return {
    width: cfg.paddingX * 2 + cfg.nodeWidth,
    height: cfg.paddingY * 2 + cfg.nodeHeight,
    columnCount: 0,
    nodes: [],
    edges: [],
    stateCounts: createEmptyUnitStateCounts(),
  };
}

function buildDisplayNamesByTaskId(
  tasks: readonly TaskProgressEntry[],
  unitById: ReadonlyMap<string, UnitProgressEntry>,
  telemetry?: GraphLayoutTelemetry,
): Map<string, string> {
  const displayNames = new Map<string, string>();
  const leavesByUnit = new Map<string, Array<{
    readonly taskId: string;
    readonly name: string;
    readonly ownedPaths?: readonly string[];
  }>>();

  for (const entry of tasks) {
    if (isLifecycleTaskId(entry.taskId)) {
      displayNames.set(entry.taskId, entry.name || entry.taskId);
      continue;
    }
    const taskTelemetry = lookupTelemetry(telemetry?.tasks, entry.taskId);
    const ownedPaths = taskTelemetry?.ownedPaths ?? entry.ownedPaths;
    const item = {
      taskId: entry.taskId,
      name: entry.name || entry.taskId,
      ...(ownedPaths !== undefined ? { ownedPaths } : {}),
    };
    const list = leavesByUnit.get(entry.unitId);
    if (list) list.push(item);
    else leavesByUnit.set(entry.unitId, [item]);
  }

  for (const [unitId, unitLeaves] of leavesByUnit.entries()) {
    const unitName = unitById.get(unitId)?.name ?? unitId;
    const resolved = disambiguateUnitTaskLabels(unitLeaves, unitName);
    for (const [taskId, label] of resolved.entries()) {
      displayNames.set(taskId, label);
    }
  }

  return displayNames;
}

function buildTaskNodesAndCounts(opts: {
  readonly orderedNodeIds: readonly string[];
  readonly nodeCoords: ReadonlyMap<string, NodeCoord>;
  readonly taskById: ReadonlyMap<string, TaskProgressEntry>;
  readonly unitById: ReadonlyMap<string, UnitProgressEntry>;
  readonly unitModes: ReadonlyMap<string, UnitExecutionModeVisual>;
  readonly unitDecisions?: ReadonlyMap<string, UnitExecutionModeDecision>;
  readonly stateDetails: ReadonlyMap<string, ResolvedTaskStateInfo>;
  readonly displayNames: ReadonlyMap<string, string>;
  readonly depsById: ReadonlyMap<string, readonly string[]>;
  readonly dependentsById: ReadonlyMap<string, readonly string[]>;
  readonly externalDepsById?: ReadonlyMap<string, readonly string[]>;
  readonly externalDependentsById?: ReadonlyMap<string, readonly string[]>;
  readonly telemetry?: GraphLayoutTelemetry;
}): {
  readonly nodes: TaskGraphNode[];
  readonly stateCounts: Record<TaskVisualState, number>;
  readonly plannedStateCounts: Record<TaskVisualState, number>;
  readonly lifecycleCount: number;
} {
  const stateCounts = createEmptyTaskStateCounts();
  const plannedStateCounts = createEmptyTaskStateCounts();
  let lifecycleCount = 0;

  const nodes: TaskGraphNode[] = opts.orderedNodeIds.map((id) => {
    const pos = opts.nodeCoords.get(id)!;
    const entry = opts.taskById.get(id)!;
    const detail = opts.stateDetails.get(id)!;
    const taskKind = getTaskNodeKind(entry.taskId);
    const taskTelemetry = lookupTelemetry(opts.telemetry?.tasks, entry.taskId);
    const wipCompleted =
      taskTelemetry?.wipCompleted ?? entry.wipCompleted;
    const extDeps = opts.externalDepsById?.get(id);
    const extDependents = opts.externalDependentsById?.get(id);

    stateCounts[detail.state] += 1;
    if (taskKind === 'task') {
      plannedStateCounts[detail.state] += 1;
    } else {
      lifecycleCount += 1;
    }

    return {
      id,
      ...pos,
      dependsOn: opts.depsById.get(id) ?? [],
      dependents: opts.dependentsById.get(id) ?? [],
      taskId: entry.taskId,
      unitId: entry.unitId,
      unitName: opts.unitById.get(entry.unitId)?.name ?? entry.unitId,
      unitExecutionMode: opts.unitModes.get(entry.unitId) ?? 'stateful-unit-branch',
      maxParallelWidth: opts.unitDecisions?.get(entry.unitId)?.maxParallelWidth,
      ...(opts.unitDecisions?.get(entry.unitId)?.zeroSpine ? { zeroSpine: true } : {}),
      taskKind,
      name: entry.name || entry.taskId,
      displayName: opts.displayNames.get(entry.taskId) ?? (entry.name || entry.taskId),
      state: detail.state,
      rawStatus: entry.status,
      ...(detail.waitReason !== undefined ? { waitReason: detail.waitReason } : {}),
      ...(entry.difficulty !== undefined ? { difficulty: entry.difficulty } : {}),
      ...(entry.estimatedLines !== undefined ? { estimatedLines: entry.estimatedLines } : {}),
      ...(entry.lastError !== undefined ? { lastError: entry.lastError } : {}),
      ...(extDeps !== undefined && extDeps.length > 0 ? { externalDependsOn: extDeps } : {}),
      ...(extDependents !== undefined && extDependents.length > 0 ? { externalDependents: extDependents } : {}),
      ...(taskTelemetry?.durationMs !== undefined ? { durationMs: taskTelemetry.durationMs } : {}),
      ...(taskTelemetry?.computeMs !== undefined ? { computeMs: taskTelemetry.computeMs } : {}),
      ...(taskTelemetry?.costUsd !== undefined ? { costUsd: taskTelemetry.costUsd } : {}),
      ...(taskTelemetry?.attempts !== undefined ? { attempts: taskTelemetry.attempts } : {}),
      ...(taskTelemetry?.invocations !== undefined ? { invocations: taskTelemetry.invocations } : {}),
      ...(wipCompleted !== undefined ? { wipCompleted } : {}),
    };
  });

  return { nodes, stateCounts, plannedStateCounts, lifecycleCount };
}

function pickUnitGroupTelemetry(t: UnitNodeTelemetry | undefined): Partial<UnitGroupBox> {
  if (!t) return {};
  return {
    ...(t.activeWallMs !== undefined ? { activeWallMs: t.activeWallMs } : {}),
    ...(t.computeMs !== undefined ? { computeMs: t.computeMs } : {}),
    ...(t.costUsd !== undefined ? { costUsd: t.costUsd } : {}),
    ...(t.activePhase !== undefined ? { activePhase: t.activePhase } : {}),
    ...(t.activeAgentCount !== undefined ? { activeAgentCount: t.activeAgentCount } : {}),
    ...(t.wipCompletedTasks !== undefined ? { wipCompletedTasks: t.wipCompletedTasks } : {}),
    ...(t.publishedTasks !== undefined ? { publishedTasks: t.publishedTasks } : {}),
    ...(t.openDebtCount !== undefined ? { openDebtCount: t.openDebtCount } : {}),
  };
}

function pickUnitNodeTelemetry(t: UnitNodeTelemetry | undefined): Partial<UnitGraphNode> {
  if (!t) return {};
  return {
    ...pickUnitGroupTelemetry(t),
    ...(t.gateMs !== undefined ? { gateMs: t.gateMs } : {}),
    ...(t.invocations !== undefined ? { invocations: t.invocations } : {}),
    ...(t.openObligationsCount !== undefined ? { openObligationsCount: t.openObligationsCount } : {}),
  };
}

/**
 * Build a complete left-to-right task dependency graph layout from a
 * `ProgressSnapshot` using ELK compound-node orthogonal routing.
 */
export async function computeTaskGraphLayout(
  snapshot: ProgressSnapshot,
  options?: DagLayoutOptions,
): Promise<TaskGraphLayout> {
  const cfg = resolveGeometryConfig(DEFAULT_LAYOUT, options);
  const unitById = new Map<string, UnitProgressEntry>(snapshot.units.map((u) => [u.unitId, u]));
  const decisions = inferUnitExecutionModeDecisions(snapshot.tasks, snapshot.units, snapshot.wideUnitThresholds ?? snapshot.wideUnit);
  const unitModes = new Map([...decisions].map(([id, d]) => [id, d.mode]));
  const effectiveTasks = augmentWideUnitLifecycleTasks(
    snapshot.tasks,
    snapshot.units,
    unitModes,
    snapshot.lifecycleTasks,
    snapshot.wideUnitThresholds ?? snapshot.wideUnit,
  );

  if (effectiveTasks.length === 0) return createEmptyTaskGraphLayout(cfg);

  const stateDetails = resolveEffectiveTaskStateDetails(effectiveTasks, snapshot.units, unitModes);
  const taskById = new Map<string, TaskProgressEntry>(effectiveTasks.map((t) => [t.taskId, t]));
  const { depsById, dependentsById } = buildCleanGraphDeps(
    effectiveTasks,
    (t) => t.taskId,
    (t) => t.dependsOn,
  );
  const displayNames = buildDisplayNamesByTaskId(effectiveTasks, unitById, options?.telemetry);

  const geom = await computeTaskGeometryElk(effectiveTasks, snapshot.units, depsById, cfg);
  const { nodes, stateCounts, plannedStateCounts, lifecycleCount } = buildTaskNodesAndCounts({
    orderedNodeIds: geom.orderedNodeIds,
    nodeCoords: geom.nodeCoords,
    taskById,
    unitById,
    unitModes,
    unitDecisions: decisions,
    stateDetails,
    displayNames,
    depsById,
    dependentsById,
    telemetry: options?.telemetry,
  });

  const groups: UnitGroupBox[] = geom.orderedGroupIds.map((unitId) => {
    const box = geom.groupCoords.get(unitId)!;
    const uEntry = unitById.get(unitId);
    const leaves = effectiveTasks.filter((t) => t.unitId === unitId && !isLifecycleTaskId(t.taskId));
    const unitTelemetry = lookupTelemetry(options?.telemetry?.units, unitId);
    return {
      unitId,
      name: uEntry?.name ?? unitId,
      state: uEntry?.status ?? 'pending',
      executionMode: unitModes.get(unitId) ?? 'stateful-unit-branch',
      maxParallelWidth: decisions.get(unitId)?.maxParallelWidth,
      ...(decisions.get(unitId)?.zeroSpine ? { zeroSpine: true } : {}),
      totalTasks: uEntry?.totalTasks ?? leaves.length,
      completedTasks: uEntry?.completedTasks ?? leaves.filter((t) => t.status === 'integrated').length,
      ...box,
      headerHeight: GROUP_HEADER_HEIGHT,
      ...pickUnitGroupTelemetry(unitTelemetry),
    };
  });

  const edges: GraphEdge[] = [
    ...geom.unitEdges.map((e) => ({
      id: e.id,
      from: e.from,
      to: e.to,
      kind: 'unit' as const,
      state: resolveUnitEdgeState(
        unitById.get(e.from)?.status ?? 'pending',
        unitById.get(e.to)?.status ?? 'pending',
      ),
      ...e.geom,
    })),
    ...geom.intraEdges.map((e) => ({
      id: e.id,
      from: e.from,
      to: e.to,
      kind: 'task' as const,
      state: resolveTaskEdgeState(
        stateDetails.get(e.from)?.state ?? 'pending',
        stateDetails.get(e.to)?.state ?? 'pending',
      ),
      ...e.geom,
    })),
  ];

  return {
    width: geom.width,
    height: geom.height,
    columnCount: geom.columnCount,
    nodes,
    edges,
    groups,
    stateCounts,
    plannedStateCounts,
    lifecycleCount,
  };
}

/**
 * Build a flat, left-to-right orthogonal ELK task graph layout scoped to a
 * single compilation unit `unitId` (progressive disclosure drill-down).
 *
 * Effective task states and `waitReason` are resolved against the FULL snapshot
 * first so upstream unit gates and failures remain accurate, while in-graph
 * `dependsOn`/`dependents` only reference nodes inside `unitId` and cross-unit
 * links are preserved on `externalDependsOn`/`externalDependents`.
 */
export async function computeUnitScopedTaskGraphLayout(
  snapshot: ProgressSnapshot,
  unitId: string,
  options?: DagLayoutOptions,
): Promise<TaskGraphLayout> {
  const cfg = resolveGeometryConfig(DEFAULT_LAYOUT, options);
  const unitById = new Map<string, UnitProgressEntry>(snapshot.units.map((u) => [u.unitId, u]));
  const decisions = inferUnitExecutionModeDecisions(snapshot.tasks, snapshot.units, snapshot.wideUnitThresholds ?? snapshot.wideUnit);
  const unitModes = new Map([...decisions].map(([id, d]) => [id, d.mode]));
  const effectiveTasks = augmentWideUnitLifecycleTasks(
    snapshot.tasks,
    snapshot.units,
    unitModes,
    snapshot.lifecycleTasks,
    snapshot.wideUnitThresholds ?? snapshot.wideUnit,
  );
  const scopedTasks = effectiveTasks.filter((t) => t.unitId === unitId);

  if (scopedTasks.length === 0) return createEmptyTaskGraphLayout(cfg);

  const stateDetails = resolveEffectiveTaskStateDetails(effectiveTasks, snapshot.units, unitModes);
  const { depsById: fullDepsById, dependentsById: fullDependentsById } = buildCleanGraphDeps(
    effectiveTasks,
    (t) => t.taskId,
    (t) => t.dependsOn,
  );

  const scopedTaskById = new Map<string, TaskProgressEntry>(scopedTasks.map((t) => [t.taskId, t]));
  const scopedIds = [...scopedTaskById.keys()].sort(cmp);
  const scopedIdSet = new Set(scopedIds);

  const localDepsById = new Map<string, string[]>();
  const localDependentsById = new Map<string, string[]>();
  const externalDepsById = new Map<string, string[]>();
  const externalDependentsById = new Map<string, string[]>();

  for (const id of scopedIds) {
    const allDeps = fullDepsById.get(id) ?? [];
    const allDependents = fullDependentsById.get(id) ?? [];
    localDepsById.set(id, allDeps.filter((d) => scopedIdSet.has(d)));
    externalDepsById.set(id, allDeps.filter((d) => !scopedIdSet.has(d)));
    localDependentsById.set(id, allDependents.filter((d) => scopedIdSet.has(d)));
    externalDependentsById.set(id, allDependents.filter((d) => !scopedIdSet.has(d)));
  }

  const displayNames = buildDisplayNamesByTaskId(scopedTasks, unitById, options?.telemetry);
  const geom = await computeFlatGeometryElk(
    ['unit-scoped', unitId],
    scopedIds,
    localDepsById,
    cfg,
    {
      betweenLayers: options?.columnGap ?? 68,
      nodeNode: options?.rowGap ?? 22,
      edgeNode: 16,
      edgeEdge: 12,
    },
  );

  const { nodes, stateCounts, plannedStateCounts, lifecycleCount } = buildTaskNodesAndCounts({
    orderedNodeIds: geom.orderedNodeIds,
    nodeCoords: geom.nodeCoords,
    taskById: scopedTaskById,
    unitById,
    unitModes,
    unitDecisions: decisions,
    stateDetails,
    displayNames,
    depsById: localDepsById,
    dependentsById: localDependentsById,
    externalDepsById,
    externalDependentsById,
    telemetry: options?.telemetry,
  });

  const edges: GraphEdge[] = geom.edges.map((e) => ({
    id: e.id,
    from: e.from,
    to: e.to,
    kind: 'task' as const,
    state: resolveTaskEdgeState(
      stateDetails.get(e.from)?.state ?? 'pending',
      stateDetails.get(e.to)?.state ?? 'pending',
    ),
    ...e.geom,
  }));

  return {
    width: geom.width,
    height: geom.height,
    columnCount: geom.columnCount,
    nodes,
    edges,
    groups: [],
    stateCounts,
    plannedStateCounts,
    lifecycleCount,
  };
}

/**
 * Build a complete left-to-right compilation-unit dependency graph layout from
 * a `ProgressSnapshot` using ELK orthogonal routing (direct edges only).
 */
export async function computeUnitGraphLayout(
  snapshot: ProgressSnapshot,
  options?: DagLayoutOptions,
): Promise<UnitGraphLayout> {
  const cfg = resolveGeometryConfig(DEFAULT_UNIT_LAYOUT, options);
  if (snapshot.units.length === 0) return createEmptyUnitGraphLayout(cfg);

  const unitById = new Map<string, UnitProgressEntry>(snapshot.units.map((u) => [u.unitId, u]));
  const decisions = inferUnitExecutionModeDecisions(snapshot.tasks, snapshot.units, snapshot.wideUnitThresholds ?? snapshot.wideUnit);
  const { depsById, dependentsById } = buildCleanGraphDeps(
    snapshot.units,
    (u) => u.unitId,
    (u) => u.dependsOn,
  );

  const geom = await computeFlatGeometryElk(
    ['units'],
    snapshot.units.map((u) => u.unitId).sort(cmp),
    depsById,
    cfg,
    { betweenLayers: 74, nodeNode: 24, edgeNode: 16, edgeEdge: 12 },
  );
  const stateCounts = createEmptyUnitStateCounts();

  const nodes: UnitGraphNode[] = geom.orderedNodeIds.map((id) => {
    const pos = geom.nodeCoords.get(id)!;
    const entry = unitById.get(id)!;
    const unitTelemetry = lookupTelemetry(options?.telemetry?.units, entry.unitId);
    stateCounts[entry.status] += 1;
    return {
      id,
      ...pos,
      dependsOn: depsById.get(id) ?? [],
      dependents: dependentsById.get(id) ?? [],
      unitId: entry.unitId,
      name: entry.name,
      ...(entry.targetPath !== undefined ? { targetPath: entry.targetPath } : {}),
      state: entry.status,
      executionMode: decisions.get(entry.unitId)?.mode ?? 'stateful-unit-branch',
      maxParallelWidth: decisions.get(entry.unitId)?.maxParallelWidth,
      ...(decisions.get(entry.unitId)?.zeroSpine ? { zeroSpine: true } : {}),
      totalTasks: entry.totalTasks,
      completedTasks: entry.completedTasks,
      ...pickUnitNodeTelemetry(unitTelemetry),
    };
  });

  const edges: GraphEdge[] = geom.edges.map((e) => ({
    id: e.id,
    from: e.from,
    to: e.to,
    kind: 'unit' as const,
    state: resolveUnitEdgeState(
      unitById.get(e.from)?.status ?? 'pending',
      unitById.get(e.to)?.status ?? 'pending',
    ),
    ...e.geom,
  }));

  return { width: geom.width, height: geom.height, columnCount: geom.columnCount, nodes, edges, stateCounts };
}
