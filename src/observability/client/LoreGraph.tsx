import { useMemo } from 'react';
import { Handle, Position, type Edge, type Node, type NodeProps, type NodeTypes } from '@xyflow/react';
import type { DashboardLoreGraph } from '../../contracts.ts';
import type { DashboardSnapshot, DashboardUnit } from '../model.ts';
import { buildOrthogonalEdges, GraphCanvas, useAsyncLayout, type EdgeStyleConfig } from './graph-shared.tsx';
import { layoutGraph } from './layout.ts';
import { buildArchitectureModel, type CoverageStatus } from './lore-model.ts';
import { CommunityFlags, CommunityUnitChips, formatCommunityStats, LoreBreadcrumbs } from './lore-shared.tsx';

export interface LoreGraphProps {
  readonly lore: DashboardLoreGraph | null;
  readonly snapshot: DashboardSnapshot;
  readonly search: string;
  readonly selectedCommunityId?: string | null;
  readonly selectedUnitId?: string | null;
  readonly onSelectCommunity: (communityId: string) => void;
  readonly onSelectUnit: (unitId: string) => void;
  readonly onDrillDown: (parentId: string | null) => void;
}

const LORE_NODE_W = 268;
const LORE_NODE_H = 98;
const loreEdgeStyle: EdgeStyleConfig = { color: '#6e7681', marker: '#6e7681', strokeWidth: 1.5 };

interface CommunityCardData extends Record<string, unknown> {
  readonly communityId: string;
  readonly displayLabel: string;
  readonly statsText: string;
  readonly canDrillDown: boolean;
  readonly hasEntryPoint: boolean;
  readonly hasSplitFile: boolean;
  readonly inCycle: boolean;
  readonly coverage: CoverageStatus;
  readonly unitIds: readonly string[];
  readonly unitById: ReadonlyMap<string, DashboardUnit>;
  readonly selected: boolean;
  readonly unitHighlighted: boolean;
  readonly onDrillDown: (communityId: string) => void;
  readonly onSelectUnit: (unitId: string) => void;
}

function CommunityCardNode({ data }: NodeProps<Node<CommunityCardData>>) {
  const classes = [
    'rf-community-card',
    data.inCycle ? 'rf-community-cycle' : '',
    data.selected ? 'rf-selected' : '',
    !data.selected && data.unitHighlighted ? 'rf-community-unit-match' : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={classes}>
      <Handle type="target" position={Position.Left} />
      <div className="rf-community-head">
        <strong className="rf-step-title" title={data.displayLabel}>{data.displayLabel}</strong>
        <div className="rf-community-head-right">
          <CommunityFlags
            hasEntryPoint={data.hasEntryPoint}
            hasSplitFile={data.hasSplitFile}
            inCycle={data.inCycle}
          />
          {data.canDrillDown ? (
            <button
              type="button"
              className="lore-drill-btn"
              title="Drill into child communities"
              aria-label={`Drill into ${data.displayLabel}`}
              onClick={event => {
                event.stopPropagation();
                data.onDrillDown(data.communityId);
              }}
            >
              ▸
            </button>
          ) : null}
        </div>
      </div>
      <div className="rf-community-stats tabular-nums">{data.statsText}</div>
      <div className="rf-community-footer">
        <CommunityUnitChips
          unitIds={data.unitIds}
          unitById={data.unitById}
          coverage={data.coverage}
          maxVisible={3}
          onSelectUnit={data.onSelectUnit}
        />
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const loreNodeTypes: NodeTypes = { communityCard: CommunityCardNode };

export function LoreGraph({
  lore,
  snapshot,
  search,
  selectedCommunityId,
  selectedUnitId,
  onSelectCommunity,
  onSelectUnit,
  onDrillDown,
}: LoreGraphProps) {
  const unitById = useMemo(() => new Map<string, DashboardUnit>(snapshot.units.map(u => [u.id, u])), [snapshot.units]);
  const model = useMemo(() => buildArchitectureModel(lore, search), [lore, search]);

  const scopeKey = lore?.parentId ?? 'root';
  const topologyKey = `${scopeKey}|arch|${model.items.map(entry => entry.node.id).join(',')}|${model.links.map(link => link.id).join(',')}`;
  const committed = useAsyncLayout(topologyKey, model, current =>
    layoutGraph(
      current.items.map(entry => ({ id: `comm:${entry.node.id}`, width: LORE_NODE_W, height: LORE_NODE_H })),
      current.links,
    ),
  );

  const { nodes, edges } = useMemo(() => {
    const activeItems = committed.key === topologyKey ? model.items : committed.model?.items;
    const activeLinks = committed.key === topologyKey ? model.links : committed.model?.links;
    if (!activeItems || !activeLinks) return { nodes: [], edges: [] };

    const computedNodes: Node<CommunityCardData>[] = activeItems.map(entry => {
      const { node } = entry;
      const nodeId = `comm:${node.id}`;
      const box = committed.layout.nodes.get(nodeId);
      return {
        id: nodeId,
        type: 'communityCard',
        position: box ? { x: box.x, y: box.y } : { x: 0, y: 0 },
        width: LORE_NODE_W,
        height: LORE_NODE_H,
        style: { width: LORE_NODE_W, height: LORE_NODE_H },
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        data: {
          communityId: node.id,
          displayLabel: entry.displayLabel,
          statsText: formatCommunityStats(node.fileCount, node.totalLines, node.symbolCount),
          canDrillDown: node.canDrillDown,
          hasEntryPoint: node.hasEntryPoint,
          hasSplitFile: node.hasSplitFile,
          inCycle: entry.inCycle,
          coverage: entry.coverage,
          unitIds: node.unitIds,
          unitById,
          selected: selectedCommunityId === node.id,
          unitHighlighted: selectedUnitId !== null && selectedUnitId !== undefined && node.unitIds.includes(selectedUnitId),
          onDrillDown,
          onSelectUnit,
        },
      };
    });
    const computedEdges: Edge[] = buildOrthogonalEdges(activeLinks, committed.layout.routes, loreEdgeStyle);
    return { nodes: computedNodes, edges: computedEdges };
  }, [committed, topologyKey, model, unitById, selectedCommunityId, selectedUnitId, onDrillDown, onSelectUnit]);

  if (!lore) return <div className="empty-pane">No Lore SCIP index available for this run yet.</div>;

  return (
    <div className="lore-pane">
      <div className="lore-header-bar">
        <LoreBreadcrumbs scope={lore.scope} onDrillDown={onDrillDown} />
        <div className="lore-header-meta tabular-nums">
          <span>{formatCommunityStats(lore.totals.files, lore.totals.lines, lore.totals.symbols)}</span>
          <span className="lore-legend">
            <CommunityFlags hasEntryPoint hasSplitFile inCycle />
            <span className="lore-legend-hint">Click to inspect · ▸ or double-click to drill</span>
          </span>
        </div>
      </div>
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
              if (typeof node.data.communityId === 'string') {
                onSelectCommunity(node.data.communityId);
              }
            }}
            onNodeDoubleClick={node => {
              if (node.data.canDrillDown && typeof node.data.communityId === 'string') {
                onDrillDown(node.data.communityId);
              }
            }}
          />
        </div>
      )}
    </div>
  );
}
