import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  CopilotBackend,
  createAgentBackend,
  resetAgentBackendFactories,
} from '@cadre-dev/framework/runtime';
import { AgentLauncher, parseCopilotJsonl } from '../../src/core/agent-launcher.js';
import { AamfCopilotBackend } from '../../src/core/copilot-backend.js';
import { ScenarioPromptCatalog } from '../../src/agents/prompt-catalog.js';
import { parseAamfOutput, AamfOutputBase } from '../../src/agents/agent-output-schemas.js';
import { RetryExecutor } from '../../src/execution/retry.js';
import { launchAgentWithEvents } from '../../src/flow/steps/model-routing.js';
import { createMockConfig, createSilentLogger } from '../helpers/mocks.js';

describe('Cadre 0.5.0 ↔ AAMF integration contracts', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    resetAgentBackendFactories();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates real Copilot CLI 1.0.x message_delta + message pairs and extracts tool.execution_* events', () => {
    const aamfBlock = '```aamf-json\n{"status":"completed","outputFiles":[]}\n```';
    const jsonl = [
      JSON.stringify({ type: 'session.model_change', data: { newModel: 'gpt-6.1-sol' } }),
      JSON.stringify({ type: 'tool.execution_start', data: { toolCallId: 'call_1', toolName: 'view' } }),
      JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: 'call_1', success: true } }),
      JSON.stringify({ type: 'assistant.message_delta', data: { messageId: 'msg-1', deltaContent: aamfBlock } }),
      JSON.stringify({ type: 'assistant.message', data: { messageId: 'msg-1', content: aamfBlock, outputTokens: 20 } }),
      JSON.stringify({
        type: 'session.usage_checkpoint',
        data: {
          totalPremiumRequests: 1,
          promptCacheBreakState: [{ conversation: 'main', models: { 'gpt-6.1-sol': { prompt_tokens: 10254, cache_read: 10166, cache_write: 85 } } }],
        },
      }),
      JSON.stringify({ type: 'result', exitCode: 0, usage: { premiumRequests: 1, totalApiDurationMs: 3747, sessionDurationMs: 6500 } }),
    ].join('\n');

    const parsed = parseCopilotJsonl(jsonl);
    expect(parsed.textContent).toBe(aamfBlock);
    expect(parseAamfOutput(parsed.textContent, AamfOutputBase).parsed).toBe(true);
    expect(parsed.toolCalls).toEqual([
      { name: 'view', status: 'called' },
      { name: 'view', status: 'completed' },
    ]);
    expect(parsed.resultSummary?.tokenUsage).toEqual({
      input: 10254,
      output: 20,
      cachedInput: 10166,
      cacheWriteInput: 85,
    });
  });

  it('reads full cumulative tokens from --usage-output-file in AamfCopilotBackend', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aamf-usage-contract-'));
    tempDirs.push(dir);
    const fakeCli = join(dir, 'fake-copilot.mjs');
    const contextPath = join(dir, 'context.json');
    const outputPath = join(dir, 'output.json');
    await writeFile(contextPath, '{}', 'utf-8');
    await writeFile(outputPath, '{}', 'utf-8');

    // Fake CLI that writes the exact Copilot CLI 1.0.119-4 --usage-output-file JSON format
    await writeFile(
      fakeCli,
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const idx = args.indexOf('--usage-output-file');
if (idx >= 0 && args[idx + 1]) {
  writeFileSync(args[idx + 1], JSON.stringify({
    totalPremiumRequestCost: 1,
    currentModel: 'gpt-6.1-sol',
    modelMetrics: {
      'gpt-6.1-sol': {
        requests: { count: 2, cost: 1 },
        usage: { inputTokens: 20398, outputTokens: 44, cacheReadTokens: 17336, cacheWriteTokens: 3056, reasoningTokens: 0 },
      },
    },
  }));
}
const block = '\`\`\`aamf-json\\n{"status":"completed","outputFiles":[]}\\n\`\`\`';
console.log(JSON.stringify({ type: 'assistant.message_delta', data: { messageId: 'm1', deltaContent: block } }));
console.log(JSON.stringify({ type: 'assistant.message', data: { messageId: 'm1', content: block, outputTokens: 44 } }));
console.log(JSON.stringify({ type: 'result', exitCode: 0, usage: { premiumRequests: 1 } }));
`,
      { mode: 0o755 },
    );

    const catalog = await ScenarioPromptCatalog.load();
    const backend = new AamfCopilotBackend(
      {
        agent: {
          backend: 'copilot',
          model: 'gpt-6.1-sol',
          timeout: 15_000,
          copilot: { cliCommand: fakeCli, allowAllTools: true, allowAllPaths: true },
        },
        environment: { extraPath: [] },
      },
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      catalog,
    );

    const res = await backend.invoke(
      { agent: 'code-migrator', workItemId: 't1', phase: 4, contextPath, outputPath },
      dir,
    );
    expect(res.success).toBe(true);
    expect(res.premiumRequests).toBe(1);
    expect(res.tokenUsage).toEqual({
      input: 20398,
      output: 44,
      cachedInput: 17336,
      cacheWriteInput: 3056,
      model: 'gpt-6.1-sol',
      status: 'complete',
    });
  });

  it('constructing AAMF AgentLauncher injects its backend without mutating Cadre global factories', async () => {
    resetAgentBackendFactories();
    const dir = await mkdtemp(join(tmpdir(), 'aamf-di-contract-'));
    tempDirs.push(dir);
    const config = createMockConfig({ source: { path: dir }, target: { outputPath: join(dir, 'out') } });
    const logger = createSilentLogger(dir);
    const catalog = await ScenarioPromptCatalog.load();

    new AgentLauncher(config, dir, logger, catalog);

    const builtIn = createAgentBackend(
      { agent: { backend: 'copilot' }, environment: { extraPath: [] } },
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );
    expect(builtIn).toBeInstanceOf(CopilotBackend);
  });

  it('per-invocation abort in launchAgentWithEvents does not trigger run-global terminateActiveProcesses', async () => {
    const runController = new AbortController();
    const invocationController = new AbortController();
    const terminateActiveProcesses = vi.fn();

    const ctx = {
      signal: runController.signal,
      logger: { event: vi.fn() },
      terminateActiveProcesses,
      launcher: {
        launchAgent: vi.fn((_inv: unknown, signal?: AbortSignal) => new Promise((_res, rej) => {
          signal?.addEventListener('abort', () => rej(new Error('invocation aborted')), { once: true });
        })),
      },
    } as never;

    const promise = launchAgentWithEvents(
      ctx,
      { agent: 'code-migrator', workItemId: 't1', contextPath: 'unused', outputPath: 'unused', phase: 4 },
      invocationController.signal,
    );
    invocationController.abort();

    await expect(promise).rejects.toThrow('invocation aborted');
    expect(terminateActiveProcesses).not.toHaveBeenCalled();
  });

  it('RetryExecutor does not launch work when AbortSignal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const launcher = vi.fn();
    const retry = new RetryExecutor(launcher, { info: vi.fn(), warn: vi.fn(), error: vi.fn() });

    await expect(
      retry.executeWithRetry(
        { agent: 'code-migrator', workItemId: 't1', contextPath: 'unused', outputPath: 'unused', phase: 4 },
        { maxAttempts: 3, initialDelayMs: 0, signal: controller.signal },
      ),
    ).rejects.toThrow(/cancelled/i);
    expect(launcher).not.toHaveBeenCalled();
  });
});
