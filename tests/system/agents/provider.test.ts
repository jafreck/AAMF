import { accounting, env, root, spec, work } from '../../shared/agent.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDispatch } from '../../../src/agents/index.ts';
import { materialize } from '../../../src/agents/roles.ts';
import { ResponseCorrection, type Assignment } from '../../../src/contracts.ts';

const immediate = async (_ms: number, signal?: AbortSignal) => {
  signal?.throwIfAborted();
};

const createTestDispatch = (configuration = spec) => createDispatch(configuration, { sleep: immediate });

function cli(runtime: 'copilot' | 'claude-code', body: string) {
  spec.agents.runtime = runtime;
  delete spec.agents.replayDir;
  mkdirSync(join(root, 'bin'), { recursive: true });
  const script = join(root, 'bin', 'provider.mjs');
  writeFileSync(script, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  if (process.platform === 'win32') {
    const wrapper = join(root, 'bin', 'provider.cmd');
    writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "%~dp0provider.mjs" %*\r\n`);
    spec.agents.cliCommand = wrapper;
  } else {
    spec.agents.cliCommand = script;
  }
  spec.pipeline.confinement.enabled = false;
  vi.stubEnv('TMPDIR', root);
}

it.each(['copilot', 'claude-code'] as const)('grants %s a private read-only parity patch and replays the exact bytes', async runtime => {
  const patch = `@@\n${'+例\n'.repeat(50000)}+last line`;
  const evidence = `["target.rs"]\n${JSON.stringify({ key: 'parity', patch })}`;
  const assignment: Assignment = { ...work, job: 'discovery', role: 'auditor', obligations: [], scope: ['target.rs'], evidence };
  writeFileSync(join(env.cwd, 'target.rs'), 'last line');
  mkdirSync(spec.pipeline.stateDir);
  writeFileSync(join(spec.pipeline.stateDir, 'private'), 'not an input');
  cli(runtime, `
    import { createHash } from 'node:crypto';
    import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
    import { join, sep } from 'node:path';
    const args = process.argv.slice(2);
    const claude = args.includes('-p');
    const text = (claude ? args[args.indexOf('-p') + 1] : readFileSync(0, 'utf8')).split('Assignment JSON:\\n').at(-1);
    const locator = JSON.parse(text).inputFiles.evidence;
    const dir = process.env.AAMF_INPUT_PATH;
    const file = join(dir, locator.name);
    const digest = bytes => createHash('sha256').update(bytes).digest('hex');
    const bytes = readFileSync(file);
    const directories = args.flatMap((arg, i) => arg === '--add-dir' ? [args[i + 1]] : []);
    if (directories.length !== 2 || directories[0] !== process.env.AAMF_SOURCE_PATH || directories[1] !== dir
      || dir.startsWith(process.cwd() + sep) || readdirSync(dir).length !== 2
      || (process.platform !== 'win32' && ((statSync(file).mode & 0o222) || (statSync(dir).mode & 0o222)))
      || locator.bytes !== bytes.length || locator.sha256 !== digest(bytes)) process.exit(2);
    const lines = readFileSync(join(dir, locator.lineView.name), 'utf8');
    if (digest(lines) !== locator.lineView.sha256 || lines.split('\\n').map(line => JSON.parse(line)).join('') !== bytes.toString()) process.exit(6);
    if (process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32') {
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
  spec.pipeline.confinement.enabled = process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32';
  const dispatch = createDispatch(spec);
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
  const replay = createDispatch(spec);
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
  await expect(createDispatch(spec)({ ...work, context: 'x'.repeat(150000) }, env, accounting))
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
  const dispatch = createDispatch(spec);
  const digest = (s: string) => createHash('sha256').update(s).digest('hex');
  for (const [index, model] of ['small', 'large'].entries()) {
    const assignment = { ...work, job: 'serial' as const, attempt: index + 1 };
    const args: string[] = JSON.parse((await dispatch(assignment, env, accounting)).summary);
    expect(args).toContain(model);
    expect(args).toContain('low');
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Write,Edit,Bash');
    const prefix = args[args.indexOf('--append-system-prompt') + 1];
    const suffix = args[args.indexOf('-p') + 1];
    const { architecture, ...variable } = assignment;
    expect(suffix).toContain(`Frozen architecture: ${JSON.stringify(architecture)}\n`);
    expect(JSON.parse(suffix.split('Assignment JSON:\n').at(-1)!)).toEqual(variable);
    const request = materialize(spec, assignment);
    expect(prefix).toBe(request.system);
    expect(prefix + suffix).toBe(request.prefix + request.suffix);
    expect(accounting.start.mock.calls[index]).toEqual([digest(request.prefix), model, digest(prefix + suffix),
      expect.objectContaining({ backend: 'claude-code', effort: 'low', job: 'serial', retry: 'initial', sharedPrefix: digest(prefix) })]);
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
  const dispatch = createDispatch(spec);
  const { args, stdin } = JSON.parse((await dispatch(work, env, accounting)).summary);
  const { prefix, suffix } = materialize(spec, work);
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
    const text = (claude ? args[args.indexOf('-p') + 1] : readFileSync(0, 'utf8')).split('Assignment JSON:\\n').at(-1);
    const fields = JSON.parse(text).role === 'auditor' ? {checkedFiles:[],citations:[]} : {outputFiles:[]};
    const content = JSON.stringify({status:'pass',summary:JSON.stringify(args),...fields});
    if (claude) console.log(JSON.stringify({type:'result',result:content}));
    else {
      console.log(JSON.stringify({type:'assistant.message',data:{content}}));
      console.log(JSON.stringify({type:'result',data:{exitCode:0}}));
    }
  `);
  const dispatch = createDispatch(spec);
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
  spec.agents.byRole = { implementer: { model: 'small' } };
  spec.agents.costOverrides = { small: { input: 2, output: 10, cacheRead: 1, cacheWrite: 3 } };
  spec.agents.schemaRetries = 0;
  const dispatch = createDispatch(spec);
  await expect(dispatch(work, { ...env, signal: AbortSignal.abort() }, accounting)).rejects.toThrow();
  expect(accounting.start).not.toHaveBeenCalled();
  accounting.start.mockImplementationOnce(() => { throw new Error('budget exhausted'); });
  await expect(dispatch(work, env, accounting)).rejects.toThrow('budget exhausted');
  expect(accounting.finish).not.toHaveBeenCalled();
  await expect(dispatch(work, env, accounting)).rejects.toThrow();
  expect(accounting.finish.mock.calls).toEqual([
    [accounting.start.mock.results[1].value, expect.objectContaining({ input: 11, output: 1 }), expect.any(String)],
  ]);
  const receipt = accounting.finish.mock.calls[0][1];
  expect(receipt.cacheRead).toBeUndefined();
  expect(receipt.cacheWrite).toBeUndefined();
  expect(receipt.cost).toBeUndefined();
});

it('reserves a schema retry separately and never launches when the remaining budget is refused', async () => {
  cli('claude-code', `
    if (JSON.parse(process.argv[process.argv.indexOf('-p') + 1].split('Assignment JSON:\\n').at(-1)).recoverySubject) process.exit(9);
    console.log(JSON.stringify({result:'{}',usage:{input_tokens:12,output_tokens:1}}));
  `);
  accounting.start.mockReturnValueOnce('writer').mockImplementationOnce(() => { throw new Error('Token budget exhausted'); });
  await expect(createTestDispatch()(work, env, accounting)).rejects.toThrow('Token budget exhausted');
  expect(accounting.start).toHaveBeenCalledTimes(2);
  expect(accounting.start.mock.calls[1][3]).toMatchObject({ retry: 'schema', parent: 'writer' });
  expect(accounting.finish.mock.calls).toEqual([['writer', expect.objectContaining({ input: 12, output: 1 }),
    expect.stringContaining('schema')]]);
});

it('recovers malformed writer output read-only against the edited subject and freezes prices per launch', async () => {
  cli('claude-code', `
    import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const data = JSON.parse(args[args.indexOf('-p') + 1].split('Assignment JSON:\\n').at(-1));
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
  const dispatch = createTestDispatch();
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

it('corrects extra edit claims and missing audit citations without repeating edits', async () => {
  cli('copilot', `
    import { readFileSync, writeFileSync } from 'node:fs';
    const data = JSON.parse(readFileSync(0, 'utf8').split('Assignment JSON:\\n').at(-1));
    const recovery = data.recoverySubject;
    const audit = data.role === 'auditor';
    if (recovery && (!recovery.error.includes(audit ? 'citation' : 'outputFiles') ||
      !process.argv.includes('--deny-tool=write') || !process.argv.includes('--deny-tool=shell'))) process.exit(2);
    if (!audit && !recovery) writeFileSync('lib','content',{flag:'wx'});
    const fields = audit ? { checkedFiles:['lib'],witnessed:['roundtrip'],
      citations:recovery ? [{id:'roundtrip',path:'lib',reason:'checked'}] : [] }
      : { outputFiles:recovery ? recovery.edits : ['lib','lib/extra'] };
    const content = JSON.stringify({status:'pass',summary:'ok',...fields});
    console.log(JSON.stringify({type:'assistant.message',data:{content}}));
    console.log(JSON.stringify({type:'result',exitCode:0}));
  `);
  const dispatch = createTestDispatch();
  await expect(dispatch(work, env, accounting)).resolves.toMatchObject({ outputFiles: ['lib'] });
  await expect(dispatch({ ...work, role: 'auditor', job: 'audit' }, env, accounting)).resolves.toMatchObject({
    citations: [{ id: 'roundtrip' }],
  });
  expect(accounting.start.mock.calls.map(call => call[3]?.retry)).toEqual(['initial', 'schema', 'initial', 'schema']);
  expect(new Set(accounting.start.mock.calls.map(call => call[3]?.sharedPrefix)).size).toBe(1);
});

it('fails closed before correction after an unauthorized change', async () => {
  cli('claude-code', `
    import { writeFileSync } from 'node:fs';
    writeFileSync('outside','edit');
    console.log(JSON.stringify({result:'not JSON'}));
  `);
  await expect(createDispatch(spec)(work, env, accounting)).rejects.toThrow('outside assignment');
  expect(accounting.start).toHaveBeenCalledTimes(1);
});

it.each([
  { status: 'failed', findings: [] },
  { status: 'pass', findings: [{ id: 'broken', paths: ['lib'], message: 'wrong output', severity: 'major' }] },
  { status: 'pass', findings: [{ id: 'broken', paths: ['lib'], message: 'wrong output', severity: 'major' }, { severity: 'invalid' }] },
])('does not erase a rejected review during correction ($status, $findings)', async initial => {
  cli('claude-code', `
    const data = JSON.parse(process.argv[process.argv.indexOf('-p') + 1].split('Assignment JSON:\\n').at(-1));
    const correction = data.recoverySubject;
    if (correction && !correction.error.includes('Preserve status "failed"')) process.exit(3);
    const verdict = correction ? {status:'pass'} : ${JSON.stringify(initial)};
    console.log(JSON.stringify({result:JSON.stringify({...verdict,
      summary:'review',checkedFiles:data.scope,witnessed:data.obligations,
      citations:correction ? [{id:'roundtrip',path:'lib',reason:'checked'}] : []})}));
  `);
  const review = createTestDispatch()({ ...work, role: 'auditor', job: 'verdict' }, env, accounting);
  await expect(review).rejects.toBeInstanceOf(ResponseCorrection);
  await expect(review).rejects.toThrow('cannot reverse a reported failure');
  expect(accounting.start).toHaveBeenCalledTimes(2);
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
  await createTestDispatch()(work, env, accounting);
  expect(accounting.start.mock.calls.map(call => call[1])).toEqual(['initial', 'initial']);
  expect(accounting.start.mock.calls[0][2]).toBe(accounting.start.mock.calls[1][2]);
  expect(accounting.start.mock.calls[1]).toContainEqual(expect.objectContaining({ retry: 'transport' }));
  cli('claude-code', `
    import { writeFileSync } from 'node:fs';
    writeFileSync('lib', 'partial');
    console.error('ECONNRESET');
    process.exit(1);
  `);
  await expect(createDispatch(spec)(work, env, accounting)).rejects.toThrow('after edits');
  expect(accounting.start).toHaveBeenCalledTimes(3);
});

it.each(['', '{"type":"result","exitCode":1}', '{"type":"result","exitCode":0}\\n{"type":',
  '{"type":"session.error"}\\n{"type":"result","exitCode":0}'])('rejects broken JSONL despite a valid assistant message: %s', async tail => {
  cli('copilot', `
    console.log(JSON.stringify({type:'assistant.message',data:{content:JSON.stringify({status:'pass',summary:'ok',outputFiles:[]})}}));
    console.log('${tail}');
  `);
  await expect(createDispatch(spec)(work, env, accounting)).rejects.toThrow('Invalid or incomplete agent terminal result');
  expect(accounting.start).toHaveBeenCalledTimes(1);
});

it('terminates timed-out children and leaves unreported usage unknown', async () => {
  cli('claude-code', 'setInterval(() => {}, 1000);');
  spec.agents.timeoutMs = 100;
  await expect(createDispatch(spec)(work, env, accounting)).rejects.toThrow('timed out');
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
  const running = createDispatch(spec)({ ...work, context: 'z'.repeat(150000) }, { ...env, signal: controller.signal }, accounting);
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

it.runIf(process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32')('confines live CLI writes to the checkout, or nowhere for audits', async () => {
  writeFileSync(join(env.sourceRoot, 'value'), 'original');
  cli('claude-code', `
    import { readFileSync, writeFileSync } from 'node:fs';
    const source = process.env.AAMF_SOURCE_PATH + '/value';
    const summary = [readFileSync(source, 'utf8')];
    for (const file of [source, 'target']) {
      try { writeFileSync(file, 'edited'); summary.push('wrote'); }
      catch { summary.push('blocked'); }
    }
    const role = JSON.parse(process.argv[process.argv.indexOf('-p') + 1].split('Assignment JSON:\\n').at(-1)).role;
    const fields = role === 'auditor' ? {checkedFiles:['target'],citations:[]} : {outputFiles:['target']};
    console.log(JSON.stringify({result:JSON.stringify({status:'pass',summary:summary.join(' '),...fields})}));
  `);
  spec.pipeline.confinement.enabled = true;
  const dispatch = createDispatch(spec);
  expect((await dispatch({ ...work, scope: ['target'] }, env, accounting)).summary).toBe('original blocked wrote');
  expect((await dispatch({ ...work, role: 'auditor', scope: ['target'], obligations: [] }, env, accounting)).summary).toBe('original blocked blocked');
});
