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

import type { Database } from '@jafreck/lore';
import type { MigrationTask, CompilationUnit } from '../agents/types.js';
import type { LanguagePackOverrides } from '../languages/types.js';
import {
  buildCallEdgeMap,
  buildMigrationClusters,
  buildTypeEdgeMap,
  findSCCs,
  mergeSymbolEdgeMaps,
} from './graph-clustering.js';
import {
  estimateLinesPerStub,
  type SymbolInfo,
} from './scc-splitter.js';
import {
  WEAK_CALL_TARGET_KINDS,
  buildFileToUnitMap,
  filterBackwardCrossUnitTypeEdges,
  normalizeSourcePath,
  projectClustersToTasks,
  projectEmptySymbolTasks,
  projectLoreCodebaseSummary,
  validateCompilationUnits,
  type CondensedModule,
  type DependencySummary,
  type ExcludedWeakTypeEdge,
} from './task-projector.js';

export { findSCCs, type CondensedModule, type DependencySummary, type ExcludedWeakTypeEdge };

// ─── Public Types ────────────────────────────────────────────────────────────

export interface TaskGraphBuilderOptions {
  kbDbPath: string;
  sourceRoot: string;
  maxLinesPerTask: number;
  targetLanguage: string;
  outputPath: string;
  compilationUnits?: CompilationUnit[];
  customPacks?: LanguagePackOverrides;
}

export interface TaskGraphResult {
  tasks: MigrationTask[];
  sccs: string[][];
  compilationUnits: CompilationUnit[];
  excludedWeakTypeEdges?: ExcludedWeakTypeEdge[];
}

// ─── Non-Truncating Lore SQL Queries ─────────────────────────────────────────

function hasEffectiveViews(db: Database.Database): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'view' AND name = 'effective_files' LIMIT 1")
    .get() as { ok: number } | undefined;
  return row?.ok === 1;
}

/** Load every indexed file without Lore's default 1,000 / hard 10,000 row clamp. */
function loadAllFiles(db: Database.Database): Array<{ id: number; path: string }> {
  const table = hasEffectiveViews(db) ? 'effective_files' : 'files';
  return db
    .prepare(`SELECT id, path FROM ${table} ORDER BY id ASC`)
    .all() as Array<{ id: number; path: string }>;
}

/** Load every resolved call-graph edge without Lore's 100,000-row default limit. */
function loadAllResolvedCallEdges(
  db: Database.Database,
): Array<{ caller_id: number; callee_id: number | null; resolution_method: string }> {
  const effective = hasEffectiveViews(db);
  const refs = effective ? 'effective_symbol_refs' : 'symbol_refs';
  const symbols = effective ? 'effective_symbols' : 'symbols';
  return db
    .prepare(
      `SELECT sr.caller_id, sr.callee_id, sr.resolution_method
         FROM ${refs} sr
         JOIN ${symbols} s_caller ON s_caller.id = sr.caller_id
         JOIN ${symbols} s_callee ON s_callee.id = sr.callee_id
        WHERE sr.callee_id IS NOT NULL
        ORDER BY sr.caller_id ASC, sr.call_line ASC, sr.id ASC`,
    )
    .all() as Array<{ caller_id: number; callee_id: number | null; resolution_method: string }>;
}

/** Load every resolved type-reference edge without Lore's 100,000-row default limit. */
function loadAllResolvedTypeRefs(
  db: Database.Database,
): Array<{ symbol_id: number | null; type_id: number | null; resolution_method: string }> {
  const effective = hasEffectiveViews(db);
  const refs = effective ? 'effective_type_refs' : 'type_refs';
  const symbols = effective ? 'effective_symbols' : 'symbols';
  return db
    .prepare(
      `SELECT tr.symbol_id, tr.type_id, tr.resolution_method
         FROM ${refs} tr
         JOIN ${symbols} s_src ON s_src.id = tr.symbol_id
         JOIN ${symbols} s_dst ON s_dst.id = tr.type_id
        WHERE tr.symbol_id IS NOT NULL AND tr.type_id IS NOT NULL
        ORDER BY tr.file_id ASC, tr.ref_line ASC, tr.id ASC`,
    )
    .all() as Array<{ symbol_id: number | null; type_id: number | null; resolution_method: string }>;
}

// ─── Public Functions ────────────────────────────────────────────────────────

function computeFileCallSCCsFromDb(
  db: Database.Database,
  lore: typeof import('@jafreck/lore'),
  sourceRoot?: string,
): string[][] {
  const files = loadAllFiles(db);
  if (files.length === 0) return [];

  const fileIdToPath = new Map<number, string>();
  const fileAdj = new Map<string, Set<string>>();
  for (const f of files) {
    const path = sourceRoot ? (normalizeSourcePath(f.path, sourceRoot) || f.path) : f.path;
    fileIdToPath.set(f.id, path);
    if (!fileAdj.has(path)) fileAdj.set(path, new Set());
  }

  const allSymbols = lore.listSymbols(db, { limit: null });
  if (allSymbols.length === 0) return [];

  const symInfos: SymbolInfo[] = allSymbols.map(s => ({
    id: s.id, name: s.name, kind: s.kind,
    fileId: s.file_id, startLine: s.start_line, endLine: s.end_line,
  }));
  const symById = new Map<number, SymbolInfo>(symInfos.map(s => [s.id, s]));
  const callEdges = buildCallEdgeMap(symInfos, loadAllResolvedCallEdges(db));

  for (const [fromSym, toSyms] of callEdges) {
    const srcSym = symById.get(fromSym);
    if (!srcSym) continue;
    const fromFile = fileIdToPath.get(srcSym.fileId);
    if (!fromFile) continue;
    const neighbors = fileAdj.get(fromFile);
    if (!neighbors) continue;
    for (const toSym of toSyms) {
      const dstSym = symById.get(toSym);
      if (!dstSym || WEAK_CALL_TARGET_KINDS.has(dstSym.kind)) continue;
      const toFile = fileIdToPath.get(dstSym.fileId);
      if (!toFile || toFile === fromFile) continue;
      neighbors.add(toFile);
    }
  }

  const nodeIds = [...fileAdj.keys()].sort((a, b) => a.localeCompare(b));
  const adjacency = new Map<string, string[]>();
  for (const node of nodeIds) {
    adjacency.set(node, [...fileAdj.get(node)!].sort((a, b) => a.localeCompare(b)));
  }

  return findSCCs(nodeIds, adjacency)
    .filter(scc => scc.length > 1)
    .map(scc => [...scc].sort((a, b) => a.localeCompare(b)))
    .sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!));
}

/**
 * Compute exact file-level strongly connected components over resolved runtime
 * call edges (excluding weak macro/constant targets and heuristic non-callable
 * `name_unique` targets — matching `validateCompilationUnits`).
 */
export async function computeFileCallSCCs(
  kbDbPath: string,
  sourceRoot?: string,
): Promise<string[][]> {
  const lore = await import('@jafreck/lore');
  const db = lore.openReadOnly(kbDbPath);
  try {
    return computeFileCallSCCsFromDb(db, lore, sourceRoot);
  } finally {
    db.close();
  }
}

/**
 * Build a condensed dependency summary by delegating structural clustering,
 * module dependency analysis, and per-file metrics to Lore's `buildCodebaseSummary`,
 * augmented with exact file-level runtime-call SCCs (`fileCallSccs`).
 */
export async function buildDependencySummary(
  kbDbPath: string,
  maxLinesPerModule: number = 500,
  sourceRoot?: string,
): Promise<DependencySummary> {
  const lore = await import('@jafreck/lore');
  const db = lore.openReadOnly(kbDbPath);

  try {
    const summary = lore.buildCodebaseSummary(db, { maxLinesPerModule });
    const projected = projectLoreCodebaseSummary(summary);
    const fileCallSccs = computeFileCallSCCsFromDb(db, lore, sourceRoot);
    return { ...projected, fileCallSccs };
  } finally {
    db.close();
  }
}

/**
 * Build a complete migration task graph using Lore's structural clustering
 * followed by AAMF's migration-specific stub/span splitting and task projection.
 */
export async function buildTaskGraph(options: TaskGraphBuilderOptions): Promise<TaskGraphResult> {
  const { kbDbPath, sourceRoot, maxLinesPerTask, targetLanguage, outputPath, compilationUnits, customPacks } = options;

  const lore = await import('@jafreck/lore');
  const db = lore.openReadOnly(kbDbPath);

  try {
    const files = loadAllFiles(db);
    if (files.length === 0) {
      return { tasks: [], sccs: [], compilationUnits: compilationUnits ?? [] };
    }

    const fileIdToPath = new Map<number, string>();
    for (const f of files) {
      fileIdToPath.set(f.id, f.path);
    }

    const fileToUnit = compilationUnits
      ? buildFileToUnitMap(compilationUnits, sourceRoot)
      : new Map<string, string>();

    const fileIdToUnit = new Map<number, string>();
    if (fileToUnit.size > 0) {
      for (const f of files) {
        const unitId = fileToUnit.get(f.path) ?? fileToUnit.get(normalizeSourcePath(f.path, sourceRoot));
        if (unitId) fileIdToUnit.set(f.id, unitId);
      }
    }

    const allSymbols = lore.listSymbols(db, { limit: null });
    const symInfos: SymbolInfo[] = allSymbols.map(s => ({
      id: s.id, name: s.name, kind: s.kind,
      fileId: s.file_id, startLine: s.start_line, endLine: s.end_line,
    }));

    const missingFileIds = new Set<number>();
    for (const sym of symInfos) {
      if (!fileIdToPath.has(sym.fileId)) {
        missingFileIds.add(sym.fileId);
      }
    }
    if (missingFileIds.size > 0) {
      const sample = [...missingFileIds].slice(0, 10).join(', ');
      throw new Error(
        `Lore KB inconsistency: ${missingFileIds.size} file ID(s) referenced by symbols ` +
        `were not found in indexed files (${sample})`,
      );
    }

    if (symInfos.length === 0) {
      const tasks = projectEmptySymbolTasks(
        files,
        targetLanguage,
        outputPath,
        sourceRoot,
        fileToUnit,
        compilationUnits,
        customPacks,
      );
      const validatedUnits = validateCompilationUnits(tasks, compilationUnits ?? [], sourceRoot);
      return { tasks, sccs: [], compilationUnits: validatedUnits };
    }

    // Delegate symbol-level SCC detection to Lore's SQL-backed graph analysis,
    // then apply AAMF's file-respecting packing and stub-first splitting.
    const rawCallEdges = buildCallEdgeMap(symInfos, loadAllResolvedCallEdges(db));
    const rawTypeEdges = buildTypeEdgeMap(symInfos, loadAllResolvedTypeRefs(db));
    let callEdges = rawCallEdges;
    let typeEdges = rawTypeEdges;
    let excludedWeakTypeEdges: ExcludedWeakTypeEdge[] = [];

    if (compilationUnits && compilationUnits.length > 0) {
      const partitioned = filterBackwardCrossUnitTypeEdges({
        units: compilationUnits,
        sourceRoot,
        symbols: symInfos,
        callEdges: rawCallEdges,
        typeEdges: rawTypeEdges,
        fileIdToPath,
      });
      callEdges = partitioned.filteredCallEdges;
      typeEdges = partitioned.filteredTypeEdges;
      excludedWeakTypeEdges = partitioned.excludedWeakTypeEdges;
    }

    const edges = mergeSymbolEdgeMaps(symInfos, callEdges, typeEdges);
    const symbolSCCs = excludedWeakTypeEdges.length > 0
      ? lore.findStronglyConnectedComponents(symInfos.map(s => s.id), edges)
      : lore.detectSymbolCycles(db);

    const linesPerStub = estimateLinesPerStub(targetLanguage, customPacks);
    const clusters = buildMigrationClusters(
      symInfos,
      symbolSCCs,
      edges,
      maxLinesPerTask,
      linesPerStub,
      fileIdToPath,
      fileIdToUnit,
    );

    const projected = projectClustersToTasks({
      clusters,
      fileIdToPath,
      targetLanguage,
      outputPath,
      sourceRoot,
      compilationUnits,
      fileToUnit,
      maxLinesPerTask,
      symbols: symInfos,
      symbolEdges: edges,
      callEdges,
      typeEdges,
      customPacks,
    });
    return {
      ...projected,
      ...(excludedWeakTypeEdges.length > 0 ? { excludedWeakTypeEdges } : {}),
    };
  } finally {
    db.close();
  }
}
