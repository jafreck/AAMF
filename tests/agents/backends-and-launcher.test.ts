import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { AgentLauncher as CadreAgentLauncher, RateLimitGate } from '@cadre-dev/framework/runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ClaudeCodeBackendAdapter,
  CopilotBackendAdapter,
  ROLE_REGISTRY,
  ReplayBackendAdapter,
  AgentLauncher,
  PromptAssembler,
  createBackendAdapter,
  getReplayCandidateFilenames,
  parseRetryAfterMs,
  reconcileOrphanedAgentMetaFiles,
  type InvocationEvent,
  writeReplayFixture,
} from '../../src/agents/index.js';
import { parseMigrationSpec } from '../../src/spec/loader.js';
import type {
  InvocationRecord,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxExecutor,
} from '../../src/spec/contracts.js';

const execFileAsync = promisify(execFile);

function makeSpec(agentsOverrides: Record<string, unknown> = {}) {
  return parseMigrationSpec({
    projectName: 'launcher-test',
    source: { path: './src', language: 'c' },
    target: { outputPath: './out', language: 'rust' },
    agents: agentsOverrides,
  });
}

async function makePrompt(role: 'implementer' | 'auditor', unitId = 'core') {
  const assembler = new PromptAssembler(makeSpec());
  return assembler.assemble({
    role,
    unitId,
    unit: {
      architecture: 'Core unit',
      charterMd: 'Core charter invariants.',
    },
    taskContext: {
      targetFiles: ['crates/core/src/lib.rs'],
    },
  });
}

const SAMPLE_MCP_SERVERS = {
  'aamf-kb': { type: 'http', url: 'http://127.0.0.1:9001/mcp' },
  'aamf-kb-target': { type: 'http', url: 'http://127.0.0.1:9002/mcp' },
};

describe('v2 backend adapters (capability mapping & pure output parsing)', () => {
  it('translates capabilities and MCP policies for copilot (read-only vs writable)', async () => {
    const adapter = new CopilotBackendAdapter();
    const auditorPrompt = await makePrompt('auditor');
    const implPrompt = await makePrompt('implementer');

    const roCmd = adapter.buildCommand({
      role: 'auditor',
      capabilities: ROLE_REGISTRY.auditor.capabilities,
      prompt: auditorPrompt,
      model: { model: 'claude-sonnet-5.5', effort: 'medium', tier: 'balanced' },
      mcpServers: SAMPLE_MCP_SERVERS,
      platform: 'darwin',
    });

    expect(roCmd.command).toBe('copilot');
    expect(roCmd.args).toContain('-p');
    expect(roCmd.args[roCmd.args.indexOf('-p') + 1]).toBe(auditorPrompt.combinedPrompt);
    expect(roCmd.args).toContain('--model');
    expect(roCmd.args).toContain('--allow-all-tools');
    expect(roCmd.args).toContain('--allow-all-paths');
    expect(roCmd.args).toContain('--reasoning-effort');
    expect(roCmd.args).toContain('--deny-tool=write');
    expect(roCmd.args).toContain('--deny-tool=shell');
    const excludedFlag = roCmd.args.find((a) => a.startsWith('--excluded-tools='));
    expect(excludedFlag).toBeDefined();
    expect(excludedFlag).toContain('create');
    expect(excludedFlag).toContain('edit');
    expect(excludedFlag).toContain('bash');
    expect(excludedFlag).toContain('task');

    // Auditor has both source-kb and target-kb
    const mcpArgs = roCmd.args.filter((_, idx, arr) => arr[idx - 1] === '--additional-mcp-config');
    expect(mcpArgs).toHaveLength(2);

    // Architect has source-kb only (Stage 1) while remaining strictly read-only
    const archCmd = adapter.buildCommand({
      role: 'architect',
      capabilities: ROLE_REGISTRY.architect.capabilities,
      prompt: auditorPrompt,
      model: { model: 'gpt-6-sol', tier: 'frontier' },
      mcpServers: SAMPLE_MCP_SERVERS,
      platform: 'darwin',
    });
    const archMcpArgs = archCmd.args.filter((_, idx, arr) => arr[idx - 1] === '--additional-mcp-config');
    expect(archMcpArgs).toHaveLength(1);
    expect(archMcpArgs.some((arg) => arg.includes('"aamf-kb"'))).toBe(true);
    expect(archMcpArgs.some((arg) => arg.includes('"aamf-kb-target"'))).toBe(false);
    const archExcluded = archCmd.args.find((a) => a.startsWith('--excluded-tools='));
    expect(archExcluded).toContain('apply_patch');

    // Implementer allows write & execute
    const rwCmd = adapter.buildCommand({
      role: 'implementer',
      capabilities: ROLE_REGISTRY.implementer.capabilities,
      prompt: implPrompt,
      model: { model: 'claude-sonnet-5.5', tier: 'balanced' },
      mcpServers: SAMPLE_MCP_SERVERS,
    });
    expect(rwCmd.args).not.toContain('--deny-tool=write');
    expect(rwCmd.args).not.toContain('--deny-tool=shell');
    const rwExcluded = rwCmd.args.find((a) => a.startsWith('--excluded-tools='));
    expect(rwExcluded).not.toContain('edit');
    expect(rwExcluded).not.toContain('bash');
  });

  it('parses Copilot JSONL token usage including cached tokens and rate-limit errors', () => {
    const adapter = new CopilotBackendAdapter();
    const jsonl = [
      JSON.stringify({
        type: 'assistant.message',
        data: {
          messageId: 'm1',
          content: '```aamf-json\n{"status":"completed","summary":"done"}\n```',
        },
      }),
      JSON.stringify({
        type: 'result',
        exitCode: 0,
        usage: {
          inputTokens: 10_000,
          cachedInputTokens: 7_500,
          outputTokens: 500,
        },
      }),
    ].join('\n');

    const parsed = adapter.parseOutput(jsonl, '', 0);
    expect(parsed.success).toBe(true);
    expect(parsed.usage).toMatchObject({
      inputTokens: 10_000,
      cachedTokens: 7_500,
      outputTokens: 500,
    });
    expect(parsed.textContent).toContain('"summary":"done"');

    const rateLimited = adapter.parseOutput(
      JSON.stringify({
        type: 'session.error',
        data: { statusCode: 429, message: 'Rate limit exceeded. Retry-After: 5', retryAfter: 5 },
      }),
      '',
      1,
    );
    expect(rateLimited.success).toBe(false);
    expect(rateLimited.failureKind).toBe('rate-limit');
    expect(rateLimited.retryAfterMs).toBe(5_000);
  });

  it('classifies truncated Copilot JSONL streams (no result event and no aamf-json) as transport failures retried by AgentLauncher', async () => {
    const adapter = new CopilotBackendAdapter();
    const jsonl = (...events: Record<string, unknown>[]) => events.map((e) => JSON.stringify(e)).join('\n');

    const truncated = jsonl({ type: 'assistant.message', data: { messageId: 'm1', content: 'Inspecting...' } });
    expect(adapter.parseOutput(truncated, '', 0)).toMatchObject({
      success: false,
      failureKind: 'transport',
      error: expect.stringContaining('terminated prematurely without a result event'),
    });

    const midBlock = jsonl({
      type: 'assistant.message_delta',
      data: { messageId: 'm2', deltaContent: '```aamf-json\n{"status":"completed","sum' },
    });
    expect(adapter.parseOutput(midBlock, '', 0)).toMatchObject({ success: false, failureKind: 'transport' });

    const partialWithErr = jsonl(
      { type: 'assistant.message', data: { messageId: 'm3', content: 'Starting...' } },
      { type: 'session.error', data: { statusCode: 429, message: 'Too many requests', retryAfter: 3 } },
    );
    expect(adapter.parseOutput(partialWithErr, '', 0)).toMatchObject({
      success: false,
      failureKind: 'rate-limit',
      retryAfterMs: 3_000,
      error: expect.stringContaining('Too many requests'),
    });

    const completeNoResult = jsonl({
      type: 'assistant.message',
      data: { messageId: 'm4', content: '```aamf-json\n{"status":"completed","summary":"ok"}\n```' },
    });
    expect(adapter.parseOutput(completeNoResult, '', 0).success).toBe(true);

    const okPayload = JSON.stringify({
      status: 'completed',
      summary: 'Recovered',
      taskId: 't-stream',
      implementedFiles: ['crates/core/src/lib.rs'],
      testFiles: [],
      dischargedPlaceholders: [],
    });
    let calls = 0;
    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(): Promise<SandboxExecResult> {
        calls += 1;
        const stdout =
          calls === 1
            ? truncated
            : jsonl(
                { type: 'assistant.message', data: { messageId: 'm5', content: `\`\`\`aamf-json\n${okPayload}\n\`\`\`` } },
                { type: 'result', exitCode: 0, usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 200 } },
              );
        return { exitCode: 0, stdout, stderr: '', durationMs: 10, timedOut: false };
      },
    };
    const launcher = new AgentLauncher({
      spec: makeSpec({ runtime: 'copilot' }),
      sandbox,
      backend: adapter,
      maxTransportRetries: 2,
      sleep: async () => undefined,
    });
    const res = await launcher.launch({
      role: 'implementer',
      stage: 3,
      generation: 0,
      prompt: await makePrompt('implementer'),
      cwd: process.cwd(),
      taskId: 't-stream',
      attempt: 1,
    });
    expect(res).toMatchObject({ ok: true, transportRetries: 1 });
    expect(calls).toBe(2);
    expect(res.invocation.attempt).toBe(1);
  });

  it('translates capabilities and 3-layer prompts for claude-code and parses Claude JSON envelopes', async () => {
    const adapter = new ClaudeCodeBackendAdapter();
    const auditorPrompt = await makePrompt('auditor');

    const cmd = adapter.buildCommand({
      role: 'auditor',
      capabilities: ROLE_REGISTRY.auditor.capabilities,
      prompt: auditorPrompt,
      model: { model: 'claude-sonnet-5-5', tier: 'balanced' },
      mcpServers: SAMPLE_MCP_SERVERS,
    });

    expect(cmd.command).toBe('claude');
    const sysPrompt = cmd.args[cmd.args.indexOf('--append-system-prompt') + 1];
    const dynPrompt = cmd.args[cmd.args.indexOf('-p') + 1];
    expect(sysPrompt).toContain(auditorPrompt.systemPrefix);
    expect(sysPrompt).toContain(auditorPrompt.unitPrefix);
    expect(dynPrompt).toBe(auditorPrompt.dynamicSuffix);

    const allowed = cmd.args[cmd.args.indexOf('--allowedTools') + 1];
    const disallowed = cmd.args[cmd.args.indexOf('--disallowedTools') + 1];
    expect(allowed).toContain('Read');
    expect(allowed).toContain('Glob');
    expect(allowed).toContain('Grep');
    expect(allowed).toContain('mcp__aamf-kb__*');
    expect(allowed).toContain('mcp__aamf-kb-target__*');
    expect(allowed).not.toContain('Edit');
    expect(allowed).not.toContain('Bash');
    expect(disallowed).toContain('Edit');
    expect(disallowed).toContain('Write');
    expect(disallowed).toContain('Bash');
    expect(disallowed).toContain('Task');
    expect(cmd.args).toContain('--strict-mcp-config');
    expect(cmd.args).toContain('--mcp-config');

    const envelope = JSON.stringify({
      type: 'result',
      is_error: false,
      result: '```aamf-json\n{"status":"completed","summary":"ok"}\n```',
      usage: {
        input_tokens: 2_000,
        cache_read_input_tokens: 8_000,
        cache_creation_input_tokens: 500,
        output_tokens: 400,
      },
    });
    const parsed = adapter.parseOutput(envelope, '', 0);
    expect(parsed.success).toBe(true);
    expect(parsed.usage).toEqual({
      inputTokens: 10_500,
      cachedTokens: 8_000,
      cacheWriteTokens: 500,
      outputTokens: 400,
    });
  });

  it('maps Claude effort explicitly and rejects unsupported controls while retaining Copilot parity', async () => {
    const prompt = await makePrompt('auditor');
    const base = { role: 'auditor' as const, capabilities: ROLE_REGISTRY.auditor.capabilities, prompt };
    const claude = new ClaudeCodeBackendAdapter();
    for (const effort of ['low', 'medium', 'high', 'max'] as const) {
      const cmd = claude.buildCommand({ ...base, model: { model: 'claude', tier: 'balanced', effort, context: 'default' } });
      expect(cmd.args.slice(cmd.args.indexOf('--effort'), cmd.args.indexOf('--effort') + 2)).toEqual(['--effort', effort]);
      expect(cmd.args).not.toContain('--context');
    }
    const extraHigh = claude.buildCommand({ ...base, model: { model: 'claude', tier: 'balanced', effort: 'xhigh' } });
    expect(extraHigh.args.slice(extraHigh.args.indexOf('--effort'), extraHigh.args.indexOf('--effort') + 2)).toEqual(['--effort', 'max']);
    expect(claude.buildCommand({ ...base, model: { model: 'claude', tier: 'balanced', context: null } }).args).not.toContain('--context');
    for (const effort of ['none', 'minimal'] as const) {
      expect(() => claude.buildCommand({ ...base, model: { model: 'claude', tier: 'balanced', effort } })).toThrow(/does not support reasoning effort/);
    }
    expect(() => claude.buildCommand({ ...base, model: { model: 'claude', tier: 'balanced', context: 'long_context' } })).toThrow(/does not support context/);
    const copilot = new CopilotBackendAdapter().buildCommand({ ...base, model: { model: 'gpt', tier: 'balanced', effort: 'xhigh', context: 'long_context' } });
    expect(copilot.args).toContain('--reasoning-effort');
    expect(copilot.args[copilot.args.indexOf('--reasoning-effort') + 1]).toBe('xhigh');
    expect(copilot.args.slice(copilot.args.indexOf('--context'), copilot.args.indexOf('--context') + 2)).toEqual(['--context', 'long_context']);
  });

  describe('replay backend end-to-end execution through SandboxExecutor', () => {
    const scratchDirs: string[] = [];

    afterEach(async () => {
      for (const dir of scratchDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('only uses task-scoped fixtures by default and requires explicit generic opt-in', async () => {
      const prompt = await makePrompt('implementer');
      const req = { role: 'implementer' as const, taskId: 'task-a', attempt: 2, prompt };
      expect(getReplayCandidateFilenames(req)).toEqual(['implementer__task-a__attempt-2.json', 'implementer__task-a.json']);
      const optIn = getReplayCandidateFilenames(req, { allowGenericFallback: true });
      expect(optIn).toContain('implementer__attempt-2.json');
      expect(optIn).toContain('implementer.json');
      expect(getReplayCandidateFilenames({ ...req, taskId: 'task-b' })).not.toContain('implementer__task-a.json');
      expect(getReplayCandidateFilenames({ ...req, taskId: 'task/a' })).not.toEqual(getReplayCandidateFilenames({ ...req, taskId: 'task_a' }));
      expect(getReplayCandidateFilenames({ ...req, taskId: undefined })).toContain('implementer.json');
      const dir = join(process.cwd(), `.test-replay-fallback-${Date.now()}`);
      scratchDirs.push(dir);
      await writeReplayFixture(dir, 'implementer.json', { textContent: 'generic' });
      await writeReplayFixture(dir, 'implementer__task-a.json', { textContent: 'exact' });
      const read = async (adapter: ReplayBackendAdapter, taskId: string) => {
        const cmd = adapter.buildCommand({ ...req, taskId, capabilities: [], model: { model: 'replay', tier: 'balanced' } });
        try {
          return (await execFileAsync(cmd.command, [...cmd.args], { cwd: process.cwd() })).stdout;
        } catch (err) {
          return (err as { stderr: string }).stderr;
        }
      };
      expect(await read(new ReplayBackendAdapter(dir), 'task-a')).toContain('exact');
      expect(await read(new ReplayBackendAdapter(dir), 'task-b')).toContain('No replay fixture');
      expect(await read(new ReplayBackendAdapter(dir, true), 'task-b')).toContain('generic');
    });

    it('reads recorded replay fixtures from replayDir via sandbox.exec without spawning directly', async () => {
      const replayDir = join(process.cwd(), `.test-replay-v2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      scratchDirs.push(replayDir);

      const prompt = await makePrompt('implementer');
      const candidates = getReplayCandidateFilenames({
        role: 'implementer',
        taskId: 'task-42',
        attempt: 1,
        prompt,
      });
      expect(candidates[0]).toBe('implementer__task-42__attempt-1.json');

      await writeReplayFixture(replayDir, candidates[0]!, {
        textContent: [
          'Implemented task-42.',
          '```aamf-json',
          JSON.stringify({
            status: 'completed',
            summary: 'Implemented task-42 via replay',
            taskId: 'task-42',
            implementedFiles: ['crates/core/src/lib.rs'],
            testFiles: ['crates/core/src/lib.rs'],
            outputFiles: ['crates/core/src/lib.rs'],
          }),
          '```',
        ].join('\n'),
        usage: {
          inputTokens: 4_000,
          cachedTokens: 3_000,
          outputTokens: 600,
        },
      });

      const realSubprocessSandbox: SandboxExecutor = {
        confined: true,
        async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
          const started = Date.now();
          try {
            const { stdout, stderr } = await execFileAsync(req.command, [...(req.args ?? [])], {
              cwd: req.cwd,
            });
            return { exitCode: 0, stdout, stderr, durationMs: Date.now() - started, timedOut: false };
          } catch (err) {
            const e = err as { code?: number; stdout?: string; stderr?: string };
            return {
              exitCode: typeof e.code === 'number' ? e.code : 1,
              stdout: e.stdout ?? '',
              stderr: e.stderr ?? String(err),
              durationMs: Date.now() - started,
              timedOut: false,
            };
          }
        },
      };

      const invocations: InvocationRecord[] = [];
      const launcher = new AgentLauncher({
        spec: makeSpec({ runtime: 'replay', replayDir }),
        sandbox: realSubprocessSandbox,
        backend: new ReplayBackendAdapter(replayDir),
        onInvocation: (rec) => {
          invocations.push(rec);
        },
      });

      const res = await launcher.launch({
        role: 'implementer',
        stage: 3,
        generation: 1,
        prompt,
        cwd: process.cwd(),
        taskId: 'task-42',
        unitId: 'core',
        attempt: 1,
      });

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.output.taskId).toBe('task-42');
        expect(res.output.summary).toBe('Implemented task-42 via replay');
      }
      expect(invocations).toHaveLength(1);
      expect(invocations[0]).toMatchObject({
        role: 'implementer',
        taskId: 'task-42',
        unitId: 'core',
        attempt: 1,
        inputTokens: 4_000,
        cachedTokens: 3_000,
        outputTokens: 600,
        transportRetries: 0,
        status: 'ok',
      });
    });

    it('rejects a replay fixture that reports a different task even when generic fallback is opted in', async () => {
      const replayDir = join(process.cwd(), `.test-replay-mismatch-${Date.now()}`);
      scratchDirs.push(replayDir);
      await writeReplayFixture(replayDir, 'implementer.json', {
        textContent: `\`\`\`aamf-json\n${JSON.stringify({ status: 'completed', summary: 'wrong task', taskId: 'other' })}\n\`\`\``,
      });
      const prompt = await makePrompt('implementer');
      const launcher = new AgentLauncher({
        spec: makeSpec({ runtime: 'replay', replayDir, allowGenericReplayFallback: true }),
        sandbox: { confined: true, exec: async req => {
          const { stdout, stderr } = await execFileAsync(req.command, [...(req.args ?? [])], { cwd: req.cwd });
          return { exitCode: 0, stdout, stderr, durationMs: 1, timedOut: false };
        } },
      });
      const result = await launcher.launch({ role: 'implementer', stage: 3, generation: 0, prompt, cwd: process.cwd(), taskId: 'requested' });
      expect(result).toMatchObject({ ok: false, errorKind: 'semantic', output: { taskId: 'other' } });
      if (!result.ok) expect(result.error).toContain('does not match requested task "requested"');
    });
  });
});

describe('AgentLauncher (sandbox routing, transport retries, cost & accounting)', () => {
  it('dispatches Claude localized implementer fallback with max instead of Copilot xhigh', async () => {
    const exec = vi.fn(async (_req: SandboxExecRequest): Promise<SandboxExecResult> => ({
      exitCode: 0,
      stdout: JSON.stringify({ type: 'result', is_error: false, result: `\`\`\`aamf-json\n${JSON.stringify({ status: 'completed', summary: 'fixed', taskId: 't' })}\n\`\`\`` }),
      stderr: '', durationMs: 1, timedOut: false,
    }));
    const launcher = new AgentLauncher({ spec: makeSpec({ runtime: 'claude-code' }), sandbox: { confined: true, exec } });
    const result = await launcher.launch({ role: 'implementer', stage: 3, generation: 0, prompt: await makePrompt('implementer'), cwd: '/work',
      taskId: 't', difficulty: 'high', attempt: 2, retryKind: 'localized-fix' });
    expect(result).toMatchObject({ ok: true, model: { tier: 'balanced', effort: 'max' } });
    const args = exec.mock.calls[0]![0].args!;
    expect(args[args.indexOf('--effort') + 1]).toBe('max');
    expect(args).not.toContain('xhigh');
  });

  it('does not silently succeed on needs-review and preserves actionable evidence or E2E defect intent', async () => {
    const launch = async (role: 'implementer' | 'auditor' | 'e2e-tester', payload: Record<string, unknown>) => {
      const launcher = new AgentLauncher({
        spec: makeSpec({ runtime: 'claude-code' }),
        sandbox: { confined: true, exec: async () => ({
          exitCode: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: `\`\`\`aamf-json\n${JSON.stringify(payload)}\n\`\`\`` }),
          stderr: '', durationMs: 1, timedOut: false,
        }) },
      });
      const prompt = await new PromptAssembler(makeSpec()).assemble({ role });
      return launcher.launch({ role, stage: role === 'e2e-tester' ? 5 : 3, generation: 0, prompt, cwd: '/work' });
    };
    const incomplete = await launch('implementer', { status: 'needs-review', summary: 'partial', taskId: 'task', outputFiles: ['partial.rs'] });
    expect(incomplete).toMatchObject({ ok: false, errorKind: 'semantic', outcome: 'needs-review', output: { outputFiles: ['partial.rs'] } });
    const finding = { id: 'parity:src/lib.rs:run', severity: 'major', category: 'parity', message: 'wrong result', repairPaths: ['src/lib.rs'] };
    const audit = await launch('auditor', { status: 'needs-review', summary: 'evidence', passed: false, coverage: { checkedFiles: ['src/lib.rs'], checkedSymbols: ['run'] }, findings: [finding] });
    expect(audit).toMatchObject({ ok: true, outcome: 'needs-review', output: { findings: [finding], coverage: { checkedFiles: ['src/lib.rs'] } } });
    const noEvidence = await launch('auditor', { status: 'needs-review', summary: 'unverified', passed: false, coverage: { checkedFiles: [], checkedSymbols: [] } });
    expect(noEvidence).toMatchObject({ ok: false, errorKind: 'semantic', outcome: 'needs-review', output: { passed: false } });
    const contradictory = await launch('auditor', { status: 'needs-review', summary: 'unverified pass', passed: true, coverage: { checkedFiles: ['src/lib.rs'], checkedSymbols: [] } });
    expect(contradictory).toMatchObject({ ok: false, errorKind: 'semantic', outcome: 'needs-review', output: { passed: true } });
    const e2ePayload = {
      summary: 'production defect', notes: 'keep accurate test', outputFiles: ['tests/e2e.rs'],
      suites: [{ name: 'regression', filePath: 'tests/e2e.rs', coveredUnits: ['core'], scenarios: ['empty input'] }],
    };
    const e2e = await launch('e2e-tester', { status: 'needs-review', ...e2ePayload });
    expect(e2e).toMatchObject({ ok: false, errorKind: 'semantic', outcome: 'needs-review', invocation: { status: 'failed' },
      output: { status: 'needs-review', ...e2ePayload } });
    if (!e2e.ok && e2e.errorKind === 'semantic') {
      expect(e2e.output.status).toBe('needs-review');
      expect(e2e.output.outputFiles).toEqual(['tests/e2e.rs']);
    }
    const e2eFailed = await launch('e2e-tester', { status: 'failed', ...e2ePayload });
    expect(e2eFailed).toMatchObject({ ok: false, errorKind: 'semantic', output: { status: 'failed', ...e2ePayload } });
    const api = { targetUnit: 'core', kind: 'additive', reason: 'missing API', proposedApi: 'pub fn core()' };
    expect(await launch('implementer', { status: 'needs-review', summary: 'API handoff', taskId: 'task', apiChangeRequest: api }))
      .toMatchObject({ ok: true, outcome: 'needs-review', output: { apiChangeRequest: api } });
  });

  it('rejects a role outside its registered stages before dispatch', async () => {
    const exec = vi.fn();
    const launcher = new AgentLauncher({ spec: makeSpec(), sandbox: { confined: true, exec } });
    await expect(launcher.launch({
      role: 'implementer', stage: 1, generation: 0, cwd: '/work', prompt: await makePrompt('implementer'),
    })).rejects.toThrow('Role "implementer" cannot run in stage 1');
    expect(exec).not.toHaveBeenCalled();
  });

  it.each(['copilot', 'claude-code', 'replay'])('dispatches each %s attempt through Cadre with the same worktree policy', async runtime => {
    const dispatch = vi.spyOn(CadreAgentLauncher.prototype, 'launchAgent');
    try {
      const exec = vi.fn(async () => ({
        exitCode: 1, stdout: '', stderr: 'connection reset', durationMs: 1, timedOut: false,
      }));
      const launcher = new AgentLauncher({
        spec: makeSpec({ runtime, ...(runtime === 'replay' ? { replayDir: '/fixtures' } : {}) }),
        sandbox: { confined: true, exec },
        maxTransportRetries: 1,
        sleep: async () => {},
      });
      const result = await launcher.launch({
        role: 'implementer', taskId: 't1', stage: 3, generation: 0,
        cwd: '/work', writableDirs: ['/work', '/cache'], readOnlyDirs: ['/source'],
        prompt: await makePrompt('implementer'),
      });
      expect(result).toMatchObject({ ok: false, errorKind: 'transport', transportRetries: 1 });
      expect(exec).toHaveBeenCalledTimes(2);
      expect(dispatch).toHaveBeenCalledTimes(2);
      for (const [invocation, cwd, options] of dispatch.mock.calls) {
        expect(invocation).toMatchObject({ agent: 'implementer', phase: 3, workItemId: 't1' });
        expect(cwd).toBe('/work');
        expect(options?.writableRoots).toEqual(['/work', '/cache']);
        expect(options?.readableRoots).toContain('/source');
      }
    } finally {
      dispatch.mockRestore();
    }
  });

  it('confines receipt writes, retries without incrementing the semantic attempt, and records each attempt separately', async () => {
    const spec = makeSpec({
      runtime: 'copilot',
      tiers: {
        fast: { model: 'claude-haiku-5.5', effort: 'low' },
        balanced: { model: 'claude-sonnet-5.5', effort: 'medium' },
        frontier: { model: 'claude-opus-5.5', effort: 'high' },
      },
      retryEscalation: {
        onAttempt: 2,
        tier: 'frontier',
      },
      costOverrides: {
        'claude-sonnet-5.5': {
          inputPerMillionUsd: 10,
          cachedInputPerMillionUsd: 1,
          outputPerMillionUsd: 20,
        },
      },
    });

    const recordedRequests: SandboxExecRequest[] = [];
    const sleepCalls: number[] = [];
    let currentTime = 1_700_000_000_000;
    let callCount = 0;

    const sandbox: SandboxExecutor = {
      confined: true,
      exec: vi.fn(async (req: SandboxExecRequest): Promise<SandboxExecResult> => {
        recordedRequests.push(req);
        callCount++;
        if (callCount <= 2) {
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              type: 'session.error',
              data: { statusCode: 429, message: 'Too many requests. Retry-After: 2', retryAfter: 2 },
            }),
            stderr: 'HTTP 429 Too Many Requests',
            durationMs: 50,
            timedOut: false,
          };
        }
        return {
          exitCode: 0,
          stdout: [
            JSON.stringify({
              type: 'assistant.message',
              data: {
                messageId: 'msg-1',
                content: [
                  'Audit complete.',
                  '```aamf-json',
                  JSON.stringify({
                    status: 'completed',
                    summary: 'Verified core/lib.rs',
                    passed: true,
                    coverage: {
                      checkedFiles: ['crates/core/src/lib.rs'],
                      checkedSymbols: ['run'],
                    },
                    findings: [],
                  }),
                  '```',
                ].join('\n'),
              },
            }),
            JSON.stringify({
              type: 'result',
              exitCode: 0,
              usage: {
                // 1,000,000 total input (800,000 cached + 200,000 fresh) + 100,000 output
                // Cost = (0.2 * $10) + (0.8 * $1) + (0.1 * $20) = $2.00 + $0.80 + $2.00 = $4.80
                inputTokens: 1_000_000,
                cachedInputTokens: 800_000,
                outputTokens: 100_000,
              },
            }),
          ].join('\n'),
          stderr: '',
          durationMs: 200,
          timedOut: false,
        };
      }),
    };

    const rateLimitGate = new RateLimitGate({
      baseDelayMs: 1_000,
      now: () => currentTime,
      sleep: async (ms: number) => {
        sleepCalls.push(ms);
        currentTime += ms;
      },
    });

    const invocations: InvocationRecord[] = [];
    let id = 0;
    const launcher = new AgentLauncher({
      spec,
      sandbox,
      rateLimitGate,
      now: () => currentTime,
      sleep: async (ms: number) => {
        sleepCalls.push(ms);
        currentTime += ms;
      },
      idGenerator: () => `inv-fixed-${++id}`,
      onInvocation: (rec) => {
        invocations.push(rec);
      },
    });

    const prompt = await makePrompt('auditor');
    const result = await launcher.launch({
      role: 'auditor',
      stage: 3,
      generation: 2,
      prompt,
      cwd: '/work/target',
      // Passing writableDirs on a read-only role must be ignored and forced to []
      writableDirs: ['/work/target'],
      readOnlyDirs: ['/work/source'],
      taskId: 'task-1',
      unitId: 'core',
      attempt: 1,
    });

    expect(result.ok).toBe(true);
    expect(result.transportRetries).toBe(2);
    // Semantic attempt stayed 1 → did NOT escalate to frontier despite 2 transport retries
    expect(result.model.tier).toBe('balanced');
    expect(result.model.model).toBe('claude-sonnet-5.5');
    expect(recordedRequests).toHaveLength(3);
    for (const req of recordedRequests) {
      expect(req.profile).toBe('online-agent');
      const path = req.args![req.args!.indexOf('--usage-output-file') + 1]!;
      expect(req.writableRoots).toEqual([dirname(path)]);
      expect(req.writableRoots).not.toContain('/work/target');
      expect(req.readableRoots).toEqual(['/work/target', '/work/source']);
    }
    expect(sleepCalls).toEqual([2_000, 2_000]);

    expect(invocations.map(r => [r.id, r.status, r.durationMs])).toEqual([
      ['inv-fixed-1', 'failed', 50], ['inv-fixed-2', 'failed', 50], ['inv-fixed-3', 'ok', 200],
    ]);
    expect(invocations[2]).toMatchObject({
      id: 'inv-fixed-3',
      generation: 2,
      stage: 3,
      role: 'auditor',
      taskId: 'task-1',
      unitId: 'core',
      model: 'claude-sonnet-5.5',
      attempt: 1,
      inputTokens: 1_000_000,
      cachedTokens: 800_000,
      outputTokens: 100_000,
      transportRetries: 2,
      durationMs: 200,
      status: 'ok',
    });
    expect(invocations[2]!.costUsd).toBeCloseTo(4.8, 6);
  });

  describe('token accounting', () => {
    it('does not open a pending receipt when cancelled between admission and dispatch', async () => {
      const controller = new AbortController();
      const rateLimitGate = new RateLimitGate({});
      vi.spyOn(rateLimitGate, 'waitIfPaused').mockImplementation(async () => {
        queueMicrotask(() => controller.abort());
        return 0;
      });
      const exec = vi.fn(), onInvocationStart = vi.fn();
      const launcher = new AgentLauncher({ spec: makeSpec(), sandbox: { confined: true, exec }, rateLimitGate, onInvocationStart });
      const result = await launcher.launch({ role: 'auditor', generation: 1, stage: 3, cwd: '/work',
        signal: controller.signal, prompt: await makePrompt('auditor') });
      expect(result).toMatchObject({ ok: false, errorKind: 'cancelled', invocation: { usageStatus: 'complete', inputTokens: 0 } });
      expect(onInvocationStart).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
    });

    it('prices a surviving cumulative receipt by observed model when the sandbox rejects', async () => {
      const rows: InvocationRecord[] = [];
      const launcher = new AgentLauncher({
        spec: makeSpec({ runtime: 'copilot' }),
        sandbox: { confined: true, async exec(req) {
          const args = req.args ?? [];
          await writeFile(args[args.indexOf('--usage-output-file') + 1]!, JSON.stringify({ modelMetrics: {
            'claude-haiku-5.5': { usage: { inputTokens: 1_000_000, outputTokens: 0 } },
            'claude-opus-5.5': { usage: { inputTokens: 1_000_000, outputTokens: 0 } },
          } }));
          throw new Error('subprocess collection failed');
        } },
        onInvocation: r => { rows.push(r); },
      });
      await expect(launcher.launch({ role: 'auditor', stage: 3, generation: 0, cwd: '/work', prompt: await makePrompt('auditor') }))
        .rejects.toThrow('subprocess collection failed');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ model: 'mixed', status: 'failed', inputTokens: 2_000_000, costUsd: 6, usageStatus: 'complete',
        usageByModel: { 'claude-haiku-5.5': { costUsd: 1 }, 'claude-opus-5.5': { costUsd: 5 } } });
    });

    it.each(['timeout', 'cancelled'] as const)('settles observed usage even on %s and enforces the inclusive token limit at the next admission', async end => {
      const records: InvocationRecord[] = [];
      const exec = vi.fn(async () => ({
        exitCode: 1, durationMs: 5, timedOut: end === 'timeout', cancelled: end === 'cancelled', stderr: '',
        stdout: JSON.stringify({
          type: 'result', model: 'claude-haiku-5.5',
          usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5, output_tokens: 5 },
        }),
      }));
      const launcher = new AgentLauncher({
        spec: makeSpec({ runtime: 'claude-code', tokenBudget: 100 }),
        sandbox: { confined: true, exec }, initialTokenUsage: { totalTokens: 60, incompleteInvocations: 0 },
        onInvocation: record => { records.push(record); },
      });
      const req = { role: 'auditor' as const, generation: 1, stage: 3 as const, cwd: '/work', prompt: await makePrompt('auditor') };
      const out = await launcher.launch(req);
      expect(out).toMatchObject({ ok: false, errorKind: end });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        model: 'claude-haiku-5.5', requestedModel: 'claude-sonnet-4.5',
        usageStatus: 'complete', inputTokens: 35, cachedTokens: 20, cacheWriteTokens: 5, outputTokens: 5,
      });
      expect(records[0]!.costUsd).toBeCloseTo((10 + 20 * 0.1 + 5 * 1.25 + 5 * 5) / 1e6, 9);
      await expect(launcher.launch(req)).rejects.toThrow('100 / 100 tokens');
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it('settles each transport failure before deciding whether a retry fits the token budget', async () => {
      const req = { role: 'auditor' as const, generation: 0, stage: 3 as const, cwd: '/work', prompt: await makePrompt('auditor') };
      const exec = vi.fn(async () => ({
        stdout: JSON.stringify({ type: 'result', usage: { input_tokens: 80, output_tokens: 20 }, is_error: true, result: '503 connection reset' }),
        stderr: '503 connection reset', exitCode: 1, durationMs: 1, timedOut: false,
      }));
      const rows: InvocationRecord[] = [];
      const options = { spec: makeSpec({ runtime: 'claude-code', tokenBudget: 100 }), sandbox: { confined: true, exec },
        onInvocation: (row: InvocationRecord) => { rows.push(row); }, baseTransportBackoffMs: 0 };
      await expect(new AgentLauncher(options).launch(req)).rejects.toThrow('100 / 100 tokens');
      expect(rows.map(r => [r.status, r.inputTokens, r.outputTokens])).toEqual([['failed', 80, 20]]);
      await expect(new AgentLauncher({ ...options, initialTokenUsage: { totalTokens: 0, incompleteInvocations: 1 } }).launch(req))
        .rejects.toThrow('incomplete token usage');
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it('correlates one start, settlement, and log per physical attempt even if the retry throws', async () => {
      const logDir = await mkdtemp(join(tmpdir(), 'aamf-attempt-logs-'));
      try {
        const order: string[] = [];
        const starts: InvocationEvent[] = [], rows: InvocationEvent[] = [];
        let nextId = 0, now = 0;
        const exec = vi.fn(async (req: SandboxExecRequest): Promise<SandboxExecResult> => {
          order.push('exec');
          req.onOutputChunk?.(`output ${nextId}`, 'stdout');
          now += 10;
          if (nextId > 1) throw new Error('sandbox interrupted');
          return {
            stdout: JSON.stringify({ type: 'result', usage: { input_tokens: 120, output_tokens: 5 } }),
            stderr: '503 connection reset', exitCode: 1, durationMs: 2, timedOut: false,
          };
        });
        const launcher = new AgentLauncher({
          spec: makeSpec({ runtime: 'claude-code' }), sandbox: { confined: true, exec },
          agentLogDir: logDir, baseTransportBackoffMs: 0, sessionId: 'launcher-session',
          now: () => now, idGenerator: () => `dispatch-${++nextId}`,
          onInvocationStart: r => { order.push(`start ${r.id}`); starts.push(r); },
          onInvocation: r => { order.push(`settle ${r.id}`); rows.push(r); },
        });
        await expect(launcher.launch({
          role: 'auditor', generation: 0, stage: 3, cwd: '/work',
          prompt: await makePrompt('auditor'), sessionId: 'request-session', pid: 123,
        })).rejects.toThrow('sandbox interrupted');
        expect(order).toEqual(['start dispatch-1', 'exec', 'settle dispatch-1', 'start dispatch-2', 'exec', 'settle dispatch-2']);
        expect(rows.map(r => [r.inputTokens, r.outputTokens, r.usageStatus])).toEqual([[120, 5, 'complete'], [0, 0, 'unavailable']]);
        for (const [i, row] of rows.entries()) {
          const startedAt = new Date(i * 10).toISOString();
          expect(starts[i]).toMatchObject({ id: row.id, startedAt, createdAt: startedAt, sessionId: 'request-session' });
          expect(row).toMatchObject({ startedAt, createdAt: new Date(i * 10 + 10).toISOString(), sessionId: 'request-session' });
          expect(await readFile(join(logDir, `${row.id}.log`), 'utf8')).toBe(`output ${i + 1}`);
          const meta = JSON.parse(await readFile(join(logDir, `${row.id}.meta.json`), 'utf8')) as unknown;
          expect(meta).toMatchObject({
            id: row.id, startedAt, completedAt: row.createdAt, transportRetries: i, status: 'failed',
            pid: 123, sessionId: 'request-session', usageStatus: row.usageStatus, inputTokens: row.inputTokens,
          });
        }
      } finally {
        await rm(logDir, { recursive: true, force: true });
      }
    });

  });

  it('returns schema and semantic failures cleanly without triggering transport retries', async () => {
    const spec = makeSpec({ runtime: 'claude-code' });
    const invocations: InvocationRecord[] = [];
    const prompt = await makePrompt('implementer');

    // 1. Schema validation failure (missing aamf-json)
    const missingBlockExec = vi.fn(async (): Promise<SandboxExecResult> => ({
      exitCode: 0,
      stdout: JSON.stringify({
        type: 'result',
        is_error: false,
        result: 'Oops, I forgot the fenced output block.',
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
      stderr: '',
      durationMs: 40,
      timedOut: false,
    }));
    const missingBlockSandbox: SandboxExecutor = {
      confined: true,
      exec: missingBlockExec,
    };

    const launcher1 = new AgentLauncher({
      spec,
      sandbox: missingBlockSandbox,
      onInvocation: (rec) => {
        invocations.push(rec);
      },
    });

    const schemaRes = await launcher1.launch({
      role: 'implementer',
      stage: 3,
      generation: 1,
      prompt,
      cwd: '/work/target',
      writableDirs: ['/work/target/crates/core'],
      taskId: 'task-schema',
      attempt: 1,
    });

    expect(schemaRes.ok).toBe(false);
    if (!schemaRes.ok) {
      expect(schemaRes.errorKind).toBe('schema');
      expect(schemaRes.error).toContain('missing aamf-json block');
      expect(schemaRes.transportRetries).toBe(0);
    }
    expect(missingBlockExec).toHaveBeenCalledTimes(1);
    expect(invocations[0]?.status).toBe('failed');

    // 2. Semantic failure (valid aamf-json with status: "failed")
    const semanticFailExec = vi.fn(async (): Promise<SandboxExecResult> => ({
      exitCode: 0,
      stdout: JSON.stringify({
        type: 'result',
        is_error: false,
        result: [
          '```aamf-json',
          JSON.stringify({
            status: 'failed',
            summary: 'Blocked by missing upstream contract symbol',
            taskId: 'task-semantic',
          }),
          '```',
        ].join('\n'),
        usage: { input_tokens: 200, output_tokens: 80 },
      }),
      stderr: '',
      durationMs: 60,
      timedOut: false,
    }));
    const semanticFailSandbox: SandboxExecutor = {
      confined: true,
      exec: semanticFailExec,
    };

    const launcher2 = new AgentLauncher({
      spec,
      sandbox: semanticFailSandbox,
      onInvocation: (rec) => {
        invocations.push(rec);
      },
    });

    const semRes = await launcher2.launch({
      role: 'implementer',
      stage: 3,
      generation: 1,
      prompt,
      cwd: '/work/target',
      taskId: 'task-semantic',
      attempt: 1,
    });

    expect(semRes.ok).toBe(false);
    if (!semRes.ok) {
      expect(semRes.errorKind).toBe('semantic');
      expect(semRes.error).toBe('Blocked by missing upstream contract symbol');
      expect(semRes.output?.taskId).toBe('task-semantic');
      expect(semRes.transportRetries).toBe(0);
    }
    expect(semanticFailExec).toHaveBeenCalledTimes(1);
    expect(invocations[1]?.status).toBe('failed');
  });

  it('handles timeout, cancellation, non-transient CLI errors, and exhausted transport retries', async () => {
    const spec = makeSpec({ runtime: 'copilot' });
    const prompt = await makePrompt('implementer');

    // 1. Timeout
    const timeoutLauncher = new AgentLauncher({
      spec,
      sandbox: {
        confined: true,
        exec: vi.fn(async (): Promise<SandboxExecResult> => ({
          exitCode: 124,
          stdout: '',
          stderr: 'timed out',
          durationMs: 1_000,
          timedOut: true,
        })),
      },
    });
    const timeoutRes = await timeoutLauncher.launch({
      role: 'implementer',
      stage: 3,
      generation: 1,
      prompt,
      cwd: '/work/target',
      timeoutMs: 1_000,
    });
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) {
      expect(timeoutRes.errorKind).toBe('timeout');
      expect(timeoutRes.invocation.status).toBe('failed');
    }

    // 2. Pre-aborted cancellation
    const controller = new AbortController();
    controller.abort();
    const cancelExec = vi.fn();
    const cancelLauncher = new AgentLauncher({
      spec,
      sandbox: { confined: true, exec: cancelExec },
    });
    const cancelRes = await cancelLauncher.launch({
      role: 'implementer',
      stage: 3,
      generation: 1,
      prompt,
      cwd: '/work/target',
      signal: controller.signal,
    });
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) {
      expect(cancelRes.errorKind).toBe('cancelled');
      expect(cancelRes.invocation.status).toBe('cancelled');
    }
    expect(cancelExec).not.toHaveBeenCalled();

    // 3. Non-transient CLI error
    const cliLauncher = new AgentLauncher({
      spec,
      sandbox: {
        confined: true,
        exec: vi.fn(async (): Promise<SandboxExecResult> => ({
          exitCode: 2,
          stdout: '',
          stderr: 'error: unknown option --bad-flag',
          durationMs: 10,
          timedOut: false,
        })),
      },
    });
    const cliRes = await cliLauncher.launch({
      role: 'implementer',
      stage: 3,
      generation: 1,
      prompt,
      cwd: '/work/target',
    });
    expect(cliRes.ok).toBe(false);
    if (!cliRes.ok) {
      expect(cliRes.errorKind).toBe('cli');
      expect(cliRes.transportRetries).toBe(0);
    }

    // 4. Exhausted transport retries with local exponential backoff (below gate storm threshold)
    const backoffSleeps: number[] = [];
    let t = 1_700_000_000_000;
    const transportExec = vi.fn(async (): Promise<SandboxExecResult> => ({
      exitCode: 1,
      stdout: '',
      stderr: '503 Service Temporarily Unavailable (connection_error)',
      durationMs: 25,
      timedOut: false,
    }));
    const transportLauncher = new AgentLauncher({
      spec,
      sandbox: { confined: true, exec: transportExec },
      maxTransportRetries: 2,
      baseTransportBackoffMs: 100,
      maxTransportBackoffMs: 500,
      now: () => t,
      sleep: async (ms: number) => {
        backoffSleeps.push(ms);
        t += ms;
      },
    });
    const transportRes = await transportLauncher.launch({
      role: 'implementer',
      stage: 3,
      generation: 1,
      prompt,
      cwd: '/work/target',
    });
    expect(transportRes.ok).toBe(false);
    if (!transportRes.ok) {
      expect(transportRes.errorKind).toBe('transport');
      expect(transportRes.transportRetries).toBe(2);
    }
    expect(transportExec).toHaveBeenCalledTimes(3);
    expect(backoffSleeps).toEqual([100, 200]);

    // 5. Cooperative cancellation during defaultSleep backoff
    const abortCtrl = new AbortController();
    const slowAbortLauncher = new AgentLauncher({
      spec,
      sandbox: {
        confined: true,
        exec: vi.fn(async (): Promise<SandboxExecResult> => {
          setTimeout(() => abortCtrl.abort(), 10);
          return {
            exitCode: 1,
            stdout: '',
            stderr: '503 Service Temporarily Unavailable',
            durationMs: 5,
            timedOut: false,
          };
        }),
      },
      maxTransportRetries: 2,
      baseTransportBackoffMs: 5_000,
    });
    const abortedDuringSleep = await slowAbortLauncher.launch({
      role: 'implementer',
      stage: 3,
      generation: 1,
      prompt,
      cwd: '/work/target',
      signal: abortCtrl.signal,
    });
    expect(abortedDuringSleep.ok).toBe(false);
    if (!abortedDuringSleep.ok) {
      expect(abortedDuringSleep.errorKind).toBe('cancelled');
      expect(abortedDuringSleep.invocation.status).toBe('cancelled');
    }
  });

  it('covers createBackendAdapter, parseRetryAfterMs variants, Claude error envelopes, and Replay error/plain fixtures', () => {
    expect(createBackendAdapter('copilot').name).toBe('copilot');
    expect(createBackendAdapter('claude-code').name).toBe('claude-code');
    expect(createBackendAdapter('replay', { replayDir: './replays' }).name).toBe('replay');

    expect(parseRetryAfterMs({ data: { retryAfterMs: 1_500 } })).toBe(1_500);
    expect(parseRetryAfterMs({ data: { retry_after_ms: '750' } })).toBe(750);
    expect(parseRetryAfterMs({ data: { retry_after: '3' } })).toBe(3_000);
    expect(parseRetryAfterMs({ text: 'Retry-After: 4' })).toBe(4_000);
    expect(parseRetryAfterMs({})).toBeUndefined();

    const claude = new ClaudeCodeBackendAdapter();
    const claudeErr = claude.parseOutput(
      JSON.stringify({
        type: 'result',
        is_error: true,
        result: 'Rate limit exceeded, retry-after: 3',
      }),
      '',
      1,
    );
    expect(claudeErr.success).toBe(false);
    expect(claudeErr.failureKind).toBe('rate-limit');
    expect(claudeErr.retryAfterMs).toBe(3_000);

    const replay = new ReplayBackendAdapter();
    expect(() =>
      replay.buildCommand({
        role: 'implementer',
        capabilities: ROLE_REGISTRY.implementer.capabilities,
        prompt: {
          systemPrefix: '',
          unitPrefix: '',
          dynamicSuffix: '',
          combinedPrompt: '',
          layer1Sha256: '',
          layer2Sha256: '',
          estimatedTokens: 0,
        },
        model: { model: 'm', tier: 'balanced' },
      }),
    ).toThrow(/replayDir/i);

    expect(replay.parseOutput('', 'No replay fixture found', 1)).toMatchObject({
      success: false,
      error: 'No replay fixture found',
    });
    expect(
      replay.parseOutput(
        JSON.stringify({
          textContent: '',
          error: '429 rate limit',
          failureKind: 'rate-limit',
          retryAfterMs: 1_200,
        }),
        '',
        0,
      ),
    ).toMatchObject({
      success: false,
      failureKind: 'rate-limit',
      retryAfterMs: 1_200,
    });
    expect(replay.parseOutput('raw markdown output', '', 0)).toMatchObject({
      success: true,
      textContent: 'raw markdown output',
    });
  });

  it('enforces global agents.concurrency cap across concurrent launch() calls and cancels pre-aborted or queued-aborted signals without spawning', async () => {
    const spec = makeSpec({ runtime: 'copilot', concurrency: 2 });
    const prompt = await makePrompt('auditor');

    let inFlight = 0;
    let maxConcurrentInFlight = 0;
    let execCalls = 0;
    const invocations: InvocationRecord[] = [];

    const makeOkStdout = (idx: number): string =>
      [
        JSON.stringify({
          type: 'assistant.message',
          data: {
            messageId: `msg-${idx}`,
            content: [
              '```aamf-json',
              JSON.stringify({
                status: 'completed',
                summary: `shard ${idx} ok`,
                passed: true,
                coverage: { checkedFiles: ['crates/core/src/lib.rs'], checkedSymbols: ['run'] },
                findings: [],
              }),
              '```',
            ].join('\n'),
          },
        }),
        JSON.stringify({
          type: 'result',
          exitCode: 0,
          usage: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 20 },
        }),
      ].join('\n');

    const sandbox: SandboxExecutor = {
      confined: true,
      exec: vi.fn(async (): Promise<SandboxExecResult> => {
        execCalls += 1;
        const callIdx = execCalls;
        inFlight += 1;
        maxConcurrentInFlight = Math.max(maxConcurrentInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        return {
          exitCode: 0,
          stdout: makeOkStdout(callIdx),
          stderr: '',
          durationMs: 25,
          timedOut: false,
        };
      }),
    };

    const observedActiveCounts: number[] = [];
    const launcher = new AgentLauncher({
      spec,
      sandbox,
      onActiveCountChange: (count) => {
        observedActiveCounts.push(count);
        if (count === 1) throw new Error('telemetry callback error should be ignored');
      },
      onInvocation: (rec) => {
        invocations.push(rec);
      },
    });

    // 1. Fire 6 concurrent launches under concurrency=2: peak in-flight must equal 2
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        launcher.launch({
          role: 'auditor',
          stage: 3,
          generation: 1,
          prompt,
          cwd: '/work/target',
          unitId: `unit-${i}`,
          attempt: 1,
        }),
      ),
    );

    expect(results.every((r) => r.ok)).toBe(true);
    expect(execCalls).toBe(6);
    expect(maxConcurrentInFlight).toBe(2);
    expect(Math.max(...observedActiveCounts)).toBe(2);
    expect(observedActiveCounts.at(-1)).toBe(0);
    expect(invocations).toHaveLength(6);

    // 2. Pre-aborted signal returns cancelled without invoking sandbox.exec
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortRes = await launcher.launch({
      role: 'auditor',
      stage: 3,
      generation: 1,
      prompt,
      cwd: '/work/target',
      unitId: 'pre-aborted',
      signal: preAborted.signal,
    });
    expect(preAbortRes.ok).toBe(false);
    if (!preAbortRes.ok) {
      expect(preAbortRes.errorKind).toBe('cancelled');
      expect(preAbortRes.invocation.status).toBe('cancelled');
    }
    expect(execCalls).toBe(6);
    expect(invocations).toHaveLength(7);

    // 3. Signal aborted while queued behind occupied semaphore slots skips sandbox.exec
    let releaseHold!: () => void;
    const hold = new Promise<void>((r) => {
      releaseHold = r;
    });
    let heldCount = 0;
    let bothHeld!: () => void;
    const bothHeldPromise = new Promise<void>((r) => {
      bothHeld = r;
    });

    const queuedSandboxExec = vi.fn(async (): Promise<SandboxExecResult> => {
      heldCount += 1;
      if (heldCount === 2) bothHeld();
      await hold;
      return {
        exitCode: 0,
        stdout: makeOkStdout(heldCount),
        stderr: '',
        durationMs: 10,
        timedOut: false,
      };
    });
    const queuedLauncher = new AgentLauncher({
      spec,
      sandbox: { confined: true, exec: queuedSandboxExec },
    });

    const slot1 = queuedLauncher.launch({
      role: 'auditor',
      stage: 3,
      generation: 1,
      prompt,
      cwd: '/work/target',
      unitId: 'slot-1',
    });
    const slot2 = queuedLauncher.launch({
      role: 'auditor',
      stage: 3,
      generation: 1,
      prompt,
      cwd: '/work/target',
      unitId: 'slot-2',
    });
    await bothHeldPromise;

    const queuedAbort = new AbortController();
    const slot3 = queuedLauncher.launch({
      role: 'auditor',
      stage: 3,
      generation: 1,
      prompt,
      cwd: '/work/target',
      unitId: 'queued-aborted',
      signal: queuedAbort.signal,
    });
    queuedAbort.abort();
    releaseHold();

    const [r1, r2, r3] = await Promise.all([slot1, slot2, slot3]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      expect(r3.errorKind).toBe('cancelled');
      expect(r3.invocation.status).toBe('cancelled');
    }
    expect(queuedSandboxExec).toHaveBeenCalledTimes(2);
  });

  it('streams live stdout/stderr chunks to agentLogDir with running-to-completed metadata', async () => {
    const logDir = await mkdtemp(join(tmpdir(), 'aamf-agent-logs-'));
    try {
      const spec = makeSpec({ runtime: 'copilot' });
      const prompt = await makePrompt('implementer');
      const okStdout = [
        JSON.stringify({
          type: 'assistant.message',
          data: {
            content: [
              'Implementing task.',
              '```aamf-json',
              JSON.stringify({
                status: 'completed',
                summary: 'Done',
                taskId: 't-stream',
                implementedFiles: ['src/a.rs'],
                testFiles: [],
                outputFiles: ['src/a.rs'],
              }),
              '```',
            ].join('\n'),
          },
        }),
        JSON.stringify({ type: 'result', exitCode: 0, usage: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 20 } }),
      ].join('\n');

      const launcher = new AgentLauncher({
        spec,
        agentLogDir: logDir,
        idGenerator: () => 'inv-stream-1',
        sandbox: {
          confined: true,
          exec: vi.fn(async (req: SandboxExecRequest): Promise<SandboxExecResult> => {
            req.onOutputChunk?.(`${okStdout}\n`, 'stdout');
            req.onOutputChunk?.('minor warning\n', 'stderr');
            return { exitCode: 0, stdout: okStdout, stderr: 'minor warning\n', durationMs: 40, timedOut: false };
          }),
        },
      });

      const res = await launcher.launch({
        role: 'implementer',
        stage: 3,
        generation: 0,
        prompt,
        cwd: '/work/target',
        taskId: 't-stream',
        unitId: 'core',
        attempt: 1,
      });
      expect(res.ok).toBe(true);
      const logContent = await readFile(join(logDir, 'inv-stream-1.log'), 'utf-8');
      expect(logContent).toContain('Implementing task.');
      expect(logContent).toContain('[stderr] minor warning');
      const meta = JSON.parse(await readFile(join(logDir, 'inv-stream-1.meta.json'), 'utf-8')) as Record<string, unknown>;
      expect(meta['status']).toBe('ok');
      expect(meta['taskId']).toBe('t-stream');
      expect(meta['logFile']).toBe('inv-stream-1.log');
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it('flushes agentLogDir metadata with failed status when sandbox.exec rejects', async () => {
    const logDir = join(process.cwd(), 'tmp', 'agent-tests', `log-reject-${Date.now()}`);
    try {
      const spec = makeSpec({ runtime: 'copilot' });
      const prompt = await makePrompt('implementer');
      const launcher = new AgentLauncher({
        spec,
        agentLogDir: logDir,
        idGenerator: () => 'inv-reject-1',
        sandbox: {
          confined: true,
          exec: vi.fn(async (): Promise<SandboxExecResult> => {
            throw new Error('Sandbox policy rejected writable root');
          }),
        },
      });

      await expect(
        launcher.launch({
          role: 'implementer',
          stage: 3,
          generation: 0,
          prompt,
          cwd: '/work/target',
          taskId: 't-reject',
          unitId: 'core',
          attempt: 1,
        }),
      ).rejects.toThrow('Sandbox policy rejected writable root');

      const meta = JSON.parse(await readFile(join(logDir, 'inv-reject-1.meta.json'), 'utf-8')) as Record<string, unknown>;
      expect(meta['status']).toBe('failed');
      expect(meta['error']).toBe('Sandbox policy rejected writable root');
      expect(meta['completedAt']).toEqual(expect.any(String));
      expect(meta['taskId']).toBe('t-reject');
      expect(meta['logFile']).toBe('inv-reject-1.log');
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it('enriches agent .meta.json with sessionId, pid, and generation and reconciles orphaned running meta files', async () => {
    const logDir = join(process.cwd(), 'tmp', 'agent-tests', `orphan-sweep-${Date.now()}`);
    await mkdir(logDir, { recursive: true });
    try {
      // 1. Missing directory returns 0 gracefully
      expect(await reconcileOrphanedAgentMetaFiles(join(logDir, 'nonexistent'))).toBe(0);

      // 2. AgentLauncher enriches .meta.json with sessionId, pid, generation
      const spec = makeSpec({ runtime: 'copilot' });
      const prompt = await makePrompt('implementer');
      const okStdout = [
        JSON.stringify({
          type: 'assistant.message',
          data: {
            content: [
              '```aamf-json',
              JSON.stringify({
                status: 'completed',
                summary: 'Done',
                taskId: 't-meta',
                implementedFiles: ['src/a.rs'],
                testFiles: [],
                outputFiles: ['src/a.rs'],
              }),
              '```',
            ].join('\n'),
          },
        }),
        JSON.stringify({ type: 'result', exitCode: 0, usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 10 } }),
      ].join('\n');

      let runningMetaSnapshot: Record<string, unknown> | undefined;
      const launcher = new AgentLauncher({
        spec,
        agentLogDir: logDir,
        sessionId: 'sess-current',
        pid: 42424,
        idGenerator: () => 'inv-enriched-1',
        sandbox: {
          confined: true,
          exec: vi.fn(async (): Promise<SandboxExecResult> => {
            // Wait for start() + patch chain to settle so we can assert running metadata deterministically
            const metaPath = join(logDir, 'inv-enriched-1.meta.json');
            for (let i = 0; i < 40; i += 1) {
              const raw = await readFile(metaPath, 'utf-8').catch(() => undefined);
              if (raw) {
                const parsed = JSON.parse(raw) as Record<string, unknown>;
                runningMetaSnapshot = parsed;
                if (typeof parsed['pid'] === 'number' && parsed['sessionId'] === 'sess-current') {
                  break;
                }
              }
              await new Promise((r) => setTimeout(r, 10));
            }
            return { exitCode: 0, stdout: okStdout, stderr: '', durationMs: 30, timedOut: false };
          }),
        },
      });

      const res = await launcher.launch({
        role: 'implementer',
        stage: 3,
        generation: 2,
        prompt,
        cwd: '/work/target',
        taskId: 't-meta',
        unitId: 'core',
        attempt: 1,
      });
      expect(res.ok).toBe(true);
      expect(runningMetaSnapshot).toMatchObject({
        status: 'running',
        sessionId: 'sess-current',
        pid: 42424,
        generation: 2,
      });

      const finalMeta = JSON.parse(
        await readFile(join(logDir, 'inv-enriched-1.meta.json'), 'utf-8'),
      ) as Record<string, unknown>;
      expect(finalMeta).toMatchObject({
        status: 'ok',
        sessionId: 'sess-current',
        pid: 42424,
        generation: 2,
      });

      // 3. Orphan sweep cases
      const baseMeta = {
        stage: 'stage3',
        role: 'implementer',
        model: 'claude-sonnet-5.5',
        attempt: 1,
        status: 'running',
        startedAt: '2026-01-01T00:00:00.000Z',
        logFile: 'x.log',
      };

      // Dead PID on local host -> reconciled
      await writeFile(
        join(logDir, 'dead-pid.meta.json'),
        JSON.stringify({ ...baseMeta, id: 'dead-pid', pid: 99991, hostname: 'host-a', sessionId: 'old-sess' }),
      );
      // Recycled PID from a prior sessionId on local host -> reconciled BEFORE PID liveness check!
      await writeFile(
        join(logDir, 'recycled-pid.meta.json'),
        JSON.stringify({ ...baseMeta, id: 'recycled-pid', pid: 11111, hostname: 'host-a', sessionId: 'other-sess' }),
      );
      // Legacy file with alive PID and no sessionId -> kept running
      await writeFile(
        join(logDir, 'alive-pid.meta.json'),
        JSON.stringify({ ...baseMeta, id: 'alive-pid', pid: 11111, hostname: 'host-a' }),
      );
      // Current sessionId -> skipped even if PID check would say dead
      await writeFile(
        join(logDir, 'current-sess.meta.json'),
        JSON.stringify({ ...baseMeta, id: 'current-sess', pid: 99992, hostname: 'host-a', sessionId: 'sess-current' }),
      );
      // Remote host -> skipped
      await writeFile(
        join(logDir, 'remote-host.meta.json'),
        JSON.stringify({ ...baseMeta, id: 'remote-host', pid: 99993, hostname: 'host-remote', sessionId: 'rem-sess' }),
      );
      // Legacy file without pid older than lockAcquiredAt -> reconciled
      await writeFile(
        join(logDir, 'legacy-old.meta.json'),
        JSON.stringify({ ...baseMeta, id: 'legacy-old', startedAt: '2026-01-01T00:00:00.000Z' }),
      );
      // Legacy file without pid newer than lockAcquiredAt -> kept running
      await writeFile(
        join(logDir, 'legacy-new.meta.json'),
        JSON.stringify({ ...baseMeta, id: 'legacy-new', startedAt: '2026-01-02T00:00:00.000Z' }),
      );

      const count = await reconcileOrphanedAgentMetaFiles(logDir, {
        localHostname: 'host-a',
        isPidAlive: (pid) => pid === 11111,
        currentSessionId: 'sess-current',
        lockAcquiredAt: '2026-01-01T12:00:00.000Z',
      });
      expect(count).toBe(3);

      const deadAfter = JSON.parse(await readFile(join(logDir, 'dead-pid.meta.json'), 'utf-8')) as Record<string, unknown>;
      expect(deadAfter['status']).toBe('cancelled');
      expect(deadAfter['completedAt']).toEqual(expect.any(String));
      expect(deadAfter['error']).toBe('Process exited before agent invocation completed');

      const recycledAfter = JSON.parse(await readFile(join(logDir, 'recycled-pid.meta.json'), 'utf-8')) as Record<string, unknown>;
      expect(recycledAfter['status']).toBe('cancelled');

      const legacyOldAfter = JSON.parse(await readFile(join(logDir, 'legacy-old.meta.json'), 'utf-8')) as Record<string, unknown>;
      expect(legacyOldAfter['status']).toBe('cancelled');
      expect(legacyOldAfter['error']).toBe('Process exited before agent invocation completed');

      const aliveAfter = JSON.parse(await readFile(join(logDir, 'alive-pid.meta.json'), 'utf-8')) as Record<string, unknown>;
      expect(aliveAfter['status']).toBe('running');
      const currentAfter = JSON.parse(await readFile(join(logDir, 'current-sess.meta.json'), 'utf-8')) as Record<string, unknown>;
      expect(currentAfter['status']).toBe('running');
      const remoteAfter = JSON.parse(await readFile(join(logDir, 'remote-host.meta.json'), 'utf-8')) as Record<string, unknown>;
      expect(remoteAfter['status']).toBe('running');
      const legacyNewAfter = JSON.parse(await readFile(join(logDir, 'legacy-new.meta.json'), 'utf-8')) as Record<string, unknown>;
      expect(legacyNewAfter['status']).toBe('running');

      // 4. Unwritable agentLogDir (startMetaChain failure) never masks agent result or throws
      const blockingFile = join(logDir, 'not-a-dir');
      await writeFile(blockingFile, 'file-blocker', 'utf-8');
      const badLogLauncher = new AgentLauncher({
        spec,
        agentLogDir: blockingFile,
        sessionId: 'sess-current',
        sandbox: {
          confined: true,
          exec: vi.fn(async (): Promise<SandboxExecResult> => ({
            exitCode: 0,
            stdout: okStdout,
            stderr: '',
            durationMs: 10,
            timedOut: false,
          })),
        },
      });
      const badLogRes = await badLogLauncher.launch({
        role: 'implementer',
        stage: 3,
        generation: 0,
        prompt,
        cwd: '/work/target',
        taskId: 't-badlog',
        unitId: 'core',
        attempt: 1,
      });
      expect(badLogRes.ok).toBe(true);
    } finally {
      await rm(logDir, { recursive: true, force: true });
    }
  });
});
