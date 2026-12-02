import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import type { LoreHttpServerOptions } from '@jafreck/lore';
import {
  resolveLoreServerOptions,
  startKbServer,
  startTargetKbServer,
} from '../../../src/flow/steps/kb-server-lifecycle.js';
import { recordAdvisoryFailure } from '../../../src/flow/failure-policy.js';
import { TargetIndexer } from '../../../src/core/target-indexer.js';
import { createMockLauncher, setupFlowTest, type FlowTestEnv } from '../../helpers/flow-mocks.js';

const serverMocks = vi.hoisted(() => ({
  start: vi.fn<() => Promise<void>>(),
  onSearch: undefined as ((obs: { query: string; requestedMode: string; modeUsed: string; resultCount: number; topScore: number; latencyMs: number }) => void) | undefined,
  callbacks: [] as Array<(obs: { query: string; requestedMode: string; modeUsed: string; resultCount: number; topScore: number; latencyMs: number }) => void>,
  constructedOptions: [] as Array<LoreHttpServerOptions | undefined>,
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
        _loggerOpts?: unknown,
        serverOpts?: LoreHttpServerOptions,
      ) {
        if (onSearch) serverMocks.callbacks.push(onSearch);
        serverMocks.constructedOptions.push(serverOpts);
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
  serverMocks.constructedOptions = [];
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

  it('scales MCP server session headroom with maxParallelAgents and logs effective bounds', async () => {
    env = await setupFlowTest(createMockLauncher(), {
      options: { maxParallelAgents: 12 },
    });
    serverMocks.start.mockResolvedValue(undefined);
    const infoSpy = vi.spyOn(env.logger, 'info');

    expect(resolveLoreServerOptions(env.ctx)).toMatchObject({
      maxSessions: 384,
      sessionIdleTimeoutMs: 10 * 60_000,
      sessionSweepIntervalMs: 30_000,
    });

    await startKbServer(env.ctx);
    expect(serverMocks.constructedOptions[0]).toMatchObject({
      maxSessions: 384,
      sessionIdleTimeoutMs: 10 * 60_000,
      sessionSweepIntervalMs: 30_000,
    });
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('maxSessions=384, sessionIdleTimeoutMs=600000, sessionSweepIntervalMs=30000'),
    );
  });

  it('uses at least 256 maxSessions for low concurrency and preserves explicit kbIndex.server overrides', async () => {
    env = await setupFlowTest(createMockLauncher(), {
      options: { maxParallelAgents: 2 },
    });
    expect(resolveLoreServerOptions(env.ctx)).toMatchObject({
      maxSessions: 256,
      sessionIdleTimeoutMs: 10 * 60_000,
      sessionSweepIntervalMs: 30_000,
    });

    await env.cleanup();
    env = await setupFlowTest(createMockLauncher(), {
      options: {
        maxParallelAgents: 12,
        kbIndex: {
          server: {
            maxSessions: 128,
            sessionIdleTimeoutMs: 0,
            sessionSweepIntervalMs: 15_000,
          },
        },
      },
    });
    serverMocks.start.mockResolvedValue(undefined);

    await startTargetKbServer(env.ctx);
    expect(serverMocks.constructedOptions[0]).toMatchObject({
      maxSessions: 128,
      sessionIdleTimeoutMs: 0,
      sessionSweepIntervalMs: 15_000,
    });
  });

  it('resurrects targetKbServer automatically after rollback + invalidate() + rebuild', async () => {
    env = await setupFlowTest(createMockLauncher());
    serverMocks.start.mockResolvedValue(undefined);

    const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const indexer = new TargetIndexer(
      env.ctx.paths.kbTargetDbFile,
      env.ctx.config.target.outputPath,
      env.logger,
      vi.fn().mockResolvedValue(builder),
    );
    indexer.setOnBuildReady(async () => {
      if (!env!.ctx.targetKbServer) {
        await startTargetKbServer(env!.ctx);
      }
    });

    // 1. First build starts targetKbServer
    await indexer.updateForFiles(['src/a.rs']);
    expect(env.ctx.targetKbServer).toBeDefined();
    expect(serverMocks.start).toHaveBeenCalledTimes(1);

    // 2. Rollback stops server and invalidates target index
    await env.ctx.targetKbServer!.stop();
    env.ctx.targetKbServer = undefined;
    await indexer.invalidate();

    // 3. Subsequent rebuild resurrects targetKbServer automatically
    await indexer.updateForFiles(['src/a.rs']);
    expect(env.ctx.targetKbServer).toBeDefined();
    expect(serverMocks.start).toHaveBeenCalledTimes(2);
  });

  it('retries starting targetKbServer on the next index update after an initial startup failure', async () => {
    env = await setupFlowTest(createMockLauncher());
    serverMocks.start
      .mockRejectedValueOnce(new Error('transient port bind error'))
      .mockResolvedValueOnce(undefined);

    const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
    const indexer = new TargetIndexer(
      env.ctx.paths.kbTargetDbFile,
      env.ctx.config.target.outputPath,
      env.logger,
      vi.fn().mockResolvedValue(builder),
    );
    indexer.setOnBuildReady(async () => {
      if (!env!.ctx.targetKbServer) {
        await startTargetKbServer(env!.ctx);
      }
    });

    // 1. Initial build hits advisory startup error -> targetKbServer stays undefined
    await indexer.updateForFiles(['src/a.rs']);
    expect(env.ctx.targetKbServer).toBeUndefined();
    expect(serverMocks.start).toHaveBeenCalledTimes(1);

    // 2. Next incremental update retries startTargetKbServer and succeeds
    await indexer.updateForFiles(['src/b.rs']);
    expect(env.ctx.targetKbServer).toBeDefined();
    expect(serverMocks.start).toHaveBeenCalledTimes(2);
  });
});
