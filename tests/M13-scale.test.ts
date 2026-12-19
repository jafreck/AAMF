import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { PriorityWorkerPool, step } from '@cadre-dev/framework/flow';
import { expect, it, onTestFinished } from 'vitest';
import { runGraph } from '../src/migration/graph.ts';
import { accept, invalidate } from '../src/state/accept.ts';
import { accepted, begin, recordCandidate, required, verifyEnd, verifyStart } from '../src/state/facts.ts';
import { claim, open } from '../src/state/schema.ts';

function measure(count: number) {
  const root = mkdtempSync(resolve('.scale-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'run.db');
  const started = performance.now();
  using db = open(file);
  const writer = claim(db, {});
  const start = begin(writer, { name: 'init', stage: 0, stream: 'head', policy: 'init', scope: [], dependencies: [] });
  const initial = { commit: 'empty', tree: 'empty' };
  recordCandidate(writer, start, initial, initial);
  let head = accept(writer, start, {
    disposition: 'administrative', boundary: 'init', source: { fingerprint: 'source', baseline: null },
  });
  const costs: number[] = [];
  const statements = new Set<string>();
  const prepare = db.prepare.bind(db);
  const exec = db.exec.bind(db);
  let sqlBytes = 0, preparations = 0, lockedAt = 0, lockMs = 0;
  db.prepare = sql => {
    preparations++;
    sqlBytes += Buffer.byteLength(sql);
    statements.add(sql);
    return prepare(sql);
  };
  db.exec = sql => {
    exec(sql);
    if (sql === 'BEGIN IMMEDIATE') lockedAt = performance.now();
    if (sql === 'COMMIT') lockMs += performance.now() - lockedAt;
  };
  for (let index = 0; index < count; index++) {
    const name = `round-${index}`;
    const job = begin(writer, {
      name, stage: 4, stream: 'head', policy: 'workspace', base: head, scope: ['.'], dependencies: [],
    });
    const tree = { commit: name, tree: `tree-${index}` };
    recordCandidate(writer, job, tree, tree);
    const check = verifyStart(writer, job, 'workspace', tree, tree);
    verifyEnd(writer, check, Array.from({ length: 16 }, (_, i) => ({
      name: `gate-${i}`, diagnostics: `${name}: ${'e'.repeat(512)}`, passed: true, durationMs: 0,
    })));
    const before = performance.now();
    head = accept(writer, job, { disposition: 'publish', boundary: `cut:round-${index}` });
    costs.push(performance.now() - before);
  }
  const built = performance.now();
  db.exec = exec;
  db.prepare = prepare;
  const cold = open(file, true);
  try {
    expect(required(cold)).toEqual(head);
    expect(accepted(cold, `round-${count - 1}`)).toEqual(head);
  } finally {
    cold.close();
  }
  const reopened = performance.now();
  const plans = [...statements].filter(sql => /FROM (tips|slots|verifications)\b/.test(sql))
    .flatMap(sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail)));
  expect(plans.length).toBeGreaterThan(0);
  for (const plan of plans) expect(plan).not.toMatch(/^SCAN /);
  const members = Number(db.prepare('SELECT count(*) n FROM members').get()?.n);
  expect(members).toBeLessThanOrEqual(count + 1);
  expect(db.prepare('SELECT count(*) n FROM gates').get()?.n).toBe(count * 16);
  const walBytes = statSync(`${file}-wal`).size;
  invalidate(writer, { rewind: `cut-${count - 1}` });
  expect(required(db).name).toBe(`round-${count - 2}`);
  expect(accepted(db, head.name)).toBeUndefined();
  expect(db.prepare('SELECT count(*) n FROM decisions').get()?.n).toBe(count + 1);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  costs.sort((a, b) => a - b);
  return {
    count, checks: count * 16, members, plans, preparations, sqlBytes, lockMs, buildMs: built - started, reopenMs: reopened - built,
    medianAcceptMs: costs[Math.floor(count / 2)], p95AcceptMs: costs[Math.floor(count * 0.95)],
    walBytes, databaseBytes: statSync(file).size, rssBytes: process.memoryUsage.rss(),
  };
}

it('keeps indexed lookups, bounded cut membership and exact sparse rewind across 10x more rounds', () => {
  const small = measure(32);
  const large = measure(320);
  expect(large.plans).toEqual(small.plans);
  expect(large.preparations).toBeLessThanOrEqual(10 * small.preparations);
  expect(large.sqlBytes).toBeLessThanOrEqual(10 * small.sqlBytes);
  console.log(JSON.stringify({ workload: 'workspace-cuts', samples: [small, large] }));
}, 60_000);

it.each([1, 4])('bounds high fan-out, joins every sibling and drains at width %i', async width => {
  const pool = new PriorityWorkerPool(width);
  const services = { pool, spec: { agents: { concurrency: width } } };
  for (const count of [32, 320]) {
    const start = performance.now();
    let active = 0, peak = 0;
    const complete = new Set<string>();
    const nodes = Array.from({ length: count }, (_, index) => step<typeof services>({
      id: `task-${index}`, run: async () => {
        peak = Math.max(peak, ++active);
        await setImmediate();
        active--;
        complete.add(`task-${index}`);
      },
    }));
    const joined = step<typeof services>({
      id: 'join', dependsOn: nodes.map(node => node.id), run: () => {
        expect(complete.size).toBe(count);
        expect(active).toBe(0);
      },
    });
    await runGraph('fan-out', [...nodes, joined], services, AbortSignal.timeout(10_000), true);
    expect(peak).toBe(width);
    expect(complete.size).toBe(count);
    console.log(JSON.stringify({ workload: 'fan-out', count, width, peak, elapsedMs: performance.now() - start }));
  }
}, 30_000);

it('cancels at capacity, drains admitted work and leaves the worker pool reusable', async () => {
  const controller = new AbortController();
  const pool = new PriorityWorkerPool(2);
  const services = { pool, spec: { agents: { concurrency: 2 } } };
  let entered = 0, drained = 0;
  const nodes = Array.from({ length: 32 }, (_, index) => step<typeof services>({
    id: `task-${index}`, run: async ctx => {
      if (++entered === 2) controller.abort();
      if (!ctx.signal.aborted) await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve()));
      await setImmediate();
      drained++;
    },
  }));
  await expect(runGraph('cancel', nodes, services, controller.signal, true)).rejects.toThrow();
  expect(entered).toBe(2);
  expect(drained).toBe(entered);
  await expect(pool.run(0, async () => 'reused', AbortSignal.timeout(2000))).resolves.toBe('reused');
});
