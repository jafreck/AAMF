/**
 * Projects call-graph clusters into MigrationTask[], dependency summaries,
 * KB metadata references, and validated compilation units.
 *
 * @module core/task-projector
 */

import { realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { CodebaseSummary } from '@jafreck/lore';
import type { MigrationTask, CompilationUnit } from '../agents/types.js';
import { computeClusterLines, type Cluster } from './scc-splitter.js';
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

function buildParityChecks(cluster: Cluster): string[] {
  const checks: string[] = [];
  checks.push('Function signatures preserved across source→target boundary');
  checks.push('All call sites to migrated symbols use correct argument types');
  if (cluster.symbols.some(s => s.kind === 'type' || s.kind === 'class' || s.kind === 'struct')) {
    checks.push('Type definitions preserve public field names and types');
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

function validateCompilationUnits(
  tasks: MigrationTask[],
  units: CompilationUnit[],
  sourceRoot: string,
): CompilationUnit[] {
  if (units.length === 0) return [];

  const clonedUnits = units.map(u => ({ ...u, dependsOn: [...u.dependsOn] }));

  const taskToUnit = new Map<string, string>();
  for (const task of tasks) {
    if (task.compilationUnit) taskToUnit.set(task.id, task.compilationUnit);
  }

  const actualCrossUnitDeps = new Map<string, Set<string>>();
  for (const task of tasks) {
    const myUnit = taskToUnit.get(task.id);
    if (!myUnit) continue;
    for (const depId of task.dependencies) {
      const depUnit = taskToUnit.get(depId);
      if (depUnit && depUnit !== myUnit) {
        const deps = actualCrossUnitDeps.get(myUnit) ?? new Set();
        deps.add(depUnit);
        actualCrossUnitDeps.set(myUnit, deps);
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
  const uncoveredFiles = [...allTaskFiles].filter(
    f => !coveredFiles.has(normalizeSourcePath(f, sourceRoot)),
  );
  if (uncoveredFiles.length > 0) {
    console.warn(
      `[task-graph-builder] ${uncoveredFiles.length} source file(s) appear in tasks but are not ` +
      `covered by any compilation unit: ${uncoveredFiles.slice(0, 10).join(', ')}` +
      (uncoveredFiles.length > 10 ? ` (+${uncoveredFiles.length - 10} more)` : ''),
    );
  }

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
      parityChecks: ['Function signatures preserved across source→target boundary'],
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
}): { tasks: MigrationTask[]; sccs: string[][]; compilationUnits: CompilationUnit[] } {
  const {
    clusters,
    fileIdToPath,
    targetLanguage,
    outputPath,
    sourceRoot,
    compilationUnits,
    fileToUnit,
  } = options;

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
        ? ['Type signatures match source definitions']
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

  const validatedUnits = validateCompilationUnits(tasks, compilationUnits ?? [], sourceRoot);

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

  // Micro-task elision
  elideMicroTasks(tasks);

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

function elideMicroTasks(tasks: MigrationTask[]): void {
  const MICRO_ELISION_LINES = 30;
  const taskIdx = new Map(tasks.map(t => [t.id, t]));

  const dependants = new Map<string, Set<string>>();
  for (const t of tasks) {
    for (const dep of t.dependencies) {
      if (!dependants.has(dep)) dependants.set(dep, new Set());
      dependants.get(dep)!.add(t.id);
    }
  }

  const microTaskIds = new Set<string>();
  for (const t of tasks) {
    if (t.name.startsWith('[stubs]')) continue;
    const tLines = t.totalLines ?? 0;
    if (tLines > MICRO_ELISION_LINES || tLines === 0) continue;
    const numDependants = dependants.get(t.id)?.size ?? 0;
    if (numDependants > 10) continue;
    microTaskIds.add(t.id);
  }

  const elisionIds = new Set<string>();
  for (const task of tasks) {
    if (microTaskIds.has(task.id)) continue;
    const pending = task.dependencies.filter(dependency => microTaskIds.has(dependency));
    while (pending.length > 0) {
      const dependency = pending.pop()!;
      if (elisionIds.has(dependency)) continue;
      elisionIds.add(dependency);
      const nested = taskIdx.get(dependency)?.dependencies ?? [];
      pending.push(...nested.filter(candidate => microTaskIds.has(candidate)));
    }
  }

  if (elisionIds.size === 0) return;

  for (const consumer of tasks) {
    if (elisionIds.has(consumer.id)) continue;
    const expandedDependencies = new Set<string>();
    const absorbedRefs = new Set<string>();
    const visited = new Set<string>();
    const expand = (dependency: string): void => {
      if (!elisionIds.has(dependency)) {
        if (dependency !== consumer.id) expandedDependencies.add(dependency);
        return;
      }
      if (visited.has(dependency)) return;
      visited.add(dependency);
      const elided = taskIdx.get(dependency);
      if (!elided) return;
      for (const symbol of elided.symbols ?? []) {
        absorbedRefs.add(`kb/${symbol.file}#L${symbol.startLine}-L${symbol.endLine}`);
      }
      for (const nestedDependency of elided.dependencies) expand(nestedDependency);
    };

    for (const dependency of consumer.dependencies) expand(dependency);
    consumer.dependencies = [...expandedDependencies].sort();
    for (const ref of [...absorbedRefs].sort()) {
      if (!consumer.knowledgeBaseRef.includes(ref)) {
        consumer.knowledgeBaseRef += ', ' + ref;
      }
    }
  }

  const remaining = tasks.filter(t => !elisionIds.has(t.id));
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
