import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDispatch } from '../src/agents/index.ts';
import { materialize } from '../src/agents/roles.ts';
import { capture, checkChanges } from '../src/agents/subject.ts';
import type { Accounting, Assignment, Environment } from '../src/contracts.ts';
import { schema, type Spec } from '../src/spec.ts';

const work: Assignment = {
  role: 'implementer', workId: 'port/parser', attempt: 1, source: 'source-id', plan: 'plan-id',
  target: 'tree-id', scope: ['lib'], obligations: ['roundtrip'], contract: 'parse',
  architecture: 'library', instructions: 'translate', context: '例\n', findings: [],
};
const pass = { status: 'pass', summary: 'ported', outputFiles: ['lib/main.rs'] };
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
    target: { outputPath: join(root, 'operator'), language: 'rust' }, pipeline: { stateDir: join(root, 'state') },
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
  const key = materialize(spec, [], { ...work, role }).promptHash;
  writeFileSync(join(dir, `${key}.json`), JSON.stringify(value));
}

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

it('freezes input and tool grants, retaining all inclusive source ranges ahead of optional Lore context', () => {
  const ranges = [{ path: 'a.c', start: 2, end: 9 }, { path: 'a.c', start: 12, end: 14 }];
  const context = JSON.stringify([{ file: 'a.c', ranges, text: '例'.repeat(50000), symbols: ['optional'] }]);
  const request = materialize(spec, [], { ...work, ranges, context });
  ranges[0].end = 100;
  const suffix = JSON.parse(request.suffix);
  expect(JSON.parse(suffix.context)).toEqual([{ file: 'a.c', ranges: request.work.ranges }]);
  expect(suffix.ranges.map((r: { end: number }) => r.end)).toEqual([9, 14]);
  expect(Object.isFrozen(request.work.ranges![0])).toBe(true);
  expect(Object.isFrozen(request.grants)).toBe(true);
  expect(request.files[0].content).toBe(context);
  expect(Object.isFrozen(request.files[0])).toBe(true);
  expect(suffix.inputFiles.context.sha256).toBe(createHash('sha256').update(context).digest('hex'));
});

it('pins complete architect constraints, overview, prior answer and unbounded assignment lists without truncation', () => {
  const large = '例'.repeat(50000);
  const assignment = { ...work, role: 'architect' as const, architecture: `design ${large}`,
    context: `overview ${large}`, instructions: `previous answer ${large}` };
  const request = materialize(spec, [large], assignment);
  const suffix = JSON.parse(request.suffix);
  expect(Buffer.byteLength(request.prefix)).toBeLessThan(120 * 1024);
  expect(Buffer.byteLength(request.suffix)).toBeLessThan(120 * 1024);
  for (const key of ['context', 'instructions'] as const) {
    expect(request.files.find(f => f.name === suffix.inputFiles[key].name)?.content).toBe(assignment[key]);
  }
  expect(request.files.find(f => f.name.startsWith('architecture-'))?.content).toBe(assignment.architecture);
  expect(JSON.parse(request.files.find(f => f.name.startsWith('project-'))!.content).hints).toEqual([large]);
  const scope = Array.from({ length: 10000 }, (_, i) => `file-${i}.txt`);
  const fallback = materialize(spec, [], { ...work, scope });
  expect(fallback.files.filter(file => file.name.endsWith('.txt'))).toHaveLength(1);
  expect(JSON.parse(fallback.files[0].content).scope).toEqual(scope);
  expect(JSON.parse(fallback.suffix).inputFiles.assignment.sha256).toBe(fallback.files[0].sha256);
});

it('keeps recovery identities independent of lease paths but refuses in-place pointer changes', async () => {
  const pointer = join(env.cwd, '.git');
  writeFileSync(pointer, 'gitdir: first');
  const first = await capture(env);
  writeFileSync(pointer, 'gitdir: second');
  const second = await capture(env);
  expect(first.digest).toBe(second.digest);
  expect(() => checkChanges(materialize(spec, [], { ...work, scope: ['.'] }), first, second)).toThrow('outside assignment');
});

it('requires audit evidence tied to assigned ids and checked paths, not self-attestation', () => {
  const request = materialize(spec, [], { ...work, role: 'auditor', job: 'confirmation',
    findings: [{ id: 'defect', message: 'bad output', paths: ['lib/main.rs'], obligations: [] }] });
  const witness = { id: 'roundtrip', path: 'lib/main.rs', reason: 'Inverse operations' };
  const result = { status: 'pass', summary: 'checked', witnessed: ['roundtrip'], confirmed: ['defect'],
    checkedFiles: [witness.path], citations: [witness, { ...witness, id: 'defect', reason: 'No longer loses bits' }] };
  expect(request.parse(result)).toMatchObject(result);
  expect(() => request.parse({ ...result, citations: [witness] })).toThrow('citation');
  expect(() => request.parse({ ...result, confirmed: ['unrelated'] })).toThrow('outside assignment');
  expect(() => request.parse({ ...result, checkedFiles: ['lib/other.rs'] })).toThrow('citation');
  expect(() => request.parse({ ...result, outputFiles: [] })).toThrow('outputFiles');
  expect(() => request.parse({ ...result, checkedFiles: undefined })).toThrow('checkedFiles');
  expect(() => request.parse({ ...result, confirmed: [], citations: [witness] })).toThrow('Missing finding confirmation');
  const verdict = materialize(spec, [], { ...work, role: 'auditor', job: 'verdict' });
  expect(() => verdict.parse({ ...result, confirmed: [], witnessed: [], citations: [] })).toThrow('Missing obligation verdict');
});

it('keeps failed API and repair scope requests separate from edited or unrelated work', () => {
  const failed = { status: 'failed', summary: 'more authority needed' };
  const apiChangeRequest = { unit: 'core', reason: 'missing export' };
  expect(materialize(spec, [], work).parse({ ...failed, apiChangeRequest })).toMatchObject({ apiChangeRequest });
  const repair = materialize(spec, [], { ...work, role: 'resolver', job: 'repair',
    findings: [{ id: 'missing', message: 'export', paths: ['lib'], obligations: [] }] });
  const request = { id: 'missing', paths: ['helper.rs'], reason: 'must re-export' };
  expect(repair.parse({ ...failed, scopeRequests: [request] })).toMatchObject({ scopeRequests: [request] });
  expect(() => repair.parse({ ...failed, apiChangeRequest })).toThrow('apiChangeRequest');
  expect(() => repair.parse({ ...failed, scopeRequests: [{ ...request, id: 'other' }] })).toThrow('outside assignment');
  expect(() => repair.parse({ ...failed, scopeRequests: [request], outputFiles: ['lib/a.rs'] })).toThrow('edits');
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

function cli(runtime: 'copilot' | 'claude-code', body: string) {
  spec.agents.runtime = runtime;
  delete spec.agents.replayDir;
  mkdirSync(join(root, 'bin'), { recursive: true });
  spec.agents.cliCommand = join(root, 'bin', 'provider.mjs');
  spec.pipeline.confinement.enabled = false;
  writeFileSync(spec.agents.cliCommand, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  vi.stubEnv('TMPDIR', root);
}

it.each(['copilot', 'claude-code'] as const)('grants %s a private read-only parity patch and replays the exact bytes', async runtime => {
  const patch = `@@\n${'+例\n'.repeat(50000)}+last line`;
  const evidence = `["target.rs"]\n${JSON.stringify({ key: 'parity', patch })}`;
  const assignment = { ...work, job: 'discovery', role: 'auditor' as const, obligations: [], scope: ['target.rs'], evidence };
  writeFileSync(join(env.cwd, 'target.rs'), 'last line');
  mkdirSync(spec.pipeline.stateDir);
  writeFileSync(join(spec.pipeline.stateDir, 'private'), 'not an input');
  cli(runtime, `
    import { createHash } from 'node:crypto';
    import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    const claude = args.includes('-p');
    const text = claude ? args[args.indexOf('-p') + 1] : readFileSync(0, 'utf8').split('Assignment JSON:\\n').at(-1);
    const locator = JSON.parse(text).inputFiles.evidence;
    const dir = process.env.AAMF_INPUT_PATH;
    const file = join(dir, locator.name);
    const digest = bytes => createHash('sha256').update(bytes).digest('hex');
    const bytes = readFileSync(file);
    const directories = args.flatMap((arg, i) => arg === '--add-dir' ? [args[i + 1]] : []);
    if (directories.length !== 2 || directories[0] !== process.env.AAMF_SOURCE_PATH || directories[1] !== dir
      || dir.startsWith(process.cwd() + '/') || readdirSync(dir).length !== 2 || (statSync(file).mode & 0o222)
      || (statSync(dir).mode & 0o222) || locator.bytes !== bytes.length || locator.sha256 !== digest(bytes)) process.exit(2);
    const lines = readFileSync(join(dir, locator.lineView.name), 'utf8');
    if (digest(lines) !== locator.lineView.sha256 || lines.split('\\n').map(line => JSON.parse(line)).join('') !== bytes.toString()) process.exit(6);
    if (process.platform === 'darwin') {
      try { readFileSync(join(dir, '..', 'private')); process.exit(3); } catch {}
      try { writeFileSync(file, 'tamper'); process.exit(4); } catch {}
    }
    const patch = JSON.parse(bytes.toString().split('\\n')[1]).patch;
    if (!patch.endsWith('+' + readFileSync('target.rs','utf8'))) process.exit(5);
    const summary = JSON.stringify({ patch:digest(patch), lease:digest(dir) });
    const content = JSON.stringify({status:'pass',summary,checkedFiles:['target.rs'],citations:[]});
    if (claude) console.log(JSON.stringify({type:'result',result:content}));
    else {
      console.log(JSON.stringify({type:'assistant.message',data:{content}}));
      console.log(JSON.stringify({type:'result',exitCode:0}));
    }
  `);
  spec.pipeline.confinement.enabled = process.platform === 'darwin';
  const dispatch = createDispatch(spec, []);
  const first = await dispatch(assignment, env, accounting);
  const second = await dispatch(assignment, env, accounting);
  expect(JSON.parse(first.summary).patch).toBe(createHash('sha256').update(patch).digest('hex'));
  expect(JSON.parse(first.summary).lease).not.toBe(JSON.parse(second.summary).lease);
  const key = accounting.start.mock.calls[0][2];
  expect(accounting.start.mock.calls[1][2]).toBe(key);
  expect(readdirSync(spec.pipeline.stateDir).filter(name => name.startsWith('aamf-input-'))).toEqual([]);
  expect(readdirSync(env.cwd)).toEqual(['target.rs']);
  spec.agents.runtime = 'replay';
  delete spec.agents.cliCommand;
  spec.agents.replayDir = join(root, 'replay');
  mkdirSync(spec.agents.replayDir);
  writeFileSync(join(spec.agents.replayDir, `${key}.json`), JSON.stringify({ result: first }));
  const replay = createDispatch(spec, []);
  await expect(replay(assignment, env, accounting)).resolves.toEqual(first);
  await expect(replay({ ...assignment, evidence: `${evidence} ` }, env, accounting)).rejects.toThrow('ENOENT');
}, 15000);

it('rejects mutation of pinned overflow files even by a test adapter and cleans up', async () => {
  cli('claude-code', `
    import { chmodSync, writeFileSync, readdirSync } from 'node:fs';
    const dir = process.env.AAMF_INPUT_PATH;
    const file = dir + '/' + readdirSync(dir).find(name => name.endsWith('.txt'));
    chmodSync(file, 0o600);
    writeFileSync(file, 'y'.repeat(150000));
    chmodSync(file, 0o400);
    console.log(JSON.stringify({result:'{}',usage:{input_tokens:3,output_tokens:1}}));
  `);
  await expect(createDispatch(spec, [])({ ...work, context: 'x'.repeat(150000) }, env, accounting))
    .rejects.toThrow('input changed');
  expect(accounting.finish.mock.calls[0][1]).toMatchObject({ input: 3, output: 1 });
  expect(readdirSync(spec.pipeline.stateDir).filter(name => name.startsWith('aamf-input-'))).toEqual([]);
});

it('passes the exact immutable prefix and assignment through Cadre Claude, with tier escalation and cache subsets', async () => {
  cli('claude-code', `
    const summary = JSON.stringify(process.argv.slice(2));
    console.log(JSON.stringify({type:'result', result: JSON.stringify({status:'pass',summary,outputFiles:[]}),
      usage:{input_tokens:11,output_tokens:3,cache_read_input_tokens:4,cache_creation_input_tokens:2}}));
  `);
  spec.agents.tiers = { fast: { model: 'small' }, frontier: { model: 'large' } };
  spec.agents.byRole = { implementer: { tier: 'fast', effort: 'low' } };
  spec.agents.retryEscalation = { tier: 'frontier', onAttempt: 2 };
  spec.agents.costOverrides = { small: { input: 2, output: 10, cacheRead: 1, cacheWrite: 3 } };
  const hints = ['Use unit tests'];
  const dispatch = createDispatch(spec, hints);
  hints.push('unstable');
  const digest = (s: string) => createHash('sha256').update(s).digest('hex');
  for (const [index, model] of ['small', 'large'].entries()) {
    const assignment = { ...work, attempt: index + 1 };
    const args: string[] = JSON.parse((await dispatch(assignment, env, accounting)).summary);
    expect(args).toContain(model);
    expect(args).toContain('low');
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Write,Edit,Bash');
    const prefix = args[args.indexOf('--append-system-prompt') + 1];
    const suffix = args[args.indexOf('-p') + 1];
    const { architecture, ...variable } = assignment;
    expect(prefix).toContain(`Frozen architecture: ${JSON.stringify(architecture)}\n`);
    expect(JSON.parse(suffix)).toEqual(variable);
    expect(prefix).not.toContain('unstable');
    expect(accounting.start.mock.calls[index]).toEqual([digest(prefix), model, digest(prefix + suffix),
      expect.objectContaining({ backend: 'claude-code', effort: 'low', job: 'implementer', retry: 'initial' })]);
  }
  expect(accounting.start.mock.calls[0][0]).toBe(accounting.start.mock.calls[1][0]);
  expect(accounting.finish.mock.calls[0][1]).toMatchObject({
    input: 17, output: 3, cacheRead: 4, cacheWrite: 2, cost: 0.000062, costSource: 'estimated',
    pricing: spec.agents.costOverrides, coverage: 'complete',
  });
});

it('counts Cadre’s physical Copilot fallback separately and reads the final assistant message', async () => {
  cli('copilot', `
    if (process.argv.includes('--usage-output-file')) {
      console.error("error: unknown option '--usage-output-file'");
      process.exit(1);
    }
    import { readFileSync } from 'node:fs';
    const summary = JSON.stringify({args:process.argv.slice(2), stdin:readFileSync(0, 'utf8')});
    for (const content of ['Working...', JSON.stringify({status:'pass',summary,outputFiles:[]})]) {
      console.log(JSON.stringify({type:'assistant.message',data:{content,model:'observed'}}));
    }
    console.log(JSON.stringify({type:'result',exitCode:0,usage:{inputTokens:7,outputTokens:1,cacheReadTokens:2}}));
  `);
  spec.agents.byRole = { implementer: { model: 'chosen', context: 'long_context', effort: 'medium' } };
  const dispatch = createDispatch(spec, []);
  const { args, stdin } = JSON.parse((await dispatch(work, env, accounting)).summary);
  const { prefix, suffix } = materialize(spec, [], work);
  expect(stdin).toBe(prefix + suffix);
  expect(args).not.toContain('-p');
  expect(args).not.toContain('--allow-all-tools');
  expect(args).toEqual(expect.arrayContaining(['--allow-tool=write', '--allow-tool=shell', '--context', 'long_context',
    '--reasoning-effort', 'medium', '--model', 'chosen']));
  expect(accounting.start).toHaveBeenCalledTimes(2);
  expect(accounting.finish.mock.calls).toEqual([
    [accounting.start.mock.results[0].value, { coverage: 'unknown' }, expect.stringContaining('--usage-output-file')],
    [accounting.start.mock.results[1].value, expect.objectContaining({ input: 7, output: 1, cacheRead: 2, observedModel: 'observed' }), undefined],
  ]);
  expect(accounting.start.mock.calls[1]).toContainEqual(expect.objectContaining({
    retry: 'transport', parent: accounting.start.mock.results[0].value,
  }));
});

it.each(['copilot', 'claude-code'] as const)('restricts %s audit and documentation grants at the CLI boundary', async runtime => {
  cli(runtime, `
    import { readFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const claude = args.includes('-p');
    const text = claude ? args[args.indexOf('-p') + 1] : readFileSync(0, 'utf8').split('Assignment JSON:\\n').at(-1);
    const fields = JSON.parse(text).role === 'auditor' ? {checkedFiles:[],citations:[]} : {outputFiles:[]};
    const content = JSON.stringify({status:'pass',summary:JSON.stringify(args),...fields});
    if (claude) console.log(JSON.stringify({type:'result',result:content}));
    else {
      console.log(JSON.stringify({type:'assistant.message',data:{content}}));
      console.log(JSON.stringify({type:'result',data:{exitCode:0}}));
    }
  `);
  const dispatch = createDispatch(spec, []);
  const audit = JSON.parse((await dispatch({ ...work, role: 'auditor', scope: [], obligations: [] }, env, accounting)).summary);
  const docs = JSON.parse((await dispatch({ ...work, role: 'doc-writer' }, env, accounting)).summary);
  if (runtime === 'copilot') {
    expect(audit).toEqual(expect.arrayContaining(['--deny-tool=shell', '--deny-tool=write', '--allow-tool=read']));
    expect(docs).toEqual(expect.arrayContaining(['--deny-tool=shell', '--allow-tool=write']));
    expect(audit).not.toContain('edit');
    expect(docs).not.toContain('bash');
  } else {
    expect(audit[audit.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
    expect(docs[docs.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Write,Edit');
  }
  expect(accounting.start.mock.calls[0][3]?.toolsHash).not.toBe(accounting.start.mock.calls[1][3]?.toolsHash);
});

it('retains provider usage on invalid output without billing cancelled or budget-refused launches', async () => {
  cli('claude-code', `console.log(JSON.stringify({result:'not JSON',usage:{input_tokens:11,output_tokens:1}}));`);
  spec.agents.schemaRetries = 0;
  const dispatch = createDispatch(spec, []);
  await expect(dispatch(work, { ...env, signal: AbortSignal.abort() }, accounting)).rejects.toThrow();
  expect(accounting.start).not.toHaveBeenCalled();
  accounting.start.mockImplementationOnce(() => { throw new Error('budget exhausted'); });
  await expect(dispatch(work, env, accounting)).rejects.toThrow('budget exhausted');
  expect(accounting.finish).not.toHaveBeenCalled();
  await expect(dispatch(work, env, accounting)).rejects.toThrow();
  expect(accounting.finish.mock.calls).toEqual([
    [accounting.start.mock.results[1].value, expect.objectContaining({ input: 11, output: 1 }), expect.any(String)],
  ]);
});

it('reserves a schema retry separately and never launches when the remaining budget is refused', async () => {
  cli('claude-code', `
    if (JSON.parse(process.argv[process.argv.indexOf('-p') + 1]).recoverySubject) process.exit(9);
    console.log(JSON.stringify({result:'{}',usage:{input_tokens:12,output_tokens:1}}));
  `);
  accounting.start.mockReturnValueOnce('writer').mockImplementationOnce(() => { throw new Error('Token budget exhausted'); });
  await expect(createDispatch(spec, [])(work, env, accounting)).rejects.toThrow('Token budget exhausted');
  expect(accounting.start).toHaveBeenCalledTimes(2);
  expect(accounting.start.mock.calls[1][3]).toMatchObject({ retry: 'schema', parent: 'writer' });
  expect(accounting.finish.mock.calls).toEqual([['writer', expect.objectContaining({ input: 12, output: 1 }),
    expect.stringContaining('schema')]]);
});

it('recovers malformed writer output read-only against the edited subject and freezes prices per launch', async () => {
  cli('claude-code', `
    import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const data = JSON.parse(args[args.indexOf('-p') + 1]);
    const tools = args[args.indexOf('--tools') + 1];
    if (!data.recoverySubject) {
      mkdirSync('lib');
      writeFileSync('lib/main.rs', 'edit');
      console.log(JSON.stringify({result:'truncated PRIVATE',usage:{input_tokens:2},total_cost_usd:0.01}));
    } else {
      if (tools !== 'Read,Grep,Glob' || readFileSync('lib/main.rs','utf8') !== 'edit') process.exit(2);
      console.log(JSON.stringify({result:JSON.stringify({status:'pass',summary:'recovered',outputFiles:data.recoverySubject.edits}),
        model:'reported',usage:{input_tokens:6,output_tokens:3}}));
    }
  `);
  spec.agents.costOverrides = { reported: { input: 1, output: 2 } };
  const dispatch = createDispatch(spec, []);
  spec.agents.costOverrides.reported.input = 99;
  expect(await dispatch(work, env, accounting)).toMatchObject({ summary: 'recovered', outputFiles: ['lib/main.rs'] });
  expect(accounting.start).toHaveBeenCalledTimes(2);
  expect(accounting.start.mock.calls[1]).toContainEqual(expect.objectContaining({
    retry: 'schema', parent: accounting.start.mock.results[0].value,
  }));
  expect(accounting.finish.mock.calls[0][1]).toMatchObject({ input: 2, coverage: 'partial', costSource: 'provider', cost: 0.01 });
  expect(accounting.finish.mock.calls[0][1].output).toBeUndefined();
  expect(JSON.stringify(accounting.finish.mock.calls)).not.toContain('PRIVATE');
  expect(accounting.finish.mock.calls[1][1]).toMatchObject({ observedModel: 'reported', cost: 0.000012, coverage: 'complete' });
});

it('retries a transport interruption only on an unchanged checkout, not as a semantic escalation', async () => {
  cli('claude-code', `
    import { existsSync, writeFileSync } from 'node:fs';
    const marker = ${JSON.stringify(join(root, 'attempt'))};
    if (!existsSync(marker)) {
      writeFileSync(marker,'1');
      console.error('ECONNRESET');
      process.exit(1);
    }
    console.log(JSON.stringify({result:JSON.stringify({status:'pass',summary:'ok',outputFiles:[]})}));
  `);
  spec.agents.byRole = { implementer: { model: 'initial' } };
  spec.agents.retryEscalation = { onAttempt: 2, model: 'other' };
  await createDispatch(spec, [])(work, env, accounting);
  expect(accounting.start.mock.calls.map(call => call[1])).toEqual(['initial', 'initial']);
  expect(accounting.start.mock.calls[0][2]).toBe(accounting.start.mock.calls[1][2]);
  expect(accounting.start.mock.calls[1]).toContainEqual(expect.objectContaining({ retry: 'transport' }));
  cli('claude-code', `
    import { writeFileSync } from 'node:fs';
    writeFileSync('lib', 'partial');
    console.error('ECONNRESET');
    process.exit(1);
  `);
  await expect(createDispatch(spec, [])(work, env, accounting)).rejects.toThrow('after edits');
  expect(accounting.start).toHaveBeenCalledTimes(3);
});

it.each(['', '{"type":"result","exitCode":1}', '{"type":"result","exitCode":0}\\n{"type":',
  '{"type":"session.error"}\\n{"type":"result","exitCode":0}'])('rejects broken JSONL despite a valid assistant message: %s', async tail => {
  cli('copilot', `
    console.log(JSON.stringify({type:'assistant.message',data:{content:JSON.stringify({status:'pass',summary:'ok',outputFiles:[]})}}));
    console.log('${tail}');
  `);
  await expect(createDispatch(spec, [])(work, env, accounting)).rejects.toThrow('Copilot terminal result');
  expect(accounting.start).toHaveBeenCalledTimes(1);
});

it('terminates timed-out children and leaves unreported usage unknown', async () => {
  cli('claude-code', 'setInterval(() => {}, 1000);');
  spec.agents.timeoutMs = 100;
  await expect(createDispatch(spec, [])(work, env, accounting)).rejects.toThrow('timed out');
  expect(accounting.finish).toHaveBeenCalledTimes(1);
  expect(accounting.finish.mock.calls[0][1]).toMatchObject({ coverage: 'unknown' });
});

it('cancels a running provider, drains its child process and settles exactly once', async () => {
  const ready = join(root, 'ready');
  cli('claude-code', `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'inherit'});
    writeFileSync(${JSON.stringify(ready)}, String(child.pid));
    setInterval(() => {}, 1000);
  `);
  const controller = new AbortController();
  const running = createDispatch(spec, [])({ ...work, context: 'z'.repeat(150000) }, { ...env, signal: controller.signal }, accounting);
  try {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 3000 });
  } finally {
    controller.abort(new Error('Stop provider'));
    await expect(running).rejects.toThrow('Stop provider');
  }
  const pid = Number(readFileSync(ready, 'utf8'));
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
  expect(readdirSync(spec.pipeline.stateDir).filter(name => name.startsWith('aamf-input-'))).toEqual([]);
  expect(accounting.finish.mock.calls).toEqual([[accounting.start.mock.results[0].value,
    expect.objectContaining({ coverage: 'unknown' }), 'Agent invocation cancelled']]);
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
    const role = JSON.parse(process.argv[process.argv.indexOf('-p') + 1]).role;
    const fields = role === 'auditor' ? {checkedFiles:['target'],citations:[]} : {outputFiles:['target']};
    console.log(JSON.stringify({result:JSON.stringify({status:'pass',summary:summary.join(' '),...fields})}));
  `);
  spec.pipeline.confinement.enabled = true;
  const dispatch = createDispatch(spec, []);
  expect((await dispatch({ ...work, scope: ['target'] }, env, accounting)).summary).toBe('original blocked wrote');
  expect((await dispatch({ ...work, role: 'auditor', scope: ['target'] }, env, accounting)).summary).toBe('original blocked blocked');
});
