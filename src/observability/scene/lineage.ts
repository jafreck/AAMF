import type { Flow, FlowEdge } from '../model.ts';

export interface Lineage {
  node: string | null;
  group: string;
  before: Set<string>;
  after: Set<string>;
  upstream: Set<string>;
  downstream: Set<string>;
}

export type Mark = 'sel' | 'lin' | '' | 'fade';

function reach(start: string, edges: readonly FlowEdge[], backward: boolean) {
  const next = new Map<string, string[]>();
  for (const e of edges) {
    const [from, to] = backward ? [e.to, e.from] : [e.from, e.to];
    const list = next.get(from);
    if (list) list.push(to);
    else next.set(from, [to]);
  }
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    for (const id of next.get(stack.pop()!) ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(id);
    }
  }
  seen.delete(start);
  return seen;
}

export function lineage(flow: Flow, id: string): Lineage | null {
  const node = flow.nodes.find(n => n.id === id);
  const group = node?.group ?? flow.groups.find(g => g.id === id)?.id;
  if (group === undefined) return null;
  return {
    node: node?.id ?? null,
    group,
    before: node ? reach(node.id, flow.links, true) : new Set(),
    after: node ? reach(node.id, flow.links, false) : new Set(),
    upstream: reach(group, flow.deps, true),
    downstream: reach(group, flow.deps, false),
  };
}

const whole = (l: Lineage, group: string) => group === l.group ? l.node === null : l.upstream.has(group) || l.downstream.has(group);

export function markGroup(l: Lineage, id: string, open: boolean): Mark {
  if (id === l.group) return l.node === null || !open ? 'sel' : '';
  return whole(l, id) ? 'lin' : 'fade';
}

export function markNode(l: Lineage, id: string, group: string): Mark {
  if (id === l.node) return 'sel';
  if (l.before.has(id) || l.after.has(id)) return 'lin';
  return whole(l, group) ? '' : 'fade';
}

export function markRoute(l: Lineage, from: readonly string[], to: readonly string[], group: string | null): 'hot' | '' | 'fade' {
  const [root, before, after] = group === null ? [l.group, l.upstream, l.downstream] : [l.node, l.before, l.after];
  const into = from.some(f => before.has(f)) && to.some(t => t === root || before.has(t));
  const out = from.some(f => f === root || after.has(f)) && to.some(t => after.has(t));
  if (into || out) return 'hot';
  return group !== null && whole(l, group) ? '' : 'fade';
}
