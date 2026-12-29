import { useMemo } from 'react';
import { Position, type Edge, type Node } from '@xyflow/react';
import type { ClusterGraph } from '../../contracts.ts';
import type { DashboardSnapshot, DashboardUnit } from '../model.ts';
import {
  buildOrthogonalEdges,
  cardStyle,
  GraphCanvas,
  paletteFor,
  useAsyncLayout,
  type EdgeStyleConfig,
} from './graph-shared.tsx';
import { layoutGraph } from './layout.ts';

export type LoreViewMode = 'modules' | 'mapping';

export interface LoreGraphProps {
  readonly lore: ClusterGraph | null;
  readonly snapshot: DashboardSnapshot;
  readonly mode: LoreViewMode;
  readonly search: string;
  readonly canDrillDown: boolean;
  readonly onDrillDown: (prefix: string) => void;
  readonly onSelectUnit: (unitId: string) => void;
}

const LORE_NODE_W = 248;
const LORE_NODE_H = 78;

const loreEdgeStyle: EdgeStyleConfig = {
  color: '#6e7681',
  marker: '#6e7681',
  strokeWidth: 1.5,
};

const cycleHintEdgeStyle: EdgeStyleConfig = {
  color: '#f85149',
  marker: '#f85149',
  strokeWidth: 1.8,
  dash: '4 3',
};

interface LoreNodeItem {
  readonly id: string;
  readonly kind: 'cluster' | 'unit';
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string;
  readonly border: string;
  readonly bg: string;
  readonly unitId: string | null;
  readonly drillPrefix: string | null;
}

interface LoreLinkItem {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly cycleBreak: boolean;
}

function prefixOverlaps(a: string, b: string): boolean {
  if (a === '.' || b === '.' || a === '' || b === '') return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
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

function matchClusterToUnits(
  clusterId: string,
  clusterPrefix: string,
  fileCount: number,
  totalClusters: number,
  unplannedUnits: readonly DashboardUnit[],
  exactFileToUnits: ReadonlyMap<string, ReadonlySet<string>>,
  prefixToPlannedUnits: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const isOverflow = clusterId === '(other)' || clusterId.endsWith('/(other)');
  if (isOverflow && clusterPrefix === '.' && totalClusters > 1) return [];
  const matched = new Set<string>();
  if (fileCount === 1) {
    for (const owner of exactFileToUnits.get(clusterPrefix) ?? []) matched.add(owner);
  } else if (clusterPrefix === '.' || clusterPrefix === '') {
    for (const owners of exactFileToUnits.values()) {
      for (const owner of owners) matched.add(owner);
    }
  } else {
    for (const owner of prefixToPlannedUnits.get(clusterPrefix) ?? []) matched.add(owner);
  }
  for (const unit of unplannedUnits) {
    if (unit.sourcePrefixes.some(prefix => prefixOverlaps(prefix, clusterPrefix))) {
      matched.add(unit.id);
    }
  }
  return [...matched].sort();
}

export function LoreGraph({
  lore,
  snapshot,
  mode,
  search,
  canDrillDown,
  onDrillDown,
  onSelectUnit,
}: LoreGraphProps) {
  const query = search.trim().toLowerCase();
  const unitById = useMemo(
    () => new Map<string, DashboardUnit>(snapshot.units.map(u => [u.id, u])),
    [snapshot.units],
  );

  const model = useMemo(() => {
    if (!lore) return { items: [] as LoreNodeItem[], links: [] as LoreLinkItem[] };
    if (mode === 'modules') {
      const cyclic = new Set(lore.cycles.flat());
      const breakHintKeys = new Set(lore.cycleBreakHints.map(hint => `${hint.from}\0${hint.to}`));
      const visible = lore.clusters.filter(cluster =>
        !query
        || cluster.id.toLowerCase().includes(query)
        || cluster.prefix.toLowerCase().includes(query)
        || cluster.topSymbols.some(sym => sym.toLowerCase().includes(query)),
      );
      const visibleIds = new Set(visible.map(c => c.id));
      const failedPalette = paletteFor('failed');
      const runningPalette = paletteFor('running');
      const donePalette = paletteFor('done');
      const items: LoreNodeItem[] = visible.map(cluster => {
        const inCycle = cyclic.has(cluster.id);
        const drillMark = cluster.canDrillDown && canDrillDown ? ' ▸' : '';
        return {
          id: `cluster:${cluster.id}`,
          kind: 'cluster',
          title: `${cluster.id}${drillMark}`,
          subtitle: `${cluster.fileCount} files · ${cluster.totalLines} lines · ${cluster.symbolCount} syms`,
          detail: cluster.topSymbols.slice(0, 3).join(', ') || (cluster.canDrillDown ? 'Click to drill down' : 'leaf'),
          border: inCycle ? failedPalette.border : cluster.hasEntryPoint ? runningPalette.border : donePalette.border,
          bg: inCycle ? failedPalette.bg : cluster.hasEntryPoint ? runningPalette.bg : '#161b22',
          unitId: null,
          drillPrefix: cluster.canDrillDown ? cluster.prefix : null,
        };
      });
      const links: LoreLinkItem[] = lore.edges
        .filter(edge => visibleIds.has(edge.from) && visibleIds.has(edge.to))
        .map(edge => ({
          id: `cluster:${edge.from}->cluster:${edge.to}`,
          source: `cluster:${edge.from}`,
          target: `cluster:${edge.to}`,
          cycleBreak: breakHintKeys.has(`${edge.from}\0${edge.to}`),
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
    const items: LoreNodeItem[] = [];
    const links: LoreLinkItem[] = [];
    const visibleUnits = snapshot.units.filter(u =>
      !query || u.id.toLowerCase().includes(query) || u.root.toLowerCase().includes(query),
    );
    const unplannedVisibleUnits = visibleUnits.filter(u => u.planState !== 'planned');
    const visibleUnitIds = new Set(visibleUnits.map(u => u.id));
    const runningPalette = paletteFor('running');
    for (const u of visibleUnits) {
      const palette = paletteFor(u.status);
      items.push({
        id: `unit:${u.id}`,
        kind: 'unit',
        title: u.id,
        subtitle: `target: ${u.root}`,
        detail: u.planState === 'planned'
          ? `${u.taskDone}/${u.taskTotal} tasks · ${u.status}`
          : `${u.sourceCount} files · JIT pending`,
        border: palette.border,
        bg: palette.bg,
        unitId: u.id,
        drillPrefix: null,
      });
    }
    for (const cluster of lore.clusters) {
      if (query && !cluster.id.toLowerCase().includes(query) && !cluster.prefix.toLowerCase().includes(query)) {
        continue;
      }
      const owners = matchClusterToUnits(
        cluster.id,
        cluster.prefix,
        cluster.fileCount,
        lore.clusters.length,
        unplannedVisibleUnits,
        exactFileToUnits,
        prefixToPlannedUnits,
      ).filter(id => visibleUnitIds.has(id));
      const drillMark = cluster.canDrillDown && canDrillDown ? ' ▸' : '';
      items.push({
        id: `src:${cluster.id}`,
        kind: 'cluster',
        title: `${cluster.id}${drillMark}`,
        subtitle: `${cluster.fileCount} files · ${cluster.totalLines} lines`,
        detail: owners.length ? `-> ${owners.slice(0, 3).join(', ')}${owners.length > 3 ? ` +${owners.length - 3}` : ''}` : 'unmapped / skipped',
        border: owners.length ? runningPalette.border : '#8b949e',
        bg: '#161b22',
        unitId: owners.length === 1 && !cluster.canDrillDown ? owners[0]! : null,
        drillPrefix: cluster.canDrillDown ? cluster.prefix : null,
      });
      for (const owner of owners) {
        links.push({
          id: `src:${cluster.id}->unit:${owner}`,
          source: `src:${cluster.id}`,
          target: `unit:${owner}`,
          cycleBreak: false,
        });
      }
    }
    return { items, links };
  }, [lore, snapshot.units, snapshot.tasks, mode, query, canDrillDown]);

  const topologyKey = `${mode}|${lore?.prefix ?? ''}|${model.items.map(item => item.id).join(',')}|${model.links.map(link => link.id).join(',')}`;
  const committed = useAsyncLayout(topologyKey, model, current =>
    layoutGraph(
      current.items.map(item => ({ id: item.id, width: LORE_NODE_W, height: LORE_NODE_H })),
      current.links,
    ),
  );

  const { nodes, edges } = useMemo(() => {
    const activeModel = committed.model;
    if (!activeModel) return { nodes: [], edges: [] };

    const computedNodes: Node[] = [];
    for (const item of activeModel.items) {
      const box = committed.layout.nodes.get(item.id);
      const freshUnit = item.kind === 'unit' && item.unitId ? unitById.get(item.unitId) : undefined;
      if (item.kind === 'unit' && !freshUnit) continue;
      const palette = freshUnit ? paletteFor(freshUnit.status) : null;
      const subtitle = freshUnit ? `target: ${freshUnit.root}` : item.subtitle;
      const detail = freshUnit
        ? (freshUnit.planState === 'planned'
            ? `${freshUnit.taskDone}/${freshUnit.taskTotal} tasks · ${freshUnit.status}`
            : `${freshUnit.sourceCount} files · JIT pending`)
        : item.detail;
      const bg = palette ? palette.bg : item.bg;
      const border = palette ? palette.border : item.border;
      computedNodes.push({
        id: item.id,
        position: box ? { x: box.x, y: box.y } : { x: 0, y: 0 },
        width: LORE_NODE_W,
        height: LORE_NODE_H,
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        data: {
          unitId: item.unitId,
          drillPrefix: item.drillPrefix,
          label: (
            <div className="rf-node-body">
              <div className="rf-node-head"><strong>{item.title}</strong></div>
              <div className="rf-node-meta"><span>{subtitle}</span></div>
              <div className="rf-node-flags"><span>{detail}</span></div>
            </div>
          ),
        },
        style: cardStyle(LORE_NODE_W, LORE_NODE_H, bg, border, false),
      });
    }
    const normalLinks = activeModel.links.filter(link => !link.cycleBreak);
    const hintLinks = activeModel.links.filter(link => link.cycleBreak);
    const computedEdges: Edge[] = [
      ...buildOrthogonalEdges(normalLinks, committed.layout.routes, loreEdgeStyle),
      ...buildOrthogonalEdges(hintLinks, committed.layout.routes, cycleHintEdgeStyle),
    ];
    return { nodes: computedNodes, edges: computedEdges };
  }, [committed, unitById]);

  if (!lore) return <div className="empty-pane">No Lore SCIP index available for this run yet.</div>;

  const prefixParts = lore.prefix ? lore.prefix.split('/') : [];

  return (
    <div className="lore-pane">
      <div className="lore-breadcrumb">
        <button type="button" onClick={() => onDrillDown('')}>All</button>
        {prefixParts.map((part, idx) => {
          const target = prefixParts.slice(0, idx + 1).join('/');
          return (
            <span key={target}>
              {' / '}
              <button type="button" onClick={() => onDrillDown(target)}>{part}</button>
            </span>
          );
        })}
        <span>
          {' · '}
          {lore.totalFiles} files · {lore.totalLines} LOC · {lore.clusters.length} clusters
          {lore.cycles.length ? ` · ${lore.cycles.length} cycle(s)` : ''}
        </span>
      </div>
      <div className="lore-canvas">
        {!model.items.length ? (
          <div className="empty-pane">No Lore nodes match the filter.</div>
        ) : (
          <GraphCanvas
            nodes={nodes}
            edges={edges}
            layoutKey={committed.key}
            bounds={committed.layout.bounds}
            layoutError={committed.error}
            onNodeClick={node => {
              const drillPrefix = node.data.drillPrefix;
              if (typeof drillPrefix === 'string' && canDrillDown) {
                onDrillDown(drillPrefix);
                return;
              }
              const unitId = node.data.unitId;
              if (typeof unitId === 'string') onSelectUnit(unitId);
            }}
          />
        )}
      </div>
    </div>
  );
}
