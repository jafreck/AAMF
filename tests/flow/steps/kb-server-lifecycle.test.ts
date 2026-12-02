import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { startKbServer, startTargetKbServer } from '../../../src/flow/steps/kb-server-lifecycle.js';
import { recordAdvisoryFailure } from '../../../src/flow/failure-policy.js';
import { createMockLauncher, setupFlowTest, type FlowTestEnv } from '../../helpers/flow-mocks.js';

const serverMocks = vi.hoisted(() => ({
  start: vi.fn<() => Promise<void>>(),
  onSearch: undefined as ((obs: { query: string; requestedMode: string; modeUsed: string; resultCount: number; topScore: number; latencyMs: number }) => void) | undefined,
  callbacks: [] as Array<(obs: { query: string; requestedMode: string; modeUsed: string; resultCount: number; topScore: number; latencyMs: number }) => void>,
}));

vi.mock('@jafreck/lore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jafreck/lore')>();
  return {
    ...actual,
    LoreHttpServer: class {
      readonly mcpConfig = { url: 'http://localhost:1/mcp' };
      constructor(
        _dbPath: string,
        _embedder?: unknown,
        onSearch?: (obs: { query: string; requestedMode: string; modeUsed: string; resultCount: number; topScore: number; latencyMs: number }) => void,
      ) {
        if (onSearch) serverMocks.callbacks.push(onSearch);
      }
      start = serverMocks.start;
      stop = vi.fn().mockResolvedValue(undefined);
    },
  };
});

let env: FlowTestEnv | undefined;

afterEach(async () => {
  serverMocks.start.mockReset();
  serverMocks.callbacks = [];
  if (env) await env.cleanup();
  env = undefined;
});

describe('KB server failure policy', () => {
  it('fails the required source server startup instead of continuing without Lore', async () => {
    env = await setupFlowTest(createMockLauncher());
    serverMocks.start.mockRejectedValueOnce(new Error('bind failed'));

    await expect(startKbServer(env.ctx)).rejects.toThrow(
      'Required source KB server failed to start: bind failed',
    );
    expect(env.ctx.kbServer).toBeUndefined();

    // Non-Error throw path
    serverMocks.start.mockRejectedValueOnce('raw bind error');
    await expect(startKbServer(env.ctx)).rejects.toThrow(
      'Required source KB server failed to start: raw bind error',
    );
  });

  it('records target-server enrichment failure as explicitly advisory', async () => {
    env = await setupFlowTest(createMockLauncher());
    serverMocks.start.mockRejectedValueOnce(new Error('target bind failed'));
    const warn = vi.spyOn(env.logger, 'warn');

    await expect(startTargetKbServer(env.ctx)).resolves.toBeUndefined();

    expect(env.ctx.targetKbServer).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      '[advisory:target-kb-server] target bind failed',
    );

    recordAdvisoryFailure(env.ctx, 'scaffold-verification', 'non-error string');
    expect(warn).toHaveBeenCalledWith('[advisory:scaffold-verification] non-error string');
  });

  it('no-ops when already started and auto-starts target KB server when target DB exists', async () => {
    env = await setupFlowTest(createMockLauncher());
    await writeFile(env.ctx.paths.kbTargetDbFile, 'target-db');
    serverMocks.start.mockResolvedValue(undefined);

    await startKbServer(env.ctx);
    expect(env.ctx.kbServer).toBeDefined();
    expect(env.ctx.targetKbServer).toBeDefined();
    expect(serverMocks.start).toHaveBeenCalledTimes(2);

    // Invoke registered search observation callbacks for both source and target servers
    for (const cb of serverMocks.callbacks) {
      cb({ query: 'foo', requestedMode: 'hybrid', modeUsed: 'fts', resultCount: 2, topScore: 0.9, latencyMs: 4 });
    }

    // Subsequent calls are no-ops
    await startKbServer(env.ctx);
    await startTargetKbServer(env.ctx);
    expect(serverMocks.start).toHaveBeenCalledTimes(2);
  });
});
