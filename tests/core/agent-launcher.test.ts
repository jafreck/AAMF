/**
 * AgentLauncher tests — post-framework-consolidation.
 *
 * CLI argument construction, env stripping, token parsing, and process
 * spawning are now handled by the @cadre-dev/framework AgentLauncher.
 * These tests cover only AAMF's wrapper layer:
 *   - BackendRuntimeConfig construction
 *   - Post-processing (aamf-json parsing, copilot events, output detection)
 *   - Invocation delay logic
 */
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  AgentLauncher,
  PHASE4_EXCLUDED_LORE_TOOLS,
  PHASE4_SLIM_LORE_TOOLS,
  RateLimitGate,
  buildBackendRuntimeConfig,
  buildScenarioInvocationRequest,
  classifyTransientFailure,
  getCopilotExcludedTools,
  isPhase4SlimLoreInvocation,
  parseCopilotJsonl,
  parseRetryAfterMs,
  toFrameworkInvocation,
  registerAamfAgentBackends,
} from '../../src/core/agent-launcher.js';
import { getAuthorizedMcpServers } from '../../src/core/copilot-backend.js';
import { createMockConfig, createSilentLogger } from '../helpers/mocks.js';
import type { AgentInvocation } from '../../src/agents/types.js';
import { TokenTracker } from '../../src/budget/token-tracker.js';
import { CostEstimator } from '../../src/budget/cost-estimator.js';
import { ScenarioPromptCatalog } from '../../src/agents/prompt-catalog.js';
import { AGENT_REGISTRY } from '../../src/agents/registry.js';
import { runCliInvocation } from '@cadre-dev/framework/runtime';

const COMPLETED_ADJUDICATION = `\`\`\`aamf-json\n${JSON.stringify({
  status: 'completed',
  outputFiles: [],
  decision: { selectedOption: 'Strategy A', rationale: 'Preserves dependency order', tradeOffs: [], risks: [] },
})}\n\`\`\``;

describe('backend process controls', () => {
  it('streams output and cancels an active process through Cadre', async () => {
    const controller = new AbortController();
    const chunks: string[] = [];
    const result = await runCliInvocation({
      backendName: 'copilot',
      cliCommand: process.execPath,
      args: ['-e', 'console.log("ready"); setInterval(() => {}, 1000);'],
      invocation: {
        agent: 'code-migrator',
        workItemId: 'cancel-test',
        phase: 4,
        contextPath: 'unused-context.json',
        outputPath: join(tmpdir(), 'aamf-cancel-test-output.json'),
      },
      worktreePath: process.cwd(),
      config: { agent: { backend: 'copilot' }, environment: { extraPath: [] } },
      timeout: 10_000,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      options: {
        signal: controller.signal,
        onData: (chunk: string, stream: 'stdout' | 'stderr') => {
          if (stream === 'stdout') {
            chunks.push(chunk);
            if (chunks.join('').includes('ready')) controller.abort();
          }
        },
      },
    });
    expect(chunks.join('')).toContain('ready');
    expect(result.success).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(result.cancelled).toBe(true);
    expect(result.error).toBe('Agent invocation cancelled');
  });
});

describe('buildBackendRuntimeConfig', () => {
  it('should map copilot runtime to "copilot" backend', () => {
    const config = createMockConfig({ agent: { runtime: 'copilot', cliCommand: 'copilot', timeout: 300_000 } });
    const rtConfig = buildBackendRuntimeConfig(config);
    expect(rtConfig.agent.backend).toBe('copilot');
    expect(rtConfig.agent.timeout).toBe(300_000);
  });

  it('should map claude-code runtime to "claude" backend', () => {
    const config = createMockConfig({ agent: { runtime: 'claude-code', cliCommand: 'claude', timeout: 600_000 } });
    const rtConfig = buildBackendRuntimeConfig(config);
    expect(rtConfig.agent.backend).toBe('claude');
    expect(rtConfig.agent.timeout).toBe(600_000);
  });

  it('should pass through model', () => {
    const config = createMockConfig({ agent: { model: 'gpt-6.2-sol', runtime: 'copilot', timeout: 300_000 } });
    const rtConfig = buildBackendRuntimeConfig(config);
    expect(rtConfig.agent.model).toBe('gpt-6.2-sol');
  });

  it('should include copilot cliCommand for copilot backend', () => {
    const config = createMockConfig({
      agent: { runtime: 'copilot', cliCommand: '/usr/local/bin/copilot', timeout: 300_000 },
    });
    const rtConfig = buildBackendRuntimeConfig(config);
    expect(rtConfig.agent.copilot?.cliCommand).toBe('/usr/local/bin/copilot');
    expect(rtConfig.agent.copilot?.allowAllPaths).toBe(true);
    expect(rtConfig.agent.copilot?.allowAllTools).toBe(true);
  });

  it('should include claude cliCommand for claude backend', () => {
    const config = createMockConfig({
      agent: { runtime: 'claude-code', cliCommand: '/usr/local/bin/claude', timeout: 300_000 },
    });
    const rtConfig = buildBackendRuntimeConfig(config);
    expect(rtConfig.agent.claude?.cliCommand).toBe('/usr/local/bin/claude');
  });

  it('should pass through environment extraPath', () => {
    const config = createMockConfig({
      environment: { extraPath: ['/usr/local/bin', '/opt/bin'] },
    });
    const rtConfig = buildBackendRuntimeConfig(config);
    expect(rtConfig.environment.extraPath).toEqual(['/usr/local/bin', '/opt/bin']);
  });
});

describe('buildScenarioInvocationRequest', () => {
  it.each(Object.values(AGENT_REGISTRY))('honors $name artifact policy', (scenario) => {
    const outputPath = '/tmp/runtime-output';
    const request = buildScenarioInvocationRequest({
      agent: scenario.name,
      contextPath: '/tmp/context.json',
      outputPath,
      phase: scenario.phases[0]!,
      workItemId: 'main',
    }, '/tmp');

    if (scenario.artifactPolicy === 'structured-only' && !scenario.capabilities.includes('write')) {
      expect(request).toContain('final aamf-json response only (no filesystem artifact)');
      expect(request).toContain('Do not create or modify files. Set outputFiles to []');
      expect(request).not.toContain(outputPath);
    } else if (scenario.artifactPolicy === 'structured-only') {
      expect(request).toContain(`Available output path: ${outputPath}`);
      expect(request).toContain('Filesystem artifacts are optional');
      expect(request).not.toContain('Do not create or modify files');
    } else {
      expect(request).toContain(`Expected output: ${outputPath}`);
      expect(scenario.capabilities).toContain('write');
    }
  });
});

describe('toFrameworkInvocation', () => {
  function baseInvocation(overrides?: Partial<AgentInvocation>): AgentInvocation {
    return {
      agent: 'code-migrator',
      contextPath: '/tmp/context.json',
      outputPath: '/tmp/output',
      phase: 4,
      workItemId: 'task-001',
      ...overrides,
    };
  }

  it('should map basic fields without mcpServers when no extensions', () => {
    const inv = baseInvocation();
    const fw = toFrameworkInvocation(inv);
    expect(fw.agent).toBe('code-migrator');
    expect(fw.workItemId).toBe('task-001');
    expect(fw.phase).toBe(4);
    expect(fw.contextPath).toBe('/tmp/context.json');
    expect(fw.outputPath).toBe('/tmp/output');
    expect((fw as any).mcpServers).toBeUndefined();
  });

  it('should include aamf-kb mcpServer when mcpConfig is set', () => {
    const inv = baseInvocation({
      extensions: { mcpConfig: { url: 'http://localhost:3000/mcp' } },
    });
    const fw = toFrameworkInvocation(inv);
    expect((fw as any).mcpServers).toEqual({
      'aamf-kb': { type: 'http', url: 'http://localhost:3000/mcp' },
    });
  });

  it('should include aamf-kb-target mcpServer when targetMcpConfig is set', () => {
    const inv = baseInvocation({
      extensions: { targetMcpConfig: { url: 'http://localhost:3001/mcp' } },
    });
    const fw = toFrameworkInvocation(inv);
    expect((fw as any).mcpServers).toEqual({
      'aamf-kb-target': { type: 'http', url: 'http://localhost:3001/mcp' },
    });
  });

  it('should include both mcpServers when both configs are set', () => {
    const inv = baseInvocation({
      extensions: {
        mcpConfig: { url: 'http://localhost:3000/mcp' },
        targetMcpConfig: { url: 'http://localhost:3001/mcp' },
      },
    });
    const fw = toFrameworkInvocation(inv);
    expect((fw as any).mcpServers).toEqual({
      'aamf-kb': { type: 'http', url: 'http://localhost:3000/mcp' },
      'aamf-kb-target': { type: 'http', url: 'http://localhost:3001/mcp' },
    });
  });

  it('should filter MCP servers using scenario KB capabilities', () => {
    const extensions = {
      mcpConfig: { url: 'http://localhost:3000/mcp' },
      targetMcpConfig: { url: 'http://localhost:3001/mcp' },
    };

    const sourceOnly = toFrameworkInvocation(baseInvocation({
      agent: 'migration-planner',
      extensions,
    }));
    expect(sourceOnly.mcpServers).toEqual({
      'aamf-kb': { type: 'http', url: 'http://localhost:3000/mcp' },
    });

    const targetOnly = toFrameworkInvocation(baseInvocation({
      agent: 'idiomatic-reviewer',
      extensions,
    }));
    expect(targetOnly.mcpServers).toEqual({
      'aamf-kb-target': { type: 'http', url: 'http://localhost:3001/mcp' },
    });

    const testWriter = toFrameworkInvocation(baseInvocation({
      agent: 'test-writer',
      extensions,
    }));
    expect(AGENT_REGISTRY['test-writer'].capabilities).not.toContain('source-kb');
    expect(AGENT_REGISTRY['test-writer'].capabilities).toContain('target-kb');
    expect(testWriter.mcpServers).toEqual({
      'aamf-kb-target': { type: 'http', url: 'http://localhost:3001/mcp' },
    });
  });

  it('should default workItemId to empty string when undefined', () => {
    const inv = baseInvocation({ workItemId: undefined });
    const fw = toFrameworkInvocation(inv);
    expect(fw.workItemId).toBe('');
  });

  it('should preserve a per-invocation model override', () => {
    const fw = toFrameworkInvocation(baseInvocation({ modelOverride: 'gpt-6.2-sol' }));
    expect(fw.modelOverride).toBe('gpt-6.2-sol');
  });
});

describe('AgentLauncher token usage post-processing', () => {
  async function createHarness(configOverrides?: Parameters<typeof createMockConfig>[0]) {
    const tempDir = await mkdtemp(join(tmpdir(), 'aamf-agent-launcher-'));
    const contextPath = join(tempDir, 'context.json');
    const outputDir = join(tempDir, 'out');
    await mkdir(outputDir);
    await writeFile(join(outputDir, 'artifact.txt'), 'artifact', 'utf-8');
    await writeFile(contextPath, JSON.stringify({ outputPath: outputDir }), 'utf-8');

    const config = createMockConfig({
      projectName: 'launcher-test',
      source: { path: tempDir },
      target: { outputPath: join(tempDir, 'target') },
      ...configOverrides,
    });
    const logger = createSilentLogger(tempDir);
    const catalog = await ScenarioPromptCatalog.load();
    const launcher = new AgentLauncher(config, tempDir, logger, catalog);

    return {
      contextPath,
      launcher,
      tempDir,
    };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should mark token usage as unavailable instead of silently zeroing or estimating when structured usage is missing', async () => {
    const { launcher, contextPath } = await createHarness();
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout: `Agent output with useful content\n${COMPLETED_ADJUDICATION}`,
      stderr: '',
      tokenUsage: 0,
      outputPath: '',
      outputExists: true,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'adjudicator',
      contextPath,
      outputPath: '',
      phase: 3,
      workItemId: '',
    });

    expect(result.tokenUsage).toBeNull();
    expect(result.extensions.tokenUsageSource).toBe('unavailable');
  });

  it('should extract token usage from Copilot JSONL result events', async () => {
    const { launcher, contextPath, tempDir } = await createHarness();
    const stdout = [
      JSON.stringify({
        type: 'assistant.message',
        data: { content: '```aamf-json\n{"status":"completed","tokenUsage":{"prompt":1,"completion":2,"total":3}}\n```' },
      }),
      JSON.stringify({
        type: 'result',
        data: {
          exitCode: 0,
          usage: {
            inputTokens: 1200,
            outputTokens: 300,
            cachedInputTokens: 100,
            premiumRequests: 2,
          },
        },
      }),
    ].join('\n');
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout,
      stderr: '',
      tokenUsage: 0,
      outputPath: '',
      outputExists: true,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'migration-planner',
      contextPath,
      outputPath: '',
      phase: 3,
      workItemId: '',
      invocationId: 'copilot-jsonl-test',
    });

    expect(result.tokenUsage).toEqual({ input: 1200, output: 300, cachedInput: 100 });
    expect(result.extensions.tokenUsageSource).toBe('copilot-jsonl');
    expect(result.extensions.premiumRequests).toBe(2);
    expect(result.extensions.promptDeliveryMode).toBe('copilot-user-prompt');
    expect(result.extensions.scenarioPromptSha256).toMatch(/^[a-f0-9]{64}$/);
    const logDirectory = join(
      tempDir, '.aamf', 'migration', 'launcher-test', 'logs', 'agents', 'migration-planner', 'main',
    );
    const logFiles = await readdir(logDirectory);
    const [eventsFile] = logFiles.filter(file => file.endsWith('.events.jsonl'));
    expect(eventsFile).toBeDefined();
    expect(logFiles.some(file => file.endsWith('.log'))).toBe(false);
    expect(await readFile(join(logDirectory, eventsFile!), 'utf-8')).toContain('"type":"result"');
  });

  it('should use structured token usage only when no measured usage exists', async () => {
    const { launcher, contextPath } = await createHarness();
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout: '```aamf-json\n{"status":"completed","tokenUsage":{"prompt":700,"completion":80,"total":780}}\n```',
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: true,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'knowledge-builder', contextPath, outputPath: '', phase: 2, workItemId: '',
    });

    expect(result.tokenUsage).toEqual({ input: 700, output: 80 });
    expect(result.extensions.tokenUsageSource).toBe('agent-reported');
  });

  it('should preserve meaningful backend usage over conflicting agent-reported usage', async () => {
    const { launcher, contextPath } = await createHarness();
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout: '```aamf-json\n{"status":"completed","tokenUsage":{"prompt":1,"completion":2}}\n```',
      stderr: '',
      tokenUsage: { input: 900, output: 90, cachedInput: 45 },
      outputPath: '',
      outputExists: true,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'knowledge-builder', contextPath, outputPath: '', phase: 2, workItemId: '',
    });

    expect(result.tokenUsage).toEqual({ input: 900, output: 90, cachedInput: 45 });
    expect(result.extensions.tokenUsageSource).toBe('backend');

    const tracker = new TokenTracker();
    tracker.record('knowledge-builder', 2, result.tokenUsage!.input + result.tokenUsage!.output);
    expect(tracker.checkThreshold(500)).toBe('exceeded');

    const estimator = new CostEstimator();
    const measuredCost = estimator.estimate('gpt-6.2-sol', result.tokenUsage!.input, result.tokenUsage!.output).total;
    const selfReportedCost = estimator.estimate('gpt-6.2-sol', 1, 2).total;
    expect(measuredCost).toBeGreaterThan(selfReportedCost);
  });

  it('should normalize numeric backend usage before considering fallback sources', async () => {
    const { launcher, contextPath } = await createHarness();
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout: '```aamf-json\n{"status":"completed","tokenUsage":{"input":1,"output":2}}\n```',
      stderr: '',
      tokenUsage: 77,
      outputPath: '',
      outputExists: true,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'knowledge-builder', contextPath, outputPath: '', phase: 2, workItemId: '',
    });

    expect(result.tokenUsage).toEqual({ input: 77, output: 0 });
    expect(result.extensions.tokenUsageSource).toBe('backend');
  });

  it('should ignore legacy plain-text CLI token summaries and use structured agent-reported usage instead', async () => {
    const { launcher, contextPath } = await createHarness();
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout: [
        '```aamf-json',
        '{"status":"completed","tokenUsage":{"prompt":1,"completion":2,"total":3}}',
        '```',
        'Breakdown by AI model:',
        'gpt-6.2-sol: 1.2k in, 300 out, 100 cached (Est. 2 Premium requests)',
      ].join('\n'),
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: true,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'knowledge-builder', contextPath, outputPath: '', phase: 2, workItemId: '',
    });

    expect(result.tokenUsage).toEqual({ input: 1, output: 2 });
    expect(result.extensions.tokenUsageSource).toBe('agent-reported');
  });

  it('should not regex-scrape stderr for Claude usage when structured envelope usage is absent', async () => {
    const { launcher, contextPath } = await createHarness({
      agent: { runtime: 'claude-code', cliCommand: 'claude' },
    });
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout: '```aamf-json\n{"status":"completed"}\n```',
      stderr: '{"usage":{"input_tokens":321,"output_tokens":45,"cache_read_input_tokens":12}}',
      tokenUsage: null,
      outputPath: '',
      outputExists: true,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'knowledge-builder', contextPath, outputPath: '', phase: 2, workItemId: '',
    });

    expect(result.tokenUsage).toBeNull();
    expect(result.extensions.tokenUsageSource).toBe('unavailable');
  });

  it('should unwrap Claude JSON results for validation while preserving the raw envelope in results and logs', async () => {
    const { launcher, contextPath, tempDir } = await createHarness({
      agent: { runtime: 'claude-code', cliCommand: 'claude' },
    });
    const assistantText = `Completed\n${COMPLETED_ADJUDICATION}`;
    const rawEnvelope = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: assistantText,
      usage: { input_tokens: 876, output_tokens: 54, cache_read_input_tokens: 21 },
    });
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout: rawEnvelope,
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: false,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'adjudicator',
      contextPath,
      outputPath: '',
      phase: 3,
      workItemId: '',
      invocationId: 'claude-envelope-test',
    });

    expect(result.success).toBe(true);
    expect(result.stdout).toBe(rawEnvelope);
    expect(result.extensions.outputParsed).toBe(true);
    expect(result.extensions.structuredOutput).toMatchObject({ status: 'completed' });
    // Cadre normalizes Claude input tokens as total input (fresh + cache read + cache write)
    expect(result.tokenUsage).toEqual({ input: 897, output: 54, cachedInput: 21 });
    expect(result.extensions.promptDeliveryMode).toBe('claude-appended-system');
    expect(result.extensions.scenarioPromptSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.extensions.scenarioPromptByteLength).toBeGreaterThan(0);

    const logDirectory = join(
      tempDir, '.aamf', 'migration', 'launcher-test', 'logs', 'agents', 'adjudicator', 'main',
    );
    const [logFile] = (await readdir(logDirectory)).filter(file => file.endsWith('.log'));
    expect(logFile).toBeDefined();
    expect(await readFile(join(logDirectory, logFile!), 'utf-8')).toContain(rawEnvelope);
  });

  it('should parse Copilot CLI --output-format json usage with top-level usage fields', async () => {
    const { launcher, contextPath } = await createHarness();
    const stdout = [
      JSON.stringify({
        type: 'assistant.message',
        data: { content: 'Migrating code...\n```aamf-json\n{"status":"completed"}\n```' },
      }),
      JSON.stringify({
        type: 'result',
        data: {
          exitCode: 0,
          usage: {
            input: 5000,
            output: 1200,
          },
        },
      }),
    ].join('\n');
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 200,
      stdout,
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: true,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'code-migrator',
      contextPath,
      outputPath: '',
      phase: 5,
      workItemId: 'task-1',
    });

    expect(result.tokenUsage).toEqual({ input: 5000, output: 1200 });
  });

  it('should reconstruct deltas and audit tool calls, error events, and top-level result fields', async () => {
    const { launcher, contextPath } = await createHarness();
    const stdout = [
      'non-json diagnostic',
      JSON.stringify(7),
      JSON.stringify({ type: 'assistant.message', data: { outputTokens: 25 } }),
      JSON.stringify({
        type: 'assistant.message_delta',
        data: { deltaContent: '```aamf-json\n{"status":"completed"}\n```' },
      }),
      JSON.stringify({ type: 'assistant.tool_call', data: { toolName: 'read_file' } }),
      JSON.stringify({ type: 'assistant.tool_call_result', data: { toolName: 'read_file' } }),
      JSON.stringify({ type: 'assistant.tool_call_result', data: { toolName: 'grep_search', status: 'failed' } }),
      JSON.stringify({ type: 'error', data: { message: 'recoverable event' } }),
      JSON.stringify({
        type: 'result',
        exitCode: 0,
        usage: {
          input_tokens: 444,
          output_tokens: 55,
          tokens_cached: 22,
          premiumRequests: 3,
          totalApiDurationMs: 12,
          sessionDurationMs: 34,
          codeChanges: { linesAdded: 2, linesRemoved: 1, filesModified: ['src/a.ts'] },
        },
      }),
    ].join('\n');
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout,
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: true,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'migration-planner', contextPath, outputPath: '', phase: 3, workItemId: '',
    });

    expect(result.tokenUsage).toEqual({ input: 444, output: 55, cachedInput: 22 });
    expect(result.extensions.tokenUsageSource).toBe('copilot-jsonl');
    expect(result.extensions.premiumRequests).toBe(3);
    expect(result.extensions.copilotEvents).toMatchObject({
      totalEvents: 7,
      errorCount: 1,
      toolCalls: [
        { name: 'read_file', status: 'called' },
        { name: 'read_file', status: 'completed' },
        { name: 'grep_search', status: 'failed' },
      ],
      resultSummary: {
        exitCode: 0,
        totalApiDurationMs: 12,
        sessionDurationMs: 34,
        codeChanges: { linesAdded: 2, linesRemoved: 1, filesModified: ['src/a.ts'] },
      },
    });
  });

  it('parses structured output from the Claude JSON result envelope', async () => {
    const { launcher, contextPath } = await createHarness({
      agent: { runtime: 'claude-code', cliCommand: 'claude' },
    });
    const stdout = JSON.stringify({
      result: '```aamf-json\n{"status":"completed","fixes":[]}\n```',
    });
    (launcher as any).frameworkLauncher = {
      init: vi.fn(),
      launchAgent: vi.fn().mockResolvedValue({
        exitCode: 0, success: true, timedOut: false, duration: 1,
        stdout, stderr: '', tokenUsage: null, outputPath: '', outputExists: false,
      }),
    };

    const result = await launcher.launchAgent({
      agent: 'final-parity-checker', contextPath, outputPath: '', phase: 5, workItemId: '',
    });

    expect(result.success).toBe(true);
    expect(result.extensions.outputParsed).toBe(true);
    expect(result.extensions.structuredOutput?.fixes).toEqual([]);
  });

  it('should fall back to accumulated assistant output tokens in JSONL', async () => {
    const { launcher, contextPath } = await createHarness();
    const stdout = [
      JSON.stringify({
        type: 'assistant.message',
        data: {
          content: '```aamf-json\n{"status":"completed"}\n```',
          outputTokens: 42,
        },
      }),
      JSON.stringify({ type: 'result', data: { exitCode: 0 } }),
    ].join('\n');
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout,
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: true,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'knowledge-builder', contextPath, outputPath: '', phase: 2, workItemId: '',
    });

    expect(result.tokenUsage).toEqual({ input: 0, output: 42 });
    expect(result.extensions.tokenUsageSource).toBe('copilot-jsonl');
  });

  it('should reject both missing and invalid structured output', async () => {
    const { launcher, contextPath } = await createHarness();
    const launchAgent = vi.fn()
      .mockResolvedValueOnce({
        exitCode: 0,
        success: true,
        timedOut: false,
        duration: 100,
        stdout: 'plain agent output',
        stderr: '',
        tokenUsage: null,
        outputPath: '',
        outputExists: false,
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        success: true,
        timedOut: false,
        duration: 100,
        stdout: '```aamf-json\n{"status":"not-a-valid-status"}\n```',
        stderr: '',
        tokenUsage: null,
        outputPath: '',
        outputExists: false,
      });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };
    const invocation: AgentInvocation = {
      agent: 'knowledge-builder', contextPath, outputPath: '', phase: 2, workItemId: '',
    };

    const missing = await launcher.launchAgent(invocation);
    const invalid = await launcher.launchAgent(invocation);

    expect(missing.success).toBe(false);
    expect(missing.extensions.outputParsed).toBe(false);
    expect(missing.extensions.parseError).toBe('missing aamf-json block');
    expect(missing.extensions.failureKind).toBe('structured-output');
    expect(invalid.success).toBe(false);
    expect(invalid.extensions.outputParsed).toBe(false);
    expect(invalid.extensions.parseError).toBeTruthy();
    expect(invalid.error).toContain('aamf-json parse failed');
  });

  it('preserves transient process diagnostics when structured output is missing', async () => {
    const { launcher, contextPath } = await createHarness();
    (launcher as any).frameworkLauncher = {
      init: vi.fn(),
      launchAgent: vi.fn().mockResolvedValue({
        exitCode: 1,
        success: false,
        timedOut: false,
        duration: 1,
        stdout: '',
        stderr: '503 service unavailable',
        tokenUsage: { input: 1, output: 1 },
        outputPath: '',
        outputExists: false,
        error: '503 service unavailable',
      }),
    };

    const result = await launcher.launchAgent({
      agent: 'code-migrator', contextPath, outputPath: '', phase: 4, workItemId: 'task-001',
    });

    expect(result.success).toBe(false);
    expect(result.extensions.failureKind).toBe('transport');
    expect(result.error).toContain('503 service unavailable');
    expect(result.error).toContain('aamf-json parse failed');
  });

  it('classifies non-transient process failures without structured output as process', async () => {
    const { launcher, contextPath } = await createHarness();
    (launcher as any).frameworkLauncher = {
      init: vi.fn(),
      launchAgent: vi.fn().mockResolvedValue({
        exitCode: 1,
        success: false,
        timedOut: false,
        duration: 1,
        stdout: '',
        stderr: 'fatal: unexpected internal crash',
        tokenUsage: { input: 1, output: 1 },
        outputPath: '',
        outputExists: false,
        error: 'fatal: unexpected internal crash',
      }),
    };

    const result = await launcher.launchAgent({
      agent: 'code-migrator', contextPath, outputPath: '', phase: 4, workItemId: 'task-001',
    });

    expect(result.success).toBe(false);
    expect(result.extensions.failureKind).toBe('process');
    expect(result.error).toContain('fatal: unexpected internal crash');
    expect(result.error).toContain('aamf-json parse failed');
  });

  it.each([
    {
      name: 'accepts exit zero plus completed output and a required artifact',
      agent: 'knowledge-builder' as const,
      exitCode: 0,
      processSuccess: true,
      stdout: '```aamf-json\n{"status":"completed"}\n```',
      removeArtifact: false,
      expectedSuccess: true,
      expectedFailureKind: undefined,
    },
    {
      name: 'rejects a nonzero process result even when structured output says completed',
      agent: 'knowledge-builder' as const,
      exitCode: 1,
      processSuccess: false,
      stdout: '```aamf-json\n{"status":"completed"}\n```',
      removeArtifact: false,
      expectedSuccess: false,
      expectedFailureKind: 'process',
    },
    {
      name: 'rejects structured failed status after exit zero',
      agent: 'knowledge-builder' as const,
      exitCode: 0,
      processSuccess: true,
      stdout: '```aamf-json\n{"status":"failed"}\n```',
      removeArtifact: false,
      expectedSuccess: false,
      expectedFailureKind: 'structured-output',
    },
    {
      name: 'routes needs-review as an explicit non-success outcome',
      agent: 'knowledge-builder' as const,
      exitCode: 0,
      processSuccess: true,
      stdout: '```aamf-json\n{"status":"needs-review"}\n```',
      removeArtifact: false,
      expectedSuccess: false,
      expectedFailureKind: 'review-required',
    },
    {
      name: 'rejects a completed artifact-producing agent without an artifact',
      agent: 'knowledge-builder' as const,
      exitCode: 0,
      processSuccess: true,
      stdout: '```aamf-json\n{"status":"completed"}\n```',
      removeArtifact: true,
      expectedSuccess: false,
      expectedFailureKind: 'required-artifact',
    },
    {
      name: 'accepts a structured-only agent without an artifact',
      agent: 'final-parity-checker' as const,
      exitCode: 0,
      processSuccess: true,
      stdout: '```aamf-json\n{"status":"completed","fixes":[]}\n```',
      removeArtifact: true,
      expectedSuccess: true,
      expectedFailureKind: undefined,
    },
    {
      name: 'accepts an adjudicator decision without a filesystem artifact',
      agent: 'adjudicator' as const,
      exitCode: 0,
      processSuccess: true,
      stdout: COMPLETED_ADJUDICATION,
      removeArtifact: true,
      expectedSuccess: true,
      expectedFailureKind: undefined,
    },
    {
      name: 'rejects adjudicator completion without a structured decision',
      agent: 'adjudicator' as const,
      exitCode: 0,
      processSuccess: true,
      stdout: '```aamf-json\n{"status":"completed","outputFiles":[]}\n```',
      removeArtifact: true,
      expectedSuccess: false,
      expectedFailureKind: 'structured-output',
    },
    {
      name: 'accepts parity scope reduction without a filesystem artifact',
      agent: 'parity-failure-resolver' as const,
      exitCode: 0,
      processSuccess: true,
      stdout: '```aamf-json\n{"status":"completed","scopeReduced":true,"outputFiles":[]}\n```',
      removeArtifact: true,
      expectedSuccess: true,
      expectedFailureKind: undefined,
    },
  ])('$name', async ({
    agent, exitCode, processSuccess, stdout, removeArtifact,
    expectedSuccess, expectedFailureKind,
  }) => {
    const { launcher, contextPath, tempDir } = await createHarness();
    if (removeArtifact) {
      await writeFile(contextPath, JSON.stringify({ outputPath: join(tempDir, 'missing-output') }), 'utf-8');
    }
    (launcher as any).frameworkLauncher = {
      init: vi.fn(),
      launchAgent: vi.fn().mockImplementation(async () => {
        if (!removeArtifact) {
          await writeFile(join(tempDir, 'out', 'artifact.txt'), `invocation-${Date.now()}`);
        }
        return {
        exitCode,
        success: processSuccess,
        timedOut: false,
        duration: 1,
        stdout,
        stderr: processSuccess ? '' : 'process failed',
        tokenUsage: { input: 1, output: 1 },
        outputPath: '',
        outputExists: !removeArtifact,
        };
      }),
    };

    const result = await launcher.launchAgent({
      agent,
      contextPath,
      outputPath: '',
      phase: agent === 'adjudicator' ? 3 : agent === 'final-parity-checker' ? 5 : 2,
      workItemId: '',
    });

    expect(result.success).toBe(expectedSuccess);
    expect(result.extensions.failureKind).toBe(expectedFailureKind);
    expect(result.extensions.reviewRequired).toBe(
      expectedFailureKind === 'review-required' ? true : undefined,
    );
  });

  it('should discover directory and file outputs declared by the context', async () => {
    const { launcher, contextPath, tempDir } = await createHarness();
    const outputDir = join(tempDir, 'out');
    const outputFile = join(tempDir, 'single-output.json');
    let callCount = 0;
    const launchAgent = vi.fn().mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        await Promise.all([
          writeFile(join(outputDir, 'a.json'), '{}'),
          writeFile(join(outputDir, 'b.json'), '{}'),
        ]);
      } else {
        await writeFile(outputFile, '{}');
      }
      return {
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout: '```aamf-json\n{"status":"completed"}\n```',
      stderr: '',
      tokenUsage: { input: 1, output: 1 },
      outputPath: '',
      outputExists: true,
      };
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };
    const invocation: AgentInvocation = {
      agent: 'knowledge-builder', contextPath, outputPath: '', phase: 2, workItemId: '',
    };

    const directoryResult = await launcher.launchAgent(invocation);
    expect(directoryResult.extensions.outputFiles).toEqual(expect.arrayContaining([
      join(outputDir, 'a.json'),
      join(outputDir, 'b.json'),
    ]));

    await writeFile(contextPath, JSON.stringify({ outputPath: outputFile }));
    const fileResult = await launcher.launchAgent(invocation);
    expect(fileResult.extensions.outputFiles).toEqual([outputFile]);
  });

  it('attributes a test-writer file outside targetFiles when the agent declares it', async () => {
    const { launcher, contextPath, tempDir } = await createHarness();
    const targetRoot = join(tempDir, 'target');
    const applicationFile = join(targetRoot, 'src', 'auth.ts');
    const testFile = join(targetRoot, 'tests', 'auth.test.ts');
    const concurrentFile = join(targetRoot, 'tests', 'concurrent.test.ts');
    await mkdir(join(targetRoot, 'src'), { recursive: true });
    await mkdir(join(targetRoot, 'tests'), { recursive: true });
    await writeFile(applicationFile, 'export const auth = true;\n');
    await writeFile(contextPath, JSON.stringify({
      agent: 'test-writer',
      outputPath: targetRoot,
      config: { target: { outputPath: targetRoot } },
      payload: { targetFiles: ['src/auth.ts'] },
    }));
    (launcher as any).frameworkLauncher = {
      init: vi.fn(),
      launchAgent: vi.fn().mockImplementation(async () => {
        await Promise.all([
          writeFile(testFile, 'test auth\n'),
          writeFile(concurrentFile, 'unrelated concurrent output\n'),
        ]);
        return {
          exitCode: 0,
          success: true,
          timedOut: false,
          duration: 1,
          stdout: '```aamf-json\n{"status":"completed","outputFiles":["tests/auth.test.ts"]}\n```',
          stderr: '',
          tokenUsage: { input: 1, output: 1 },
          outputPath: targetRoot,
          outputExists: true,
        };
      }),
    };

    const result = await launcher.launchAgent({
      agent: 'test-writer', contextPath, outputPath: targetRoot, phase: 4, workItemId: 'task-001',
    });

    expect(result.success).toBe(true);
    expect(result.extensions.outputFiles).toEqual([testFile]);
  });

  it('does not attribute another idiomatic task file to an unchanged refactor task', async () => {
    const { launcher, contextPath, tempDir } = await createHarness();
    const targetRoot = join(tempDir, 'target');
    const taskFile = join(targetRoot, 'src', 'task.ts');
    const siblingFile = join(targetRoot, 'src', 'sibling.ts');
    await mkdir(join(targetRoot, 'src'), { recursive: true });
    await Promise.all([
      writeFile(taskFile, 'export const task = 1;\n'),
      writeFile(siblingFile, 'export const sibling = 1;\n'),
    ]);
    await writeFile(contextPath, JSON.stringify({
      agent: 'idiomatic-refactorer',
      outputPath: targetRoot,
      config: { target: { outputPath: targetRoot } },
      payload: { task: { files: ['src/task.ts'] } },
    }));
    (launcher as any).frameworkLauncher = {
      init: vi.fn(),
      launchAgent: vi.fn().mockImplementation(async () => {
        await writeFile(siblingFile, 'export const sibling = 200;\n');
        return {
          exitCode: 0,
          success: true,
          timedOut: false,
          duration: 1,
          stdout: '```aamf-json\n{"status":"completed","outputFiles":["src/sibling.ts"]}\n```',
          stderr: '',
          tokenUsage: { input: 1, output: 1 },
          outputPath: targetRoot,
          outputExists: true,
        };
      }),
    };

    const result = await launcher.launchAgent({
      agent: 'idiomatic-refactorer', contextPath, outputPath: targetRoot, phase: 7, workItemId: 'idiom-001',
    });

    expect(result.success).toBe(false);
    expect(result.extensions.failureKind).toBe('required-artifact');
    expect(result.extensions.outputFiles).toEqual([]);
  });

  it('does not accept pre-existing scaffold files as invocation artifacts', async () => {
    const { launcher, contextPath } = await createHarness();
    (launcher as any).frameworkLauncher = {
      init: vi.fn(),
      launchAgent: vi.fn().mockResolvedValue({
        exitCode: 0,
        success: true,
        timedOut: false,
        duration: 1,
        stdout: '```aamf-json\n{"status":"completed"}\n```',
        stderr: '',
        tokenUsage: { input: 1, output: 1 },
        outputPath: '',
        outputExists: true,
      }),
    };

    const result = await launcher.launchAgent({
      agent: 'knowledge-builder', contextPath, outputPath: '', phase: 2, workItemId: '',
    });

    expect(result.success).toBe(false);
    expect(result.extensions.failureKind).toBe('required-artifact');
    expect(result.extensions.outputFiles).toEqual([]);
  });

  it('should tolerate an unreadable context while detecting output files', async () => {
    const { launcher, contextPath } = await createHarness();
    await writeFile(contextPath, '{not-json');
    const launchAgent = vi.fn().mockResolvedValue({
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 100,
      stdout: '```aamf-json\n{"status":"completed"}\n```',
      stderr: '',
      tokenUsage: { input: 1, output: 1 },
      outputPath: '',
      outputExists: true,
    });
    (launcher as any).frameworkLauncher = { init: vi.fn(), launchAgent };

    const result = await launcher.launchAgent({
      agent: 'knowledge-builder', contextPath, outputPath: '', phase: 2, workItemId: '',
    });

    expect(result.extensions.outputFiles).toEqual([]);
  });

  it('should initialize the framework once and expose no wrapper-level resolved path', async () => {
    const { launcher } = await createHarness();
    const init = vi.fn().mockResolvedValue(undefined);
    (launcher as any).frameworkLauncher = { init, launchAgent: vi.fn() };

    await launcher.init();
    await launcher.init();

    expect(init).toHaveBeenCalledOnce();
    expect(launcher.getResolvedPath()).toBeUndefined();
  });

  it('should delay consecutive invocations and report queue delay', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'aamf-delay-test-'));
    try {
      const contextPath = join(tempDir, 'context.json');
      await writeFile(contextPath, JSON.stringify({ agent: 'knowledge-builder' }), 'utf-8');
      const config = createMockConfig({ agent: { invocationDelayMs: 100 } });
      const logger = createSilentLogger(tempDir);
      const catalog = await ScenarioPromptCatalog.load();
      let clock = 1_000;
      const invokeMock = vi.fn().mockResolvedValue({
        agent: 'knowledge-builder',
        exitCode: 0,
        success: true,
        timedOut: false,
        duration: 1,
        stdout: '```aamf-json\n{"status":"completed"}\n```',
        stderr: '',
        tokenUsage: { input: 1, output: 1 },
        outputPath: '',
        outputExists: true,
      });
      const launcher = new AgentLauncher(config, tempDir, logger, catalog, {
        now: () => clock,
        sleep: async (ms: number) => { clock += ms; },
        backend: { name: 'copilot', init: vi.fn().mockResolvedValue(undefined), invoke: invokeMock },
      });
      const invocation: AgentInvocation = {
        agent: 'knowledge-builder',
        contextPath,
        outputPath: '',
        phase: 2,
        workItemId: 'task-delay',
        invocationId: 'invocation-delay',
      };

      await launcher.launchAgent(invocation);
      const result = await launcher.launchAgent(invocation);
      expect(invokeMock).toHaveBeenCalledTimes(2);
      expect(result.extensions.queueDelay).toBe(100);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Copilot JSONL session.error & Retry-After parsing', () => {
  it('parses session.error rate_limit events with statusCode 429 and human duration', () => {
    const stdout = [
      JSON.stringify({
        type: 'session.error',
        data: {
          errorType: 'rate_limit',
          message: "Sorry, you've hit a rate limit... Please try again in 2 hours.",
          statusCode: 429,
        },
      }),
      JSON.stringify({ type: 'result', data: { exitCode: 1 } }),
    ].join('\n');

    const parsed = parseCopilotJsonl(stdout);

    expect(parsed.failureKind).toBe('rate-limit');
    expect(parsed.retryAfterMs).toBe(7_200_000);
    expect(parsed.primaryErrorMessage).toContain('hit a rate limit');
    expect(parsed.errorEvents).toHaveLength(1);
    expect(parsed.sessionErrors).toEqual([
      {
        eventType: 'session.error',
        errorType: 'rate_limit',
        message: "Sorry, you've hit a rate limit... Please try again in 2 hours.",
        statusCode: 429,
        retryAfterMs: 7_200_000,
        failureKind: 'rate-limit',
      },
    ]);
  });

  it.each([
    {
      name: '503 statusCode',
      event: { type: 'session.error', data: { statusCode: 503, message: 'Service temporarily unavailable' } },
      expected: 'transport',
    },
    {
      name: '502 bad gateway',
      event: { type: 'session.error', data: { statusCode: 502, message: 'Bad Gateway' } },
      expected: 'transport',
    },
    {
      name: '504 gateway timeout',
      event: { type: 'session.error', data: { statusCode: 504, message: 'Gateway Timeout' } },
      expected: 'transport',
    },
    {
      name: 'HTTP/2 GOAWAY message',
      event: { type: 'session.error', data: { errorType: 'connection_error', message: 'HTTP/2 GOAWAY connection terminated' } },
      expected: 'transport',
    },
    {
      name: 'ECONNRESET error event',
      event: { type: 'error', data: { message: 'read ECONNRESET' } },
      expected: 'transport',
    },
    {
      name: 'ETIMEDOUT error event',
      event: { type: 'session.error', data: { message: 'connect ETIMEDOUT 1.2.3.4:443' } },
      expected: 'transport',
    },
  ])('classifies $name as transport failure', ({ event, expected }) => {
    const parsed = parseCopilotJsonl(JSON.stringify(event));
    expect(parsed.failureKind).toBe(expected);
  });

  it.each([
    { label: 'retryAfterMs numeric field', input: { data: { retryAfterMs: 45_000 } }, expected: 45_000 },
    { label: 'retry_after_ms string field', input: { data: { retry_after_ms: '12500' } }, expected: 12_500 },
    { label: 'retryAfter numeric seconds', input: { data: { retryAfter: 120 } }, expected: 120_000 },
    { label: 'retry_after numeric seconds', input: { data: { retry_after: 90 } }, expected: 90_000 },
    { label: 'retry_after duration string', input: { data: { retry_after: '5 minutes' } }, expected: 300_000 },
    { label: 'Retry-After header in text', input: { text: 'HTTP 429\nRetry-After: 120' }, expected: 120_000 },
    { label: 'human duration 2 hours', input: { text: 'Please try again in 2 hours.' }, expected: 7_200_000 },
    { label: 'human duration 45 seconds', input: { text: 'Rate limited, try again in 45 seconds.' }, expected: 45_000 },
    { label: 'human duration 5 minutes', input: { text: 'Please try again in 5 minutes' }, expected: 300_000 },
    { label: 'compound duration 1 hour and 30 minutes', input: { text: 'Please try again in 1 hour and 30 minutes.' }, expected: 5_400_000 },
    { label: 'no retry hint', input: { text: 'Unknown internal error' }, expected: undefined },
  ])('parseRetryAfterMs handles $label', ({ input, expected }) => {
    expect(parseRetryAfterMs(input)).toBe(expected);
  });

  it('gives rate-limit precedence over transport when both markers appear', () => {
    expect(classifyTransientFailure({
      statusCode: 429,
      errorType: 'connection_error',
      text: 'HTTP/2 GOAWAY',
    })).toBe('rate-limit');
  });
});

describe('AgentLauncher rate-limit circuit breaker and shared gate', () => {
  async function createGateHarness(
    configOverrides?: Parameters<typeof createMockConfig>[0],
    options?: { transportStormThreshold?: number },
  ) {
    const tempDir = await mkdtemp(join(tmpdir(), 'aamf-rate-gate-'));
    const contextPath = join(tempDir, 'context.json');
    await writeFile(contextPath, JSON.stringify({ outputPath: join(tempDir, 'out') }), 'utf-8');

    const config = createMockConfig({
      projectName: 'rate-gate-test',
      source: { path: tempDir },
      target: { outputPath: join(tempDir, 'target') },
      ...configOverrides,
    });
    const logger = createSilentLogger(tempDir);
    const catalog = await ScenarioPromptCatalog.load();

    let currentTime = 1_000;
    const sleepCalls: number[] = [];
    const invokeMock = vi.fn();
    const launcher = new AgentLauncher(config, tempDir, logger, catalog, {
      now: () => currentTime,
      sleep: async (ms: number, signal?: AbortSignal) => {
        if (signal?.aborted) throw new Error('Aborted');
        sleepCalls.push(ms);
        currentTime += ms;
      },
      transportStormThreshold: options?.transportStormThreshold,
      backend: {
        name: 'copilot',
        init: vi.fn().mockResolvedValue(undefined),
        invoke: invokeMock,
      },
    });

    return {
      launcher,
      logger,
      contextPath,
      sleepCalls,
      invokeMock,
      getNow: () => currentTime,
      advanceTime: (ms: number) => { currentTime += ms; },
    };
  }

  it('clamps extracted retryAfterMs to configured maxDelayMs and propagates failureKind on AgentResult', async () => {
    const { launcher, contextPath, invokeMock } = await createGateHarness({
      agent: {
        rateLimitBackoff: {
          initialDelayMs: 60_000,
          maxDelayMs: 3_600_000,
          backoffMultiplier: 2,
          maxRetries: 10,
        },
      },
    });
    const rateLimitStdout = JSON.stringify({
      type: 'session.error',
      data: {
        errorType: 'rate_limit',
        message: "Sorry, you've hit a rate limit. Please try again in 2 hours.",
        statusCode: 429,
      },
    });
    invokeMock.mockResolvedValue({
      agent: 'adjudicator',
      exitCode: 1,
      success: false,
      timedOut: false,
      duration: 50,
      stdout: rateLimitStdout,
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: false,
      error: 'Exit code: 1',
    });

    const result = await launcher.launchAgent({
      agent: 'adjudicator',
      contextPath,
      outputPath: '',
      phase: 3,
      workItemId: 'task-rl',
    });

    expect(result.success).toBe(false);
    expect(result.extensions.failureKind).toBe('rate-limit');
    expect(result.extensions.retryAfterMs).toBe(3_600_000);
    expect(result.error).toContain("hit a rate limit");
  });

  it('detects non-JSONL rate-limit markers on nonzero exit without aamf-json', async () => {
    const { launcher, contextPath, invokeMock } = await createGateHarness();
    invokeMock.mockResolvedValue({
      agent: 'adjudicator',
      exitCode: 1,
      success: false,
      timedOut: false,
      duration: 20,
      stdout: 'HTTP 429 Too Many Requests. Please try again in 45 seconds.',
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: false,
      error: 'Exit code: 1',
    });

    const result = await launcher.launchAgent({
      agent: 'adjudicator',
      contextPath,
      outputPath: '',
      phase: 3,
      workItemId: 'task-plain-429',
    });

    expect(result.success).toBe(false);
    expect(result.extensions.failureKind).toBe('rate-limit');
    expect(result.extensions.retryAfterMs).toBe(45_000);
  });

  it('pauses concurrent workers when one hits 429, honors retryAfterMs, and logs warning', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'aamf-gate-concurrent-'));
    try {
    const contextPath = join(tempDir, 'context.json');
    await writeFile(contextPath, JSON.stringify({ agent: 'adjudicator' }), 'utf-8');
    const config = createMockConfig({
      agent: {
        rateLimitBackoff: {
          initialDelayMs: 60_000,
          maxDelayMs: 7_200_000,
          backoffMultiplier: 2,
          maxRetries: 10,
        },
      },
    });
    const logger = createSilentLogger(tempDir);
    const warnSpy = vi.spyOn(logger, 'warn');
    const catalog = await ScenarioPromptCatalog.load();

    let gateSleepResolve: (() => void) | undefined;
    let recordedSleepMs = 0;
    let fakeNow = 10_000;
    let callIndex = 0;
    const invokeMock = vi.fn().mockImplementation(async () => {
      callIndex++;
      if (callIndex === 1) {
        return {
          agent: 'adjudicator',
          exitCode: 1,
          success: false,
          timedOut: false,
          duration: 10,
          stdout: JSON.stringify({
            type: 'session.error',
            data: {
              errorType: 'rate_limit',
              message: 'Hit rate limit. Please try again in 5 minutes.',
              statusCode: 429,
            },
          }),
          stderr: '',
          tokenUsage: null,
          outputPath: '',
          outputExists: false,
          error: 'Exit code: 1',
        };
      }
      return {
        agent: 'adjudicator',
        exitCode: 0,
        success: true,
        timedOut: false,
        duration: 10,
        stdout: COMPLETED_ADJUDICATION,
        stderr: '',
        tokenUsage: { input: 10, output: 10 },
        outputPath: '',
        outputExists: false,
      };
    });

    const launcher = new AgentLauncher(config, tempDir, logger, catalog, {
      now: () => fakeNow,
      sleep: async (ms: number) => {
        recordedSleepMs = ms;
        await new Promise<void>(resolve => {
          gateSleepResolve = () => {
            fakeNow += ms;
            resolve();
          };
        });
      },
      backend: {
        name: 'copilot',
        init: vi.fn().mockResolvedValue(undefined),
        invoke: invokeMock,
      },
    });

    expect(launcher.getRateLimitGate()).toBeInstanceOf(RateLimitGate);

    const inv: AgentInvocation = {
      agent: 'adjudicator',
      contextPath,
      outputPath: '',
      phase: 3,
      workItemId: 'worker-1',
    };

    // Worker 1 hits 429 with "try again in 5 minutes" (300_000ms)
    const first = await launcher.launchAgent(inv);
    expect(first.extensions.failureKind).toBe('rate-limit');
    expect(first.extensions.retryAfterMs).toBe(300_000);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('300000ms'),
      expect.objectContaining({ data: expect.objectContaining({ delayMs: 300_000, consecutiveRateLimits: 1 }) }),
    );

    // Worker 2 attempts to launch — must block on the shared Cadre RateLimitGate!
    const secondPromise = launcher.launchAgent({ ...inv, workItemId: 'worker-2' });
    await vi.waitFor(() => {
      expect(recordedSleepMs).toBe(300_000);
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Release the gate sleep — worker 2 now launches and succeeds
    gateSleepResolve!();
    const second = await secondPromise;
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(second.success).toBe(true);
    expect(second.extensions.queueDelay).toBe(300_000);
    // Success resets consecutive streak
    expect(launcher.getRateLimitGateState().consecutiveHits).toBe(0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('escalates exponential backoff across consecutive hits and resets on success', async () => {
    const { launcher, logger, contextPath, sleepCalls, invokeMock } = await createGateHarness({
      agent: {
        rateLimitBackoff: {
          initialDelayMs: 60_000,
          maxDelayMs: 200_000,
          backoffMultiplier: 2,
          maxRetries: 10,
        },
      },
    });
    const warnSpy = vi.spyOn(logger, 'warn');

    const rateLimitNoHint = {
      agent: 'adjudicator',
      exitCode: 1,
      success: false,
      timedOut: false,
      duration: 5,
      stdout: JSON.stringify({
        type: 'session.error',
        data: { errorType: 'rate_limit', message: 'Too many requests', statusCode: 429 },
      }),
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: false,
      error: 'Exit code: 1',
    };
    const okResult = {
      agent: 'adjudicator',
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 5,
      stdout: COMPLETED_ADJUDICATION,
      stderr: '',
      tokenUsage: { input: 5, output: 5 },
      outputPath: '',
      outputExists: false,
    };

    invokeMock
      .mockResolvedValueOnce(rateLimitNoHint) // hit 1 -> 60s
      .mockResolvedValueOnce(rateLimitNoHint) // waits 60s, hit 2 -> 120s
      .mockResolvedValueOnce(rateLimitNoHint) // waits 120s, hit 3 -> capped at 200s
      .mockResolvedValueOnce(okResult)        // waits 200s, succeeds -> resets streak!
      .mockResolvedValueOnce(rateLimitNoHint) // hit 1 again -> back to 60s
      .mockResolvedValueOnce(okResult);       // waits 60s, succeeds

    const inv: AgentInvocation = {
      agent: 'adjudicator',
      contextPath,
      outputPath: '',
      phase: 3,
      workItemId: 'task-exp',
    };

    for (let i = 0; i < 6; i++) {
      await launcher.launchAgent(inv);
    }

    expect(sleepCalls).toEqual([60_000, 120_000, 200_000, 60_000]);
    const warnMessages = warnSpy.mock.calls.map(c => c[0]);
    expect(warnMessages.some(m => m.includes('60000ms'))).toBe(true);
    expect(warnMessages.some(m => m.includes('120000ms'))).toBe(true);
    expect(warnMessages.some(m => m.includes('200000ms'))).toBe(true);
  });

  it('activates shared gate on transport failure storm and ignores isolated single 503', async () => {
    const { launcher, contextPath, sleepCalls, invokeMock } = await createGateHarness(
      {
        agent: {
          rateLimitBackoff: {
            initialDelayMs: 30_000,
            maxDelayMs: 120_000,
            backoffMultiplier: 2,
            maxRetries: 10,
          },
        },
      },
      { transportStormThreshold: 3 },
    );
    const transportErr = {
      agent: 'adjudicator',
      exitCode: 1,
      success: false,
      timedOut: false,
      duration: 5,
      stdout: JSON.stringify({
        type: 'session.error',
        data: { statusCode: 503, message: 'HTTP/2 GOAWAY connection terminated' },
      }),
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: false,
      error: 'Exit code: 1',
    };
    const okResult = {
      agent: 'adjudicator',
      exitCode: 0,
      success: true,
      timedOut: false,
      duration: 5,
      stdout: COMPLETED_ADJUDICATION,
      stderr: '',
      tokenUsage: { input: 5, output: 5 },
      outputPath: '',
      outputExists: false,
    };

    invokeMock
      .mockResolvedValueOnce(transportErr) // 1/3 - no pause
      .mockResolvedValueOnce(transportErr) // 2/3 - no pause
      .mockResolvedValueOnce(transportErr) // 3/3 - storm trips gate for 30s
      .mockResolvedValueOnce(okResult);    // waits 30s, then succeeds and resets
    const inv: AgentInvocation = {
      agent: 'adjudicator',
      contextPath,
      outputPath: '',
      phase: 3,
      workItemId: 'task-storm',
    };

    await launcher.launchAgent(inv);
    expect(sleepCalls).toEqual([]);
    await launcher.launchAgent(inv);
    expect(sleepCalls).toEqual([]);
    await launcher.launchAgent(inv);
    expect(launcher.getRateLimitGateState().remainingMs).toBe(30_000);
    await launcher.launchAgent(inv);
    expect(sleepCalls).toEqual([30_000]);
    expect(launcher.getRateLimitGateState().consecutiveTransportFailures).toBe(0);
  });

  it('cancels waiting workers immediately when AbortSignal aborts', async () => {
    const { launcher, contextPath, invokeMock } = await createGateHarness();
    const rateLimitErr = {
      agent: 'adjudicator',
      exitCode: 1,
      success: false,
      timedOut: false,
      duration: 5,
      stdout: JSON.stringify({
        type: 'session.error',
        data: { errorType: 'rate_limit', message: 'Rate limited', statusCode: 429 },
      }),
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: false,
      error: 'Exit code: 1',
    };
    invokeMock.mockResolvedValue(rateLimitErr);
    const inv: AgentInvocation = {
      agent: 'adjudicator',
      contextPath,
      outputPath: '',
      phase: 3,
      workItemId: 'task-abort',
    };

    await launcher.launchAgent(inv);
    const controller = new AbortController();
    controller.abort();

    await expect(launcher.launchAgent(inv, controller.signal)).rejects.toThrow(/aborted|cancelled/i);
  });
});

describe('registerAamfAgentBackends', () => {
  it('should not throw when registering', () => {
    return ScenarioPromptCatalog.load().then(catalog => {
      expect(() => registerAamfAgentBackends(catalog)).not.toThrow();
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.doUnmock('@cadre-dev/framework/runtime');
    vi.resetModules();
    const { resetAgentBackendFactories } = await import('@cadre-dev/framework/runtime');
    resetAgentBackendFactories();
    delete process.env.VSCODE_AAMF_TEST;
    delete process.env.ELECTRON_AAMF_TEST;
    delete process.env.TERM_PROGRAM_VERSION;
    delete process.env.ORIGINAL_XDG_CURRENT_DESKTOP;
    delete process.env.AAMF_FAKE_ARGV_PATH;
  });

  it('should invoke the registered copilot backend with json output, effort, and stripped VS Code env', async () => {
    const { resetAgentBackendFactories, createAgentBackend } = await import('@cadre-dev/framework/runtime');
    resetAgentBackendFactories();

    const catalog = await ScenarioPromptCatalog.load();
    registerAamfAgentBackends(catalog);

    const tempDir = await mkdtemp(join(tmpdir(), 'aamf-copilot-backend-'));
    const fakeCli = join(tempDir, 'fake-copilot.mjs');
    const callsLog = join(tempDir, 'calls.jsonl');
    await writeFile(
      fakeCli,
      `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const mode = process.env.AAMF_FAKE_MODE || 'ok';
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {
    CADRE_WORK_ITEM_ID: process.env.CADRE_WORK_ITEM_ID,
    CADRE_WORKTREE_PATH: process.env.CADRE_WORKTREE_PATH,
    CADRE_PHASE: process.env.CADRE_PHASE,
    CADRE_SESSION_ID: process.env.CADRE_SESSION_ID,
    PATH: process.env.PATH,
    VSCODE_AAMF_TEST: process.env.VSCODE_AAMF_TEST,
    ELECTRON_AAMF_TEST: process.env.ELECTRON_AAMF_TEST,
    TERM_PROGRAM_VERSION: process.env.TERM_PROGRAM_VERSION,
    ORIGINAL_XDG_CURRENT_DESKTOP: process.env.ORIGINAL_XDG_CURRENT_DESKTOP,
  },
}) + '\\n');
if (mode === 'cli-error') {
  process.stderr.write('unknown option --bogus');
  process.exit(0);
}
if (mode === 'crash') {
  process.stderr.write('agent process crashed');
  process.exit(2);
}
if (mode === 'minimal') {
  process.stdout.write('minimal invocation');
  process.exit(0);
}
process.stdout.write('{"type":"result","data":{"exitCode":0}}\\n');
`,
      'utf-8',
    );
    await chmod(fakeCli, 0o755);

    process.env.VSCODE_AAMF_TEST = 'present';
    process.env.ELECTRON_AAMF_TEST = 'present';
    process.env.TERM_PROGRAM_VERSION = '1.0.0';
    process.env.ORIGINAL_XDG_CURRENT_DESKTOP = 'vscode';

    const config = createMockConfig({
      agent: {
        model: 'gpt-6.2-astra',
        runtime: 'copilot',
        cliCommand: fakeCli,
        timeout: 300_000,
        effort: 'max',
        context: 'long_context',
      },
      environment: { extraPath: ['/opt/copilot/bin'] },
    });

    const backendLogger = {
      info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
    };
    const backend = createAgentBackend(
      buildBackendRuntimeConfig(config),
      backendLogger,
    );
    await backend.init();

    const contextPath = join(tempDir, 'context.json');
    const outputPath = join(tempDir, 'output.json');
    await writeFile(contextPath, JSON.stringify({ outputPath }), 'utf-8');
    await writeFile(outputPath, '{}', 'utf-8');

    try {
      process.env.AAMF_FAKE_MODE = 'ok';
      const overrideResult = await backend.invoke({
        agent: 'code-migrator',
        workItemId: 'task-187-0',
        phase: 5,
        contextPath,
        outputPath,
        modelOverride: 'gpt-6.2-sol',
        mcpServers: {
          'aamf-kb': { type: 'http', url: 'http://localhost:3000/mcp' },
        },
      }, tempDir);

      const defaultResult = await backend.invoke({
        agent: 'code-migrator',
        workItemId: 'task-default-model',
        phase: 4,
        contextPath,
        outputPath,
      }, tempDir);

      process.env.AAMF_FAKE_MODE = 'cli-error';
      const invocationErrorResult = await backend.invoke({
        agent: 'code-migrator',
        workItemId: 'task-cli-error',
        phase: 4,
        contextPath,
        outputPath: join(tempDir, 'missing-output.json'),
        sessionId: 'session-123',
      }, tempDir);

      process.env.AAMF_FAKE_MODE = 'crash';
      const nonzeroResult = await backend.invoke({
        agent: 'code-migrator',
        workItemId: 'task-process-error',
        phase: 4,
        contextPath,
        outputPath,
      }, tempDir);

      const missingCliBackend = createAgentBackend({
        agent: { backend: 'copilot', copilot: { cliCommand: join(tempDir, 'no-such-copilot') } },
        environment: { extraPath: [] },
      }, backendLogger);
      const spawnErrorResult = await missingCliBackend.invoke({
        agent: 'code-migrator',
        workItemId: 'task-spawn-error',
        phase: 4,
        contextPath,
        outputPath,
      }, tempDir);

      process.env.AAMF_FAKE_MODE = 'minimal';
      const minimalBackend = createAgentBackend({
        agent: { backend: 'copilot', copilot: { cliCommand: fakeCli } },
        environment: {},
      } as any, backendLogger);
      await minimalBackend.init();
      const minimalResult = await minimalBackend.invoke({
        agent: 'idiomatic-reviewer',
        workItemId: 'task-minimal',
        phase: 7,
        contextPath,
        outputPath: join(tempDir, 'minimal-missing-output.json'),
      }, tempDir);

      const calls = (await readFile(callsLog, 'utf-8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { argv: string[]; cwd: string; env: Record<string, string | undefined> });

      expect(calls).toHaveLength(5);
      expect(overrideResult).toMatchObject({ success: true, outputExists: true });
      expect(defaultResult.success).toBe(true);
      expect(invocationErrorResult).toMatchObject({
        success: false,
        exitCode: 0,
        timedOut: false,
        outputExists: false,
        error: 'unknown option --bogus',
      });
      expect(nonzeroResult).toMatchObject({
        success: false,
        exitCode: 2,
        error: 'agent process crashed',
      });
      expect(spawnErrorResult.success).toBe(false);
      expect(spawnErrorResult.stderr).toMatch(/ENOENT/);
      expect(minimalResult).toMatchObject({ success: true, outputExists: false });
      expect(backendLogger.debug).toHaveBeenCalledWith(
        `CopilotBackend initialized (cli: ${fakeCli})`,
      );
      expect(backendLogger.error).toHaveBeenCalledTimes(3);

      const args = calls[0]!.argv;
      const env = calls[0]!.env;
      expect(args).toEqual(expect.arrayContaining([
        '--no-ask-user',
        '--no-custom-instructions',
        '--disable-builtin-mcps',
        '--output-format', 'json',
        '--allow-all-tools',
        '--allow-all-paths',
        '--excluded-tools=task,list_agents,read_agent,write_agent,web_fetch,web_search',
        '--model', 'gpt-6.2-sol',
        '--effort', 'max',
        '--context', 'long_context',
      ]));
      expect(args).not.toContain('--agent');
      expect(args).not.toContain('--available-tools');
      const prompt = args[args.indexOf('-p') + 1];
      expect(prompt).toContain('# AAMF Scenario Contract');
      expect(prompt).toContain('# Code Migrator');
      expect(prompt).toContain(`Execute the AAMF scenario "code-migrator"`);
      expect(prompt).toContain(contextPath);
      expect(prompt).toContain(`Expected output: ${outputPath}`);
      expect(args).toContain('--additional-mcp-config');
      expect(args).toContain(JSON.stringify({
        mcpServers: {
          'aamf-kb': { type: 'http', url: 'http://localhost:3000/mcp' },
        },
      }));

      expect(env.CADRE_WORK_ITEM_ID).toBe('task-187-0');
      expect(env.CADRE_WORKTREE_PATH).toBe(tempDir);
      expect(env.CADRE_PHASE).toBe('5');
      expect(env.PATH?.startsWith('/opt/copilot/bin:')).toBe(true);
      expect(env.VSCODE_AAMF_TEST).toBeUndefined();
      expect(env.ELECTRON_AAMF_TEST).toBeUndefined();
      expect(env.TERM_PROGRAM_VERSION).toBeUndefined();
      expect(env.ORIGINAL_XDG_CURRENT_DESKTOP).toBeUndefined();

      expect(calls[1]!.argv).toEqual(expect.arrayContaining(['--model', 'gpt-6.2-astra']));
      expect(calls[2]!.env.CADRE_SESSION_ID).toBe('session-123');

      const expectedMinimalExcluded = getCopilotExcludedTools(AGENT_REGISTRY.adjudicator.capabilities);
      const minimalArgs = calls[4]!.argv;
      expect(minimalArgs).toEqual(expect.arrayContaining([
        '--no-ask-user',
        '--no-custom-instructions',
        '--output-format', 'json',
        `--excluded-tools=${expectedMinimalExcluded.join(',')}`,
        '--deny-tool=write',
        '--deny-tool=shell',
      ]));
      expect(expectedMinimalExcluded).not.toContain('shell');
      expect(expectedMinimalExcluded).not.toContain('shell_session');
      expect(minimalArgs).not.toContain('--agent');
      expect(minimalArgs).not.toContain('--allow-all-tools');
      expect(minimalArgs).not.toContain('--allow-all-paths');
      expect(minimalArgs).not.toContain('--model');
      expect(minimalArgs).not.toContain('--effort');
      expect(minimalArgs).not.toContain('--context');
      expect(minimalArgs).not.toContain('--additional-mcp-config');
    } finally {
      delete process.env.AAMF_FAKE_MODE;
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('maps Copilot CLI tool exclusions to supported built-in tool names across models and platforms', () => {
    const readOnlyCaps = AGENT_REGISTRY.adjudicator.capabilities;

    const gpt62Unix = getCopilotExcludedTools(readOnlyCaps, { model: 'gpt-6.2-sol', platform: 'darwin' });
    expect(gpt62Unix).toEqual([
      'task', 'list_agents', 'read_agent', 'write_agent',
      'web_fetch', 'web_search',
      'apply_patch',
      'bash', 'read_bash', 'stop_bash', 'list_bash',
    ]);
    expect(gpt62Unix).not.toContain('create');
    expect(gpt62Unix).not.toContain('edit');
    expect(gpt62Unix).not.toContain('shell');
    expect(gpt62Unix).not.toContain('shell_session');
    expect(gpt62Unix).not.toContain('write_bash');

    const gpt62AstraUnix = getCopilotExcludedTools(readOnlyCaps, { model: 'gpt-6.2-astra', platform: 'linux' });
    expect(gpt62AstraUnix).toContain('apply_patch');
    expect(gpt62AstraUnix).toContain('web_fetch');
    expect(gpt62AstraUnix).toContain('web_search');
    expect(gpt62AstraUnix).not.toContain('create');
    expect(gpt62AstraUnix).not.toContain('edit');

    const claudeWin = getCopilotExcludedTools(readOnlyCaps, { model: 'claude-sonnet-5.5', platform: 'win32' });
    expect(claudeWin).toEqual([
      'task', 'list_agents', 'read_agent', 'write_agent',
      'web_fetch', 'web_search',
      'create', 'edit',
      'powershell', 'read_powershell', 'stop_powershell', 'list_powershell',
    ]);
    expect(claudeWin).not.toContain('apply_patch');
    expect(claudeWin).not.toContain('bash');
    expect(claudeWin).not.toContain('write_powershell');

    const fullCaps = getCopilotExcludedTools(AGENT_REGISTRY['code-migrator'].capabilities, { model: 'claude-sonnet-5.5', platform: 'linux' });
    expect(fullCaps).toEqual(['task', 'list_agents', 'read_agent', 'write_agent', 'web_fetch', 'web_search']);

    const unknownModel = getCopilotExcludedTools(readOnlyCaps, { platform: 'linux' });
    expect(unknownModel).toEqual(expect.arrayContaining(['web_fetch', 'web_search', 'apply_patch', 'create', 'edit', 'bash']));
    expect(unknownModel).not.toContain('shell');
    expect(unknownModel).not.toContain('shell_session');

    const noSearchGpt = getCopilotExcludedTools(['read'], { model: 'gpt-6.2-sol', platform: 'linux' });
    expect(noSearchGpt).toContain('glob');
    expect(noSearchGpt).toContain('rg');
    expect(noSearchGpt).not.toContain('grep');

    const noSearchClaude = getCopilotExcludedTools(['read'], { model: 'claude-haiku-5.5', platform: 'linux' });
    expect(noSearchClaude).toContain('glob');
    expect(noSearchClaude).toContain('grep');
    expect(noSearchClaude).not.toContain('rg');
  });

  it('scopes Phase 4 Lore MCP servers to the 4 slim tools while keeping full Lore tools for non-Phase-4 invocations', async () => {
    expect(isPhase4SlimLoreInvocation('code-migrator', 4)).toBe(true);
    expect(isPhase4SlimLoreInvocation('parity-verifier', 4)).toBe(true);
    expect(isPhase4SlimLoreInvocation('parity-failure-resolver', 4)).toBe(true);
    expect(isPhase4SlimLoreInvocation('test-writer', 4)).toBe(true);
    expect(isPhase4SlimLoreInvocation('code-migrator', 5)).toBe(false);
    expect(isPhase4SlimLoreInvocation('test-writer', 6)).toBe(false);
    expect(isPhase4SlimLoreInvocation('migration-planner', 3)).toBe(false);
    expect(isPhase4SlimLoreInvocation('final-parity-checker', 5)).toBe(false);

    const servers = {
      'aamf-kb': { type: 'http', url: 'http://localhost:3000/mcp' },
      'aamf-kb-target': { type: 'http', url: 'http://localhost:3001/mcp' },
    };
    const slimMigratorServers = getAuthorizedMcpServers(
      AGENT_REGISTRY['code-migrator'].capabilities,
      servers,
      { allowedLoreTools: PHASE4_SLIM_LORE_TOOLS },
    );
    expect(slimMigratorServers).toEqual({
      'aamf-kb': { type: 'http', url: 'http://localhost:3000/mcp', tools: [...PHASE4_SLIM_LORE_TOOLS] },
      'aamf-kb-target': { type: 'http', url: 'http://localhost:3001/mcp', tools: [...PHASE4_SLIM_LORE_TOOLS] },
    });

    const slimTestWriterServers = getAuthorizedMcpServers(
      AGENT_REGISTRY['test-writer'].capabilities,
      servers,
      { allowedLoreTools: PHASE4_SLIM_LORE_TOOLS },
    );
    expect(slimTestWriterServers).toEqual({
      'aamf-kb-target': { type: 'http', url: 'http://localhost:3001/mcp', tools: [...PHASE4_SLIM_LORE_TOOLS] },
    });

    // End-to-end Copilot CLI arg verification: Phase 4 gets tools allowlist; Phase 3 keeps full tools
    const { resetAgentBackendFactories, createAgentBackend } = await import('@cadre-dev/framework/runtime');
    resetAgentBackendFactories();
    const catalog = await ScenarioPromptCatalog.load();
    registerAamfAgentBackends(catalog);

    const tempDir = await mkdtemp(join(tmpdir(), 'aamf-slim-mcp-'));
    const fakeCli = join(tempDir, 'fake-copilot.mjs');
    const callsLog = join(tempDir, 'calls.jsonl');
    await writeFile(
      fakeCli,
      `#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write('{"type":"result","data":{"exitCode":0}}\\n');
`,
      'utf-8',
    );
    await chmod(fakeCli, 0o755);

    const backendLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const backend = createAgentBackend(
      buildBackendRuntimeConfig(createMockConfig({
        agent: { runtime: 'copilot', cliCommand: fakeCli, timeout: 60_000 },
      })),
      backendLogger,
    );
    await backend.init();
    const contextPath = join(tempDir, 'context.json');
    const outputPath = join(tempDir, 'out');
    await writeFile(contextPath, JSON.stringify({ outputPath }));

    try {
      await backend.invoke({
        agent: 'code-migrator',
        workItemId: 'task-p4',
        phase: 4,
        contextPath,
        outputPath,
        mcpServers: servers,
      }, tempDir);

      await backend.invoke({
        agent: 'test-writer',
        workItemId: 'task-p4-tw',
        phase: 4,
        contextPath,
        outputPath,
        mcpServers: servers,
      }, tempDir);

      await backend.invoke({
        agent: 'migration-planner',
        workItemId: 'plan',
        phase: 3,
        contextPath,
        outputPath,
        mcpServers: servers,
      }, tempDir);

      const calls = (await readFile(callsLog, 'utf-8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as string[]);

      const collectMcpConfigs = (argv: string[]) => {
        const result: Record<string, Record<string, unknown>> = {};
        for (let i = 0; i < argv.length; i++) {
          if (argv[i] === '--additional-mcp-config' && argv[i + 1]) {
            const parsed = JSON.parse(argv[i + 1]!) as { mcpServers: Record<string, Record<string, unknown>> };
            Object.assign(result, parsed.mcpServers);
          }
        }
        return result;
      };

      expect(collectMcpConfigs(calls[0]!)).toEqual({
        'aamf-kb': { type: 'http', url: 'http://localhost:3000/mcp', tools: [...PHASE4_SLIM_LORE_TOOLS] },
        'aamf-kb-target': { type: 'http', url: 'http://localhost:3001/mcp', tools: [...PHASE4_SLIM_LORE_TOOLS] },
      });
      expect(collectMcpConfigs(calls[1]!)).toEqual({
        'aamf-kb-target': { type: 'http', url: 'http://localhost:3001/mcp', tools: [...PHASE4_SLIM_LORE_TOOLS] },
      });
      expect(collectMcpConfigs(calls[2]!)).toEqual({
        'aamf-kb': { type: 'http', url: 'http://localhost:3000/mcp' },
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('should invoke a fake Claude CLI with separated prompts, strict tools and MCP, model override, and JSON usage', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'aamf-claude-backend-'));
    const fakeCli = join(tempDir, 'fake-claude.cjs');
    await writeFile(fakeCli, [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "fs.writeFileSync(process.env.AAMF_FAKE_ARGV_PATH, JSON.stringify(process.argv.slice(2)));",
      'process.stdout.write(JSON.stringify({',
      "  type: 'result', subtype: 'success', is_error: false,",
      "  result: '```aamf-json\\n{\"status\":\"completed\",\"outputFiles\":[]}\\n```',",
      '  usage: { input_tokens: 321, output_tokens: 45, cache_read_input_tokens: 12 }',
      '}));',
    ].join('\n'));
    await chmod(fakeCli, 0o755);

    const { resetAgentBackendFactories, createAgentBackend } = await import('@cadre-dev/framework/runtime');
    resetAgentBackendFactories();
    const {
      buildBackendRuntimeConfig: freshBuildBackendRuntimeConfig,
      registerAamfAgentBackends: freshRegisterAamfAgentBackends,
    } = await import('../../src/core/agent-launcher.js');
    const catalog = await ScenarioPromptCatalog.load();
    freshRegisterAamfAgentBackends(catalog);

    const backendLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const config = createMockConfig({
      agent: { model: 'claude-default', runtime: 'claude-code', cliCommand: fakeCli, timeout: 300_000 },
    });
    const backend = createAgentBackend(freshBuildBackendRuntimeConfig(config), backendLogger);
    await backend.init();

    const contextPath = join(tempDir, 'context.json');
    const outputPath = join(tempDir, 'target');
    await writeFile(contextPath, JSON.stringify({ outputPath }));
    const codeArgsPath = join(tempDir, 'code-args.json');
    process.env.AAMF_FAKE_ARGV_PATH = codeArgsPath;

    const codeResult = await backend.invoke({
      agent: 'code-migrator',
      workItemId: 'task-claude',
      phase: 4,
      contextPath,
      outputPath,
      modelOverride: 'claude-override',
      mcpServers: {
        'aamf-kb': { type: 'http', url: 'http://localhost:3000/mcp' },
        'aamf-kb-target': { type: 'http', url: 'http://localhost:3001/mcp' },
        unrelated: { type: 'http', url: 'http://localhost:9999/mcp' },
      },
    }, tempDir);
    const codeArgs = JSON.parse(await readFile(codeArgsPath, 'utf-8')) as string[];

    expect(codeArgs).not.toContain('--agent');
    expect(codeArgs).not.toContain('--system-prompt');
    expect(codeArgs).not.toContain('--bare');
    expect(codeArgs).not.toContain('--append-system-prompt-file');
    const dynamicRequest = codeArgs[codeArgs.indexOf('-p') + 1]!;
    const stableInstructions = codeArgs[codeArgs.indexOf('--append-system-prompt') + 1]!;
    expect(dynamicRequest).toContain(`Execute the AAMF scenario "code-migrator"`);
    expect(dynamicRequest).toContain(contextPath);
    expect(dynamicRequest).toContain('Phase: 4');
    expect(dynamicRequest).toContain('Work item: task-claude');
    expect(dynamicRequest).not.toContain('# Code Migrator');
    expect(stableInstructions).toContain('# AAMF Scenario Contract');
    expect(stableInstructions).toContain('# Code Migrator');
    expect(codeArgs[codeArgs.indexOf('--tools') + 1]).toBe('Read,Glob,Grep,Edit,Write,Bash');
    expect(codeArgs[codeArgs.indexOf('--allowedTools') + 1]).toContain('mcp__aamf-kb__*');
    expect(codeArgs[codeArgs.indexOf('--allowedTools') + 1]).toContain('mcp__aamf-kb-target__*');
    const codeDisallowed = codeArgs[codeArgs.indexOf('--disallowedTools') + 1]!.split(',');
    expect(codeDisallowed).toEqual([
      'Task', 'TaskOutput', 'Agent',
      ...PHASE4_EXCLUDED_LORE_TOOLS.map(tool => `mcp__aamf-kb__${tool}`),
      ...PHASE4_EXCLUDED_LORE_TOOLS.map(tool => `mcp__aamf-kb-target__${tool}`),
    ]);
    expect(codeArgs).toContain('--strict-mcp-config');
    expect(codeArgs).toEqual(expect.arrayContaining(['--model', 'claude-override']));
    const mcpConfig = JSON.parse(codeArgs[codeArgs.indexOf('--mcp-config') + 1]!) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(mcpConfig.mcpServers)).toEqual(['aamf-kb', 'aamf-kb-target']);
    expect(codeResult.tokenUsage).toEqual({
      input: 333,
      output: 45,
      cachedInput: 12,
      model: 'claude-override',
      status: 'complete',
    });
    expect(codeResult.rawStdout).toContain('"result"');

    const readArgsPath = join(tempDir, 'read-args.json');
    process.env.AAMF_FAKE_ARGV_PATH = readArgsPath;
    await backend.invoke({
      agent: 'idiomatic-reviewer',
      workItemId: 'review',
      phase: 7,
      contextPath,
      outputPath,
      mcpServers: {
        'aamf-kb': { type: 'http', url: 'http://localhost:3000/mcp' },
        'aamf-kb-target': { type: 'http', url: 'http://localhost:3001/mcp' },
      },
    }, tempDir);
    const readArgs = JSON.parse(await readFile(readArgsPath, 'utf-8')) as string[];
    expect(readArgs[readArgs.indexOf('--tools') + 1]).toBe('Read,Glob,Grep');
    expect(readArgs[readArgs.indexOf('--allowedTools') + 1]).toBe('Read,Glob,Grep,mcp__aamf-kb-target__*');
    const readMcpConfig = JSON.parse(readArgs[readArgs.indexOf('--mcp-config') + 1]!) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(readMcpConfig.mcpServers)).toEqual(['aamf-kb-target']);
    expect(readArgs).toEqual(expect.arrayContaining(['--model', 'claude-default']));
  });
});

describe('buildBackendRuntimeConfig Copilot option passthrough', () => {
  it('should include effort and context in copilot config when set', () => {
    const config = createMockConfig({
      agent: {
        runtime: 'copilot',
        timeout: 300_000,
        effort: 'max',
        context: 'long_context',
      },
    });
    const rtConfig = buildBackendRuntimeConfig(config);
    expect((rtConfig.agent.copilot as any)?.effort).toBe('max');
    expect((rtConfig.agent.copilot as any)?.context).toBe('long_context');
  });

  it('should not include effort or context when not set', () => {
    const config = createMockConfig({
      agent: { runtime: 'copilot', timeout: 300_000 },
    });
    const rtConfig = buildBackendRuntimeConfig(config);
    expect((rtConfig.agent.copilot as any)?.effort).toBeUndefined();
    expect((rtConfig.agent.copilot as any)?.context).toBeUndefined();
  });
});

describe('AgentLauncher output file detection edge cases', () => {
  it('detects project-relative targetFiles without doubling outputPath and detects deleted files', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'aamf-launcher-outputs-'));
    const targetDir = join(tempDir, 'target');
    const pkgPath = join(targetDir, 'package.json');
    const stubPath = join(targetDir, 'stub.ts');
    const contextPath = join(tempDir, 'context.json');
    const fakeCli = join(tempDir, 'fake-claude.cjs');
    await mkdir(targetDir, { recursive: true });
    await writeFile(pkgPath, '{"name":"demo"}\n');
    await writeFile(stubPath, '// leftover stub\n');
    await writeFile(contextPath, JSON.stringify({
      agent: 'code-migrator',
      outputPath: targetDir,
      config: { target: { outputPath: targetDir } },
      payload: { targetFiles: ['target/package.json', 'target/stub.ts'] },
    }));
    await writeFile(fakeCli, [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(pkgPath)}, '{"name":"demo","type":"module"}\\n');`,
      `fs.unlinkSync(${JSON.stringify(stubPath)});`,
      'process.stdout.write(JSON.stringify({',
      "  type: 'result', subtype: 'success', is_error: false,",
      "  result: '```aamf-json\\n{\"status\":\"completed\",\"outputFiles\":[\"target/package.json\"]}\\n```',",
      '  usage: { input_tokens: 10, output_tokens: 5 }',
      '}));',
    ].join('\n'));
    await chmod(fakeCli, 0o755);

    const catalog = await ScenarioPromptCatalog.load();
    const config = createMockConfig({
      target: { language: 'typescript', outputPath: targetDir },
      agent: { runtime: 'claude-code', cliCommand: fakeCli, timeout: 30_000 },
    });
    const launcher = new AgentLauncher(config, tempDir, createSilentLogger(tempDir), catalog);
    await launcher.init();

    const result = await launcher.launchAgent({
      agent: 'code-migrator',
      workItemId: 'fix-1-0',
      phase: 5,
      contextPath,
      outputPath: targetDir,
    });

    expect(result.success).toBe(true);
    expect(result.extensions.outputFiles).toEqual([pkgPath, stubPath].sort());
  });

  it('forwards per-invocation effortOverride as --effort to Copilot CLI', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'aamf-effort-override-'));
    try {
      const targetDir = join(tmpDir, 'target-effort');
      const contextPath = join(tmpDir, 'context-effort.json');
      const argsCapturePath = join(tmpDir, 'captured-args.json');
      const fakeCopilot = join(tmpDir, 'fake-copilot.cjs');
      await mkdir(targetDir, { recursive: true });
      const targetFile = join(targetDir, 'out.rs');
      await writeFile(contextPath, JSON.stringify({
        agent: 'code-migrator',
        outputPath: targetDir,
        config: { target: { outputPath: targetDir } },
        payload: { targetFiles: [targetFile] },
      }));
      const responseContent = '```aamf-json\n' + JSON.stringify({ status: 'completed', outputFiles: [targetFile] }) + '\n```';
      await writeFile(fakeCopilot, [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(argsCapturePath)}, JSON.stringify(process.argv.slice(2)));`,
        `fs.writeFileSync(${JSON.stringify(targetFile)}, 'pub fn ok() -> u32 { 1 }\\n');`,
        `process.stdout.write(JSON.stringify({ type: 'assistant.message', data: { content: ${JSON.stringify(responseContent)} } }) + '\\n');`,
        `process.stdout.write(JSON.stringify({ type: 'result', exitCode: 0, usage: { inputTokens: 10, outputTokens: 5 } }) + '\\n');`,
      ].join('\n'));
      await chmod(fakeCopilot, 0o755);

      const catalog = await ScenarioPromptCatalog.load();
      const config = createMockConfig({
        target: { language: 'rust', outputPath: targetDir },
        agent: { runtime: 'copilot', cliCommand: fakeCopilot, effort: 'medium', timeout: 30_000 },
      });
      const launcher = new AgentLauncher(config, tmpDir, createSilentLogger(tmpDir), catalog);
      await launcher.init();

      const result = await launcher.launchAgent({
        agent: 'code-migrator',
        workItemId: 'task-1',
        phase: 4,
        contextPath,
        outputPath: targetDir,
        effortOverride: 'low',
      });

      expect(result.success).toBe(true);
      const capturedArgs = JSON.parse(await readFile(argsCapturePath, 'utf-8')) as string[];
      const effortIdx = capturedArgs.indexOf('--effort');
      expect(effortIdx).toBeGreaterThanOrEqual(0);
      expect(capturedArgs[effortIdx + 1]).toBe('low');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('allows test-writer to complete cleanly with empty outputFiles when no new test file is needed', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'aamf-test-writer-noop-'));
    try {
      const targetDir = join(tmpDir, 'target');
      const contextPath = join(tmpDir, 'context-tw.json');
      const fakeCopilot = join(tmpDir, 'fake-copilot-tw.cjs');
      await mkdir(targetDir, { recursive: true });
      await writeFile(contextPath, JSON.stringify({
        agent: 'test-writer',
        outputPath: targetDir,
        config: { target: { outputPath: targetDir } },
        payload: { targetFiles: [join(targetDir, 'src/types.rs')] },
      }));
      const responseContent = '```aamf-json\n' + JSON.stringify({
        status: 'completed',
        taskId: 'task-15-0',
        outputFiles: [],
      }) + '\n```';
      await writeFile(fakeCopilot, [
        '#!/usr/bin/env node',
        `process.stdout.write(JSON.stringify({ type: 'assistant.message', data: { content: ${JSON.stringify(responseContent)} } }) + '\\n');`,
        `process.stdout.write(JSON.stringify({ type: 'result', exitCode: 0, usage: { inputTokens: 10, outputTokens: 5 } }) + '\\n');`,
      ].join('\n'));
      await chmod(fakeCopilot, 0o755);

      const catalog = await ScenarioPromptCatalog.load();
      const config = createMockConfig({
        target: { language: 'rust', outputPath: targetDir },
        agent: { runtime: 'copilot', cliCommand: fakeCopilot, timeout: 30_000 },
      });
      const launcher = new AgentLauncher(config, tmpDir, createSilentLogger(tmpDir), catalog);
      await launcher.init();

      const result = await launcher.launchAgent({
        agent: 'test-writer',
        workItemId: 'task-15-0',
        phase: 4,
        contextPath,
        outputPath: targetDir,
      });

      expect(result.success).toBe(true);
      expect(result.extensions.outputFiles).toEqual([]);
      expect(result.extensions.failureKind).toBeUndefined();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
