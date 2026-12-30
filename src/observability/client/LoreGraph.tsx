import { useMemo } from 'react';
import { Handle, Position, type Edge, type Node, type NodeProps, type NodeTypes } from '@xyflow/react';
import type { ClusterGraph } from '../../contracts.ts';
import type { DashboardSnapshot, DashboardUnit } from '../model.ts';
import { buildOrthogonalEdges, GraphCanvas, useAsyncLayout, type EdgeStyleConfig } from './graph-shared.tsx';
import { layoutGraph } from './layout.ts';
import { buildLoreModel, type LoreViewMode } from './lore-model.ts';

export interface LoreGraphProps {
  readonly lore: ClusterGraph | null;
  readonly snapshot: DashboardSnapshot;
  readonly mode: LoreViewMode;
  readonly search: string;
  readonly selectedUnitId?: string | null;
  readonly canDrillDown: boolean;
  readonly onDrillDown: (clusterPath: readonly string[]) => void;
  readonly onSelectUnit: (unitId: string) => void;
}

const LORE_NODE_W = 248;
const LORE_NODE_H = 78;
const loreEdgeStyle: EdgeStyleConfig = { color: '#6e7681', marker: '#6e7681', strokeWidth: 1.5 };

interface LoreCardData extends Record<string, unknown> {
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string;
  readonly status: string;
  readonly surface: 'status' | 'neutral';
  readonly unitId: string | null;
  readonly drillClusterId: string | null;
  readonly selected: boolean;
}

function LoreCardNode({ data }: NodeProps<Node<LoreCardData>>) {
  const interactive = data.unitId !== null || data.drillClusterId !== null;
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
  canDrillDown,
  onDrillDown,
  onSelectUnit,
}: LoreGraphProps) {
  const unitById = useMemo(() => new Map<string, DashboardUnit>(snapshot.units.map(u => [u.id, u])), [snapshot.units]);
  const model = useMemo(
    () => buildLoreModel(lore, snapshot, mode, search, canDrillDown),
    [lore, snapshot, mode, search, canDrillDown],
  );

  const scopeKey = lore?.scope.map(step => step.id).join('/') ?? '';
  const topologyKey = `${mode}|${scopeKey}|${model.items.map(item => item.id).join(',')}|${model.links.map(link => link.id).join(',')}`;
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
      const surface: 'status' | 'neutral' = item.kind === 'source' || (item.kind === 'cluster' && status === 'done')
        ? 'neutral'
        : 'status';
      const detail = freshUnit
        ? (freshUnit.taskTotal > 0
            ? `${freshUnit.taskDone}/${freshUnit.taskTotal} tasks · ${freshUnit.status}`
            : `${freshUnit.sourceCount} files · JIT pending`)
        : item.detail;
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
          detail,
          status,
          surface,
          unitId: item.unitId,
          drillClusterId: canDrillDown ? item.drillClusterId : null,
          selected: item.kind === 'unit' && item.unitId !== null && item.unitId === selectedUnitId,
        },
      });
    }
    const computedEdges: Edge[] = buildOrthogonalEdges(activeModel.links, committed.layout.routes, loreEdgeStyle);
    return { nodes: computedNodes, edges: computedEdges };
  }, [committed, unitById, selectedUnitId, canDrillDown]);

  if (!lore) return <div className="empty-pane">No Lore SCIP index available for this run yet.</div>;

  const currentScopeIds = lore.scope.map(step => step.id);

  return (
    <div className="lore-pane">
      <div className="lore-breadcrumb">
        <button type="button" onClick={() => onDrillDown([])}>All</button>
        {lore.scope.map((step, idx) => (
          <span key={`${step.id}-${idx}`}>
            {' / '}
            <button type="button" onClick={() => onDrillDown(currentScopeIds.slice(0, idx + 1))}>
              {step.label}
            </button>
          </span>
        ))}
        <span>
          {' · '}
          {lore.totalSymbols > 0 ? `${lore.totalSymbols} syms · ` : ''}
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
            nodeTypes={loreNodeTypes}
            fitKey={committed.key}
            bounds={committed.layout.bounds}
            layoutError={committed.error}
            onNodeClick={node => {
              const drillClusterId = node.data.drillClusterId;
              if (typeof drillClusterId === 'string' && canDrillDown) {
                onDrillDown([...currentScopeIds, drillClusterId]);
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
