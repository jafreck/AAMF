import { useMemo } from 'react';
import { MarkerType, Position, type Edge, type Node } from '@xyflow/react';
import type { SourceOverview } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';
import { GraphCanvas, useAsyncLayout } from './graph-shared.tsx';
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

export function LoreGraph({ lore, snapshot, mode, search, onSelectUnit }: LoreGraphProps) {
  const query = search.trim().toLowerCase();

  const model = useMemo(() => {
    if (!lore) return { items: [], links: [] };
    if (mode === 'modules') {
      const cyclic = new Set(lore.cycles.flat());
      const entrySet = new Set(lore.entryPoints);
      const visible = lore.modules.filter(m =>
        !query || m.files.some(file => file.toLowerCase().includes(query)) || `module-${m.id}`.includes(query),
      );
      const ids = new Set(visible.map(m => m.id));
      const items = visible.map(m => {
        const hasEntry = m.files.some(f => entrySet.has(f));
        const inCycle = cyclic.has(m.id);
        return {
          id: `mod:${m.id}`,
          title: `Module ${m.id}`,
          subtitle: `${m.files.length} files · ${m.totalLines} lines · ${m.symbolCount} syms`,
          detail: m.files.slice(0, 2).join(', '),
          border: inCycle ? '#f85149' : hasEntry ? '#388bfd' : '#3fb950',
          bg: inCycle ? '#3a1114' : hasEntry ? '#0c2640' : '#161b22',
          unitId: null as string | null,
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
    const items: { id: string; title: string; subtitle: string; detail: string; border: string; bg: string; unitId: string | null }[] = [];
    const links: { id: string; source: string; target: string }[] = [];
    const unitIds = new Set<string>();
    for (const u of snapshot.units) {
      if (query && !u.id.toLowerCase().includes(query) && !u.root.toLowerCase().includes(query)) continue;
      unitIds.add(u.id);
      items.push({
        id: `unit:${u.id}`,
        title: u.id,
        subtitle: `target: ${u.root}`,
        detail: `${u.taskDone}/${u.taskTotal} tasks · ${u.status}`,
        border: '#2ea043',
        bg: '#0f2d1f',
        unitId: u.id,
      });
    }
    for (const [file, lines] of Object.entries(lore.files)) {
      if (query && !file.toLowerCase().includes(query)) continue;
      const owners = [...(fileToUnits.get(file) ?? [])].filter(u => unitIds.has(u));
      items.push({
        id: `src:${file}`,
        title: file,
        subtitle: `${lines} lines`,
        detail: owners.length ? `-> ${owners.join(', ')}` : 'unmapped / skipped',
        border: owners.length ? '#388bfd' : '#8b949e',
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
      'RIGHT',
    ),
  );

  const { nodes, edges } = useMemo(() => {
    const activeModel = committed.model;
    if (!activeModel) return { nodes: [], edges: [] };

    const computedNodes: Node[] = activeModel.items.map(item => {
      const box = committed.layout.nodes.get(item.id);
      return {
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
              <div className="rf-node-meta"><span>{item.subtitle}</span></div>
              <div className="rf-node-flags"><span>{item.detail}</span></div>
            </div>
          ),
        },
        style: {
          width: LORE_NODE_W,
          height: LORE_NODE_H,
          background: item.bg,
          border: `2px solid ${item.border}`,
          borderRadius: 8,
          color: '#e6edf3',
          padding: 8,
        },
      };
    });
    const computedEdges: Edge[] = activeModel.links.map(link => ({
      id: link.id,
      source: link.source,
      target: link.target,
      type: 'orthogonal',
      data: { points: committed.layout.routes.get(link.id) },
      markerEnd: { type: MarkerType.ArrowClosed, color: '#6e7681', width: 14, height: 14 },
      style: { stroke: '#6e7681', strokeWidth: 1.5 },
    }));
    return { nodes: computedNodes, edges: computedEdges };
  }, [committed]);

  if (!lore) return <div className="empty-pane">No Lore SCIP index available for this run yet.</div>;
  if (!model.items.length) return <div className="empty-pane">No Lore nodes match the filter.</div>;

  return (
    <GraphCanvas
      nodes={nodes}
      edges={edges}
      layoutKey={committed.key}
      bounds={committed.layout.bounds}
      onNodeClick={node => {
        const unitId = node.data.unitId;
        if (typeof unitId === 'string') onSelectUnit(unitId);
      }}
    />
  );
}
