import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import {
  Background, Controls, Handle, MiniMap, Position, ReactFlow, ReactFlowProvider, useReactFlow,
  type Edge, type EdgeProps, type Node, type NodeProps,
} from '@xyflow/react';
import {
  loreIndexScene, loreIndexSignature, loreMappingScene, loreMappingSignature, rebindLoreIndex,
  type LoreFileNode, type LoreIndexScene, type LoreMappingScene, type LoreMode, type LoreModel,
  type LoreModuleFrame, type LoreUnitSummary, type PlacedLoreEdge, type PlacedMappingWire,
} from '../scene/lore.ts';
import { engine } from './engine.ts';
import type { GraphHandle, LoreLook } from './graph-types.ts';
import { clip, cubicPath, orthoPath } from './text.ts';

interface LoreModuleData extends Record<string, unknown> {
  mod: LoreModuleFrame;
  w: number;
  h: number;
  meta: string;
  selected: boolean;
  dim: boolean;
}

interface LoreFileData extends Record<string, unknown> {
  file: LoreFileNode;
  w: number;
  h: number;
  subtitle: string;
  badge: string;
  split: boolean;
  broken: boolean;
  selected: boolean;
  lin: boolean;
  dim: boolean;
}

interface LoreUnitData extends Record<string, unknown> {
  unit: LoreUnitSummary;
  w: number;
  h: number;
  meta: string;
  selected: boolean;
  dim: boolean;
}

interface LoreTaskData extends Record<string, unknown> {
  task: LoreUnitSummary['tasks'][number];
  w: number;
  h: number;
  selected: boolean;
  dim: boolean;
}

interface LoreEdgeData extends Record<string, unknown> {
  edge: PlacedLoreEdge['edge'];
  points: PlacedLoreEdge['points'];
  hot: boolean;
  fade: boolean;
}

interface MappingEdgeData extends Record<string, unknown> {
  wire: PlacedMappingWire;
  hot: boolean;
  fade: boolean;
}

type LoreModNode = Node<LoreModuleData, 'loreModule'>;
type LoreFileFlowNode = Node<LoreFileData, 'loreFile'>;
type LoreUnitFlowNode = Node<LoreUnitData, 'loreUnit'>;
type LoreTaskFlowNode = Node<LoreTaskData, 'loreTask'>;
type LoreGraphNode = LoreModNode | LoreFileFlowNode | LoreUnitFlowNode | LoreTaskFlowNode;
type LoreIndexEdge = Edge<LoreEdgeData, 'loreWire'>;
type LoreMappingEdge = Edge<MappingEdgeData, 'mappingWire'>;
type LoreGraphEdge = LoreIndexEdge | LoreMappingEdge;

function HiddenHandles() {
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} className="rf-handle" />
      <Handle type="source" position={Position.Right} isConnectable={false} className="rf-handle" />
    </>
  );
}

function LoreModuleCard({ data }: NodeProps<LoreModNode>) {
  const m = data.mod;
  const cls = `rf-lore-mod${m.inCycle ? ' cycle' : ''}${data.selected ? ' sel' : ''}${data.dim ? ' dim' : ''}`;
  return (
    <div className={cls} style={{ width: data.w, height: data.h }} title={`${m.label} · ${data.meta}`}>
      <div className="rf-lore-mod-head">
        <span className="rf-title">{clip(m.label, 18)}</span>
        <span className="rf-sub">{data.meta}</span>
      </div>
    </div>
  );
}

function LoreFileCard({ data }: NodeProps<LoreFileFlowNode>) {
  const f = data.file;
  const cls = `rf-lore-file${f.inCycle ? ' cycle' : ''}${f.entryPoint ? ' entry' : ''}${data.split ? ' split' : ''}${data.broken ? ' broken' : ''}${data.selected ? ' sel' : ''}${data.lin ? ' lin' : ''}${data.dim ? ' dim' : ''}`;
  return (
    <div className={cls} style={{ width: data.w, height: data.h }} title={f.file}>
      <HiddenHandles />
      <span className="rf-bar" />
      <div className="rf-step-body">
        <div className="rf-step-title">{clip(f.label, 22)}</div>
        <div className="rf-row rf-foot">
          <span className="rf-sub">{clip(data.subtitle, 20)}</span>
          {data.badge ? <span className="rf-sub">{clip(data.badge, 16)}</span> : null}
        </div>
      </div>
    </div>
  );
}

function LoreUnitCard({ data }: NodeProps<LoreUnitFlowNode>) {
  const u = data.unit;
  const state = u.published || u.retained ? 'done' : 'ready';
  const cls = `rf-frame s-${state}${data.selected ? ' sel' : ''}${data.dim ? ' dim' : ''}`;
  return (
    <div className={cls} style={{ width: data.w, height: data.h }} title={`Unit ${u.id} · ${u.root} · ${data.meta}`}>
      <HiddenHandles />
      <span className="rf-bar rf-bar-group" />
      <div className="rf-frame-body">
        <div className="rf-title">{clip(u.id, 22)}</div>
        <div className="rf-sub">{clip(u.root, 26)}</div>
        <div className="rf-sub rf-right">{data.meta}</div>
      </div>
    </div>
  );
}

function LoreTaskCard({ data }: NodeProps<LoreTaskFlowNode>) {
  const t = data.task;
  const cls = `rf-step s-${t.accepted ? 'done' : 'ready'}${data.selected ? ' sel' : ''}${data.dim ? ' dim' : ''}`;
  return (
    <div className={cls} style={{ width: data.w, height: data.h }} title={`${t.id} · ${t.paths.join(', ')}`}>
      <HiddenHandles />
      <span className="rf-bar" />
      <div className="rf-step-body">
        <div className="rf-step-title">{clip(t.id, 22)}</div>
        <div className="rf-sub">{clip(t.paths[0] ?? '', 28)}</div>
      </div>
    </div>
  );
}

function LoreWireEdge({ data }: EdgeProps<LoreIndexEdge>) {
  if (!data) return null;
  const { edge } = data;
  const d = orthoPath(data.points);
  if (!d) return null;
  const onlyType = edge.kinds.length === 1 && edge.kinds[0] === 'type';
  const marker = edge.broken ? 'lore-arrow-break' : edge.cycle ? 'lore-arrow-cycle' : 'lore-arrow';
  const cls = `lw${onlyType ? ' type' : ''}${edge.cycle ? ' cycle' : ''}${edge.broken ? ' broken' : ''}${data.hot ? ' hot' : ''}${data.fade ? ' fade' : ''}`;
  const names = edge.seams.slice(0, 6).map(seam => `${seam.kind} ${seam.name}`).join(', ');
  return (
    <path className={cls} d={d} markerEnd={`url(#${marker})`}>
      <title>{`${edge.fromFile} → ${edge.toFile}: ${names}${edge.seams.length > 6 ? ` +${edge.seams.length - 6}` : ''}`}</title>
    </path>
  );
}

function MappingWireEdge({ data }: EdgeProps<LoreMappingEdge>) {
  if (!data) return null;
  const { wire } = data;
  const d = cubicPath(wire.points);
  if (!d) return null;
  const cls = `mw mw-${wire.kind}${data.hot ? ' hot' : ''}${data.fade ? ' fade' : ''}`;
  return (
    <path className={cls} d={d} markerEnd={wire.kind === 'seam-break' ? 'url(#lore-arrow-break)' : undefined}>
      {wire.label ? <title>{wire.label}</title> : null}
    </path>
  );
}

const nodeTypes = {
  loreModule: LoreModuleCard,
  loreFile: LoreFileCard,
  loreUnit: LoreUnitCard,
  loreTask: LoreTaskCard,
};
const edgeTypes = {
  loreWire: LoreWireEdge,
  mappingWire: MappingWireEdge,
};

interface LoreGraphInnerProps {
  model: LoreModel | null;
  mode: LoreMode;
  showTasks: boolean;
  look: LoreLook;
  emptyMessage: string | null;
  loading: boolean;
  hidden: boolean;
  onPick: (id: string) => void;
  onClear: () => void;
  focus: { center?: string; all?: boolean };
  onFocusHandled: () => void;
  ref?: Ref<GraphHandle>;
}

function LoreGraphInner({
  model, mode, showTasks, look, emptyMessage, loading, hidden, onPick, onClear, focus, onFocusHandled, ref,
}: LoreGraphInnerProps) {
  const flowApi = useReactFlow<LoreGraphNode, LoreGraphEdge>();
  const [indexScene, setIndexScene] = useState<LoreIndexScene | null>(null);
  const [mappingScene, setMappingScene] = useState<LoreMappingScene | null>(null);
  const [status, setStatus] = useState<{ kind: 'idle' | 'busy' | 'error'; message: string }>({ kind: 'idle', message: '' });
  const layoutRef = useRef<ReturnType<typeof engine> | null>(null);
  const indexCacheRef = useRef<{ key: string; scene: LoreIndexScene } | null>(null);
  const tokenRef = useRef(0);
  const fittedKeyRef = useRef('');

  const fitKey = useMemo(() => {
    if (!model) return '';
    return mode === 'mapping' ? loreMappingSignature(model, showTasks) : loreIndexSignature(model);
  }, [model, mode, showTasks]);

  useEffect(() => {
    if (hidden || !model || emptyMessage) return;
    if (mode === 'mapping') {
      setMappingScene(loreMappingScene(model, showTasks));
      setStatus({ kind: 'idle', message: '' });
      return;
    }
    const key = loreIndexSignature(model);
    if (indexCacheRef.current?.key === key) {
      const rebound = rebindLoreIndex(indexCacheRef.current.scene, model);
      indexCacheRef.current = { key, scene: rebound };
      setIndexScene(rebound);
      setStatus({ kind: 'idle', message: '' });
      return;
    }
    const mine = ++tokenRef.current;
    setStatus({ kind: 'busy', message: 'Laying out Lore graph…' });
    const layout = (layoutRef.current ??= engine());
    Promise.resolve().then(() => loreIndexScene(model, layout)).then(next => {
      if (mine !== tokenRef.current) return;
      indexCacheRef.current = { key, scene: next };
      setIndexScene(next);
      setStatus({ kind: 'idle', message: '' });
    }, (error: unknown) => {
      if (mine !== tokenRef.current) return;
      setStatus({ kind: 'error', message: `The Lore graph could not be laid out: ${error instanceof Error ? error.message : String(error)}` });
    });
  }, [hidden, model, mode, showTasks, emptyMessage]);

  const { nodes, edges } = useMemo(() => {
    if (!model || emptyMessage) return { nodes: [] as LoreGraphNode[], edges: [] as LoreGraphEdge[] };
    const selected = look.selected;
    if (mode === 'index' && indexScene) {
      const selectedFiles = new Set<string>();
      const neighbors = new Set<string>();
      if (selected) {
        if (selected.startsWith('lore:mod:')) {
          const mod = model.modules.find(item => item.id === selected);
          for (const file of mod?.files ?? []) selectedFiles.add(`lore:file:${file}`);
        } else if (selected.startsWith('lore:file:')) {
          selectedFiles.add(selected);
        }
        for (const edge of model.edges) {
          if (selectedFiles.has(edge.from)) neighbors.add(edge.to);
          if (selectedFiles.has(edge.to)) neighbors.add(edge.from);
        }
      }
      const nextNodes: LoreGraphNode[] = [];
      for (const placed of indexScene.modules) {
        const m = placed.module;
        const members = indexScene.files.filter(item => item.file.moduleId === m.moduleId);
        const dim = members.length > 0 && members.every(item => look.dimFile(item.file));
        const meta = [
          `${m.files.length} file${m.files.length === 1 ? '' : 's'}`,
          m.totalLines ? `${m.totalLines}L` : null,
          m.inCycle ? 'cycle' : null,
        ].filter(Boolean).join(' · ');
        nextNodes.push({
          id: m.id,
          type: 'loreModule',
          position: { x: placed.x, y: placed.y },
          width: placed.w,
          height: placed.h,
          draggable: false,
          zIndex: 0,
          data: { mod: m, w: placed.w, h: placed.h, meta, selected: selected === m.id, dim },
        });
      }
      for (const placed of indexScene.files) {
        const f = placed.file;
        const isSel = selected === f.id;
        const isLin = (selectedFiles.has(f.id) && !isSel) || neighbors.has(f.id);
        const fade = selected !== null && !isSel && !isLin;
        const unitBadge = f.unitIds.length > 1 ? `${f.unitIds.length} units` : f.unitId;
        const badge = [f.entryPoint ? 'entry' : null, f.unresolved ? `?${f.unresolved}` : null, unitBadge].filter(Boolean).join(' · ');
        const meta = `${f.lines}L · ${f.declarations} decl`;
        nextNodes.push({
          id: f.id,
          type: 'loreFile',
          position: { x: placed.x, y: placed.y },
          width: placed.w,
          height: placed.h,
          draggable: false,
          zIndex: 3,
          data: {
            file: f,
            w: placed.w,
            h: placed.h,
            subtitle: f.dir || meta,
            badge: badge || meta,
            split: false,
            broken: false,
            selected: isSel,
            lin: isLin,
            dim: look.dimFile(f) || fade,
          },
        });
      }
      const present = new Set(nextNodes.map(node => node.id));
      const nextEdges: LoreGraphEdge[] = [];
      for (const placed of indexScene.edges) {
        const { edge } = placed;
        if (!look.edgeVisible(edge.kinds, edge.cycle, edge.broken)) continue;
        if (!present.has(edge.from) || !present.has(edge.to)) continue;
        const hasSel = selectedFiles.size > 0;
        const hot = hasSel && (selectedFiles.has(edge.from) || selectedFiles.has(edge.to));
        nextEdges.push({
          id: edge.id,
          type: 'loreWire',
          source: edge.from,
          target: edge.to,
          zIndex: hot ? 4 : 2,
          data: { edge, points: placed.points, hot, fade: hasSel && !hot },
        });
      }
      return { nodes: nextNodes, edges: nextEdges };
    }
    if (mode === 'mapping' && mappingScene) {
      const linkedNodes = new Set<string>();
      const linkedWires = new Set<string>();
      if (selected) {
        linkedNodes.add(selected);
        if (selected.startsWith('lore:mod:')) {
          const mod = mappingScene.modules.find(item => item.module.id === selected);
          const modFiles = new Set((mod?.module.files ?? []).map(file => `lore:file:${file}`));
          for (const id of modFiles) linkedNodes.add(id);
          for (const wire of mappingScene.wires) {
            if (modFiles.has(wire.from)) {
              linkedWires.add(wire.id);
              linkedNodes.add(wire.to);
            }
          }
          for (const wire of mappingScene.wires) {
            if (wire.kind === 'task' && linkedNodes.has(wire.from)) {
              linkedWires.add(wire.id);
              linkedNodes.add(wire.to);
            }
          }
        } else if (selected.startsWith('task:')) {
          const parentUnit = mappingScene.tasks.find(t => t.task.nodeId === selected)?.unitId;
          if (parentUnit) {
            const unitNode = `unit:${parentUnit}`;
            linkedNodes.add(unitNode);
            for (const wire of mappingScene.wires) {
              if (wire.kind === 'task' && wire.to === selected) linkedWires.add(wire.id);
              else if (wire.to === unitNode && wire.kind !== 'seam-break') {
                linkedWires.add(wire.id);
                linkedNodes.add(wire.from);
              }
            }
          }
        } else {
          for (const wire of mappingScene.wires) {
            if (wire.from === selected || wire.to === selected) {
              linkedWires.add(wire.id);
              linkedNodes.add(wire.from);
              linkedNodes.add(wire.to);
            }
          }
        }
      }
      const nextNodes: LoreGraphNode[] = [];
      for (const placed of mappingScene.modules) {
        const m = placed.module;
        const members = mappingScene.sources.filter(item => item.file.moduleId === m.moduleId);
        const dim = members.length > 0 && members.every(item => look.dimFile(item.file));
        const fade = selected !== null && selected !== m.id && !members.some(item => linkedNodes.has(item.file.id));
        nextNodes.push({
          id: m.id,
          type: 'loreModule',
          position: { x: placed.x, y: placed.y },
          width: placed.w,
          height: placed.h,
          draggable: false,
          zIndex: 0,
          data: { mod: m, w: placed.w, h: placed.h, meta: `${m.files.length} files`, selected: selected === m.id, dim: dim || fade },
        });
      }
      for (const placed of mappingScene.sources) {
        const { file, mapping } = placed;
        const split = mapping.ownerships.length > 0 || mapping.unitIds.length > 1;
        const note = split ? (mapping.unitIds.length > 1 ? `${mapping.unitIds.length} units` : 'symbol ownership') : mapping.mappedPath ?? file.unitId ?? 'unmapped';
        const fade = selected !== null && !linkedNodes.has(file.id);
        nextNodes.push({
          id: file.id,
          type: 'loreFile',
          position: { x: placed.x, y: placed.y },
          width: placed.w,
          height: placed.h,
          draggable: false,
          zIndex: 3,
          data: {
            file,
            w: placed.w,
            h: placed.h,
            subtitle: note,
            badge: '',
            split,
            broken: mapping.brokenSeams > 0,
            selected: selected === file.id,
            lin: false,
            dim: look.dimFile(file) || fade,
          },
        });
      }
      for (const placed of mappingScene.units) {
        const { unit } = placed;
        const fade = selected !== null && !linkedNodes.has(unit.nodeId);
        const meta = `${unit.sources.length} src · ${unit.tasks.length} task${unit.tasks.length === 1 ? '' : 's'}${unit.brokenCount ? ` · ⚠${unit.brokenCount}` : ''}`;
        nextNodes.push({
          id: unit.nodeId,
          type: 'loreUnit',
          position: { x: placed.x, y: placed.y },
          width: placed.w,
          height: placed.h,
          draggable: false,
          zIndex: 3,
          data: { unit, w: placed.w, h: placed.h, meta, selected: selected === unit.nodeId, dim: look.dimUnit(unit.id) || fade },
        });
      }
      for (const placed of mappingScene.tasks) {
        const { task, unitId } = placed;
        const fade = selected !== null && !linkedNodes.has(task.nodeId);
        nextNodes.push({
          id: task.nodeId,
          type: 'loreTask',
          position: { x: placed.x, y: placed.y },
          width: placed.w,
          height: placed.h,
          draggable: false,
          zIndex: 3,
          data: { task, w: placed.w, h: placed.h, selected: selected === task.nodeId, dim: look.dimTask(task, unitId) || fade },
        });
      }
      const present = new Set(nextNodes.map(node => node.id));
      const nextEdges: LoreGraphEdge[] = [];
      for (const wire of mappingScene.wires) {
        if (!look.mappingWireVisible(wire.kind)) continue;
        if (!present.has(wire.from) || !present.has(wire.to)) continue;
        const hot = selected !== null && linkedWires.has(wire.id);
        nextEdges.push({
          id: wire.id,
          type: 'mappingWire',
          source: wire.from,
          target: wire.to,
          zIndex: hot ? 4 : 2,
          data: { wire, hot, fade: selected !== null && !hot },
        });
      }
      return { nodes: nextNodes, edges: nextEdges };
    }
    return { nodes: [] as LoreGraphNode[], edges: [] as LoreGraphEdge[] };
  }, [model, emptyMessage, mode, indexScene, mappingScene, look]);

  function fitAll() {
    void flowApi.fitView({ padding: 0.08, maxZoom: 1.5 });
  }

  function centerId(id: string) {
    const active = nodes.find(node => node.id === id);
    if (!active) return;
    void flowApi.setCenter(active.position.x + (active.width ?? 0) / 2, active.position.y + (active.height ?? 0) / 2, { zoom: Math.max(flowApi.getZoom(), 0.9) });
  }

  useEffect(() => {
    if (hidden || !nodes.length) return;
    if (fitKey && fittedKeyRef.current !== fitKey) {
      fittedKeyRef.current = fitKey;
      fitAll();
      onFocusHandled();
      return;
    }
    if (focus.center) {
      centerId(focus.center);
      onFocusHandled();
    } else if (focus.all) {
      fitAll();
      onFocusHandled();
    }
  }, [hidden, fitKey, nodes.length, focus]);

  useImperativeHandle(ref, () => ({
    fit: () => { fitAll(); },
    center: id => { centerId(id); },
    zoom: factor => {
      if (factor >= 1) void flowApi.zoomIn();
      else void flowApi.zoomOut();
    },
    reset: () => { fittedKeyRef.current = ''; },
  }), [flowApi, nodes]);

  const noticeText = emptyMessage ?? (loading ? 'Laying out Lore graph…' : status.message);
  const noticeClass = emptyMessage ? 'notice shown' : status.kind === 'error' ? 'notice error' : (loading || status.kind === 'busy') ? 'notice busy' : 'notice';

  return (
    <div className="graph lore-graph rf-wrap" hidden={hidden} role="region" aria-label="Lore source graph">
      <svg className="rf-defs" aria-hidden="true">
        <defs>
          <marker id="lore-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">
            <path d="M0 0L8 4L0 8z" className="ah" />
          </marker>
          <marker id="lore-arrow-cycle" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">
            <path d="M0 0L8 4L0 8z" className="ah-cycle" />
          </marker>
          <marker id="lore-arrow-break" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">
            <path d="M0 0L8 4L0 8z" className="ah-break" />
          </marker>
        </defs>
      </svg>
      <ReactFlow<LoreGraphNode, LoreGraphEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        onlyRenderVisibleElements
        minZoom={0.05}
        maxZoom={2.5}
        onNodeClick={(_event, node) => { onPick(node.id); }}
        onPaneClick={onClear}
      >
        <Background gap={24} size={1} />
        <Controls showInteractive={false} />
        <MiniMap<LoreGraphNode>
          pannable
          zoomable
          nodeColor={node => {
            if (node.type === 'loreModule') return node.data.mod.inCycle ? 'var(--interrupted)' : 'var(--ready)';
            if (node.type === 'loreFile') return node.data.file.inCycle || node.data.split ? 'var(--interrupted)' : node.data.file.entryPoint ? 'var(--running)' : 'var(--ready)';
            if (node.type === 'loreUnit') return node.data.unit.published || node.data.unit.retained ? 'var(--done)' : 'var(--accent)';
            return 'var(--accent)';
          }}
        />
      </ReactFlow>
      {noticeText ? <div className={noticeClass} role="status">{noticeText}</div> : null}
    </div>
  );
}

export function LoreGraph(props: LoreGraphInnerProps) {
  return (
    <ReactFlowProvider>
      <LoreGraphInner {...props} />
    </ReactFlowProvider>
  );
}
