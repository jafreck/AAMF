/**
 * Phase 2 — Knowledge Base Construction
 *
 * Uses a single knowledge-builder invocation for small or single-component
 * codebases, and chunks larger multi-component codebases into balanced
 * parallel workers followed by a lightweight synthesis pass.
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FlowRunner,
  defineFlow,
  step,
  type FlowDefinition,
  type FlowExecutionContext,
  type FlowNode,
  type FlowRunnerOptions,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult } from '../../agents/types.js';
import type { CondensedModule, DependencySummary } from '../../core/task-projector.js';
import { SubflowCheckpointAdapter } from '../checkpoint-adapter.js';
import {
  generateDeterministicKnowledgeBase,
  generateDeterministicModuleDocs,
} from '../../core/deterministic-kb.js';
import {
  buildInvocation,
  launchAgentWithInfraRetry,
  assertPhaseSuccess,
} from './shared.js';
import { ensureDir, fileExists, readJson } from '../../util/fs.js';
import { PHASE } from '../phases.js';

export const KB_CONSTRUCTION_FLOW_ID = 'phase-2-kb';

const KB_FAST_PATH_MAX_FILES = 12;
const KB_FAST_PATH_MAX_LINES = 2000;
const KB_CHUNK_MAX_FILES = 30;
const KB_CHUNK_MAX_LINES = 8000;

export interface CrossChunkDependency {
  moduleId: string;
  dependsOn: Array<{ moduleId: string; chunkId: string }>;
}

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
  crossChunkDependencies: CrossChunkDependency[];
}

interface ComponentBundle {
  moduleIds: string[];
  files: string[];
  totalLines: number;
  modules: KnowledgeBaseChunk['modules'];
}

function getDirectoryPrefix(files: readonly string[]): string {
  if (files.length === 0) return '';
  const dirCounts = new Map<string, number>();
  for (const rawFile of files) {
    const file = rawFile.replace(/\\/g, '/');
    const lastSlash = file.lastIndexOf('/');
    const dir = lastSlash > 0 ? file.slice(0, lastSlash) : '';
    dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
  }
  let bestDir = '';
  let bestCount = -1;
  for (const [dir, count] of dirCounts) {
    if (count > bestCount || (count === bestCount && dir < bestDir)) {
      bestDir = dir;
      bestCount = count;
    }
  }
  return bestDir;
}

function partitionComponentByDirectory(
  modules: KnowledgeBaseChunk['modules'],
  maxFiles: number,
  maxLines: number,
): ComponentBundle[] {
  const byDir = new Map<string, KnowledgeBaseChunk['modules']>();
  for (const mod of modules) {
    const dir = getDirectoryPrefix(mod.files);
    const list = byDir.get(dir) ?? [];
    list.push(mod);
    byDir.set(dir, list);
  }

  const sortedDirs = [...byDir.keys()].sort((a, b) => a.localeCompare(b));
  const result: ComponentBundle[] = [];

  for (const dir of sortedDirs) {
    const dirModules = byDir.get(dir)!;
    const normalMods: KnowledgeBaseChunk['modules'] = [];

    for (const mod of dirModules) {
      if (mod.files.length > maxFiles || mod.lines > maxLines) {
        result.push({
          moduleIds: [mod.id],
          files: [...new Set(mod.files)],
          totalLines: mod.lines,
          modules: [mod],
        });
      } else {
        normalMods.push(mod);
      }
    }

    if (normalMods.length === 0) continue;

    const dirFileSet = new Set<string>();
    let dirLines = 0;
    for (const mod of normalMods) {
      for (const file of mod.files) dirFileSet.add(file);
      dirLines += mod.lines;
    }

    if (dirFileSet.size <= maxFiles && dirLines <= maxLines) {
      result.push({
        moduleIds: normalMods.map(m => m.id),
        files: [...dirFileSet],
        totalLines: dirLines,
        modules: normalMods,
      });
      continue;
    }

    normalMods.sort((a, b) =>
      (b.lines - a.lines) ||
      (b.files.length - a.files.length) ||
      a.id.localeCompare(b.id),
    );

    const targetBinCount = Math.max(
      Math.ceil(dirLines / maxLines),
      Math.ceil(dirFileSet.size / maxFiles),
    );

    interface SubBundle {
      moduleIds: string[];
      fileSet: Set<string>;
      totalLines: number;
      modules: KnowledgeBaseChunk['modules'];
    }

    const subBundles: SubBundle[] = Array.from({ length: targetBinCount }, () => ({
      moduleIds: [],
      fileSet: new Set<string>(),
      totalLines: 0,
      modules: [],
    }));

    for (const mod of normalMods) {
      let bestIndex = -1;
      let bestLines = Number.POSITIVE_INFINITY;
      for (let i = 0; i < subBundles.length; i++) {
        const sub = subBundles[i]!;
        let addedFiles = 0;
        for (const file of mod.files) {
          if (!sub.fileSet.has(file)) addedFiles++;
        }
        if (
          sub.fileSet.size + addedFiles <= maxFiles &&
          sub.totalLines + mod.lines <= maxLines &&
          sub.totalLines < bestLines
        ) {
          bestLines = sub.totalLines;
          bestIndex = i;
        }
      }

      if (bestIndex === -1) {
        subBundles.push({
          moduleIds: [mod.id],
          fileSet: new Set(mod.files),
          totalLines: mod.lines,
          modules: [mod],
        });
      } else {
        const target = subBundles[bestIndex]!;
        target.moduleIds.push(mod.id);
        for (const file of mod.files) target.fileSet.add(file);
        target.totalLines += mod.lines;
        target.modules.push(mod);
      }
    }

    for (const sub of subBundles) {
      if (sub.moduleIds.length === 0) continue;
      result.push({
        moduleIds: sub.moduleIds,
        files: [...sub.fileSet],
        totalLines: sub.totalLines,
        modules: sub.modules,
      });
    }
  }

  return result;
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
  if (summary.connectedComponents.length === 0) return false;
  if (!Array.isArray(summary.modules) || summary.modules.length <= 1) return false;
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
  const maxChunks = options?.maxChunks ?? Number.POSITIVE_INFINITY;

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

    const totalLines = component.totalLines > 0 ? component.totalLines : moduleLineSum;
    if (modules.length > 1 && (fileSet.size > maxFiles || totalLines > maxLines)) {
      bundles.push(...partitionComponentByDirectory(modules, maxFiles, maxLines));
    } else {
      bundles.push({
        moduleIds,
        files: [...fileSet],
        totalLines,
        modules,
      });
    }
  }

  // Largest bundles first for balanced bin packing.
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
      // At explicit chunk cap — balance into the lightest existing bucket.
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

  const moduleToChunkId = new Map<string, string>();
  buckets.forEach((bucket, index) => {
    const chunkId = `kb-chunk-${index}`;
    for (const moduleId of bucket.moduleIds) {
      moduleToChunkId.set(moduleId, chunkId);
    }
  });

  return buckets.map((bucket, index) => {
    const chunkId = `kb-chunk-${index}`;
    const crossChunkDependencies: CrossChunkDependency[] = [];

    for (const moduleId of bucket.moduleIds) {
      const mod = moduleById.get(moduleId);
      if (!mod || !Array.isArray(mod.dependsOn) || mod.dependsOn.length === 0) continue;

      const seenDeps = new Set<string>();
      const externalDeps: Array<{ moduleId: string; chunkId: string }> = [];
      for (const depId of mod.dependsOn) {
        if (seenDeps.has(depId)) continue;
        const depChunkId = moduleToChunkId.get(depId);
        if (!depChunkId || depChunkId === chunkId) continue;
        seenDeps.add(depId);
        externalDeps.push({ moduleId: depId, chunkId: depChunkId });
      }

      if (externalDeps.length > 0) {
        externalDeps.sort((a, b) =>
          a.chunkId.localeCompare(b.chunkId) || a.moduleId.localeCompare(b.moduleId),
        );
        crossChunkDependencies.push({ moduleId, dependsOn: externalDeps });
      }
    }

    return {
      chunkId,
      moduleIds: bucket.moduleIds,
      files: [...bucket.fileSet],
      totalLines: bucket.totalLines,
      modules: bucket.modules,
      crossChunkDependencies,
    };
  });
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

/** Runner options for the Phase 2 KB construction dynamic subflow. */
export function computePhase2KbRunnerOptions(
  ctx: MigrationFlowContext,
): FlowRunnerOptions<MigrationFlowContext> {
  return {
    checkpoint: new SubflowCheckpointAdapter(
      ctx.checkpoint,
      KB_CONSTRUCTION_FLOW_ID,
      PHASE.KB_CONSTRUCTION,
    ),
    concurrency: ctx.config.options.maxParallelAgents ?? 3,
    concurrentNodes: true,
  };
}

/**
 * Build the Phase 2 dynamic subflow (`phase-2-kb`):
 * - Small/single-component codebases: single `kb-single` step.
 * - Multi-chunk codebases: parallel per-chunk steps (`kb-chunk-0`, ..., `kb-chunk-N`)
 *   followed by `kb-synthesis` reading module docs from disk.
 */
export async function buildKbConstructionSubflow(
  parentCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FlowDefinition<MigrationFlowContext>> {
  const ctx = parentCtx.context;
  const outputPath = ctx.paths.knowledgeBaseDir;

  // Pre-create output directories because knowledge-builder has write without execute.
  const modulesDir = join(outputPath, 'modules');
  await ensureDir(modulesDir);

  const summary = await loadDependencySummary(ctx);
  const mode = ctx.config.options.kbConstructionMode ?? 'architecture-only';

  if (mode === 'deterministic') {
    return defineFlow<MigrationFlowContext>(KB_CONSTRUCTION_FLOW_ID, [
      step<MigrationFlowContext>({
        id: 'kb-deterministic',
        run: async (c) => {
          const start = Date.now();
          const innerCtx = c.context;
          innerCtx.logger.info(
            'Phase 2 deterministic KB construction: generating knowledge base from dependency summary (0 LLM invocations)',
          );
          await generateDeterministicKnowledgeBase(summary, outputPath, {
            projectName: innerCtx.config.projectName,
            sourceLanguage: innerCtx.config.source.language,
            targetLanguage: innerCtx.config.target.language,
            sourceRoot: innerCtx.config.source.path,
          });
          return {
            phase: 2,
            name: 'Knowledge Base Construction',
            success: true,
            outputPath,
            duration: Date.now() - start,
          } satisfies PhaseResult;
        },
      }),
    ]);
  }

  if (mode === 'architecture-only' && summary && Array.isArray(summary.modules) && summary.modules.length > 0) {
    return defineFlow<MigrationFlowContext>(KB_CONSTRUCTION_FLOW_ID, [
      step<MigrationFlowContext>({
        id: 'kb-deterministic-modules',
        run: async (c) => {
          const innerCtx = c.context;
          const moduleDocs = await generateDeterministicModuleDocs(summary, outputPath, {
            sourceRoot: innerCtx.config.source.path,
          });
          innerCtx.logger.info(
            `Phase 2 architecture-only KB construction: generated ${moduleDocs.length} deterministic module doc(s); invoking single architecture synthesis pass`,
          );
          return { moduleDocs };
        },
      }),
      step<MigrationFlowContext>({
        id: 'kb-synthesis',
        dependsOn: ['kb-deterministic-modules'],
        run: async (c) => {
          const start = Date.now();
          const innerCtx = c.context;
          const moduleDocs = await listModuleDocs(modulesDir);
          const synthCtx = await innerCtx.contextBuilder.buildContext(
            'knowledge-builder',
            PHASE.KB_CONSTRUCTION,
            'kb-synthesis',
            {
              synthesisOnly: true,
              architectureOnly: true,
              moduleDocs,
            },
          );
          const synthInv = buildInvocation(
            innerCtx,
            'knowledge-builder',
            synthCtx,
            PHASE.KB_CONSTRUCTION,
            'kb-synthesis',
          );
          const synthResult = await launchAgentWithInfraRetry(innerCtx, synthInv, c.signal);

          if (!synthResult.success) {
            assertPhaseSuccess({
              phase: 2,
              name: 'Knowledge Base Construction',
              success: false,
              duration: Date.now() - start,
              error: `Knowledge base architecture synthesis failed: ${synthResult.error ?? 'unknown'}`,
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
              error: 'Knowledge base architecture synthesis did not produce index.md',
            });
          }

          return {
            phase: 2,
            name: 'Knowledge Base Construction',
            success: true,
            outputPath,
            duration: Date.now() - start,
          } satisfies PhaseResult;
        },
      }),
    ]);
  }

  const chunks = shouldUseChunkedKb(summary) ? buildKbChunks(summary) : [];

  if (chunks.length <= 1) {
    return defineFlow<MigrationFlowContext>(KB_CONSTRUCTION_FLOW_ID, [
      step<MigrationFlowContext>({
        id: 'kb-single',
        run: async (c) => {
          const start = Date.now();
          const innerCtx = c.context;
          const kbContext = await innerCtx.contextBuilder.buildContext('knowledge-builder', PHASE.KB_CONSTRUCTION);
          const kbInv = buildInvocation(innerCtx, 'knowledge-builder', kbContext, PHASE.KB_CONSTRUCTION);
          const kbResult = await launchAgentWithInfraRetry(innerCtx, kbInv, c.signal);

          if (!kbResult.success) {
            const failResult: PhaseResult = {
              phase: 2,
              name: 'Knowledge Base Construction',
              success: false,
              duration: Date.now() - start,
              error: kbResult.error,
              exitCode: kbResult.exitCode ?? undefined,
              stderr: kbResult.stderr,
            };
            assertPhaseSuccess(failResult);
          }

          return {
            phase: 2,
            name: 'Knowledge Base Construction',
            success: true,
            outputPath,
            duration: Date.now() - start,
          } satisfies PhaseResult;
        },
      }),
    ]);
  }

  const concurrency = ctx.config.options.maxParallelAgents ?? 3;
  ctx.logger.info(
    `Phase 2 chunked KB construction: ${chunks.length} chunk(s) across ${summary!.fileCount} files with concurrency ${concurrency}`,
  );

  let activeChunks = 0;
  const nodes: FlowNode<MigrationFlowContext>[] = chunks.map((chunk) =>
    step<MigrationFlowContext>({
      id: chunk.chunkId,
      run: async (c) => {
        const start = Date.now();
        const innerCtx = c.context;
        activeChunks++;
        innerCtx.peakConcurrency = Math.max(innerCtx.peakConcurrency, activeChunks);
        try {
          const chunkCtx = await innerCtx.contextBuilder.buildContext(
            'knowledge-builder',
            PHASE.KB_CONSTRUCTION,
            chunk.chunkId,
            {
              moduleGroups: chunk.modules,
              chunkScope: {
                chunkId: chunk.chunkId,
                moduleIds: chunk.moduleIds,
                files: chunk.files,
                crossChunkDependencies: chunk.crossChunkDependencies,
              },
            },
          );
          const chunkInv = buildInvocation(
            innerCtx,
            'knowledge-builder',
            chunkCtx,
            PHASE.KB_CONSTRUCTION,
            chunk.chunkId,
          );
          const result = await launchAgentWithInfraRetry(innerCtx, chunkInv, c.signal);

          if (!result.success) {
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
          return { chunkId: chunk.chunkId };
        } finally {
          activeChunks--;
        }
      },
    }),
  );

  nodes.push(
    step<MigrationFlowContext>({
      id: 'kb-synthesis',
      dependsOn: chunks.map(c => c.chunkId),
      run: async (c) => {
        const start = Date.now();
        const innerCtx = c.context;
        const moduleDocs = await listModuleDocs(modulesDir);
        innerCtx.logger.info(`Phase 2 synthesis: combining ${moduleDocs.length} module doc(s)`);

        const synthCtx = await innerCtx.contextBuilder.buildContext(
          'knowledge-builder',
          PHASE.KB_CONSTRUCTION,
          'kb-synthesis',
          {
            synthesisOnly: true,
            moduleDocs,
          },
        );
        const synthInv = buildInvocation(
          innerCtx,
          'knowledge-builder',
          synthCtx,
          PHASE.KB_CONSTRUCTION,
          'kb-synthesis',
        );
        const synthResult = await launchAgentWithInfraRetry(innerCtx, synthInv, c.signal);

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

        return {
          phase: 2,
          name: 'Knowledge Base Construction',
          success: true,
          outputPath,
          duration: Date.now() - start,
        } satisfies PhaseResult;
      },
    }),
  );

  return defineFlow<MigrationFlowContext>(KB_CONSTRUCTION_FLOW_ID, nodes);
}

/** Convenience runner executing the Phase 2 KB subflow directly (used by direct step tests). */
export async function launchKnowledgeBuilder(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<PhaseResult> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const subflowDef = await buildKbConstructionSubflow(flowCtx);
  const runner = new FlowRunner<MigrationFlowContext>();
  const runResult = await runner.run(subflowDef, ctx, {
    ...computePhase2KbRunnerOptions(ctx),
    signal: flowCtx.signal,
  });
  if (runResult.status !== 'completed') {
    throw runResult.error ?? new Error('Phase 2 knowledge base construction subflow failed');
  }
  return {
    phase: 2,
    name: 'Knowledge Base Construction',
    success: true,
    outputPath: ctx.paths.knowledgeBaseDir,
    duration: Date.now() - start,
  };
}
