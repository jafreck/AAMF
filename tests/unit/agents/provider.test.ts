import { scriptCommands } from '../../shared/sandbox.ts';
import { accounting, env, root, spec, work } from '../../shared/agent.ts';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SandboxService } from '@cadre-dev/framework/runtime';
import { beforeEach, expect, it, vi } from 'vitest';
import { createDispatch } from '../../../src/agents/index.ts';
import { materialize } from '../../../src/agents/roles.ts';
import { createEventLogger, terminal, TransportFailure } from '../../../src/agents/provider.ts';
import { ResponseCorrection } from '../../../src/contracts.ts';
import { language } from '../../../src/languages/index.ts';

const immediate = async (_ms: number, signal?: AbortSignal) => {
  signal?.throwIfAborted();
};

const createTestDispatch = (configuration = spec) => createDispatch(configuration, { sleep: immediate });

beforeEach(() => {
  spec.agents.runtime = 'copilot';
  delete spec.agents.replayDir;
  vi.spyOn(SandboxService.prototype, 'verifyConfinement').mockResolvedValue({
    ok: true, confined: true, platform: process.platform, mechanism: 'sandbox-exec',
  });
});

it('settles the fallback before reserving its replacement and never bills a refused launch', async () => {
  const commands = scriptCommands(async () => ({ exitCode: 1, stderr: "unknown option '--usage-output-file'\nPRIVATE" }));
  const refusal = new Error('budget exhausted');
  accounting.start.mockReturnValueOnce('first').mockImplementationOnce(() => {
    expect(accounting.finish.mock.calls).toEqual([['first', { coverage: 'unknown' }, 'Copilot CLI rejected --usage-output-file']]);
    throw refusal;
  });
  await expect(createDispatch(spec)(work, env, accounting)).rejects.toBe(refusal);
  expect(commands).toHaveBeenCalledTimes(1);
  expect(accounting.finish).toHaveBeenCalledTimes(1);
});

it('preserves the transport error when its budget is exhausted without spending schema retries', async () => {
  spec.agents.transportRetries = 0;
  const commands = scriptCommands(async () => ({ exitCode: 1, stderr: 'ECONNRESET PRIVATE' }));
  await expect(createDispatch(spec)(work, env, accounting)).rejects.toBeInstanceOf(TransportFailure);
  expect(commands).toHaveBeenCalledTimes(1);
  expect(accounting.finish.mock.calls).toEqual([[
    expect.any(String), expect.any(Object), 'Agent transport failure (exit 1)',
    { exitCode: 1, failureKind: 'transport' },
  ]]);
});

it('records provider cost and measured models when the envelope has no top-level model', async () => {
  spec.agents.runtime = 'claude-code';
  scriptCommands(async () => ({ stdout: JSON.stringify({
    result: JSON.stringify({ status: 'pass', summary: 'done' }),
    modelUsage: { measured: { inputTokens: 7, outputTokens: 2 } }, total_cost_usd: 0.02,
  }) }));
  await createDispatch(spec)(work, env, accounting);
  expect(accounting.finish.mock.calls[0][1]).toMatchObject({
    observedModel: 'measured', input: 7, output: 2, cost: 0.02, costSource: 'provider',
  });
});

it('keeps changing tree evidence in the Claude user message only', async () => {
  spec.agents.runtime = 'claude-code';
  const commands = scriptCommands(async () => ({
    stdout: JSON.stringify({ result: JSON.stringify({ status: 'pass', summary: 'done' }) }),
  }));
  const dispatch = createDispatch(spec);
  for (const tree of ['initial-tree', 'revised-tree']) {
    await dispatch({ ...work, role: 'resolver', job: 'parity', target: tree, evidence: `patch:${tree}` }, env, accounting);
  }
  const [first, second] = commands.mock.calls.map(([{ args = [] }]) => ({
    system: args[args.indexOf('--append-system-prompt') + 1], prompt: args[args.indexOf('-p') + 1],
  }));
  expect(first.system).toBe(second.system);
  expect(first.system).not.toContain('initial-tree');
  expect(first.prompt).toContain('patch:initial-tree');
  expect(second.prompt).not.toContain('initial-tree');
  expect(second.prompt).toContain('patch:revised-tree');
});

it('propagates the physical invocation error without recording private details', async () => {
  const cause = new Error('PRIVATE');
  scriptCommands(async () => { throw cause; });
  await expect(createDispatch(spec)(work, env, accounting)).rejects.toBe(cause);
  expect(accounting.finish.mock.calls).toEqual([[expect.any(String), { coverage: 'unknown' }, 'Agent dispatch rejected']]);
});

it('preserves rejected task evidence and adds the current schema failure on correction', async () => {
  spec.agents.runtime = 'claude-code';
  const previous = { error: 'rejected edit', patch: { base: 'base', tree: 'rejected', diff: '+attempted change' } };
  const prompts: string[] = [];
  scriptCommands(async ({ args = [] }) => {
    prompts.push(args[args.indexOf('-p') + 1]);
    const response = prompts.length === 1 ? { status: 'pass' } : { status: 'pass', summary: 'fixed' };
    return { stdout: JSON.stringify({ result: JSON.stringify(response) }) };
  });
  await createTestDispatch()({ ...work, previous }, env, accounting);
  const [initial, correction] = prompts.map(text => JSON.parse(text.split('Assignment JSON:\n').at(-1)!));
  expect(initial.recoverySubject).toBeUndefined();
  expect(correction).toMatchObject({
    previous, recoverySubject: { edits: [], error: expect.stringContaining('Invalid agent response schema') },
  });
});

it('returns the rejected response in the correction prompt', async () => {
  spec.agents.runtime = 'claude-code';
  const prompts: string[] = [];
  scriptCommands(async ({ args = [] }) => {
    prompts.push(args[args.indexOf('-p') + 1]);
    return { stdout: JSON.stringify({ result: JSON.stringify({ status: 'pass', summary: 'done' }) }) };
  });
  let rejected: unknown;
  let calls = 0;
  await createTestDispatch()(work, {
    ...env,
    validateResponse: async value => {
      if (calls++ === 0) {
        rejected = value;
        throw new ResponseCorrection('invalid seam break', value);
      }
    },
  }, accounting);
  const [, correction] = prompts.map(text => JSON.parse(text.split('Assignment JSON:\n').at(-1)!));
  expect(correction.recoverySubject).toMatchObject({ error: 'invalid seam break' });
  expect(correction.recoverySubject.response).toEqual(rejected);
  expect(calls).toBe(2);
});

it('records qualified jobs, segment manifests and backend framing separately from usage', async () => {
  spec.agents.runtime = 'claude-code';
  let calls = 0;
  scriptCommands(async () => {
    calls++;
    return { stdout: JSON.stringify({ result: JSON.stringify(calls === 1 ? {} : { status: 'pass', summary: 'fixed' }),
      usage: { input_tokens: 4, output_tokens: 1 } }) };
  });
  await createTestDispatch()({ ...work, job: 'task', stage: 3 }, env, accounting);
  const [initial, correction] = accounting.start.mock.calls.map(call => call[3]);
  expect(initial).toMatchObject({
    job: 'task', jobId: 'implementer.task', retry: 'initial', transportHash: expect.any(String),
    segments: { role: { sha256: expect.any(String), bytes: expect.any(Number) }, attempt: { sha256: expect.any(String), bytes: expect.any(Number) } },
    selected: expect.arrayContaining(['role', 'task', 'attempt']), omitted: expect.any(Array), locators: expect.arrayContaining(['tree:tree-id', 'source:source-id']),
  });
  expect(initial?.transportHash).not.toBe(accounting.start.mock.calls[0][2]);
  expect(correction).toMatchObject({ job: 'task', jobId: 'implementer.task', retry: 'schema', parent: expect.any(String) });
  expect(correction?.segments?.role).toEqual(initial?.segments?.role);
  expect(correction?.segments?.attempt).not.toEqual(initial?.segments?.attempt);
  expect(accounting.finish.mock.calls[0][1]).toMatchObject({ input: 4, output: 1, coverage: 'complete' });
});

it('grants only concrete stage paths and no writable roots for read-only jobs', async () => {
  spec.agents.runtime = 'claude-code';
  const commands = scriptCommands(async ({ args = [] }) => {
    const prompt = args[args.indexOf('-p') + 1] ?? '';
    const audit = prompt.includes('"role":"auditor"');
    const body = audit ? { status: 'pass', summary: 'done', citations: [] }
      : { status: 'pass', summary: 'done' };
    return { stdout: JSON.stringify({ result: JSON.stringify(body) }) };
  });
  const dispatch = createDispatch(spec);
  await dispatch({ ...work, job: 'task', scope: ['lib/a.ts'], ownedPaths: ['lib'] }, env, accounting);
  await dispatch({ ...work, role: 'resolver', job: 'verify', scope: ['.'] }, env, accounting);
  await dispatch({ ...work, role: 'auditor', job: 'parity', scope: ['lib'], obligations: [] }, env, accounting);
  await dispatch({ ...work, role: 'finalizer', job: 'docs', stage: 5, scope: ['lib/a.ts'], ownedPaths: ['lib'] }, env, accounting);
  const checkoutRoots = (roots: readonly string[] = []) => roots.filter(dir => !dir.startsWith(join(spec.pipeline.stateDir, 'sandbox')));
  expect(commands.mock.calls.map(([request]) => checkoutRoots(request.writableRoots))).toEqual([
    [env.cwd], [env.cwd], [], [join(env.cwd, 'lib')],
  ]);
  const taskArgs = commands.mock.calls[0][0].args ?? [];
  expect(taskArgs[taskArgs.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Write,Edit');
  expect(taskArgs[taskArgs.indexOf('--allowedTools') + 1]).toBe('Read,Grep,Glob,Write,Edit');
  expect(commands.mock.calls[0][0].env?.CARGO_TARGET_DIR).toBeUndefined();
  expect(commands.mock.calls[1][0].env?.CARGO_TARGET_DIR).toMatch(/agent-cache-/);
  expect(commands.mock.calls[2][0].writableRoots).toEqual([]);
  expect(commands.mock.calls[2][0].env?.CARGO_TARGET_DIR).toBeUndefined();
});

it('grants parent directories for file paths and does not grant redundant descendants', async () => {
  spec.agents.runtime = 'claude-code';
  mkdirSync(join(env.cwd, 'existing'));
  writeFileSync(join(env.cwd, 'existing/edited.ts'), '');
  const commands = scriptCommands(async () => ({
    stdout: JSON.stringify({ result: JSON.stringify({ status: 'pass', summary: 'done' }) }),
  }));
  const dispatch = createDispatch(spec);
  await dispatch({ ...work, role: 'finalizer', job: 'docs', stage: 5, scope: ['existing/edited.ts', 'new/nested/created.ts'] }, env, accounting);
  await dispatch({ ...work, role: 'finalizer', job: 'docs', stage: 5, scope: ['new/nested/created.ts', 'new/other.ts', 'root.ts'] }, env, accounting);
  const checkoutRoots = (roots: readonly string[] = []) => roots.filter(dir => !dir.startsWith(join(spec.pipeline.stateDir, 'sandbox')));
  expect(commands.mock.calls.map(([request]) => checkoutRoots(request.writableRoots))).toEqual([
    [join(env.cwd, 'existing'), join(env.cwd, 'new/nested')], [env.cwd],
  ]);
});

it('gives agents read-only access to Lore snippet retrieval', async () => {
  spec.agents.runtime = 'claude-code';
  const directory = join(env.sourceRoot, 'index');
  mkdirSync(directory);
  const retrieval = { command: process.execPath, args: ['lore-cli.js', 'mcp', '--db', 'lore.db'], readable: [directory] };
  const commands = scriptCommands(async () => ({
    stdout: JSON.stringify({ result: JSON.stringify({ status: 'pass', summary: 'done' }) }),
  }));
  await createTestDispatch()(work, { ...env, retrieval }, accounting);
  const [{ args = [], readableRoots = [] }] = commands.mock.calls.at(-1)!;
  expect(readableRoots).toContain(directory);
  expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]!)).toEqual({
    lore: { command: retrieval.command, args: retrieval.args },
  });
  expect(args[args.indexOf('--allowedTools') + 1]).toContain('mcp__lore__lore_snippet');
});

it('allows the Lore retrieval server in Copilot invocations', async () => {
  const retrieval = { command: process.execPath, args: ['lore-cli.js', 'mcp'], readable: [env.sourceRoot] };
  const commands = scriptCommands(async () => ({
    stdout: [
      JSON.stringify({ type: 'assistant.message', data: { content: JSON.stringify({
        status: 'pass', summary: 'done',
      }) } }),
      JSON.stringify({ type: 'result', exitCode: 0 }),
    ].join('\n'),
  }));
  await createTestDispatch()(work, { ...env, retrieval }, accounting);
  const [{ args = [] }] = commands.mock.calls[0];
  expect(args).toContain('--allow-tool=lore');
  expect(JSON.parse(args[args.indexOf('--additional-mcp-config') + 1]!)).toEqual({
    mcpServers: { lore: { command: retrieval.command, args: retrieval.args } },
  });
});

it('keeps stable role and workspace segment hashes across assignments and schema retries', async () => {
  spec.agents.runtime = 'claude-code';
  let calls = 0;
  scriptCommands(async () => {
    calls++;
    return { stdout: JSON.stringify({ result: JSON.stringify(calls === 1 ? {} : { status: 'pass', summary: 'done' }) }) };
  });
  const dispatch = createTestDispatch();
  await dispatch(work, env, accounting);
  await dispatch(work, env, accounting);
  const metadata = accounting.start.mock.calls.map(call => call[3]);
  expect(metadata).toHaveLength(3);
  expect(metadata[1]?.segments?.role).toEqual(metadata[0]?.segments?.role);
  expect(metadata[2]?.segments?.role).toEqual(metadata[0]?.segments?.role);
  expect(metadata[2]?.segments?.workspace).toEqual(metadata[0]?.segments?.workspace);
});

it('uses the injected retry sleep and stops when aborted during backoff', async () => {
  spec.agents.runtime = 'claude-code';
  const delays: number[] = [];
  const controller = new AbortController();
  const commands = scriptCommands(async () => ({ stdout: JSON.stringify({ result: JSON.stringify({ status: 'pass' }) }) }));
  const dispatch = createDispatch(spec, {
    sleep: async (ms, signal) => {
      delays.push(ms);
      controller.abort(new Error('cancelled during backoff'));
      signal?.throwIfAborted();
    },
  });
  await expect(dispatch(work, { ...env, signal: controller.signal }, accounting)).rejects.toThrow('cancelled during backoff');
  expect(commands).toHaveBeenCalledTimes(1);
  expect(delays).toHaveLength(1);
  expect(delays[0]).toBeGreaterThan(0);
});

it('selects the DSH provider, profile, home and extra arguments from agent config', async () => {
  spec.agents.runtime = 'deepseek';
  spec.agents.tiers = { balanced: { model: 'deepseek-flash', effort: 'high' } };
  const home = join(root, 'dsh');
  mkdirSync(home, { recursive: true });
  spec.agents.deepseek = {
    auth: 'account', profile: 'custom', permissionMode: 'danger-full-access', home, extraArgs: ['--from-config'],
  };
  const patches: unknown[] = [];
  const commands = scriptCommands(async ({ args = [] }) => {
    for (let index = 0; index < args.length; index++) {
      if (args[index] !== '--patch') continue;
      const path = args[index + 1]!;
      const text = path === join(spec.pipeline.stateDir, '.aamf-deepseek', 'patch.json')
        ? readFileSync(path, 'utf8')
        : process.getBuiltinModule('node:fs').readFileSync(path, 'utf8');
      patches.push(JSON.parse(text));
      index++;
    }
    return {
      stdout: [
        JSON.stringify({ type: 'session', sessionId: 'session-1', cwd: env.cwd }),
        JSON.stringify({ type: 'final', sessionId: 'session-1', reason: { kind: 'completed' },
          text: JSON.stringify({ status: 'pass', summary: 'done' }) }),
      ].join('\n'),
    };
  });

  const shellWork = { ...work, job: 'scaffold' as const, stage: 2, scope: ['.'], ownedPaths: ['.'] };
  await createDispatch(spec)(shellWork, env, accounting);

  const request = commands.mock.calls[0][0];
  expect(request.args).toEqual(expect.arrayContaining([
    '--profile', 'custom', '--permission-mode', 'danger-full-access', '--approval-policy', 'never', '--from-config',
  ]));
  const disabledDelegatePlugins = [
    { id: 'tool-subagent', disabled: true },
    { id: 'tool-subagent-fork', disabled: true },
    { id: 'tool-subagent-control', disabled: true },
    { id: 'tool-agent-team', disabled: true },
    { id: 'tool-workflow', disabled: true },
  ];
  expect(patches).toEqual(expect.arrayContaining([
    [
      { id: 'agent-default-model', config: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' } },
      ...disabledDelegatePlugins,
    ],
    [{ id: 'credentials', disabled: false }, { id: 'authorization', disabled: false },
      { id: 'deepseek-account', disabled: false }],
  ]));
  expect(request.env?.DSH_HOME).toBe(home);
  expect(request.writableRoots).toContain(home);
  expect(request.readableRoots).toContain(join(spec.pipeline.stateDir, '.aamf-deepseek'));
});

it('runs DeepSeek through the DSH headless JSON stream and reports measured usage', async () => {
  spec.agents.runtime = 'deepseek';
  spec.agents.tiers = {
    fast: { model: 'deepseek-flash', effort: 'high' },
    balanced: { model: 'deepseek-flash', effort: 'high' },
    frontier: { model: 'deepseek-flash', effort: 'high' },
  };
  spec.agents.byRole = { planner: { model: 'deepseek-v4-pro' } };
  const result = JSON.stringify({ status: 'pass', summary: 'done' });
  let patch: unknown;
  const commands = scriptCommands(async ({ args = [] }) => {
    const index = args.indexOf('--patch');
    if (index >= 0) {
      patch = JSON.parse(process.getBuiltinModule('node:fs').readFileSync(args[index + 1]!, 'utf8'));
    }
    return {
      stdout: [
        JSON.stringify({ type: 'session', sessionId: 'session-1', cwd: env.cwd }),
        JSON.stringify({
          type: 'status', phase: 'step_end', turn: 1, step: 1,
          usage: { inputTokens: 4, outputTokens: 1, cacheReadTokens: 2 },
        }),
        JSON.stringify({ type: 'final', sessionId: 'session-1', reason: { kind: 'completed' }, text: result }),
      ].join('\n'),
    };
  });
  const shellWork = { ...work, job: 'scaffold' as const, stage: 2, scope: ['.'], ownedPaths: ['.'] };
  const request = materialize(spec, shellWork);

  await expect(createDispatch(spec)(shellWork, env, accounting)).resolves.toMatchObject(JSON.parse(result));

  const [{ args, stdin }] = commands.mock.calls[0];
  expect(args).toEqual(expect.arrayContaining([
    '--profile', 'headless', '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never',
  ]));
  expect(args?.at(-1)).toBe('-');
  expect(stdin).toBe(request.prefix + request.suffix);
  expect(patch).toEqual([
    {
      id: 'agent-default-model',
      config: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
    },
    { id: 'tool-subagent', disabled: true },
    { id: 'tool-subagent-fork', disabled: true },
    { id: 'tool-subagent-control', disabled: true },
    { id: 'tool-agent-team', disabled: true },
    { id: 'tool-workflow', disabled: true },
  ]);
  expect(accounting.start.mock.calls[0][3]).toMatchObject({ backend: 'deepseek', effort: 'high' });
  expect(accounting.finish.mock.calls[0][1]).toMatchObject({
    coverage: 'complete', input: 6, output: 1, cacheRead: 2,
  });
});

it('writes raw DeepSeek output and metadata to the run agent log directory', async () => {
  spec.agents.runtime = 'deepseek';
  spec.agents.tiers = {
    fast: { model: 'deepseek-flash', effort: 'high' },
    balanced: { model: 'deepseek-flash', effort: 'high' },
    frontier: { model: 'deepseek-flash', effort: 'high' },
  };
  const stdout = [
    JSON.stringify({ type: 'session', sessionId: 'session-1', cwd: env.cwd }),
    JSON.stringify({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 4, outputTokens: 1 } }),
    JSON.stringify({
      type: 'final', sessionId: 'session-1', reason: { kind: 'completed' },
      text: JSON.stringify({ status: 'pass', summary: 'done' }),
    }),
  ].join('\n');
  scriptCommands(async () => ({ stdout }));

  await createDispatch(spec)(work, env, accounting);

  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const directory = join(spec.pipeline.stateDir, '.aamf-agent-logs');
  const files = actual.readdirSync(directory);
  const log = files.find(name => name.endsWith('.log'));
  const meta = files.find(name => name.endsWith('.meta.json'));
  expect(log).toBeDefined();
  expect(meta).toBeDefined();
  expect(actual.readFileSync(join(directory, log!), 'utf8')).toContain('"type":"final"');
  const expectedId = accounting.start.mock.calls[0][4];
  expect(expectedId).toEqual(expect.any(String));
  expect(log).toBe(`${expectedId}.log`);
  expect(meta).toBe(`${expectedId}.meta.json`);
  expect(JSON.parse(actual.readFileSync(join(directory, meta!), 'utf8'))).toMatchObject({
    id: expectedId, stage: 'stage-0', role: 'implementer', model: 'deepseek-flash', attempt: 1,
    taskId: work.workId, status: 'ok',
  });
});

it('runs Antigravity through agy stream-json and reports measured usage', async () => {
  spec.agents.runtime = 'antigravity';
  spec.verification.offlineVerify = true;
  spec.agents.tiers = {
    fast: { model: 'gemini-helium-high', effort: 'high' },
    balanced: { model: 'gemini-helium-high', effort: 'high' },
    frontier: { model: 'gemini-helium-high', effort: 'high' },
  };
  const result = JSON.stringify({ status: 'pass', summary: 'done' });
  const commands = scriptCommands(async () => ({
    stdout: [
      JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: { model: 'gemini-helium-high' } }),
      JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: result } }),
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-1', status: 'SUCCESS', response: result,
          usage: { input_tokens: 10, output_tokens: 3, cache_read_tokens: 4, thinking_tokens: 2, total_tokens: 13 },
        },
      }),
    ].join('\n'),
  }));
  const shellWork = { ...work, job: 'scaffold' as const, stage: 2, scope: ['.'], ownedPaths: ['.'] };
  const request = materialize(spec, shellWork);

  await expect(createDispatch(spec)(shellWork, env, accounting)).resolves.toMatchObject(JSON.parse(result));

  const [{ args = [], env: launchEnv }] = commands.mock.calls[0];
  expect(args).toEqual(expect.arrayContaining([
    '-p', request.prefix + request.suffix,
    '--output-format', 'stream-json',
    '--model', 'gemini-helium-high',
    '--effort', 'high',
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '--no-server',
  ]));
  expect(launchEnv?.CARGO_TARGET_DIR).toMatch(/agent-cache-/);
  expect(launchEnv?.CARGO_NET_OFFLINE).toBe('true');
  expect(accounting.start.mock.calls[0][3]).toMatchObject({ backend: 'antigravity', effort: 'high' });
  expect(accounting.finish.mock.calls[0][1]).toMatchObject({
    coverage: 'complete', observedModel: 'gemini-helium-high', input: 14, output: 3, cacheRead: 4,
  });
});

it('includes exit code and retryAfterMs in transport failure messages without leaking stderr', () => {
  expect(() => terminal({
    agent: 'implementer', success: false, exitCode: 429, stdout: '', stderr: 'SECRET_TOKEN',
    timedOut: false, cancelled: false, duration: 10, failureKind: 'rate-limit', retryAfterMs: 5000,
    outputPath: '', outputExists: false, tokenUsage: null,
  }, false)).toThrow('Agent rate-limit failure (exit 429, retry after 5000ms)');
});

it('writes structured events to events.jsonl instead of discarding them', async () => {
  const dir = join(spec.pipeline.stateDir, '.aamf-agent-logs');
  const logger = createEventLogger(dir);
  logger.warn('retrying transport failure', { attempt: 2, retryAfterMs: 100 });
  logger.error('provider exhausted', { exitCode: 1 });
  const lines = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(lines).toEqual([
    { ts: expect.any(String), level: 'warn', message: 'retrying transport failure', context: { attempt: 2, retryAfterMs: 100 } },
    { ts: expect.any(String), level: 'error', message: 'provider exhausted', context: { exitCode: 1 } },
  ]);
});

it('grants pack toolReadableRoots in the sandbox only for shell-enabled jobs without adding them to addDirs', async () => {
  spec.agents.runtime = 'claude-code';
  spec.target.language = 'typescript';
  const expectedToolRoot = language(spec, 'typescript').environment.toolReadableRoots?.()[0];
  expect(expectedToolRoot).toBeDefined();
  const commands = scriptCommands(async ({ args = [] }) => {
    const prompt = args[args.indexOf('-p') + 1] ?? '';
    const audit = prompt.includes('"role":"auditor"');
    const body = audit ? { status: 'pass', summary: 'done', citations: [] }
      : { status: 'pass', summary: 'done' };
    return { stdout: JSON.stringify({ result: JSON.stringify(body) }) };
  });
  const dispatch = createDispatch(spec);
  await dispatch({ ...work, job: 'scaffold', stage: 2, scope: ['.'], ownedPaths: ['.'] }, env, accounting);
  await dispatch({ ...work, role: 'auditor', job: 'parity', scope: ['lib'], obligations: [] }, env, accounting);
  const [shellCall, readCall] = commands.mock.calls.map(([request]) => request);
  expect(shellCall.readableRoots).toContain(expectedToolRoot);
  expect(shellCall.args).not.toContain(expectedToolRoot);
  expect(readCall.readableRoots).not.toContain(expectedToolRoot);
});

it('allows a correction retry to return pass after an info or minor finding on a pass response', async () => {
  spec.agents.runtime = 'claude-code';
  for (const severity of ['info', 'minor'] as const) {
    const prompts: string[] = [];
    const proposalWork = { ...work, role: 'planner' as const, job: 'proposal' as const, plan: null, scope: [], obligations: [] };
    const plan = {
      architecture: 'Pure functions',
      units: [{
        id: 'math', root: 'lib', contract: 'Add numbers',
        tasks: [{ id: 'sum', description: 'Implement sum', sources: ['add.ts'], paths: ['lib/add.ts'], obligations: [] }],
      }],
      obligations: [{ id: 'signed', description: 'Accept negative values' }],
      finalization: { tests: ['test.ts'], documentation: ['README.md'] },
    };
    scriptCommands(async ({ args = [] }) => {
      prompts.push(args[args.indexOf('-p') + 1]);
      const response = prompts.length === 1
        ? {
          status: 'pass',
          summary: 'complete plan with advisory note',
          plan,
          findings: [
            { id: 'note', message: 'advisory', paths: ['.'], obligations: [], severity },
            { id: 'note', message: 'duplicate', paths: ['.'], obligations: [], severity },
          ],
        }
        : { status: 'pass', summary: 'removed duplicate finding', plan, findings: [] };
      return { stdout: JSON.stringify({ result: JSON.stringify(response) }) };
    });

    const result = await createTestDispatch()(proposalWork, env, accounting);
    expect(result).toMatchObject({ status: 'pass', plan, findings: [] });
    const [, correction] = prompts.map(text => JSON.parse(text.split('Assignment JSON:\n').at(-1)!));
    expect(correction.recoverySubject.error).toContain('Duplicate finding');
    expect(correction.recoverySubject.error).not.toContain('Preserve status "failed"');
  }
});

it('keeps status failed locked on correction retries for blocking, malformed, or failed findings and strict audit jobs', async () => {
  spec.agents.runtime = 'claude-code';
  const cases = [
    { assignment: work, first: { status: 'pass', summary: 'major defect', findings: [{ id: 'bug', message: 'broken', paths: ['lib'], obligations: ['outside'], severity: 'major' }] } },
    { assignment: work, first: { status: 'pass', summary: 'critical defect', findings: [{ id: 'bug', message: 'broken', paths: ['lib'], obligations: ['outside'], severity: 'critical' }] } },
    { assignment: work, first: { status: 'pass', summary: 'unclassified defect', findings: [{ id: 'bug', message: 'broken', paths: ['lib'], obligations: ['outside'] }] } },
    { assignment: work, first: { status: 'pass', summary: 'mixed findings', findings: [
      { id: 'note', message: 'ok', paths: ['lib'], obligations: [], severity: 'info' },
      { id: 'bug', message: 'broken', paths: ['lib'], obligations: [], severity: 'major' },
    ] } },
    { assignment: work, first: { status: 'pass', summary: 'partial advisory', findings: [{ severity: 'minor' }] } },
    { assignment: work, first: { status: 'pass', summary: 'non-object finding', findings: [null] } },
    { assignment: work, first: { status: 'failed', summary: 'failed upfront', findings: [] } },
    {
      assignment: { ...work, role: 'auditor' as const, job: 'parity' as const, obligations: [] },
      first: {
        status: 'pass', summary: 'audit note', citations: [],
        findings: [{ id: 'note', message: 'minor defect', paths: ['lib'], obligations: [], severity: 'minor' }],
      },
    },
  ];
  for (const { assignment, first } of cases) {
    const prompts: string[] = [];
    let calls = 0;
    scriptCommands(async ({ args = [] }) => {
      prompts.push(args[args.indexOf('-p') + 1]);
      calls++;
      const retry = assignment.role === 'auditor'
        ? { status: 'pass', summary: 'tried to drop finding', citations: [], findings: [] }
        : { status: 'pass', summary: 'tried to clear failure' };
      return { stdout: JSON.stringify({ result: JSON.stringify(calls === 1 ? first : retry) }) };
    });

    await expect(createTestDispatch()(assignment, {
      ...env,
      validateResponse: async () => {
        if (calls === 1) throw new ResponseCorrection('invalid claim');
      },
    }, accounting)).rejects.toThrow('A correction cannot reverse a reported failure');
    const [, second] = prompts.map(text => JSON.parse(text.split('Assignment JSON:\n').at(-1)!));
    expect(second.recoverySubject.error).toContain('Preserve status "failed"');
  }
});
