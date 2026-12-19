import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { result, type Dispatch, type Source, type Verify } from '../src/contracts.ts';
import { database, deliver, migrate, preview, retrySettings } from '../src/run.ts';
import { load } from '../src/spec.ts';
import { accepted, required } from '../src/state/facts.ts';
import { prepareInvalidation } from '../src/state/recovery.ts';
import { exportSource, pendingAdoption, requestAdoption, requestExport, runIdentity } from '../src/state/operator.ts';
import { claim, open } from '../src/state/schema.ts';
import { openGit } from '../src/workspace/index.ts';

function setup() {
  const dir = resolve(`.operator-${randomUUID()}`);
  const config = join(dir, 'config.json');
  const source = join(dir, 'source');
  mkdirSync(source, { recursive: true });
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'replay'));
  writeFileSync(join(source, 'main.ts'), 'export const value = 1;\n');
  writeFileSync(config, JSON.stringify({
    projectName: 'test', source: { language: 'typescript', path: 'source' },
    target: { language: 'javascript', outputPath: 'target' },
    pipeline: { stateDir: 'state' }, agents: { runtime: 'replay', replayDir: 'replay' },
  }));
  const spec = load(config);
  const index = async (): Promise<Source> => ({
    fingerprint: 'source', root: source, overview: 'main', files: ['main.ts'], context: async () => 'main',
  });
  const dispatch: Dispatch = async (a, env) => {
    const success = { status: 'pass', summary: 'ok' };
    if (a.role === 'architect') return result.parse({ ...success, plan: {
      architecture: 'library', obligations: [{ id: 'same', description: 'same output' }],
      units: [{ id: 'app', mode: 'serial', root: '.', contract: 'export value',
        tasks: [{ id: 'port', paths: ['value.js'], sources: ['main.ts'], obligations: ['same'], description: 'port' }] }],
      finalization: { tests: ['value.test.js'], documentation: ['README.md'] },
    } });
    if (a.role === 'implementer') {
      writeFileSync(join(env.cwd, 'value.js'), 'export const value = 1;\n');
      return result.parse({ ...success, outputFiles: ['value.js'] });
    }
    if (a.role === 'auditor') return result.parse({ ...success, checkedFiles: a.scope, witnessed: a.obligations,
      citations: a.obligations.map(id => ({ id, path: 'value.js', reason: 'export' })) });
    return result.parse({ ...success, outputFiles: [] });
  };
  const verify: Verify = async ({ scope }) => [{ name: scope, passed: true, durationMs: 0, diagnostics: '' }];
  const adapters = { dispatch, index, verify };
  function cli(...args: string[]) {
    const child = spawnSync(process.execPath, ['src/index.ts', '-c', config, ...args], { encoding: 'utf8', timeout: 20000 });
    if (child.error) throw child.error;
    return child;
  }
  return { spec, adapters, cli, source, file: database(spec), signal: AbortSignal.timeout(55000) };
}

it('previews without initializing the target, rejects bad stops and emits structured preflight failures', () => {
  const { spec, source, cli } = setup();
  const dry = cli('run', '--dry-run', '--until', 'unit:app');
  expect(dry.status, dry.stderr).toBe(0);
  expect(JSON.parse(dry.stdout)).toMatchObject({ executed: false, until: 'unit:app' });
  expect(cli('run', '--dry-run', '--until', 'unit:../app').stderr).toMatch(/Invalid --until/);
  expect(cli('resume', '--from-safe-point', 'init').stderr).toMatch(/No run/);
  rmSync(source, { recursive: true });
  const failure = cli('preflight', '--json', '--skip-index');
  expect(failure.status).toBe(1);
  expect(JSON.parse(failure.stdout)).toMatchObject({ ok: false });
  expect(failure.stderr).toMatch(/source directory/);
  expect(existsSync(spec.target.outputPath)).toBe(false);
  expect(existsSync(spec.pipeline.stateDir)).toBe(false);
}, 30000);

it('cancels before acceptance, releases ownership and resumes with no invented decisions', async () => {
  const { spec, adapters, file, signal } = setup();
  const stop = new AbortController();
  await expect(migrate(spec, 'run', 'init', stop.signal, { ...adapters, index: async () => {
    stop.abort();
    return adapters.index();
  } })).rejects.toThrow();
  {
    using db = open(file, true);
    expect(runIdentity(db)?.owner).toBeNull();
    expect(db.prepare('SELECT outcome FROM sessions').get()?.outcome).toBe('cancelled');
    expect(accepted(db, 'init')).toBeUndefined();
  }
  const init = await migrate(spec, 'resume', 'init', signal, adapters);
  expect(init.name).toBe('init');
  expect((await migrate(spec, { rewind: 'init' }, 'init', signal, adapters)).id).toBe(init.id);
}, 15000);

it('overrides model routing and appends guidance for the retry session only', () => {
  const original = structuredClone(setup().spec);
  original.agents.byRole.implementer = { model: 'old' };
  original.agents.retryEscalation = { model: 'old-escalation', onAttempt: 2 };
  original.guidance.push('first');
  const next = retrySettings(original, { retry: 'port', model: 'new', guidance: ['second'] });
  expect(next.agents.byRole.implementer?.model).toBe('new');
  expect(next.agents.retryEscalation?.model).toBe('new');
  expect(next.agents.tiers.balanced?.model).toBe('new');
  expect(next.guidance).toEqual(['first', 'second']);
  expect(original.agents.byRole.implementer.model).toBe('old');
  expect(original.guidance).toEqual(['first']);
});

it('journals observed refs, CAS failures and immutable sources without retrying interrupted delivery', async () => {
  const { spec, adapters, file, signal, cli } = setup();
  const init = await migrate(spec, 'run', 'init', signal, adapters);
  const ref = 'refs/heads/review';
  const first = cli('export', 'safe:init', '--ref', ref);
  expect(first.status, first.stderr).toBe(0);
  const absent = '0'.repeat(init.commit.length);
  await expect(deliver(spec, 'head', ref, absent)).rejects.toThrow(/compare-and-swap/);
  await deliver(spec, 'head', ref);
  {
    using db = open(file);
    expect(db.prepare('SELECT expected,source,acceptance,error IS NOT NULL failed FROM exports ORDER BY id').all()).toEqual([
      { expected: absent, source: 'safe:init', acceptance: init.id, failed: 0 },
      { expected: absent, source: 'head', acceptance: init.id, failed: 1 },
      { expected: init.commit, source: 'head', acceptance: init.id, failed: 0 },
    ]);
    requestExport(db, 'head', init, 'refs/tags/interrupted', absent);
  }
  await migrate(spec, 'resume', 'init', signal, adapters);
  using db = open(file, true);
  expect(db.prepare('SELECT count(*) n FROM exports WHERE ended IS NULL').get()?.n).toBe(1);
  expect(execFileSync('git', ['tag'], { cwd: spec.target.outputPath, encoding: 'utf8' })).toBe('');
}, 30000);

const patch = `--- a/value.js
+++ b/value.js
@@ -1 +1 @@
-export const value = 1;
+export const value = 2;
`;

it('retains a cancelled adoption for re-verification and does not publish a failed boundary check', async () => {
  const { spec, adapters, file, signal } = setup();
  const published = await migrate(spec, 'run', 'unit:app', signal, adapters);
  const stop = new AbortController();
  await expect(migrate(spec, { adopt: patch }, 'final', stop.signal, {
    ...adapters, verify: async () => {
      stop.abort(new Error('Pause adoption'));
      stop.signal.throwIfAborted();
      return [];
    },
  })).rejects.toThrow('Pause adoption');
  {
    using db = open(file, true);
    expect(required(db)).toEqual(published);
    expect(pendingAdoption(db)?.base).toBe(published.id);
  }
  const scopes: string[] = [];
  await expect(migrate(spec, 'resume', 'final', signal, {
    ...adapters, verify: async ({ scope, units }) => {
      expect(units?.map(unit => unit.id)).toEqual(['app']);
      scopes.push(scope);
      return [{ name: `${scope}-boundary:app`, passed: scope !== 'cold', diagnostics: 'contract changed', durationMs: 1 }];
    },
  })).rejects.toThrow('contract changed');
  expect(scopes).toEqual(['workspace', 'cold']);
  using db = open(file, true);
  expect(pendingAdoption(db)).toBeUndefined();
  expect(required(db)).toEqual(published);
  expect(() => exportSource(db, 'safe:adopted')).toThrow(/Unknown active boundary/);
}, 30000);

it('rechecks adoption on resume from the pinned intent, leaves the unit version unchanged and records retry scope', async () => {
  const { spec, adapters, file, signal } = setup();
  const published = await migrate(spec, 'run', 'unit:app', signal, adapters);
  const oracle = await migrate(spec, 'resume', 'oracle', signal, adapters);
  const retry = { retry: 'port', model: 'operator-model', guidance: ['use a constant'] };
  expect(await preview(spec, retry, 'unit:app')).toMatchObject({ invalidation: { tasks: ['port'], units: ['app'] } });
  await expect(migrate(spec, { adopt: patch }, 'final', signal, {
    ...adapters, verify: async () => [{ name: 'oracle', passed: false, diagnostics: 'wrong answer', durationMs: 0 }],
  })).rejects.toThrow(/wrong answer/);
  {
    using db = open(file);
    expect(required(db)).toEqual(oracle);
    const writer = claim(db, spec);
    await using git = await openGit(spec, writer.runId);
    const candidate = await git.adopt(oracle, { diff: patch }, ['value.js']);
    await git.pin(candidate);
    requestAdoption(writer, oracle, candidate, 'manual fix');
  }
  await expect(migrate(spec, retry, 'unit:app', signal, adapters)).rejects.toThrow(/Pending transition/);
  const adopted = await migrate(spec, 'resume', 'final', signal, adapters);
  {
    using db = open(file, true);
    expect(exportSource(db, 'safe:adopted')).toEqual(adopted);
    expect(exportSource(db, 'unit:app@v1')).toEqual(published);
    expect(pendingAdoption(db)).toBeUndefined();
    expect(accepted(db, 'oracle')).toBeUndefined();
    expect(accepted(db, 'final')).toBeUndefined();
    expect(runIdentity(db)?.generation).toBe(2);
  }
  {
    // Simulate a crash with an unsafe retained delta: its preimage exists only
    // after Stage 3, not on the skeleton that a retry would install.
    using db = open(file);
    const writer = prepareInvalidation(claim(db, spec), retry);
    db.prepare('INSERT INTO recovery_inputs VALUES(?,?,?,?)').run(writer.generation, 'app', 'port', adopted.id);
  }
  await expect(migrate(spec, 'resume', 'unit:app', signal, adapters)).rejects.toThrow(/from-safe-point skeleton/);
  {
    using db = open(file, true);
    expect(required(db)).toEqual(adopted);
  }
  await migrate(spec, retry, 'unit:app', signal, adapters);
  using db = open(file, true);
  expect(db.prepare('SELECT target,model,guidance FROM retry_options').get())
    .toEqual({ target: 'port', model: 'operator-model', guidance: '["use a constant"]' });
  expect(exportSource(db, 'unit:app@v2').id).not.toBe(published.id);
  expect(() => exportSource(db, 'safe:adopted')).toThrow(/Unknown active boundary/);
}, 60000);
