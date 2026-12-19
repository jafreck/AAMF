import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDispatch } from '../src/agents/index.ts';
import { contracts } from '../src/agents/roles.ts';
import type { Accounting, Assignment, Environment } from '../src/contracts.ts';
import { schema, type Spec } from '../src/spec.ts';

const work: Assignment = {
  role: 'implementer', workId: 'port/parser', attempt: 1, source: 'source-id', plan: 'plan-id',
  target: 'tree-id', scope: ['lib'], obligations: ['roundtrip'], contract: 'parse',
  architecture: 'library', instructions: 'translate', context: '例\n', findings: [],
};
const pass = { status: 'pass', summary: 'ported' };
let env: Environment;
let spec: Spec;
let root: string;
const accounting = {
  start: vi.fn<Accounting['start']>(() => randomUUID()),
  finish: vi.fn<Accounting['finish']>(),
};

beforeEach(() => {
  vi.clearAllMocks();
  root = resolve(`.fixture-${randomUUID()}`);
  env = { sourceRoot: join(root, 'src'), cwd: join(root, 'checkout'), signal: new AbortController().signal };
  for (const dir of [env.cwd, env.sourceRoot]) mkdirSync(dir, { recursive: true });
  spec = schema.parse({
    projectName: 'Example', source: { path: env.sourceRoot, language: 'c' },
    target: { outputPath: env.cwd, language: 'rust' }, pipeline: { stateDir: join(root, 'state') },
    agents: { runtime: 'replay', replayDir: join(root, 'replay') },
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function record(value: unknown, role = work.role) {
  const dir = join(root, 'replay');
  mkdirSync(dir, { recursive: true });
  const { architecture, ...suffix } = work;
  const prompt = contracts(spec, []).get(role)!.prefix + JSON.stringify(architecture) +
    '\nAssignment JSON:\n' + JSON.stringify({ ...suffix, role });
  const key = createHash('sha256').update(prompt).digest('hex');
  writeFileSync(join(dir, `${key}.json`), JSON.stringify(value));
}

it('replays actual keyed files, verifies exact prompt hashes and records measured usage only', async () => {
  const dispatch = createDispatch(spec, []);
  const usage = { input: 28, output: 3, cacheRead: 18, cacheWrite: 1 };
  record({ result: pass, files: { 'lib/main.rs': 'fn main() {}' }, usage });
  await expect(dispatch(work, env, accounting)).resolves.toMatchObject(pass);
  expect(readFileSync(join(env.cwd, 'lib/main.rs'), 'utf8')).toBe('fn main() {}');
  expect(accounting.finish).toHaveBeenCalledWith(accounting.start.mock.results[0].value, usage, undefined);
  record({ result: pass, files: { 'lib/main.rs': null } });
  await expect(dispatch({ ...work, context: 'changed' }, env, accounting)).rejects.toThrow('ENOENT');
  expect(existsSync(join(env.cwd, 'lib/main.rs'))).toBe(true);
  await dispatch(work, env, accounting);
  expect(existsSync(join(env.cwd, 'lib/main.rs'))).toBe(false);
  expect(accounting.finish.mock.calls.at(-1)?.[1]).toEqual({});
});

it('rejects write-through links, read-only writes and invalid role outputs before applying edits', async () => {
  const dispatch = createDispatch(spec, []);
  symlinkSync(env.sourceRoot, join(env.cwd, 'lib'), 'dir');
  record({ result: pass, files: { 'lib/main.rs': 'escaped' } });
  await expect(dispatch(work, env, accounting)).rejects.toThrow('Unsafe replay directory');
  expect(existsSync(join(env.sourceRoot, 'main.rs'))).toBe(false);
  record({ result: pass, files: { 'forbidden': 'bad' } }, 'auditor');
  await expect(dispatch({ ...work, role: 'auditor' }, env, accounting)).rejects.toThrow('Read-only');
  record({ result: pass }, 'architect');
  await expect(dispatch({ ...work, role: 'architect' }, env, accounting)).rejects.toThrow(/plan/);
  record({ result: { ...pass, witnessed: ['roundtrip'] }, files: { 'forbidden': 'bad' } });
  await expect(dispatch(work, env, accounting)).rejects.toThrow(/witnessed/);
  expect(existsSync(join(env.cwd, 'forbidden'))).toBe(false);
  expect(accounting.finish.mock.calls.filter(([, , error]) => error)).toHaveLength(4);
});

function cli(runtime: 'copilot' | 'claude-code', body: string) {
  spec.agents.runtime = runtime;
  spec.agents.cliCommand = join(root, 'provider.mjs');
  spec.pipeline.confinement.enabled = false;
  writeFileSync(spec.agents.cliCommand, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  vi.stubEnv('TMPDIR', root);
}

it('passes the exact immutable prefix and assignment through Cadre Claude, with tier escalation and cache subsets', async () => {
  cli('claude-code', `
    const summary = JSON.stringify(process.argv.slice(2));
    console.log(JSON.stringify({type:'result', result: JSON.stringify({status:'pass',summary}),
      usage:{input_tokens:11,output_tokens:3,cache_read_input_tokens:4,cache_creation_input_tokens:2}}));
  `);
  spec.agents.tiers = { fast: { model: 'small' }, frontier: { model: 'large' } };
  spec.agents.byRole = { implementer: { tier: 'fast', effort: 'low' } };
  spec.agents.retryEscalation = { tier: 'frontier', onAttempt: 2 };
  spec.agents.costOverrides = { small: { input: 2, output: 10 } };
  const hints = ['Use unit tests'];
  const dispatch = createDispatch(spec, hints);
  hints.push('unstable');
  const digest = (s: string) => createHash('sha256').update(s).digest('hex');
  for (const [index, model] of ['small', 'large'].entries()) {
    const assignment = { ...work, attempt: index + 1 };
    const args: string[] = JSON.parse((await dispatch(assignment, env, accounting)).summary);
    expect(args).toContain(model);
    expect(args).toContain('low');
    const prompt = args[args.indexOf('-p') + 1];
    const { architecture, ...variable } = assignment;
    const suffix = JSON.stringify(variable);
    expect(prompt).toContain(`Frozen architecture: ${JSON.stringify(architecture)}\n`);
    expect(prompt.endsWith(suffix)).toBe(true);
    expect(prompt).not.toContain('unstable');
    expect(accounting.start.mock.calls[index]).toEqual([digest(prompt.slice(0, -suffix.length)), model, digest(prompt)]);
  }
  expect(accounting.start.mock.calls[0][0]).toBe(accounting.start.mock.calls[1][0]);
  expect(accounting.finish.mock.calls[0][1]).toEqual({ input: 17, output: 3, cacheRead: 4, cacheWrite: 2, cost: 0.000064 });
});

it('counts Cadre’s physical Copilot fallback separately and reads the final assistant message', async () => {
  cli('copilot', `
    if (process.argv.includes('--usage-output-file')) {
      console.error("error: unknown option '--usage-output-file'");
      process.exit(1);
    }
    for (const content of ['Working...', JSON.stringify({status:'pass',summary:'done'})]) {
      console.log(JSON.stringify({type:'assistant.message',data:{content}}));
    }
    console.log(JSON.stringify({type:'result',exitCode:0,usage:{inputTokens:7,outputTokens:1,cacheReadTokens:2}}));
  `);
  const dispatch = createDispatch(spec, []);
  expect((await dispatch(work, env, accounting)).summary).toBe('done');
  expect(accounting.start).toHaveBeenCalledTimes(2);
  expect(accounting.finish.mock.calls).toEqual([
    [accounting.start.mock.results[0].value, {}, expect.stringContaining('--usage-output-file')],
    [accounting.start.mock.results[1].value, { input: 7, output: 1, cacheRead: 2 }, undefined],
  ]);
});

it('retains provider usage on invalid output without billing cancelled or budget-refused launches', async () => {
  cli('claude-code', `console.log(JSON.stringify({result:'not JSON',usage:{input_tokens:11,output_tokens:1}}));`);
  const dispatch = createDispatch(spec, []);
  await expect(dispatch(work, { ...env, signal: AbortSignal.abort() }, accounting)).rejects.toThrow();
  expect(accounting.start).not.toHaveBeenCalled();
  accounting.start.mockImplementationOnce(() => { throw new Error('budget exhausted'); });
  await expect(dispatch(work, env, accounting)).rejects.toThrow('budget exhausted');
  expect(accounting.finish).not.toHaveBeenCalled();
  await expect(dispatch(work, env, accounting)).rejects.toThrow();
  expect(accounting.finish.mock.calls).toEqual([
    [accounting.start.mock.results[1].value, { input: 11, output: 1 }, expect.any(String)],
  ]);
});

it.runIf(process.platform === 'darwin')('confines live CLI writes to the checkout, or nowhere for audits', async () => {
  writeFileSync(join(env.sourceRoot, 'value'), 'original');
  cli('claude-code', `
    import { readFileSync, writeFileSync } from 'node:fs';
    const source = process.env.AAMF_SOURCE_PATH + '/value';
    const summary = [readFileSync(source, 'utf8')];
    for (const file of [source, 'target']) {
      try { writeFileSync(file, 'edited'); summary.push('wrote'); }
      catch { summary.push('blocked'); }
    }
    console.log(JSON.stringify({result:JSON.stringify({status:'pass',summary:summary.join(' ')})}));
  `);
  spec.pipeline.confinement.enabled = true;
  const dispatch = createDispatch(spec, []);
  expect((await dispatch(work, env, accounting)).summary).toBe('original blocked wrote');
  expect((await dispatch({ ...work, role: 'auditor' }, env, accounting)).summary).toBe('original blocked blocked');
});
