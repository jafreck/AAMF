import '../helpers/memory-workspace-fs.ts';
import { accounting, env, pass, root, spec, work } from '../helpers/agent.ts';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createDispatch } from '../../src/agents/index.ts';
import { materialize } from '../../src/agents/roles.ts';
import { ResponseCorrection } from '../../src/contracts.ts';

function record(value: unknown, role = work.role) {
  const dir = join(root, 'replay');
  mkdirSync(dir, { recursive: true });
  const key = materialize(spec, [], { ...work, role }).promptHash;
  writeFileSync(join(dir, `${key}.json`), JSON.stringify(value));
}

it('rejects extra replay claims before applying even the matching subset', async () => {
  record({ result: { ...pass, outputFiles: ['lib/main.rs', 'lib/extra.rs'] }, files: { 'lib/main.rs': 'edit' } });
  await expect(createDispatch(spec, [])(work, env, accounting)).rejects.toThrow('differ from outputFiles');
  expect(existsSync(join(env.cwd, 'lib/main.rs'))).toBe(false);
});

it('does not spend correction retries on a rejected replay fixture', async () => {
  record({ result: pass, files: { 'lib/main.rs': 'edit' } });
  const cause = new ResponseCorrection('Rejected claim');
  const validateResponse = async () => { throw cause; };
  await expect(createDispatch(spec, [])(work, { ...env, validateResponse }, accounting)).rejects.toBe(cause);
  expect(accounting.start).toHaveBeenCalledTimes(1);
  expect(existsSync(join(env.cwd, 'lib/main.rs'))).toBe(false);
});

it('replays exact keyed files, marks usage simulated and preserves missing counters', async () => {
  const dispatch = createDispatch(spec, []);
  const usage = { input: 28, output: 3, cacheRead: 18, cacheWrite: 1 };
  record({ result: pass, files: { 'lib/main.rs': 'fn main() {}' }, usage });
  await expect(dispatch(work, env, accounting)).resolves.toMatchObject(pass);
  expect(readFileSync(join(env.cwd, 'lib/main.rs'), 'utf8')).toBe('fn main() {}');
  expect(accounting.finish).toHaveBeenCalledWith(accounting.start.mock.results[0].value,
    { ...usage, simulated: true, coverage: 'complete' }, undefined);
  record({ result: pass, files: { 'lib/main.rs': null } });
  await expect(dispatch({ ...work, context: 'changed' }, env, accounting)).rejects.toThrow('ENOENT');
  expect(existsSync(join(env.cwd, 'lib/main.rs'))).toBe(true);
  await dispatch(work, env, accounting);
  expect(existsSync(join(env.cwd, 'lib/main.rs'))).toBe(false);
  expect(accounting.finish.mock.calls.at(-1)?.[1]).toEqual({ simulated: true, coverage: 'unknown' });
});

it('rejects write-through links, read-only writes and invalid role outputs before applying edits', async () => {
  const dispatch = createDispatch(spec, []);
  symlinkSync(env.sourceRoot, join(env.cwd, 'lib'), 'dir');
  record({ result: pass, files: { 'lib/main.rs': 'escaped' } });
  await expect(dispatch(work, env, accounting)).rejects.toThrow('Unsafe replay directory');
  expect(existsSync(join(env.sourceRoot, 'main.rs'))).toBe(false);
  record({ result: pass, files: { 'forbidden': 'bad' } }, 'auditor');
  await expect(dispatch({ ...work, role: 'auditor' }, env, accounting)).rejects.toThrow('Read-only');
  record({ result: { status: 'pass', summary: 'design' } }, 'architect');
  await expect(dispatch({ ...work, role: 'architect' }, env, accounting)).rejects.toThrow(/plan/);
  record({ result: { ...pass, witnessed: ['roundtrip'] }, files: { 'forbidden': 'bad' } });
  await expect(dispatch(work, env, accounting)).rejects.toThrow(/witnessed/);
  expect(existsSync(join(env.cwd, 'forbidden'))).toBe(false);
  expect(accounting.finish.mock.calls.filter(([, , error]) => error)).toHaveLength(4);
});

it('refuses an entire replay before applying any unauthorized edit', async () => {
  record({ result: { ...pass, outputFiles: ['lib/main.rs', 'library/other.rs'] },
    files: { 'lib/main.rs': 'allowed', 'library/other.rs': 'forbidden' } });
  await expect(createDispatch(spec, [])(work, env, accounting)).rejects.toThrow('outside assignment scope');
  record({ result: pass, files: { 'lib/main.rs': 'authorized in a lease only' } });
  spec.target.outputPath = env.cwd;
  await expect(createDispatch(spec, [])(work, env, accounting)).rejects.toThrow('protected inputs');
  expect(existsSync(join(env.cwd, 'lib/main.rs'))).toBe(false);
});
