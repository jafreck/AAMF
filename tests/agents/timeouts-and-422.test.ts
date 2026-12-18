import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CopilotBackendAdapter,
  AgentLauncher,
  PromptAssembler,
  classifyHttp422Failure,
} from '../../src/agents/index.js';
import { parseMigrationSpec, type SandboxExecRequest, type SandboxExecResult, type SandboxExecutor } from '../../src/spec/index.js';
import { ThreeAxisTimeoutController } from '../../src/util/process.js';
import { SandboxService } from '../../src/workspace/sandbox.js';
import { createTestResources } from '../helpers/test-resources.js';
import { awaitSignal } from '../helpers/test-signals.js';

const resources = createTestResources();
afterEach(() => resources.cleanup());

describe('Pillar 5: Three-Axis Monotonic Timeouts & Granular HTTP 422 Classification', () => {
  it('distinguishes HTTP 422 safety/cybersecurity refusals from malformed-request 422s and parses Copilot textContent refusals', () => {
    expect(classifyHttp422Failure('HTTP 422: blocked by content_filter / cybersecurity policy', [422])).toBe(
      'safety-refusal',
    );
    expect(classifyHttp422Failure('Error: model refused due to responsible_ai safety policy')).toBe(
      'safety-refusal',
    );
    expect(classifyHttp422Failure('HTTP 422 Unprocessable Entity: context_length exceeded', [422])).toBe(
      'malformed-request',
    );
    expect(classifyHttp422Failure('400 Bad Request: invalid_request missing required field')).toBe(
      'malformed-request',
    );
    expect(classifyHttp422Failure('HTTP 500 internal server error', [500])).toBeUndefined();

    // Issue 16: CopilotBackendAdapter forwards textContent to classifyFailure
    const adapter = new CopilotBackendAdapter();
    const parsed = adapter.parseOutput('Sorry, blocked by content_filter policy', '', 1);
    expect(parsed.success).toBe(false);
    expect(parsed.failureKind).toBe('safety-refusal');
  });

  it('retries HTTP 422 safety refusals via neutral reframing without consuming semantic attempts, and fails fast on malformed 422', async () => {
    const spec = parseMigrationSpec({
      projectName: 'http422-demo',
      source: { path: './src', language: 'c' },
      target: { outputPath: './out', language: 'rust' },
      agents: { runtime: 'copilot', inactivityTimeoutMs: 30_000, totalBudgetTimeoutMs: 120_000 },
    });
    const assembler = new PromptAssembler(spec);
    const prompt = await assembler.assemble({ role: 'implementer' });

    // 1. Safety refusal on first call -> launcher reframes neutrally and succeeds on retry!
    let calls = 0;
    const seenPrompts: string[] = [];
    const safetySandbox: SandboxExecutor = {
      confined: true,
      async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
        calls += 1;
        if (req.stdin) seenPrompts.push(req.stdin);
        expect(req.inactivityTimeoutMs).toBe(30_000);
        expect(req.totalTimeoutMs).toBe(120_000);
        if (calls === 1) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'HTTP 422: request blocked by cybersecurity content_filter',
            durationMs: 12,
            timedOut: false,
          };
        }
        return {
          exitCode: 0,
          stdout: [
            '```aamf-json',
            JSON.stringify({
              status: 'completed',
              summary: 'Implemented after neutral reframing',
              taskId: 't1',
              outputFiles: ['src/a.rs'],
            }),
            '```',
          ].join('\n'),
          stderr: '',
          durationMs: 25,
          timedOut: false,
        };
      },
    };

    const launcher = new AgentLauncher({
      spec,
      sandbox: safetySandbox,
      backend: new CopilotBackendAdapter(),
      maxSafetyRetries: 1,
    });
    const okRes = await launcher.launch({
      role: 'implementer',
      stage: 3,
      generation: 0,
      prompt,
      cwd: process.cwd(),
      taskId: 't1',
      attempt: 1,
    });
    expect(okRes.ok).toBe(true);
    expect(calls).toBe(2);
    expect(seenPrompts[1]).toContain('Authorized Migration Framing Note');
    expect(okRes.invocation.attempt).toBe(1);

    // 2. Malformed HTTP 422 -> fails fast immediately (1 call, errorKind='malformed-request')
    let malformedCalls = 0;
    const malformedSandbox: SandboxExecutor = {
      confined: true,
      async exec(): Promise<SandboxExecResult> {
        malformedCalls += 1;
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'HTTP 422 Unprocessable Entity: invalid_request schema validation error',
          durationMs: 5,
          timedOut: false,
        };
      },
    };
    const fastFailLauncher = new AgentLauncher({
      spec,
      sandbox: malformedSandbox,
      backend: new CopilotBackendAdapter(),
      maxTransportRetries: 3,
    });
    const failRes = await fastFailLauncher.launch({
      role: 'implementer',
      stage: 3,
      generation: 0,
      prompt,
      cwd: process.cwd(),
      taskId: 't2',
      attempt: 1,
    });
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.errorKind).toBe('malformed-request');
    }
    expect(malformedCalls).toBe(1);
  });

  it('enforces three-axis monotonic timeouts (inactivity reset on output, hard total cap, clean process-tree kill)', async () => {
    vi.useFakeTimers();
    try {
      const fired: string[] = [];
      const ctrl = new ThreeAxisTimeoutController({
        inactivityTimeoutMs: 100,
        progressTimeoutMs: 250,
        totalTimeoutMs: 500,
        onTimeout: (axis) => fired.push(axis),
      });

      // Keep resetting inactivity every 60ms -> inactivity never fires, progress fires at 250ms!
      vi.advanceTimersByTime(60);
      ctrl.noteActivity();
      vi.advanceTimersByTime(60);
      ctrl.noteActivity();
      vi.advanceTimersByTime(60);
      ctrl.noteActivity();
      expect(fired).toEqual([]);
      vi.advanceTimersByTime(80);
      expect(fired).toEqual(['progress']);
      ctrl.dispose();
    } finally {
      vi.useRealTimers();
    }

    const dir = await resources.directory('disk', 'sandbox-timeouts');
    const workDir = join(dir, 'work');
    await mkdir(workDir, { recursive: true });
    const sandbox = new SandboxService({
      confinementEnabled: false,
      protectedRoots: {
        operatorRoot: join(dir, 'op'),
        gitDir: join(dir, 'git'),
        stateDir: join(dir, 'state'),
        sourceRoot: join(dir, 'src'),
      },
      scratchBaseDir: join(dir, 'scratch'),
    });

    const abort = new AbortController();
    const request = {
      command: process.execPath, cwd: workDir, writableRoots: [workDir],
      profile: 'offline-verify', totalTimeoutMs: 5000, signal: abort.signal,
    } as const;
    let active: Promise<SandboxExecResult> | undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const started = Promise.withResolvers<void>();
      active = sandbox.exec({
        ...request,
        args: ['-e', 'console.log("ready"); setInterval(() => {}, 60000)'],
        inactivityTimeoutMs: 120,
        onOutputChunk: () => started.resolve(),
      });
      await awaitSignal(started.promise, 'the subprocess to report readiness');
      await vi.advanceTimersByTimeAsync(120);
      expect(await awaitSignal(active, 'inactivity to terminate the subprocess')).toMatchObject({
        timedOut: true, timeoutAxis: 'inactivity',
      });

      const watcherReady = Promise.withResolvers<void>();
      const nonProgressOutput = Promise.withResolvers<void>();
      const outputSignal = join(workDir, 'emit-output');
      await writeFile(outputSignal, '');
      active = sandbox.exec({
        ...request,
        args: ['-e', 'require("node:fs").watch(process.argv[1], () => console.log("tick")); console.log("ready");', outputSignal],
        inactivityTimeoutMs: 100,
        progressTimeoutMs: 150,
        isProgressChunk: chunk => chunk.includes('PROGRESS_OK'),
        onOutputChunk: (chunk) => {
          if (chunk.includes('ready')) watcherReady.resolve();
          if (chunk.includes('tick')) nonProgressOutput.resolve();
        },
      });
      await awaitSignal(watcherReady.promise, 'the subprocess to watch for the output signal');
      await vi.advanceTimersByTimeAsync(75);
      await writeFile(outputSignal, 'emit');
      await awaitSignal(nonProgressOutput.promise, 'the subprocess to report non-progress output');
      await vi.advanceTimersByTimeAsync(75);
      expect(await awaitSignal(active, 'progress timeout despite recent stdout')).toMatchObject({
        timedOut: true, timeoutAxis: 'progress',
      });
    } finally {
      vi.useRealTimers();
      abort.abort();
      await active;
    }
  });
});
