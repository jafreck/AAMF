// Layered layout through ELK (the Eclipse Layout Kernel), plus two steps ELK does
// not do: drawing only the transitive reduction, and packing a wide run of
// siblings into one block. DOM-free, so the engine is injected: a Web
// Worker in the page and the bundled build in tests.
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api.js';

export interface Engine { layout(graph: ElkNode): Promise<ElkNode> }
export interface Item { id: string; w: number; h: number }
export type Edge = readonly [from: string, to: string];
export interface Point { x: number; y: number }
// One drawn connection. It carries every edge between the items of `from` and
// those of `to`: several only where one end is a block.
export interface Route { from: string[]; to: string[]; points: Point[] }
// Siblings with the same predecessors and successors, packed into a grid.
export interface Block { x: number; y: number; w: number; h: number; members: string[] }
export interface Layout {
  // Top-left corner of every item.
  pos: Map<string, Point>;
  routes: Route[];
  blocks: Block[];
  width: number;
  height: number;
}
export interface Options {
  // Layers run down or to the right.
  direction: 'DOWN' | 'RIGHT';
  // Space between layers, and between neighbours in a layer or block.
  layerGap: number;
  itemGap: number;
  // A run of siblings longer than this across the layer becomes a block,
  // whose lines are at most this long.
  wrap: number;
}

export const block = { pad: 10, head: 24 };

const filled = <T>(length: number, value: T): T[] => Array.from({ length }, () => value);

// The edges worth drawing, by item index, in input order. Repeats, self edges and
// unknown ends are dropped. An edge another path already implies is dropped too:
// it adds a long route without adding reachability.
export function reduce(ids: readonly string[], edges: readonly Edge[]): [number, number][] {
  const n = ids.length;
  const index = new Map(ids.map((id, i) => [id, i]));
  const unique: [number, number][] = [];
  const seen = new Set<string>();
  for (const [a, b] of edges) {
    const u = index.get(a);
    const v = index.get(b);
    if (u === undefined || v === undefined || u === v || seen.has(`${u}>${v}`)) continue;
    seen.add(`${u}>${v}`);
    unique.push([u, v]);
  }
  const succ: number[][] = ids.map(() => []);
  for (const [u, v] of unique) succ[u].push(v);

  // An edge that closes a cycle, found by depth-first search in input order, is
  // kept as recorded and takes no part in the reduction.
  const back = new Set<string>();
  const mark = filled(n, 0);
  for (let root = 0; root < n; root++) {
    if (mark[root]) continue;
    const stack: [number, number][] = [[root, 0]];
    mark[root] = 1;
    while (stack.length) {
      const top = stack.at(-1)!;
      const [u, i] = top;
      if (i === succ[u].length) {
        mark[u] = 2;
        stack.pop();
        continue;
      }
      top[1]++;
      const v = succ[u][i];
      if (mark[v] === 1) back.add(`${u}>${v}`);
      else if (!mark[v]) {
        mark[v] = 1;
        stack.push([v, 0]);
      }
    }
  }
  const forward = unique.filter(([u, v]) => !back.has(`${u}>${v}`));

  // Longest-path levels bound the search: a path that implies u → v only visits
  // levels below v's, and an edge between adjacent levels is never implied.
  const next: number[][] = ids.map(() => []);
  const indegree = filled(n, 0);
  for (const [u, v] of forward) {
    next[u].push(v);
    indegree[v]++;
  }
  const level = filled(n, 0);
  const queue: number[] = [];
  for (let u = 0; u < n; u++) if (!indegree[u]) queue.push(u);
  for (let head = 0; head < queue.length; head++) {
    const u = queue[head];
    for (const v of next[u]) {
      level[v] = Math.max(level[v], level[u] + 1);
      if (--indegree[v] === 0) queue.push(v);
    }
  }
  const visit = filled(n, -1);
  const implied = (stamp: number, u: number, v: number) => {
    const stack = next[u].filter(w => w !== v && level[w] < level[v]);
    for (const w of stack) visit[w] = stamp;
    while (stack.length) {
      for (const w of next[stack.pop()!]) {
        if (w === v) return true;
        if (visit[w] === stamp || level[w] >= level[v]) continue;
        visit[w] = stamp;
        stack.push(w);
      }
    }
    return false;
  };
  return unique.filter(([u, v], i) => back.has(`${u}>${v}`) || level[v] - level[u] === 1 || !implied(i, u, v));
}

// Lines of items across the layer, each at most `wrap` long, stacked along the flow.
function pack(items: readonly Item[], options: Options) {
  const down = options.direction === 'DOWN';
  const gap = options.itemGap;
  const offsets: Point[] = [];
  let across = 0;
  let along = 0;
  let line = 0;
  let widest = 0;
  for (const item of items) {
    const a = down ? item.w : item.h;
    if (across && across + a > options.wrap) {
      along += line + gap;
      across = 0;
      line = 0;
    }
    offsets.push(down ? { x: across, y: along } : { x: along, y: across });
    widest = Math.max(widest, across + a);
    across += a + gap;
    line = Math.max(line, down ? item.h : item.w);
  }
  const extent = along + line;
  return { offsets, w: (down ? widest : extent) + 2 * block.pad, h: (down ? extent : widest) + block.head + block.pad };
}

export async function layout(engine: Engine, items: readonly Item[], edges: readonly Edge[], options: Options): Promise<Layout> {
  if (!items.length) return { pos: new Map(), routes: [], blocks: [], width: 0, height: 0 };
  const drawn = reduce(items.map(i => i.id), edges);
  const preds: number[][] = items.map(() => []);
  const succs: number[][] = items.map(() => []);
  for (const [u, v] of drawn) {
    succs[u].push(v);
    preds[v].push(u);
  }

  // Siblings are items with the same drawn predecessors and successors. A run of
  // them longer than the wrap across the layer is laid out as one block.
  const sorted = (list: number[]) => [...list].sort((a, b) => a - b).join();
  const siblings = Map.groupBy(items.keys(), i => `${sorted(preds[i])}|${sorted(succs[i])}`);
  const down = options.direction === 'DOWN';
  const box = items.map((_, i) => `n${i}`);
  const packed: { members: number[]; offsets: Point[]; w: number; h: number }[] = [];
  for (const members of siblings.values()) {
    const across = members.reduce((sum, i) => sum + (down ? items[i].w : items[i].h), 0) + (members.length - 1) * options.itemGap;
    if (members.length < 2 || across <= options.wrap) continue;
    for (const i of members) box[i] = `b${packed.length}`;
    packed.push({ members, ...pack(members.map(i => items[i]), options) });
  }

  const children: ElkNode[] = [];
  items.forEach((item, i) => { if (box[i] === `n${i}`) children.push({ id: box[i], width: item.w, height: item.h }); });
  packed.forEach((b, k) => { children.push({ id: `b${k}`, width: b.w, height: b.h }); });
  const joined = new Map<string, { from: Set<number>; to: Set<number> }>();
  for (const [u, v] of drawn) {
    const key = `${box[u]}>${box[v]}`;
    const into = joined.get(key) ?? { from: new Set(), to: new Set() };
    into.from.add(u);
    into.to.add(v);
    joined.set(key, into);
  }
  const ends = [...joined.keys()].map(key => key.split('>'));
  const result = await engine.layout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': options.direction,
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.layered.mergeEdges': 'true',
      'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
      'elk.layered.spacing.nodeNodeBetweenLayers': String(options.layerGap),
      'elk.spacing.nodeNode': String(options.itemGap),
      'elk.spacing.componentComponent': String(options.layerGap),
      'elk.padding': '[top=0,left=0,bottom=0,right=0]',
    },
    children,
    edges: ends.map(([source, target], i): ElkExtendedEdge => ({ id: `e${i}`, sources: [source], targets: [target] })),
  });

  const at = new Map((result.children ?? []).map(c => [c.id, { x: c.x ?? 0, y: c.y ?? 0 }]));
  const pos = new Map<string, Point>();
  items.forEach((item, i) => { if (box[i] === `n${i}`) pos.set(item.id, at.get(box[i])!); });
  const blocks = packed.map((b, k): Block => {
    const corner = at.get(`b${k}`)!;
    b.members.forEach((i, m) => {
      pos.set(items[i].id, { x: corner.x + block.pad + b.offsets[m].x, y: corner.y + block.head + b.offsets[m].y });
    });
    return { ...corner, w: b.w, h: b.h, members: b.members.map(i => items[i].id) };
  });
  const sections = new Map((result.edges ?? []).map(e => [e.id, (e as ElkExtendedEdge).sections ?? []]));
  const routes = [...joined.values()].map(({ from, to }, i): Route => {
    const points: Point[] = [];
    for (const s of sections.get(`e${i}`) ?? []) {
      for (const p of [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]) {
        const last = points.at(-1);
        if (!last || last.x !== p.x || last.y !== p.y) points.push({ x: p.x, y: p.y });
      }
    }
    return { from: [...from].map(u => items[u].id), to: [...to].map(v => items[v].id), points };
  });
  return { pos, routes, blocks, width: result.width ?? 0, height: result.height ?? 0 };
}
