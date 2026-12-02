/**
 * Call-graph-clustering task decomposition for AAMF.
 *
 * Delegates general-purpose structural clustering and codebase summarization
 * to `@jafreck/lore` (`clusterSymbols`, `buildCodebaseSummary`), then applies
 * AAMF's migration-specific splitting (`scc-splitter.ts`) and task projection
 * (`task-projector.ts`).
 *
 * @module core/task-graph-builder
 */

import type { MigrationTask, CompilationUnit } from '../agents/types.js';
import {
  buildMigrationClusters,
  buildSymbolEdgeMap,
  findSCCs,
} from './graph-clustering.js';
import {
  estimateLinesPerStub,
  type SymbolInfo,
} from './scc-splitter.js';
import {
  normalizeSourcePath,
  projectClustersToTasks,
  projectEmptySymbolTasks,
  projectLoreCodebaseSummary,
  type CondensedModule,
  type DependencySummary,
} from './task-projector.js';

export { findSCCs, type CondensedModule, type DependencySummary };

// ─── Public Types ────────────────────────────────────────────────────────────

export interface TaskGraphBuilderOptions {
  kbDbPath: string;
  sourceRoot: string;
  maxLinesPerTask: number;
  targetLanguage: string;
  outputPath: string;
  compilationUnits?: CompilationUnit[];
}

export interface TaskGraphResult {
  tasks: MigrationTask[];
  sccs: string[][];
  compilationUnits: CompilationUnit[];
}

// ─── Public Functions ────────────────────────────────────────────────────────

/**
 * Build a condensed dependency summary by delegating structural clustering,
 * module dependency analysis, and per-file metrics to Lore's `buildCodebaseSummary`.
 */
export async function buildDependencySummary(
  kbDbPath: string,
  maxLinesPerModule: number = 500,
): Promise<DependencySummary> {
  const lore = await import('@jafreck/lore');
  const db = lore.openReadOnly(kbDbPath);

  try {
    const summary = lore.buildCodebaseSummary(db, { maxLinesPerModule });
    return projectLoreCodebaseSummary(summary);
  } finally {
    db.close();
  }
}

/**
 * Build a complete migration task graph using Lore's structural clustering
 * followed by AAMF's migration-specific stub/span splitting and task projection.
 */
export async function buildTaskGraph(options: TaskGraphBuilderOptions): Promise<TaskGraphResult> {
  const { kbDbPath, sourceRoot, maxLinesPerTask, targetLanguage, outputPath, compilationUnits } = options;

  const lore = await import('@jafreck/lore');
  const db = lore.openReadOnly(kbDbPath);

  try {
    const files = lore.listFiles(db);
    if (files.length === 0) {
      return { tasks: [], sccs: [], compilationUnits: compilationUnits ?? [] };
    }

    const fileIdToPath = new Map<number, string>();
    for (const f of files) {
      fileIdToPath.set(f.id, f.path);
    }

    const fileToUnit = new Map<string, string>();
    if (compilationUnits) {
      for (const unit of compilationUnits) {
        for (const sf of unit.sourceFiles) {
          fileToUnit.set(sf, unit.id);
          fileToUnit.set(normalizeSourcePath(sf, sourceRoot), unit.id);
        }
      }
    }

    const allSymbols = lore.listSymbols(db, { limit: null });
    const symInfos: SymbolInfo[] = allSymbols.map(s => ({
      id: s.id, name: s.name, kind: s.kind,
      fileId: s.file_id, startLine: s.start_line, endLine: s.end_line,
    }));

    if (symInfos.length === 0) {
      const tasks = projectEmptySymbolTasks(files, targetLanguage, outputPath, sourceRoot, fileToUnit, compilationUnits);
      return { tasks, sccs: [], compilationUnits: compilationUnits ?? [] };
    }

    // Delegate symbol-level SCC detection to Lore's SQL-backed graph analysis,
    // then apply AAMF's file-respecting packing and stub-first splitting.
    const symbolSCCs = lore.detectSymbolCycles(db);
    const edges = buildSymbolEdgeMap(
      symInfos,
      lore.listResolvedEdges(db, { resolvedOnly: true }),
      lore.listTypeRefs(db),
    );

    const linesPerStub = estimateLinesPerStub(targetLanguage);
    const clusters = buildMigrationClusters(
      symInfos,
      symbolSCCs,
      edges,
      maxLinesPerTask,
      linesPerStub,
      fileIdToPath,
    );

    return projectClustersToTasks({
      clusters,
      fileIdToPath,
      targetLanguage,
      outputPath,
      sourceRoot,
      compilationUnits,
      fileToUnit,
    });
  } finally {
    db.close();
  }
}
