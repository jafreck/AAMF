/** Shared task accounting and drill-down semantics for live and offline layouts. */
import type { GraphLinks, TaskGraphNode, TaskVisualState } from './types.js';

export function scopeTaskLinks(links: GraphLinks, visible: ReadonlySet<string>) {
  const externalDependsOn = links.dependsOn.filter(id => !visible.has(id));
  const externalDependents = links.dependents.filter(id => !visible.has(id));
  return {
    dependsOn: links.dependsOn.filter(id => visible.has(id)),
    dependents: links.dependents.filter(id => visible.has(id)),
    ...(externalDependsOn.length && { externalDependsOn }),
    ...(externalDependents.length && { externalDependents }),
  };
}

export function taskCounts(nodes: readonly TaskGraphNode[]) {
  const stateCounts: Record<TaskVisualState, number> = {
    integrated: 0, prepared: 0, running: 0, unknown: 0, interrupted: 0, ready: 0, pending: 0, blocked: 0, failed: 0,
  };
  const plannedStateCounts = { ...stateCounts };
  let lifecycleCount = 0;
  for (const { state, taskKind } of nodes) {
    stateCounts[state]++;
    if (taskKind === 'spine' || taskKind === 'integrate') lifecycleCount++;
    else plannedStateCounts[state]++;
  }
  return { stateCounts, plannedStateCounts, lifecycleCount };
}
