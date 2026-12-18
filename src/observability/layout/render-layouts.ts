/**
 * Public ELK layout builders for full compound task graphs, unit-scoped task
 * graphs, and compilation-unit dependency graphs.
 *
 * @module observability/layout/render-layouts
 */

import { isSyntheticLifecycleTaskId, type ProgressSnapshot, type TaskProgressEntry } from '../progress-types.js';
import { computeGeometry, minimumDimensions, type LayoutVertex } from './elk-graph.js';
import { buildDisplayNamesByTaskId } from './labels.js';
import { getTaskNodeKind, projectTasks, resolveSnapshotUnitExecutions, type ResolvedTaskStateInfo } from './lifecycle.js';
import { scopeTaskLinks, taskCounts } from './task-projection.js';
import {
  DEFAULT_LAYOUT,
  DEFAULT_UNIT_LAYOUT,
  GROUP_HEADER_HEIGHT,
  cmp,
  lookupTelemetry,
  resolveGeometryConfig,
  type DagLayoutOptions,
  type EdgeVisualState,
  type GraphLayoutTelemetry,
  type GraphLinks,
  type TaskGraphLayout,
  type TaskGraphNode,
  type TaskVisualState,
  type UnitGraphLayout,
  type UnitGraphNode,
  type UnitVisualState,
} from './types.js';

export function createEmptyTaskGraphLayout(options?: DagLayoutOptions): TaskGraphLayout {
  return {
    ...minimumDimensions(resolveGeometryConfig(DEFAULT_LAYOUT, options)),
    nodes: [],
    edges: [],
    groups: [],
    ...taskCounts([]),
  };
}

function unitCounts(nodes: readonly UnitGraphNode[]) {
  const counts = { certified: 0, provisional: 0, 'in-progress': 0, pending: 0, failed: 0 };
  for (const node of nodes) counts[node.state]++;
  return counts;
}

export function createEmptyUnitGraphLayout(options?: DagLayoutOptions): UnitGraphLayout {
  return {
    ...minimumDimensions(resolveGeometryConfig(DEFAULT_UNIT_LAYOUT, options)),
    nodes: [],
    edges: [],
    stateCounts: unitCounts([]),
  };
}

function graphLinks(entries: ReadonlyMap<string, Pick<GraphLinks, 'dependsOn'>>): Map<string, GraphLinks> {
  const links = new Map(Array.from(entries, ([id, entry]) => [id, {
    dependsOn: [...new Set(entry.dependsOn.filter(dep => dep !== id && entries.has(dep)))].sort(cmp),
    dependents: [] as string[],
  }]));
  for (const [id, { dependsOn }] of links) {
    for (const dep of dependsOn) links.get(dep)!.dependents.push(id);
  }
  for (const { dependents } of links.values()) dependents.sort(cmp);
  return links;
}

function pick<T, K extends keyof T>(entry: T | undefined, ...keys: K[]): Partial<Pick<T, K>> {
  const result: Partial<Pick<T, K>> = {};
  if (entry) {
    for (const key of keys) {
      if (entry[key] !== undefined) result[key] = entry[key];
    }
  }
  return result;
}

function projectSnapshot(snapshot: ProgressSnapshot, telemetry?: GraphLayoutTelemetry) {
  const units = new Map(snapshot.units.map(unit => [unit.unitId, unit]));
  const executions = resolveSnapshotUnitExecutions(snapshot);
  const execution = (id: string) => {
    const selected = executions.get(id);
    return {
      executionMode: selected?.mode ?? 'unrecorded',
      maxParallelWidth: selected?.maxParallelWidth,
      ...(selected?.zeroSpine ? { zeroSpine: true } : {}),
    } as const;
  };
  const unitSummary = (unitId: string, members?: readonly TaskProgressEntry[]) => {
    const unit = units.get(unitId);
    const leaves = unit ? [] : members?.filter(t => !isSyntheticLifecycleTaskId(t.taskId)) ?? [];
    const metrics = lookupTelemetry(telemetry?.units, unitId);
    return {
      unitId,
      name: unit?.name ?? unitId,
      state: unit?.status ?? 'pending',
      ...execution(unitId),
      totalTasks: unit?.totalTasks ?? leaves.length,
      completedTasks: unit?.completedTasks ?? leaves.filter(t => t.status === 'integrated').length,
      ...pick(metrics, 'activeWallMs', 'computeMs', 'costUsd', 'activePhase', 'activeAgentCount',
        'wipCompletedTasks', 'publishedTasks', 'openDebtCount'),
      ...(!members && pick(metrics, 'gateMs', 'invocations', 'openObligationsCount')),
    };
  };
  return { snapshot, telemetry, units, executions, execution, unitSummary };
}

type Projection = ReturnType<typeof projectSnapshot>;

function taskEdgeState(from: TaskVisualState, to: TaskVisualState): EdgeVisualState {
  if (from === 'failed' || from === 'blocked' || to === 'blocked') return 'blocked';
  if (to === 'running') return 'active';
  return from === 'integrated' ? 'satisfied' : 'pending';
}

function unitEdgeState(from: UnitVisualState, to: UnitVisualState): EdgeVisualState {
  if (from === 'failed' || to === 'failed') return 'blocked';
  if (to === 'in-progress') return 'active';
  return from === 'certified' || from === 'provisional' ? 'satisfied' : 'pending';
}

// Geometry alone is cached: dependency details, telemetry and colors must
// always describe the revision being rendered.
function projectGraph(
  geometry: Awaited<ReturnType<typeof computeGeometry>>,
  links: ReadonlyMap<string, GraphLinks>,
  { units }: Projection,
  tasks?: ReadonlyMap<string, ResolvedTaskStateInfo>,
) {
  const nodes = Array.from(geometry.nodes, ([id, box]) => ({ id, ...box, ...links.get(id)! }));
  const edges = geometry.edges.map(edge => ({
    ...edge,
    state: edge.kind === 'unit'
      ? unitEdgeState(units.get(edge.from)?.status ?? 'pending', units.get(edge.to)?.status ?? 'pending')
      : taskEdgeState(tasks!.get(edge.from)!.state, tasks!.get(edge.to)!.state),
  }));
  return { ...geometry.dimensions, nodes, edges };
}

// A compound task graph routes both declared unit dependencies and any
// cross-unit task links between the corresponding nonempty unit boxes.
function compoundVertices(
  members: ReadonlyMap<string, TaskProgressEntry[]>,
  units: Projection['units'],
  tasks: ReadonlyMap<string, TaskProgressEntry>,
  links: ReadonlyMap<string, GraphLinks>,
): Map<string, LayoutVertex> {
  return new Map(Array.from(members, ([id, entries]) => {
    const upstream = new Set(units.get(id)?.dependsOn);
    const children = new Map<string, GraphLinks>();
    for (const { taskId } of entries) {
      const child = links.get(taskId)!;
      children.set(taskId, child);
      for (const dep of child.dependsOn) upstream.add(tasks.get(dep)!.unitId);
    }
    upstream.delete(id);
    return [id, { dependsOn: [...upstream].sort(cmp), children }];
  }));
}

async function taskLayout(view: Projection, options?: DagLayoutOptions, scope?: string): Promise<TaskGraphLayout> {
  const { snapshot, units, executions, telemetry } = view;
  const { byId, resolved } = projectTasks(snapshot, executions, units);
  const visible = scope === undefined ? byId.values() : [...byId.values()].filter(task => task.unitId === scope);
  const members = Map.groupBy(visible, task => task.unitId);
  if (!members.size) return createEmptyTaskGraphLayout(options);

  const fullLinks = graphLinks(byId);
  let links = fullLinks;
  if (scope !== undefined) {
    const ids = new Set(members.get(scope)!.map(t => t.taskId));
    links = new Map(Array.from(ids, id => [id, scopeTaskLinks(fullLinks.get(id)!, ids)]));
  }
  const vertices = scope === undefined && units.size ? compoundVertices(members, units, byId, links) : links;
  const cfg = resolveGeometryConfig(DEFAULT_LAYOUT, options);
  const geometry = await computeGeometry('task', vertices, cfg, scope === undefined
    ? { betweenLayers: cfg.columnGap, nodeNode: cfg.rowGap, edgeNode: 14, edgeEdge: 10 }
    : { betweenLayers: options?.columnGap ?? 68, nodeNode: options?.rowGap ?? 22, edgeNode: 16, edgeEdge: 12 });
  const graph = projectGraph(geometry, links, view, resolved);
  const displayNames = buildDisplayNamesByTaskId(members, units, telemetry);
  const nodes: TaskGraphNode[] = graph.nodes.map(node => {
    const taskId = node.id;
    const entry = byId.get(taskId)!;
    const { unitId } = entry;
    const { executionMode, ...details } = view.execution(unitId);
    const metrics = lookupTelemetry(telemetry?.tasks, taskId);
    const wipCompleted = metrics?.wipCompleted ?? entry.wipCompleted;
    return {
      ...node,
      taskId,
      unitId,
      unitName: units.get(unitId)?.name ?? unitId,
      unitExecutionMode: executionMode,
      ...details,
      taskKind: getTaskNodeKind(taskId),
      name: entry.name || taskId,
      displayName: displayNames.get(taskId) ?? (entry.name || taskId),
      ...resolved.get(taskId)!,
      rawStatus: entry.status,
      ...pick(entry, 'difficulty', 'estimatedLines', 'lastError'),
      ...pick(metrics, 'durationMs', 'computeMs', 'costUsd', 'attempts', 'invocations'),
      ...(wipCompleted !== undefined ? { wipCompleted } : {}),
    };
  });
  const groups = Array.from(geometry.groups, ([id, box]) => ({
    ...view.unitSummary(id, members.get(id)!),
    ...box,
    headerHeight: GROUP_HEADER_HEIGHT,
  }));
  return { ...graph, nodes, groups, ...taskCounts(nodes) };
}

async function unitLayout(view: Projection, options?: DagLayoutOptions): Promise<UnitGraphLayout> {
  if (!view.units.size) return createEmptyUnitGraphLayout(options);
  const links = graphLinks(view.units);
  const geometry = await computeGeometry('unit', links, resolveGeometryConfig(DEFAULT_UNIT_LAYOUT, options), {
    betweenLayers: 74, nodeNode: 24, edgeNode: 16, edgeEdge: 12,
  });
  const graph = projectGraph(geometry, links, view);
  const nodes = graph.nodes.map(node => ({
    ...node,
    ...view.unitSummary(node.id),
    ...pick(view.units.get(node.id), 'targetPath'),
  }));
  return { ...graph, nodes, stateCounts: unitCounts(nodes) };
}

/** Build both dashboard shapes from one scheduler selection for this revision. */
export async function computeDashboardLayouts(snapshot: ProgressSnapshot) {
  const view = projectSnapshot(snapshot, { tasks: snapshot.taskTelemetry, units: snapshot.unitTelemetry });
  return Promise.all([taskLayout(view), unitLayout(view, { nodeHeight: 96 })]);
}

/** Build a complete left-to-right task graph using ELK compound-node orthogonal routing. */
export async function computeTaskGraphLayout(snapshot: ProgressSnapshot, options?: DagLayoutOptions) {
  return taskLayout(projectSnapshot(snapshot, options?.telemetry), options);
}

/**
 * Build a flat task graph scoped to one compilation unit for drill-down.
 * Resolve states and wait reasons against the FULL snapshot before splitting
 * local dependencies from externalDependsOn and externalDependents.
 */
export async function computeUnitScopedTaskGraphLayout(
  snapshot: ProgressSnapshot,
  unitId: string,
  options?: DagLayoutOptions,
) {
  return taskLayout(projectSnapshot(snapshot, options?.telemetry), options, unitId);
}

/** Build the compilation-unit dependency graph using ELK orthogonal routing (direct edges only). */
export async function computeUnitGraphLayout(snapshot: ProgressSnapshot, options?: DagLayoutOptions) {
  if (!snapshot.units.length) return createEmptyUnitGraphLayout(options);
  return unitLayout(projectSnapshot(snapshot, options?.telemetry), options);
}
