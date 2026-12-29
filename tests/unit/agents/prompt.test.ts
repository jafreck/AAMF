import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isProgressAgentEvent, type AgentResponse } from '@cadre-dev/framework/agent';
import { describe, expect, it } from 'vitest';
import { createDispatch, parseJsonResponse } from '../../../src/agents/index.ts';
import { buildPrompt } from '../../../src/agents/prompt.ts';
import {
  defaultCliForRuntime,
  extractTerminalContent,
  ProviderFailure,
  TransportFailure,
} from '../../../src/agents/provider.ts';
import { resolveModelRoute, ROLES } from '../../../src/agents/roles.ts';
import { measured } from '../../../src/agents/usage.ts';
import { parseConfig } from '../../../src/config.ts';
import { ResponseCorrection, type Accounting } from '../../../src/contracts.ts';
import { makeSpec } from '../../shared/fixtures.ts';

function fakeResponse(overrides: Partial<AgentResponse> = {}): AgentResponse {
  return {
    adapter: 'claude',
    ok: true,
    status: 'completed',
    exitCode: 0,
    text: '{"status":"pass","summary":"ok"}',
    stderr: '',
    durationMs: 100,
    usage: null,
    toolCalls: [],
    ...overrides,
  };
}

describe('3-role agents and prompt builder', () => {
  const spec = makeSpec('/tmp/prompt-test', {
    agents: {
      models: {
        default: { model: 'sonnet' },
        planner: { model: 'opus', effort: 'high' },
        escalate: { model: 'opus', onAttempt: 2 },
      },
    },
  });

  it('grants write+shell only to worker and read-only to planner and reviewer', () => {
    expect(ROLES.planner.grants).toEqual({ write: false, shell: false });
    expect(ROLES.reviewer.grants).toEqual({ write: false, shell: false });
    expect(ROLES.worker.grants).toEqual({ write: true, shell: true });
  });

  it('routes models by role and escalates on retry attempt threshold', () => {
    expect(resolveModelRoute(spec.agents, { role: 'planner', attempt: 1 }).model).toBe('opus');
    expect(resolveModelRoute(spec.agents, { role: 'worker', attempt: 1 }).model).toBe('sonnet');
    expect(resolveModelRoute(spec.agents, { role: 'worker', attempt: 2 }).model).toBe('opus');
  });

  it('centralizes default CLI executables per runtime', () => {
    expect(defaultCliForRuntime('copilot')).toBe('copilot');
    expect(defaultCliForRuntime('claude-code')).toBe('claude');
    expect(defaultCliForRuntime('deepseek')).toBe('dsh');
    expect(defaultCliForRuntime('antigravity')).toBe('agy');
  });

  it('includes scoped guidance and spills oversized diagnostics to attachments', () => {
    const bigDiagnostics = 'E'.repeat(70 * 1024);
    const built = buildPrompt(spec, {
      role: 'worker',
      job: 'repair',
      workId: 'unit:alpha:repair:1',
      attempt: 1,
      architecture: 'Modular design',
      scope: ['src/alpha'],
      guidance: ['Avoid recursion', 'Zero external dependencies'],
      diagnostics: bigDiagnostics,
    });

    expect(built.prompt).toContain('Avoid recursion');
    expect(built.prompt).toContain('$RAA_INPUT_PATH/diagnostics-');
    expect(built.attachments).toHaveLength(1);
    expect(built.attachments[0].content).toBe(bigDiagnostics);
  });

  it('exposes configured deliverable and reference assets including notes and omits assets when unconfigured', () => {
    const withAssets = makeSpec('/tmp/prompt-assets', {
      source: {
        path: '/tmp/prompt-assets/src',
        languages: ['typescript'],
        assets: [
          {
            path: 'proto/spec.proto',
            targetPath: 'proto/spec.proto',
            role: 'deliverable',
            notes: 'Keep wire schema unchanged',
          },
          { path: 'docs/config.md', role: 'reference' },
        ],
      },
    });
    const assignment = {
      role: 'worker' as const,
      job: 'task' as const,
      workId: 'task:alpha',
      attempt: 1,
      architecture: 'Modular',
      scope: ['src/alpha.rs'],
      guidance: [],
    };
    const built = buildPrompt(withAssets, assignment);
    const projectMatch = /## Project\n([^\n]+)/.exec(built.prompt);
    expect(projectMatch).not.toBeNull();
    const project = JSON.parse(projectMatch![1]) as {
      assets?: Array<{ path: string; role: string; targetPath?: string; notes?: string }>;
    };
    expect(project.assets).toEqual([
      {
        path: 'proto/spec.proto',
        role: 'deliverable',
        targetPath: 'proto/spec.proto',
        notes: 'Keep wire schema unchanged',
      },
      { path: 'docs/config.md', role: 'reference' },
    ]);

    const withoutAssets = buildPrompt(spec, assignment);
    const emptyMatch = /## Project\n([^\n]+)/.exec(withoutAssets.prompt);
    expect(emptyMatch).not.toBeNull();
    const emptyProject = JSON.parse(emptyMatch![1]) as Record<string, unknown>;
    expect('assets' in emptyProject).toBe(false);
    expect(built.system).not.toBe(withoutAssets.system);
    expect(built.system).toContain('targetPath');
    expect(withoutAssets.system).not.toContain('targetPath');
  });

  it('parses bare JSON, fenced JSON, prose with unmatched braces, and backticks inside JSON strings', () => {
    expect(parseJsonResponse('{"status":"pass","summary":"ok"}')).toEqual({ status: 'pass', summary: 'ok' });
    expect(parseJsonResponse('```json\n{"status":"pass","summary":"fenced"}\n```')).toEqual({
      status: 'pass',
      summary: 'fenced',
    });
    expect(parseJsonResponse(
      'I updated the implementation and ran tests.\n```json\n{"status":"pass","summary":"wrapped"}\n```\nAll green.',
    )).toEqual({ status: 'pass', summary: 'wrapped' });
    expect(parseJsonResponse(
      'Earlier snippet:\n```json\n{"status":"failed"}\n```\nFinal:\n```json\n{"status":"pass","summary":"last"}\n```',
    )).toEqual({ status: 'pass', summary: 'last' });
    expect(parseJsonResponse(
      'Finished checks. {"status":"pass","summary":"braces } inside string"}',
    )).toEqual({ status: 'pass', summary: 'braces } inside string' });
    expect(parseJsonResponse(
      'Prose mentions { unmatched opening brace and "stray quote.\n{"status":"pass","summary":"recovered","nested":{"a":1}}',
    )).toEqual({ status: 'pass', summary: 'recovered', nested: { a: 1 } });
    expect(parseJsonResponse(
      '```json\n{"status":"pass","summary":"handled ```code``` fence inside string"}\n```',
    )).toEqual({ status: 'pass', summary: 'handled ```code``` fence inside string' });

    expect(() => parseJsonResponse('')).toThrow(ResponseCorrection);
    expect(() => parseJsonResponse('   \n\t  ')).toThrow(ResponseCorrection);
    expect(() => parseJsonResponse('no json object here')).toThrow(ResponseCorrection);
    expect(() => parseJsonResponse('```json\n{ broken\n```')).toThrow(ResponseCorrection);
  });

  it('includes provider error details and rejects whitespace-only terminal content consistently', () => {
    expect(() => extractTerminalContent(fakeResponse({ text: '' }))).toThrow(ProviderFailure);
    expect(() => extractTerminalContent(fakeResponse({ text: '   \n\t  ' }))).toThrow(ProviderFailure);
    expect(() => extractTerminalContent(fakeResponse({
      ok: false,
      exitCode: 1,
      error: { kind: 'unknown', message: 'authentication expired' },
    }))).toThrow(/authentication expired/);
    expect(() => extractTerminalContent(fakeResponse({
      ok: false,
      exitCode: 1,
      error: { kind: 'rate-limit', message: 'quota exhausted', retryAfterMs: 5000 },
    }))).toThrow(TransportFailure);
    expect(() => extractTerminalContent(fakeResponse({
      ok: false,
      exitCode: 1,
      error: { kind: 'rate-limit', message: 'quota exhausted', retryAfterMs: 5000 },
    }))).toThrow(/quota exhausted/);
    expect(() => extractTerminalContent(fakeResponse({
      ok: false,
      status: 'timed-out',
      timeoutAxis: 'inactivity',
      error: { kind: 'unknown', message: 'no output for 30s' },
    }))).toThrow(/no output for 30s/);
  });

  it('applies costOverrides when cache fields are omitted or byModel includes zero-token unknown rows', () => {
    const overrides = {
      sonnet: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    };
    const withoutCacheFields = measured(fakeResponse({
      model: 'sonnet',
      usage: {
        status: 'complete',
        model: 'sonnet',
        input: 1_000_000,
        output: 100_000,
      },
    }), overrides);
    expect(withoutCacheFields.costSource).toBe('estimated');
    expect(withoutCacheFields.cost).toBeCloseTo(4.5);

    const withZeroUnknown = measured(fakeResponse({
      model: 'sonnet',
      usage: {
        status: 'complete',
        model: 'sonnet',
        input: 1_000_000,
        output: 100_000,
        byModel: {
          unknown: { input: 0, output: 0 },
          sonnet: { input: 1_000_000, output: 100_000 },
        },
      },
    }), overrides);
    expect(withZeroUnknown.costSource).toBe('estimated');
    expect(withZeroUnknown.cost).toBeCloseTo(4.5);

    const withNonZeroUnknown = measured(fakeResponse({
      model: 'sonnet',
      usage: {
        status: 'complete',
        model: 'sonnet',
        input: 1_000_000,
        output: 100_000,
        byModel: {
          unknown: { input: 500, output: 100 },
          sonnet: { input: 1_000_000, output: 100_000 },
        },
      },
    }), overrides);
    expect(withNonZeroUnknown.cost).toBeUndefined();
  });

  it('updates promptHash with schemaError when retrying ResponseCorrection in replay mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-replay-retry-'));
    try {
      const replayDir = join(root, 'replay');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const workDir = join(root, 'work');
      await Promise.all([
        mkdir(replayDir, { recursive: true }),
        mkdir(sourceDir, { recursive: true }),
        mkdir(targetDir, { recursive: true }),
        mkdir(workDir, { recursive: true }),
      ]);
      const replaySpec = parseConfig({
        name: 'replay-retry',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: { path: targetDir, language: 'javascript' },
        agents: { runtime: 'replay', replayDir, schemaRetries: 1 },
      }, root);
      const assignment = {
        role: 'worker' as const,
        job: 'task' as const,
        workId: 'task:alpha',
        attempt: 1,
        architecture: 'Simple',
        scope: ['src/a.js'],
        guidance: [],
      };
      const firstPrompt = buildPrompt(replaySpec, assignment);
      const retryPrompt = buildPrompt(replaySpec, assignment, 'Missing required file');
      expect(retryPrompt.promptHash).not.toBe(firstPrompt.promptHash);

      await writeFile(
        join(replayDir, `${firstPrompt.promptHash}.json`),
        JSON.stringify({ result: { status: 'pass', summary: 'first' }, files: {} }),
        'utf8',
      );
      await writeFile(
        join(replayDir, `${retryPrompt.promptHash}.json`),
        JSON.stringify({ result: { status: 'pass', summary: 'second' }, files: { 'src/a.js': 'export const a = 1;\n' } }),
        'utf8',
      );

      const seenHashes: string[] = [];
      const accounting: Accounting = {
        start(_model, promptHash) {
          seenHashes.push(promptHash);
          return `inv-${seenHashes.length}`;
        },
        finish() {},
      };
      const dispatch = createDispatch(replaySpec, { sleep: async () => {} });
      let calls = 0;
      const result = await dispatch(assignment, {
        cwd: workDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        validateResponse() {
          calls += 1;
          if (calls === 1) throw new ResponseCorrection('Missing required file');
        },
      }, accounting);

      expect(result.summary).toBe('second');
      expect(seenHashes).toEqual([firstPrompt.promptHash, retryPrompt.promptHash]);
      expect(await readFile(join(workDir, 'src/a.js'), 'utf8')).toBe('export const a = 1;\n');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('classifies unified AgentEvents for progress timeout tracking', () => {
    expect(isProgressAgentEvent({ type: 'tool_start', name: 'Read' })).toBe(true);
    expect(isProgressAgentEvent({ type: 'text', text: 'working' })).toBe(true);
    expect(isProgressAgentEvent({ type: 'raw', stream: 'stderr', text: 'debug' })).toBe(false);
  });

  it('surfaces RAA_ORACLE_LOG_DIR guidance and details when repairing failed oracle checks', () => {
    const withLogs = buildPrompt(spec, {
      role: 'worker',
      job: 'repair',
      workId: 'workspace:repair:1',
      attempt: 1,
      architecture: 'Modular',
      scope: ['.'],
      guidance: [],
      diagnostics: '[oracle (hard, exit 1)]\nLogs: /tmp/state/oracle-logs/run-1\nFAIL [case-1]',
      details: { oracleLogDir: '/tmp/state/oracle-logs/run-1', oracleLogDirs: ['/tmp/state/oracle-logs/run-1'] },
    });
    const withoutLogs = buildPrompt(spec, {
      role: 'worker',
      job: 'repair',
      workId: 'workspace:repair:1',
      attempt: 1,
      architecture: 'Modular',
      scope: ['.'],
      guidance: [],
      diagnostics: '[test (hard, exit 1)]\nfailed',
    });

    expect(withLogs.system).toContain('$RAA_ORACLE_LOG_DIR');
    expect(withoutLogs.system).not.toContain('$RAA_ORACLE_LOG_DIR');
    expect(withLogs.system).not.toContain('raa-verify');
    const detailsMatch = /## Details\n([^\n]+)/.exec(withLogs.prompt);
    expect(detailsMatch).not.toBeNull();
    expect(JSON.parse(detailsMatch![1])).toEqual({
      oracleLogDir: '/tmp/state/oracle-logs/run-1',
      oracleLogDirs: ['/tmp/state/oracle-logs/run-1'],
    });

    const withMcp = buildPrompt(spec, {
      role: 'worker',
      job: 'repair',
      workId: 'workspace:repair:1',
      attempt: 1,
      architecture: 'Modular',
      scope: ['.'],
      guidance: [],
      diagnostics: '[oracle (hard, exit 1)]\nLogs: /tmp/state/oracle-logs/run-1',
      details: { oracleLogDir: '/tmp/state/oracle-logs/run-1', verifyMcp: true },
    });
    expect(withMcp.system).toContain('raa-verify');
    expect(withMcp.system).toContain('verify_workspace');
    expect(withMcp.system).not.toContain('$RAA_ORACLE_LOG_DIR');
  });
});
