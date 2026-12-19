import { expect, test } from 'vitest';
import type { Flow, FlowGroup, FlowNode, State, Usage } from '../src/observability/model.ts';
import { clock, coverage, count, duration, measured, money, plural, tone } from '../src/observability/scene/format.ts';
import { layout, type Item } from '../src/observability/scene/layout.ts';
import { defaultOpen, openAllLimit, rebind, scene, signature, size } from '../src/observability/scene/scene.ts';

const item = (id: string, w = 100, h = 40): Item => ({ id, w, h });

function overlaps(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

test('layout places layers left to right in dependency order without overlap', () => {
  const items = ['a', 'b', 'c', 'd', 'e'].map(id => item(id));
  const edges = [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd'], ['d', 'e']] as const;
  const result = layout(items, edges);
  const at = (id: string) => result.pos.get(id)!;
  expect(at('a').x).toBeLessThan(at('b').x);
  expect(at('b').x).toBe(at('c').x);
  expect(at('c').x).toBeLessThan(at('d').x);
  expect(at('d').x).toBeLessThan(at('e').x);
  const boxes = items.map(i => ({ ...at(i.id), w: i.w, h: i.h }));
  for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) expect(overlaps(a, b)).toBe(false);
  for (const box of boxes) {
    expect(box.x + box.w).toBeLessThanOrEqual(result.width);
    expect(box.y + box.h).toBeLessThanOrEqual(result.height);
  }
  expect(result.routes.map(r => `${r.from.join()}>${r.to}`).sort()).toEqual(edges.map(([from, to]) => `${from}>${to}`).sort());
  expect(result.routes.every(r => r.arrow && r.from.length === 1)).toBe(true);
  expect(layout(items, edges)).toEqual(result);
});

test('layout runs top to bottom when vertical and survives cycles, repeats and unknown edges', () => {
  const items = [item('a'), item('b'), item('c')];
  const down = layout(items, [['a', 'b']], { vertical: true });
  expect(down.pos.get('a')!.y).toBeLessThan(down.pos.get('b')!.y);

  const cyclic = layout(items, [['a', 'b'], ['b', 'c'], ['c', 'a'], ['a', 'b'], ['a', 'missing']]);
  expect([...cyclic.pos.keys()].sort()).toEqual(['a', 'b', 'c']);
  expect(Number.isFinite(cyclic.width) && Number.isFinite(cyclic.height)).toBe(true);
  expect(layout([], [])).toMatchObject({ width: 0, height: 0 });
});

test('a long layer wraps into columns so a wide fan-out stays compact', () => {
  const items = Array.from({ length: 40 }, (_, i) => item(`n${i}`, 100, 40));
  const edges = items.map(i => ['root', i.id] as const);
  const wrapped = layout([item('root'), ...items], edges, { column: 400 });
  const columns = new Set(items.map(i => wrapped.pos.get(i.id)!.x));
  expect(columns.size).toBeGreaterThan(1);
  expect(wrapped.height).toBeLessThan(40 * 54);
  const boxes = items.map(i => ({ ...wrapped.pos.get(i.id)!, w: i.w, h: i.h }));
  for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) expect(overlaps(a, b)).toBe(false);
});

test('layout handles thousands of nodes without overlap', () => {
  const items = Array.from({ length: 3000 }, (_, i) => item(`n${i}`));
  const edges = items.flatMap((_, i) => (i < 1 ? [] : [[`n${Math.floor((i - 1) / 3)}`, `n${i}`] as const]));
  const start = performance.now();
  const result = layout(items, edges);
  expect(performance.now() - start).toBeLessThan(2000);
  const rows = Map.groupBy(items, i => result.pos.get(i.id)!.x);
  for (const column of rows.values()) {
    const ys = column.map(i => result.pos.get(i.id)!.y).sort((a, b) => a - b);
    for (let i = 1; i < ys.length; i++) expect(ys[i] - ys[i - 1]).toBeGreaterThanOrEqual(40);
  }
});

test('layout draws only the edges that no longer path implies, so dense dependencies stay fast', () => {
  const items = [item('root'), ...Array.from({ length: 1000 }, (_, i) => item(`n${i}`))];
  const edges = items.slice(1).flatMap((it, i) => [['root', it.id] as const, ...(i ? [[`n${i - 1}`, it.id] as const] : [])]);
  const start = performance.now();
  const result = layout(items, edges);
  expect(performance.now() - start).toBeLessThan(2000);
  expect(result.routes.map(r => `${r.from.join()}>${r.to}`).sort()).toEqual(edges.filter(([from, to]) => from !== 'root' || to === 'n0')
    .map(([from, to]) => `${from}>${to}`).sort());
});

test('long edges into one target share a lane, so a wide fan-in stays linear', () => {
  const depth = 60;
  const chain = Array.from({ length: depth }, (_, i) => item(`c${i}`));
  const leaves = Array.from({ length: 2000 }, (_, i) => item(`l${i}`));
  const edges = [
    ...chain.map((c, i) => [i ? `c${i - 1}` : 'root', c.id] as const), [`c${depth - 1}`, 'sink'] as const,
    ...leaves.flatMap(l => [['root', l.id] as const, [l.id, 'sink'] as const]),
  ];
  const start = performance.now();
  const result = layout([item('root'), ...chain, ...leaves, item('sink')], edges);
  expect(performance.now() - start).toBeLessThan(2000);
  const into = result.routes.filter(r => r.to === 'sink');
  expect(into.filter(r => r.arrow).map(r => r.from.length).sort((a, b) => a - b)).toEqual([1, 2000]);
  expect(into.filter(r => !r.arrow)).toHaveLength(1999);
  expect(into.filter(r => !r.arrow).every(r => r.points.length === 2)).toBe(true);
  expect(result.routes.reduce((n, r) => n + r.points.length, 0)).toBeLessThan(4 * edges.length);
  const carried = new Set(result.routes.flatMap(r => r.from.map(from => `${from}>${r.to}`)));
  expect(edges.every(([from, to]) => carried.has(`${from}>${to}`))).toBe(true);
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

test('the scene frames every group, places open nodes inside their frame, and wires recorded edges', () => {
  const flow = sample();
  const built = scene(flow, new Set(['unit:u']));
  expect(built.frames.map(f => [f.group.id, f.open])).toEqual([['unit:u', true], ['unit:v', false], ['stage:4', false]]);
  const frame = built.frames[0];
  expect(built.nodes.map(p => p.node.id)).toEqual(['a', 'b']);
  for (const p of built.nodes) {
    expect(p.x).toBeGreaterThanOrEqual(frame.x);
    expect(p.y).toBeGreaterThanOrEqual(frame.y + size.head);
    expect(p.x + p.w).toBeLessThanOrEqual(frame.x + frame.w);
    expect(p.y + p.h).toBeLessThanOrEqual(frame.y + frame.h);
  }
  expect(built.wires.filter(w => w.inner).map(w => `${w.from.join()}>${w.to}`)).toEqual(['a>b']);
  expect(built.wires.filter(w => !w.inner).map(w => `${w.from.join()}>${w.to}`).sort()).toEqual(['unit:u>unit:v', 'unit:v>stage:4']);
  const closed = scene(flow, new Set());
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

test('a layout is reused for a newer flow of the same shape and rebuilt when the shape changes', () => {
  const flow = sample();
  const open = new Set(['unit:u']);
  const key = signature(flow, open);
  const newer = sample();
  newer.nodes[2] = { ...newer.nodes[2], state: 'done' };
  newer.groups[1] = { ...newer.groups[1], state: 'done' };
  expect(signature(newer, open)).toBe(key);
  const reused = rebind(scene(flow, open), newer);
  expect(reused.frames[1].group.state).toBe('done');
  expect(reused.nodes[0].node).toBe(newer.nodes[0]);
  expect(reused.frames[0].x).toBe(scene(flow, open).frames[0].x);

  expect(signature(flow, new Set(['unit:u', 'unit:v']))).not.toBe(key);
  expect(signature({ ...flow, links: [] }, open)).not.toBe(key);
  expect(signature({ ...flow, nodes: [...flow.nodes, node('d', 'unit:u')] }, open)).not.toBe(key);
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
