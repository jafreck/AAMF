import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  useReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import type { SourceOverview } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';
import { layoutGraph } from './layout.ts';

function FitViewOnLayout({ layoutKey }: { readonly layoutKey: string }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (!layoutKey) return;
    const frame = requestAnimationFrame(() => {
      void fitView({ padding: 0.15 });
    });
    return () => cancelAnimationFrame(frame);
  }, [fitView, layoutKey]);
  return null;
}

export type LoreViewMode = 'modules' | 'mapping';

export interface LoreGraphProps {
  readonly lore: SourceOverview | null;
  readonly snapshot: DashboardSnapshot;
  readonly mode: LoreViewMode;
  readonly search: string;
  readonly onSelectUnit: (unitId: string) => void;
}

export function LoreGraph({ lore, snapshot, mode, search, onSelectUnit }: LoreGraphProps) {
  const [layoutState, setLayoutState] = useState<{
    readonly key: string;
    readonly positions: Map<string, { readonly x: number; readonly y: number }>;
  }>({ key: '', positions: new Map() });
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
  const layoutNodesRef = useRef(model.items.map(item => ({ id: item.id, width: 240, height: 74 })));
  const layoutEdgesRef = useRef(model.links);
  layoutNodesRef.current = model.items.map(item => ({ id: item.id, width: 240, height: 74 }));
  layoutEdgesRef.current = model.links;

  useEffect(() => {
    let active = true;
    layoutGraph(layoutNodesRef.current, layoutEdgesRef.current, 'RIGHT').then(
      positions => {
        if (active) setLayoutState({ key: topologyKey, positions });
      },
      () => {
        if (active) setLayoutState({ key: topologyKey, positions: new Map() });
      },
    );
    return () => { active = false; };
  }, [topologyKey]);

  const { nodes, edges } = useMemo(() => {
    const computedNodes: Node[] = model.items.map(item => ({
      id: item.id,
      position: layoutState.positions.get(item.id) ?? { x: 0, y: 0 },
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
        width: 240,
        background: item.bg,
        border: `2px solid ${item.border}`,
        borderRadius: 8,
        color: '#e6edf3',
        padding: 8,
      },
    }));
    const computedEdges: Edge[] = model.links.map(link => ({
      id: link.id,
      source: link.source,
      target: link.target,
      markerEnd: { type: MarkerType.ArrowClosed, color: '#6e7681' },
      style: { stroke: '#6e7681', strokeWidth: 1.5 },
    }));
    return { nodes: computedNodes, edges: computedEdges };
  }, [model, layoutState.positions]);

  if (!lore) return <div className="empty-pane">No Lore SCIP index available for this run yet.</div>;
  if (!model.items.length) return <div className="empty-pane">No Lore nodes match the filter.</div>;

  return (
    <div className="flow-pane">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        fitView
        onNodeClick={(_event, node) => {
          const unitId = (node.data as { unitId?: string | null }).unitId;
          if (unitId) onSelectUnit(unitId);
        }}
        proOptions={{ hideAttribution: true }}
      >
        <FitViewOnLayout layoutKey={layoutState.key} />
        <Background color="#30363d" gap={20} />
        <Controls />
        <MiniMap nodeStrokeWidth={2} maskColor="rgba(13, 17, 23, 0.7)" />
      </ReactFlow>
    </div>
  );
}
