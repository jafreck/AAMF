// Deterministic layered (Sugiyama-style) layout for directed acyclic graphs.
// Layers run left to right, or top to bottom when `vertical`. Pure and DOM-free
// so it can be unit tested.

export interface Item { id: string; w: number; h: number }
export type Edge = readonly [from: string, to: string];
export interface Point { x: number; y: number }
export interface Route { from: string; to: string; points: Point[] }
export interface Layout {
  // Top-left corner of every item.
  pos: Map<string, Point>;
  // One polyline per edge, from the source's far edge to the target's near edge.
  routes: Route[];
  width: number;
  height: number;
}
export interface Options {
  // Space between layers, and between the items of one layer.
  layerGap?: number;
  itemGap?: number;
  // A layer longer than this wraps into extra columns, so wide fan-outs stay a compact grid.
  column?: number;
  vertical?: boolean;
}

const lane = 6;
const sweeps = 4;
const filled = <T>(length: number, value: T): T[] => Array.from({ length }, () => value);

export function layout(items: readonly Item[], edges: readonly Edge[], options: Options = {}): Layout {
  if (!options.vertical) return flowRight(items, edges, options);
  const turned = flowRight(items.map(i => ({ id: i.id, w: i.h, h: i.w })), edges, options);
  const flip = ({ x, y }: Point) => ({ x: y, y: x });
  return {
    pos: new Map([...turned.pos].map(([id, p]) => [id, flip(p)])),
    routes: turned.routes.map(r => ({ ...r, points: r.points.map(flip) })),
    width: turned.height,
    height: turned.width,
  };
}

function flowRight(items: readonly Item[], edges: readonly Edge[], options: Options): Layout {
  const gapX = options.layerGap ?? 64;
  const gapY = options.itemGap ?? 14;
  const limit = options.column ?? 900;
  const n = items.length;
  const index = new Map(items.map((item, i) => [item.id, i]));

  const succ: number[][] = items.map(() => []);
  const indegree = filled(n, 0);
  const seen = new Set<string>();
  for (const [a, b] of edges) {
    const u = index.get(a);
    const v = index.get(b);
    if (u === undefined || v === undefined || u === v || seen.has(`${u}>${v}`)) continue;
    seen.add(`${u}>${v}`);
    succ[u].push(v);
    indegree[v]++;
  }

  // Longest-path layering. A cycle is broken at its first item in input order.
  const level = filled(n, 0);
  const placed = filled(n, false);
  const queue: number[] = [];
  for (let i = 0; i < n; i++) if (!indegree[i]) queue.push(i);
  let head = 0;
  let count = 0;
  let cursor = 0;
  while (count < n) {
    if (head === queue.length) {
      while (placed[cursor]) cursor++;
      queue.push(cursor);
    }
    const u = queue[head++];
    if (placed[u]) continue;
    placed[u] = true;
    count++;
    for (const v of succ[u]) {
      if (placed[v]) continue;
      level[v] = Math.max(level[v], level[u] + 1);
      if (--indegree[v] === 0) queue.push(v);
    }
  }
  const forward: [number, number][] = [];
  for (let u = 0; u < n; u++) for (const v of succ[u]) if (level[v] > level[u]) forward.push([u, v]);

  // A source feeds only its successors, so keep it next to the nearest one.
  const feeds = filled(n, Infinity);
  const fed = filled(n, false);
  for (const [u, v] of forward) {
    feeds[u] = Math.min(feeds[u], level[v]);
    fed[v] = true;
  }
  for (let u = 0; u < n; u++) if (!fed[u] && feeds[u] !== Infinity) level[u] = feeds[u] - 1;
  const base = level.reduce((least, l) => Math.min(least, l), Infinity);
  if (n) for (let u = 0; u < n; u++) level[u] -= base;

  // Slots are the items followed by one dummy per layer an edge crosses.
  const layerOf = [...level];
  const width = items.map(i => i.w);
  const height = items.map(i => i.h);
  const up: number[][] = items.map(() => []);
  const down: number[][] = items.map(() => []);
  const chains: { from: string; to: string; slots: number[] }[] = [];
  for (const [u, v] of forward) {
    const chain = [u];
    for (let l = level[u] + 1; l < level[v]; l++) {
      const slot = layerOf.push(l) - 1;
      width.push(0);
      height.push(lane);
      up.push([]);
      down.push([]);
      chain.push(slot);
    }
    chain.push(v);
    for (let i = 1; i < chain.length; i++) {
      down[chain[i - 1]].push(chain[i]);
      up[chain[i]].push(chain[i - 1]);
    }
    chains.push({ from: items[u].id, to: items[v].id, slots: chain });
  }
  const total = layerOf.length;
  const depth = n ? level.reduce((most, l) => Math.max(most, l), 0) + 1 : 0;
  const layers: number[][] = Array.from({ length: depth }, () => []);
  for (let s = 0; s < total; s++) layers[layerOf[s]].push(s);

  // Barycenter ordering over normalised positions, so layers of different sizes compare.
  const rank = filled(total, 0);
  const refresh = (l: number) => layers[l].forEach((s, i) => { rank[s] = (i + 0.5) / layers[l].length; });
  layers.forEach((_, l) => refresh(l));
  const reorder = (l: number, from: number[][]) => {
    const key = new Map(layers[l].map(s => [s, from[s].length ? from[s].reduce((sum, t) => sum + rank[t], 0) / from[s].length : rank[s]]));
    layers[l].sort((a, b) => key.get(a)! - key.get(b)!);
    refresh(l);
  };
  for (let i = 0; i < sweeps; i++) {
    for (let l = 1; l < depth; l++) reorder(l, up);
    for (let l = depth - 2; l >= 0; l--) reorder(l, down);
  }

  // Wrap tall layers into columns, then give every column an x.
  interface Column { slots: number[]; x: number; w: number }
  const columns: Column[][] = layers.map(layer => {
    const out: Column[] = [{ slots: [], x: 0, w: 0 }];
    let used = 0;
    for (const s of layer) {
      const step = height[s] + (width[s] ? gapY : lane);
      if (used && used + step > limit) {
        out.push({ slots: [], x: 0, w: 0 });
        used = 0;
      }
      out.at(-1)!.slots.push(s);
      used += step;
    }
    for (const column of out) column.w = column.slots.reduce((most, s) => Math.max(most, width[s]), 0);
    return out;
  });
  let x = 0;
  for (const layer of columns) {
    layer.forEach((column, i) => {
      column.x = x;
      x += column.w + (i === layer.length - 1 ? gapX : gapY * 2);
    });
  }
  const left = filled(total, 0);
  const cell = filled(total, 0);
  for (const layer of columns) {
    for (const column of layer) {
      for (const s of column.slots) {
        cell[s] = column.w;
        left[s] = column.x;
      }
    }
  }

  // Vertical placement: pull every slot toward its neighbours, nearest feasible to the target.
  const top = filled(total, 0);
  for (const layer of columns) {
    for (const column of layer) {
      let y = 0;
      for (const s of column.slots) {
        top[s] = y;
        y += height[s] + (width[s] ? gapY : lane);
      }
    }
  }
  const settle = (column: Column, near: number[][] | null) => {
    const { slots } = column;
    if (!slots.length) return;
    const desired = slots.map(s => {
      const around = near ? near[s] : [...up[s], ...down[s]];
      return around.length ? around.reduce((sum, t) => sum + top[t] + height[t] / 2, 0) / around.length - height[s] / 2 : top[s];
    });
    // Minimise squared displacement subject to the stacking order by pooling violators.
    const offset: number[] = [];
    let run = 0;
    slots.forEach((s, i) => {
      offset.push(run);
      const next = slots[i + 1];
      run += height[s] + (next !== undefined && width[s] && width[next] ? gapY : lane);
    });
    const blocks: { sum: number; size: number }[] = [];
    slots.forEach((_, i) => {
      blocks.push({ sum: desired[i] - offset[i], size: 1 });
      while (blocks.length > 1) {
        const last = blocks.at(-1)!;
        const before = blocks.at(-2)!;
        if (before.sum / before.size <= last.sum / last.size) break;
        blocks.splice(-2, 2, { sum: before.sum + last.sum, size: before.size + last.size });
      }
    });
    let i = 0;
    for (const block of blocks) {
      for (let k = 0; k < block.size; k++, i++) top[slots[i]] = block.sum / block.size + offset[i];
    }
  };
  const passes: (number[][] | null)[] = [up, down, up, down, null];
  for (const near of passes) {
    const order = near === down ? [...columns.keys()].reverse() : [...columns.keys()];
    for (const l of order) for (const column of columns[l]) settle(column, near);
  }

  let minimum = Infinity;
  let bottom = 0;
  let right = 0;
  for (let s = 0; s < total; s++) {
    minimum = Math.min(minimum, top[s]);
    bottom = Math.max(bottom, top[s] + height[s]);
    right = Math.max(right, left[s] + cell[s]);
  }
  const shift = minimum === Infinity ? 0 : -minimum;
  const pos = new Map<string, Point>();
  items.forEach((item, i) => {
    pos.set(item.id, { x: left[i] + (cell[i] - width[i]) / 2, y: top[i] + shift });
  });
  const routes = chains.map(({ from, to, slots }) => ({
    from, to,
    points: slots.map((s, i) => {
      const y = top[s] + shift + height[s] / 2;
      if (i === 0) return { x: left[s] + (cell[s] + width[s]) / 2, y };
      if (i === slots.length - 1) return { x: left[s] + (cell[s] - width[s]) / 2, y };
      return { x: left[s] + cell[s] / 2, y };
    }),
  }));
  return { pos, routes, width: right, height: minimum === Infinity ? 0 : bottom + shift };
}
