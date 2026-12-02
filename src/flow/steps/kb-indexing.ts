/**
 * Phase 0 — KB Indexing (deterministic)
 *
 * Builds the local knowledge-base SQLite index from the source directory.
 * Delegates fingerprinting, hoisted SCIP discovery, strict compiler diagnostics,
 * source-revision checking, and AbortSignal cancellation directly to `@jafreck/lore`.
 */

import { rename, unlink } from 'node:fs/promises';
import type { FlowExecutionContext } from '@cadre-dev/framework/flow';
import type {
  IndexHealthReport,
  ValidateIndexOptions,
} from '@jafreck/lore';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult } from '../../agents/types.js';
import { assertPhaseSuccess } from './shared.js';
import { startKbServer } from './kb-server-lifecycle.js';
import { fileExists } from '../../util/fs.js';
import {
  AAMF_INDEX_FINGERPRINT_KEY,
  collectHoistedBinDirs,
  computeKbInputFingerprints,
  computeKbInputFingerprint,
  executableCandidates,
  hasPersistedEmbeddings,
  resolveKbIndexInputs,
  type CollectHoistedBinDirsOptions,
  type KbFingerprintOptions,
  type KbIndexInputs,
  type KbInputFingerprints,
  type LoreModule,
} from './kb-fingerprint.js';

export {
  collectHoistedBinDirs,
  computeKbInputFingerprints,
  computeKbInputFingerprint,
  executableCandidates,
  type CollectHoistedBinDirsOptions,
  type KbFingerprintOptions,
  type KbInputFingerprints,
};

const loadLore = () => import('@jafreck/lore');
const DEFAULT_INDEX_TIMEOUT_MS = 5 * 60_000;

export class KbIndexTimeoutError extends Error {
  constructor(timeoutMs: number, lspEnabled: boolean) {
    super(lspEnabled
      ? `KB index timed out after ${Math.round(timeoutMs / 1000)}s — LSP may be stalled.`
      : `KB index timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = 'KbIndexTimeoutError';
  }
}

/**
 * Run one cancellable Lore build with an AbortController-backed timeout and
 * midpoint heartbeat warning.
 */
export async function runKbBuildAttempt(
  build: (signal: AbortSignal) => Promise<void>,
  timeoutMs: number,
  lspEnabled: boolean,
  onHeartbeat: () => void,
): Promise<void> {
  const controller = new AbortController();
  let timedOut = false;
  const heartbeatHandle = setTimeout(onHeartbeat, Math.max(1, Math.round(timeoutMs / 2)));
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    controller.abort(new KbIndexTimeoutError(timeoutMs, lspEnabled));
  }, timeoutMs);

  try {
    await build(controller.signal);
  } catch (error) {
    if (timedOut) {
      throw new KbIndexTimeoutError(timeoutMs, lspEnabled);
    }
    throw error;
  } finally {
    clearTimeout(heartbeatHandle);
    clearTimeout(timeoutHandle);
  }
}

function reportFromError(error: unknown): IndexHealthReport | undefined {
  if (!error || typeof error !== 'object' || !('report' in error)) return undefined;
  const report = (error as { report?: unknown }).report;
  return report && typeof report === 'object' && 'ok' in report
    ? report as IndexHealthReport
    : undefined;
}

function qualityError(lore: LoreModule, report: IndexHealthReport): Error {
  const error = new lore.IndexValidationError(report);
  const issueCodes = report.errors.map(issue => issue.code).join(', ');
  if (issueCodes) error.message += ` [${issueCodes}]`;
  return error;
}

function logIndexHealth(ctx: MigrationFlowContext, report: IndexHealthReport, label: string): void {
  const overall = report.coverage.overall;
  ctx.logger.info(
    `${label}: status=${report.status}, files=${overall.files}, symbols=${overall.symbols}, ` +
    `calls=${overall.calls.total} (${overall.calls.resolved} resolved), ` +
    `types=${overall.types.total} (${overall.types.resolved} resolved)`,
  );

  if (report.provenance.scipScope) {
    ctx.logger.info(
      `Lore SCIP scope: hash=${report.provenance.scipScope.scopeHash}, ` +
      `branch=${report.branch ?? 'unknown'}, ` +
      `languages=${JSON.stringify(report.provenance.scipScope.languageCounts)}`,
    );
  }

  const diagnostics = [
    ...report.provenance.compilationDatabases,
    ...report.provenance.indexers,
  ];
  for (const diagnostic of diagnostics) {
    const summary =
      `Lore ${diagnostic.provider}/${diagnostic.indexer}: status=${diagnostic.status}, ` +
      `attempted=${diagnostic.attempted}, files=${diagnostic.files ?? 0}, ` +
      `symbols=${diagnostic.symbols ?? 0}, calls=${diagnostic.callRefs ?? 0}, ` +
      `types=${diagnostic.typeRefs ?? 0}` +
      (diagnostic.message ? `, message=${diagnostic.message}` : '') +
      (diagnostic.details ? `, details=${JSON.stringify(diagnostic.details)}` : '');
    if (diagnostic.status === 'succeeded') ctx.logger.info(summary);
    else ctx.logger.warn(summary);
  }

  for (const diagnostic of report.provenance.diagnostics?.compiler ?? []) {
    const summary =
      `Lore compiler diagnostics ${diagnostic.indexer}: status=${diagnostic.status}, ` +
      `languages=${diagnostic.languages.join(',')}, details=${JSON.stringify(diagnostic.details)}`;
    if (diagnostic.status === 'succeeded') ctx.logger.info(summary);
    else ctx.logger.warn(summary);
  }

  for (const issue of [...report.errors, ...report.warnings]) {
    const message = `Lore validation ${issue.severity} ${issue.code}: ${issue.message}` +
      (issue.guidance ? ` Guidance: ${issue.guidance}` : '');
    if (issue.severity === 'error') ctx.logger.error(message);
    else ctx.logger.warn(message);
  }
}

export function buildKbValidationOptions(inputs: KbIndexInputs): ValidateIndexOptions {
  return {
    rootDir: inputs.sourceRoot,
    branch: inputs.walkerConfig.branch,
    walkerConfig: inputs.walkerConfig,
    scipScope: inputs.scipScope,
    policy: inputs.validationPolicy,
    ...(inputs.sourceRevision ? { expectedHeadSha: inputs.sourceRevision.headSha } : {}),
  };
}

function validateKbIndex(
  lore: LoreModule,
  target: Parameters<LoreModule['validateIndex']>[0],
  inputs: KbIndexInputs,
): IndexHealthReport {
  return lore.validateIndex(target, buildKbValidationOptions(inputs));
}

async function removeSqliteFiles(dbPath: string): Promise<void> {
  await unlink(dbPath).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  await unlink(`${dbPath}-wal`).catch(() => {});
  await unlink(`${dbPath}-shm`).catch(() => {});
}

async function promoteKbCandidate(candidatePath: string, destinationPath: string): Promise<void> {
  await rename(candidatePath, destinationPath);
  await unlink(`${destinationPath}-wal`).catch(() => {});
  await unlink(`${destinationPath}-shm`).catch(() => {});
  await unlink(`${candidatePath}-wal`).catch(() => {});
  await unlink(`${candidatePath}-shm`).catch(() => {});
}

async function initializeKbEmbedder(
  ctx: MigrationFlowContext,
  lore: LoreModule,
  embeddingModelName: string | undefined,
): Promise<void> {
  const embCfg = ctx.config.options.kbIndex?.embeddings;
  if (!embCfg?.enabled || ctx.embedder) return;
  const model = embeddingModelName ?? lore.DEFAULT_EMBEDDING_MODEL;
  ctx.logger.info(`Embeddings enabled (model: ${model})`);
  ctx.embedder = new lore.TransformersJsProvider(model);
  try {
    await ctx.embedder.init();
    const device = (ctx.embedder as { device?: string }).device;
    ctx.logger.info(`Embedding model loaded — dims: ${ctx.embedder.dims}${device ? `, device: ${device}` : ''}`);
  } catch (err) {
    try { await ctx.embedder.dispose(); } catch { /* ignore */ }
    ctx.embedder = undefined;
    throw new Error(
      `Embedding initialization failed for configured model ${model}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

export async function prepareExistingKbForUse(ctx: MigrationFlowContext): Promise<void> {
  const lore = await loadLore();
  const inputs = await resolveKbIndexInputs(ctx);
  if (!(await fileExists(ctx.paths.kbDbFile))) {
    throw new Error('Resume KB validation failed: knowledge-base database is missing; rerun without --resume');
  }

  try {
    const db = lore.openReadOnly(ctx.paths.kbDbFile);
    try {
      const storedFingerprint = lore.getLoreMeta(db, AAMF_INDEX_FINGERPRINT_KEY);
      if (!storedFingerprint) {
        throw new Error('knowledge base lacks the current AAMF cache identity (v3); a certified rebuild is required');
      }
      if (storedFingerprint !== inputs.currentFingerprint) {
        throw new Error('knowledge-base inputs changed');
      }
      if (!hasPersistedEmbeddings(lore, db, inputs.embeddingModelName)) {
        throw new Error('knowledge base lacks compatible persisted embeddings');
      }
      const report = validateKbIndex(lore, db, inputs);
      logIndexHealth(ctx, report, 'Resume Lore index validation');
      if (!report.ok) throw qualityError(lore, report);
    } finally {
      db.close();
    }
  } catch (error) {
    const report = reportFromError(error);
    if (report) logIndexHealth(ctx, report, 'Resume Lore index validation');
    throw new Error(
      `Resume KB validation failed: ${error instanceof Error ? error.message : String(error)}; rerun without --resume`,
      { cause: error },
    );
  }

  await initializeKbEmbedder(ctx, lore, inputs.embeddingModelName);
  await startKbServer(ctx);
}

export async function buildKbIndex(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<PhaseResult> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const inputs = await resolveKbIndexInputs(ctx);
  const {
    sourceRoot,
    walkerConfig,
    scipScope,
    execution,
    embeddingModelName,
    validationPolicy,
    currentFingerprint,
  } = inputs;
  const kbDbPath = ctx.paths.kbDbFile;
  const candidateDbPath = `${kbDbPath}.rebuild`;
  ctx.logger.info(`Building KB index at ${kbDbPath} (source: ${sourceRoot})`);
  const lore = await loadLore();

  // ── Fingerprint guard (read-only) ──
  if (ctx.config.options.reuseKb && await fileExists(kbDbPath)) {
    try {
      const db = lore.openReadOnly(kbDbPath);
      try {
        const storedFingerprint = lore.getLoreMeta(db, AAMF_INDEX_FINGERPRINT_KEY);
        const embeddingsReady = hasPersistedEmbeddings(lore, db, embeddingModelName);
        if (storedFingerprint && storedFingerprint === currentFingerprint && embeddingsReady) {
          const report = validateKbIndex(lore, db, inputs);
          logIndexHealth(ctx, report, 'Cached Lore index validation');
          if (report.ok) {
            await initializeKbEmbedder(ctx, lore, embeddingModelName);
            ctx.logger.info('Phase 0 reused/skipped — KB fingerprint and quality gate match');
            const checkpointState = ctx.checkpoint.getState();
            checkpointState.phase0Fingerprint = currentFingerprint;
            await ctx.checkpoint.save(checkpointState);
            await startKbServer(ctx);
            return { phase: 0, name: 'KB Indexing', success: true, outputPath: kbDbPath, duration: Date.now() - start };
          }
          ctx.logger.warn('Cached KB failed migration-grade validation; rebuilding');
        } else {
          ctx.logger.info(
            embeddingsReady
              ? 'Cached KB fingerprint is missing or stale; rebuilding'
              : 'Cached KB is missing compatible persisted embeddings; rebuilding',
          );
        }
      } finally { db.close(); }
    } catch (error) {
      const report = reportFromError(error);
      if (report) logIndexHealth(ctx, report, 'Cached Lore index validation');
      ctx.logger.warn(`Cached KB could not be validated; rebuilding: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (await fileExists(kbDbPath)) {
    ctx.logger.info('KB reuse disabled by options.reuseKb=false; rebuilding');
  }

  ctx.logger.info('Phase 0 rebuilt — source fingerprint changed or no existing KB');

  await initializeKbEmbedder(ctx, lore, embeddingModelName);

  // ── Logger init ──
  const loreLogLevel = ctx.config.options.kbIndex?.logLevel ?? 'debug';
  lore.initLogger({
    level: lore.LOG_LEVEL_NAMES[loreLogLevel] ?? lore.LogLevel.DEBUG,
    logFile: ctx.paths.loreLogFile,
  });

  // ── Retry loop ──
  const maxAttempts = ctx.config.options.maxRetriesPerTask;
  const timeout = ctx.config.agentBackend.phaseTimeouts?.[0] ?? DEFAULT_INDEX_TIMEOUT_MS;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await removeSqliteFiles(candidateDbPath);
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        ctx.logger.warn(`Failed to remove stale KB candidate, retrying: ${err instanceof Error ? err.message : String(err)}`);
        await new Promise(resolveDelay => setTimeout(resolveDelay, 1_000 * attempt));
        continue;
      }
      break;
    }

    const halfTimeout = Math.round(timeout / 2);
    const builder = new lore.IndexBuilder(candidateDbPath, walkerConfig, ctx.embedder, {
      scip: true,
      scipScope,
      lsp: false,
      embeddings: ctx.embedder !== undefined,
      execution,
      validation: validationPolicy,
      pipelineTimeoutMs: timeout,
    });

    try {
      const effective = await builder.resolveConfiguration();
      if (execution.allowSubprocessExecution !== true &&
          (effective.execution.allowIndexerExecution || effective.execution.allowLspExecution)) {
        throw new Error(
          'Lore widened process execution beyond options.kbIndex.execution.allowSubprocessExecution; ' +
          'authorize subprocess execution explicitly in addition to any build, custom-command, or installation grant',
        );
      }
      ctx.logger.info(
        `Lore effective indexing settings: scip=${effective.scip?.enabled === true}, ` +
        `lsp=${effective.lsp === null ? 'disabled' : 'enabled'}, ` +
        `scope=${JSON.stringify(effective.scipScope)}, ` +
        `execution=${JSON.stringify(effective.execution)}`,
      );
      await runKbBuildAttempt(
        (signal) => builder.build({ signal }),
        timeout,
        false,
        () => {
          ctx.logger.warn(
            `KB index build still running after ${Math.round(halfTimeout / 1000)}s ` +
            `(timeout: ${Math.round(timeout / 1000)}s)`,
          );
        },
      );
      const postBuildFingerprints = await computeKbInputFingerprints(
        sourceRoot,
        walkerConfig,
        inputs.fingerprintConfiguration,
      );
      if (postBuildFingerprints.stable !== inputs.stableFingerprint) {
        throw new Error('KB immutable source, revision, configuration, or tool inputs changed during indexing');
      }
      const report = validateKbIndex(lore, candidateDbPath, inputs);
      logIndexHealth(ctx, report, 'Lore index validation');
      if (!report.ok) throw qualityError(lore, report);
      const certifiedFingerprints = await computeKbInputFingerprints(
        sourceRoot,
        walkerConfig,
        inputs.fingerprintConfiguration,
      );
      if (certifiedFingerprints.current !== postBuildFingerprints.current) {
        throw new Error('KB indexing inputs changed during post-build certification');
      }
      if (certifiedFingerprints.stable !== inputs.stableFingerprint) {
        throw new Error('KB immutable inputs changed during post-build certification');
      }
      const certifiedFingerprint = certifiedFingerprints.current;

      const db = lore.openDb(candidateDbPath);
      try {
        if (hasPersistedEmbeddings(lore, db, embeddingModelName)) {
          lore.setLoreMeta(db, AAMF_INDEX_FINGERPRINT_KEY, certifiedFingerprint);
        } else {
          ctx.logger.warn('KB cache identity not persisted because compatible embeddings are absent');
        }
      }
      finally { db.close(); }

      await promoteKbCandidate(candidateDbPath, kbDbPath);

      const checkpointState = ctx.checkpoint.getState();
      checkpointState.phase0Fingerprint = certifiedFingerprint;
      await ctx.checkpoint.save(checkpointState);
      await startKbServer(ctx);
      return { phase: 0, name: 'KB Indexing', success: true, outputPath: kbDbPath, duration: Date.now() - start };
    } catch (err) {
      lastErr = err;
      const report = reportFromError(err);
      if (report) {
        logIndexHealth(ctx, report, 'Lore index validation');
        break;
      }
      if (attempt < maxAttempts) {
        ctx.logger.warn(`KB index attempt ${attempt} failed, retrying: ${err instanceof Error ? err.message : String(err)}`);
        await new Promise(r => setTimeout(r, 1_000 * attempt));
      }
    }
  }

  const failResult: PhaseResult = {
    phase: 0, name: 'KB Indexing', success: false, duration: Date.now() - start,
    error: lastErr instanceof Error ? lastErr.message : String(lastErr),
  };
  assertPhaseSuccess(failResult);
  return failResult; // unreachable
}
