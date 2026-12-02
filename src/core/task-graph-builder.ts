/**
 * Call-graph-clustering task decomposition for AAMF.
 *
 * Uses the Lore knowledge-base symbol graph (symbol_refs + type_refs) to
 * cluster tightly-coupled symbols into migration tasks.  Language-agnostic:
 * works on function calls, type references, and method dispatch equally.
 *
 * Algorithm:
 *   1. Load all symbols and edges (symbol_refs + type_refs)
 *   2. Contract SCCs — mutually-dependent symbols must share a task
 *   3. Greedy merge — merge the pair of clusters with the highest
 *      inter-cluster edge weight, until merging would exceed maxLinesPerTask
 *   4. Each cluster becomes a MigrationTask with correct dependency edges
 *   5. Optionally annotate tasks with compilation unit IDs
 *
 * @module core/task-graph-builder
 */

import type { MigrationTask, CompilationUnit } from '../agents/types.js';
import {
  clusterSymbols,
  convertResolvedEdges,
  convertTypeRefs,
  findSCCs,
} from './graph-clustering.js';
import {
  estimateLinesPerStub,
  type SymbolInfo,
} from './scc-splitter.js';
import {
  projectClustersToTasks,
  projectDependencySummary,
  projectEmptySymbolTasks,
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
 * Build a condensed dependency summary from call-graph clustering.
 */
export async function buildDependencySummary(
  kbDbPath: string,
  maxLinesPerModule: number = 500,
): Promise<DependencySummary> {
  const lore = await import('@jafreck/lore');
  const db = lore.openReadOnly(kbDbPath);

  try {
    const files = lore.listFiles(db);
    const allSymbols = lore.listSymbols(db, { limit: 100_000 });

    const fileIdToPath = new Map<number, string>();
    const filePathToId = new Map<string, number>();
    for (const f of files) {
      fileIdToPath.set(f.id, f.path);
      filePathToId.set(f.path, f.id);
    }

    const symInfos: SymbolInfo[] = allSymbols.map(s => ({
      id: s.id, name: s.name, kind: s.kind,
      fileId: s.file_id, startLine: s.start_line, endLine: s.end_line,
    }));
    const callRefs = convertResolvedEdges(lore.listResolvedEdges(db, { resolvedOnly: true }));
    const typeRefs = convertTypeRefs(lore.listTypeRefs(db), filePathToId);

    const clusters = clusterSymbols(symInfos, callRefs, typeRefs, maxLinesPerModule, fileIdToPath);
    return projectDependencySummary(files, allSymbols, clusters, fileIdToPath);
  } finally {
    db.close();
  }
}

/**
 * Build a complete task graph using call-graph clustering.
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
    const filePathToId = new Map<string, number>();
    for (const f of files) {
      fileIdToPath.set(f.id, f.path);
      filePathToId.set(f.path, f.id);
    }

    const fileToUnit = new Map<string, string>();
    if (compilationUnits) {
      for (const unit of compilationUnits) {
        for (const sf of unit.sourceFiles) fileToUnit.set(sf, unit.id);
      }
    }

    const allSymbols = lore.listSymbols(db, { limit: 100_000 });
    const symInfos: SymbolInfo[] = allSymbols.map(s => ({
      id: s.id, name: s.name, kind: s.kind,
      fileId: s.file_id, startLine: s.start_line, endLine: s.end_line,
    }));

    if (symInfos.length === 0) {
      const tasks = projectEmptySymbolTasks(files, targetLanguage, outputPath, sourceRoot, fileToUnit);
      return { tasks, sccs: [], compilationUnits: compilationUnits ?? [] };
    }

    const callRefs = convertResolvedEdges(lore.listResolvedEdges(db, { resolvedOnly: true }));
    const typeRefs = convertTypeRefs(lore.listTypeRefs(db), filePathToId);

    const linesPerStub = estimateLinesPerStub(targetLanguage);
    const clusters = clusterSymbols(symInfos, callRefs, typeRefs, maxLinesPerTask, fileIdToPath, linesPerStub);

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
