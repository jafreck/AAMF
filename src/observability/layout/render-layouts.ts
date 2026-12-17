/**
 * Public ELK layout builders for full compound task graphs, unit-scoped task
 * graphs, and compilation-unit dependency graphs.
 *
 * @module observability/layout/render-layouts
 */

import type { UnitExecutionModeDecision } from "../../analysis/index.js";
import type {
  ProgressSnapshot,
  TaskProgressEntry,
  UnitProgressEntry,
} from "../progress-types.js";
import {
  buildCleanGraphDeps,
  computeFlatGeometryElk,
  computeTaskGeometryElk,
  resolveTaskEdgeState,
  resolveUnitEdgeState,
} from "./elk-graph.js";
import { buildDisplayNamesByTaskId } from "./labels.js";
import {
  augmentWideUnitLifecycleTasks,
  getTaskNodeKind,
  inferUnitExecutionModeDecisions,
  isLifecycleTaskId,
  resolveEffectiveTaskStateDetails,
  type ResolvedTaskStateInfo,
} from "./lifecycle.js";
import {
  DEFAULT_LAYOUT,
  DEFAULT_UNIT_LAYOUT,
  GROUP_HEADER_HEIGHT,
  cmp,
  lookupTelemetry,
  resolveGeometryConfig,
  type DagLayoutOptions,
  type GraphEdge,
  type GraphLayoutTelemetry,
  type NodeCoord,
  type TaskGraphLayout,
  type TaskGraphNode,
  type TaskVisualState,
  type UnitExecutionModeVisual,
  type UnitGraphLayout,
  type UnitGraphNode,
  type UnitGroupBox,
  type UnitNodeTelemetry,
  type UnitVisualState,
} from "./types.js";

function createEmptyTaskStateCounts(): Record<TaskVisualState, number> {
  return { integrated: 0, prepared: 0, running: 0, unknown: 0, interrupted: 0, ready: 0, pending: 0, blocked: 0, failed: 0 };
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
