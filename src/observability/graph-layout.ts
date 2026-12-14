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

export interface DagLayoutOptions {
  readonly nodeWidth?: number;
  readonly nodeHeight?: number;
  readonly columnGap?: number;
  readonly rowGap?: number;
  readonly paddingX?: number;
  readonly paddingY?: number;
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
  readonly taskKind?: TaskNodeKind;
  readonly name: string;
  readonly state: TaskVisualState;
  readonly rawStatus: TaskProgressEntry['status'];
  readonly waitReason?: string;
  readonly difficulty?: TaskDifficulty;
  readonly estimatedLines?: number;
  readonly lastError?: string;
}

export interface UnitGroupBox {
  readonly unitId: string;
  readonly name: string;
  readonly state: UnitVisualState;
  readonly executionMode: UnitExecutionModeVisual;
  readonly totalTasks: number;
  readonly completedTasks: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly headerHeight: number;
}

export interface UnitGraphNode extends LayoutNodeBase {
  readonly unitId: string;
  readonly name: string;
  readonly targetPath?: string;
  readonly state: UnitVisualState;
  readonly executionMode: UnitExecutionModeVisual;
  readonly totalTasks: number;
  readonly completedTasks: number;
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

interface EdgeGeometry {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly path: string;
}

interface CachedTaskGeometry {
  readonly width: number;
  readonly height: number;
  readonly columnCount: number;
  readonly orderedNodeIds: readonly string[];
  readonly nodeCoords: ReadonlyMap<string, BoxGeometry & { readonly column: number; readonly row: number }>;
  readonly groupCoords: ReadonlyMap<string, BoxGeometry>;
  readonly orderedGroupIds: readonly string[];
  readonly intraEdges: readonly { readonly id: string; readonly from: string; readonly to: string; readonly geom: EdgeGeometry }[];
  readonly unitEdges: readonly { readonly id: string; readonly from: string; readonly to: string; readonly geom: EdgeGeometry }[];
}

interface CachedUnitGeometry {
  readonly width: number;
  readonly height: number;
  readonly columnCount: number;
  readonly orderedNodeIds: readonly string[];
  readonly nodeCoords: ReadonlyMap<string, BoxGeometry & { readonly column: number; readonly row: number }>;
  readonly edges: readonly { readonly id: string; readonly from: string; readonly to: string; readonly geom: EdgeGeometry }[];
}

const DEFAULT_LAYOUT: Required<DagLayoutOptions> = Object.freeze({
  nodeWidth: 244,
  nodeHeight: 76,
  columnGap: 56,
  rowGap: 18,
  paddingX: 28,
  paddingY: 28,
});

const DEFAULT_WIDE_UNIT_MIN_WIDTH = 3;
const DEFAULT_WIDE_UNIT_MIN_LINES = 10_000;
const GROUP_HEADER_HEIGHT = 42;
const GROUP_PAD_X = 20;
const GROUP_PAD_Y = 16;
const CORNER_RADIUS = 8;
const MAX_GEOMETRY_CACHE = 16;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const roundCoord = (n: number): number => Math.round(n * 10) / 10;

const ElkCtor =
  (ELKModule as unknown as { readonly default?: new () => ELK }).default
  ?? (ELKModule as unknown as new () => ELK);
const elkInstance: ELK = new ElkCtor();

const taskGeometryCache = new Map<string, CachedTaskGeometry>();
const unitGeometryCache = new Map<string, CachedUnitGeometry>();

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
  return taskId.startsWith('spine:') || taskId.startsWith('integrate:');
}

/**
 * Infer each compilation unit's Stage 3 execution mode (`stateful-unit-branch`
 * vs `wide-unit`) using the same intra-unit max-parallel-width, critical-path,
 * and estimated-lines rule as `classifyUnitExecutionMode`.
 */
export function inferUnitExecutionModes(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
): ReadonlyMap<string, UnitExecutionModeVisual> {
  const tasksByUnit = new Map<string, TaskProgressEntry[]>();
  const explicitWideUnits = new Set<string>();
  for (const unit of units) {
    tasksByUnit.set(unit.unitId, []);
  }
  for (const task of tasks) {
    if (isLifecycleTaskId(task.taskId)) {
      explicitWideUnits.add(task.unitId);
      continue;
    }
    const list = tasksByUnit.get(task.unitId);
    if (list) list.push(task);
    else tasksByUnit.set(task.unitId, [task]);
  }

  const modes = new Map<string, UnitExecutionModeVisual>();
  for (const [unitId, unitTasks] of tasksByUnit.entries()) {
    if (explicitWideUnits.has(unitId)) {
      modes.set(unitId, 'wide-unit');
      continue;
    }
    const totalLines = unitTasks.reduce((sum, t) => sum + (t.estimatedLines ?? 0), 0);
    if (totalLines < DEFAULT_WIDE_UNIT_MIN_LINES || unitTasks.length < DEFAULT_WIDE_UNIT_MIN_WIDTH) {
      modes.set(unitId, 'stateful-unit-branch');
      continue;
    }

    const inUnit = new Set(unitTasks.map((t) => t.taskId));
    const taskMap = new Map(unitTasks.map((t) => [t.taskId, t]));
    const depth = new Map<string, number>();
    const visiting = new Set<string>();
    const getDepth = (id: string): number => {
      const cached = depth.get(id);
      if (cached !== undefined) return cached;
      if (visiting.has(id)) return 0;
      visiting.add(id);
      let d = 0;
      for (const dep of taskMap.get(id)?.dependsOn ?? []) {
        if (inUnit.has(dep) && dep !== id) {
          d = Math.max(d, getDepth(dep) + 1);
        }
      }
      visiting.delete(id);
      depth.set(id, d);
      return d;
    };

    const levelCounts = new Map<number, number>();
    let maxWidth = 0;
    let criticalPathLength = 0;
    for (const t of unitTasks) {
      const lvl = getDepth(t.taskId);
      criticalPathLength = Math.max(criticalPathLength, lvl + 1);
      const count = (levelCounts.get(lvl) ?? 0) + 1;
      levelCounts.set(lvl, count);
      if (count > maxWidth) maxWidth = count;
    }

    const qualifiesWide =
      maxWidth >= DEFAULT_WIDE_UNIT_MIN_WIDTH
      && 2 + criticalPathLength <= unitTasks.length;

    modes.set(unitId, qualifiesWide ? 'wide-unit' : 'stateful-unit-branch');
  }
  return modes;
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
): readonly TaskProgressEntry[] {
  if (units.length === 0 || tasks.length === 0) return tasks;

  const modes = unitModes ?? inferUnitExecutionModes(tasks, units);
  const taskById = new Map<string, TaskProgressEntry>(tasks.map((t) => [t.taskId, t]));
  const unitById = new Map<string, UnitProgressEntry>(units.map((u) => [u.unitId, u]));
  const leavesByUnit = new Map<string, TaskProgressEntry[]>();

  for (const unit of units) {
    leavesByUnit.set(unit.unitId, []);
  }
  for (const task of tasks) {
    if (isLifecycleTaskId(task.taskId)) continue;
    const list = leavesByUnit.get(task.unitId);
    if (list) list.push(task);
    else leavesByUnit.set(task.unitId, [task]);
  }

  const wideUnits = new Set<string>();
  for (const unit of units) {
    if (modes.get(unit.unitId) === 'wide-unit' && (leavesByUnit.get(unit.unitId)?.length ?? 0) > 0) {
      wideUnits.add(unit.unitId);
    }
  }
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
    const leaves = leavesByUnit.get(unit.unitId) ?? [];
    const spineId = `spine:${unit.unitId}`;
    const integrateId = `integrate:${unit.unitId}`;
    const unitDone = unit.status === 'certified' || unit.status === 'provisional';
    const anyLeafStarted = leaves.some(
      (t) => t.status === 'running' || t.status === 'integrated' || t.status === 'failed',
    );

    const existingSpine = taskById.get(spineId);
    const spineDeps = new Set<string>(existingSpine?.dependsOn ?? []);
    for (const depUnitId of unit.dependsOn) {
      if (wideUnits.has(depUnitId)) {
        spineDeps.add(`integrate:${depUnitId}`);
      } else {
        for (const sinkId of nonWideSinks.get(depUnitId) ?? []) {
          spineDeps.add(sinkId);
        }
      }
    }
    spineDeps.delete(spineId);

    const spineStatus: TaskProgressEntry['status'] = unitDone
      ? 'integrated'
      : existingSpine
        ? existingSpine.status
        : anyLeafStarted
          ? 'integrated'
          : 'pending';

    result.push({
      taskId: spineId,
      unitId: unit.unitId,
      name:
        existingSpine?.name && existingSpine.name !== spineId
          ? existingSpine.name
          : 'JIT Unit Spine',
      dependsOn: [...spineDeps].sort(cmp),
      ...(existingSpine?.difficulty !== undefined ? { difficulty: existingSpine.difficulty } : {}),
      ...(existingSpine?.estimatedLines !== undefined
        ? { estimatedLines: existingSpine.estimatedLines }
        : { estimatedLines: 200 }),
      status: spineStatus,
      ...(existingSpine?.lastError !== undefined ? { lastError: existingSpine.lastError } : {}),
    });
    emittedLifecycleIds.add(spineId);

    const existingIntegrate = taskById.get(integrateId);
    const integrateDeps = new Set<string>(existingIntegrate?.dependsOn ?? []);
    for (const leaf of leaves) {
      integrateDeps.add(leaf.taskId);
    }
    integrateDeps.delete(integrateId);

    const integrateStatus: TaskProgressEntry['status'] = unitDone
      ? 'integrated'
      : existingIntegrate
        ? existingIntegrate.status
        : 'pending';

    result.push({
      taskId: integrateId,
      unitId: unit.unitId,
      name:
        existingIntegrate?.name && existingIntegrate.name !== integrateId
          ? existingIntegrate.name
          : 'Final Unit Integration',
      dependsOn: [...integrateDeps].sort(cmp),
      ...(existingIntegrate?.difficulty !== undefined
        ? { difficulty: existingIntegrate.difficulty }
        : {}),
      ...(existingIntegrate?.estimatedLines !== undefined
        ? { estimatedLines: existingIntegrate.estimatedLines }
        : { estimatedLines: 150 }),
      status: integrateStatus,
      ...(existingIntegrate?.lastError !== undefined
        ? { lastError: existingIntegrate.lastError }
        : {}),
    });
    emittedLifecycleIds.add(integrateId);
  }

  for (const task of tasks) {
    if (emittedLifecycleIds.has(task.taskId)) continue;
    const deps = new Set<string>(task.dependsOn);
    if (wideUnits.has(task.unitId) && !isLifecycleTaskId(task.taskId)) {
      deps.add(`spine:${task.unitId}`);
    } else if (!wideUnits.has(task.unitId)) {
      const owningUnit = unitById.get(task.unitId);
      for (const depUnitId of owningUnit?.dependsOn ?? []) {
        if (wideUnits.has(depUnitId)) {
          deps.add(`integrate:${depUnitId}`);
        }
      }
    }
    deps.delete(task.taskId);
    result.push({
      ...task,
      dependsOn: [...deps].sort(cmp),
    });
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
    const unit = unitById.get(unitId);
    const failed: string[] = [];
    for (const depUnitId of unit?.dependsOn ?? []) {
      const depUnit = unitById.get(depUnitId);
      if (!depUnit) continue;
      if (depUnit.status === 'failed') {
        failed.push(depUnitId);
      } else {
        for (const anc of getFailedUpstreamUnits(depUnitId)) {
          if (!failed.includes(anc)) failed.push(anc);
        }
      }
    }
    visitingUnits.delete(unitId);
    failed.sort(cmp);
    failedUpstreamUnitsCache.set(unitId, failed);
    return failed;
  };

  const resolved = new Map<string, ResolvedTaskStateInfo>();
  const visiting = new Set<string>();

  const compute = (taskId: string): ResolvedTaskStateInfo => {
    const cached = resolved.get(taskId);
    if (cached !== undefined) return cached;

    const entry = byId.get(taskId);
    if (!entry) return { state: 'pending' };

    if (entry.status === 'failed') {
      const info: ResolvedTaskStateInfo = { state: 'failed' };
      resolved.set(taskId, info);
      return info;
    }
    if (entry.status === 'integrated') {
      const info: ResolvedTaskStateInfo = { state: 'integrated' };
      resolved.set(taskId, info);
      return info;
    }
    if (entry.status === 'running') {
      const info: ResolvedTaskStateInfo = { state: 'running' };
      resolved.set(taskId, info);
      return info;
    }

    if (visiting.has(taskId)) {
      return { state: 'pending' };
    }
    visiting.add(taskId);

    const owningUnit = unitById.get(entry.unitId);
    const failedUnits = getFailedUpstreamUnits(entry.unitId);
    if (owningUnit?.status === 'failed') {
      visiting.delete(taskId);
      const info: ResolvedTaskStateInfo = {
        state: 'blocked',
        waitReason: `Blocked: owning unit "${entry.unitId}" failed`,
      };
      resolved.set(taskId, info);
      return info;
    }
    if (failedUnits.length > 0) {
      visiting.delete(taskId);
      const info: ResolvedTaskStateInfo = {
        state: 'blocked',
        waitReason: `Blocked by failed upstream unit(s): ${failedUnits.join(', ')}`,
      };
      resolved.set(taskId, info);
      return info;
    }

    const knownDeps = (entry.dependsOn ?? []).filter((depId) => byId.has(depId));
    const failedDeps: string[] = [];
    const incompleteDeps: string[] = [];

    for (const depId of knownDeps) {
      const depInfo = compute(depId);
      if (depInfo.state === 'failed' || depInfo.state === 'blocked') {
        failedDeps.push(depId);
      } else if (depInfo.state !== 'integrated') {
        incompleteDeps.push(depId);
      }
    }

    visiting.delete(taskId);

    if (failedDeps.length > 0) {
      const info: ResolvedTaskStateInfo = {
        state: 'blocked',
        waitReason: `Blocked by failed task(s): ${failedDeps.sort(cmp).join(', ')}`,
      };
      resolved.set(taskId, info);
      return info;
    }

    const uncertifiedUpstreamUnits = (owningUnit?.dependsOn ?? [])
      .map((depId) => unitById.get(depId))
      .filter((u): u is UnitProgressEntry =>
        u !== undefined && u.status !== 'certified' && u.status !== 'provisional',
      );
    if (uncertifiedUpstreamUnits.length > 0) {
      const desc = uncertifiedUpstreamUnits
        .map((u) => `${u.unitId} (${u.status})`)
        .sort(cmp)
        .join(', ');
      const info: ResolvedTaskStateInfo = {
        state: 'pending',
        waitReason: `Waiting on upstream unit(s): ${desc}`,
      };
      resolved.set(taskId, info);
      return info;
    }

    if (incompleteDeps.length > 0) {
      const info: ResolvedTaskStateInfo = {
        state: 'pending',
        waitReason: `Waiting on task(s): ${incompleteDeps.sort(cmp).join(', ')}`,
      };
      resolved.set(taskId, info);
      return info;
    }

    if (units.length > 0) {
      const unitMode = modes.get(entry.unitId) ?? 'stateful-unit-branch';
      const activeInUnit = runningByUnit.get(entry.unitId) ?? [];
      if (unitMode === 'stateful-unit-branch' && activeInUnit.length > 0) {
        const info: ResolvedTaskStateInfo = {
          state: 'pending',
          waitReason: `Queued on sequential unit branch (${entry.unitId}): waiting for ${activeInUnit.join(', ')}`,
        };
        resolved.set(taskId, info);
        return info;
      }
    }

    const info: ResolvedTaskStateInfo = {
      state: 'ready',
      waitReason: 'Eligible to run immediately',
    };
    resolved.set(taskId, info);
    return info;
  };

  for (const task of tasks) {
    compute(task.taskId);
  }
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
): ReadonlyMap<string, TaskVisualState> {
  const unitModes = inferUnitExecutionModes(tasks, units);
  const effectiveTasks = augmentWideUnitLifecycleTasks(tasks, units, unitModes);
  const details = resolveEffectiveTaskStateDetails(effectiveTasks, units, unitModes);
  const out = new Map<string, TaskVisualState>();
  for (const [id, info] of details.entries()) {
    out.set(id, info.state);
  }
  return out;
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
      for (const anc of getAncestors(dep)) {
        set.add(anc);
      }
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
      const redundant = deps.some(
        (other) => other !== depId && (ancestors.get(other)?.has(depId) ?? false),
      );
      if (redundant) {
        transitive.add(`${depId}->${id}`);
      }
    }
  }
  return transitive;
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
  for (const id of ids) {
    maxCol = Math.max(maxCol, assign(id));
  }
  return { columnById, columnCount: maxCol + 1 };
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

  // Deduplicate adjacent identical points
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
    return {
      x1: first.x,
      y1: first.y,
      x2: last.x,
      y2: last.y,
      path: `M ${first.x} ${first.y} L ${last.x} ${last.y}`,
    };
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

  return {
    x1: first.x,
    y1: first.y,
    x2: last.x,
    y2: last.y,
    path: cmds.join(' '),
  };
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

async function computeTaskGeometryElk(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
  depsById: ReadonlyMap<string, readonly string[]>,
  cfg: Required<DagLayoutOptions>,
): Promise<CachedTaskGeometry> {
  const unitById = new Map<string, UnitProgressEntry>(units.map((u) => [u.unitId, u]));
  const taskById = new Map<string, TaskProgressEntry>(tasks.map((t) => [t.taskId, t]));

  // Flat ELK layout when no units are declared
  if (units.length === 0) {
    const ids = tasks.map((t) => t.taskId).sort(cmp);
    const transitive = computeTransitiveEdges(ids, depsById);
    const directEdges: Array<{ readonly id: string; readonly from: string; readonly to: string }> = [];
    for (const id of ids) {
      for (const dep of depsById.get(id) ?? []) {
        const edgeId = `${dep}->${id}`;
        if (!transitive.has(edgeId)) {
          directEdges.push({ id: edgeId, from: dep, to: id });
        }
      }
    }

    const cacheKey = JSON.stringify(['flat', cfg, ids, directEdges.map((e) => e.id)]);
    const cached = taskGeometryCache.get(cacheKey);
    if (cached) return cached;

    const elkGraph: ElkNode = {
      id: 'root',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': 'RIGHT',
        'elk.edgeRouting': 'ORTHOGONAL',
        'elk.padding': `[top=${cfg.paddingY},left=${cfg.paddingX},bottom=${cfg.paddingY},right=${cfg.paddingX}]`,
        'elk.layered.spacing.nodeNodeBetweenLayers': String(cfg.columnGap),
        'elk.spacing.nodeNode': String(cfg.rowGap),
        'elk.spacing.edgeNode': '14',
        'elk.spacing.edgeEdge': '10',
        'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
        'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      },
      children: ids.map((id) => ({ id, width: cfg.nodeWidth, height: cfg.nodeHeight })),
      edges: directEdges.map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
    };

    const laid = await elkInstance.layout(elkGraph);
    const { columnById, columnCount } = computeLongestPathColumns(ids, depsById);
    const nodeCoords = new Map<string, BoxGeometry & { readonly column: number; readonly row: number }>();
    const colRowCounts = new Map<number, number>();
    const laidChildren = [...(laid.children ?? [])].sort((a, b) => (a.x ?? 0) - (b.x ?? 0) || (a.y ?? 0) - (b.y ?? 0));
    const orderedNodeIds: string[] = [];

    for (const child of laidChildren) {
      const col = columnById.get(child.id)!;
      const row = colRowCounts.get(col) ?? 0;
      colRowCounts.set(col, row + 1);
      nodeCoords.set(child.id, {
        x: roundCoord(child.x!),
        y: roundCoord(child.y!),
        width: roundCoord(child.width!),
        height: roundCoord(child.height!),
        column: col,
        row,
      });
      orderedNodeIds.push(child.id);
    }

    const elkEdgeMap = new Map<string, ElkExtendedEdge>((laid.edges ?? []).map((e) => [e.id, e]));
    const intraEdges = directEdges.map((e) => {
      const elkEdge = elkEdgeMap.get(e.id);
      const fromBox = nodeCoords.get(e.from)!;
      const toBox = nodeCoords.get(e.to)!;
      return {
        ...e,
        geom: buildOrthogonalSvgPath(elkEdge?.sections, 0, 0, fromBox, toBox),
      };
    });

    const result: CachedTaskGeometry = {
      width: Math.max(cfg.paddingX * 2 + cfg.nodeWidth, Math.ceil(laid.width!)),
      height: Math.max(cfg.paddingY * 2 + cfg.nodeHeight, Math.ceil(laid.height!)),
      columnCount,
      orderedNodeIds,
      nodeCoords,
      groupCoords: new Map(),
      orderedGroupIds: [],
      intraEdges,
      unitEdges: [],
    };
    setCached(taskGeometryCache, cacheKey, result);
    return result;
  }

  // Compound ELK layout: each compilation unit is a compound box with internal orthogonal task layout,
  // and direct inter-unit edges route orthogonally around all unit boxes.
  const tasksByUnit = new Map<string, TaskProgressEntry[]>();
  for (const task of tasks) {
    const list = tasksByUnit.get(task.unitId);
    if (list) list.push(task);
    else tasksByUnit.set(task.unitId, [task]);
  }
  const activeUnitIds = [...tasksByUnit.keys()].sort(cmp);
  const activeUnitSet = new Set(activeUnitIds);

  // Build direct intra-unit edges per unit
  const intraEdgesByUnit = new Map<string, Array<{ readonly id: string; readonly from: string; readonly to: string }>>();
  const localColsByUnit = new Map<string, { readonly columnById: ReadonlyMap<string, number>; readonly columnCount: number }>();

  for (const unitId of activeUnitIds) {
    const uTasks = [...tasksByUnit.get(unitId)!].sort((a, b) => cmp(a.taskId, b.taskId));
    const uIds = uTasks.map((t) => t.taskId);
    const uSet = new Set(uIds);
    const localDeps = new Map<string, string[]>();
    for (const t of uTasks) {
      localDeps.set(
        t.taskId,
        (depsById.get(t.taskId) ?? []).filter((d) => uSet.has(d)),
      );
    }
    const localTransitive = computeTransitiveEdges(uIds, localDeps);
    const uEdges: Array<{ readonly id: string; readonly from: string; readonly to: string }> = [];
    for (const id of uIds) {
      for (const dep of localDeps.get(id) ?? []) {
        const edgeId = `${dep}->${id}`;
        if (!localTransitive.has(edgeId)) {
          uEdges.push({ id: edgeId, from: dep, to: id });
        }
      }
    }
    intraEdgesByUnit.set(unitId, uEdges);
    localColsByUnit.set(unitId, computeLongestPathColumns(uIds, localDeps));
  }

  // Build direct inter-unit macro edges (union of explicit unit.dependsOn and cross-unit task deps)
  const macroDeps = new Map<string, string[]>();
  for (const unitId of activeUnitIds) {
    const deps = new Set<string>();
    for (const d of unitById.get(unitId)?.dependsOn ?? []) {
      if (d !== unitId && activeUnitSet.has(d)) deps.add(d);
    }
    for (const t of tasksByUnit.get(unitId) ?? []) {
      for (const depTaskId of depsById.get(t.taskId) ?? []) {
        const depUnit = taskById.get(depTaskId)?.unitId;
        if (depUnit && depUnit !== unitId && activeUnitSet.has(depUnit)) {
          deps.add(depUnit);
        }
      }
    }
    macroDeps.set(unitId, [...deps].sort(cmp));
  }

  const macroTransitive = computeTransitiveEdges(activeUnitIds, macroDeps);
  const directUnitEdges: Array<{ readonly id: string; readonly from: string; readonly to: string }> = [];
  for (const unitId of activeUnitIds) {
    for (const depUnit of macroDeps.get(unitId) ?? []) {
      const key = `${depUnit}->${unitId}`;
      if (!macroTransitive.has(key)) {
        directUnitEdges.push({ id: `unit:${key}`, from: depUnit, to: unitId });
      }
    }
  }

  const cacheKey = JSON.stringify([
    'compound',
    cfg,
    activeUnitIds.map((u) => [
      u,
      (tasksByUnit.get(u) ?? []).map((t) => t.taskId).sort(cmp),
      (intraEdgesByUnit.get(u) ?? []).map((e) => e.id),
    ]),
    directUnitEdges.map((e) => e.id),
  ]);
  const cached = taskGeometryCache.get(cacheKey);
  if (cached) return cached;

  const padTop = GROUP_HEADER_HEIGHT + GROUP_PAD_Y;
  const elkGraph: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.padding': `[top=${cfg.paddingY},left=${cfg.paddingX},bottom=${cfg.paddingY},right=${cfg.paddingX}]`,
      'elk.layered.spacing.nodeNodeBetweenLayers': '96',
      'elk.spacing.nodeNode': '44',
      'elk.spacing.edgeNode': '24',
      'elk.spacing.edgeEdge': '14',
      'elk.layered.spacing.edgeNodeBetweenLayers': '26',
      'elk.layered.spacing.edgeEdgeBetweenLayers': '14',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.layered.mergeEdges': 'false',
    },
    children: activeUnitIds.map((unitId) => {
      const uIds = (tasksByUnit.get(unitId) ?? []).map((t) => t.taskId).sort(cmp);
      const uEdges = intraEdgesByUnit.get(unitId) ?? [];
      return {
        id: `unit:${unitId}`,
        layoutOptions: {
          'elk.algorithm': 'layered',
          'elk.direction': 'RIGHT',
          'elk.edgeRouting': 'ORTHOGONAL',
          'elk.padding': `[top=${padTop},left=${GROUP_PAD_X},bottom=${GROUP_PAD_Y},right=${GROUP_PAD_X}]`,
          'elk.layered.spacing.nodeNodeBetweenLayers': String(cfg.columnGap),
          'elk.spacing.nodeNode': String(cfg.rowGap),
          'elk.spacing.edgeNode': '14',
          'elk.spacing.edgeEdge': '10',
          'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
          'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
        },
        children: uIds.map((id) => ({ id, width: cfg.nodeWidth, height: cfg.nodeHeight })),
        edges: uEdges.map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
      };
    }),
    edges: directUnitEdges.map((e) => ({
      id: e.id,
      sources: [`unit:${e.from}`],
      targets: [`unit:${e.to}`],
    })),
  };

  const laid = await elkInstance.layout(elkGraph);

  // Compute global longest-path columns so every dependency sits strictly left of its dependent
  const { columnById: macroColByUnit, columnCount: macroColCount } = computeLongestPathColumns(
    activeUnitIds,
    macroDeps,
  );
  const maxLocalColsPerMacro = Array.from({ length: macroColCount }, () => 1);
  for (const unitId of activeUnitIds) {
    const mc = macroColByUnit.get(unitId) ?? 0;
    const lc = localColsByUnit.get(unitId)?.columnCount ?? 1;
    maxLocalColsPerMacro[mc] = Math.max(maxLocalColsPerMacro[mc]!, lc);
  }
  const globalColOffset: number[] = [];
  let totalColumns = 0;
  for (let c = 0; c < macroColCount; c += 1) {
    globalColOffset.push(totalColumns);
    totalColumns += maxLocalColsPerMacro[c]!;
  }

  const groupCoords = new Map<string, BoxGeometry>();
  const orderedGroupIds: string[] = [];
  const nodeCoords = new Map<string, BoxGeometry & { readonly column: number; readonly row: number }>();
  const orderedNodeIds: string[] = [];
  const intraEdges: Array<{ readonly id: string; readonly from: string; readonly to: string; readonly geom: EdgeGeometry }> = [];

  const laidGroups = [...(laid.children ?? [])].sort(
    (a, b) => (a.x ?? 0) - (b.x ?? 0) || (a.y ?? 0) - (b.y ?? 0),
  );

  for (const grp of laidGroups) {
    const unitId = grp.id.slice('unit:'.length);
    const gx = roundCoord(grp.x!);
    const gy = roundCoord(grp.y!);
    const gw = roundCoord(grp.width!);
    const gh = roundCoord(grp.height!);
    groupCoords.set(unitId, { x: gx, y: gy, width: gw, height: gh });
    orderedGroupIds.push(unitId);

    const mc = macroColByUnit.get(unitId)!;
    const colOff = globalColOffset[mc]!;
    const localCols = localColsByUnit.get(unitId)!.columnById;
    const rowCounts = new Map<number, number>();
    const laidTasks = [...(grp.children ?? [])].sort(
      (a, b) => (a.x ?? 0) - (b.x ?? 0) || (a.y ?? 0) - (b.y ?? 0),
    );

    for (const child of laidTasks) {
      const localCol = localCols.get(child.id)!;
      const row = rowCounts.get(localCol) ?? 0;
      rowCounts.set(localCol, row + 1);
      nodeCoords.set(child.id, {
        x: roundCoord(gx + child.x!),
        y: roundCoord(gy + child.y!),
        width: roundCoord(child.width!),
        height: roundCoord(child.height!),
        column: colOff + localCol,
        row,
      });
      orderedNodeIds.push(child.id);
    }

    const elkIntraMap = new Map<string, ElkExtendedEdge>((grp.edges ?? []).map((e) => [e.id, e]));
    for (const e of intraEdgesByUnit.get(unitId)!) {
      const elkEdge = elkIntraMap.get(e.id);
      const fromBox = nodeCoords.get(e.from)!;
      const toBox = nodeCoords.get(e.to)!;
      intraEdges.push({
        ...e,
        geom: buildOrthogonalSvgPath(elkEdge?.sections, gx, gy, fromBox, toBox),
      });
    }
  }

  const elkUnitEdgeMap = new Map<string, ElkExtendedEdge>((laid.edges ?? []).map((e) => [e.id, e]));
  const unitEdges = directUnitEdges.map((e) => {
    const elkEdge = elkUnitEdgeMap.get(e.id);
    const fromBox = groupCoords.get(e.from)!;
    const toBox = groupCoords.get(e.to)!;
    return {
      ...e,
      geom: buildOrthogonalSvgPath(elkEdge?.sections, 0, 0, fromBox, toBox),
    };
  });

  const result: CachedTaskGeometry = {
    width: Math.max(cfg.paddingX * 2 + cfg.nodeWidth, Math.ceil(laid.width!)),
    height: Math.max(cfg.paddingY * 2 + cfg.nodeHeight, Math.ceil(laid.height!)),
    columnCount: totalColumns,
    orderedNodeIds,
    nodeCoords,
    groupCoords,
    orderedGroupIds,
    intraEdges,
    unitEdges,
  };
  setCached(taskGeometryCache, cacheKey, result);
  return result;
}

async function computeUnitGeometryElk(
  units: readonly UnitProgressEntry[],
  depsById: ReadonlyMap<string, readonly string[]>,
  cfg: Required<DagLayoutOptions>,
): Promise<CachedUnitGeometry> {
  const ids = units.map((u) => u.unitId).sort(cmp);
  const transitive = computeTransitiveEdges(ids, depsById);
  const directEdges: Array<{ readonly id: string; readonly from: string; readonly to: string }> = [];
  for (const id of ids) {
    for (const dep of depsById.get(id) ?? []) {
      const edgeId = `${dep}->${id}`;
      if (!transitive.has(edgeId)) {
        directEdges.push({ id: edgeId, from: dep, to: id });
      }
    }
  }

  const cacheKey = JSON.stringify(['units', cfg, ids, directEdges.map((e) => e.id)]);
  const cached = unitGeometryCache.get(cacheKey);
  if (cached) return cached;

  const elkGraph: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.padding': `[top=${cfg.paddingY},left=${cfg.paddingX},bottom=${cfg.paddingY},right=${cfg.paddingX}]`,
      'elk.layered.spacing.nodeNodeBetweenLayers': '74',
      'elk.spacing.nodeNode': '24',
      'elk.spacing.edgeNode': '16',
      'elk.spacing.edgeEdge': '12',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
    },
    children: ids.map((id) => ({ id, width: cfg.nodeWidth, height: cfg.nodeHeight })),
    edges: directEdges.map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
  };

  const laid = await elkInstance.layout(elkGraph);
  const { columnById, columnCount } = computeLongestPathColumns(ids, depsById);
  const nodeCoords = new Map<string, BoxGeometry & { readonly column: number; readonly row: number }>();
  const rowCounts = new Map<number, number>();
  const laidChildren = [...(laid.children ?? [])].sort(
    (a, b) => (a.x ?? 0) - (b.x ?? 0) || (a.y ?? 0) - (b.y ?? 0),
  );
  const orderedNodeIds: string[] = [];

  for (const child of laidChildren) {
    const col = columnById.get(child.id)!;
    const row = rowCounts.get(col) ?? 0;
    rowCounts.set(col, row + 1);
    nodeCoords.set(child.id, {
      x: roundCoord(child.x!),
      y: roundCoord(child.y!),
      width: roundCoord(child.width!),
      height: roundCoord(child.height!),
      column: col,
      row,
    });
    orderedNodeIds.push(child.id);
  }

  const elkEdgeMap = new Map<string, ElkExtendedEdge>((laid.edges ?? []).map((e) => [e.id, e]));
  const edges = directEdges.map((e) => {
    const elkEdge = elkEdgeMap.get(e.id);
    const fromBox = nodeCoords.get(e.from)!;
    const toBox = nodeCoords.get(e.to)!;
    return {
      ...e,
      geom: buildOrthogonalSvgPath(elkEdge?.sections, 0, 0, fromBox, toBox),
    };
  });

  const result: CachedUnitGeometry = {
    width: Math.max(cfg.paddingX * 2 + cfg.nodeWidth, Math.ceil(laid.width!)),
    height: Math.max(cfg.paddingY * 2 + cfg.nodeHeight, Math.ceil(laid.height!)),
    columnCount,
    orderedNodeIds,
    nodeCoords,
    edges,
  };
  setCached(unitGeometryCache, cacheKey, result);
  return result;
}

/**
 * Build a complete left-to-right task dependency graph layout from a
 * `ProgressSnapshot` using ELK compound-node orthogonal routing.
 */
export async function computeTaskGraphLayout(
  snapshot: ProgressSnapshot,
  options?: DagLayoutOptions,
): Promise<TaskGraphLayout> {
  const cfg = { ...DEFAULT_LAYOUT, ...options };
  const unitById = new Map<string, UnitProgressEntry>(snapshot.units.map((u) => [u.unitId, u]));
  const unitModes = inferUnitExecutionModes(snapshot.tasks, snapshot.units);
  const effectiveTasks = augmentWideUnitLifecycleTasks(snapshot.tasks, snapshot.units, unitModes);

  const emptyStateCounts: Record<TaskVisualState, number> = {
    integrated: 0,
    running: 0,
    ready: 0,
    pending: 0,
    blocked: 0,
    failed: 0,
  };

  if (effectiveTasks.length === 0) {
    return {
      width: cfg.paddingX * 2 + cfg.nodeWidth,
      height: cfg.paddingY * 2 + cfg.nodeHeight,
      columnCount: 0,
      nodes: [],
      edges: [],
      groups: [],
      stateCounts: emptyStateCounts,
    };
  }

  const stateDetails = resolveEffectiveTaskStateDetails(effectiveTasks, snapshot.units, unitModes);
  const taskById = new Map<string, TaskProgressEntry>(effectiveTasks.map((t) => [t.taskId, t]));

  const depsById = new Map<string, string[]>();
  const dependentsById = new Map<string, string[]>(effectiveTasks.map((t) => [t.taskId, []]));
  for (const task of effectiveTasks) {
    const cleanDeps = [
      ...new Set(task.dependsOn.filter((d) => d !== task.taskId && taskById.has(d))),
    ].sort(cmp);
    depsById.set(task.taskId, cleanDeps);
    for (const dep of cleanDeps) {
      dependentsById.get(dep)!.push(task.taskId);
    }
  }
  for (const list of dependentsById.values()) list.sort(cmp);

  const geom = await computeTaskGeometryElk(effectiveTasks, snapshot.units, depsById, cfg);
  const stateCounts: Record<TaskVisualState, number> = { ...emptyStateCounts };

  const nodes: TaskGraphNode[] = [];
  for (const id of geom.orderedNodeIds) {
    const pos = geom.nodeCoords.get(id)!;
    const entry = taskById.get(id)!;
    const detail = stateDetails.get(id) ?? { state: 'pending' as const };
    stateCounts[detail.state] += 1;
    nodes.push({
      id,
      column: pos.column,
      row: pos.row,
      x: pos.x,
      y: pos.y,
      width: pos.width,
      height: pos.height,
      dependsOn: depsById.get(id) ?? [],
      dependents: dependentsById.get(id) ?? [],
      taskId: entry.taskId,
      unitId: entry.unitId,
      unitName: unitById.get(entry.unitId)?.name ?? entry.unitId,
      unitExecutionMode: unitModes.get(entry.unitId) ?? 'stateful-unit-branch',
      taskKind: getTaskNodeKind(entry.taskId),
      name: entry.name || entry.taskId,
      state: detail.state,
      rawStatus: entry.status,
      ...(detail.waitReason !== undefined ? { waitReason: detail.waitReason } : {}),
      ...(entry.difficulty !== undefined ? { difficulty: entry.difficulty } : {}),
      ...(entry.estimatedLines !== undefined ? { estimatedLines: entry.estimatedLines } : {}),
      ...(entry.lastError !== undefined ? { lastError: entry.lastError } : {}),
    });
  }

  const groups: UnitGroupBox[] = [];
  for (const unitId of geom.orderedGroupIds) {
    const box = geom.groupCoords.get(unitId)!;
    const uEntry = unitById.get(unitId);
    const leaves = effectiveTasks.filter((t) => t.unitId === unitId && !isLifecycleTaskId(t.taskId));
    const completedLeaves = leaves.filter((t) => t.status === 'integrated').length;
    groups.push({
      unitId,
      name: uEntry?.name ?? unitId,
      state: uEntry?.status ?? 'pending',
      executionMode: unitModes.get(unitId) ?? 'stateful-unit-branch',
      totalTasks: uEntry?.totalTasks ?? leaves.length,
      completedTasks: uEntry?.completedTasks ?? completedLeaves,
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      headerHeight: GROUP_HEADER_HEIGHT,
    });
  }

  const edges: GraphEdge[] = [];
  for (const e of geom.unitEdges) {
    const fromState = unitById.get(e.from)?.status ?? 'pending';
    const toState = unitById.get(e.to)?.status ?? 'pending';
    edges.push({
      id: e.id,
      from: e.from,
      to: e.to,
      kind: 'unit',
      state: resolveUnitEdgeState(fromState, toState),
      ...e.geom,
    });
  }
  for (const e of geom.intraEdges) {
    const fromState = stateDetails.get(e.from)?.state ?? 'pending';
    const toState = stateDetails.get(e.to)?.state ?? 'pending';
    edges.push({
      id: e.id,
      from: e.from,
      to: e.to,
      kind: 'task',
      state: resolveTaskEdgeState(fromState, toState),
      ...e.geom,
    });
  }

  return {
    width: geom.width,
    height: geom.height,
    columnCount: geom.columnCount,
    nodes,
    edges,
    groups,
    stateCounts,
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
  const cfg: Required<DagLayoutOptions> = {
    ...DEFAULT_LAYOUT,
    nodeWidth: 244,
    nodeHeight: 84,
    ...options,
  };

  const stateCounts: Record<UnitVisualState, number> = {
    certified: 0,
    provisional: 0,
    'in-progress': 0,
    pending: 0,
    failed: 0,
  };

  if (snapshot.units.length === 0) {
    return {
      width: cfg.paddingX * 2 + cfg.nodeWidth,
      height: cfg.paddingY * 2 + cfg.nodeHeight,
      columnCount: 0,
      nodes: [],
      edges: [],
      stateCounts,
    };
  }

  const unitById = new Map<string, UnitProgressEntry>(snapshot.units.map((u) => [u.unitId, u]));
  const unitModes = inferUnitExecutionModes(snapshot.tasks, snapshot.units);

  const depsById = new Map<string, string[]>();
  const dependentsById = new Map<string, string[]>(snapshot.units.map((u) => [u.unitId, []]));
  for (const unit of snapshot.units) {
    const cleanDeps = [
      ...new Set(unit.dependsOn.filter((d) => d !== unit.unitId && unitById.has(d))),
    ].sort(cmp);
    depsById.set(unit.unitId, cleanDeps);
    for (const dep of cleanDeps) {
      dependentsById.get(dep)!.push(unit.unitId);
    }
  }
  for (const list of dependentsById.values()) list.sort(cmp);

  const geom = await computeUnitGeometryElk(snapshot.units, depsById, cfg);

  const nodes: UnitGraphNode[] = [];
  for (const id of geom.orderedNodeIds) {
    const pos = geom.nodeCoords.get(id)!;
    const entry = unitById.get(id)!;
    stateCounts[entry.status] += 1;
    nodes.push({
      id,
      column: pos.column,
      row: pos.row,
      x: pos.x,
      y: pos.y,
      width: pos.width,
      height: pos.height,
      dependsOn: depsById.get(id) ?? [],
      dependents: dependentsById.get(id) ?? [],
      unitId: entry.unitId,
      name: entry.name,
      ...(entry.targetPath !== undefined ? { targetPath: entry.targetPath } : {}),
      state: entry.status,
      executionMode: unitModes.get(entry.unitId) ?? 'stateful-unit-branch',
      totalTasks: entry.totalTasks,
      completedTasks: entry.completedTasks,
    });
  }

  const edges: GraphEdge[] = geom.edges.map((e) => {
    const fromState = unitById.get(e.from)?.status ?? 'pending';
    const toState = unitById.get(e.to)?.status ?? 'pending';
    return {
      id: e.id,
      from: e.from,
      to: e.to,
      kind: 'unit',
      state: resolveUnitEdgeState(fromState, toState),
      ...e.geom,
    };
  });

  return {
    width: geom.width,
    height: geom.height,
    columnCount: geom.columnCount,
    nodes,
    edges,
    stateCounts,
  };
}
