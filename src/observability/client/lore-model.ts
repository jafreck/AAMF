import type { ClusterGraph } from '../../contracts.ts';
import { matchClusterToUnits, type DashboardSnapshot } from '../model.ts';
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
  readonly drillPrefix: string | null;
}

export interface LoreModel {
  readonly items: readonly LoreNodeItem[];
  readonly links: readonly LayoutEdgeInput[];
}

function addAncestorPrefixes(target: Map<string, Set<string>>, file: string, unitId: string): void {
  let key = file;
  for (;;) {
    let set = target.get(key);
    if (!set) {
      set = new Set<string>();
      target.set(key, set);
    }
    set.add(unitId);
    const slash = key.lastIndexOf('/');
    if (slash === -1) break;
    key = key.slice(0, slash);
  }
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
    const visible = lore.clusters.filter(cluster =>
      !query
      || cluster.id.toLowerCase().includes(query)
      || cluster.prefix.toLowerCase().includes(query),
    );
    const visibleIds = new Set(visible.map(c => c.id));
    const items: LoreNodeItem[] = visible.map(cluster => {
      const inCycle = cyclic.has(cluster.id);
      const drillMark = cluster.canDrillDown && canDrillDown ? ' ▸' : '';
      return {
        id: `cluster:${cluster.id}`,
        kind: 'cluster',
        title: `${cluster.id}${drillMark}`,
        subtitle: `${cluster.fileCount} files · ${cluster.totalLines} lines`,
        detail: cluster.canDrillDown ? 'Click to drill down' : 'leaf',
        status: inCycle ? 'failed' : cluster.hasEntryPoint ? 'running' : 'done',
        unitId: null,
        drillPrefix: cluster.canDrillDown ? cluster.prefix : null,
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
  const prefixToPlannedUnits = new Map<string, Set<string>>();
  for (const task of snapshot.tasks) {
    for (const src of task.sources) {
      const owners = exactFileToUnits.get(src) ?? new Set<string>();
      owners.add(task.unitId);
      exactFileToUnits.set(src, owners);
      addAncestorPrefixes(prefixToPlannedUnits, src, task.unitId);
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

  const unplannedUnits = snapshot.units.filter(u => u.taskTotal === 0);
  const matchedClusters: { readonly cluster: ClusterGraph['clusters'][number]; readonly owners: readonly string[] }[] = [];
  const visibleUnitIds = new Set<string>(unitMatches);
  for (const cluster of lore.clusters) {
    const owners = matchClusterToUnits(
      cluster.id,
      cluster.prefix,
      cluster.fileCount,
      lore.clusters.length,
      unplannedUnits,
      exactFileToUnits,
      prefixToPlannedUnits,
    );
    const clusterMatch = !query
      || cluster.id.toLowerCase().includes(query)
      || cluster.prefix.toLowerCase().includes(query);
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
      drillPrefix: null,
    });
  }

  for (const { cluster, owners } of matchedClusters) {
    const visibleOwners = owners.filter(owner => includedUnitIds.has(owner));
    const drillMark = cluster.canDrillDown && canDrillDown ? ' ▸' : '';
    items.push({
      id: `src:${cluster.id}`,
      kind: 'source',
      title: `${cluster.id}${drillMark}`,
      subtitle: `${cluster.fileCount} files · ${cluster.totalLines} lines`,
      detail: owners.length ? `→ ${owners.slice(0, 3).join(', ')}${owners.length > 3 ? ` +${owners.length - 3}` : ''}` : 'unmapped / skipped',
      status: owners.length ? 'running' : 'pending',
      unitId: visibleOwners.length === 1 && !cluster.canDrillDown ? visibleOwners[0]! : null,
      drillPrefix: cluster.canDrillDown ? cluster.prefix : null,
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
