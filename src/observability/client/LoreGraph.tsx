import { useMemo } from 'react';
import { Position, type Edge, type Node } from '@xyflow/react';
import type { SourceOverview } from '../../contracts.ts';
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
  readonly lore: SourceOverview | null;
  readonly snapshot: DashboardSnapshot;
  readonly mode: LoreViewMode;
  readonly search: string;
  readonly onSelectUnit: (unitId: string) => void;
}

const LORE_NODE_W = 240;
const LORE_NODE_H = 74;

const loreEdgeStyle: EdgeStyleConfig = {
  color: '#6e7681',
  marker: '#6e7681',
  strokeWidth: 1.5,
};

interface LoreNodeItem {
  readonly id: string;
  readonly kind: 'module' | 'unit' | 'source';
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string;
  readonly border: string;
  readonly bg: string;
  readonly unitId: string | null;
}

export function LoreGraph({ lore, snapshot, mode, search, onSelectUnit }: LoreGraphProps) {
  const query = search.trim().toLowerCase();
  const unitById = useMemo(
    () => new Map<string, DashboardUnit>(snapshot.units.map(u => [u.id, u])),
    [snapshot.units],
  );

  const model = useMemo(() => {
    if (!lore) return { items: [] as LoreNodeItem[], links: [] as { id: string; source: string; target: string }[] };
    if (mode === 'modules') {
      const cyclic = new Set(lore.cycles.flat());
      const entrySet = new Set(lore.entryPoints);
      const visible = lore.modules.filter(m =>
        !query || m.files.some(file => file.toLowerCase().includes(query)) || `module-${m.id}`.includes(query),
      );
      const ids = new Set(visible.map(m => m.id));
      const failedPalette = paletteFor('failed');
      const runningPalette = paletteFor('running');
      const donePalette = paletteFor('done');
      const items: LoreNodeItem[] = visible.map(m => {
        const hasEntry = m.files.some(f => entrySet.has(f));
        const inCycle = cyclic.has(m.id);
        return {
          id: `mod:${m.id}`,
          kind: 'module',
          title: `Module ${m.id}`,
          subtitle: `${m.files.length} files · ${m.totalLines} lines · ${m.symbolCount} syms`,
          detail: m.files.slice(0, 2).join(', '),
          border: inCycle ? failedPalette.border : hasEntry ? runningPalette.border : donePalette.border,
          bg: inCycle ? failedPalette.bg : hasEntry ? runningPalette.bg : '#161b22',
          unitId: null,
        };
      });
      const links = visible.flatMap(m =>
        m.dependsOn
          .filter(dep => ids.has(dep))
          .map(dep => ({ id: `mod:${m.id}->mod:${dep}`, source: `mod:${m.id}`, target: `mod:${dep}` })),
      );
      return { items, links };
    }

    const fileToUnits = new Map<string, Set<string>>();
    for (const task of snapshot.tasks) {
      for (const src of task.sources) {
        const owners = fileToUnits.get(src) ?? new Set<string>();
        owners.add(task.unitId);
        fileToUnits.set(src, owners);
      }
    }
    const items: LoreNodeItem[] = [];
    const links: { id: string; source: string; target: string }[] = [];
    const unitIds = new Set<string>();
    const runningPalette = paletteFor('running');
    for (const u of snapshot.units) {
      if (query && !u.id.toLowerCase().includes(query) && !u.root.toLowerCase().includes(query)) continue;
      const palette = paletteFor(u.status);
      unitIds.add(u.id);
      items.push({
        id: `unit:${u.id}`,
        kind: 'unit',
        title: u.id,
        subtitle: `target: ${u.root}`,
        detail: `${u.taskDone}/${u.taskTotal} tasks · ${u.status}`,
        border: palette.border,
        bg: palette.bg,
        unitId: u.id,
      });
    }
    for (const [file, lines] of Object.entries(lore.files)) {
      if (query && !file.toLowerCase().includes(query)) continue;
      const owners = [...(fileToUnits.get(file) ?? [])].filter(u => unitIds.has(u));
      items.push({
        id: `src:${file}`,
        kind: 'source',
        title: file,
        subtitle: `${lines} lines`,
        detail: owners.length ? `-> ${owners.join(', ')}` : 'unmapped / skipped',
        border: owners.length ? runningPalette.border : '#8b949e',
        bg: '#161b22',
        unitId: owners[0] ?? null,
      });
      for (const owner of owners) {
        links.push({ id: `src:${file}->unit:${owner}`, source: `src:${file}`, target: `unit:${owner}` });
      }
    }
    return { items, links };
  }, [lore, snapshot.units, snapshot.tasks, mode, query]);

  const topologyKey = `${mode}|${model.items.map(item => item.id).join(',')}|${model.links.map(link => link.id).join(',')}`;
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
      const detail = freshUnit ? `${freshUnit.taskDone}/${freshUnit.taskTotal} tasks · ${freshUnit.status}` : item.detail;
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
    const computedEdges: Edge[] = buildOrthogonalEdges(activeModel.links, committed.layout.routes, loreEdgeStyle);
    return { nodes: computedNodes, edges: computedEdges };
  }, [committed, unitById]);

  if (!lore) return <div className="empty-pane">No Lore SCIP index available for this run yet.</div>;
  if (!model.items.length) return <div className="empty-pane">No Lore nodes match the filter.</div>;

  return (
    <GraphCanvas
      nodes={nodes}
      edges={edges}
      layoutKey={committed.key}
      bounds={committed.layout.bounds}
      layoutError={committed.error}
      onNodeClick={node => {
        const unitId = node.data.unitId;
        if (typeof unitId === 'string') onSelectUnit(unitId);
      }}
    />
  );
}
