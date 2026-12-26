import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import {
  Background, Controls, Handle, MiniMap, Position, ReactFlow, ReactFlowProvider, useReactFlow,
  type Edge, type EdgeProps, type Node, type NodeProps,
} from '@xyflow/react';
import type { FlowGroup, FlowNode } from '../model.ts';
import { duration, money, plural, tone } from '../scene/format.ts';
import type { Point } from '../scene/layout.ts';
import { lineage, markGroup, markNode, markRoute, type Mark } from '../scene/lineage.ts';
import { empty, rebind, scene as layoutScene, signature, size, type Scene } from '../scene/scene.ts';
import { running, summarizeSteps, wall, type Ctx } from './context.ts';
import { engine } from './engine.ts';
import type { GraphHandle, Look } from './graph-types.ts';
import { clip, orthoPath } from './text.ts';

const maxDots = 8;

interface LotData extends Record<string, unknown> {
  w: number;
  h: number;
  count: number;
  inner: boolean;
  fade: boolean;
}

interface FrameData extends Record<string, unknown> {
  group: FlowGroup;
  w: number;
  h: number;
  open: boolean;
  mark: Mark;
  dim: boolean;
  toggles: boolean;
  meta: string;
  onToggle(id: string): void;
}

interface StepData extends Record<string, unknown> {
  node: FlowNode;
  w: number;
  h: number;
  mark: Mark;
  dim: boolean;
  meta: string;
  stepSummary: string;
  dots: { tone: ReturnType<typeof tone>; det: boolean }[];
  overflow: number;
}

interface WireData extends Record<string, unknown> {
  points: readonly Point[];
  inner: boolean;
  done: boolean;
  mark: Mark | 'hot';
}

type LotFlowNode = Node<LotData, 'lot'>;
type FrameFlowNode = Node<FrameData, 'frame'>;
type StepFlowNode = Node<StepData, 'step'>;
type FlowGraphNode = LotFlowNode | FrameFlowNode | StepFlowNode;
type FlowGraphEdge = Edge<WireData, 'wire'>;

function HiddenHandles() {
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} className="rf-handle" />
      <Handle type="source" position={Position.Right} isConnectable={false} className="rf-handle" />
    </>
  );
}

function statsText(ctx: Ctx, item: { usage: { cost: { total: number | null } }; state: string; started: number | null; ended: number | null }) {
  const span = wall(ctx, item);
  return [span === null ? null : duration(span), item.usage.cost.total === null ? null : money(item.usage.cost.total)].filter(Boolean).join(' · ');
}

function LotCard({ data }: NodeProps<LotFlowNode>) {
  return (
    <div
      className={`rf-lot${data.fade ? ' fade' : ''}`}
      style={{ width: data.w, height: data.h }}
      title={`${data.count} ${data.inner ? 'steps' : 'groups'} with the same prerequisites and dependents`}
    >
      <span className="rf-lot-title">{`${data.count} siblings`}</span>
    </div>
  );
}

function FrameCard({ data }: NodeProps<FrameFlowNode>) {
  const g = data.group;
  const pct = g.total ? Math.round((100 * g.done) / g.total) : g.state === 'done' ? 100 : 0;
  const cls = `rf-frame s-${g.state}${data.open ? ' open' : ''}${data.mark ? ` ${data.mark}` : ''}${data.dim ? ' dim' : ''}`;
  const retries = g.retries ? ` · ↻${g.retries}` : '';
  const summary = `${g.label} · ${g.state} · ${g.done}/${g.total} done · ${plural(g.attempts.length, 'attempt')}, ${plural(g.retries, 'retry', 'retries')}`;
  return (
    <div className={cls} style={{ width: data.w, height: data.h }} title={summary}>
      <HiddenHandles />
      {!data.open ? <span className="rf-bar rf-bar-group" /> : null}
      {data.open ? (
        <div className="rf-frame-head" style={{ height: size.head }}>
          <span className="rf-title">{clip(g.label, 40)}</span>
          <span className="rf-sub">{`${g.done}/${g.total}${retries}${data.meta ? ` · ${data.meta}` : ''}`}</span>
          {data.toggles && g.total > 0 ? (
            <button
              className="rf-toggle nodrag nopan"
              aria-label={`Collapse ${g.label}`}
              onClick={event => {
                event.stopPropagation();
                data.onToggle(g.id);
              }}
            >
              ▾
            </button>
          ) : null}
          <div className="rf-progress rf-progress-open"><i style={{ width: `${pct}%` }} /></div>
        </div>
      ) : (
        <div className="rf-frame-body">
          <div className="rf-row">
            <span className="rf-title">{clip(g.label, 22)}</span>
            <span className="rf-state">{g.state}</span>
            {data.toggles && g.total > 0 ? (
              <button
                className="rf-toggle nodrag nopan"
                aria-label={`Expand ${g.label}`}
                onClick={event => {
                  event.stopPropagation();
                  data.onToggle(g.id);
                }}
              >
                ▸
              </button>
            ) : null}
          </div>
          <div className="rf-sub">{clip(g.caption || (g.kind === 'stage' ? `stage ${g.stage}` : ''), 34)}</div>
          <div className="rf-progress"><i style={{ width: `${pct}%` }} /></div>
          <div className="rf-row rf-foot">
            <span className="rf-sub">{`${g.done}/${g.total} steps${retries}`}</span>
            <span className="rf-sub">{data.meta}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function StepCard({ data }: NodeProps<StepFlowNode>) {
  const n = data.node;
  const cls = `rf-step s-${n.state}${data.mark ? ` ${data.mark}` : ''}${data.dim ? ' dim' : ''}`;
  return (
    <div
      className={cls}
      style={{ width: data.w, height: data.h }}
      title={`${n.label} · ${n.state}${n.outcome ? ` (${n.outcome})` : ''} · ${data.stepSummary}`}
    >
      <HiddenHandles />
      <span className="rf-bar" />
      <div className="rf-step-body">
        <div className="rf-row">
          <span className="rf-step-title">{clip(n.label, 21)}</span>
          <span className="rf-badges">
            {n.retries ? <span className="b-retry">{`↻${n.retries}`}</span> : null}
            {n.fanout ? <span className="b-fan">{`⑂${n.fanout}`}</span> : null}
          </span>
        </div>
        <div className="rf-sub">{clip(n.caption || n.outcome || n.state, 30)}</div>
        <div className="rf-row rf-foot">
          <span className="rf-dots">
            {data.dots.map((dot, i) => (
              <i key={i} className={`d-dot t-${dot.tone}${dot.det ? ' det' : ''}`} />
            ))}
            {data.overflow > 0 ? <span className="rf-sub">{`+${data.overflow}`}</span> : null}
          </span>
          {data.meta ? <span className="rf-sub">{data.meta}</span> : null}
        </div>
      </div>
    </div>
  );
}

function WireEdge({ data }: EdgeProps<FlowGraphEdge>) {
  if (!data || data.points.length < 2) return null;
  const cls = `w${data.inner ? ' in' : ''}${data.mark ? ` ${data.mark}` : ''}${data.done ? '' : ' open'}`;
  return <path className={cls} d={orthoPath(data.points)} markerEnd="url(#aamf-arrow)" />;
}

const nodeTypes = { lot: LotCard, frame: FrameCard, step: StepCard };
const edgeTypes = { wire: WireEdge };

interface FlowGraphInnerProps {
  ctx: Ctx;
  open: ReadonlySet<string>;
  look: Look;
  hidden: boolean;
  onPick: (id: string) => void;
  onClear: () => void;
  onToggle: (id: string) => void;
  focus: { center?: string; fit?: string[]; all?: boolean };
  onFocusHandled: () => void;
  ref?: Ref<GraphHandle>;
}

function FlowGraphInner({ ctx, open, look, hidden, onPick, onClear, onToggle, focus, onFocusHandled, ref }: FlowGraphInnerProps) {
  const flowApi = useReactFlow<FlowGraphNode, FlowGraphEdge>();
  const [placed, setPlaced] = useState<Scene>(empty);
  const [status, setStatus] = useState<{ kind: 'idle' | 'busy' | 'error'; message: string }>({ kind: 'idle', message: '' });
  const layoutRef = useRef<ReturnType<typeof engine> | null>(null);
  const sceneRef = useRef<Scene | null>(null);
  const keyRef = useRef('');
  const tokenRef = useRef(0);
  const fittedRef = useRef(false);
  const onToggleRef = useRef(onToggle);
  onToggleRef.current = onToggle;

  const flow = ctx.run.flow;
  const sceneKey = useMemo(() => signature(flow, open), [flow, open]);

  useEffect(() => {
    if (hidden) return;
    if (sceneRef.current && sceneKey === keyRef.current) {
      const next = rebind(sceneRef.current, flow);
      sceneRef.current = next;
      setPlaced(next);
      return;
    }
    const mine = ++tokenRef.current;
    setStatus({ kind: 'busy', message: 'Laying out…' });
    const previous = sceneRef.current ?? undefined;
    const layout = (layoutRef.current ??= engine());
    Promise.resolve().then(() => layoutScene(flow, open, layout, previous)).then(next => {
      if (mine !== tokenRef.current) return;
      sceneRef.current = next;
      keyRef.current = sceneKey;
      setPlaced(next);
      setStatus({ kind: 'idle', message: '' });
    }, (error: unknown) => {
      if (mine !== tokenRef.current) return;
      setStatus({ kind: 'error', message: `The graph could not be laid out: ${error instanceof Error ? error.message : String(error)}` });
    });
  }, [flow, open, sceneKey, hidden]);

  const { nodes, edges } = useMemo(() => {
    const chain = look.selected === null ? null : lineage(flow, look.selected);
    const nextNodes: FlowGraphNode[] = [];
    for (const l of placed.lots) {
      const fade = chain !== null && l.members.every(id => (l.inner
        ? markNode(chain, id, ctx.nodes.get(id)?.group ?? '')
        : markGroup(chain, id, true)) === 'fade');
      nextNodes.push({
        id: `lot:${l.members.join(',')}:${l.inner ? 'i' : 'o'}`,
        type: 'lot',
        position: { x: l.x, y: l.y },
        width: l.w,
        height: l.h,
        selectable: false,
        focusable: false,
        draggable: false,
        zIndex: l.inner ? 2 : 0,
        data: { w: l.w, h: l.h, count: l.members.length, inner: l.inner, fade },
      });
    }
    for (const f of placed.frames) {
      nextNodes.push({
        id: f.group.id,
        type: 'frame',
        position: { x: f.x, y: f.y },
        width: f.w,
        height: f.h,
        draggable: false,
        zIndex: 1,
        data: {
          group: f.group,
          w: f.w,
          h: f.h,
          open: f.open,
          mark: chain ? markGroup(chain, f.group.id, f.open) : '',
          dim: look.dim(f.group),
          toggles: look.toggles,
          meta: statsText(ctx, f.group),
          onToggle: id => { onToggleRef.current(id); },
        },
      });
    }
    for (const p of placed.nodes) {
      const n = p.node;
      const counts = summarizeSteps(ctx, n.attempts);
      const stepSummary = [
        counts.attempts > 0 || !counts.deterministic ? plural(counts.attempts, 'attempt') : '',
        counts.retries ? plural(counts.retries, 'retry', 'retries') : counts.attempts > 0 ? 'no retries' : '',
        counts.deterministic ? plural(counts.deterministic, 'deterministic step') : '',
        n.fanout ? plural(n.fanout, 'repair package') : '',
      ].filter(Boolean).join(', ');
      const start = Math.max(0, n.attempts.length - maxDots);
      const dots = n.attempts.slice(start).map((id, i) => {
        const a = ctx.attempts.get(id);
        return {
          tone: a ? tone(a.outcome ?? (running(ctx, a) ? null : 'interrupted')) : 'warn',
          det: counts.steps[start + i]?.kind === 'deterministic',
        };
      });
      nextNodes.push({
        id: n.id,
        type: 'step',
        position: { x: p.x, y: p.y },
        width: p.w,
        height: p.h,
        draggable: false,
        zIndex: 4,
        data: {
          node: n,
          w: p.w,
          h: p.h,
          mark: chain ? markNode(chain, n.id, n.group) : '',
          dim: look.dim(n),
          meta: statsText(ctx, n),
          stepSummary,
          dots,
          overflow: Math.max(0, n.attempts.length - maxDots),
        },
      });
    }
    const present = new Set(nextNodes.map(node => node.id));
    const nextEdges: FlowGraphEdge[] = [];
    placed.wires.forEach((w, index) => {
      const source = w.from.find(id => present.has(id));
      const target = w.to.find(id => present.has(id));
      if (!source || !target) return;
      const done = w.from.every(id => (ctx.nodes.get(id)?.state ?? ctx.groups.get(id)?.state) === 'done');
      const mark = chain ? markRoute(chain, w.from, w.to, w.inner ? ctx.nodes.get(w.from[0])?.group ?? '' : null) : '';
      nextEdges.push({
        id: `wire:${index}:${source}:${target}`,
        type: 'wire',
        source,
        target,
        zIndex: mark === 'hot' ? 5 : 3,
        data: { points: w.points, inner: w.inner, done, mark },
      });
    });
    return { nodes: nextNodes, edges: nextEdges };
  }, [ctx, flow, placed, look]);

  function fitIds(ids?: readonly string[]) {
    if (!ids?.length) {
      void flowApi.fitView({ padding: 0.08, maxZoom: 1.5 });
      return;
    }
    const subset = ids.map(id => ({ id }));
    void flowApi.fitView({ nodes: subset, padding: 0.12, maxZoom: 1.5 });
  }

  function centerId(id: string) {
    const frame = placed.frames.find(f => f.group.id === id);
    const step = placed.nodes.find(n => n.node.id === id);
    const target = frame ?? step;
    if (!target) return;
    void flowApi.setCenter(target.x + target.w / 2, target.y + target.h / 2, { zoom: Math.max(flowApi.getZoom(), 0.9) });
  }

  useEffect(() => {
    if (hidden || !placed.frames.length) return;
    if (!fittedRef.current) {
      fittedRef.current = true;
      fitIds();
      onFocusHandled();
      return;
    }
    if (focus.fit?.length) {
      fitIds(focus.fit);
      onFocusHandled();
    } else if (focus.center) {
      centerId(focus.center);
      onFocusHandled();
    } else if (focus.all) {
      fitIds();
      onFocusHandled();
    }
  }, [hidden, placed, focus]);

  useImperativeHandle(ref, () => ({
    fit: ids => { fitIds(ids); },
    center: id => { centerId(id); },
    zoom: factor => {
      if (factor >= 1) void flowApi.zoomIn();
      else void flowApi.zoomOut();
    },
    reset: () => { fittedRef.current = false; },
  }), [flowApi, placed]);

  return (
    <div className="graph rf-wrap" hidden={hidden} role="region" aria-label="Migration graph">
      <svg className="rf-defs" aria-hidden="true">
        <defs>
          <marker id="aamf-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0 0L8 4L0 8z" className="ah" />
          </marker>
        </defs>
      </svg>
      <ReactFlow<FlowGraphNode, FlowGraphEdge>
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
        onNodeClick={(_event, node) => {
          if (node.type === 'frame' || node.type === 'step') onPick(node.id);
        }}
        onNodeDoubleClick={(_event, node) => {
          if (node.type === 'frame') onToggle(node.id);
        }}
        onPaneClick={onClear}
      >
        <Background gap={24} size={1} />
        <Controls showInteractive={false} />
        <MiniMap<FlowGraphNode>
          pannable
          zoomable
          nodeColor={node => {
            if (node.type === 'frame') return `var(--${node.data.group.state})`;
            if (node.type === 'step') return `var(--${node.data.node.state})`;
            return 'transparent';
          }}
        />
      </ReactFlow>
      {status.kind !== 'idle' ? (
        <div className={`notice ${status.kind === 'error' ? 'error' : 'busy'}`} role="status">
          {status.message}
        </div>
      ) : null}
    </div>
  );
}

export function FlowGraph(props: FlowGraphInnerProps) {
  return (
    <ReactFlowProvider>
      <FlowGraphInner {...props} />
    </ReactFlowProvider>
  );
}
