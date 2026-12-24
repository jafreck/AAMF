import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { initialize } from './fixture.ts';
import { deliver, install } from './install.ts';

using product = install();
const { root, executable, env } = product;
const cwd = join(root, 'migration');
const state = join(cwd, 'state');
const file = join(state, 'run.db');
const replay = join(root, 'replay');
const fixture = join(root, 'fixture.ts');
copyFileSync(join(import.meta.dirname, 'fixture.ts'), fixture);
chmodSync(fixture, 0o755);
mkdirSync(replay);
const cli = (...args: string[]) => execFileSync(executable, args, { cwd, env, encoding: 'utf8', timeout: 120_000 });

async function interrupt() {
  using reader = new DatabaseSync(file, { readOnly: true });
  const active = reader.prepare('SELECT 1 FROM sessions WHERE outcome IS NULL');
  const child = spawn(executable, ['resume'], { cwd, env, stdio: 'inherit' });
  const exit = once(child, 'exit');
  try {
    const signal = AbortSignal.timeout(30_000);
    while (!active.get()) {
      assert.equal(child.exitCode, null, 'CLI exited without claiming the run');
      await setTimeout(5, undefined, { signal });
    }
    child.kill('SIGKILL');
    assert.deepEqual(await exit, [null, 'SIGKILL']);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}

function inspect(record: boolean) {
  const snapshot = JSON.parse(cli('inspect'));
  const commit = deliver(cwd, cli);
  using db = new DatabaseSync(file, { readOnly: true });
  const rows = db.prepare(`SELECT i.prompt,a.result FROM invocations i
    JOIN assignments a ON a.id=i.assignment ORDER BY a.id`).all();
  assert(rows.length > 0);
  if (record) {
    assert(db.prepare("SELECT 1 FROM sessions WHERE outcome='interrupted'").get());
    for (const row of rows) {
      const result = JSON.parse(String(row.result));
      const files = Object.fromEntries((result.outputFiles ?? []).map((path: string) =>
        [path, readFileSync(join(cwd, 'checkout', path), 'utf8')]));
      writeFileSync(join(replay, `${String(row.prompt)}.json`), JSON.stringify({ result, files }));
    }
  }
  const decisions = db.prepare(`SELECT w.name,d.tree,d.disposition FROM decisions d JOIN work_items w ON w.id=d.work
    WHERE d.active=1 ORDER BY d.id`).all();
  assert.equal(decisions.at(-1)?.name, 'final');
  assert.equal(db.prepare(`SELECT d.oid FROM decisions d JOIN work_items w ON w.id=d.work
    WHERE d.active=1 AND w.name='final'`).get()?.oid, commit);
  assert.equal(snapshot.head.oid, commit);
  assert.deepEqual(snapshot.assurance, [{ name: 'signed', witnessed: true, atHead: true }]);
  const activeByAttempt = new Map(db.prepare(`SELECT d.id,d.attempt,w.name FROM decisions d JOIN work_items w ON w.id=d.work
    WHERE d.active=1`).all().map(r => [Number(r.attempt), { id: Number(r.id), name: String(r.name) }]));
  const debt = db.prepare('SELECT state_json FROM convergence_rounds').all()
    .flatMap(r => {
      const parsed: { settlements?: { attempt: number; obligation: string; shard: string; kind: string; status: string; waiver: string | null }[] } =
        JSON.parse(String(r.state_json));
      return parsed.settlements ?? [];
    })
    .filter(s => activeByAttempt.has(s.attempt))
    .map(s => ({ ...s, name: activeByAttempt.get(s.attempt)!.name, did: activeByAttempt.get(s.attempt)!.id }))
    .sort((a, b) => a.did - b.did || a.obligation.localeCompare(b.obligation));
  assert(debt.some(row => row.name === 'final' && row.obligation === 'signed'));
  assert(debt.every(row => row.status === 'satisfied'));
  const proof = db.prepare('SELECT id,kind,subject,actual,profile,gates_json FROM verifications ORDER BY id').all()
    .flatMap(v => {
      const gates: { name: string; passed: boolean; waiver?: string }[] = JSON.parse(String(v.gates_json));
      return gates.sort((a, b) => a.name.localeCompare(b.name))
        .map(g => ({ kind: v.kind, subject: v.subject, actual: v.actual, profile: v.profile,
          name: g.name, passed: g.passed ? 1 : 0, waiver: g.waiver ?? null }));
    });
  for (const name of ['cold-test', 'oracle-verify', 'oracle-mutation']) {
    assert(proof.some(row => row.name === name && row.passed === 1), `Missing ${name}`);
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  return { decisions, proof, debt, commit, dispatches: rows.length };
}

initialize(cwd, { runtime: 'claude-code', cliCommand: fixture });
assert.match(cli('--help'), /resume/);
cli('run', '--until', 'plan');
await interrupt();
rmSync(join(state, 'workspaces'), { recursive: true, force: true });
cli('resume');
const archive = join(root, 'backup');
const target = join(cwd, 'target');
execFileSync('git', ['-C', target, 'gc', '--quiet', '--prune=now']);
cli('backup', archive);
for (const path of [target, state]) rmSync(path, { recursive: true });
cli('restore', archive);
cli('resume');
const expected = inspect(true);
rmSync(cwd, { recursive: true });
rmSync(fixture);
initialize(cwd, { runtime: 'replay', replayDir: replay });
cli('run');
assert.deepEqual(inspect(false), expected, 'Replay diverged from the recorded migration');
console.log(JSON.stringify({ integrity: product.integrity, commit: expected.commit,
  decisions: expected.decisions.length, checks: expected.proof.length, dispatches: expected.dispatches }));
