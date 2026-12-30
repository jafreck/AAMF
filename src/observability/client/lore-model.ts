import type { ClusterGraph, ClusterNode } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';
import { normalizeSearchQuery } from './graph-model.ts';
import type { LayoutEdgeInput } from './layout.ts';

export type LoreViewMode = 'modules' | 'mapping';

export interface LoreNodeItem {
  readonly id: string;
  readonly kind: 'cluster' | 'unit' | 'source';
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string;
  readonly status: string;
  readonly unitId: string | null;
  readonly drillClusterId: string | null;
}

export interface LoreModel {
  readonly items: readonly LoreNodeItem[];
  readonly links: readonly LayoutEdgeInput[];
}

function matchesClusterSearch(cluster: ClusterNode, query: string): boolean {
  if (!query) return true;
  return (
    cluster.id.toLowerCase().includes(query)
    || cluster.label.toLowerCase().includes(query)
    || cluster.hubSymbols.some(sym => sym.toLowerCase().includes(query))
    || cluster.sampleFiles.some(file => file.toLowerCase().includes(query))
  );
}

function fallbackClusterOwners(
  cluster: ClusterNode,
  exactFileToUnits: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const owners = new Set<string>();
  for (const file of cluster.sampleFiles) {
    for (const unitId of exactFileToUnits.get(file) ?? []) owners.add(unitId);
  }
  return [...owners].sort();
}

function clusterSubtitle(cluster: ClusterNode): string {
  const parts: string[] = [];
  if (cluster.symbolCount > 0) parts.push(`${cluster.symbolCount} syms`);
  parts.push(`${cluster.fileCount} files`);
  parts.push(`${cluster.totalLines} lines`);
  return parts.join(' · ');
}

export function buildLoreModel(
  lore: ClusterGraph | null,
  snapshot: Pick<DashboardSnapshot, 'units' | 'tasks'>,
  mode: LoreViewMode,
  search: string,
  canDrillDown = true,
): LoreModel {
  if (!lore) return { items: [], links: [] };
  const query = normalizeSearchQuery(search);

  if (mode === 'modules') {
    const cyclic = new Set(lore.cycles.flat());
    const visible = lore.clusters.filter(cluster => matchesClusterSearch(cluster, query));
    const visibleIds = new Set(visible.map(c => c.id));
    const items: LoreNodeItem[] = visible.map(cluster => {
      const inCycle = cyclic.has(cluster.id);
      const drillMark = cluster.canDrillDown && canDrillDown ? ' ▸' : '';
      const detail = cluster.hubSymbols.length
        ? cluster.hubSymbols.slice(0, 3).join(', ')
        : cluster.sampleFiles.slice(0, 2).join(', ');
      return {
        id: `cluster:${cluster.id}`,
        kind: 'cluster',
        title: `${cluster.label}${drillMark}`,
        subtitle: clusterSubtitle(cluster),
        detail: detail || (cluster.canDrillDown ? 'Click to drill down' : cluster.kind),
        status: inCycle ? 'failed' : cluster.hasEntryPoint ? 'running' : 'done',
        unitId: null,
        drillClusterId: cluster.canDrillDown ? cluster.id : null,
      };
    });
    const links: LayoutEdgeInput[] = lore.edges
      .filter(edge => visibleIds.has(edge.from) && visibleIds.has(edge.to))
      .map(edge => ({
        id: `cluster:${edge.from}->cluster:${edge.to}`,
        source: `cluster:${edge.from}`,
        target: `cluster:${edge.to}`,
      }));
    return { items, links };
  }

  const exactFileToUnits = new Map<string, Set<string>>();
  for (const task of snapshot.tasks) {
    for (const src of task.sources) {
      const owners = exactFileToUnits.get(src) ?? new Set<string>();
      owners.add(task.unitId);
      exactFileToUnits.set(src, owners);
    }
  }

  const unitMatches = new Set<string>();
  for (const u of snapshot.units) {
    if (
      !query
      || u.id.toLowerCase().includes(query)
      || u.root.toLowerCase().includes(query)
      || (u.packageName ?? '').toLowerCase().includes(query)
    ) {
      unitMatches.add(u.id);
    }
  }

  const matchedClusters: { readonly cluster: ClusterNode; readonly owners: readonly string[] }[] = [];
  const visibleUnitIds = new Set<string>(unitMatches);
  for (const cluster of lore.clusters) {
    const owners = cluster.unitIds
      ? [...cluster.unitIds]
      : fallbackClusterOwners(cluster, exactFileToUnits);
    const clusterMatch = matchesClusterSearch(cluster, query);
    const linkedToMatchingUnit = owners.some(owner => unitMatches.has(owner));
    if (!clusterMatch && !linkedToMatchingUnit) continue;
    matchedClusters.push({ cluster, owners });
    if (clusterMatch) {
      for (const owner of owners) visibleUnitIds.add(owner);
    }
  }

  const items: LoreNodeItem[] = [];
  const links: LayoutEdgeInput[] = [];
  const includedUnitIds = new Set<string>();
  for (const u of snapshot.units) {
    if (!visibleUnitIds.has(u.id)) continue;
    includedUnitIds.add(u.id);
    items.push({
      id: `unit:${u.id}`,
      kind: 'unit',
      title: u.id,
      subtitle: `target: ${u.root}`,
      detail: u.taskTotal > 0
        ? `${u.taskDone}/${u.taskTotal} tasks · ${u.status}`
        : `${u.sourceCount} files · JIT pending`,
      status: u.status,
      unitId: u.id,
      drillClusterId: null,
    });
  }

  for (const { cluster, owners } of matchedClusters) {
    const visibleOwners = owners.filter(owner => includedUnitIds.has(owner));
    const drillMark = cluster.canDrillDown && canDrillDown ? ' ▸' : '';
    items.push({
      id: `src:${cluster.id}`,
      kind: 'source',
      title: `${cluster.label}${drillMark}`,
      subtitle: clusterSubtitle(cluster),
      detail: owners.length ? `→ ${owners.slice(0, 3).join(', ')}${owners.length > 3 ? ` +${owners.length - 3}` : ''}` : 'unmapped / skipped',
      status: owners.length ? 'running' : 'pending',
      unitId: visibleOwners.length === 1 && !cluster.canDrillDown ? visibleOwners[0]! : null,
      drillClusterId: cluster.canDrillDown ? cluster.id : null,
    });
    for (const owner of visibleOwners) {
      links.push({
        id: `src:${cluster.id}->unit:${owner}`,
        source: `src:${cluster.id}`,
        target: `unit:${owner}`,
      });
    }
  }

  return { items, links };
}
