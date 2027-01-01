import { isProgressAgentEvent, type AgentResponse, type PhysicalExecContext } from '@cadre-dev/framework/agent';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDispatch, parseJsonResponse } from '../../../src/agents/index.ts';
import { buildPrompt, materializePrompt } from '../../../src/agents/prompt.ts';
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

  it('routes models by role, preserves context tier overrides, and escalates on retry attempt threshold', () => {
    expect(resolveModelRoute(spec.agents, { role: 'planner', attempt: 1 }).model).toBe('opus');
    expect(resolveModelRoute(spec.agents, { role: 'worker', attempt: 1 }).model).toBe('sonnet');
    expect(resolveModelRoute(spec.agents, { role: 'worker', attempt: 2 }).model).toBe('opus');

    const copilotSpec = makeSpec('/tmp/prompt-copilot', {
      agents: {
        runtime: 'copilot',
        models: {
          default: { model: 'gpt-5', context: 'long_context' },
          worker: 'claude-sonnet-4-6',
          reviewer: { context: null },
        },
      },
    });
    expect(resolveModelRoute(copilotSpec.agents, { role: 'planner', attempt: 1 }).context).toBe('long_context');
    expect(resolveModelRoute(copilotSpec.agents, { role: 'worker', attempt: 1 })).toEqual({
      model: 'claude-sonnet-4-6',
      effort: undefined,
      context: 'long_context',
    });
    expect(resolveModelRoute(copilotSpec.agents, { role: 'reviewer', attempt: 1 }).context).toBeNull();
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
    expect(emptyProject.dependencies).toBe('allow-all');
    expect('policy' in emptyProject).toBe(false);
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

  it('records provider-reported cost and token usage in measured receipts', () => {
    const withProviderCost = measured(fakeResponse({
      model: 'sonnet',
      costUsd: 4.5,
      usage: {
        status: 'complete',
        model: 'sonnet',
        input: 1_000_000,
        output: 100_000,
        cachedInput: 250_000,
        cacheWriteInput: 50_000,
      },
    }));
    expect(withProviderCost.costSource).toBe('provider');
    expect(withProviderCost.cost).toBeCloseTo(4.5);
    expect(withProviderCost.input).toBe(1_000_000);
    expect(withProviderCost.output).toBe(100_000);
    expect(withProviderCost.cacheRead).toBe(250_000);
    expect(withProviderCost.cacheWrite).toBe(50_000);

    const withoutProviderCost = measured(fakeResponse({
      usage: {
        status: 'complete',
        model: 'sonnet',
        input: 500_000,
        output: 50_000,
        byModel: {
          unknown: { input: 0, output: 0 },
          sonnet: { input: 500_000, output: 50_000 },
        },
      },
    }));
    expect(withoutProviderCost.observedModel).toBe('sonnet');
    expect(withoutProviderCost.cost).toBeUndefined();
    expect(withoutProviderCost.costSource).toBeUndefined();
  });

  it('updates promptHash with schemaError when retrying ResponseCorrection in createDispatch', async () => {
    const retrySpec = parseConfig({
      name: 'dispatch-retry',
      stateDir: '/tmp/dispatch-retry/state',
      source: { path: '/tmp/dispatch-retry/source', languages: ['typescript'] },
      target: { path: '/tmp/dispatch-retry/target', language: 'javascript' },
      agents: { schemaRetries: 1 },
    }, '/tmp/dispatch-retry');
    const assignment = {
      role: 'worker' as const,
      job: 'task' as const,
      workId: 'task:alpha',
      attempt: 1,
      architecture: 'Simple',
      scope: ['src/a.js'],
      guidance: [],
    };
    const firstPrompt = buildPrompt(retrySpec, assignment);
    const retryPrompt = buildPrompt(retrySpec, assignment, 'Missing required file');
    expect(retryPrompt.promptHash).not.toBe(firstPrompt.promptHash);

    const responsesByHash = new Map<string, string>([
      [firstPrompt.promptHash, JSON.stringify({ status: 'pass', summary: 'first' })],
      [retryPrompt.promptHash, JSON.stringify({ status: 'pass', summary: 'second' })],
    ]);

    const seenHashes: string[] = [];
    const accounting: Accounting = {
      start(_model, promptHash) {
        seenHashes.push(promptHash);
        return `inv-${seenHashes.length}`;
      },
      finish() {},
    };
    const dispatch = createDispatch(retrySpec, {
      sleep: async () => {},
      launch: (_assignment, built, _route, env, wrapExec, _inputRoot, invocationId) => {
        const execCtx: PhysicalExecContext = {
          invocationId: invocationId ?? 'inv-test',
          adapter: 'claude',
          attempt: 1,
          request: { prompt: built.prompt, cwd: env.cwd },
          command: 'claude',
          args: [],
        };
        return wrapExec(execCtx, async () => fakeResponse({ text: responsesByHash.get(built.promptHash) ?? '' }));
      },
    });
    let calls = 0;
    const result = await dispatch(assignment, {
      cwd: '/tmp/dispatch-retry/work',
      sourceRoot: '/tmp/dispatch-retry/source',
      signal: new AbortController().signal,
      validateResponse() {
        calls += 1;
        if (calls === 1) throw new ResponseCorrection('Missing required file');
      },
    }, accounting);

    expect(result.summary).toBe('second');
    expect(seenHashes).toEqual([firstPrompt.promptHash, retryPrompt.promptHash]);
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
      diagnostics: '[oracle (hard, exit 1)]\nFull logs: /tmp/state/oracle-logs/run-1',
      details: { verifyMcp: true, oracleLogDirs: ['/tmp/state/oracle-logs/run-1'] },
    });
    expect(withMcp.system).toContain('raa-verify');
    expect(withMcp.system).not.toContain('$RAA_ORACLE_LOG_DIR');
  });

  it('spills oversized prompt sections to attachments and materializes concrete paths while preserving promptHash', () => {
    const bigContracts = Array.from({ length: 400 }, (_, i) => ({
      id: `unit-${i}`,
      root: `crates/u${i}`,
      contract: 'C'.repeat(250),
    }));
    const built = buildPrompt(spec, {
      role: 'reviewer',
      job: 'review',
      workId: 'unit:alpha:review:1',
      attempt: 1,
      architecture: 'Modular',
      upstreamContracts: bigContracts,
      scope: ['crates/alpha'],
      guidance: [],
      details: { oracleLogDir: '/tmp/state/oracle-logs/run-1' },
      sourceContext: 'const p = "$RAA_INPUT_PATH/data"; const s = "$RAA_SOURCE_PATH/lib";',
      targetDiff: '+const a = process.env.RAA_INPUT_PATH ?? "$RAA_INPUT_PATH";\n+const b = "$RAA_SOURCE_PATH";',
      diagnostics: 'failed reading $RAA_INPUT_PATH and $RAA_SOURCE_PATH and $RAA_ORACLE_LOG_DIR',
    });
    expect(built.attachments.some(a => a.name.startsWith('upstream-contracts-'))).toBe(true);
    expect(built.prompt).toContain('$RAA_INPUT_PATH/upstream-contracts-');

    const materialized = materializePrompt(built, {
      inputDir: '/tmp/state/raa-input-123',
      sourceRoot: '/tmp/state/source-123/snapshot',
      oracleLogDir: '/tmp/state/oracle-logs/run-1',
    });
    expect(materialized.promptHash).toBe(built.promptHash);
    expect(materialized.prompt).toContain('Read full upstream-contracts from /tmp/state/raa-input-123/upstream-contracts-');
    expect(materialized.prompt).not.toContain('Read full upstream-contracts from $RAA_INPUT_PATH/');
    expect(materialized.prompt).toContain('const p = "$RAA_INPUT_PATH/data"; const s = "$RAA_SOURCE_PATH/lib";');
    expect(materialized.prompt).toContain('+const a = process.env.RAA_INPUT_PATH ?? "$RAA_INPUT_PATH";\n+const b = "$RAA_SOURCE_PATH";');
    expect(materialized.prompt).toContain('failed reading $RAA_INPUT_PATH and $RAA_SOURCE_PATH and $RAA_ORACLE_LOG_DIR');
    expect(materialized.system).toContain('/tmp/state/source-123/snapshot');
    expect(materialized.system).toContain('/tmp/state/oracle-logs/run-1');
    expect(materialized.system).not.toContain('$RAA_SOURCE_PATH');
    expect(materialized.system).not.toContain('$RAA_ORACLE_LOG_DIR');
  });

  it('prefers schema-valid JSON over trailing prose braces, recovers after many unmatched braces, and stays linear on adversarial braces', () => {
    const resultSchema = buildPrompt(spec, {
      role: 'worker',
      job: 'task',
      workId: 'task:alpha',
      attempt: 1,
      architecture: 'Simple',
      scope: ['src/a.js'],
      guidance: [],
    }).schema;
    expect(parseJsonResponse(
      '{"status":"pass","summary":"done"}\nNote: empty object {} in trailing prose.',
      resultSchema,
    )).toEqual({ status: 'pass', summary: 'done' });

    const manyUnmatched = `${'{"a":'.repeat(25)}{"status":"pass","summary":"after-unmatched"}`;
    expect(parseJsonResponse(manyUnmatched, resultSchema)).toEqual({
      status: 'pass',
      summary: 'after-unmatched',
    });
    expect(parseJsonResponse(manyUnmatched)).toEqual({
      status: 'pass',
      summary: 'after-unmatched',
    });

    let validations = 0;
    const countedSchema = z.object({
      status: z.literal('pass'),
      summary: z.string(),
    }).refine(() => {
      validations += 1;
      return true;
    });
    expect(parseJsonResponse(
      '```json\n{"wrong":true}\n```\n{"status":"pass","summary":"single-check"}',
      countedSchema,
    )).toEqual({ status: 'pass', summary: 'single-check' });
    expect(validations).toBe(1);

    const balancedInvalid = '{"a":'.repeat(5000) + '}'.repeat(5000);
    const balancedStart = performance.now();
    expect(() => parseJsonResponse(balancedInvalid, resultSchema)).toThrow(ResponseCorrection);
    expect(performance.now() - balancedStart).toBeLessThan(500);

    const adversarial = '{"a":'.repeat(20_000);
    const start = performance.now();
    expect(() => parseJsonResponse(adversarial, resultSchema)).toThrow(ResponseCorrection);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('builds structurally distinct oracle workflow prompts with oracleLanguage and without migration dependency policy', () => {
    const oracleSpec = parseConfig({
      name: 'oracle-prompt-demo',
      stateDir: '/tmp/oracle-prompt/state',
      source: { path: '/tmp/oracle-prompt/src', languages: ['python'] },
      target: {
        path: '/tmp/oracle-prompt/out',
        language: 'rust',
        oracle: { dir: '/tmp/oracle-prompt/oracle', auto: true, language: 'typescript' },
      },
    }, '/tmp/oracle-prompt');

    const migrationBuilt = buildPrompt(oracleSpec, {
      role: 'planner',
      job: 'plan',
      workId: 'plan',
      attempt: 1,
      architecture: '',
      scope: [],
      guidance: [],
    });
    const oracleBuilt = buildPrompt(oracleSpec, {
      workflow: 'oracle',
      role: 'planner',
      job: 'plan',
      workId: 'oracle:plan',
      attempt: 1,
      architecture: '',
      scope: [],
      guidance: [],
    });

    expect(oracleBuilt.promptHash).not.toBe(migrationBuilt.promptHash);
    const projectMatch = /## Project\n([^\n]+)/.exec(oracleBuilt.prompt);
    expect(projectMatch).not.toBeNull();
    const project = JSON.parse(projectMatch![1]) as Record<string, unknown>;
    expect(project).toEqual({
      oracleLanguage: 'typescript',
      project: 'oracle-prompt-demo',
      sourceLanguages: ['python'],
      targetLanguage: 'rust',
      workflow: 'oracle',
    });
    expect('dependencies' in project).toBe(false);
    expect('commands' in project).toBe(false);
  });
});
