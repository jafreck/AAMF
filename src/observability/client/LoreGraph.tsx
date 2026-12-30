import { useMemo } from 'react';
import { Handle, Position, type Edge, type Node, type NodeProps, type NodeTypes } from '@xyflow/react';
import type { DashboardLoreGraph } from '../../contracts.ts';
import type { DashboardSnapshot, DashboardUnit } from '../model.ts';
import { buildOrthogonalEdges, GraphCanvas, useAsyncLayout, type EdgeStyleConfig } from './graph-shared.tsx';
import { layoutGraph } from './layout.ts';
import { buildArchitectureModel, type CoverageStatus } from './lore-model.ts';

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

interface UnitChipInfo {
  readonly id: string;
  readonly status: string;
  readonly jitPending: boolean;
}

interface CommunityCardData extends Record<string, unknown> {
  readonly communityId: string;
  readonly displayLabel: string;
  readonly statsText: string;
  readonly canDrillDown: boolean;
  readonly hasEntryPoint: boolean;
  readonly hasSplitFile: boolean;
  readonly inCycle: boolean;
  readonly coverage: CoverageStatus;
  readonly units: readonly UnitChipInfo[];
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

  const shownUnits = data.units.slice(0, 3);
  const extraUnits = data.units.length - shownUnits.length;

  return (
    <div className={classes}>
      <Handle type="target" position={Position.Left} />
      <div className="rf-community-head">
        <strong className="rf-step-title" title={data.displayLabel}>{data.displayLabel}</strong>
        <div className="rf-community-head-right">
          {data.hasEntryPoint ? <span className="lore-micro-badge lore-badge-entry">ENTRY</span> : null}
          {data.hasSplitFile ? <span className="lore-micro-badge lore-badge-split">SPLIT</span> : null}
          {data.inCycle ? <span className="lore-micro-badge lore-badge-cycle">CYCLE</span> : null}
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
        {shownUnits.length > 0 ? (
          <>
            {shownUnits.map(unit => (
              <button
                key={unit.id}
                type="button"
                className="lore-unit-chip"
                data-status={unit.status}
                title={unit.jitPending ? `${unit.id} (JIT pending)` : `${unit.id} (${unit.status})`}
                onClick={event => {
                  event.stopPropagation();
                  data.onSelectUnit(unit.id);
                }}
              >
                {unit.id}
              </button>
            ))}
            {extraUnits > 0 ? <span className="lore-unit-more">+{extraUnits}</span> : null}
          </>
        ) : (
          <span className={`lore-coverage-tag lore-coverage-${data.coverage}`}>
            {data.coverage === 'skipped' ? 'skipped' : 'unmapped'}
          </span>
        )}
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
  const model = useMemo(() => buildArchitectureModel(lore, snapshot, search), [lore, snapshot, search]);

  const scopeKey = lore?.parentId ?? 'root';
  const topologyKey = `${scopeKey}|arch|${model.items.map(item => item.id).join(',')}|${model.links.map(link => link.id).join(',')}`;
  const committed = useAsyncLayout(topologyKey, model, current =>
    layoutGraph(
      current.items.map(item => ({ id: item.id, width: LORE_NODE_W, height: LORE_NODE_H })),
      current.links,
    ),
  );

  const { nodes, edges } = useMemo(() => {
    const activeModel = committed.model;
    if (!activeModel) return { nodes: [], edges: [] };

    const computedNodes: Node<CommunityCardData>[] = activeModel.items.map(item => {
      const box = committed.layout.nodes.get(item.id);
      const units: UnitChipInfo[] = item.unitIds.map(unitId => {
        const u = unitById.get(unitId);
        return {
          id: unitId,
          status: u?.status ?? 'pending',
          jitPending: u?.jitPending ?? false,
        };
      });
      return {
        id: item.id,
        type: 'communityCard',
        position: box ? { x: box.x, y: box.y } : { x: 0, y: 0 },
        width: LORE_NODE_W,
        height: LORE_NODE_H,
        style: { width: LORE_NODE_W, height: LORE_NODE_H },
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        data: {
          communityId: item.communityId,
          displayLabel: item.displayLabel,
          statsText: `${item.fileCount} files · ${item.totalLines} lines · ${item.symbolCount} syms`,
          canDrillDown: item.canDrillDown,
          hasEntryPoint: item.hasEntryPoint,
          hasSplitFile: item.hasSplitFile,
          inCycle: item.inCycle,
          coverage: item.coverage,
          units,
          selected: selectedCommunityId === item.communityId,
          unitHighlighted: selectedUnitId !== null && selectedUnitId !== undefined && item.unitIds.includes(selectedUnitId),
          onDrillDown,
          onSelectUnit,
        },
      };
    });
    const computedEdges: Edge[] = buildOrthogonalEdges(activeModel.links, committed.layout.routes, loreEdgeStyle);
    return { nodes: computedNodes, edges: computedEdges };
  }, [committed, unitById, selectedCommunityId, selectedUnitId, onDrillDown, onSelectUnit]);

  if (!lore) return <div className="empty-pane">No Lore SCIP index available for this run yet.</div>;

  return (
    <div className="lore-pane">
      <div className="lore-header-bar">
        <nav className="lore-breadcrumbs-inline" aria-label="Community hierarchy">
          {lore.scope.length > 0 ? (
            <>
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
            </>
          ) : (
            <span className="lore-scope-root">Root scope</span>
          )}
        </nav>
        <div className="lore-header-meta tabular-nums">
          <span>{lore.totals.files} files · {lore.totals.lines} lines · {lore.totals.symbols} syms</span>
          <span className="lore-legend">
            <span className="lore-micro-badge lore-badge-entry">ENTRY</span>
            <span className="lore-micro-badge lore-badge-split">SPLIT</span>
            <span className="lore-micro-badge lore-badge-cycle">CYCLE</span>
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
