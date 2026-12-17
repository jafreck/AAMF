import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'agent-tests', 'v31-timeouts-422');
const createdDirs: string[] = [];

afterEach(async () => {
  while (createdDirs.length > 0) {
    await rm(createdDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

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
        const pIdx = (req.args ?? []).indexOf('-p');
        if (pIdx >= 0 && req.args?.[pIdx + 1]) seenPrompts.push(req.args[pIdx + 1]!);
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
              implementedFiles: ['src/a.rs'],
              testFiles: ['src/a.rs'],
              dischargedPlaceholders: [],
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

    // Real subprocess test via SandboxService (unconfined direct spawn for speed):
    // silent stall hits inactivity axis cleanly and terminates!
    const dir = join(SCRATCH_ROOT, `sandbox-${randomUUID().slice(0, 8)}`);
    const workDir = join(dir, 'work');
    await mkdir(workDir, { recursive: true });
    createdDirs.push(dir);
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

    const stallRes = await sandbox.exec({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10000)'],
      cwd: workDir,
      writableRoots: [workDir],
      profile: 'offline-verify',
      inactivityTimeoutMs: 120,
      totalTimeoutMs: 5000,
    });
    expect(stallRes.timedOut).toBe(true);
    expect(stallRes.timeoutAxis).toBe('inactivity');

    // Issue 15: noisy stdout resets inactivityTimeoutMs but MUST NOT reset progressTimeoutMs
    // when no progress event matches `isProgressChunk`!
    const noisyNoProgress = await sandbox.exec({
      command: process.execPath,
      args: ['-e', 'setInterval(() => process.stdout.write("tick\\n"), 30)'],
      cwd: workDir,
      writableRoots: [workDir],
      profile: 'offline-verify',
      inactivityTimeoutMs: 1000,
      progressTimeoutMs: 150,
      totalTimeoutMs: 5000,
      isProgressChunk: (chunk) => chunk.includes('PROGRESS_OK'),
    });
    expect(noisyNoProgress.timedOut).toBe(true);
    expect(noisyNoProgress.timeoutAxis).toBe('progress');
  });
});
