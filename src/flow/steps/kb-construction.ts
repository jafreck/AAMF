/**
 * Phase 2 — Knowledge Base Construction
 *
 * Uses a single knowledge-builder invocation for small or single-component
 * codebases, and chunks larger multi-component codebases into balanced
 * parallel workers followed by a lightweight synthesis pass.
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { FlowExecutionContext } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult } from '../../agents/types.js';
import type { CondensedModule, DependencySummary } from '../../core/task-projector.js';
import { ParallelExecutor } from '../../execution/parallel-executor.js';
import { buildInvocation, launchAgentWithEvents, recordTokens, assertPhaseSuccess } from './shared.js';
import { ensureDir, fileExists, readJson } from '../../util/fs.js';
import { PHASE } from '../phases.js';

const KB_FAST_PATH_MAX_FILES = 12;
const KB_FAST_PATH_MAX_LINES = 2000;
const KB_CHUNK_MAX_FILES = 15;
const KB_CHUNK_MAX_LINES = 3000;
const KB_MAX_CHUNKS = 12;

export interface KnowledgeBaseChunk {
  chunkId: string;
  moduleIds: string[];
  files: string[];
  totalLines: number;
  modules: Array<{
    id: string;
    files: string[];
    lines: number;
    symbolCount: number;
  }>;
}

interface ComponentBundle {
  moduleIds: string[];
  files: string[];
  totalLines: number;
  modules: KnowledgeBaseChunk['modules'];
}

async function loadDependencySummary(
  ctx: MigrationFlowContext,
): Promise<DependencySummary | undefined> {
  const summaryPath = ctx.paths.dependencySummaryFile;
  if (!(await fileExists(summaryPath))) return undefined;
  try {
    return await readJson<DependencySummary>(summaryPath);
  } catch (err) {
    ctx.logger.warn(
      `Failed to read dependency summary for KB chunking; falling back to single agent: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

export function shouldUseChunkedKb(summary: DependencySummary | undefined): summary is DependencySummary {
  if (!summary || !Array.isArray(summary.connectedComponents)) return false;
  if (summary.connectedComponents.length <= 1) return false;
  if (summary.fileCount <= KB_FAST_PATH_MAX_FILES && summary.totalLines <= KB_FAST_PATH_MAX_LINES) {
    return false;
  }
  return true;
}

export function buildKbChunks(
  summary: DependencySummary,
  options?: { maxFilesPerChunk?: number; maxLinesPerChunk?: number; maxChunks?: number },
): KnowledgeBaseChunk[] {
  const maxFiles = options?.maxFilesPerChunk ?? KB_CHUNK_MAX_FILES;
  const maxLines = options?.maxLinesPerChunk ?? KB_CHUNK_MAX_LINES;
  const maxChunks = options?.maxChunks ?? KB_MAX_CHUNKS;

  const moduleById = new Map<string, CondensedModule>(
    (summary.modules ?? []).map(mod => [mod.id, mod]),
  );

  const bundles: ComponentBundle[] = [];
  for (const component of summary.connectedComponents ?? []) {
    const moduleIds = [...component.moduleIds];
    const fileSet = new Set<string>();
    const modules: KnowledgeBaseChunk['modules'] = [];
    let moduleLineSum = 0;

    for (const moduleId of moduleIds) {
      const mod = moduleById.get(moduleId);
      if (!mod) continue;
      for (const file of mod.files) fileSet.add(file);
      moduleLineSum += mod.lines;
      modules.push({
        id: mod.id,
        files: [...mod.files],
        lines: mod.lines,
        symbolCount: mod.symbolCount,
      });
    }

    if (moduleIds.length === 0 && fileSet.size === 0) continue;
    bundles.push({
      moduleIds,
      files: [...fileSet],
      totalLines: component.totalLines > 0 ? component.totalLines : moduleLineSum,
      modules,
    });
  }

  // Largest components first for balanced bin packing.
  bundles.sort((a, b) =>
    (b.totalLines - a.totalLines) ||
    (b.files.length - a.files.length) ||
    (a.moduleIds[0] ?? '').localeCompare(b.moduleIds[0] ?? ''),
  );

  interface Bucket {
    moduleIds: string[];
    fileSet: Set<string>;
    totalLines: number;
    modules: KnowledgeBaseChunk['modules'];
  }

  const buckets: Bucket[] = [];
  for (const bundle of bundles) {
    // Pick the lightest bucket that still fits within both file and line caps.
    let bestIndex = -1;
    let bestLines = Number.POSITIVE_INFINITY;
    for (let i = 0; i < buckets.length; i++) {
      const bucket = buckets[i]!;
      let addedFiles = 0;
      for (const file of bundle.files) {
        if (!bucket.fileSet.has(file)) addedFiles++;
      }
      if (
        bucket.fileSet.size + addedFiles <= maxFiles &&
        bucket.totalLines + bundle.totalLines <= maxLines &&
        bucket.totalLines < bestLines
      ) {
        bestLines = bucket.totalLines;
        bestIndex = i;
      }
    }

    if (bestIndex === -1) {
      if (buckets.length < maxChunks) {
        buckets.push({
          moduleIds: [...bundle.moduleIds],
          fileSet: new Set(bundle.files),
          totalLines: bundle.totalLines,
          modules: [...bundle.modules],
        });
        continue;
      }
      // At chunk cap — balance into the lightest existing bucket.
      bestIndex = 0;
      for (let i = 1; i < buckets.length; i++) {
        if (buckets[i]!.totalLines < buckets[bestIndex]!.totalLines) {
          bestIndex = i;
        }
      }
    }

    const target = buckets[bestIndex]!;
    target.moduleIds.push(...bundle.moduleIds);
    for (const file of bundle.files) target.fileSet.add(file);
    target.totalLines += bundle.totalLines;
    target.modules.push(...bundle.modules);
  }

  return buckets.map((bucket, index) => ({
    chunkId: `kb-chunk-${index}`,
    moduleIds: bucket.moduleIds,
    files: [...bucket.fileSet],
    totalLines: bucket.totalLines,
    modules: bucket.modules,
  }));
}

async function listModuleDocs(modulesDir: string): Promise<string[]> {
  try {
    const entries = await readdir(modulesDir);
    return entries
      .filter(entry => entry.endsWith('.md'))
      .sort()
      .map(entry => join(modulesDir, entry));
  } catch {
    return [];
  }
}

export async function launchKnowledgeBuilder(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<PhaseResult> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const outputPath = ctx.paths.knowledgeBaseDir;

  if (ctx.checkpoint.getCompletedPhases().includes(2)) {
    ctx.logger.info('Phase 2 skipped on resume — knowledge base already built');
    return { phase: 2, name: 'Knowledge Base Construction', success: true, outputPath, duration: Date.now() - start };
  }

  // Pre-create output directories because knowledge-builder has write without execute.
  const modulesDir = join(outputPath, 'modules');
  await ensureDir(modulesDir);

  const summary = await loadDependencySummary(ctx);
  const chunks = shouldUseChunkedKb(summary) ? buildKbChunks(summary) : [];

  if (chunks.length <= 1) {
    const kbContext = await ctx.contextBuilder.buildContext('knowledge-builder', PHASE.KB_CONSTRUCTION);
    const kbInv = buildInvocation(ctx, 'knowledge-builder', kbContext, PHASE.KB_CONSTRUCTION);
    const kbResult = await launchAgentWithEvents(ctx, kbInv, flowCtx.signal);
    recordTokens(ctx, kbResult, PHASE.KB_CONSTRUCTION);

    if (!kbResult.success) {
      const failResult: PhaseResult = {
        phase: 2, name: 'Knowledge Base Construction', success: false,
        duration: Date.now() - start, error: kbResult.error,
        exitCode: kbResult.exitCode ?? undefined, stderr: kbResult.stderr,
      };
      assertPhaseSuccess(failResult);
    }

    return { phase: 2, name: 'Knowledge Base Construction', success: true, outputPath, duration: Date.now() - start };
  }

  const concurrency = ctx.config.options.maxParallelAgents ?? 3;
  ctx.logger.info(
    `Phase 2 chunked KB construction: ${chunks.length} chunk(s) across ${summary!.fileCount} files with concurrency ${concurrency}`,
  );

  const executor = new ParallelExecutor(
    concurrency,
    inv => launchAgentWithEvents(ctx, inv, flowCtx.signal),
    ctx.logger,
  );

  const chunkInvocations = await Promise.all(
    chunks.map(async (chunk) => {
      const chunkCtx = await ctx.contextBuilder.buildContext(
        'knowledge-builder',
        PHASE.KB_CONSTRUCTION,
        chunk.chunkId,
        {
          moduleGroups: chunk.modules,
          chunkScope: {
            chunkId: chunk.chunkId,
            moduleIds: chunk.moduleIds,
            files: chunk.files,
          },
        },
      );
      return buildInvocation(ctx, 'knowledge-builder', chunkCtx, PHASE.KB_CONSTRUCTION, chunk.chunkId);
    }),
  );

  const chunkResults = await executor.executeAll(chunkInvocations);
  ctx.peakConcurrency = Math.max(ctx.peakConcurrency, executor.peakConcurrency);

  for (const result of chunkResults) {
    recordTokens(ctx, result, PHASE.KB_CONSTRUCTION);
  }

  for (let i = 0; i < chunkResults.length; i++) {
    const result = chunkResults[i]!;
    if (!result.success) {
      const chunk = chunks[i]!;
      assertPhaseSuccess({
        phase: 2,
        name: 'Knowledge Base Construction',
        success: false,
        duration: Date.now() - start,
        error: `Knowledge builder chunk ${chunk.chunkId} failed: ${result.error ?? 'unknown'}`,
        exitCode: result.exitCode ?? undefined,
        stderr: result.stderr,
      });
    }
  }

  const moduleDocs = await listModuleDocs(modulesDir);
  ctx.logger.info(`Phase 2 synthesis: combining ${moduleDocs.length} module doc(s)`);

  const synthCtx = await ctx.contextBuilder.buildContext(
    'knowledge-builder',
    PHASE.KB_CONSTRUCTION,
    'kb-synthesis',
    {
      synthesisOnly: true,
      moduleDocs,
    },
  );
  const synthInv = buildInvocation(ctx, 'knowledge-builder', synthCtx, PHASE.KB_CONSTRUCTION, 'kb-synthesis');
  const synthResult = await launchAgentWithEvents(ctx, synthInv, flowCtx.signal);
  recordTokens(ctx, synthResult, PHASE.KB_CONSTRUCTION);

  if (!synthResult.success) {
    assertPhaseSuccess({
      phase: 2,
      name: 'Knowledge Base Construction',
      success: false,
      duration: Date.now() - start,
      error: `Knowledge base synthesis failed: ${synthResult.error ?? 'unknown'}`,
      exitCode: synthResult.exitCode ?? undefined,
      stderr: synthResult.stderr,
    });
  }

  if (!(await fileExists(join(outputPath, 'index.md')))) {
    assertPhaseSuccess({
      phase: 2,
      name: 'Knowledge Base Construction',
      success: false,
      duration: Date.now() - start,
      error: 'Knowledge base synthesis did not produce index.md',
    });
  }

  return { phase: 2, name: 'Knowledge Base Construction', success: true, outputPath, duration: Date.now() - start };
}
