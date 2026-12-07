/**
 * Projects call-graph clusters into MigrationTask[], dependency summaries,
 * KB metadata references, and validated compilation units.
 *
 * @module core/task-projector
 */

import { realpathSync } from 'node:fs';
import { basename, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { computeNonOverlappingLines, type CodebaseSummary } from '@jafreck/lore';
import type { MigrationTask, CompilationUnit } from '../agents/types.js';
import { computeClusterLines, type Cluster, type SymbolInfo } from './scc-splitter.js';
import { findSCCs } from './graph-clustering.js';
import {
  computeTopologicalLayers,
  selectNonOverlappingBatch,
  stripSccInternalDependencies,
} from '../execution/task-graph.js';
import {
  getUnitRootBarrelRelPaths,
  isProtectedManifestFilename,
  resolveLanguageMetadata,
} from '../languages/metadata.js';
import type { LanguagePackOverrides } from '../languages/types.js';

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
  /** File-level runtime-call SCCs (multi-file cycles that must stay in a single compilation unit). */
  fileCallSccs?: string[][];
  /** Per-file metrics for context. */
  fileMetrics: Record<string, { lines: number; symbolCount: number }>;
}

export type CompilationUnitValidationReason =
  | 'cycle'
  | 'duplicate-id'
  | 'duplicate-file'
  | 'self-dependency'
  | 'unknown-dependency'
  | 'uncovered-files'
  | 'unsafe-path'
  | 'invalid-schema';

export interface CompilationUnitValidationErrorDetails {
  cycles?: string[][];
  offendingEdges?: string[];
  uncoveredFiles?: string[];
}

export class CompilationUnitValidationError extends Error {
  readonly reason: CompilationUnitValidationReason;
  readonly cycles?: string[][];
  readonly offendingEdges?: string[];
  readonly uncoveredFiles?: string[];

  constructor(
    reason: CompilationUnitValidationReason,
    message: string,
    details?: CompilationUnitValidationErrorDetails,
  ) {
    super(message);
    this.name = 'CompilationUnitValidationError';
    this.reason = reason;
    if (details?.cycles !== undefined) this.cycles = details.cycles;
    if (details?.offendingEdges !== undefined) this.offendingEdges = details.offendingEdges;
    if (details?.uncoveredFiles !== undefined) this.uncoveredFiles = details.uncoveredFiles;
  }
}

export function normalizeSourcePath(sourcePath: string, sourceRoot: string): string {
  const stripRoot = (candidatePath: string, roots: readonly string[]): string | undefined => {
    for (const root of roots) {
      const normalizedRoot = root.endsWith('/') ? root.slice(0, -1) : root;
      if (candidatePath === normalizedRoot) {
        return '';
      }
      if (candidatePath.startsWith(`${normalizedRoot}/`)) {
        return candidatePath.slice(normalizedRoot.length + 1);
      }
    }
    return undefined;
  };

  let relativePath = sourcePath.replace(/\\/g, '/');
  const rawRoot = sourceRoot.replace(/\\/g, '/');
  const candidateRoots = [rawRoot];
  const resolvedRoot = resolve(sourceRoot).replace(/\\/g, '/');
  if (!candidateRoots.includes(resolvedRoot)) candidateRoots.push(resolvedRoot);
  try {
    const canonicalRoot = realpathSync(sourceRoot).replace(/\\/g, '/');
    if (!candidateRoots.includes(canonicalRoot)) candidateRoots.push(canonicalRoot);
  } catch {
    // Non-existent synthetic sourceRoot in unit tests — use raw/resolved roots only.
  }

  const stripped = stripRoot(relativePath, candidateRoots);
  if (stripped !== undefined) {
    relativePath = stripped;
  } else if (isAbsolute(sourcePath)) {
    try {
      const canonicalPath = realpathSync(sourcePath).replace(/\\/g, '/');
      const strippedCanonical = stripRoot(canonicalPath, candidateRoots);
      if (strippedCanonical !== undefined) {
        relativePath = strippedCanonical;
      }
    } catch {
      // Non-existent synthetic sourcePath in unit tests.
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
  customPacks?: LanguagePackOverrides,
): string {
  const pack = resolveLanguageMetadata(targetLanguage, customPacks);
  const ext = pack.sourceExtension;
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

  if (pack.usesSrcSubdir) {
    const srcRelativeStem = stem.startsWith('src/') ? stem.slice('src/'.length) : stem;
    return join(unitDir, 'src', `${srcRelativeStem}${ext}`);
  }

  return join(unitDir, `${stem}${ext}`);
}

function isProtectedManifestFile(filePath: string, customPacks?: LanguagePackOverrides): boolean {
  return isProtectedManifestFilename(basename(filePath), customPacks);
}

function isUnitRootBarrelFile(
  candidate: string,
  unitRoot: string,
  customPacks?: LanguagePackOverrides,
): boolean {
  const rel = relative(unitRoot, candidate).replace(/\\/g, '/');
  return getUnitRootBarrelRelPaths(customPacks).has(rel);
}

function isWithinDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function resolveValidatedUnitTargetPath(
  rawTarget: string,
  resolvedOutputRoot: string,
  unitRoot: string,
  outputPath: string,
  customPacks?: LanguagePackOverrides,
): { resolved: string; outputRelativeJoin: string } | undefined {
  const trimmedTarget = rawTarget.trim().replace(/\\/g, '/');
  if (!trimmedTarget) return undefined;

  let candidate: string;
  if (isAbsolute(trimmedTarget)) {
    candidate = resolve(trimmedTarget);
  } else {
    const fromOutput = resolve(resolvedOutputRoot, trimmedTarget);
    candidate = isWithinDir(unitRoot, fromOutput)
      ? fromOutput
      : resolve(unitRoot, trimmedTarget);
  }

  if (!isWithinDir(resolvedOutputRoot, candidate) || !isWithinDir(unitRoot, candidate)) {
    return undefined;
  }
  if (isProtectedManifestFile(candidate, customPacks)) {
    return undefined;
  }

  const relFromOutput = relative(resolvedOutputRoot, candidate);
  return {
    resolved: candidate,
    outputRelativeJoin: join(outputPath, relFromOutput),
  };
}

export interface ContractSymbolTargetMappingInput {
  taskId?: string;
  sourceFile: string;
  symbols?: string[];
  targetFile: string;
  facadeFile?: string;
}

export interface ContractSourceMappingInput {
  unitId: string;
  targetPath: string;
  sourceFileMappings?: Record<string, string>;
  symbolTargetMappings?: ContractSymbolTargetMappingInput[];
}

interface ResolvedSymbolTargetMapping {
  targetFile: string;
  facadeFile?: string;
}

/**
 * Remap Phase 4 `MigrationTask.targetFiles` (and optional read-only `facadeFiles`)
 * using authoritative `symbolTargetMappings` and `sourceFileMappings` emitted by
 * Phase 3.5 `interface-contract-designer`.
 *
 * Resolution precedence per `(task, sourceFile)`:
 *   1. Exact `(task.id, sourceFile)` match in `symbolTargetMappings`.
 *   2. Symbol-set match in `symbolTargetMappings` when every symbol of `task`
 *      in `sourceFile` is covered.
 *   3. File-level `sourceFileMappings[sourceFile]`.
 *   4. Default projected target path from `mapSourceToTargetForUnit`.
 *
 * Safety invariants: mapped paths outside the owning unit's directory or
 * targeting build manifests are ignored; symbol-scope mappings targeting unit
 * root barrels (`src/lib.rs`, `index.ts`, etc.) or declared shared facades are
 * rejected so parallel tasks never contend on shared roots.
 */
export function remapTasksFromInterfaceContracts(options: {
  tasks: MigrationTask[];
  contracts: readonly ContractSourceMappingInput[];
  units: readonly CompilationUnit[];
  targetLanguage: string;
  sourceRoot: string;
  outputPath: string;
  customPacks?: LanguagePackOverrides;
}): {
  tasks: MigrationTask[];
  remappedTaskCount: number;
  mappedSourceFileCount: number;
  symbolMappedTaskCount: number;
  symbolTargetMappingCount: number;
  /** Task IDs whose targetFiles were explicitly assigned via `symbolTargetMappings` (#338). */
  symbolMappedTaskIds: string[];
  /** Per-task targetFiles explicitly assigned via `symbolTargetMappings` (#338). */
  symbolMappedTargetsByTask: Record<string, string[]>;
} {
  const { tasks, contracts, units, targetLanguage, sourceRoot, outputPath, customPacks } = options;
  const resolvedOutputRoot = resolve(outputPath);
  const unitById = new Map(units.map(u => [u.id, u]));
  const fileToUnit = units.length > 0 ? buildFileToUnitMap([...units], sourceRoot) : new Map<string, string>();
  const lookupUnitId = (sf: string): string | undefined =>
    fileToUnit.get(sf) ?? fileToUnit.get(normalizeSourcePath(sf, sourceRoot));

  const sourceToTarget = new Map<string, string>();
  const declaredFacades = new Set<string>();
  const rawSymbolMappings: Array<{
    taskId?: string;
    sourceFile: string;
    symbols?: string[];
    targetResolved: string;
    targetJoin: string;
    facadeJoin?: string;
    unitRoot: string;
  }> = [];

  for (const contract of contracts) {
    const normalizedUnitTarget = normalizeUnitTargetPath(contract.targetPath);
    const unitRoot = normalizedUnitTarget === '.'
      ? resolvedOutputRoot
      : resolve(resolvedOutputRoot, normalizedUnitTarget);

    if (contract.sourceFileMappings) {
      for (const [rawSource, rawTarget] of Object.entries(contract.sourceFileMappings)) {
        const normalizedSource = normalizeSourcePath(rawSource, sourceRoot);
        if (!normalizedSource) continue;
        const validated = resolveValidatedUnitTargetPath(rawTarget, resolvedOutputRoot, unitRoot, outputPath, customPacks);
        if (!validated) continue;
        sourceToTarget.set(normalizedSource, validated.outputRelativeJoin);
      }
    }

    if (contract.symbolTargetMappings) {
      for (const entry of contract.symbolTargetMappings) {
        const normalizedSource = normalizeSourcePath(entry.sourceFile, sourceRoot);
        if (!normalizedSource) continue;
        const validatedTarget = resolveValidatedUnitTargetPath(entry.targetFile, resolvedOutputRoot, unitRoot, outputPath, customPacks);
        if (!validatedTarget) continue;
        if (isUnitRootBarrelFile(validatedTarget.resolved, unitRoot, customPacks)) continue;

        let facadeJoin: string | undefined;
        if (entry.facadeFile) {
          const validatedFacade = resolveValidatedUnitTargetPath(entry.facadeFile, resolvedOutputRoot, unitRoot, outputPath, customPacks);
          if (validatedFacade) {
            declaredFacades.add(validatedFacade.resolved);
            facadeJoin = validatedFacade.outputRelativeJoin;
          }
        }

        const cleanedSymbols = entry.symbols?.map(s => s.trim()).filter(Boolean);
        const trimmedTaskId = entry.taskId?.trim();
        if (!trimmedTaskId && (!cleanedSymbols || cleanedSymbols.length === 0)) continue;

        rawSymbolMappings.push({
          ...(trimmedTaskId ? { taskId: trimmedTaskId } : {}),
          sourceFile: normalizedSource,
          ...(cleanedSymbols && cleanedSymbols.length > 0 ? { symbols: cleanedSymbols } : {}),
          targetResolved: validatedTarget.resolved,
          targetJoin: validatedTarget.outputRelativeJoin,
          ...(facadeJoin ? { facadeJoin } : {}),
          unitRoot,
        });
      }
    }
  }

  // Reject symbol-scope target mappings that point at any declared shared facade
  // so parallel tasks never write concurrently to a facade owned by Phase 3.5.
  const symbolMappingsByTaskFile = new Map<string, ResolvedSymbolTargetMapping[]>();
  const symbolMappingsByFileSymbol = new Map<string, ResolvedSymbolTargetMapping>();
  let symbolTargetMappingCount = 0;

  for (const mapping of rawSymbolMappings) {
    if (declaredFacades.has(mapping.targetResolved)) continue;
    const resolvedEntry: ResolvedSymbolTargetMapping = {
      targetFile: mapping.targetJoin,
      ...(mapping.facadeJoin ? { facadeFile: mapping.facadeJoin } : {}),
    };
    symbolTargetMappingCount++;

    if (mapping.taskId) {
      const key = `${mapping.taskId}\0${mapping.sourceFile}`;
      const list = symbolMappingsByTaskFile.get(key) ?? [];
      list.push(resolvedEntry);
      symbolMappingsByTaskFile.set(key, list);
    }
    if (mapping.symbols) {
      for (const symbolName of mapping.symbols) {
        symbolMappingsByFileSymbol.set(`${mapping.sourceFile}\0${symbolName}`, resolvedEntry);
      }
    }
  }

  if (sourceToTarget.size === 0 && symbolTargetMappingCount === 0) {
    return {
      tasks,
      remappedTaskCount: 0,
      mappedSourceFileCount: 0,
      symbolMappedTaskCount: 0,
      symbolTargetMappingCount: 0,
      symbolMappedTaskIds: [],
      symbolMappedTargetsByTask: {},
    };
  }

  let remappedTaskCount = 0;
  let symbolMappedTaskCount = 0;
  const symbolMappedTaskIds: string[] = [];
  const symbolMappedTargetsByTask: Record<string, string[]> = {};
  const remappedTasks = tasks.map(task => {
    const nextTargets: string[] = [];
    const seenTargets = new Set<string>();
    const nextFacades: string[] = [];
    const seenFacades = new Set<string>();
    const symbolTargets: string[] = [];
    const seenSymbolTargets = new Set<string>();
    let usedSymbolMapping = false;

    const addTarget = (path: string): void => {
      if (!seenTargets.has(path)) {
        seenTargets.add(path);
        nextTargets.push(path);
      }
    };
    const addSymbolTarget = (path: string): void => {
      addTarget(path);
      if (!seenSymbolTargets.has(path)) {
        seenSymbolTargets.add(path);
        symbolTargets.push(path);
      }
    };
    const addFacade = (path: string | undefined): void => {
      if (path && !seenFacades.has(path)) {
        seenFacades.add(path);
        nextFacades.push(path);
      }
    };

    for (let i = 0; i < task.sourceFiles.length; i++) {
      const sf = task.sourceFiles[i]!;
      const normSf = normalizeSourcePath(sf, sourceRoot);

      // 1. Exact (taskId, sourceFile) symbol-scope mapping
      const taskMatches = symbolMappingsByTaskFile.get(`${task.id}\0${normSf}`);
      if (taskMatches && taskMatches.length > 0) {
        usedSymbolMapping = true;
        for (const match of taskMatches) {
          addSymbolTarget(match.targetFile);
          addFacade(match.facadeFile);
        }
        continue;
      }

      // 2. Symbol-set match when every task symbol in this source file is covered
      const fileSymbols = (task.symbols ?? []).filter(sym =>
        normalizeSourcePath(sym.file, sourceRoot) === normSf,
      );
      if (fileSymbols.length > 0) {
        const matchedEntries: ResolvedSymbolTargetMapping[] = [];
        let allCovered = true;
        for (const sym of fileSymbols) {
          const match = symbolMappingsByFileSymbol.get(`${normSf}\0${sym.name}`);
          if (!match) {
            allCovered = false;
            break;
          }
          matchedEntries.push(match);
        }
        if (allCovered && matchedEntries.length > 0) {
          usedSymbolMapping = true;
          for (const match of matchedEntries) {
            addSymbolTarget(match.targetFile);
            addFacade(match.facadeFile);
          }
          continue;
        }
      }

      // 3. File-level sourceFileMappings fallback
      const mapped = sourceToTarget.get(normSf);
      if (mapped) {
        addTarget(mapped);
        continue;
      }

      // 4. Default unit projection fallback
      const unitId = lookupUnitId(sf) ?? task.compilationUnit;
      const unit = unitId ? unitById.get(unitId) : undefined;
      addTarget(mapSourceToTargetForUnit(sf, targetLanguage, outputPath, sourceRoot, unit, customPacks));
    }

    const filteredFacades = nextFacades.filter(f => !seenTargets.has(f));
    if (usedSymbolMapping) {
      symbolMappedTaskCount++;
      symbolMappedTaskIds.push(task.id);
      symbolMappedTargetsByTask[task.id] = symbolTargets;
    }

    const prevFacades = task.facadeFiles ?? [];
    const targetsUnchanged =
      nextTargets.length === task.targetFiles.length &&
      nextTargets.every((t, idx) => t === task.targetFiles[idx]);
    const facadesUnchanged =
      filteredFacades.length === prevFacades.length &&
      filteredFacades.every((f, idx) => f === prevFacades[idx]);

    if (targetsUnchanged && facadesUnchanged) {
      return task;
    }
    remappedTaskCount++;
    const updated: MigrationTask = {
      ...task,
      targetFiles: nextTargets,
    };
    if (filteredFacades.length > 0) {
      updated.facadeFiles = filteredFacades;
    } else {
      delete updated.facadeFiles;
    }
    return updated;
  });

  return {
    tasks: remappedTasks,
    remappedTaskCount,
    mappedSourceFileCount: sourceToTarget.size,
    symbolMappedTaskCount,
    symbolTargetMappingCount,
    symbolMappedTaskIds,
    symbolMappedTargetsByTask,
  };
}

function fileBaseName(path: string): string {
  const lastSlash = path.lastIndexOf('/');
  const name = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
  const dotIdx = name.lastIndexOf('.');
  return dotIdx >= 0 ? name.slice(0, dotIdx) : name;
}

function estimateComplexity(
  lineCount: number,
  maxLinesPerTask?: number,
): 'simple' | 'moderate' | 'complex' {
  if (maxLinesPerTask !== undefined && maxLinesPerTask > 1000) {
    const simpleCap = Math.round(maxLinesPerTask * 0.25);
    const moderateCap = Math.round(maxLinesPerTask * 0.6);
    if (lineCount <= simpleCap) return 'simple';
    if (lineCount <= moderateCap) return 'moderate';
    return 'complex';
  }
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

const SYMBOL_SCOPE_ACCEPTANCE_PREFIX =
  'Observable domain behavior preserved for symbols in scope (using idiomatic target constructs and the compiled interface contract, when present): ';

function buildAcceptanceCriteria(cluster: Cluster): string[] {
  const criteria: string[] = [];
  const symbolNames = cluster.symbols.map(s => s.name).slice(0, 10);
  if (symbolNames.length > 0) {
    criteria.push(`${SYMBOL_SCOPE_ACCEPTANCE_PREFIX}${symbolNames.join(', ')}`);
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
      'All in-scope domain code paths and branches are reachable in the target — no dead dispatch or unreachable algorithm branches',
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
      throw new CompilationUnitValidationError('duplicate-id', `Duplicate compilation unit ID "${unit.id}"`);
    }
    seenUnitIds.add(unit.id);

    for (const sf of unit.sourceFiles) {
      const normalized = normalizeSourcePath(sf, sourceRoot);
      const existingOwner = normalizedOwner.get(normalized);
      if (existingOwner !== undefined && existingOwner !== unit.id) {
        throw new CompilationUnitValidationError(
          'duplicate-file',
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

/** Diagnostic record for cross-unit type-only edges excluded because they run counter to the strong unit DAG. */
export interface ExcludedWeakTypeEdge {
  fromUnit: string;
  toUnit: string;
  edgeCount: number;
  samples: string[];
}

function canReachUnit(
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  start: string,
  target: string,
): boolean {
  if (start === target) return true;
  const visited = new Set<string>([start]);
  const queue: string[] = [start];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = adjacency.get(current);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (next === target) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

export const WEAK_CALL_TARGET_KINDS: ReadonlySet<string> = new Set(['macro', 'constant']);

function buildStrongUnitAdjacency(
  units: readonly CompilationUnit[],
  symToUnit: ReadonlyMap<number, string>,
  callEdges?: ReadonlyMap<number, ReadonlySet<number>>,
  symById?: ReadonlyMap<number, SymbolInfo>,
): Map<string, Set<string>> {
  const validIds = new Set(units.map(u => u.id));
  const strongAdj = new Map<string, Set<string>>();
  for (const unit of units) {
    const deps = new Set<string>();
    for (const depId of unit.dependsOn) {
      if (depId !== unit.id && validIds.has(depId)) deps.add(depId);
    }
    strongAdj.set(unit.id, deps);
  }
  if (callEdges) {
    for (const [fromSym, toSyms] of callEdges) {
      const fromUnit = symToUnit.get(fromSym);
      if (!fromUnit) continue;
      const deps = strongAdj.get(fromUnit);
      if (!deps) continue;
      for (const toSym of toSyms) {
        const targetKind = symById?.get(toSym)?.kind;
        if (targetKind !== undefined && WEAK_CALL_TARGET_KINDS.has(targetKind)) continue;
        const toUnit = symToUnit.get(toSym);
        if (toUnit && toUnit !== fromUnit) deps.add(toUnit);
      }
    }
  }
  return strongAdj;
}

/**
 * Filter cross-unit `type_refs` and declaration-only `macro`/`constant`
 * `symbol_refs` that run strictly backward against the strong unit graph
 * (`declaredDependsOn ∪ crossUnit(runtimeCallEdges)`).
 *
 * Across source languages (C/C++ opaque forward-declaration typedefs and
 * shared `#define` constants/helper macros, TS `import type`, Python
 * `TYPE_CHECKING`, decoupled interfaces), a lower-layer unit may reference
 * types or macros from an upper-layer unit that already depends on it via
 * declared unit dependencies or runtime calls. Excluding only those
 * antiparallel weak edges preserves all forward type/macro dependencies and
 * all genuine runtime function-call cycles.
 */
export function filterBackwardCrossUnitTypeEdges(options: {
  units: CompilationUnit[];
  sourceRoot: string;
  symbols: SymbolInfo[];
  callEdges: Map<number, Set<number>>;
  typeEdges: Map<number, Set<number>>;
  fileIdToPath: Map<number, string>;
}): {
  filteredCallEdges: Map<number, Set<number>>;
  filteredTypeEdges: Map<number, Set<number>>;
  excludedWeakTypeEdges: ExcludedWeakTypeEdge[];
} {
  const { units, sourceRoot, symbols, callEdges, typeEdges, fileIdToPath } = options;
  const filteredCallEdges = new Map<number, Set<number>>();
  const filteredTypeEdges = new Map<number, Set<number>>();
  for (const sym of symbols) {
    filteredCallEdges.set(sym.id, new Set());
    filteredTypeEdges.set(sym.id, new Set());
  }

  if (units.length === 0) {
    for (const [fromSym, toSyms] of callEdges) {
      const target = filteredCallEdges.get(fromSym);
      if (!target) continue;
      for (const toSym of toSyms) target.add(toSym);
    }
    for (const [fromSym, toSyms] of typeEdges) {
      const target = filteredTypeEdges.get(fromSym);
      if (!target) continue;
      for (const toSym of toSyms) target.add(toSym);
    }
    return { filteredCallEdges, filteredTypeEdges, excludedWeakTypeEdges: [] };
  }

  const fileToUnit = buildFileToUnitMap(units, sourceRoot);
  const lookupUnitId = (sf: string): string | undefined =>
    fileToUnit.get(sf) ?? fileToUnit.get(normalizeSourcePath(sf, sourceRoot));

  const symById = new Map<number, SymbolInfo>();
  const symToUnit = new Map<number, string>();
  for (const sym of symbols) {
    symById.set(sym.id, sym);
    const path = fileIdToPath.get(sym.fileId);
    if (!path) continue;
    const unitId = lookupUnitId(path);
    if (unitId) symToUnit.set(sym.id, unitId);
  }

  const strongAdj = buildStrongUnitAdjacency(units, symToUnit, callEdges, symById);
  const excludedByPair = new Map<string, { fromUnit: string; toUnit: string; edgeCount: number; samples: string[]; sampleSet: Set<string> }>();
  const recordExcluded = (fromUnit: string, toUnit: string, fromSym: number, toSym: number): void => {
    const key = `${fromUnit}\0${toUnit}`;
    let entry = excludedByPair.get(key);
    if (!entry) {
      entry = { fromUnit, toUnit, edgeCount: 0, samples: [], sampleSet: new Set() };
      excludedByPair.set(key, entry);
    }
    entry.edgeCount++;
    if (entry.samples.length < 5) {
      const srcSym = symById.get(fromSym);
      const dstSym = symById.get(toSym);
      const srcFile = srcSym ? normalizeSourcePath(fileIdToPath.get(srcSym.fileId) ?? `file:${srcSym.fileId}`, sourceRoot) : `sym:${fromSym}`;
      const dstFile = dstSym ? normalizeSourcePath(fileIdToPath.get(dstSym.fileId) ?? `file:${dstSym.fileId}`, sourceRoot) : `sym:${toSym}`;
      const sample = `${srcFile}::${srcSym?.name ?? fromSym} -> ${dstFile}::${dstSym?.name ?? toSym}`;
      if (!entry.sampleSet.has(sample)) {
        entry.sampleSet.add(sample);
        entry.samples.push(sample);
      }
    }
  };

  for (const [fromSym, toSyms] of callEdges) {
    const target = filteredCallEdges.get(fromSym);
    const fromUnit = symToUnit.get(fromSym);
    for (const toSym of toSyms) {
      const dstKind = symById.get(toSym)?.kind;
      const toUnit = symToUnit.get(toSym);
      if (
        dstKind !== undefined
        && WEAK_CALL_TARGET_KINDS.has(dstKind)
        && fromUnit
        && toUnit
        && fromUnit !== toUnit
        && canReachUnit(strongAdj, toUnit, fromUnit)
      ) {
        recordExcluded(fromUnit, toUnit, fromSym, toSym);
        continue;
      }
      target?.add(toSym);
    }
  }

  for (const [fromSym, toSyms] of typeEdges) {
    const target = filteredTypeEdges.get(fromSym);
    const fromUnit = symToUnit.get(fromSym);
    for (const toSym of toSyms) {
      const toUnit = symToUnit.get(toSym);
      if (fromUnit && toUnit && fromUnit !== toUnit && canReachUnit(strongAdj, toUnit, fromUnit)) {
        recordExcluded(fromUnit, toUnit, fromSym, toSym);
        continue;
      }
      target?.add(toSym);
    }
  }

  const excludedWeakTypeEdges: ExcludedWeakTypeEdge[] = [...excludedByPair.values()]
    .sort((a, b) => a.fromUnit.localeCompare(b.fromUnit) || a.toUnit.localeCompare(b.toUnit))
    .map(({ fromUnit, toUnit, edgeCount, samples }) => ({ fromUnit, toUnit, edgeCount, samples }));

  return { filteredCallEdges, filteredTypeEdges, excludedWeakTypeEdges };
}

/** Both values feed host-side artifact/scaffold paths, outside the agent sandbox. */
export function assertSafeCompilationUnitPaths(units: readonly CompilationUnit[]): void {
  for (const unit of units) {
    const path = unit.targetPath.trim().replaceAll('\\', '/');
    if (!unit.id.trim() || /[/\\:]|\p{Cc}|\p{Cf}/u.test(unit.id) || ['.', '..', '.git'].includes(unit.id.toLowerCase())) {
      throw new CompilationUnitValidationError(
        'unsafe-path',
        `Compilation unit ID must be a single safe path component: ${unit.id}`,
      );
    }
    if (posix.isAbsolute(path) || /:|\p{Cc}|\p{Cf}/u.test(path) ||
        path.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) {
      throw new CompilationUnitValidationError(
        'unsafe-path',
        `Compilation unit "${unit.id}" targetPath must stay within the managed worktree: ${unit.targetPath}`,
      );
    }
  }
}

/**
 * Validate structural integrity of a compilation-unit dependency graph:
 * - unique unit IDs
 * - no self-dependencies
 * - no unknown `dependsOn` IDs
 * - strictly acyclic (no compilation-unit SCCs)
 */
export function validateCompilationUnitGraph(
  units: CompilationUnit[],
  edgeSamples?: ReadonlyMap<string, readonly string[]>,
): void {
  if (units.length === 0) return;
  assertSafeCompilationUnitPaths(units);
  const validUnitIds = new Set<string>();
  for (const unit of units) {
    if (validUnitIds.has(unit.id)) {
      throw new CompilationUnitValidationError('duplicate-id', `Duplicate compilation unit ID "${unit.id}"`);
    }
    validUnitIds.add(unit.id);
  }

  const adjacency = new Map<string, string[]>();
  for (const unit of units) {
    for (const depId of unit.dependsOn) {
      if (depId === unit.id) {
        throw new CompilationUnitValidationError(
          'self-dependency',
          `Compilation unit "${unit.id}" cannot depend on itself`,
        );
      }
      if (!validUnitIds.has(depId)) {
        throw new CompilationUnitValidationError(
          'unknown-dependency',
          `Compilation unit "${unit.id}" declares unknown dependency "${depId}"`,
        );
      }
    }
    adjacency.set(unit.id, [...new Set(unit.dependsOn)].sort());
  }

  const cycles = findSCCs(units.map(u => u.id), adjacency);
  if (cycles.length > 0) {
    const sortedCycles = cycles
      .map(scc => [...scc].sort())
      .sort((a, b) => a.join(' <-> ').localeCompare(b.join(' <-> ')));
    const formatted = sortedCycles
      .map(scc => scc.join(' <-> '))
      .join('; ');
    const details: string[] = [];
    if (edgeSamples && edgeSamples.size > 0) {
      for (const scc of sortedCycles) {
        const sccSet = new Set(scc);
        for (const fromUnit of scc) {
          for (const toUnit of adjacency.get(fromUnit) ?? []) {
            if (!sccSet.has(toUnit)) continue;
            const samples = edgeSamples.get(`${fromUnit}\0${toUnit}`);
            if (samples && samples.length > 0) {
              details.push(`${fromUnit} -> ${toUnit} [${samples.slice(0, 3).join(', ')}]`);
            }
          }
        }
      }
    }
    const detailSuffix = details.length > 0 ? ` (offending edges: ${details.join('; ')})` : '';
    throw new CompilationUnitValidationError(
      'cycle',
      `Compilation unit dependency cycle detected: ${formatted}${detailSuffix}`,
      {
        cycles: sortedCycles,
        ...(details.length > 0 ? { offendingEdges: details } : {}),
      },
    );
  }
}

export function validateCompilationUnits(
  tasks: MigrationTask[],
  units: CompilationUnit[],
  sourceRoot: string,
  edgeContext?: {
    symbols: SymbolInfo[];
    symbolEdges?: Map<number, Set<number>>;
    callEdges?: Map<number, Set<number>>;
    typeEdges?: Map<number, Set<number>>;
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
        throw new CompilationUnitValidationError(
          'self-dependency',
          `Compilation unit "${unit.id}" cannot depend on itself`,
        );
      }
      if (!validUnitIds.has(depId)) {
        throw new CompilationUnitValidationError(
          'unknown-dependency',
          `Compilation unit "${unit.id}" declares unknown dependency "${depId}"`,
        );
      }
    }
  }

  const actualCrossUnitDeps = new Map<string, Set<string>>();
  const edgeSamples = new Map<string, string[]>();
  const edgeSampleSets = new Map<string, Set<string>>();
  const recordCrossUnitDep = (
    fromUnit: string | undefined,
    toUnit: string | undefined,
    sample?: string,
  ): void => {
    if (!fromUnit || !toUnit || fromUnit === toUnit) return;
    let deps = actualCrossUnitDeps.get(fromUnit);
    if (!deps) {
      deps = new Set();
      actualCrossUnitDeps.set(fromUnit, deps);
    }
    deps.add(toUnit);
    if (sample) {
      const key = `${fromUnit}\0${toUnit}`;
      let list = edgeSamples.get(key);
      let seen = edgeSampleSets.get(key);
      if (!list || !seen) {
        list = [];
        seen = new Set();
        edgeSamples.set(key, list);
        edgeSampleSets.set(key, seen);
      }
      if (list.length < 5 && !seen.has(sample)) {
        seen.add(sample);
        list.push(sample);
      }
    }
  };

  if (edgeContext) {
    const symById = new Map<number, SymbolInfo>();
    const symToUnit = new Map<number, string>();
    for (const sym of edgeContext.symbols) {
      symById.set(sym.id, sym);
      const path = edgeContext.fileIdToPath.get(sym.fileId);
      if (!path) continue;
      const unitId = lookupUnitId(path);
      if (unitId) symToUnit.set(sym.id, unitId);
    }
    const formatSymEdge = (fromSym: number, toSym: number): string => {
      const srcSym = symById.get(fromSym);
      const dstSym = symById.get(toSym);
      const srcFile = srcSym
        ? normalizeSourcePath(edgeContext.fileIdToPath.get(srcSym.fileId) ?? `file:${srcSym.fileId}`, sourceRoot)
        : `sym:${fromSym}`;
      const dstFile = dstSym
        ? normalizeSourcePath(edgeContext.fileIdToPath.get(dstSym.fileId) ?? `file:${dstSym.fileId}`, sourceRoot)
        : `sym:${toSym}`;
      return `${srcFile}::${srcSym?.name ?? fromSym} -> ${dstFile}::${dstSym?.name ?? toSym}`;
    };

    if (edgeContext.callEdges || edgeContext.typeEdges) {
      const strongAdj = buildStrongUnitAdjacency(clonedUnits, symToUnit, edgeContext.callEdges, symById);

      // Strong edges: runtime call edges always infer dependencies; macro/constant
      // refs infer dependencies unless antiparallel to the strong unit DAG.
      if (edgeContext.callEdges) {
        for (const [fromSym, toSyms] of edgeContext.callEdges) {
          const fromUnit = symToUnit.get(fromSym);
          if (!fromUnit) continue;
          for (const toSym of toSyms) {
            const toUnit = symToUnit.get(toSym);
            if (!toUnit || toUnit === fromUnit) continue;
            const dstKind = symById.get(toSym)?.kind;
            if (
              dstKind !== undefined
              && WEAK_CALL_TARGET_KINDS.has(dstKind)
              && canReachUnit(strongAdj, toUnit, fromUnit)
            ) {
              continue;
            }
            recordCrossUnitDep(fromUnit, toUnit, formatSymEdge(fromSym, toSym));
          }
        }
      }

      // Weak type-only edges: infer dependency unless antiparallel to the strong
      // graph (declaredDependsOn ∪ crossUnit(runtimeCallEdges)).
      if (edgeContext.typeEdges) {
        for (const [fromSym, toSyms] of edgeContext.typeEdges) {
          const fromUnit = symToUnit.get(fromSym);
          if (!fromUnit) continue;
          for (const toSym of toSyms) {
            const toUnit = symToUnit.get(toSym);
            if (!toUnit || toUnit === fromUnit) continue;
            if (canReachUnit(strongAdj, toUnit, fromUnit)) continue;
            recordCrossUnitDep(fromUnit, toUnit, formatSymEdge(fromSym, toSym));
          }
        }
      }
    } else if (edgeContext.symbolEdges) {
      for (const [fromSym, toSyms] of edgeContext.symbolEdges) {
        const fromUnit = symToUnit.get(fromSym);
        if (!fromUnit) continue;
        for (const toSym of toSyms) {
          const toUnit = symToUnit.get(toSym);
          if (toUnit && toUnit !== fromUnit) {
            recordCrossUnitDep(fromUnit, toUnit, formatSymEdge(fromSym, toSym));
          }
        }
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
            recordCrossUnitDep(fromUnit, toUnit, `${task.id} -> ${depId}`);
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
    const normalizedUncovered = [...new Set(
      uncoveredFiles.map(f => normalizeSourcePath(f, sourceRoot) || f),
    )].sort();
    throw new CompilationUnitValidationError(
      'uncovered-files',
      `Compilation unit validation failed: ${uncoveredFiles.length} source file(s) appear in tasks ` +
      `but are not covered by any compilation unit: ${sample}${suffix}`,
      { uncoveredFiles: normalizedUncovered },
    );
  }

  // Verify the enriched compilation-unit dependency graph is strictly acyclic
  validateCompilationUnitGraph(clonedUnits, edgeSamples);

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
  customPacks?: LanguagePackOverrides,
): MigrationTask[] {
  const unitById = new Map((compilationUnits ?? []).map(u => [u.id, u]));
  return files.map((f, idx) => {
    const unitId = fileToUnit.get(f.path) ?? fileToUnit.get(normalizeSourcePath(f.path, sourceRoot));
    const unit = unitId ? unitById.get(unitId) : undefined;
    const targetFile = mapSourceToTargetForUnit(f.path, targetLanguage, outputPath, sourceRoot, unit, customPacks);
    return {
      id: `task-${idx}-0`,
      name: fileBaseName(f.path),
      sourceFiles: [f.path],
      targetFiles: [targetFile],
      knowledgeBaseRef: `kb/${normalizeSourcePath(f.path, sourceRoot) || f.path}`,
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
  callEdges?: Map<number, Set<number>>;
  typeEdges?: Map<number, Set<number>>;
  customPacks?: LanguagePackOverrides;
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
    callEdges,
    typeEdges,
    customPacks,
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
      return mapSourceToTargetForUnit(sf, targetLanguage, outputPath, sourceRoot, sfUnit, customPacks);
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

    // Compute per-file line ranges for all tasks (keyed by normalized source-relative path)
    const fileRanges: Record<string, { start: number; end: number }> = {};
    for (const sym of cluster.symbols) {
      const rawPath = fileIdToPath.get(sym.fileId);
      if (!rawPath) continue;
      const path = normalizeSourcePath(rawPath, sourceRoot) || rawPath;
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
      lineRange = fileRanges[normalizeSourcePath(onlyFile, sourceRoot) || onlyFile];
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

    const symbolEntries = cluster.symbols.map(s => {
      const rawFile = fileIdToPath.get(s.fileId);
      const file = rawFile !== undefined
        ? (normalizeSourcePath(rawFile, sourceRoot) || rawFile)
        : `file:${s.fileId}`;
      return {
        name: s.name,
        kind: s.kind,
        file,
        startLine: s.startLine,
        endLine: s.endLine,
      };
    });
    const totalLines = isStubs ? cluster.totalLines : computeClusterLines(cluster.symbols);

    const kbRef = [...new Set(
      sourceFiles.map(sf => `kb/${normalizeSourcePath(sf, sourceRoot) || sf}`),
    )].join(', ');

    tasks.push({
      id: taskId,
      name: taskName,
      sourceFiles,
      targetFiles: uniqueTargets,
      knowledgeBaseRef: kbRef,
      dependencies: [], // populated below
      complexity: isStubs ? 'simple' : estimateComplexity(cluster.totalLines, maxLinesPerTask),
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
  elideMicroTasks(tasks, sourceRoot, maxLinesPerTask);

  const validatedUnits = validateCompilationUnits(
    tasks,
    compilationUnits ?? [],
    sourceRoot,
    symbols && (symbolEdges || callEdges || typeEdges)
      ? {
          symbols,
          ...(symbolEdges ? { symbolEdges } : {}),
          ...(callEdges ? { callEdges } : {}),
          ...(typeEdges ? { typeEdges } : {}),
          fileIdToPath,
        }
      : undefined,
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

function mergeElidedIntoOwner(
  owner: MigrationTask,
  elided: MigrationTask,
  sourceRoot: string,
  maxLinesPerTask?: number,
): void {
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
  owner.complexity = estimateComplexity(combinedLines, maxLinesPerTask);

  const existingRefs = new Set(
    owner.knowledgeBaseRef
      ? owner.knowledgeBaseRef.split(',').map(r => r.trim()).filter(Boolean)
      : [],
  );
  for (const sf of elided.sourceFiles) {
    existingRefs.add(`kb/${normalizeSourcePath(sf, sourceRoot) || sf}`);
  }
  owner.knowledgeBaseRef = [...existingRefs].sort().join(', ');

  // Merge parity checks and acceptance criteria while keeping symbol summary current
  for (const check of elided.parityChecks) {
    if (!owner.parityChecks.includes(check)) {
      owner.parityChecks.push(check);
    }
  }
  const symbolPrefix = SYMBOL_SCOPE_ACCEPTANCE_PREFIX;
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

function elideMicroTasks(tasks: MigrationTask[], sourceRoot: string, maxLinesPerTask?: number): void {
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
    mergeElidedIntoOwner(owner, elided, sourceRoot, maxLinesPerTask);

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

// ─── Post-Phase-3.5 Target-File & Small-Task Coalescing (#343) ──────────────

/** Default hard upper cap on actual symbol lines when coalescing tasks sharing targetFiles post-Phase-3.5. */
export const DEFAULT_COALESCE_MAX_LINES = 1200;

/** Default hard upper cap on symbol count when coalescing tasks sharing targetFiles post-Phase-3.5. */
export const DEFAULT_COALESCE_MAX_SYMBOLS = 180;

/** Default actual symbol-line threshold below which a task is eligible for same-layer small-task batching. */
export const DEFAULT_SMALL_TASK_MAX_LINES = 250;

/** Default combined actual symbol-line cap when batching small sibling tasks in a layer. */
export const DEFAULT_SMALL_TASK_BATCH_MAX_LINES = 700;

/** Default combined symbol-count cap when batching small sibling tasks in a layer. */
export const DEFAULT_SMALL_TASK_BATCH_MAX_SYMBOLS = 120;

export interface TargetFileCoalesceOptions {
  tasks: readonly MigrationTask[];
  /** Hard upper cap on actual symbol lines per coalesced task (default: 1200). */
  maxLines?: number;
  /** Configured `pipeline.maxLinesPerTask` used to scale complexity thresholds for large-task budgets. */
  maxLinesPerTask?: number;
  /** Hard upper cap on symbol count per coalesced task (default: 180). */
  maxSymbols?: number;
  /**
   * Task IDs whose targetFiles were explicitly resolved via Phase 3.5
   * `symbolTargetMappings` (#338). Two symbol-mapped tasks assigned distinct
   * target submodules are never merged.
   */
  symbolMappedTaskIds?: ReadonlySet<string> | readonly string[];
  /**
   * Optional per-task map of targetFiles explicitly assigned via Phase 3.5
   * `symbolTargetMappings` (#338).
   */
  symbolMappedTargetsByTask?: Readonly<Record<string, readonly string[]>>;
}

export interface TargetFileCoalesceResult {
  tasks: MigrationTask[];
  mergedTaskCount: number;
  mergeCount: number;
  /** Remaining symbol-mapped task IDs after absorbing any merged tasks. */
  symbolMappedTaskIds: string[];
}

export interface SmallTaskBatchingOptions {
  tasks: readonly MigrationTask[];
  /** Configured concurrency limit; layer parallelism never drops below this floor when enough work exists. */
  maxParallelAgents: number;
  /** Configured `pipeline.maxLinesPerTask` used to scale complexity thresholds for large-task budgets. */
  maxLinesPerTask?: number;
  /** Tasks with actual lines <= this threshold are eligible for small-task batching (default: 250). */
  smallTaskMaxLines?: number;
  /** Maximum actual symbol lines for a batched multi-file task (default: 700). */
  batchMaxLines?: number;
  /** Maximum symbol count for a batched multi-file task (default: 120). */
  batchMaxSymbols?: number;
  /** Maximum distinct target files allowed in a batched multi-file task (default: 6). */
  batchMaxTargetFiles?: number;
  /**
   * Task IDs whose targetFiles were explicitly assigned via Phase 3.5
   * `symbolTargetMappings` (#338). These tasks are never folded during small-task batching.
   */
  symbolMappedTaskIds?: ReadonlySet<string> | readonly string[];
}

export interface SmallTaskBatchingResult {
  tasks: MigrationTask[];
  mergedTaskCount: number;
  mergeCount: number;
}

/** Default maximum distinct target files allowed when contracting vertical task chains. */
export const DEFAULT_VERTICAL_CHAIN_MAX_TARGET_FILES = 6;

export interface VerticalChainCoalesceOptions {
  tasks: readonly MigrationTask[];
  /** Configured concurrency limit (reserved for future heuristics; preserved in options). */
  maxParallelAgents?: number;
  /** Hard upper cap on actual symbol lines per contracted task (default: 1200). */
  maxLines?: number;
  /** Configured `pipeline.maxLinesPerTask` used to scale complexity thresholds for large-task budgets. */
  maxLinesPerTask?: number;
  /** Hard upper cap on symbol count per contracted task (default: 180). */
  maxSymbols?: number;
  /** Maximum distinct target files allowed in a vertically contracted task (default: 6). */
  maxTargetFiles?: number;
  /**
   * Task IDs whose targetFiles were explicitly assigned via Phase 3.5
   * `symbolTargetMappings` (#338). These tasks are never folded during vertical chain contraction.
   */
  symbolMappedTaskIds?: ReadonlySet<string> | readonly string[];
}

export interface VerticalChainCoalesceResult {
  tasks: MigrationTask[];
  mergedTaskCount: number;
  mergeCount: number;
}

export interface PostContractCoalesceOptions {
  tasks: readonly MigrationTask[];
  maxLinesPerTask: number;
  maxParallelAgents: number;
  coalesceMaxLines?: number;
  coalesceMaxSymbols?: number;
  smallTaskMaxLines?: number;
  smallTaskBatchMaxLines?: number;
  smallTaskBatchMaxSymbols?: number;
  verticalChainMaxTargetFiles?: number;
  symbolMappedTaskIds?: ReadonlySet<string> | readonly string[];
  symbolMappedTargetsByTask?: Readonly<Record<string, readonly string[]>>;
}

export interface PostContractCoalesceResult {
  tasks: MigrationTask[];
  targetFileMerges: number;
  smallTaskMerges: number;
  verticalChainMerges: number;
  totalMergedTasks: number;
}

function isStubsTaskName(name: string): boolean {
  return name.startsWith('[stubs]');
}

function normalizeTargetFileKey(filePath: string): string {
  return resolve(filePath.replace(/\\/g, '/'));
}

function cloneMigrationTask(task: MigrationTask): MigrationTask {
  return {
    ...task,
    sourceFiles: [...task.sourceFiles],
    targetFiles: [...task.targetFiles],
    ...(task.facadeFiles ? { facadeFiles: [...task.facadeFiles] } : {}),
    dependencies: [...task.dependencies],
    acceptanceCriteria: [...task.acceptanceCriteria],
    parityChecks: [...task.parityChecks],
    ...(task.symbols ? { symbols: task.symbols.map(s => ({ ...s })) } : {}),
    ...(task.lineRange ? { lineRange: { ...task.lineRange } } : {}),
    ...(task.fileRanges
      ? {
          fileRanges: Object.fromEntries(
            Object.entries(task.fileRanges).map(([k, v]) => [k, { ...v }]),
          ),
        }
      : {}),
  };
}

function taskActualLines(task: MigrationTask): number {
  const syms = task.symbols ?? [];
  if (syms.length > 0) return computeTaskSymbolLines(syms);
  return task.totalLines ?? 0;
}

function estimateCombinedTaskLines(a: MigrationTask, b: MigrationTask): number {
  const aSyms = a.symbols ?? [];
  const bSyms = b.symbols ?? [];
  if (aSyms.length > 0 && bSyms.length > 0) {
    return computeTaskSymbolLines([...aSyms, ...bSyms]);
  }
  return taskActualLines(a) + taskActualLines(b);
}

function combinedTaskSymbolCount(a: MigrationTask, b: MigrationTask): number {
  return (a.symbols?.length ?? 0) + (b.symbols?.length ?? 0);
}

function mergeExplicitFileRanges(
  keeper: MigrationTask,
  absorbed: MigrationTask,
  keeperOriginalSourceFiles: readonly string[],
): void {
  const mergedRanges: Record<string, { start: number; end: number }> = {};
  const addRange = (file: string, range: { start: number; end: number }): void => {
    const existing = mergedRanges[file];
    if (existing) {
      existing.start = Math.min(existing.start, range.start);
      existing.end = Math.max(existing.end, range.end);
    } else {
      mergedRanges[file] = { start: range.start, end: range.end };
    }
  };
  const inputs: Array<{ task: MigrationTask; originalSourceFiles: readonly string[] }> = [
    { task: keeper, originalSourceFiles: keeperOriginalSourceFiles },
    { task: absorbed, originalSourceFiles: absorbed.sourceFiles },
  ];
  for (const { task, originalSourceFiles } of inputs) {
    if (task.fileRanges) {
      for (const [f, r] of Object.entries(task.fileRanges)) addRange(f, r);
    } else if (task.lineRange && originalSourceFiles.length === 1) {
      addRange(originalSourceFiles[0]!, task.lineRange);
    }
  }

  const rangeFiles = Object.keys(mergedRanges);
  if (rangeFiles.length === 0) {
    delete keeper.fileRanges;
    if (keeper.sourceFiles.length > 1) {
      delete keeper.lineRange;
    }
    return;
  }

  if (keeper.sourceFiles.length === 1 && rangeFiles.length === 1) {
    keeper.lineRange = mergedRanges[rangeFiles[0]!];
    delete keeper.fileRanges;
    return;
  }

  keeper.fileRanges = mergedRanges;
  const coversAllSourceFiles = rangeFiles.length >= keeper.sourceFiles.length
    && keeper.sourceFiles.every(sf =>
      Object.prototype.hasOwnProperty.call(mergedRanges, sf)
      || rangeFiles.some(rf => sf.endsWith(`/${rf}`) || rf.endsWith(`/${sf}`)),
    );
  if (coversAllSourceFiles) {
    let bestFile: string | undefined;
    let bestSpan = 0;
    for (const [f, r] of Object.entries(mergedRanges)) {
      const span = r.end - r.start + 1;
      if (span > bestSpan) {
        bestSpan = span;
        bestFile = f;
      }
    }
    if (bestFile) {
      keeper.lineRange = mergedRanges[bestFile];
    } else {
      delete keeper.lineRange;
    }
  } else {
    delete keeper.lineRange;
  }
}

function mergeCoalescedTaskIntoKeeper(
  keeper: MigrationTask,
  absorbed: MigrationTask,
  maxLinesPerTask?: number,
): void {
  const combinedLines = estimateCombinedTaskLines(keeper, absorbed);
  const combinedSymbols = [...(keeper.symbols ?? []), ...(absorbed.symbols ?? [])];
  if (combinedSymbols.length > 0) {
    keeper.symbols = combinedSymbols;
  }

  const keeperOriginalSourceFiles = [...keeper.sourceFiles];
  keeper.sourceFiles = [...new Set([...keeper.sourceFiles, ...absorbed.sourceFiles])].sort();
  keeper.targetFiles = [...new Set([...keeper.targetFiles, ...absorbed.targetFiles])].sort();

  // Union facadeFiles (#338) while keeping them strictly disjoint from targetFiles.
  const targetRawSet = new Set(keeper.targetFiles);
  const targetKeySet = new Set(keeper.targetFiles.map(normalizeTargetFileKey));
  const mergedFacades = [
    ...new Set([...(keeper.facadeFiles ?? []), ...(absorbed.facadeFiles ?? [])]),
  ]
    .filter(f => !targetRawSet.has(f) && !targetKeySet.has(normalizeTargetFileKey(f)))
    .sort();
  if (mergedFacades.length > 0) {
    keeper.facadeFiles = mergedFacades;
  } else {
    delete keeper.facadeFiles;
  }

  if (combinedSymbols.length > 0) {
    recomputeTaskRangesFromSymbols(keeper);
    const symNames = combinedSymbols.map(s => s.name);
    const repNames = symNames.slice(0, 5).join(', ');
    keeper.name = combinedSymbols.length === 1
      ? symNames[0]!
      : `${repNames}${symNames.length > 5 ? ` (+${symNames.length - 5})` : ''}`;
    keeper.description = keeper.sourceFiles.length === 1
      ? `Migrate ${repNames} from ${keeper.sourceFiles[0]}`
      : `Migrate ${repNames} across ${keeper.sourceFiles.length} file(s)`;
  } else {
    mergeExplicitFileRanges(keeper, absorbed, keeperOriginalSourceFiles);
  }

  keeper.totalLines = combinedLines;
  keeper.complexity = estimateComplexity(combinedLines, maxLinesPerTask);

  const kbRefs = new Set<string>();
  for (const raw of [keeper.knowledgeBaseRef, absorbed.knowledgeBaseRef]) {
    if (!raw) continue;
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) kbRefs.add(trimmed);
    }
  }
  keeper.knowledgeBaseRef = [...kbRefs].sort().join(', ');

  for (const check of absorbed.parityChecks) {
    if (!keeper.parityChecks.includes(check)) {
      keeper.parityChecks.push(check);
    }
  }
  const symbolPrefix = SYMBOL_SCOPE_ACCEPTANCE_PREFIX;
  if (combinedSymbols.length > 0) {
    const symLine = `${symbolPrefix}${combinedSymbols.map(s => s.name).slice(0, 10).join(', ')}`;
    const existingIdx = keeper.acceptanceCriteria.findIndex(c => c.startsWith(symbolPrefix));
    if (existingIdx >= 0) {
      keeper.acceptanceCriteria[existingIdx] = symLine;
    } else {
      keeper.acceptanceCriteria.unshift(symLine);
    }
  }
  for (const criterion of absorbed.acceptanceCriteria) {
    if (criterion.startsWith(symbolPrefix)) continue;
    if (!keeper.acceptanceCriteria.includes(criterion)) {
      keeper.acceptanceCriteria.push(criterion);
    }
  }
}

interface TaskDagContraction {
  clonedTasks: MigrationTask[];
  taskMap: Map<string, MigrationTask>;
  orderById: Map<string, number>;
  deps: Map<string, Set<string>>;
  revDeps: Map<string, Set<string>>;
  sccs: string[][];
  cyclicTaskIds: Set<string>;
  stubsTaskIds: Set<string>;
  stubsDepSignature: (taskId: string) => string;
  wouldCreateCycle: (aId: string, bId: string) => boolean;
  canReach: (src: string, dst: string) => boolean;
  contract: (keeperId: string, absorbedId: string) => void;
  getRemainingTasks: () => MigrationTask[];
}

function createTaskDagContraction(
  tasks: readonly MigrationTask[],
  maxLinesPerTask?: number,
): TaskDagContraction {
  const clonedTasks = tasks.map(cloneMigrationTask);
  const taskMap = new Map<string, MigrationTask>();
  const orderById = new Map<string, number>();
  const deps = new Map<string, Set<string>>();
  const revDeps = new Map<string, Set<string>>();
  const stubsTaskIds = new Set<string>();

  for (let i = 0; i < clonedTasks.length; i++) {
    const task = clonedTasks[i]!;
    taskMap.set(task.id, task);
    orderById.set(task.id, i);
    deps.set(task.id, new Set());
    revDeps.set(task.id, new Set());
    if (isStubsTaskName(task.name)) stubsTaskIds.add(task.id);
  }

  for (const task of clonedTasks) {
    for (const depId of task.dependencies) {
      if (depId !== task.id && taskMap.has(depId)) {
        deps.get(task.id)!.add(depId);
        revDeps.get(depId)!.add(task.id);
      }
    }
  }

  const adj = new Map<string, string[]>();
  for (const [id, depSet] of deps) adj.set(id, [...depSet]);
  const sccs = findSCCs(clonedTasks.map(t => t.id), adj);
  const cyclicTaskIds = new Set<string>(sccs.flat());

  const stubsDepSignature = (taskId: string): string => {
    const taskDeps = deps.get(taskId);
    if (!taskDeps || taskDeps.size === 0) return '';
    const stubDeps: string[] = [];
    for (const dep of taskDeps) {
      if (stubsTaskIds.has(dep)) stubDeps.push(dep);
    }
    return stubDeps.sort().join('\0');
  };

  const hasIndirectPath = (src: string, dst: string): boolean => {
    const srcDeps = deps.get(src);
    const dstRev = revDeps.get(dst);
    if (!srcDeps || srcDeps.size === 0 || !dstRev || dstRev.size === 0) return false;
    if (srcDeps.size === 1 && srcDeps.has(dst)) return false;
    if (dstRev.size === 1 && dstRev.has(src)) return false;

    const visited = new Set<string>([src]);
    const queue: string[] = [];
    for (const next of srcDeps) {
      if (next !== dst) {
        visited.add(next);
        queue.push(next);
      }
    }
    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++]!;
      const nexts = deps.get(curr);
      if (!nexts) continue;
      for (const n of nexts) {
        if (n === dst) return true;
        if (!visited.has(n)) {
          visited.add(n);
          queue.push(n);
        }
      }
    }
    return false;
  };

  const canReach = (src: string, dst: string): boolean => {
    const visited = new Set<string>();
    const queue: string[] = [...(deps.get(src) ?? [])];
    for (const d of queue) visited.add(d);
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      if (cur === dst) return true;
      for (const next of deps.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  };

  const wouldCreateCycle = (aId: string, bId: string): boolean =>
    hasIndirectPath(aId, bId) || hasIndirectPath(bId, aId);

  const contract = (keeperId: string, absorbedId: string): void => {
    const keeper = taskMap.get(keeperId)!;
    const absorbed = taskMap.get(absorbedId)!;
    const absorbedDeps = [...(deps.get(absorbedId) ?? [])];
    const absorbedRev = [...(revDeps.get(absorbedId) ?? [])];

    mergeCoalescedTaskIntoKeeper(keeper, absorbed, maxLinesPerTask);

    // Union outbound dependencies onto keeper (excluding self and absorbed).
    const nextKeeperDepList = new Set<string>([
      ...keeper.dependencies,
      ...absorbed.dependencies,
    ]);
    nextKeeperDepList.delete(keeperId);
    nextKeeperDepList.delete(absorbedId);
    keeper.dependencies = [...nextKeeperDepList].sort();

    // Update live graph edges for keeper's outbound deps.
    const keeperDeps = deps.get(keeperId)!;
    const keeperRev = revDeps.get(keeperId)!;
    keeperDeps.delete(absorbedId);
    keeperRev.delete(absorbedId);
    for (const depId of absorbedDeps) {
      revDeps.get(depId)?.delete(absorbedId);
      if (depId !== keeperId) {
        keeperDeps.add(depId);
        revDeps.get(depId)?.add(keeperId);
      }
    }

    // Rewire every inbound dependant of absorbedId to point to keeperId.
    for (const consumerId of absorbedRev) {
      deps.get(consumerId)?.delete(absorbedId);
      if (consumerId === keeperId) continue;
      deps.get(consumerId)?.add(keeperId);
      keeperRev.add(consumerId);
      const consumer = taskMap.get(consumerId);
      if (consumer) {
        const updated = new Set(consumer.dependencies);
        updated.delete(absorbedId);
        updated.add(keeperId);
        consumer.dependencies = [...updated].sort();
      }
    }

    deps.delete(absorbedId);
    revDeps.delete(absorbedId);
    taskMap.delete(absorbedId);
  };

  const getRemainingTasks = (): MigrationTask[] =>
    clonedTasks.filter(t => taskMap.has(t.id));

  return {
    clonedTasks,
    taskMap,
    orderById,
    deps,
    revDeps,
    sccs,
    cyclicTaskIds,
    stubsTaskIds,
    stubsDepSignature,
    wouldCreateCycle,
    canReach,
    contract,
    getRemainingTasks,
  };
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/**
 * Post-Phase-3.5 cycle-aware target-file coalescing (#343).
 *
 * After `remapTasksFromInterfaceContracts` resolves final `targetFiles`, merges
 * cycle-safe tasks within the same compilation unit that STILL share one or
 * more `targetFiles` (and therefore cannot execute concurrently in Phase 4),
 * subject to strict correctness guardrails:
 *  - Never merges two tasks explicitly separated onto distinct exclusive
 *    submodules via Phase 3.5 `symbolTargetMappings` (#338).
 *  - Enforces hard actual-line (`maxLines`) and symbol-count (`maxSymbols`) caps.
 *  - Never crosses compilation-unit boundaries, never introduces a DAG cycle,
 *    never merges `[stubs]` tasks, and never mixes different SCC stub/impl semantics.
 *  - Unions `facadeFiles` (#338) while keeping them strictly excluded from `targetFiles`.
 *  - Rewires all inbound and outbound task dependencies across the graph.
 */
export function coalesceTasksByTargetFiles(
  options: TargetFileCoalesceOptions,
): TargetFileCoalesceResult {
  const maxLines = options.maxLines ?? DEFAULT_COALESCE_MAX_LINES;
  const maxSymbols = options.maxSymbols ?? DEFAULT_COALESCE_MAX_SYMBOLS;
  const dag = createTaskDagContraction(options.tasks, options.maxLinesPerTask);

  const symbolMappedSet = new Set<string>(options.symbolMappedTaskIds ?? []);
  const symbolTargetsByTask = new Map<string, Set<string>>();
  if (options.symbolMappedTargetsByTask) {
    for (const [tid, targets] of Object.entries(options.symbolMappedTargetsByTask)) {
      if (!dag.taskMap.has(tid)) continue;
      symbolMappedSet.add(tid);
      symbolTargetsByTask.set(tid, new Set(targets.map(normalizeTargetFileKey)));
    }
  }
  for (const tid of symbolMappedSet) {
    if (!symbolTargetsByTask.has(tid)) {
      const task = dag.taskMap.get(tid);
      if (task) {
        symbolTargetsByTask.set(tid, new Set(task.targetFiles.map(normalizeTargetFileKey)));
      }
    }
  }

  const violatesSymbolTargetSeparation = (aId: string, bId: string): boolean => {
    const aMapped = symbolMappedSet.has(aId);
    const bMapped = symbolMappedSet.has(bId);
    if (!aMapped && !bMapped) return false;

    if (aMapped && bMapped) {
      const aTargets = symbolTargetsByTask.get(aId) ?? new Set<string>();
      const bTargets = symbolTargetsByTask.get(bId) ?? new Set<string>();
      // #338 invariant: never merge tasks explicitly separated onto distinct submodules.
      return !sameStringSet(aTargets, bTargets);
    }

    // One task is symbol-mapped and the other is not: do not allow the merge to
    // pull in a target file exclusively owned by a *different* symbol-mapped task.
    const mappedId = aMapped ? aId : bId;
    const unmappedId = aMapped ? bId : aId;
    const mappedTargets = symbolTargetsByTask.get(mappedId) ?? new Set<string>();
    const unmappedTask = dag.taskMap.get(unmappedId)!;
    const unmappedTargetKeys = unmappedTask.targetFiles.map(normalizeTargetFileKey);
    for (const [otherMappedId, otherTargets] of symbolTargetsByTask) {
      if (otherMappedId === mappedId || !dag.taskMap.has(otherMappedId)) continue;
      if (sameStringSet(otherTargets, mappedTargets)) continue;
      for (const tk of unmappedTargetKeys) {
        if (otherTargets.has(tk)) return true;
      }
    }
    return false;
  };

  const canCoalescePair = (aId: string, bId: string): boolean => {
    if (aId === bId) return false;
    const a = dag.taskMap.get(aId);
    const b = dag.taskMap.get(bId);
    if (!a || !b) return false;
    if (dag.stubsTaskIds.has(aId) || dag.stubsTaskIds.has(bId)) return false;
    if (dag.cyclicTaskIds.has(aId) || dag.cyclicTaskIds.has(bId)) return false;
    if (a.targetFiles.length === 0 || b.targetFiles.length === 0) return false;
    if (a.compilationUnit !== b.compilationUnit) return false;
    if (dag.stubsDepSignature(aId) !== dag.stubsDepSignature(bId)) return false;
    if (violatesSymbolTargetSeparation(aId, bId)) return false;
    if (estimateCombinedTaskLines(a, b) > maxLines) return false;
    if (combinedTaskSymbolCount(a, b) > maxSymbols) return false;
    if (dag.wouldCreateCycle(aId, bId)) return false;
    return true;
  };

  let mergeCount = 0;
  let progress = true;
  while (progress) {
    progress = false;

    const byTargetFile = new Map<string, string[]>();
    for (const task of dag.clonedTasks) {
      if (!dag.taskMap.has(task.id)) continue;
      if (dag.stubsTaskIds.has(task.id) || dag.cyclicTaskIds.has(task.id)) continue;
      if (task.targetFiles.length === 0) continue;
      const seenKeys = new Set<string>();
      for (const tf of task.targetFiles) {
        const key = normalizeTargetFileKey(tf);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const list = byTargetFile.get(key) ?? [];
        list.push(task.id);
        byTargetFile.set(key, list);
      }
    }

    const sharedGroups = [...byTargetFile.entries()]
      .filter(([, ids]) => ids.length >= 2)
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));

    for (const [, ids] of sharedGroups) {
      // Find the best valid pair within this shared target file:
      // prioritize direct dependency chains (sequential tasks) over same-level siblings,
      // then prefer smaller combined line count and earlier input order.
      let bestPair: { keeperId: string; absorbedId: string; isDirectEdge: boolean; combinedLines: number; orderKey: number } | undefined;

      for (let i = 0; i < ids.length; i++) {
        const aId = ids[i]!;
        if (!dag.taskMap.has(aId)) continue;
        for (let j = i + 1; j < ids.length; j++) {
          const bId = ids[j]!;
          if (!dag.taskMap.has(bId)) continue;
          if (!canCoalescePair(aId, bId)) continue;

          const aDependsOnB = dag.deps.get(aId)?.has(bId) ?? false;
          const bDependsOnA = dag.deps.get(bId)?.has(aId) ?? false;
          const isDirectEdge = aDependsOnB || bDependsOnA;
          // Prefer keeping the upstream task ID on a direct dependency edge; otherwise earlier order.
          const [keeperId, absorbedId] = aDependsOnB
            ? [bId, aId]
            : bDependsOnA
              ? [aId, bId]
              : (dag.orderById.get(aId)! <= dag.orderById.get(bId)! ? [aId, bId] : [bId, aId]);

          const combinedLines = estimateCombinedTaskLines(
            dag.taskMap.get(keeperId)!,
            dag.taskMap.get(absorbedId)!,
          );
          const orderKey = dag.orderById.get(keeperId)! * dag.clonedTasks.length + dag.orderById.get(absorbedId)!;

          const better = !bestPair
            || (isDirectEdge && !bestPair.isDirectEdge)
            || (isDirectEdge === bestPair.isDirectEdge && combinedLines < bestPair.combinedLines)
            || (isDirectEdge === bestPair.isDirectEdge && combinedLines === bestPair.combinedLines && orderKey < bestPair.orderKey);
          if (better) {
            bestPair = { keeperId, absorbedId, isDirectEdge, combinedLines, orderKey };
          }
        }
      }

      if (bestPair) {
        dag.contract(bestPair.keeperId, bestPair.absorbedId);
        if (symbolMappedSet.has(bestPair.absorbedId)) {
          symbolMappedSet.add(bestPair.keeperId);
          const mergedSet = new Set<string>([
            ...(symbolTargetsByTask.get(bestPair.keeperId) ?? []),
            ...(symbolTargetsByTask.get(bestPair.absorbedId) ?? []),
          ]);
          symbolTargetsByTask.set(bestPair.keeperId, mergedSet);
          symbolMappedSet.delete(bestPair.absorbedId);
          symbolTargetsByTask.delete(bestPair.absorbedId);
        }
        mergeCount++;
        progress = true;
        break;
      }
    }
  }

  const remaining = dag.getRemainingTasks();
  const remainingSymbolMapped = [...symbolMappedSet]
    .filter(id => dag.taskMap.has(id))
    .sort((a, b) => (dag.orderById.get(a) ?? 0) - (dag.orderById.get(b) ?? 0));

  return {
    tasks: remaining,
    mergedTaskCount: options.tasks.length - remaining.length,
    mergeCount,
    symbolMappedTaskIds: remainingSymbolMapped,
  };
}

function sourceDirOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash >= 0 ? normalized.slice(0, lastSlash) : '.';
}

function sharesSourceDirectory(a: MigrationTask, b: MigrationTask): boolean {
  const aDirs = new Set(a.sourceFiles.map(sourceDirOf));
  return b.sourceFiles.some(sf => aDirs.has(sourceDirOf(sf)));
}

function computeSafeParallelWidth(layerTasks: readonly MigrationTask[]): number {
  if (layerTasks.length === 0) return 0;
  const known = layerTasks.filter(t => t.targetFiles.length > 0);
  if (known.length === 0) return 1;
  return selectNonOverlappingBatch(known, t => t.targetFiles.map(normalizeTargetFileKey)).length;
}

function simulatedSafeParallelWidthAfterMerge(
  unitLayerTasks: readonly MigrationTask[],
  aId: string,
  bId: string,
): number {
  const a = unitLayerTasks.find(t => t.id === aId)!;
  const b = unitLayerTasks.find(t => t.id === bId)!;
  const mergedTargets = [...new Set([...a.targetFiles, ...b.targetFiles])];
  const simulated: MigrationTask[] = [];
  for (const t of unitLayerTasks) {
    if (t.id === bId) continue;
    if (t.id === aId) {
      simulated.push({ ...t, targetFiles: mergedTargets });
    } else {
      simulated.push(t);
    }
  }
  return computeSafeParallelWidth(simulated);
}

/**
 * Parallelism-preserving small-task sibling batching (#343).
 *
 * Folds remaining small sibling tasks (actual lines <= `smallTaskMaxLines`) in
 * the same compilation unit and topological layer into cohesive multi-file
 * tasks up to `batchMaxLines` / `batchMaxSymbols`, while strictly enforcing:
 *  - Never merging tasks explicitly split via Phase 3.5 `symbolTargetMappings` (#338).
 *  - Never crossing compilation-unit boundaries, never merging `[stubs]` tasks,
 *    never mixing different SCC stub/impl semantics, and never introducing cycles.
 *  - Preserving at least `maxParallelAgents` independent tasks (and safe
 *    non-overlapping stage width) in each `(compilationUnit, layer)` whenever
 *    the layer has enough work so Phase 4 concurrency is never reduced.
 */
function findSharedTargetFileTaskIds(tasks: readonly MigrationTask[]): Set<string> {
  const ownersByTarget = new Map<string, string[]>();
  for (const task of tasks) {
    const seen = new Set<string>();
    for (const tf of task.targetFiles) {
      const key = normalizeTargetFileKey(tf);
      if (seen.has(key)) continue;
      seen.add(key);
      const list = ownersByTarget.get(key) ?? [];
      list.push(task.id);
      ownersByTarget.set(key, list);
    }
  }
  const shared = new Set<string>();
  for (const ids of ownersByTarget.values()) {
    if (ids.length >= 2) {
      for (const id of ids) shared.add(id);
    }
  }
  return shared;
}

export function coalesceSmallSiblingTasks(
  options: SmallTaskBatchingOptions,
): SmallTaskBatchingResult {
  const parallelFloor = Math.max(1, options.maxParallelAgents);
  const smallTaskMaxLines = options.smallTaskMaxLines ?? DEFAULT_SMALL_TASK_MAX_LINES;
  const batchMaxLines = options.batchMaxLines ?? DEFAULT_SMALL_TASK_BATCH_MAX_LINES;
  const batchMaxSymbols = options.batchMaxSymbols ?? DEFAULT_SMALL_TASK_BATCH_MAX_SYMBOLS;
  const batchMaxTargetFiles = Math.max(1, options.batchMaxTargetFiles ?? DEFAULT_VERTICAL_CHAIN_MAX_TARGET_FILES);
  const protectedSymbolMapped = new Set<string>(options.symbolMappedTaskIds ?? []);
  // Keep tasks that still share a targetFile with another task isolated so they do not
  // absorb unrelated sibling files and amplify Phase 4 shared-file revalidation blast radius.
  const sharedTargetTaskIds = findSharedTargetFileTaskIds(options.tasks);

  const dag = createTaskDagContraction(options.tasks, options.maxLinesPerTask);
  if (dag.clonedTasks.length <= 1) {
    return { tasks: dag.getRemainingTasks(), mergedTaskCount: 0, mergeCount: 0 };
  }

  // Track tasks that originated as eligible small tasks so balanced multi-file
  // batches can keep absorbing small siblings up to `batchMaxLines`.
  const eligibleSmallIds = new Set<string>();
  for (const task of dag.clonedTasks) {
    if (dag.stubsTaskIds.has(task.id)) continue;
    if (dag.cyclicTaskIds.has(task.id)) continue;
    if (protectedSymbolMapped.has(task.id)) continue;
    if (sharedTargetTaskIds.has(task.id)) continue;
    if (task.targetFiles.length === 0) continue;
    const lines = taskActualLines(task);
    if (lines > 0 && lines <= smallTaskMaxLines) {
      eligibleSmallIds.add(task.id);
    }
  }

  if (eligibleSmallIds.size < 2) {
    return { tasks: dag.getRemainingTasks(), mergedTaskCount: 0, mergeCount: 0 };
  }

  const layers = computeTopologicalLayers(
    stripSccInternalDependencies(dag.clonedTasks, dag.sccs),
    { missingDependencyPolicy: 'ignore' },
  );

  let mergeCount = 0;

  for (const layer of layers) {
    if (layer.length <= parallelFloor) continue;

    // Partition layer by compilation unit so merges never cross unit boundaries
    // and each unit's own layer preserves the parallelism floor.
    const byUnit = new Map<string, string[]>();
    for (const task of layer) {
      const unitKey = task.compilationUnit ?? '';
      const list = byUnit.get(unitKey) ?? [];
      list.push(task.id);
      byUnit.set(unitKey, list);
    }

    for (const unitLayerIds of byUnit.values()) {
      if (unitLayerIds.length <= parallelFloor) continue;

      const liveIds = unitLayerIds.filter(id => dag.taskMap.has(id));
      const initialParallelWidth = computeSafeParallelWidth(
        liveIds.map(id => dag.taskMap.get(id)!),
      );
      const minParallelWidth = Math.min(initialParallelWidth, parallelFloor);

      // Compute an ideal target bin size that balances across `parallelFloor`
      // when concurrency is the binding constraint while packing tightly up to
      // `batchMaxLines` when the line cap is the binding constraint.
      const initialEligibleIds = liveIds.filter(id => eligibleSmallIds.has(id));
      const nonEligibleCount = liveIds.length - initialEligibleIds.length;
      const totalEligibleLines = initialEligibleIds.reduce(
        (sum, id) => sum + taskActualLines(dag.taskMap.get(id)!),
        0,
      );
      const targetEligibleBins = Math.max(1, parallelFloor - nonEligibleCount);
      const minBinsByCap = Math.max(1, Math.ceil(totalEligibleLines / batchMaxLines));
      const targetBins = Math.max(targetEligibleBins, minBinsByCap);
      const idealBinLines = Math.min(batchMaxLines, Math.ceil(totalEligibleLines / targetBins));

      while (liveIds.length > parallelFloor) {
        const eligibleLive = liveIds
          .filter(id => eligibleSmallIds.has(id) && dag.taskMap.has(id))
          .sort((a, b) =>
            taskActualLines(dag.taskMap.get(a)!) - taskActualLines(dag.taskMap.get(b)!)
            || dag.orderById.get(a)! - dag.orderById.get(b)!,
          );
        if (eligibleLive.length < 2) break;

        const currentLayerTasks = liveIds.map(id => dag.taskMap.get(id)!);
        let bestPair: {
          keeperId: string;
          absorbedId: string;
          sameDir: boolean;
          fitsIdeal: boolean;
          combinedLines: number;
          orderKey: number;
        } | undefined;

        for (let i = 0; i < eligibleLive.length; i++) {
          const aId = eligibleLive[i]!;
          const a = dag.taskMap.get(aId)!;
          for (let j = i + 1; j < eligibleLive.length; j++) {
            const bId = eligibleLive[j]!;
            const b = dag.taskMap.get(bId)!;

            if (dag.stubsDepSignature(aId) !== dag.stubsDepSignature(bId)) continue;
            const combinedLines = estimateCombinedTaskLines(a, b);
            if (combinedLines > batchMaxLines) continue;
            if (combinedTaskSymbolCount(a, b) > batchMaxSymbols) continue;
            if (combinedNormalizedTargetFileCount(a, b) > batchMaxTargetFiles) continue;
            if (dag.wouldCreateCycle(aId, bId)) continue;

            const [keeperId, absorbedId] = dag.orderById.get(aId)! <= dag.orderById.get(bId)!
              ? [aId, bId]
              : [bId, aId];
            const simulatedWidth = simulatedSafeParallelWidthAfterMerge(
              currentLayerTasks,
              keeperId,
              absorbedId,
            );
            if (simulatedWidth < minParallelWidth) continue;

            const sameDir = sharesSourceDirectory(a, b);
            const fitsIdeal = combinedLines <= idealBinLines;
            const orderKey = dag.orderById.get(keeperId)! * dag.clonedTasks.length + dag.orderById.get(absorbedId)!;

            const better = !bestPair
              || (sameDir && !bestPair.sameDir)
              || (sameDir === bestPair.sameDir && fitsIdeal && !bestPair.fitsIdeal)
              || (
                sameDir === bestPair.sameDir
                && fitsIdeal === bestPair.fitsIdeal
                && (fitsIdeal
                  ? combinedLines > bestPair.combinedLines
                  : combinedLines < bestPair.combinedLines)
              )
              || (
                sameDir === bestPair.sameDir
                && fitsIdeal === bestPair.fitsIdeal
                && combinedLines === bestPair.combinedLines
                && orderKey < bestPair.orderKey
              );
            if (better) {
              bestPair = { keeperId, absorbedId, sameDir, fitsIdeal, combinedLines, orderKey };
            }
          }
        }

        if (!bestPair) break;

        dag.contract(bestPair.keeperId, bestPair.absorbedId);
        eligibleSmallIds.delete(bestPair.absorbedId);
        const removeIdx = liveIds.indexOf(bestPair.absorbedId);
        if (removeIdx >= 0) liveIds.splice(removeIdx, 1);
        mergeCount++;
      }
    }
  }

  const remaining = dag.getRemainingTasks();
  return {
    tasks: remaining,
    mergedTaskCount: options.tasks.length - remaining.length,
    mergeCount,
  };
}

function sharesNormalizedTargetFile(a: MigrationTask, b: MigrationTask): boolean {
  const aKeys = new Set(a.targetFiles.map(normalizeTargetFileKey));
  return b.targetFiles.some(tf => aKeys.has(normalizeTargetFileKey(tf)));
}

function combinedNormalizedTargetFileCount(a: MigrationTask, b: MigrationTask): number {
  const keys = new Set<string>();
  for (const tf of a.targetFiles) keys.add(normalizeTargetFileKey(tf));
  for (const tf of b.targetFiles) keys.add(normalizeTargetFileKey(tf));
  return keys.size;
}

/**
 * Cycle-safe vertical chain contraction within the same compilation unit.
 *
 * Contracts direct dependency edges `consumer -> dep` up to the configured
 * line/symbol/file budget (`maxLines`, `maxSymbols`, `maxTargetFiles`) to pack
 * tasks toward `maxLinesPerTask` and reduce DAG depth, while strictly
 * enforcing hard correctness & safety invariants:
 *  - Never touches `[stubs]` tasks or cyclic tasks.
 *  - Never crosses compilation-unit boundaries or mixes `stubsDepSignature`.
 *  - Enforces hard actual-line (`maxLines`), symbol-count (`maxSymbols`), and
 *    distinct target-file (`maxTargetFiles`) caps.
 *  - Requires shared targetFile or shared source directory (`sharesSourceDirectory`).
 *  - Strictly rejects any contraction that would introduce a DAG cycle.
 *  - Never lifts `dep` off a multi-task parallel layer onto a higher layer
 *    when another sibling dependency already pins `consumer` higher.
 *  - Strictly rejects any contraction that would introduce a new target-file
 *    overlap with a sibling task on the merged layer or turn a shared read-only
 *    `facadeFile` into a `targetFile`.
 *  - Strictly-different-level `#338` `symbolTargetMappings` tasks may contract
 *    vertically (they cannot run concurrently anyway) while preserving their
 *    `facadeFiles` and keeping same-level peers strictly disjoint.
 */
export function coalesceVerticalChains(
  options: VerticalChainCoalesceOptions,
): VerticalChainCoalesceResult {
  const maxLines = options.maxLines ?? DEFAULT_COALESCE_MAX_LINES;
  const maxSymbols = options.maxSymbols ?? DEFAULT_COALESCE_MAX_SYMBOLS;
  const maxTargetFiles = Math.max(1, options.maxTargetFiles ?? DEFAULT_VERTICAL_CHAIN_MAX_TARGET_FILES);

  const dag = createTaskDagContraction(options.tasks, options.maxLinesPerTask);
  if (dag.clonedTasks.length <= 1) {
    return { tasks: dag.getRemainingTasks(), mergedTaskCount: 0, mergeCount: 0 };
  }

  let mergeCount = 0;
  let progress = true;
  while (progress) {
    progress = false;
    const liveTasks = dag.getRemainingTasks();
    if (liveTasks.length <= 1) break;
    // Isolate tasks that rewrite a targetFile already owned by an upstream predecessor
    // so shared-file rewriters stay small and never accumulate unrelated target files.
    const ownersByTarget = new Map<string, string[]>();
    for (const task of liveTasks) {
      for (const tf of task.targetFiles) {
        const key = normalizeTargetFileKey(tf);
        const list = ownersByTarget.get(key) ?? [];
        if (!list.includes(task.id)) list.push(task.id);
        ownersByTarget.set(key, list);
      }
    }
    const dependentSharedRewriters = new Set<string>();
    for (const ids of ownersByTarget.values()) {
      if (ids.length < 2) continue;
      for (const id of ids) {
        if (ids.some(other => other !== id && dag.canReach(id, other))) {
          dependentSharedRewriters.add(id);
        }
      }
    }

    const layers = computeTopologicalLayers(
      stripSccInternalDependencies(liveTasks, dag.sccs),
      { missingDependencyPolicy: 'ignore' },
    );

    const taskLayerIndex = new Map<string, number>();
    const unitLayerTasks = new Map<string, MigrationTask[]>();
    for (let l = 0; l < layers.length; l++) {
      for (const task of layers[l]!) {
        taskLayerIndex.set(task.id, l);
        const key = `${task.compilationUnit ?? ''}\0${l}`;
        const bucket = unitLayerTasks.get(key) ?? [];
        bucket.push(task);
        unitLayerTasks.set(key, bucket);
      }
    }

    const getUnitLayer = (task: MigrationTask): MigrationTask[] => {
      const l = taskLayerIndex.get(task.id);
      if (l === undefined) return [];
      return unitLayerTasks.get(`${task.compilationUnit ?? ''}\0${l}`) ?? [];
    };

    const computeMergedLayerIndex = (consumer: MigrationTask, dep: MigrationTask): number => {
      const depLayerIdx = taskLayerIndex.get(dep.id) ?? 0;
      let mergedLayerIdx = depLayerIdx;
      for (const otherDepId of dag.deps.get(consumer.id) ?? []) {
        if (otherDepId === dep.id) continue;
        const otherLayer = taskLayerIndex.get(otherDepId);
        if (otherLayer !== undefined) {
          mergedLayerIdx = Math.max(mergedLayerIdx, otherLayer + 1);
        }
      }
      return mergedLayerIdx;
    };

    // Verify that placing the contracted `{dep, consumer}` task on `mergedLayerIdx`
    // does not introduce a brand-new overlap with any sibling on that layer.
    const introducesMergedLayerTargetConflict = (
      consumer: MigrationTask,
      dep: MigrationTask,
      mergedLayerIdx: number,
    ): boolean => {
      const mergedTargetKeys = new Set<string>();
      for (const tf of dep.targetFiles) mergedTargetKeys.add(normalizeTargetFileKey(tf));
      for (const tf of consumer.targetFiles) mergedTargetKeys.add(normalizeTargetFileKey(tf));

      const unitKey = `${dep.compilationUnit ?? ''}\0${mergedLayerIdx}`;
      const siblings = unitLayerTasks.get(unitKey) ?? [];
      for (const sibling of siblings) {
        if (sibling.id === dep.id || sibling.id === consumer.id) continue;
        for (const tf of sibling.targetFiles) {
          const key = normalizeTargetFileKey(tf);
          if (!mergedTargetKeys.has(key)) continue;
          // Reject if this overlap is newly introduced (neither task previously
          // sat on `mergedLayerIdx` with this targetFile).
          const depAlreadyHadOnLayer =
            taskLayerIndex.get(dep.id) === mergedLayerIdx
            && dep.targetFiles.some(dtf => normalizeTargetFileKey(dtf) === key);
          const consumerAlreadyHadOnLayer =
            taskLayerIndex.get(consumer.id) === mergedLayerIdx
            && consumer.targetFiles.some(ctf => normalizeTargetFileKey(ctf) === key);
          if (!depAlreadyHadOnLayer && !consumerAlreadyHadOnLayer) {
            return true;
          }
        }
      }
      return false;
    };

    let bestPair: {
      keeperId: string;
      absorbedId: string;
      sharesTarget: boolean;
      bothSingleton: boolean;
      privateDep: boolean;
      combinedLines: number;
      orderKey: number;
    } | undefined;

    for (const consumer of liveTasks) {
      const consumerId = consumer.id;
      if (dag.stubsTaskIds.has(consumerId) || dag.cyclicTaskIds.has(consumerId)) continue;
      if (consumer.targetFiles.length === 0) continue;

      const consumerLayer = getUnitLayer(consumer);
      const consumerWidth = consumerLayer.length;
      const consumerFacadeKeys = new Set((consumer.facadeFiles ?? []).map(normalizeTargetFileKey));
      const consumerTargetKeys = new Set(consumer.targetFiles.map(normalizeTargetFileKey));

      for (const depId of dag.deps.get(consumerId) ?? []) {
        const dep = dag.taskMap.get(depId);
        if (!dep) continue;
        if (dag.stubsTaskIds.has(depId) || dag.cyclicTaskIds.has(depId)) continue;
        if (dep.targetFiles.length === 0) continue;
        if (consumer.compilationUnit !== dep.compilationUnit) continue;
        if (dag.stubsDepSignature(consumerId) !== dag.stubsDepSignature(depId)) continue;

        // Never merge if either task writes a file that the other treats as a read-only facade.
        const depFacadeKeys = new Set((dep.facadeFiles ?? []).map(normalizeTargetFileKey));
        if (
          dep.targetFiles.some(tf => consumerFacadeKeys.has(normalizeTargetFileKey(tf)))
          || consumer.targetFiles.some(tf => depFacadeKeys.has(normalizeTargetFileKey(tf)))
          || [...consumerTargetKeys].some(k => depFacadeKeys.has(k))
        ) {
          continue;
        }

        const depLayer = getUnitLayer(dep);
        const depWidth = depLayer.length;
        const bothSingleton = consumerWidth === 1 && depWidth === 1;
        const privateDep = (dag.revDeps.get(depId)?.size ?? 0) === 1;

        const depLayerIdx = taskLayerIndex.get(dep.id) ?? 0;
        const mergedLayerIdx = computeMergedLayerIndex(consumer, dep);
        // Never lift `dep` off a multi-task parallel layer onto a higher layer
        // when another sibling dependency already pins `consumer` above `depLayerIdx`:
        // that would destroy parallel width on `depLayerIdx` without reducing depth.
        if (mergedLayerIdx > depLayerIdx && depWidth > 1) {
          continue;
        }

        const sharesTarget = sharesNormalizedTargetFile(consumer, dep);
        if (!sharesTarget && (dependentSharedRewriters.has(consumerId) || dependentSharedRewriters.has(depId))) {
          continue;
        }
        if (!sharesTarget && !sharesSourceDirectory(consumer, dep)) continue;
        if (combinedNormalizedTargetFileCount(consumer, dep) > maxTargetFiles) continue;

        const combinedLines = estimateCombinedTaskLines(consumer, dep);
        if (combinedLines > maxLines) continue;
        if (combinedTaskSymbolCount(consumer, dep) > maxSymbols) continue;
        if (dag.wouldCreateCycle(consumerId, depId)) continue;

        if (introducesMergedLayerTargetConflict(consumer, dep, mergedLayerIdx)) {
          continue;
        }

        const keeperId = depId;
        const absorbedId = consumerId;
        const orderKey = dag.orderById.get(keeperId)! * dag.clonedTasks.length + dag.orderById.get(absorbedId)!;

        const better = !bestPair
          || (sharesTarget && !bestPair.sharesTarget)
          || (sharesTarget === bestPair.sharesTarget && bothSingleton && !bestPair.bothSingleton)
          || (
            sharesTarget === bestPair.sharesTarget
            && bothSingleton === bestPair.bothSingleton
            && privateDep && !bestPair.privateDep
          )
          || (
            sharesTarget === bestPair.sharesTarget
            && bothSingleton === bestPair.bothSingleton
            && privateDep === bestPair.privateDep
            && combinedLines < bestPair.combinedLines
          )
          || (
            sharesTarget === bestPair.sharesTarget
            && bothSingleton === bestPair.bothSingleton
            && privateDep === bestPair.privateDep
            && combinedLines === bestPair.combinedLines
            && orderKey < bestPair.orderKey
          );
        if (better) {
          bestPair = {
            keeperId,
            absorbedId,
            sharesTarget,
            bothSingleton,
            privateDep,
            combinedLines,
            orderKey,
          };
        }
      }
    }

    if (bestPair) {
      dag.contract(bestPair.keeperId, bestPair.absorbedId);
      mergeCount++;
      progress = true;
    }
  }

  const remaining = dag.getRemainingTasks();
  return {
    tasks: remaining,
    mergedTaskCount: options.tasks.length - remaining.length,
    mergeCount,
  };
}

/**
 * Combined post-Phase-3.5 coalescing pipeline (#343):
 *   1. Cycle-aware target-file coalescing for tasks still sharing `targetFiles`
 *      after `remapTasksFromInterfaceContracts`.
 *   2. Parallelism-preserving small-task sibling batching within the same
 *      compilation unit and topological layer.
 *   3. Conservative vertical chain contraction for narrow/singleton layers
 *      within the same compilation unit.
 *
 * Strictly preserves `#338` `symbolTargetMappings` / `facadeFiles`, compilation
 * unit boundaries, `[stubs]` semantics, DAG acyclicity, and `maxParallelAgents`
 * layer concurrency.
 */
export function coalescePostContractTasks(
  options: PostContractCoalesceOptions,
): PostContractCoalesceResult {
  const coalesceMaxLines = options.coalesceMaxLines
    ?? Math.max(options.maxLinesPerTask, DEFAULT_COALESCE_MAX_LINES);
  const symbolScale = Math.max(1, options.maxLinesPerTask / 1000);
  const coalesceMaxSymbols = options.coalesceMaxSymbols
    ?? Math.round(DEFAULT_COALESCE_MAX_SYMBOLS * symbolScale);
  const smallTaskMaxLines = options.smallTaskMaxLines ?? DEFAULT_SMALL_TASK_MAX_LINES;
  const smallTaskBatchMaxLines = options.smallTaskBatchMaxLines
    ?? Math.min(coalesceMaxLines, Math.max(options.maxLinesPerTask, DEFAULT_SMALL_TASK_BATCH_MAX_LINES));
  const smallBatchScale = Math.max(1, smallTaskBatchMaxLines / DEFAULT_SMALL_TASK_BATCH_MAX_LINES);
  const smallTaskBatchMaxSymbols = options.smallTaskBatchMaxSymbols
    ?? Math.round(DEFAULT_SMALL_TASK_BATCH_MAX_SYMBOLS * Math.min(symbolScale, smallBatchScale));
  const verticalChainMaxTargetFiles = options.verticalChainMaxTargetFiles
    ?? DEFAULT_VERTICAL_CHAIN_MAX_TARGET_FILES;

  const targetPass = coalesceTasksByTargetFiles({
    tasks: options.tasks,
    maxLines: coalesceMaxLines,
    maxLinesPerTask: options.maxLinesPerTask,
    maxSymbols: coalesceMaxSymbols,
    symbolMappedTaskIds: options.symbolMappedTaskIds,
    symbolMappedTargetsByTask: options.symbolMappedTargetsByTask,
  });

  const smallPass = coalesceSmallSiblingTasks({
    tasks: targetPass.tasks,
    maxParallelAgents: options.maxParallelAgents,
    maxLinesPerTask: options.maxLinesPerTask,
    smallTaskMaxLines,
    batchMaxLines: smallTaskBatchMaxLines,
    batchMaxSymbols: smallTaskBatchMaxSymbols,
    symbolMappedTaskIds: targetPass.symbolMappedTaskIds,
  });

  const verticalPass = coalesceVerticalChains({
    tasks: smallPass.tasks,
    maxParallelAgents: options.maxParallelAgents,
    maxLines: coalesceMaxLines,
    maxLinesPerTask: options.maxLinesPerTask,
    maxSymbols: coalesceMaxSymbols,
    maxTargetFiles: verticalChainMaxTargetFiles,
    symbolMappedTaskIds: targetPass.symbolMappedTaskIds,
  });

  return {
    tasks: verticalPass.tasks,
    targetFileMerges: targetPass.mergeCount,
    smallTaskMerges: smallPass.mergeCount,
    verticalChainMerges: verticalPass.mergeCount,
    totalMergedTasks:
      targetPass.mergedTaskCount + smallPass.mergedTaskCount + verticalPass.mergedTaskCount,
  };
}
