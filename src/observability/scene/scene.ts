// Builds the drawable scene: one frame per group, either a compact card or an
// open frame holding the group's nodes, wired by the recorded edges.
import type { Flow, FlowGroup, FlowNode } from '../model.ts';
import { layout, type Route } from './layout.ts';

export const size = {
  node: { w: 196, h: 54 },
  card: { w: 236, h: 96 },
  pad: 14,
  head: 38,
};

export interface Frame { group: FlowGroup; x: number; y: number; w: number; h: number; open: boolean }
export interface Placed { node: FlowNode; x: number; y: number; w: number; h: number }
export interface Wire extends Route { inner: boolean }
export interface Scene { frames: Frame[]; nodes: Placed[]; wires: Wire[]; width: number; height: number }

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

export function scene(flow: Flow, open: ReadonlySet<string>): Scene {
  const members = Map.groupBy(flow.nodes, n => n.group);
  const owner = new Map(flow.nodes.map(n => [n.id, n.group]));
  const links = Map.groupBy(flow.links, l => owner.get(l.from) ?? '');
  const inner = new Map<string, ReturnType<typeof layout>>();
  const frames = flow.groups.map(group => {
    const nodes = members.get(group.id) ?? [];
    if (open.has(group.id) && nodes.length) {
      const result = layout(nodes.map(n => ({ id: n.id, ...size.node })),
        (links.get(group.id) ?? []).map(l => [l.from, l.to] as const), { layerGap: 30, itemGap: 14, column: 900, vertical: true });
      inner.set(group.id, result);
      return { group, w: Math.max(size.card.w, result.width + 2 * size.pad), h: result.height + size.head + 2 * size.pad, open: true };
    }
    return { group, ...size.card, open: false };
  });
  const outer = layout(frames.map(f => ({ id: f.group.id, w: f.w, h: f.h })),
    flow.deps.map(d => [d.from, d.to] as const), { layerGap: 72, itemGap: 28, column: 1400 });

  const out: Scene = { frames: [], nodes: [], wires: [], width: outer.width, height: outer.height };
  for (const frame of frames) {
    const at = outer.pos.get(frame.group.id)!;
    out.frames.push({ ...frame, x: at.x, y: at.y });
    const result = inner.get(frame.group.id);
    if (!result) continue;
    const dx = at.x + size.pad;
    const dy = at.y + size.head + size.pad;
    for (const node of members.get(frame.group.id)!) {
      const p = result.pos.get(node.id)!;
      out.nodes.push({ node, x: dx + p.x, y: dy + p.y, ...size.node });
    }
    for (const route of result.routes) {
      out.wires.push({ ...route, points: route.points.map(p => ({ x: dx + p.x, y: dy + p.y })), inner: true });
    }
  }
  for (const route of outer.routes) out.wires.push({ ...route, inner: false });
  return out;
}
