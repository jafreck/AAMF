import { execFileSync, fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { schema } from '../src/spec.ts';
import { claim, finish, open, write } from '../src/state/schema.ts';
import { openGit } from '../src/workspace/index.ts';

function directory() {
  const root = mkdtempSync(resolve('.qualification-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

it.each(['pending', 'settled'])('restarts after killing the WAL writer with a %s dispatch', async phase => {
  const root = directory();
  const file = join(root, 'state', 'run.db');
  const worker = join(import.meta.dirname, 'qualification/writer.ts');
  const child = fork(worker, [root, phase], { execArgv: [] });
  const exit = once(child, 'exit');
  try {
    const ready = once(child, 'message', { signal: AbortSignal.timeout(10_000) });
    expect((await Promise.race([ready, exit]))[0]).toBe('writing');
    using reader = open(file, true);
    reader.exec('BEGIN');
    expect(reader.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
    expect(reader.prepare('SELECT outcome FROM sessions').get()?.outcome).toBeNull();
    const contender = spawnSync(process.execPath, [worker, root, 'recover'], { encoding: 'utf8', timeout: 5000 });
    expect(contender.stderr).toMatch(/locked/i);
    expect(contender.status).not.toBe(0);
    child.kill('SIGKILL');
    expect(await exit).toEqual([null, 'SIGKILL']);
    execFileSync(process.execPath, [worker, root, 'recover'], { timeout: 10_000 });
    expect(reader.prepare('SELECT outcome FROM sessions').all()).toEqual([{ outcome: null }]);
    reader.exec('COMMIT');
    expect(reader.prepare('SELECT outcome FROM sessions ORDER BY rowid').all())
      .toEqual([{ outcome: 'interrupted' }, { outcome: 'paused' }]);
    expect(reader.prepare('SELECT outcome FROM attempts').all()).toEqual([{ outcome: 'interrupted' }]);
    expect(reader.prepare('SELECT input,output,cost,error FROM invocations').all()).toEqual([
      phase === 'pending' ? { input: null, output: null, cost: null, error: 'interrupted' }
        : { input: 12, output: 3, cost: null, error: null },
    ]);
    expect(reader.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}, 30_000);

it('recovers the last complete transaction on SQLITE_FULL without consuming a revision', () => {
  const file = join(directory(), 'ledger.db');
  {
    using db = open(file);
    const writer = claim(db, {});
    const revision = db.prepare('SELECT revision FROM run').get();
    const pages = Number(db.prepare('PRAGMA page_count').get()!.page_count);
    db.exec(`PRAGMA max_page_count=${pages}`);
    expect(() => write(writer, connection => {
      connection.exec("UPDATE sessions SET outcome='completed'; UPDATE sessions SET error=hex(zeroblob(1048576))");
    })).toThrow(/full/i);
    expect(db.isTransaction).toBe(false);
    expect(db.prepare('SELECT revision FROM run').get()).toEqual(revision);
  }
  using db = open(file);
  expect(db.prepare('SELECT outcome,error FROM sessions').all()).toEqual([{ outcome: null, error: null }]);
  finish(claim(db, {}), 'paused');
  expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
});

it('recreates binary and executable content after Git GC and loss of disposable checkouts', async () => {
  const root = directory();
  const target = join(root, 'target');
  const spec = schema.parse({
    projectName: 'native', source: { language: 'ts', path: join(root, 'source') },
    target: { language: 'js', outputPath: target }, pipeline: { stateDir: join(root, 'state') },
  });
  await using git = await openGit(spec, 'retention');
  const base = await git.initial();
  const bytes = Buffer.from([0, 1, 13, 10, 255]);
  const revision = await git.checkout(base, async cwd => {
    writeFileSync(join(cwd, 'asset'), bytes, { mode: 0o755 });
    return git.snapshot(cwd, base, ['asset'], 'binary');
  });
  await git.pin(revision);
  rmSync(join(root, 'state', 'workspaces'), { recursive: true, force: true });
  execFileSync('git', ['-C', target, 'gc', '--prune=now', '--quiet']);
  await using recovered = await openGit(spec, 'retention');
  await recovered.check(revision);
  await recovered.exportRef(revision, 'refs/heads/qualified');
  expect(execFileSync('git', ['-C', target, 'show', 'qualified:asset'])).toEqual(bytes);
  expect(execFileSync('git', ['-C', target, 'ls-tree', 'qualified', 'asset'], { encoding: 'utf8' })).toMatch(/^100755 /);
}, 20_000);
