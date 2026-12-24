import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { accept, invalidate } from '../../src/state/accept.ts';
import { accepted, required } from '../../src/state/identity.ts';
import { claim, open } from '../../src/state/schema.ts';
import { verifyEnd, verifyStart } from '../../src/state/verification.ts';
import { begin, recordCandidate } from '../../src/state/work.ts';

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
  const plans = [...statements].filter(sql => /FROM (decisions|verifications)\b/.test(sql) && /WHERE/.test(sql))
    .flatMap(sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail)));
  expect(plans.length).toBeGreaterThan(0);
  const members = Number(db.prepare("SELECT coalesce(sum(json_array_length(lineage_json,'$.members')),0) n FROM decisions").get()?.n);
  expect(members).toBeLessThanOrEqual(count + 1);
  expect(db.prepare('SELECT coalesce(sum(json_array_length(gates_json)),0) n FROM verifications').get()?.n).toBe(count * 16);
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
