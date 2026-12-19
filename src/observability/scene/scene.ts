// Builds the drawable scene: one frame per group, either a compact card or an
// open frame holding the group's nodes, wired by the recorded edges.
import type { Flow, FlowGroup, FlowNode } from '../model.ts';
import { layout, type Block, type Engine, type Layout, type Route } from './layout.ts';

export const size = {
  node: { w: 196, h: 54 },
  card: { w: 236, h: 96 },
  pad: 14,
  head: 38,
};

export interface Frame { group: FlowGroup; x: number; y: number; w: number; h: number; open: boolean }
export interface Placed { node: FlowNode; x: number; y: number; w: number; h: number }
export interface Wire extends Route { inner: boolean }
export interface Lot extends Block { inner: boolean }
// The layout of each open group, keyed by its nodes and links, so the next scene
// lays out again only the groups that changed.
type Inner = Map<string, { key: string; result: Layout }>;
export interface Scene { frames: Frame[]; nodes: Placed[]; wires: Wire[]; lots: Lot[]; width: number; height: number; inner: Inner }

export const empty: Scene = { frames: [], nodes: [], wires: [], lots: [], width: 0, height: 0, inner: new Map() };

// Few enough nodes to read at once: open everything. Otherwise open only what needs attention.
export const openAllLimit = 600;

export function defaultOpen(flow: Flow): Set<string> {
  const occupied = new Set(flow.nodes.map(n => n.group));
  const all = flow.nodes.length <= openAllLimit;
  return new Set(flow.groups.filter(g => occupied.has(g.id)
    && (all || ['running', 'failed', 'interrupted'].includes(g.state))).map(g => g.id));
}

export function signature(flow: Flow, open: ReadonlySet<string>) {
  return [flow.groups.map(g => g.id).join(), flow.nodes.map(n => n.id).join(),
    flow.links.map(l => `${l.from}>${l.to}`).join(), flow.deps.map(d => `${d.from}>${d.to}`).join(),
    [...open].sort().join()].join('|');
}

// Reuse a layout for a newer flow with the same structure: positions stay, and
// every frame and node points at its current state.
export function rebind(previous: Scene, flow: Flow): Scene {
  const nodes = new Map(flow.nodes.map(n => [n.id, n]));
  const groups = new Map(flow.groups.map(g => [g.id, g]));
  return {
    ...previous,
    frames: previous.frames.map(f => ({ ...f, group: groups.get(f.group.id)! })),
    nodes: previous.nodes.map(p => ({ ...p, node: nodes.get(p.node.id)! })),
  };
}

export async function scene(flow: Flow, open: ReadonlySet<string>, engine: Engine, previous: Scene = empty): Promise<Scene> {
  const members = Map.groupBy(flow.nodes, n => n.group);
  const owner = new Map(flow.nodes.map(n => [n.id, n.group]));
  const links = Map.groupBy(flow.links, l => owner.get(l.from) ?? '');
  const inner: Inner = new Map();
  await Promise.all(flow.groups.map(async group => {
    const nodes = members.get(group.id) ?? [];
    if (!open.has(group.id) || !nodes.length) return;
    const edges = (links.get(group.id) ?? []).map(l => [l.from, l.to] as const);
    const key = `${nodes.map(n => n.id).join()}|${edges.map(e => e.join('>')).join()}`;
    const kept = previous.inner.get(group.id);
    inner.set(group.id, kept?.key === key ? kept : {
      key,
      result: await layout(engine, nodes.map(n => ({ id: n.id, ...size.node })), edges,
        { direction: 'DOWN', layerGap: 30, itemGap: 14, wrap: 1060 }),
    });
  }));
  const frames = flow.groups.map(group => {
    const result = inner.get(group.id)?.result;
    if (!result) return { group, ...size.card, open: false };
    return { group, w: Math.max(size.card.w, result.width + 2 * size.pad), h: result.height + size.head + 2 * size.pad, open: true };
  });
  const outer = await layout(engine, frames.map(f => ({ id: f.group.id, w: f.w, h: f.h })),
    flow.deps.map(d => [d.from, d.to] as const), { direction: 'RIGHT', layerGap: 72, itemGap: 28, wrap: 1400 });

  const out: Scene = { frames: [], nodes: [], wires: [], lots: [], width: outer.width, height: outer.height, inner };
  for (const lot of outer.blocks) out.lots.push({ ...lot, inner: false });
  for (const frame of frames) {
    const at = outer.pos.get(frame.group.id)!;
    out.frames.push({ ...frame, x: at.x, y: at.y });
    const result = inner.get(frame.group.id)?.result;
    if (!result) continue;
    const dx = at.x + size.pad;
    const dy = at.y + size.head + size.pad;
    for (const node of members.get(frame.group.id)!) {
      const p = result.pos.get(node.id)!;
      out.nodes.push({ node, x: dx + p.x, y: dy + p.y, ...size.node });
    }
    for (const lot of result.blocks) out.lots.push({ ...lot, x: dx + lot.x, y: dy + lot.y, inner: true });
    for (const route of result.routes) {
      out.wires.push({ ...route, points: route.points.map(p => ({ x: dx + p.x, y: dy + p.y })), inner: true });
    }
  }
  for (const route of outer.routes) out.wires.push({ ...route, inner: false });
  return out;
}
