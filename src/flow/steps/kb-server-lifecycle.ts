/**
 * Shared KB server lifecycle helpers used by both the kb-indexing step
 * (fresh runs) and the runtime's resume path.
 */

import type { EmbeddingProvider, LoreHttpServer } from '@jafreck/lore';
import type { MigrationFlowContext } from '../context.js';
import { fileExists } from '../../util/fs.js';
import { recordAdvisoryFailure } from '../failure-policy.js';

async function createAndStartLoreServer(
  ctx: MigrationFlowContext,
  options: {
    dbFile: string;
    logFile: string;
    searchEventName: string;
    embedder?: EmbeddingProvider;
  },
): Promise<LoreHttpServer> {
  const lore = await import('@jafreck/lore');
  const loreLogLevel = ctx.config.options.kbIndex?.logLevel ?? 'debug';
  const server = new lore.LoreHttpServer(
    options.dbFile,
    options.embedder,
    (obs) => {
      ctx.logger.debug(
        `${options.searchEventName}: query=${JSON.stringify(obs.query)} mode=${obs.requestedMode}→${obs.modeUsed} results=${obs.resultCount} topScore=${obs.topScore} latency=${obs.latencyMs}ms`,
      );
    },
    {
      level: lore.LOG_LEVEL_NAMES[loreLogLevel] ?? lore.LogLevel.DEBUG,
      logFile: options.logFile,
    },
    ctx.config.options.kbIndex?.server,
  );
  await server.start();
  return server;
}

/**
 * Start the source KB MCP server and attach it to the flow context.
 * No-ops if the server is already running.
 */
export async function startKbServer(ctx: MigrationFlowContext): Promise<void> {
  if (ctx.kbServer) return;
  try {
    ctx.kbServer = await createAndStartLoreServer(ctx, {
      dbFile: ctx.paths.kbDbFile,
      logFile: ctx.paths.loreLogFile,
      searchEventName: 'lore_search',
      embedder: ctx.embedder,
    });
    ctx.logger.info(`KB server started (lore log: ${ctx.paths.loreLogFile})`);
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
    ctx.targetKbServer = await createAndStartLoreServer(ctx, {
      dbFile: ctx.paths.kbTargetDbFile,
      logFile: ctx.paths.loreTargetLogFile,
      searchEventName: 'target_lore_search',
    });
    ctx.logger.info(`Target KB server started (lore log: ${ctx.paths.loreTargetLogFile})`);
  } catch (err) {
    recordAdvisoryFailure(ctx, 'target-kb-server', err);
    ctx.targetKbServer = undefined;
  }
}
