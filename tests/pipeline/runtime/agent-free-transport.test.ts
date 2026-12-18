import { createMemoryMigrationHarness } from '../../helpers/memory-migration-harness.js';
import { step } from '@cadre-dev/framework/flow';
import { expect, it } from 'vitest';
import { ClaudeCodeBackendAdapter } from '../../../src/agents/index.js';
import { createDefaultMigrationFlow, DEFAULT_FLOW_ID, STAGE_NODE_IDS, type PipelineRecipe } from '../../../src/pipeline/flow.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { barrier, processResult } from '../../helpers/scripted-migration-io.js';
import { createMigrationFixture } from '../../helpers/migration-fixture.js';

it('feeds recorded-format Claude envelopes through real dispatch, retry, usage and proposal validation', async () => {
  const h = await createMemoryMigrationHarness(createMigrationFixture);
  let calls = 0;
  try {
    const run = h.runtime({
      backend: new ClaudeCodeBackendAdapter(),
      sandbox: {
        confined: true,
        async exec(request) {
          if (request.profile === 'offline-verify') return h.script.sandbox.exec(request);
          expect(request.command).toBe('claude');
          expect(request.args).toEqual(expect.arrayContaining(['--output-format', 'json', '--strict-mcp-config']));
          expect(request.writableRoots).toEqual([]);
          if (++calls === 1) return processResult(JSON.stringify({
            type: 'result', is_error: true, result: '503 connection reset', usage: { input_tokens: 80, output_tokens: 20 },
          }), 1);
          const output = {
            status: 'completed', summary: 'Synthetic recorded-format plan', patterns: 'Translate increment.',
            units: [{ id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: ['increment.py'], dependsOn: [] }],
          };
          return processResult(JSON.stringify({
            type: 'result', is_error: false, result: `\`\`\`aamf-json\n${JSON.stringify(output)}\n\`\`\``,
            usage: { input_tokens: 200, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, output_tokens: 10 },
          }));
        },
      },
    }).run({ until: 'plan' });
    await Promise.race([h.clock.whenSleeping(), run.then(() => { throw new Error('Provider transport retry did not wait'); })]);
    h.clock.advance(1_000);
    await expect(run).resolves.toMatchObject({ status: 'stopped' });
    const invocations = h.read(ledger => ledger.listInvocations()).sort((a, b) => a.transportRetries - b.transportRetries);
    expect(invocations).toMatchObject([
      { status: 'failed', attempt: 1, transportRetries: 0, inputTokens: 80 },
      { status: 'ok', attempt: 1, transportRetries: 1, inputTokens: 235, cachedTokens: 30, cacheWriteTokens: 5, outputTokens: 10 },
    ]);
    expect(h.read(ledger => ledger.getSafePoint('plan'))).toBeDefined();
    h.assertComplete();
  } finally { await h.close(); }
});

it('resumes through a Cadre node deadline without replaying checkpointed Stage 0', async () => {
  const h = await createMemoryMigrationHarness(createMigrationFixture);
  const stalled = barrier();
  const probe = 'configured-deadline';
  const recipe = (stall: boolean): PipelineRecipe => ({
    id: DEFAULT_FLOW_ID,
    description: 'Default flow with a timed node after Stage 0',
    buildFlow: ctx => {
      const flow = createDefaultMigrationFlow(ctx);
      return {
        ...flow,
        nodes: flow.nodes.flatMap(node => node.id === STAGE_NODE_IDS.stage0 ? [node, step<PipelineContext>({
          id: probe,
          dependsOn: [node.id],
          ...(stall ? { timeoutMs: 20 } : {}),
          run: async ({ signal }) => { if (stall) await stalled.pause(signal); },
        })] : [node.id === STAGE_NODE_IDS.stage1 ? { ...node, dependsOn: [probe] } : node]),
      };
    },
  });
  try {
    await expect(h.runtime({ recipe: recipe(true) }).run({ until: 'plan' })).rejects.toThrow(/timed out/i);
    expect(h.read(ledger => ledger.getSafePoint('init'))).toBeDefined();
    expect(h.read(ledger => ledger.getSafePoint('plan'))).toBeUndefined();
    expect(h.script.agentCalls).toHaveLength(0);
    h.architect();
    await expect(h.runtime({ recipe: recipe(false) }).resume({ until: 'plan' })).resolves.toMatchObject({ status: 'stopped' });
    expect(h.script.agentCalls.map(call => call.role)).toEqual(['architect']);
    expect(h.script.trace.events.filter(event => event.kind === 'process.request'
      && typeof event.detail === 'object' && event.detail !== null && 'command' in event.detail
      && event.detail.command === 'fixture-capture')).toHaveLength(1);
    h.assertComplete();
  } finally { stalled.release(); await h.close(); }
});
