import { useMemo } from 'react';
import { Handle, Position, type Edge, type Node, type NodeProps, type NodeTypes } from '@xyflow/react';
import type { DashboardLoreGraph } from '../../contracts.ts';
import type { DashboardSnapshot, DashboardUnit } from '../model.ts';
import { buildOrthogonalEdges, GraphCanvas, useAsyncLayout, type EdgeStyleConfig } from './graph-shared.tsx';
import { layoutGraph } from './layout.ts';
import { buildLoreModel, type LoreViewMode } from './lore-model.ts';

export interface LoreGraphProps {
  readonly lore: DashboardLoreGraph | null;
  readonly snapshot: DashboardSnapshot;
  readonly mode: LoreViewMode;
  readonly search: string;
  readonly selectedUnitId?: string | null;
  readonly onSelectUnit: (unitId: string) => void;
  readonly onDrillDown: (parentId: string | null) => void;
}

const LORE_NODE_W = 244;
const LORE_NODE_H = 76;
const loreEdgeStyle: EdgeStyleConfig = { color: '#6e7681', marker: '#6e7681', strokeWidth: 1.5 };

interface LoreCardData extends Record<string, unknown> {
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string;
  readonly status: string;
  readonly surface: 'status' | 'neutral';
  readonly unitId: string | null;
  readonly communityId: string | null;
  readonly canDrillDown: boolean;
  readonly selected: boolean;
}

function LoreCardNode({ data }: NodeProps<Node<LoreCardData>>) {
  const interactive = data.canDrillDown || data.unitId !== null;
  const classes = [
    'rf-card',
    data.surface === 'neutral' ? 'rf-card-neutral' : '',
    !interactive ? 'rf-static' : '',
    data.selected ? 'rf-selected' : '',
  ].filter(Boolean).join(' ');
  return (
    <div className={classes} data-status={data.status}>
      <Handle type="target" position={Position.Left} />
      <div className="rf-node-body">
        <div className="rf-node-head"><strong className="rf-step-title">{data.title}</strong></div>
        <div className="rf-node-meta"><span className="rf-step-meta">{data.subtitle}</span></div>
        <div className="rf-node-detail">{data.detail}</div>
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const loreNodeTypes: NodeTypes = { loreCard: LoreCardNode };

export function LoreGraph({
  lore,
  snapshot,
  mode,
  search,
  selectedUnitId,
  onSelectUnit,
  onDrillDown,
}: LoreGraphProps) {
  const unitById = useMemo(() => new Map<string, DashboardUnit>(snapshot.units.map(u => [u.id, u])), [snapshot.units]);
  const model = useMemo(() => buildLoreModel(lore, snapshot, mode, search), [lore, snapshot, mode, search]);

  const scopeKey = lore?.parentId ?? 'root';
  const topologyKey = `${scopeKey}|${mode}|${model.items.map(item => item.id).join(',')}|${model.links.map(link => link.id).join(',')}`;
  const committed = useAsyncLayout(topologyKey, model, current =>
    layoutGraph(
      current.items.map(item => ({ id: item.id, width: LORE_NODE_W, height: LORE_NODE_H })),
      current.links,
    ),
  );

  const { nodes, edges } = useMemo(() => {
    const activeModel = committed.model;
    if (!activeModel) return { nodes: [], edges: [] };

    const computedNodes: Node<LoreCardData>[] = [];
    for (const item of activeModel.items) {
      const box = committed.layout.nodes.get(item.id);
      const freshUnit = item.kind === 'unit' && item.unitId ? unitById.get(item.unitId) : undefined;
      if (item.kind === 'unit' && !freshUnit) continue;
      const status = freshUnit ? freshUnit.status : item.status;
      const surface: 'status' | 'neutral' = item.kind === 'community' && status === 'done'
        ? 'neutral'
        : 'status';
      computedNodes.push({
        id: item.id,
        type: 'loreCard',
        position: box ? { x: box.x, y: box.y } : { x: 0, y: 0 },
        width: LORE_NODE_W,
        height: LORE_NODE_H,
        style: { width: LORE_NODE_W, height: LORE_NODE_H },
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        data: {
          title: item.title,
          subtitle: freshUnit ? `target: ${freshUnit.root}` : item.subtitle,
          detail: freshUnit
            ? (freshUnit.jitPending
              ? `JIT pending · ${freshUnit.status}`
              : `${freshUnit.taskDone}/${freshUnit.taskTotal} tasks · ${freshUnit.status}`)
            : item.detail,
          status,
          surface,
          unitId: item.unitId,
          communityId: item.communityId,
          canDrillDown: item.canDrillDown,
          selected: item.kind === 'unit' && item.unitId !== null && item.unitId === selectedUnitId,
        },
      });
    }
    const computedEdges: Edge[] = buildOrthogonalEdges(activeModel.links, committed.layout.routes, loreEdgeStyle);
    return { nodes: computedNodes, edges: computedEdges };
  }, [committed, unitById, selectedUnitId]);

  if (!lore) return <div className="empty-pane">No Lore SCIP index available for this run yet.</div>;

  return (
    <div className="lore-pane">
      {lore.scope.length > 0 ? (
        <nav className="lore-breadcrumbs" aria-label="Community hierarchy">
          <button type="button" className="chip" onClick={() => onDrillDown(null)}>Root</button>
          {lore.scope.map((crumb, index) => (
            <span key={crumb.id} className="lore-crumb-item">
              <span className="lore-crumb-sep">/</span>
              {index === lore.scope.length - 1 ? (
                <strong>{crumb.label}</strong>
              ) : (
                <button type="button" className="chip" onClick={() => onDrillDown(crumb.id)}>{crumb.label}</button>
              )}
            </span>
          ))}
        </nav>
      ) : null}
      {!model.items.length ? (
        <div className="empty-pane">No Lore communities match the filter.</div>
      ) : (
        <div className="lore-canvas">
          <GraphCanvas
            nodes={nodes}
            edges={edges}
            nodeTypes={loreNodeTypes}
            fitKey={committed.key}
            bounds={committed.layout.bounds}
            layoutError={committed.error}
            onNodeClick={node => {
              if (node.data.canDrillDown && typeof node.data.communityId === 'string') {
                onDrillDown(node.data.communityId);
                return;
              }
              if (typeof node.data.unitId === 'string') {
                onSelectUnit(node.data.unitId);
              }
            }}
          />
        </div>
      )}
    </div>
  );
}
