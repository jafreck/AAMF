/**
 * Deterministic left-to-right layered DAG layout engine for AAMF migration
 * visualization.
 *
 * Computes effective task/unit visual states, assigns strict left-to-right
 * longest-path columns, minimizes edge crossings via unit-affinity + barycenter
 * ordering, and produces ready-to-render SVG node/edge geometry with zero
 * external dependencies.
 *
 * @module observability/graph-layout
 */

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
  readonly name: string;
  readonly state: TaskVisualState;
  readonly rawStatus: TaskProgressEntry['status'];
  readonly waitReason?: string;
  readonly difficulty?: TaskDifficulty;
  readonly estimatedLines?: number;
  readonly lastError?: string;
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
  readonly state: EdgeVisualState;
  readonly transitive?: boolean;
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

interface RawDagItem {
  readonly id: string;
  readonly groupOrder: number;
  readonly dependsOn: readonly string[];
  readonly unitId?: string;
}

interface PositionedItem {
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

const DEFAULT_LAYOUT: Required<DagLayoutOptions> = Object.freeze({
  nodeWidth: 244,
  nodeHeight: 76,
  columnGap: 74,
  rowGap: 18,
  paddingX: 28,
  paddingY: 28,
});

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const DEFAULT_WIDE_UNIT_MIN_WIDTH = 3;
const DEFAULT_WIDE_UNIT_MIN_LINES = 10_000;

/**
 * Infer each compilation unit's Stage 3 execution mode (`stateful-unit-branch`
 * vs `wide-unit`) using the same intra-unit max-parallel-width + estimated-lines
 * rule as `classifyUnitExecutionMode`.
 */
export function inferUnitExecutionModes(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[],
): ReadonlyMap<string, UnitExecutionModeVisual> {
  const tasksByUnit = new Map<string, TaskProgressEntry[]>();
  for (const unit of units) {
    tasksByUnit.set(unit.unitId, []);
  }
  for (const task of tasks) {
    const list = tasksByUnit.get(task.unitId);
    if (list) list.push(task);
    else tasksByUnit.set(task.unitId, [task]);
  }

  const modes = new Map<string, UnitExecutionModeVisual>();
  for (const [unitId, unitTasks] of tasksByUnit.entries()) {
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
    for (const t of unitTasks) {
      const lvl = getDepth(t.taskId);
      const count = (levelCounts.get(lvl) ?? 0) + 1;
      levelCounts.set(lvl, count);
      if (count > maxWidth) maxWidth = count;
    }

    modes.set(
      unitId,
      maxWidth >= DEFAULT_WIDE_UNIT_MIN_WIDTH ? 'wide-unit' : 'stateful-unit-branch',
    );
  }
  return modes;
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

  // Transitive upstream unit failure check (cycle-safe)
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

    // 1. Check unit-level failure / gating (Stage 3 schedules units before tasks)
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

    // 2. Check task-level dependencies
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

    // 3. Check upstream unit publication gate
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

    // 4. Check incomplete task dependencies
    if (incompleteDeps.length > 0) {
      const info: ResolvedTaskStateInfo = {
        state: 'pending',
        waitReason: `Waiting on task(s): ${incompleteDeps.sort(cmp).join(', ')}`,
      };
      resolved.set(taskId, info);
      return info;
    }

    // 5. Check sequential stateful-unit-branch serialization (1 worker/unit)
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
 * dependencies, unit-DAG publication gates, and sequential unit-branch
 * serialization.
 */
export function resolveEffectiveTaskStates(
  tasks: readonly TaskProgressEntry[],
  units: readonly UnitProgressEntry[] = [],
): ReadonlyMap<string, TaskVisualState> {
  const details = resolveEffectiveTaskStateDetails(tasks, units);
  const out = new Map<string, TaskVisualState>();
  for (const [id, info] of details.entries()) {
    out.set(id, info.state);
  }
  return out;
}

function buildEdgePath(
  from: PositionedItem,
  to: PositionedItem,
  rowBias: number,
): { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number; readonly path: string } {
  const x1 = from.x + from.width;
  const y1 = from.y + from.height / 2;
  const x2 = to.x;
  const y2 = to.y + to.height / 2;
  const dx = Math.max(36, Math.abs(x2 - x1) * 0.45);
  const columnSpan = to.column - from.column;

  let cy1 = y1;
  let cy2 = y2;
  if (columnSpan > 1 && Math.abs(y1 - y2) < from.height * 0.4) {
    const arc = (rowBias % 2 === 0 ? -1 : 1) * Math.min(34, 16 + columnSpan * 5);
    cy1 += arc;
    cy2 += arc;
  }

  const cx1 = x1 + dx;
  const cx2 = x2 - dx;
  return {
    x1,
    y1,
    x2,
    y2,
    path: `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`,
  };
}

/**
 * Deterministic left-to-right layered DAG layout.
 *
 * Assigns each node to column `0` (roots) or `1 + max(column(dep))`,
 * minimizes crossings with unit-affinity + barycenter sweeps, and vertically
 * centers columns relative to the tallest column.
 */
function layoutLayeredDag(
  items: readonly RawDagItem[],
  options: DagLayoutOptions = {},
  unitDepsByUnit?: ReadonlyMap<string, readonly string[]>,
): {
  readonly width: number;
  readonly height: number;
  readonly columnCount: number;
  readonly positioned: ReadonlyMap<string, PositionedItem>;
  readonly orderedIds: readonly string[];
} {
  const cfg = { ...DEFAULT_LAYOUT, ...options };
  if (items.length === 0) {
    return {
      width: cfg.paddingX * 2 + cfg.nodeWidth,
      height: cfg.paddingY * 2 + cfg.nodeHeight,
      columnCount: 0,
      positioned: new Map(),
      orderedIds: [],
    };
  }

  const itemById = new Map<string, RawDagItem>(items.map((it) => [it.id, it]));
  const depsById = new Map<string, string[]>();
  const dependentsById = new Map<string, string[]>(items.map((it) => [it.id, []]));
  const itemsByUnit = new Map<string, string[]>();

  for (const item of items) {
    const cleanDeps = [...new Set(item.dependsOn.filter((d) => d !== item.id && itemById.has(d)))].sort(cmp);
    depsById.set(item.id, cleanDeps);
    for (const dep of cleanDeps) {
      dependentsById.get(dep)!.push(item.id);
    }
    if (item.unitId !== undefined) {
      const list = itemsByUnit.get(item.unitId) ?? [];
      list.push(item.id);
      itemsByUnit.set(item.unitId, list);
    }
  }
  for (const list of dependentsById.values()) {
    list.sort(cmp);
  }

  // Longest-path column assignment honoring both task edges and unit-DAG floors (cycle-safe)
  const columnById = new Map<string, number>();
  const visiting = new Set<string>();
  const unitMaxCol = new Map<string, number>();
  const visitingUnit = new Set<string>();

  const getUnitMaxCol = (unitId: string): number => {
    const cached = unitMaxCol.get(unitId);
    if (cached !== undefined) return cached;
    if (visitingUnit.has(unitId)) return -1;
    visitingUnit.add(unitId);
    let maxU = -1;
    for (const memberId of itemsByUnit.get(unitId) ?? []) {
      maxU = Math.max(maxU, assignColumn(memberId));
    }
    visitingUnit.delete(unitId);
    unitMaxCol.set(unitId, maxU);
    return maxU;
  };

  const assignColumn = (id: string): number => {
    const existing = columnById.get(id);
    if (existing !== undefined) return existing;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const deps = depsById.get(id) ?? [];
    let col = 0;
    for (const dep of deps) {
      col = Math.max(col, assignColumn(dep) + 1);
    }
    const unitId = itemById.get(id)?.unitId;
    if (unitId !== undefined && unitDepsByUnit) {
      for (const upUnit of unitDepsByUnit.get(unitId) ?? []) {
        if (upUnit === unitId) continue;
        const upMax = getUnitMaxCol(upUnit);
        if (upMax >= 0) {
          col = Math.max(col, upMax + 1);
        }
      }
    }
    visiting.delete(id);
    columnById.set(id, col);
    return col;
  };

  let maxCol = 0;
  for (const item of items) {
    maxCol = Math.max(maxCol, assignColumn(item.id));
  }

  const columnCount = maxCol + 1;
  const columns: string[][] = Array.from({ length: columnCount }, () => []);
  for (const item of items) {
    columns[columnById.get(item.id) ?? 0]!.push(item.id);
  }

  const baseCompare = (a: string, b: string): number => {
    const ia = itemById.get(a)!;
    const ib = itemById.get(b)!;
    if (ia.groupOrder !== ib.groupOrder) return ia.groupOrder - ib.groupOrder;
    return cmp(a, b);
  };
  for (const col of columns) {
    col.sort(baseCompare);
  }

  // Barycenter crossing minimization (2 forward + 2 backward sweeps)
  const rowIndex = new Map<string, number>();
  const refreshRowIndex = (): void => {
    for (const col of columns) {
      for (let i = 0; i < col.length; i += 1) {
        rowIndex.set(col[i]!, i);
      }
    }
  };
  refreshRowIndex();

  const sortColumnByNeighbors = (
    col: string[],
    getNeighbors: (id: string) => readonly string[],
  ): void => {
    const scores = new Map<string, number>();
    for (const id of col) {
      const neighbors = getNeighbors(id);
      if (neighbors.length === 0) {
        scores.set(id, rowIndex.get(id) ?? 0);
      } else {
        let sum = 0;
        for (const n of neighbors) {
          sum += rowIndex.get(n) ?? 0;
        }
        scores.set(id, sum / neighbors.length);
      }
    }
    col.sort((a, b) => {
      const diff = (scores.get(a) ?? 0) - (scores.get(b) ?? 0);
      if (Math.abs(diff) > 1e-6) return diff;
      return baseCompare(a, b);
    });
  };

  for (let pass = 0; pass < 2; pass += 1) {
    for (let c = 1; c < columnCount; c += 1) {
      sortColumnByNeighbors(columns[c]!, (id) => depsById.get(id) ?? []);
      refreshRowIndex();
    }
    for (let c = columnCount - 2; c >= 0; c -= 1) {
      sortColumnByNeighbors(columns[c]!, (id) => dependentsById.get(id) ?? []);
      refreshRowIndex();
    }
  }

  const maxRows = Math.max(...columns.map((c) => c.length));
  const maxColHeight = maxRows * cfg.nodeHeight + Math.max(0, maxRows - 1) * cfg.rowGap;
  const totalWidth =
    cfg.paddingX * 2 + columnCount * cfg.nodeWidth + Math.max(0, columnCount - 1) * cfg.columnGap;
  const totalHeight = cfg.paddingY * 2 + maxColHeight;

  const positioned = new Map<string, PositionedItem>();
  const orderedIds: string[] = [];

  for (let c = 0; c < columnCount; c += 1) {
    const col = columns[c]!;
    const colHeight = col.length * cfg.nodeHeight + Math.max(0, col.length - 1) * cfg.rowGap;
    const offsetY = cfg.paddingY + Math.round((maxColHeight - colHeight) / 2);
    const x = cfg.paddingX + c * (cfg.nodeWidth + cfg.columnGap);

    for (let r = 0; r < col.length; r += 1) {
      const id = col[r]!;
      const y = offsetY + r * (cfg.nodeHeight + cfg.rowGap);
      positioned.set(id, {
        id,
        column: c,
        row: r,
        x,
        y,
        width: cfg.nodeWidth,
        height: cfg.nodeHeight,
        dependsOn: depsById.get(id) ?? [],
        dependents: dependentsById.get(id) ?? [],
      });
      orderedIds.push(id);
    }
  }

  return {
    width: totalWidth,
    height: totalHeight,
    columnCount,
    positioned,
    orderedIds,
  };
}

function computeTransitiveEdges(
  positioned: ReadonlyMap<string, PositionedItem>,
): ReadonlySet<string> {
  // Compute full reachability (ancestors) per node via memoized DFS
  const ancestors = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  const getAncestors = (id: string): Set<string> => {
    const cached = ancestors.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return new Set();
    visiting.add(id);
    const set = new Set<string>();
    const node = positioned.get(id);
    for (const dep of node?.dependsOn ?? []) {
      set.add(dep);
      for (const anc of getAncestors(dep)) {
        set.add(anc);
      }
    }
    visiting.delete(id);
    ancestors.set(id, set);
    return set;
  };

  for (const id of positioned.keys()) {
    getAncestors(id);
  }

  const transitive = new Set<string>();
  for (const node of positioned.values()) {
    for (const depId of node.dependsOn) {
      // Edge depId -> node.id is transitive iff another direct dep of node.id
      // already has depId as an ancestor.
      const redundant = node.dependsOn.some(
        (other) => other !== depId && (ancestors.get(other)?.has(depId) ?? false),
      );
      if (redundant) {
        transitive.add(`${depId}->${node.id}`);
      }
    }
  }
  return transitive;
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

/**
 * Build a complete left-to-right task dependency graph layout from a
 * `ProgressSnapshot`.
 */
export function computeTaskGraphLayout(
  snapshot: ProgressSnapshot,
  options?: DagLayoutOptions,
): TaskGraphLayout {
  const unitIndex = new Map<string, number>();
  const unitNames = new Map<string, string>();
  const unitDepsByUnit = new Map<string, readonly string[]>();
  snapshot.units.forEach((u, idx) => {
    unitIndex.set(u.unitId, idx);
    unitNames.set(u.unitId, u.name);
    unitDepsByUnit.set(u.unitId, u.dependsOn ?? []);
  });

  const unitModes = inferUnitExecutionModes(snapshot.tasks, snapshot.units);
  const stateDetails = resolveEffectiveTaskStateDetails(snapshot.tasks, snapshot.units, unitModes);
  const taskById = new Map<string, TaskProgressEntry>(snapshot.tasks.map((t) => [t.taskId, t]));

  const items: RawDagItem[] = snapshot.tasks.map((t) => ({
    id: t.taskId,
    groupOrder: unitIndex.get(t.unitId) ?? Number.MAX_SAFE_INTEGER,
    dependsOn: t.dependsOn ?? [],
    unitId: t.unitId,
  }));

  const laidOut = layoutLayeredDag(items, options, unitDepsByUnit);
  const stateCounts: Record<TaskVisualState, number> = {
    integrated: 0,
    running: 0,
    ready: 0,
    pending: 0,
    blocked: 0,
    failed: 0,
  };

  const nodes: TaskGraphNode[] = [];
  for (const id of laidOut.orderedIds) {
    const pos = laidOut.positioned.get(id)!;
    const entry = taskById.get(id)!;
    const detail = stateDetails.get(id) ?? { state: 'pending' as const };
    stateCounts[detail.state] += 1;
    nodes.push({
      ...pos,
      taskId: entry.taskId,
      unitId: entry.unitId,
      unitName: unitNames.get(entry.unitId) ?? entry.unitId,
      unitExecutionMode: unitModes.get(entry.unitId) ?? 'stateful-unit-branch',
      name: entry.name || entry.taskId,
      state: detail.state,
      rawStatus: entry.status,
      ...(detail.waitReason !== undefined ? { waitReason: detail.waitReason } : {}),
      ...(entry.difficulty !== undefined ? { difficulty: entry.difficulty } : {}),
      ...(entry.estimatedLines !== undefined ? { estimatedLines: entry.estimatedLines } : {}),
      ...(entry.lastError !== undefined ? { lastError: entry.lastError } : {}),
    });
  }

  const transitiveEdges = computeTransitiveEdges(laidOut.positioned);
  const edges: GraphEdge[] = [];
  for (const node of nodes) {
    const toPos = laidOut.positioned.get(node.id)!;
    for (const depId of node.dependsOn) {
      const fromPos = laidOut.positioned.get(depId);
      if (!fromPos) continue;
      const fromState = stateDetails.get(depId)?.state ?? 'pending';
      const geom = buildEdgePath(fromPos, toPos, fromPos.row + toPos.row);
      const id = `${depId}->${node.id}`;
      edges.push({
        id,
        from: depId,
        to: node.id,
        state: resolveTaskEdgeState(fromState, node.state),
        ...(transitiveEdges.has(id) ? { transitive: true } : {}),
        ...geom,
      });
    }
  }

  return {
    width: laidOut.width,
    height: laidOut.height,
    columnCount: laidOut.columnCount,
    nodes,
    edges,
    stateCounts,
  };
}

/**
 * Build a complete left-to-right compilation-unit dependency graph layout from
 * a `ProgressSnapshot`.
 */
export function computeUnitGraphLayout(
  snapshot: ProgressSnapshot,
  options?: DagLayoutOptions,
): UnitGraphLayout {
  const unitById = new Map<string, UnitProgressEntry>(snapshot.units.map((u) => [u.unitId, u]));
  const unitModes = inferUnitExecutionModes(snapshot.tasks, snapshot.units);
  const items: RawDagItem[] = snapshot.units.map((u, idx) => ({
    id: u.unitId,
    groupOrder: idx,
    dependsOn: u.dependsOn ?? [],
  }));

  const laidOut = layoutLayeredDag(items, {
    nodeWidth: 244,
    nodeHeight: 84,
    ...options,
  });

  const stateCounts: Record<UnitVisualState, number> = {
    certified: 0,
    provisional: 0,
    'in-progress': 0,
    pending: 0,
    failed: 0,
  };

  const nodes: UnitGraphNode[] = [];
  for (const id of laidOut.orderedIds) {
    const pos = laidOut.positioned.get(id)!;
    const entry = unitById.get(id)!;
    stateCounts[entry.status] += 1;
    nodes.push({
      ...pos,
      unitId: entry.unitId,
      name: entry.name,
      ...(entry.targetPath !== undefined ? { targetPath: entry.targetPath } : {}),
      state: entry.status,
      executionMode: unitModes.get(entry.unitId) ?? 'stateful-unit-branch',
      totalTasks: entry.totalTasks,
      completedTasks: entry.completedTasks,
    });
  }

  const transitiveUnitEdges = computeTransitiveEdges(laidOut.positioned);
  const edges: GraphEdge[] = [];
  for (const node of nodes) {
    const toPos = laidOut.positioned.get(node.id)!;
    for (const depId of node.dependsOn) {
      const fromPos = laidOut.positioned.get(depId);
      const fromUnit = unitById.get(depId);
      if (!fromPos || !fromUnit) continue;
      const geom = buildEdgePath(fromPos, toPos, fromPos.row + toPos.row);
      const id = `${depId}->${node.id}`;
      edges.push({
        id,
        from: depId,
        to: node.id,
        state: resolveUnitEdgeState(fromUnit.status, node.state),
        ...(transitiveUnitEdges.has(id) ? { transitive: true } : {}),
        ...geom,
      });
    }
  }

  return {
    width: laidOut.width,
    height: laidOut.height,
    columnCount: laidOut.columnCount,
    nodes,
    edges,
    stateCounts,
  };
}
