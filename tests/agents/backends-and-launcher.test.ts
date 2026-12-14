import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { RateLimitGate } from '@cadre-dev/framework/runtime';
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

    // Architect has source-kb only (no target-kb)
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
    expect(archMcpArgs[0]).toContain('aamf-kb');
    expect(archMcpArgs[0]).not.toContain('aamf-kb-target');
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

    // Truncated mid-session JSONL (exit 0, no result event, no aamf-json) -> transport failure
    const truncatedJsonl = [
      JSON.stringify({
        type: 'assistant.message',
        data: { messageId: 'm1', content: 'Let me inspect the source file first...' },
      }),
    ].join('\n');
    const truncatedParsed = adapter.parseOutput(truncatedJsonl, '', 0);
    expect(truncatedParsed.success).toBe(false);
    expect(truncatedParsed.failureKind).toBe('transport');
    expect(truncatedParsed.error).toContain('terminated prematurely without a result event');

    // Truncated mid-block aamf-json (opening fence without closing fence, no result event) -> transport failure
    const midBlockTruncated = JSON.stringify({
      type: 'assistant.message_delta',
      data: { messageId: 'm-mid', deltaContent: '```aamf-json\n{"status":"completed","sum' },
    });
    const midBlockParsed = adapter.parseOutput(midBlockTruncated, '', 0);
    expect(midBlockParsed.success).toBe(false);
    expect(midBlockParsed.failureKind).toBe('transport');

    // Premature JSONL with partial text + session.error preserves diagnostic detail and failureKind
    const partialWithSessionErr = [
      JSON.stringify({
        type: 'assistant.message',
        data: { messageId: 'm-part', content: 'Starting analysis...' },
      }),
      JSON.stringify({
        type: 'session.error',
        data: { statusCode: 429, message: 'Too many requests', retryAfter: 3 },
      }),
    ].join('\n');
    const partialErrParsed = adapter.parseOutput(partialWithSessionErr, '', 0);
    expect(partialErrParsed.success).toBe(false);
    expect(partialErrParsed.failureKind).toBe('rate-limit');
    expect(partialErrParsed.retryAfterMs).toBe(3_000);
    expect(partialErrParsed.error).toContain('Too many requests');

    // JSONL without result event that DID emit a complete aamf-json block stays successful
    const completeWithoutResult = JSON.stringify({
      type: 'assistant.message',
      data: {
        messageId: 'm2',
        content: '```aamf-json\n{"status":"completed","summary":"ok"}\n```',
      },
    });
    expect(adapter.parseOutput(completeWithoutResult, '', 0).success).toBe(true);

    // AgentLauncher automatically retries the truncated JSONL stream under maxTransportRetries
    // without incrementing the caller's semantic attempt count.
    const spec = makeSpec({ runtime: 'copilot' });
    const prompt = await makePrompt('implementer');
    let calls = 0;
    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(): Promise<SandboxExecResult> {
        calls += 1;
        if (calls === 1) {
          return { exitCode: 0, stdout: truncatedJsonl, stderr: '', durationMs: 10, timedOut: false };
        }
        const okJsonl = [
          JSON.stringify({
            type: 'assistant.message',
            data: {
              messageId: 'm-ok',
              content: [
                '```aamf-json',
                JSON.stringify({
                  status: 'completed',
                  summary: 'Recovered after truncated stream',
                  taskId: 't-stream',
                  implementedFiles: ['crates/core/src/lib.rs'],
                  testFiles: [],
                  dischargedPlaceholders: [],
                }),
                '```',
              ].join('\n'),
            },
          }),
          JSON.stringify({
            type: 'result',
            exitCode: 0,
            usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 200 },
          }),
        ].join('\n');
        return { exitCode: 0, stdout: okJsonl, stderr: '', durationMs: 15, timedOut: false };
      },
    };
    const launcher = new AgentLauncher({
      spec,
      sandbox,
      backend: adapter,
      maxTransportRetries: 2,
      sleep: async () => undefined,
    });
    const res = await launcher.launch({
      role: 'implementer',
      stage: 'stage3',
      generation: 0,
      prompt,
      cwd: process.cwd(),
      taskId: 't-stream',
      attempt: 1,
    });
    expect(res.ok).toBe(true);
    expect(calls).toBe(2);
    expect(res.transportRetries).toBe(1);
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

  describe('replay backend end-to-end execution through SandboxExecutor', () => {
    const scratchDirs: string[] = [];

    afterEach(async () => {
      for (const dir of scratchDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true });
      }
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
        stage: 'stage-3',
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
  });
});

describe('AgentLauncher (sandbox routing, transport retries, cost & accounting)', () => {
  it('routes 100% through SandboxExecutor, enforces read-only writableRoots=[], retries rate limits without incrementing semantic attempt, and records exact USD cost', async () => {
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
    const launcher = new AgentLauncher({
      spec,
      sandbox,
      rateLimitGate,
      now: () => currentTime,
      sleep: async (ms: number) => {
        sleepCalls.push(ms);
        currentTime += ms;
      },
      idGenerator: () => 'inv-fixed-1',
      onInvocation: (rec) => {
        invocations.push(rec);
      },
    });

    const prompt = await makePrompt('auditor');
    const result = await launcher.launch({
      role: 'auditor',
      stage: 'stage-3-audit',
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
      expect(req.writableRoots).toEqual([]);
      expect(req.readableRoots).toEqual(['/work/target', '/work/source']);
    }
    expect(sleepCalls).toEqual([2_000, 2_000]);

    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toMatchObject({
      id: 'inv-fixed-1',
      generation: 2,
      stage: 'stage-3-audit',
      role: 'auditor',
      taskId: 'task-1',
      unitId: 'core',
      model: 'claude-sonnet-5.5',
      attempt: 1,
      inputTokens: 1_000_000,
      cachedTokens: 800_000,
      outputTokens: 100_000,
      transportRetries: 2,
      durationMs: 300,
      status: 'ok',
    });
    expect(invocations[0]!.costUsd).toBeCloseTo(4.8, 6);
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
      stage: 'stage-3',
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
      stage: 'stage-3',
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
      stage: 'stage-3',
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
      stage: 'stage-3',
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
      stage: 'stage-3',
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
      stage: 'stage-3',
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
      stage: 'stage-3',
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

    const launcher = new AgentLauncher({
      spec,
      sandbox,
      onInvocation: (rec) => {
        invocations.push(rec);
      },
    });

    // 1. Fire 6 concurrent launches under concurrency=2: peak in-flight must equal 2
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        launcher.launch({
          role: 'auditor',
          stage: 'stage3',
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
    expect(invocations).toHaveLength(6);

    // 2. Pre-aborted signal returns cancelled without invoking sandbox.exec
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortRes = await launcher.launch({
      role: 'auditor',
      stage: 'stage3',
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
      stage: 'stage3',
      generation: 1,
      prompt,
      cwd: '/work/target',
      unitId: 'slot-1',
    });
    const slot2 = queuedLauncher.launch({
      role: 'auditor',
      stage: 'stage3',
      generation: 1,
      prompt,
      cwd: '/work/target',
      unitId: 'slot-2',
    });
    await bothHeldPromise;

    const queuedAbort = new AbortController();
    const slot3 = queuedLauncher.launch({
      role: 'auditor',
      stage: 'stage3',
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
        stage: 'stage3',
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
          stage: 'stage3',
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
});
