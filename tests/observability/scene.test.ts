import ELK from 'elkjs/lib/elk.bundled.js';
import { expect, test } from 'vitest';
import type { Flow, FlowGroup, FlowNode, State, Usage } from '../../src/observability/model.ts';
import { clock, coverage, count, duration, measured, money, plural, tone } from '../../src/observability/scene/format.ts';
import { block, layout, reduce, type Engine, type Item, type Layout, type Options } from '../../src/observability/scene/layout.ts';
import { lineage, markGroup, markNode, markRoute } from '../../src/observability/scene/lineage.ts';
import { defaultOpen, openAllLimit, rebind, scene, signature, size } from '../../src/observability/scene/scene.ts';

const elk = new ELK.default();
const engine: Engine = { layout: graph => elk.layout(graph) };
const right: Options = { direction: 'RIGHT', layerGap: 64, itemGap: 14, wrap: 900 };
const down: Options = { ...right, direction: 'DOWN' };
const item = (id: string, w = 100, h = 40): Item => ({ id, w, h });
// Catches a superlinear layout, with headroom for coverage and a loaded machine.
const budget = 10_000;

interface Box { x: number; y: number; w: number; h: number }
function overlaps(a: Box, b: Box) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}
const boxes = (result: Layout, items: readonly Item[]) => items.map(i => ({ ...result.pos.get(i.id)!, w: i.w, h: i.h }));
function separate(list: readonly Box[]) {
  for (const [i, a] of list.entries()) for (const b of list.slice(i + 1)) expect(overlaps(a, b)).toBe(false);
}
// Every route starts on the border of its sources' box and ends on its targets'.
function touches(result: Layout, items: readonly Item[]) {
  const sizes = new Map(items.map(i => [i.id, i]));
  const on = (p: { x: number; y: number }, ids: string[]) => ids.some(id => {
    const b: Box = result.blocks.find(lot => lot.members.includes(id)) ?? { ...result.pos.get(id)!, ...sizes.get(id)! };
    const near = (u: number, v: number) => Math.abs(u - v) < 0.5;
    const within = p.x > b.x - 0.5 && p.x < b.x + b.w + 0.5 && p.y > b.y - 0.5 && p.y < b.y + b.h + 0.5;
    return within && (near(p.x, b.x) || near(p.x, b.x + b.w) || near(p.y, b.y) || near(p.y, b.y + b.h));
  });
  for (const r of result.routes) {
    expect(r.points.length).toBeGreaterThanOrEqual(2);
    expect(on(r.points[0], r.from)).toBe(true);
    expect(on(r.points.at(-1)!, r.to)).toBe(true);
  }
}
const pairs = (result: Layout) => result.routes.flatMap(r => r.from.flatMap(f => r.to.map(t => `${f}>${t}`))).sort();

test('layout places layers in dependency order without overlap and routes every edge between its ends', async () => {
  const items = ['a', 'b', 'c', 'd', 'e'].map(id => item(id));
  const edges = [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd'], ['d', 'e']] as const;
  const result = await layout(engine, items, edges, right);
  const at = (id: string) => result.pos.get(id)!;
  expect(at('a').x).toBeLessThan(at('b').x);
  expect(at('b').x).toBe(at('c').x);
  expect(at('c').x).toBeLessThan(at('d').x);
  expect(at('d').x).toBeLessThan(at('e').x);
  separate(boxes(result, items));
  for (const box of boxes(result, items)) {
    expect(box.x + box.w).toBeLessThanOrEqual(result.width);
    expect(box.y + box.h).toBeLessThanOrEqual(result.height);
  }
  expect(pairs(result)).toEqual(edges.map(([from, to]) => `${from}>${to}`).sort());
  expect(result.blocks).toEqual([]);
  touches(result, items);
  expect(await layout(engine, items, edges, right)).toEqual(result);
});

test('layout runs top to bottom when asked and survives cycles, repeats and unknown edges', async () => {
  const items = [item('a'), item('b'), item('c')];
  const vertical = await layout(engine, items, [['a', 'b']], down);
  expect(vertical.pos.get('a')!.y).toBeLessThan(vertical.pos.get('b')!.y);

  const cyclic = await layout(engine, items, [['a', 'b'], ['b', 'c'], ['c', 'a'], ['a', 'b'], ['a', 'missing'], ['a', 'a']], right);
  expect([...cyclic.pos.keys()].sort()).toEqual(['a', 'b', 'c']);
  expect(pairs(cyclic)).toEqual(['a>b', 'b>c', 'c>a']);
  separate(boxes(cyclic, items));
  expect(await layout(engine, [], [], right)).toMatchObject({ width: 0, height: 0, routes: [], blocks: [] });
});

test('the reduction drops edges a longer path implies and keeps an edge that closes a cycle', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const kept = (edges: [string, string][]) => reduce(ids, edges).map(([u, v]) => `${ids[u]}>${ids[v]}`);
  expect(kept([['a', 'b'], ['b', 'c'], ['a', 'c'], ['c', 'd'], ['a', 'd']])).toEqual(['a>b', 'b>c', 'c>d']);
  expect(kept([['a', 'b'], ['b', 'c'], ['c', 'a'], ['a', 'c']])).toEqual(['a>b', 'b>c', 'c>a']);
  expect(kept([['a', 'c'], ['b', 'c'], ['c', 'd']])).toEqual(['a>c', 'b>c', 'c>d']);
});

test('a wide run of siblings is packed into one block that its neighbours connect to once', async () => {
  const leaves = Array.from({ length: 40 }, (_, i) => item(`n${i}`));
  const items = [item('root'), ...leaves, item('sink'), item('other')];
  const edges = [...leaves.flatMap(l => [['root', l.id] as const, [l.id, 'sink'] as const]), ['root', 'other'] as const];
  for (const options of [right, down]) {
    const result = await layout(engine, items, edges, { ...options, wrap: 400 });
    expect(result.blocks).toHaveLength(1);
    const [lot] = result.blocks;
    expect(lot.members).toEqual(leaves.map(l => l.id));
    const across = options.direction === 'DOWN' ? lot.w : lot.h;
    expect(across).toBeLessThanOrEqual(400 + 2 * block.pad + block.head);
    const inside = boxes(result, leaves);
    separate(inside);
    for (const b of inside) expect(b.x >= lot.x && b.y >= lot.y + block.head && b.x + b.w <= lot.x + lot.w && b.y + b.h <= lot.y + lot.h).toBe(true);
    separate([lot, ...boxes(result, [item('root'), item('sink'), item('other')])]);
    expect(result.routes.map(r => `${r.from.length}>${r.to.length}`).sort()).toEqual(['1>1', '1>40', '40>1']);
    expect(pairs(result)).toEqual(edges.map(([from, to]) => `${from}>${to}`).sort());
    touches(result, items);
    // Members fill each line in their input order.
    const first = result.pos.get('n0')!;
    const second = result.pos.get('n1')!;
    expect(options.direction === 'DOWN' ? second.x > first.x && second.y === first.y : second.y > first.y && second.x === first.x).toBe(true);
  }

  const narrow = await layout(engine, items.slice(0, 4), [['root', 'n0'], ['root', 'n1'], ['root', 'n2']], { ...down, wrap: 400 });
  expect(narrow.blocks).toEqual([]);
  // Siblings share both their predecessors and their successors.
  const split = leaves.flatMap((l, i) => [['root', l.id] as const, [l.id, i % 2 ? 'sink' : 'other'] as const]);
  const different = await layout(engine, items, split, { ...down, wrap: 400 });
  expect(different.blocks.map(b => b.members)).toEqual([leaves.filter((_, i) => !(i % 2)).map(l => l.id), leaves.filter((_, i) => i % 2).map(l => l.id)]);
});

test('layout handles thousands of nodes without overlap', { timeout: 2 * budget }, async () => {
  const items = Array.from({ length: 3000 }, (_, i) => item(`n${i}`));
  const edges = items.flatMap((_, i) => (i < 1 ? [] : [[`n${Math.floor((i - 1) / 3)}`, `n${i}`] as const]));
  const start = performance.now();
  const result = await layout(engine, items, edges, right);
  expect(performance.now() - start).toBeLessThan(budget);
  const columns = Map.groupBy(items, i => result.pos.get(i.id)!.x);
  for (const column of columns.values()) {
    const ys = column.map(i => result.pos.get(i.id)!.y).sort((a, b) => a - b);
    for (let i = 1; i < ys.length; i++) expect(ys[i] - ys[i - 1]).toBeGreaterThanOrEqual(40);
  }
});

test('layout draws only the edges that no longer path implies, so dense dependencies stay fast', { timeout: 2 * budget }, async () => {
  const items = [item('root'), ...Array.from({ length: 1000 }, (_, i) => item(`n${i}`))];
  const edges = items.slice(1).flatMap((it, i) => [['root', it.id] as const, ...(i ? [[`n${i - 1}`, it.id] as const] : [])]);
  const start = performance.now();
  const result = await layout(engine, items, edges, right);
  expect(performance.now() - start).toBeLessThan(budget);
  expect(pairs(result)).toEqual(edges.filter(([from, to]) => from !== 'root' || to === 'n0').map(([from, to]) => `${from}>${to}`).sort());
});

test('a wide fan-in of siblings beside a long chain stays one block with one route each way', { timeout: 2 * budget }, async () => {
  const depth = 60;
  const chain = Array.from({ length: depth }, (_, i) => item(`c${i}`));
  const leaves = Array.from({ length: 2000 }, (_, i) => item(`l${i}`));
  const edges = [
    ...chain.map((c, i) => [i ? `c${i - 1}` : 'root', c.id] as const), [`c${depth - 1}`, 'sink'] as const,
    ...leaves.flatMap(l => [['root', l.id] as const, [l.id, 'sink'] as const]),
  ];
  const items = [item('root'), ...chain, ...leaves, item('sink')];
  const start = performance.now();
  const result = await layout(engine, items, edges, right);
  expect(performance.now() - start).toBeLessThan(budget);
  expect(result.blocks.map(b => b.members.length)).toEqual([2000]);
  expect(result.routes.filter(r => r.to.includes('sink')).map(r => r.from.length).sort((a, b) => a - b)).toEqual([1, 2000]);
  expect(result.routes).toHaveLength(depth + 3);
  expect(pairs(result)).toEqual(edges.map(([from, to]) => `${from}>${to}`).sort());
});

const usage: Usage = {
  calls: 0, input: { total: null, samples: 0 }, output: { total: null, samples: 0 },
  cacheRead: { total: null, samples: 0 }, cacheWrite: { total: null, samples: 0 }, cost: { total: null, samples: 0 },
};
const node = (id: string, group: string, state: State = 'done'): FlowNode => ({
  id, kind: 'task', stage: 3, group, label: id, caption: '', state, outcome: null, attempts: [], retries: 0, fanout: 0, findings: 0,
  usage, started: null, ended: null, acceptance: null,
});
const group = (id: string, state: State = 'done'): FlowGroup => ({
  id, kind: 'unit', stage: 3, label: id, caption: '', state, done: 0, total: 0, attempts: [], retries: 0, findings: 0,
  usage, started: null, ended: null,
});

function sample(): Flow {
  return {
    groups: [group('unit:u'), group('unit:v', 'running'), group('stage:4', 'waiting')],
    nodes: [node('a', 'unit:u'), node('b', 'unit:u'), node('c', 'unit:v', 'running')],
    links: [{ from: 'a', to: 'b' }],
    deps: [{ from: 'unit:u', to: 'unit:v' }, { from: 'unit:v', to: 'stage:4' }],
    stages: [],
  };
}

test('the scene frames every group, places open nodes inside their frame, and wires recorded edges', async () => {
  const flow = sample();
  const built = await scene(flow, new Set(['unit:u']), engine);
  expect(built.frames.map(f => [f.group.id, f.open])).toEqual([['unit:u', true], ['unit:v', false], ['stage:4', false]]);
  const frame = built.frames[0];
  expect(built.nodes.map(p => p.node.id)).toEqual(['a', 'b']);
  for (const p of built.nodes) {
    expect(p.x).toBeGreaterThanOrEqual(frame.x);
    expect(p.y).toBeGreaterThanOrEqual(frame.y + size.head);
    expect(p.x + p.w).toBeLessThanOrEqual(frame.x + frame.w);
    expect(p.y + p.h).toBeLessThanOrEqual(frame.y + frame.h);
  }
  expect(built.wires.filter(w => w.inner).map(w => `${w.from.join()}>${w.to.join()}`)).toEqual(['a>b']);
  expect(built.wires.filter(w => !w.inner).map(w => `${w.from.join()}>${w.to.join()}`).sort()).toEqual(['unit:u>unit:v', 'unit:v>stage:4']);
  const closed = await scene(flow, new Set(), engine);
  expect(closed.nodes).toEqual([]);
  expect(closed.frames.every(f => f.w === size.card.w && f.h === size.card.h)).toBe(true);
  for (const [i, a] of built.frames.entries()) for (const b of built.frames.slice(i + 1)) expect(overlaps(a, b)).toBe(false);
});

test('small flows open every occupied group and large ones open only what needs attention', () => {
  const flow = sample();
  expect([...defaultOpen(flow)].sort()).toEqual(['unit:u', 'unit:v']);
  const big: Flow = {
    ...flow,
    nodes: Array.from({ length: openAllLimit + 1 }, (_, i) => node(`n${i}`, i % 2 ? 'unit:u' : 'unit:v', i % 2 ? 'done' : 'failed')),
    groups: [group('unit:u'), group('unit:v', 'failed'), group('stage:4')],
  };
  expect([...defaultOpen(big)]).toEqual(['unit:v']);
});

test('a layout is reused for a newer flow of the same shape and rebuilt when the shape changes', async () => {
  const flow = sample();
  const open = new Set(['unit:u']);
  const key = signature(flow, open);
  const newer = sample();
  newer.nodes[2] = { ...newer.nodes[2], state: 'done' };
  newer.groups[1] = { ...newer.groups[1], state: 'done' };
  expect(signature(newer, open)).toBe(key);
  const first = await scene(flow, open, engine);
  const reused = rebind(first, newer);
  expect(reused.frames[1].group.state).toBe('done');
  expect(reused.nodes[0].node).toBe(newer.nodes[0]);
  expect(reused.frames[0].x).toBe(first.frames[0].x);

  expect(signature(flow, new Set(['unit:u', 'unit:v']))).not.toBe(key);
  expect(signature({ ...flow, links: [] }, open)).not.toBe(key);
  expect(signature({ ...flow, nodes: [...flow.nodes, node('d', 'unit:u')] }, open)).not.toBe(key);
});

test('opening a group lays out only that group and the outer graph again', async () => {
  const flow = sample();
  const calls: string[] = [];
  const counting: Engine = { layout: graph => { calls.push(graph.children!.map(c => c.id).join()); return elk.layout(graph); } };
  const first = await scene(flow, new Set(['unit:u']), counting);
  expect(calls).toHaveLength(2);
  const second = await scene(flow, new Set(['unit:u', 'unit:v']), counting, first);
  expect(calls).toHaveLength(4);
  expect(second.inner.get('unit:u')).toBe(first.inner.get('unit:u'));
  expect(second.nodes.map(p => p.node.id)).toEqual(['a', 'b', 'c']);
  const changed = await scene({ ...flow, links: [] }, new Set(['unit:u', 'unit:v']), counting, second);
  expect(changed.inner.get('unit:u')).not.toBe(second.inner.get('unit:u'));
  expect(changed.inner.get('unit:v')).toBe(second.inner.get('unit:v'));
});

test('many sibling units are packed into one block between setup and the checks', async () => {
  const units = Array.from({ length: 30 }, (_, i) => group(`unit:${i}`));
  const flow: Flow = {
    groups: [group('setup'), ...units, group('stage:4')], nodes: [], links: [],
    deps: units.flatMap(u => [{ from: 'setup', to: u.id }, { from: u.id, to: 'stage:4' }]), stages: [],
  };
  const built = await scene(flow, new Set(), engine);
  expect(built.lots.map(l => [l.inner, l.members.length])).toEqual([[false, 30]]);
  expect(built.wires.map(w => `${w.from.length}>${w.to.length}`).sort()).toEqual(['1>30', '30>1']);
  for (const [i, a] of built.frames.entries()) for (const b of built.frames.slice(i + 1)) expect(overlaps(a, b)).toBe(false);
  expect(built.height).toBeLessThan(30 * size.card.h);
});

test('a selection lights its whole dependency chain, leaving its own group as whole groups', () => {
  // setup → u → v → stage:4, and setup → w → stage:4 beside them. Inside u: a → b → c and a → d, with e apart.
  const flow: Flow = {
    groups: ['setup', 'unit:u', 'unit:v', 'unit:w', 'stage:4'].map(id => group(id)),
    nodes: [...['a', 'b', 'c', 'd', 'e'].map(id => node(id, 'unit:u')), node('p', 'unit:v'), node('q', 'unit:v'), node('r', 'unit:w')],
    links: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'a', to: 'd' }, { from: 'p', to: 'q' }],
    deps: [{ from: 'setup', to: 'unit:u' }, { from: 'setup', to: 'unit:w' }, { from: 'unit:u', to: 'unit:v' },
      { from: 'unit:v', to: 'stage:4' }, { from: 'unit:w', to: 'stage:4' }],
    stages: [],
  };
  const task = lineage(flow, 'b')!;
  expect(task).toEqual({ node: 'b', group: 'unit:u', before: new Set(['a']), after: new Set(['c']),
    upstream: new Set(['setup']), downstream: new Set(['unit:v', 'stage:4']) });
  expect(['a', 'b', 'c', 'd', 'e'].map(id => markNode(task, id, 'unit:u'))).toEqual(['lin', 'sel', 'lin', 'fade', 'fade']);
  expect([markNode(task, 'p', 'unit:v'), markNode(task, 'r', 'unit:w')]).toEqual(['', 'fade']);
  expect(['setup', 'unit:v', 'unit:w', 'stage:4'].map(id => markGroup(task, id, true))).toEqual(['lin', 'lin', 'fade', 'lin']);
  // The frame around the selected task stays plain while open and stands for it when closed.
  expect([markGroup(task, 'unit:u', true), markGroup(task, 'unit:u', false)]).toEqual(['', 'sel']);
  expect([['a', 'b'], ['b', 'c'], ['a', 'd']].map(([f, t]) => markRoute(task, [f], [t], 'unit:u'))).toEqual(['hot', 'hot', 'fade']);
  expect([markRoute(task, ['d', 'a'], ['b'], 'unit:u'), markRoute(task, ['p'], ['q'], 'unit:v')]).toEqual(['hot', '']);
  expect([['setup', 'unit:u'], ['unit:u', 'unit:v'], ['unit:v', 'stage:4'], ['setup', 'unit:w'], ['unit:w', 'stage:4']]
    .map(([f, t]) => markRoute(task, [f], [t], null))).toEqual(['hot', 'hot', 'hot', 'fade', 'fade']);

  const unit = lineage(flow, 'unit:v')!;
  expect(unit).toMatchObject({ node: null, group: 'unit:v', upstream: new Set(['unit:u', 'setup']), downstream: new Set(['stage:4']) });
  expect([markGroup(unit, 'unit:v', true), markNode(unit, 'p', 'unit:v'), markNode(unit, 'a', 'unit:u'), markNode(unit, 'r', 'unit:w')])
    .toEqual(['sel', '', '', 'fade']);
  expect([markRoute(unit, ['p'], ['q'], 'unit:v'), markRoute(unit, ['unit:u'], ['unit:v'], null)]).toEqual(['', 'hot']);

  expect(lineage(flow, 'session:x')).toBeNull();
  const cyclic = lineage({ ...flow, deps: [{ from: 'unit:u', to: 'unit:v' }, { from: 'unit:v', to: 'unit:u' }] }, 'unit:u')!;
  expect([cyclic.upstream, cyclic.downstream]).toEqual([new Set(['unit:v']), new Set(['unit:v'])]);
});

test('measurements never present a missing value as zero', () => {
  expect(duration(null)).toBe('—');
  expect(duration(-1)).toBe('—');
  expect([duration(0), duration(742), duration(4200), duration(42_000), duration(61_000), duration(3_660_000)])
    .toEqual(['0ms', '742ms', '4.2s', '42s', '1m 01s', '1h 01m']);
  expect([money(null), money(0), money(0.0056), money(1.234), money(1234.5)]).toEqual(['—', '$0', '$0.0056', '$1.23', '$1,235']);
  expect([count(null), count(999), count(1500), count(12_000), count(3_400_000), count(25_000_000)]).toEqual(['—', '999', '1.5k', '12k', '3.4M', '25M']);
  expect(measured({ total: null, samples: 0 }, money)).toBe('—');
  expect(measured({ total: 0, samples: 3 }, money)).toBe('$0');
  expect(coverage(10, { total: 1, samples: 10 }, { total: 2, samples: 10 })).toBe('');
  expect(coverage(10, { total: 1, samples: 10 }, { total: 2, samples: 7 })).toBe('7 of 10 calls reported');
  expect(clock(null)).toBe('—');
  expect(clock(0)).toBe('1970-01-01 00:00:00Z');
  expect([plural(1, 'task'), plural(2, 'task'), plural(1, 'retry', 'retries'), plural(2, 'retry', 'retries')])
    .toEqual(['1 task', '2 tasks', '1 retry', '2 retries']);
  expect([tone('accepted'), tone('no-edit'), tone(null), tone('interrupted')]).toEqual(['ok', 'bad', 'run', 'warn']);
});
