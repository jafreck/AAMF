import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { checkpoint, latestCheckpoint, recordCheckpoint, recordSource } from '../../src/state/checkpoints.ts';
import { completeStep, recordGateRuns, startStep } from '../../src/state/execution.ts';
import { rewindRun } from '../../src/state/operator.ts';
import { readFacts } from '../../src/state/read-model.ts';
import { claim, open } from '../../src/state/schema.ts';

function measure(count: number) {
  const root = mkdtempSync(resolve('.scale-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'run.db');
  const started = performance.now();
  using db = open(file);
  const writer = claim(db, {});
  const initial = { commit: 'empty', tree: 'empty' };
  recordSource(writer, { fingerprint: 'source', baseline: null });
  const initStep = startStep(writer, { stage: 0, kind: 'init', name: 'init', base: initial });
  completeStep(writer, initStep.id, { result: initial });
  let head = recordCheckpoint(writer, { name: 'init', stage: 0, revision: initial, stepId: initStep.id });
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
    const step = startStep(writer, {
      stage: 4,
      kind: 'verify',
      name,
      base: { commit: head.commit, tree: head.tree },
    });
    const tree = { commit: name, tree: `tree-${index}` };
    recordGateRuns(
      writer,
      step.id,
      'workspace',
      Array.from({ length: 16 }, (_, i) => ({
        name: `gate-${i}`,
        severity: 'hard' as const,
        diagnostics: `${name}: ${'e'.repeat(512)}`,
        passed: true,
        durationMs: 0,
      })),
    );
    completeStep(writer, step.id, { result: tree });
    const before = performance.now();
    head = recordCheckpoint(writer, {
      name: `cut:round-${index}`,
      stage: 4,
      revision: tree,
      parent: head.id,
      stepId: step.id,
    });
    costs.push(performance.now() - before);
  }
  const built = performance.now();
  db.exec = exec;
  db.prepare = prepare;
  const cold = open(file, true);
  try {
    expect(latestCheckpoint(cold)).toEqual(head);
    expect(checkpoint(cold, `cut:round-${count - 1}`)).toEqual(head);
  } finally {
    cold.close();
  }
  const reopened = performance.now();
  const plans = [...statements]
    .filter(sql => /FROM (checkpoints|steps|gate_runs)\b/.test(sql) && sql.includes('WHERE'))
    .flatMap(sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail)));
  expect(plans.length).toBeGreaterThan(0);
  for (const plan of plans) expect(plan).not.toMatch(/^SCAN /);
  const beforeRewind = readFacts(db);
  const checkpoints = beforeRewind.checkpoints.length;
  expect(checkpoints).toBe(count + 1);
  expect(beforeRewind.gateRuns.length).toBe(count * 16);
  const walBytes = statSync(`${file}-wal`).size;
  rewindRun(writer, `cut:round-${count - 2}`);
  expect(latestCheckpoint(db)?.name).toBe(`cut:round-${count - 2}`);
  expect(checkpoint(db, head.name)).toBeUndefined();
  expect(readFacts(db).steps.length).toBe(count + 1);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  costs.sort((a, b) => a - b);
  return {
    count,
    checks: count * 16,
    checkpoints,
    plans,
    preparations,
    sqlBytes,
    lockMs,
    buildMs: built - started,
    reopenMs: reopened - built,
    medianAcceptMs: costs[Math.floor(count / 2)],
    p95AcceptMs: costs[Math.floor(count * 0.95)],
    walBytes,
    databaseBytes: statSync(file).size,
    rssBytes: process.memoryUsage.rss(),
  };
}

it('keeps indexed lookups, bounded checkpoints and exact rewind across 10x more rounds', () => {
  const small = measure(32);
  const large = measure(320);
  expect(large.plans).toEqual(small.plans);
  expect(large.preparations).toBeLessThanOrEqual(10 * small.preparations);
  expect(large.sqlBytes).toBeLessThanOrEqual(10 * small.sqlBytes);
  console.log(JSON.stringify({ workload: 'workspace-cuts', samples: [small, large] }));
}, 60_000);
