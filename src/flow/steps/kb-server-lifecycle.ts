/**
 * Shared KB server lifecycle helpers used by both the kb-indexing step
 * (fresh runs) and the runtime's resume path.
 */

import type { LoreHttpServer, LoreHttpServerOptions } from '@jafreck/lore';
import type { MigrationFlowContext } from '../context.js';
import { fileExists } from '../../util/fs.js';
import { recordAdvisoryFailure } from '../failure-policy.js';

export const DEFAULT_LORE_SERVER_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
export const DEFAULT_LORE_SERVER_MAX_SESSIONS = 256;
export const DEFAULT_LORE_SERVER_SESSION_IDLE_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_LORE_SERVER_SESSION_SWEEP_INTERVAL_MS = 30_000;
export const DEFAULT_LORE_SERVER_STOP_TIMEOUT_MS = 5_000;
export const LORE_SESSIONS_PER_PARALLEL_AGENT = 32;

/**
 * Compute effective HTTP MCP server options for Lore, scaling session headroom
 * with `maxParallelAgents` using hardcoded defaults.
 */
export function resolveLoreServerOptions(ctx: MigrationFlowContext): LoreHttpServerOptions {
  const maxParallelAgents = ctx.config.execution.maxParallelAgents ?? 3;
  const scaledMaxSessions = Math.max(
    DEFAULT_LORE_SERVER_MAX_SESSIONS,
    maxParallelAgents * LORE_SESSIONS_PER_PARALLEL_AGENT,
  );
  return {
    maxRequestBytes: DEFAULT_LORE_SERVER_MAX_REQUEST_BYTES,
    maxSessions: scaledMaxSessions,
    sessionIdleTimeoutMs: DEFAULT_LORE_SERVER_SESSION_IDLE_TIMEOUT_MS,
    sessionSweepIntervalMs: DEFAULT_LORE_SERVER_SESSION_SWEEP_INTERVAL_MS,
    stopTimeoutMs: DEFAULT_LORE_SERVER_STOP_TIMEOUT_MS,
  };
}

async function createAndStartLoreServer(
  ctx: MigrationFlowContext,
  options: {
    dbFile: string;
    logFile: string;
    searchEventName: string;
  },
): Promise<{ server: LoreHttpServer; serverOptions: LoreHttpServerOptions }> {
  const lore = await import('@jafreck/lore');
  const serverOptions = resolveLoreServerOptions(ctx);
  const server = new lore.LoreHttpServer(
    options.dbFile,
    undefined,
    (obs) => {
      ctx.logger.debug(
        `${options.searchEventName}: query=${JSON.stringify(obs.query)} mode=${obs.requestedMode}→${obs.modeUsed} results=${obs.resultCount} topScore=${obs.topScore} latency=${obs.latencyMs}ms`,
      );
    },
    {
      level: lore.LogLevel.DEBUG,
      logFile: options.logFile,
    },
    serverOptions,
  );
  await server.start();
  return { server, serverOptions };
}

/**
 * Start the source KB MCP server and attach it to the flow context.
 * No-ops if the server is already running.
 */
export async function startKbServer(ctx: MigrationFlowContext): Promise<void> {
  if (ctx.kbServer) return;
  try {
    const { server, serverOptions } = await createAndStartLoreServer(ctx, {
      dbFile: ctx.paths.kbDbFile,
      logFile: ctx.paths.loreLogFile,
      searchEventName: 'lore_search',
    });
    ctx.kbServer = server;
    ctx.logger.info(
      `KB server started (lore log: ${ctx.paths.loreLogFile}, maxSessions=${serverOptions.maxSessions}, sessionIdleTimeoutMs=${serverOptions.sessionIdleTimeoutMs}, sessionSweepIntervalMs=${serverOptions.sessionSweepIntervalMs})`,
    );
  } catch (err) {
    ctx.kbServer = undefined;
    throw new Error(
      `Required source KB server failed to start: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  // Also start target KB server if the target index already exists (e.g. resume)
  if (!ctx.targetKbServer && (await fileExists(ctx.paths.kbTargetDbFile))) {
    await startTargetKbServer(ctx);
  }
}

/**
 * Start the target KB MCP server and attach it to the flow context.
 * No-ops if the server is already running.
 */
export async function startTargetKbServer(ctx: MigrationFlowContext): Promise<void> {
  if (ctx.targetKbServer) return;
  try {
    const { server, serverOptions } = await createAndStartLoreServer(ctx, {
      dbFile: ctx.paths.kbTargetDbFile,
      logFile: ctx.paths.loreTargetLogFile,
      searchEventName: 'target_lore_search',
    });
    ctx.targetKbServer = server;
    ctx.logger.info(
      `Target KB server started (lore log: ${ctx.paths.loreTargetLogFile}, maxSessions=${serverOptions.maxSessions}, sessionIdleTimeoutMs=${serverOptions.sessionIdleTimeoutMs}, sessionSweepIntervalMs=${serverOptions.sessionSweepIntervalMs})`,
    );
  } catch (err) {
    ctx.targetKbServer = undefined;
    recordAdvisoryFailure(ctx, 'target-kb-server', err);
  }
}
