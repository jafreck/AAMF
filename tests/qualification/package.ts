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
  const rows = db.prepare(`SELECT i.prompt,a.result,c.oid FROM invocations i
    JOIN assignments a ON a.id=i.assignment
    LEFT JOIN candidates c ON c.attempt=a.attempt
    WHERE a.result IS NOT NULL ORDER BY a.id`).all();
  assert(rows.length > 0);
  if (record) {
    assert(db.prepare("SELECT 1 FROM sessions WHERE outcome='interrupted'").get());
    const repo = join(cwd, 'target');
    for (const row of rows) {
      const result = JSON.parse(String(row.result));
      const files = Object.fromEntries((result.outputFiles ?? []).map((path: string) => [
        path,
        row.oid
          ? execFileSync('git', ['-C', repo, 'show', `${String(row.oid)}:${path}`], { encoding: 'utf8' })
          : readFileSync(join(cwd, 'checkout', path), 'utf8'),
      ]));
      writeFileSync(join(replay, `${String(row.prompt)}.json`), JSON.stringify({ result, files }));
    }
  }
  const decisions = db.prepare('SELECT name,tree,disposition FROM current ORDER BY id').all();
  assert.equal(decisions.at(-1)?.name, 'final');
  assert.equal(db.prepare("SELECT oid FROM current WHERE name='final'").get()?.oid, commit);
  assert.equal(snapshot.head.oid, commit);
  assert.deepEqual(snapshot.assurance, [{ name: 'signed', witnessed: true, atHead: true }]);
  const debt = db.prepare(`SELECT d.name,s.obligation,s.shard,s.kind,s.status,s.waiver
    FROM shard_settlements s JOIN current d ON d.attempt=s.attempt ORDER BY d.id,s.obligation`).all();
  assert(debt.some(row => row.name === 'final' && row.obligation === 'signed'));
  assert(debt.every(row => row.status === 'satisfied'));
  const proof = db.prepare(`SELECT kind,subject,actual,profile,g.name,g.passed,g.waiver FROM verifications v
    JOIN gates g ON g.verification=v.id ORDER BY v.id,g.name`).all();
  for (const name of ['cold-test', 'oracle-verify']) {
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
