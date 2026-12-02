/**
 * Projects call-graph clusters into MigrationTask[], dependency summaries,
 * KB metadata references, and validated compilation units.
 *
 * @module core/task-projector
 */

import { realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { computeNonOverlappingLines, type CodebaseSummary } from '@jafreck/lore';
import type { MigrationTask, CompilationUnit } from '../agents/types.js';
import { computeClusterLines, type Cluster, type SymbolInfo } from './scc-splitter.js';
import { findSCCs } from './graph-clustering.js';

/** A module in the condensed dependency summary for the planner agent. */
export interface CondensedModule {
  /** Stable cluster identifier. */
  id: string;
  /** Source files that contain symbols in this cluster. */
  files: string[];
  /** Total lines covered by the cluster's symbols. */
  lines: number;
  /** Number of symbols in the cluster. */
  symbolCount: number;
  /** Symbol names (up to 20 representative names). */
  symbols: string[];
  /** IDs of other modules this one depends on. */
  dependsOn: string[];
}

export interface DependencySummary {
  fileCount: number;
  totalLines: number;
  /** Condensed modules derived from call-graph clustering. */
  modules: CondensedModule[];
  /** Weakly-connected components of the module graph. */
  connectedComponents: Array<{ moduleIds: string[]; totalLines: number }>;
  /** Module-level SCCs (cyclic dependency groups). */
  sccs: string[][];
  /** Per-file metrics for context. */
  fileMetrics: Record<string, { lines: number; symbolCount: number }>;
}

const LANGUAGE_EXTENSIONS: Record<string, string> = {
  rust: '.rs', typescript: '.ts', javascript: '.js', csharp: '.cs', 'c#': '.cs',
  python: '.py', go: '.go', golang: '.go', java: '.java', kotlin: '.kt',
  swift: '.swift', cpp: '.cpp', c: '.c',
};

const SRC_SUBDIR_LANGUAGES = new Set(['rust', 'typescript', 'javascript']);

export function normalizeSourcePath(sourcePath: string, sourceRoot: string): string {
  let relativePath = sourcePath.replace(/\\/g, '/');
  const rawRoot = sourceRoot.replace(/\\/g, '/');
  const candidateRoots = [rawRoot];
  try {
    const canonicalRoot = realpathSync(sourceRoot).replace(/\\/g, '/');
    if (canonicalRoot !== rawRoot) candidateRoots.push(canonicalRoot);
  } catch {
    // Non-existent synthetic sourceRoot in unit tests — use raw sourceRoot only.
  }
  for (const root of candidateRoots) {
    const normalizedRoot = root.endsWith('/') ? root.slice(0, -1) : root;
    if (relativePath === normalizedRoot) {
      relativePath = '';
      break;
    }
    if (relativePath.startsWith(`${normalizedRoot}/`)) {
      relativePath = relativePath.slice(normalizedRoot.length + 1);
      break;
    }
  }
  const normalized = posix.normalize(relativePath).replace(/^\.\//, '');
  return normalized === '.' ? '' : normalized;
}

function normalizeUnitTargetPath(targetPath: string): string {
  const cleaned = targetPath.replace(/\\/g, '/').trim();
  const normalized = posix.normalize(cleaned).replace(/\/+$/, '');
  return normalized === '' || normalized === '.' ? '.' : normalized.replace(/^\.\//, '');
}

export function mapSourceToTargetForUnit(
  sourcePath: string,
  targetLanguage: string,
  outputPath: string,
  sourceRoot: string,
  unit?: CompilationUnit,
): string {
  const lang = targetLanguage.toLowerCase();
  const ext = LANGUAGE_EXTENSIONS[lang] ?? `.${targetLanguage}`;
  const relativePath = normalizeSourcePath(sourcePath, sourceRoot);
  const dotIdx = relativePath.lastIndexOf('.');
  const lastSlash = relativePath.lastIndexOf('/');
  const stem = dotIdx > lastSlash ? relativePath.slice(0, dotIdx) : relativePath;

  if (!unit) {
    return `${outputPath}/${stem}${ext}`.replace(/\/\//g, '/');
  }

  const normalizedTargetPath = normalizeUnitTargetPath(unit.targetPath);
  const unitDir = normalizedTargetPath === '.'
    ? outputPath
    : join(outputPath, normalizedTargetPath);

  if (SRC_SUBDIR_LANGUAGES.has(lang)) {
    const srcRelativeStem = stem.startsWith('src/') ? stem.slice('src/'.length) : stem;
    return join(unitDir, 'src', `${srcRelativeStem}${ext}`);
  }

  return join(unitDir, `${stem}${ext}`);
}

function fileBaseName(path: string): string {
  const lastSlash = path.lastIndexOf('/');
  const name = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
  const dotIdx = name.lastIndexOf('.');
  return dotIdx >= 0 ? name.slice(0, dotIdx) : name;
}

function estimateComplexity(lineCount: number): 'simple' | 'moderate' | 'complex' {
  if (lineCount <= 100) return 'simple';
  if (lineCount <= 300) return 'moderate';
  return 'complex';
}

function describeCluster(cluster: Cluster, fileIdToPath: Map<number, string>): string {
  const files = new Set<string>();
  for (const sym of cluster.symbols) {
    const path = fileIdToPath.get(sym.fileId);
    if (path) files.add(path);
  }
  const fileList = [...files].sort();
  const symNames = cluster.symbols.slice(0, 5).map(s => s.name).join(', ');
  if (fileList.length === 1) {
    return `Migrate ${symNames} from ${fileList[0]}`;
  }
  return `Migrate ${symNames} across ${fileList.length} file(s)`;
}

function buildAcceptanceCriteria(cluster: Cluster): string[] {
  const criteria: string[] = [];
  const symbolNames = cluster.symbols.map(s => s.name).slice(0, 10);
  if (symbolNames.length > 0) {
    criteria.push(`All symbols correctly migrated: ${symbolNames.join(', ')}`);
  }
  criteria.push('Call-site signatures match upstream dependency contracts');
  criteria.push('Target code compiles without type errors');

  const hasFunctions = cluster.symbols.some(
    s => s.kind === 'function' || s.kind === 'method',
  );
  if (hasFunctions) {
    criteria.push(
      'Every function body is fully implemented — no stubs, TODOs, unimplemented!() macros, or placeholder logic',
    );
    criteria.push(
      'Behavioral equivalence: for all reachable inputs, the migrated code produces the same observable outputs, side effects, and error conditions as the source — using idiomatic target-language patterns (different types, signatures, and error models are expected)',
    );
    criteria.push(
      'Implementation depth matches source complexity — if the source performs a non-trivial transformation (compression, hashing, encryption, codec logic, etc.), the target must perform an equivalently non-trivial computation, not a pass-through or synthetic wrapper',
    );
  }
  return criteria;
}

const BEHAVIORAL_PARITY_CHECK =
  'Public operations and behaviors match source semantics using idiomatic target signatures';

function buildParityChecks(cluster: Cluster): string[] {
  const checks: string[] = [];
  checks.push(BEHAVIORAL_PARITY_CHECK);
  checks.push('All call sites to migrated symbols conform to target API contracts');
  if (cluster.symbols.some(s => s.kind === 'type' || s.kind === 'class' || s.kind === 'struct')) {
    checks.push('Type definitions represent source data invariants using idiomatic target types');
  }

  const hasFunctions = cluster.symbols.some(
    s => s.kind === 'function' || s.kind === 'method',
  );
  if (hasFunctions) {
    checks.push(
      'All source code paths and branches are reachable in the target — no dead dispatch or unreachable algorithm branches',
    );
    checks.push(
      'No hollow implementations: functions must produce non-trivial, input-dependent output matching the source semantics (not zeros, defaults, or pass-through copies)',
    );
    checks.push(
      'Internal call chains are wired end-to-end — public entry points transitively invoke the same algorithmic stages as the source (e.g., a compressor must call encoding, matching, and entropy stages, not return the input with framing)',
    );
  }
  return checks;
}

/**
 * Build a lookup map from source path (both raw and normalized relative to `sourceRoot`)
 * to compilation unit ID, rejecting duplicate unit IDs and conflicting file assignments.
 */
export function buildFileToUnitMap(
  units: CompilationUnit[],
  sourceRoot: string,
): Map<string, string> {
  const fileToUnit = new Map<string, string>();
  const normalizedOwner = new Map<string, string>();
  const seenUnitIds = new Set<string>();

  for (const unit of units) {
    if (seenUnitIds.has(unit.id)) {
      throw new Error(`Duplicate compilation unit ID "${unit.id}"`);
    }
    seenUnitIds.add(unit.id);

    for (const sf of unit.sourceFiles) {
      const normalized = normalizeSourcePath(sf, sourceRoot);
      const existingOwner = normalizedOwner.get(normalized);
      if (existingOwner !== undefined && existingOwner !== unit.id) {
        throw new Error(
          `Duplicate compilation unit assignment for source file "${normalized}": ` +
          `assigned to both "${existingOwner}" and "${unit.id}"`,
        );
      }
      normalizedOwner.set(normalized, unit.id);
      fileToUnit.set(sf, unit.id);
      fileToUnit.set(normalized, unit.id);
    }
  }

  return fileToUnit;
}

/**
 * Validate structural integrity of a compilation-unit dependency graph:
 * - unique unit IDs
 * - no self-dependencies
 * - no unknown `dependsOn` IDs
 * - strictly acyclic (no compilation-unit SCCs)
 */
export function validateCompilationUnitGraph(units: CompilationUnit[]): void {
  if (units.length === 0) return;

  const validUnitIds = new Set<string>();
  for (const unit of units) {
    if (validUnitIds.has(unit.id)) {
      throw new Error(`Duplicate compilation unit ID "${unit.id}"`);
    }
    validUnitIds.add(unit.id);
  }

  const adjacency = new Map<string, string[]>();
  for (const unit of units) {
    for (const depId of unit.dependsOn) {
      if (depId === unit.id) {
        throw new Error(`Compilation unit "${unit.id}" cannot depend on itself`);
      }
      if (!validUnitIds.has(depId)) {
        throw new Error(`Compilation unit "${unit.id}" declares unknown dependency "${depId}"`);
      }
    }
    adjacency.set(unit.id, [...new Set(unit.dependsOn)].sort());
  }

  const cycles = findSCCs(units.map(u => u.id), adjacency);
  if (cycles.length > 0) {
    const formatted = cycles
      .map(scc => [...scc].sort().join(' <-> '))
      .sort()
      .join('; ');
    throw new Error(
      `Compilation unit dependency cycle detected: ${formatted}`,
    );
  }
}

export function validateCompilationUnits(
  tasks: MigrationTask[],
  units: CompilationUnit[],
  sourceRoot: string,
  edgeContext?: {
    symbols: SymbolInfo[];
    symbolEdges: Map<number, Set<number>>;
    fileIdToPath: Map<number, string>;
  },
): CompilationUnit[] {
  if (units.length === 0) return [];

  const fileToUnit = buildFileToUnitMap(units, sourceRoot);
  const lookupUnitId = (sf: string): string | undefined =>
    fileToUnit.get(sf) ?? fileToUnit.get(normalizeSourcePath(sf, sourceRoot));

  const clonedUnits = units.map(u => ({
    ...u,
    sourceFiles: [...u.sourceFiles],
    dependsOn: [...new Set(u.dependsOn)].sort(),
  }));

  // Validate declared unit IDs and declared dependsOn references upfront
  const validUnitIds = new Set(clonedUnits.map(u => u.id));
  for (const unit of clonedUnits) {
    for (const depId of unit.dependsOn) {
      if (depId === unit.id) {
        throw new Error(`Compilation unit "${unit.id}" cannot depend on itself`);
      }
      if (!validUnitIds.has(depId)) {
        throw new Error(`Compilation unit "${unit.id}" declares unknown dependency "${depId}"`);
      }
    }
  }

  const actualCrossUnitDeps = new Map<string, Set<string>>();
  const recordCrossUnitDep = (fromUnit: string | undefined, toUnit: string | undefined): void => {
    if (!fromUnit || !toUnit || fromUnit === toUnit) return;
    let deps = actualCrossUnitDeps.get(fromUnit);
    if (!deps) {
      deps = new Set();
      actualCrossUnitDeps.set(fromUnit, deps);
    }
    deps.add(toUnit);
  };

  if (edgeContext) {
    const symToUnit = new Map<number, string>();
    for (const sym of edgeContext.symbols) {
      const path = edgeContext.fileIdToPath.get(sym.fileId);
      if (!path) continue;
      const unitId = lookupUnitId(path);
      if (unitId) symToUnit.set(sym.id, unitId);
    }
    for (const [fromSym, toSyms] of edgeContext.symbolEdges) {
      const fromUnit = symToUnit.get(fromSym);
      if (!fromUnit) continue;
      for (const toSym of toSyms) {
        recordCrossUnitDep(fromUnit, symToUnit.get(toSym));
      }
    }
  } else {
    const taskUnits = new Map<string, Set<string>>();
    for (const task of tasks) {
      const unitsForTask = new Set<string>();
      for (const sf of task.sourceFiles) {
        const u = lookupUnitId(sf);
        if (u) unitsForTask.add(u);
      }
      if (unitsForTask.size === 0 && task.compilationUnit) {
        unitsForTask.add(task.compilationUnit);
      }
      taskUnits.set(task.id, unitsForTask);
    }
    for (const task of tasks) {
      const fromUnits = taskUnits.get(task.id);
      if (!fromUnits) continue;
      for (const depId of task.dependencies) {
        const toUnits = taskUnits.get(depId);
        if (!toUnits) continue;
        for (const fromUnit of fromUnits) {
          for (const toUnit of toUnits) {
            recordCrossUnitDep(fromUnit, toUnit);
          }
        }
      }
    }
  }

  const unitMap = new Map(clonedUnits.map(u => [u.id, u]));
  for (const [unitId, actualDeps] of actualCrossUnitDeps) {
    const unit = unitMap.get(unitId);
    if (!unit) continue;
    const declaredSet = new Set(unit.dependsOn);
    for (const dep of actualDeps) {
      if (!declaredSet.has(dep)) unit.dependsOn.push(dep);
    }
    unit.dependsOn.sort();
  }

  // Detect source files from tasks not covered by any compilation unit
  const coveredFiles = new Set<string>();
  for (const unit of clonedUnits) {
    for (const sf of unit.sourceFiles) {
      coveredFiles.add(normalizeSourcePath(sf, sourceRoot));
    }
  }
  const allTaskFiles = new Set<string>();
  for (const task of tasks) {
    for (const sf of task.sourceFiles) allTaskFiles.add(sf);
  }
  const uncoveredFiles = [...allTaskFiles]
    .filter(f => !coveredFiles.has(normalizeSourcePath(f, sourceRoot)))
    .sort();
  if (uncoveredFiles.length > 0) {
    const sample = uncoveredFiles.slice(0, 10).join(', ');
    const suffix = uncoveredFiles.length > 10 ? ` (+${uncoveredFiles.length - 10} more)` : '';
    throw new Error(
      `Compilation unit validation failed: ${uncoveredFiles.length} source file(s) appear in tasks ` +
      `but are not covered by any compilation unit: ${sample}${suffix}`,
    );
  }

  // Verify the enriched compilation-unit dependency graph is strictly acyclic
  validateCompilationUnitGraph(clonedUnits);

  return clonedUnits;
}

/**
 * Project Lore's `CodebaseSummary` directly into AAMF's `DependencySummary`.
 */
export function projectLoreCodebaseSummary(summary: CodebaseSummary): DependencySummary {
  const modules: CondensedModule[] = summary.modules.map(m => ({
    id: `c${m.id}`,
    files: m.files,
    lines: m.totalLines,
    symbolCount: m.symbolCount,
    symbols: m.symbols,
    dependsOn: m.dependsOn.map(depId => `c${depId}`),
  }));

  const moduleLinesById = new Map<number, number>(summary.modules.map(m => [m.id, m.totalLines]));
  const inMultiCc = new Set<number>();
  const connectedComponents: Array<{ moduleIds: string[]; totalLines: number }> = [];

  for (const cc of summary.connectedComponents) {
    for (const id of cc) inMultiCc.add(id);
    connectedComponents.push({
      moduleIds: cc.map(id => `c${id}`),
      totalLines: cc.reduce((sum, id) => sum + (moduleLinesById.get(id) ?? 0), 0),
    });
  }
  for (const m of summary.modules) {
    if (!inMultiCc.has(m.id)) {
      connectedComponents.push({
        moduleIds: [`c${m.id}`],
        totalLines: m.totalLines,
      });
    }
  }

  return {
    fileCount: summary.totalFiles,
    totalLines: summary.totalLines,
    modules,
    connectedComponents,
    sccs: summary.cyclicGroups.map(group => group.map(id => `c${id}`)),
    fileMetrics: summary.fileMetrics,
  };
}

/**
 * Fallback task projection when the Lore symbol table is empty: one task per file.
 */
export function projectEmptySymbolTasks(
  files: Array<{ path: string }>,
  targetLanguage: string,
  outputPath: string,
  sourceRoot: string,
  fileToUnit: Map<string, string>,
  compilationUnits?: CompilationUnit[],
): MigrationTask[] {
  const unitById = new Map((compilationUnits ?? []).map(u => [u.id, u]));
  return files.map((f, idx) => {
    const unitId = fileToUnit.get(f.path) ?? fileToUnit.get(normalizeSourcePath(f.path, sourceRoot));
    const unit = unitId ? unitById.get(unitId) : undefined;
    const targetFile = mapSourceToTargetForUnit(f.path, targetLanguage, outputPath, sourceRoot, unit);
    return {
      id: `task-${idx}-0`,
      name: fileBaseName(f.path),
      sourceFiles: [f.path],
      targetFiles: [targetFile],
      knowledgeBaseRef: `kb/${f.path}`,
      dependencies: [],
      complexity: 'simple' as const,
      description: `Migrate ${f.path}`,
      acceptanceCriteria: ['Target code compiles without type errors'],
      parityChecks: [BEHAVIORAL_PARITY_CHECK],
      ...(unitId ? { compilationUnit: unitId } : {}),
    };
  });
}

/**
 * Project clusters into MigrationTask[], resolve dependency edges, fix
 * unreachable tasks, elide micro-tasks, validate compilation units, and
 * compute task-level SCCs (absorbing orphan stubs tasks).
 */
export function projectClustersToTasks(options: {
  clusters: Cluster[];
  fileIdToPath: Map<number, string>;
  targetLanguage: string;
  outputPath: string;
  sourceRoot: string;
  compilationUnits?: CompilationUnit[];
  fileToUnit: Map<string, string>;
  maxLinesPerTask?: number;
  symbols?: SymbolInfo[];
  symbolEdges?: Map<number, Set<number>>;
}): { tasks: MigrationTask[]; sccs: string[][]; compilationUnits: CompilationUnit[] } {
  const {
    clusters,
    fileIdToPath,
    targetLanguage,
    outputPath,
    sourceRoot,
    compilationUnits,
    fileToUnit,
    maxLinesPerTask,
    symbols,
    symbolEdges,
  } = options;

  const missingFileIds = new Set<number>();
  for (const cluster of clusters) {
    for (const sym of cluster.symbols) {
      if (!fileIdToPath.has(sym.fileId)) {
        missingFileIds.add(sym.fileId);
      }
    }
  }
  if (missingFileIds.size > 0) {
    const sample = [...missingFileIds].slice(0, 10).join(', ');
    throw new Error(
      `Cannot project tasks: ${missingFileIds.size} symbol file ID(s) missing from file table (${sample})`,
    );
  }

  const tasks: MigrationTask[] = [];
  const clusterIdToTaskId = new Map<string, string>();
  const unitById = new Map((compilationUnits ?? []).map(u => [u.id, u]));
  const lookupUnitId = (sf: string): string | undefined =>
    fileToUnit.get(sf) ?? fileToUnit.get(normalizeSourcePath(sf, sourceRoot));

  for (let i = 0; i < clusters.length; i++) {
    const cluster = clusters[i]!;
    const taskId = `task-${i}-0`;
    clusterIdToTaskId.set(cluster.id, taskId);

    const clusterFiles = new Set<string>();
    for (const sym of cluster.symbols) {
      const path = fileIdToPath.get(sym.fileId);
      if (path) clusterFiles.add(path);
    }
    const sourceFiles = [...clusterFiles].sort();

    const targetFiles = sourceFiles.map(sf => {
      const sfUnitId = lookupUnitId(sf);
      const sfUnit = sfUnitId ? unitById.get(sfUnitId) : undefined;
      return mapSourceToTargetForUnit(sf, targetLanguage, outputPath, sourceRoot, sfUnit);
    });
    const uniqueTargets = [...new Set(targetFiles)];

    // Determine compilation unit (majority vote if cluster spans multiple files)
    let unitId: string | undefined;
    if (compilationUnits) {
      const unitCounts = new Map<string, number>();
      for (const sf of sourceFiles) {
        const u = lookupUnitId(sf);
        if (u) unitCounts.set(u, (unitCounts.get(u) ?? 0) + 1);
      }
      if (unitCounts.size > 0) {
        unitId = [...unitCounts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
      }
    }

    // Compute per-file line ranges for all tasks
    const fileRanges: Record<string, { start: number; end: number }> = {};
    for (const sym of cluster.symbols) {
      const path = fileIdToPath.get(sym.fileId);
      if (!path) continue;
      const existing = fileRanges[path];
      if (existing) {
        existing.start = Math.min(existing.start, sym.startLine);
        existing.end = Math.max(existing.end, sym.endLine);
      } else {
        fileRanges[path] = { start: sym.startLine, end: sym.endLine };
      }
    }

    // lineRange: single-file = exact range; multi-file = primary file range
    let lineRange: { start: number; end: number } | undefined;
    if (clusterFiles.size === 1) {
      const onlyFile = sourceFiles[0]!;
      lineRange = fileRanges[onlyFile];
    } else if (sourceFiles.length > 0) {
      let bestFile: string | undefined;
      let bestSpan = 0;
      for (const [file, range] of Object.entries(fileRanges)) {
        const span = range.end - range.start + 1;
        if (span > bestSpan) { bestSpan = span; bestFile = file; }
      }
      if (bestFile) lineRange = fileRanges[bestFile];
    }

    const symbolNames = cluster.symbols.map(s => s.name);
    const repNames = symbolNames.slice(0, 5).join(', ');
    const isStubs = cluster.isStubs === true;
    const taskName = isStubs
      ? `[stubs] ${repNames}${symbolNames.length > 5 ? ` (+${symbolNames.length - 5})` : ''}`
      : cluster.symbols.length === 1
        ? cluster.symbols[0]!.name
        : `${repNames}${symbolNames.length > 5 ? ` (+${symbolNames.length - 5})` : ''}`;

    const symbolEntries = cluster.symbols.map(s => ({
      name: s.name,
      kind: s.kind,
      file: fileIdToPath.get(s.fileId) ?? `file:${s.fileId}`,
      startLine: s.startLine,
      endLine: s.endLine,
    }));
    const totalLines = isStubs ? cluster.totalLines : computeClusterLines(cluster.symbols);

    const kbRef = symbolEntries
      .map(s => `kb/${s.file}#L${s.startLine}-L${s.endLine}`)
      .filter((v, idx, a) => a.indexOf(v) === idx)
      .join(', ');

    tasks.push({
      id: taskId,
      name: taskName,
      sourceFiles,
      targetFiles: uniqueTargets,
      knowledgeBaseRef: kbRef,
      dependencies: [], // populated below
      complexity: isStubs ? 'simple' : estimateComplexity(cluster.totalLines),
      description: isStubs
        ? `Emit type signatures and placeholder function bodies for ${symbolNames.length} symbols`
        : describeCluster(cluster, fileIdToPath),
      acceptanceCriteria: isStubs
        ? ['All type definitions and function signatures are present', 'All function bodies are placeholders (no real implementation)']
        : buildAcceptanceCriteria(cluster),
      parityChecks: isStubs
        ? ['Type definitions and stub signatures represent source API contracts idiomatically']
        : buildParityChecks(cluster),
      symbols: symbolEntries,
      totalLines,
      ...(lineRange ? { lineRange } : {}),
      ...(Object.keys(fileRanges).length > 1 ? { fileRanges } : {}),
      ...(unitId ? { compilationUnit: unitId } : {}),
    });
  }

  // Populate inter-task dependencies from inter-cluster edges
  const taskMap = new Map(tasks.map(t => [t.id, t]));
  for (const cluster of clusters) {
    const taskId = clusterIdToTaskId.get(cluster.id)!;
    const task = taskMap.get(taskId)!;
    const deps = new Set<string>();
    for (const depClusterId of cluster.dependencies) {
      const depTaskId = clusterIdToTaskId.get(depClusterId);
      if (depTaskId && depTaskId !== taskId) deps.add(depTaskId);
    }
    task.dependencies = [...deps].sort();
  }

  // Assert task ID uniqueness
  const seenIds = new Set<string>();
  for (const t of tasks) {
    if (seenIds.has(t.id)) {
      throw new Error(
        `Duplicate task ID "${t.id}" detected after clustering — this is a ` +
        `bug in the task graph builder. Please report it.`,
      );
    }
    seenIds.add(t.id);
  }

  // Fix unreachable tasks by breaking one cycle edge per isolated component
  fixUnreachableTasks(tasks);

  // Micro-task elision (preserves unique symbol ownership across tasks)
  elideMicroTasks(tasks, maxLinesPerTask);

  const validatedUnits = validateCompilationUnits(
    tasks,
    compilationUnits ?? [],
    sourceRoot,
    symbols && symbolEdges ? { symbols, symbolEdges, fileIdToPath } : undefined,
  );

  // Detect task-level SCCs and absorb orphan stubs tasks
  const sccs = detectTaskSCCsWithStubs(tasks);

  return { tasks, sccs, compilationUnits: validatedUnits };
}

function fixUnreachableTasks(tasks: MigrationTask[]): void {
  const rootTaskIds = new Set(tasks.filter(t => t.dependencies.length === 0).map(t => t.id));
  const dependantsMap = new Map<string, string[]>();
  for (const t of tasks) {
    for (const dep of t.dependencies) {
      const list = dependantsMap.get(dep) ?? [];
      list.push(t.id);
      dependantsMap.set(dep, list);
    }
  }
  const reachable = new Set<string>();
  const bfsQueue = [...rootTaskIds];
  while (bfsQueue.length > 0) {
    const tid = bfsQueue.shift()!;
    if (reachable.has(tid)) continue;
    reachable.add(tid);
    for (const did of (dependantsMap.get(tid) ?? [])) {
      if (!reachable.has(did)) bfsQueue.push(did);
    }
  }
  const unreachableTasks = tasks.filter(t => !reachable.has(t.id));
  if (unreachableTasks.length === 0) return;

  const unreachableIds = new Set(unreachableTasks.map(t => t.id));
  const broken = new Set<string>();
  for (const t of unreachableTasks) {
    if (broken.has(t.id)) continue;
    const internalDeps = t.dependencies.filter(d => unreachableIds.has(d));
    if (internalDeps.length === t.dependencies.length && internalDeps.length > 0) {
      t.dependencies = t.dependencies.slice(1);
      const componentQueue = [t.id];
      while (componentQueue.length > 0) {
        const cid = componentQueue.shift()!;
        if (broken.has(cid)) continue;
        broken.add(cid);
        for (const other of unreachableTasks) {
          if (other.dependencies.includes(cid)) componentQueue.push(other.id);
        }
      }
    }
  }
}

function computeTaskSymbolLines(
  symbols: NonNullable<MigrationTask['symbols']>,
): number {
  if (symbols.length === 0) return 0;
  const fileIds = new Map<string, number>();
  let nextFileId = 1;
  const spans = symbols.map(sym => {
    let fileId = fileIds.get(sym.file);
    if (fileId === undefined) {
      fileId = nextFileId++;
      fileIds.set(sym.file, fileId);
    }
    return { fileId, startLine: sym.startLine, endLine: sym.endLine };
  });
  return computeNonOverlappingLines(spans);
}

function recomputeTaskRangesFromSymbols(task: MigrationTask): void {
  const syms = task.symbols ?? [];
  if (syms.length === 0) return;

  const fileRanges: Record<string, { start: number; end: number }> = {};
  for (const sym of syms) {
    const existing = fileRanges[sym.file];
    if (existing) {
      existing.start = Math.min(existing.start, sym.startLine);
      existing.end = Math.max(existing.end, sym.endLine);
    } else {
      fileRanges[sym.file] = { start: sym.startLine, end: sym.endLine };
    }
  }

  const files = Object.keys(fileRanges);
  if (files.length === 1) {
    task.lineRange = fileRanges[files[0]!];
    delete task.fileRanges;
  } else if (files.length > 1) {
    task.fileRanges = fileRanges;
    let bestFile: string | undefined;
    let bestSpan = 0;
    for (const [file, range] of Object.entries(fileRanges)) {
      const span = range.end - range.start + 1;
      if (span > bestSpan) {
        bestSpan = span;
        bestFile = file;
      }
    }
    if (bestFile) {
      task.lineRange = fileRanges[bestFile];
    }
  }
}

function mergeElidedIntoOwner(owner: MigrationTask, elided: MigrationTask): void {
  const combinedSymbols = [...(owner.symbols ?? []), ...(elided.symbols ?? [])];
  if (combinedSymbols.length > 0) {
    owner.symbols = combinedSymbols;
  }

  owner.sourceFiles = [...new Set([...owner.sourceFiles, ...elided.sourceFiles])].sort();
  owner.targetFiles = [...new Set([...owner.targetFiles, ...elided.targetFiles])].sort();

  recomputeTaskRangesFromSymbols(owner);

  const combinedLines = combinedSymbols.length > 0
    ? computeTaskSymbolLines(combinedSymbols)
    : (owner.totalLines ?? 0) + (elided.totalLines ?? 0);
  owner.totalLines = combinedLines;
  owner.complexity = estimateComplexity(combinedLines);

  const absorbedRefs = new Set<string>();
  for (const sym of elided.symbols ?? []) {
    absorbedRefs.add(`kb/${sym.file}#L${sym.startLine}-L${sym.endLine}`);
  }
  for (const ref of [...absorbedRefs].sort()) {
    if (!owner.knowledgeBaseRef.includes(ref)) {
      owner.knowledgeBaseRef = owner.knowledgeBaseRef
        ? `${owner.knowledgeBaseRef}, ${ref}`
        : ref;
    }
  }

  // Merge parity checks and acceptance criteria while keeping symbol summary current
  for (const check of elided.parityChecks) {
    if (!owner.parityChecks.includes(check)) {
      owner.parityChecks.push(check);
    }
  }
  const symbolPrefix = 'All symbols correctly migrated: ';
  const allSymNames = (owner.symbols ?? []).map(s => s.name).slice(0, 10);
  if (allSymNames.length > 0) {
    const symLine = `${symbolPrefix}${allSymNames.join(', ')}`;
    const existingIdx = owner.acceptanceCriteria.findIndex(c => c.startsWith(symbolPrefix));
    if (existingIdx >= 0) {
      owner.acceptanceCriteria[existingIdx] = symLine;
    } else {
      owner.acceptanceCriteria.unshift(symLine);
    }
  }
  for (const criterion of elided.acceptanceCriteria) {
    if (criterion.startsWith(symbolPrefix)) continue;
    if (!owner.acceptanceCriteria.includes(criterion)) {
      owner.acceptanceCriteria.push(criterion);
    }
  }
}

function elideMicroTasks(tasks: MigrationTask[], maxLinesPerTask?: number): void {
  const MICRO_ELISION_LINES = 30;
  const taskMap = new Map<string, MigrationTask>(tasks.map(t => [t.id, t]));
  const taskOrder = new Map<string, number>(tasks.map((t, idx) => [t.id, idx]));

  const dependants = new Map<string, Set<string>>();
  for (const t of tasks) {
    dependants.set(t.id, new Set());
  }
  for (const t of tasks) {
    for (const dep of t.dependencies) {
      dependants.get(dep)?.add(t.id);
    }
  }

  const canReach = (src: string, dst: string): boolean => {
    if (src === dst) return true;
    const visited = new Set<string>([src]);
    const queue: string[] = [];
    for (const dep of taskMap.get(src)?.dependencies ?? []) {
      if (dep === dst) return true;
      if (!visited.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++]!;
      for (const next of taskMap.get(curr)?.dependencies ?? []) {
        if (next === dst) return true;
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  };

  // True iff `src` can reach `dst` via a directed path of length >= 2 (not using the direct edge src -> dst).
  const hasIndirectPath = (src: string, dst: string): boolean => {
    const srcDeps = taskMap.get(src)?.dependencies;
    if (!srcDeps || srcDeps.length === 0) return false;
    const visited = new Set<string>([src]);
    const queue: string[] = [];
    for (const dep of srcDeps) {
      if (dep !== dst && !visited.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++]!;
      for (const next of taskMap.get(curr)?.dependencies ?? []) {
        if (next === dst) return true;
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  };

  const isInCycle = (id: string): boolean => {
    for (const dep of taskMap.get(id)?.dependencies ?? []) {
      if (canReach(dep, id)) return true;
    }
    return false;
  };

  const isMicroCandidate = (t: MigrationTask): boolean => {
    if (t.name.startsWith('[stubs]')) return false;
    const tLines = t.totalLines ?? 0;
    if (tLines <= 0 || tLines > MICRO_ELISION_LINES) return false;
    const depSet = dependants.get(t.id);
    if (!depSet || depSet.size === 0 || depSet.size > 10) return false;
    return true;
  };

  const foldIntoOwner = (elided: MigrationTask, owner: MigrationTask): void => {
    const elidedDependants = [...(dependants.get(elided.id) ?? [])];

    // Transfer symbols, files, ranges, totalLines, and metadata to the single owner
    mergeElidedIntoOwner(owner, elided);

    // Owner inherits elided's dependencies (excluding itself and elided)
    const ownerDeps = new Set(owner.dependencies);
    ownerDeps.delete(elided.id);
    for (const dep of elided.dependencies) {
      if (dep !== owner.id && dep !== elided.id && taskMap.has(dep)) {
        ownerDeps.add(dep);
      }
    }
    owner.dependencies = [...ownerDeps].sort();

    // Update reverse edges for elided's dependencies
    for (const dep of elided.dependencies) {
      const depConsumers = dependants.get(dep);
      if (!depConsumers) continue;
      depConsumers.delete(elided.id);
      if (dep !== owner.id) {
        depConsumers.add(owner.id);
      }
    }

    // Rewire every other consumer of elided to depend on the single owner
    const ownerConsumers = dependants.get(owner.id)!;
    for (const consumerId of elidedDependants) {
      if (consumerId === owner.id) continue;
      const consumer = taskMap.get(consumerId);
      if (!consumer) continue;
      const updated = new Set(consumer.dependencies);
      updated.delete(elided.id);
      if (consumerId !== owner.id) {
        updated.add(owner.id);
        ownerConsumers.add(consumerId);
      }
      consumer.dependencies = [...updated].sort();
    }

    dependants.delete(elided.id);
    taskMap.delete(elided.id);
  };

  let progress = true;
  while (progress) {
    progress = false;

    const microIds = new Set<string>();
    for (const t of taskMap.values()) {
      if (isMicroCandidate(t)) microIds.add(t.id);
    }
    if (microIds.size === 0) break;

    // Order micro-tasks top-down (those with no micro-task dependants first)
    // so chains like consumer -> outer -> inner fold outer into consumer first.
    const orderedCandidates = [...microIds].sort((a, b) => {
      const aHasMicroDependant = [...(dependants.get(a) ?? [])].some(d => microIds.has(d)) ? 1 : 0;
      const bHasMicroDependant = [...(dependants.get(b) ?? [])].some(d => microIds.has(d)) ? 1 : 0;
      return aHasMicroDependant - bHasMicroDependant || (taskOrder.get(a)! - taskOrder.get(b)!);
    });

    for (const candidateId of orderedCandidates) {
      const candidate = taskMap.get(candidateId);
      if (!candidate || !isMicroCandidate(candidate)) continue;
      if (isInCycle(candidateId)) continue;

      const consumerIds = [...(dependants.get(candidateId) ?? [])]
        .filter(cid => taskMap.has(cid))
        .sort((a, b) => {
          const aIsMicro = microIds.has(a) ? 1 : 0;
          const bIsMicro = microIds.has(b) ? 1 : 0;
          return aIsMicro - bIsMicro || (taskOrder.get(a)! - taskOrder.get(b)!);
        });

      let chosenOwner: MigrationTask | undefined;
      for (const cid of consumerIds) {
        const consumer = taskMap.get(cid)!;
        if (consumer.name.startsWith('[stubs]')) continue;
        if ((consumer.totalLines ?? 0) <= MICRO_ELISION_LINES) continue;
        if (consumer.compilationUnit !== candidate.compilationUnit) continue;

        if (maxLinesPerTask !== undefined) {
          const combinedSymbols = [...(consumer.symbols ?? []), ...(candidate.symbols ?? [])];
          const combinedLines = combinedSymbols.length > 0
            ? computeTaskSymbolLines(combinedSymbols)
            : (consumer.totalLines ?? 0) + (candidate.totalLines ?? 0);
          if (combinedLines > maxLinesPerTask) continue;
        }

        // Cycle safety: contracting consumer -> candidate into consumer creates
        // no cycle iff candidate cannot reach consumer and consumer has no
        // indirect path (>= 2 hops) to candidate.
        if (canReach(candidateId, cid)) continue;
        if (hasIndirectPath(cid, candidateId)) continue;

        chosenOwner = consumer;
        break;
      }

      if (chosenOwner) {
        foldIntoOwner(candidate, chosenOwner);
        progress = true;
        break;
      }
    }
  }

  const remaining = tasks.filter(t => taskMap.has(t.id));
  tasks.length = 0;
  tasks.push(...remaining);
}

function detectTaskSCCsWithStubs(tasks: MigrationTask[]): string[][] {
  const adjacency = new Map<string, string[]>();
  for (const t of tasks) adjacency.set(t.id, t.dependencies);
  const sccs = findSCCs(tasks.map(t => t.id), adjacency);

  // Absorb orphan stubs tasks into the SCCs they feed.
  const stubsTasks = new Set(
    tasks.filter(t => t.name.startsWith('[stubs]')).map(t => t.id),
  );
  if (stubsTasks.size > 0) {
    const taskToSccIdx = new Map<string, number>();
    for (let i = 0; i < sccs.length; i++) {
      for (const id of sccs[i]!) taskToSccIdx.set(id, i);
    }
    for (const stubsId of stubsTasks) {
      if (taskToSccIdx.has(stubsId)) continue;
      const dependants = tasks.filter(
        t => t.dependencies.includes(stubsId) && taskToSccIdx.has(t.id),
      );
      if (dependants.length === 0) continue;
      const sccIndices = new Set(dependants.map(t => taskToSccIdx.get(t.id)!));
      if (sccIndices.size === 1) {
        const sccIdx = [...sccIndices][0]!;
        sccs[sccIdx]!.push(stubsId);
        taskToSccIdx.set(stubsId, sccIdx);
      }
    }
  }

  return sccs;
}
