/**
 * Deterministic audit inventory construction and bounded semantic sharding
 * for Phase 5 Final Parity Verification.
 *
 * Builds a reproducible, language-agnostic audit plan from migration artifacts
 * (`tasks-merged.json`, `compilation-units.json`, `interface-contracts.json`),
 * source files, `buildProfiles`, `nonCodeAssets`, and `excludePatterns`.
 */

import { realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import type { MigrationFlowContext } from '../context.js';
import type { CompilationUnit, MigrationTask } from '../../agents/types.js';
import type { UnitInterfaceContract } from '../../agents/registry.js';
import type { SourceBuildProfile, SourceNonCodeAsset } from '../../config/schema.js';
import { ALWAYS_EXCLUDED_DIRS } from '../../core/target-change-set.js';
import { topologicalSort } from '../../execution/task-graph.js';
import { ensureDir, fileExists, readJson, writeJson } from '../../util/fs.js';

export const DEFAULT_MAX_SOURCE_FILES_PER_SHARD = 12;
export const DEFAULT_MAX_LINES_PER_SHARD = 3_000;

export type AuditScopeKind = 'whole-repo' | 'unit' | 'shard' | 'workspace';

export interface AuditLineRange {
  sourceFile: string;
  start: number;
  end: number;
  taskId?: string;
}

export interface AuditInventoryItem {
  itemId: string;
  sourceFile: string;
  lineRange?: { start: number; end: number };
  estimatedLines: number;
  taskIds: string[];
  targetFiles: string[];
  unitId?: string;
  directory: string;
  oversized: boolean;
  oversizedReason?: string;
}

export interface AuditCrossUnitBoundary {
  unitId: string;
  unitName: string;
  targetPath: string;
  dependsOn: string[];
  contractCount: number;
  contractOutputFiles: string[];
}

export interface AuditOversizedItem {
  itemId: string;
  sourceFile: string;
  unitId?: string;
  estimatedLines: number;
  limit: number;
  reason: string;
}

export interface AuditScope {
  scopeId: string;
  stepId: string;
  workItemId: string;
  kind: AuditScopeKind;
  unitId?: string;
  unitName?: string;
  targetPath?: string;
  sourceFiles: string[];
  targetFiles: string[];
  lineRanges: AuditLineRange[];
  rootManifests: string[];
  crossUnitBoundaries: AuditCrossUnitBoundary[];
  items: AuditInventoryItem[];
  totalLines: number;
  oversized: boolean;
  oversizedReason?: string;
}

export interface FinalParityAuditInventory {
  version: 1;
  generatedAt: string;
  targetTreeOid: string;
  mode: 'single' | 'sharded';
  limits: {
    maxSourceFilesPerShard: number;
    maxLinesPerShard: number;
  };
  sourceFileCount: number;
  totalLines: number;
  exclusions: string[];
  buildProfiles: SourceBuildProfile[];
  nonCodeAssets: SourceNonCodeAsset[];
  rootManifests: string[];
  crossUnitBoundaries: AuditCrossUnitBoundary[];
  oversizedItems: AuditOversizedItem[];
  scopes: AuditScope[];
}

export interface BuildAuditInventoryOptions {
  maxSourceFilesPerShard?: number;
  maxLinesPerShard?: number;
  targetTreeOid?: string;
}

const ROOT_MANIFEST_EXACT_NAMES = new Set([
  'package.json',
  'tsconfig.json',
  'Cargo.toml',
  'Cargo.lock',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'go.mod',
  'go.work',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'CMakeLists.txt',
  'Makefile',
  'GNUmakefile',
  'meson.build',
  'deno.json',
  'deno.jsonc',
  'composer.json',
  'Gemfile',
  'mix.exs',
  'stack.yaml',
  'cabal.project',
  'BUILD.bazel',
  'WORKSPACE',
  'WORKSPACE.bazel',
  'MODULE.bazel',
  'flake.nix',
]);

const ROOT_MANIFEST_EXTENSIONS = ['.sln', '.csproj', '.fsproj', '.vbproj', '.cabal'] as const;

function isRootManifestFilename(filename: string): boolean {
  if (ROOT_MANIFEST_EXACT_NAMES.has(filename)) return true;
  return ROOT_MANIFEST_EXTENSIONS.some(ext => filename.endsWith(ext));
}

function toPosixPath(p: string): string {
  const slashes = p.replaceAll('\\', '/');
  if (!slashes) return '';
  const normalized = posix.normalize(slashes);
  return normalized === '.' ? '' : normalized.replace(/^\.\//, '');
}

function collectCandidateRoots(rootDir: string): string[] {
  const roots: string[] = [];
  const addRoot = (candidate: string) => {
    const clean = candidate.replaceAll('\\', '/').replace(/\/+$/, '');
    if (clean && !roots.includes(clean)) roots.push(clean);
  };
  addRoot(rootDir);
  addRoot(resolve(rootDir));
  try {
    addRoot(realpathSync(rootDir));
  } catch {
    // Non-existent synthetic root in unit tests
  }
  // Prefer longest matching prefix first
  roots.sort((a, b) => b.length - a.length);
  return roots;
}

function stripAnyRoot(candidatePath: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    if (candidatePath === root) return '';
    if (candidatePath.startsWith(`${root}/`)) {
      return toPosixPath(candidatePath.slice(root.length + 1));
    }
  }
  return undefined;
}

function normalizeRelativeToRoot(rawPath: string, rootDir: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const candidateRoots = collectCandidateRoots(rootDir);
  const rawPosix = trimmed.replaceAll('\\', '/');

  if (isAbsolute(trimmed)) {
    const candidates: string[] = [];
    try {
      candidates.push(realpathSync(trimmed).replaceAll('\\', '/'));
    } catch {
      // File may not exist on disk (e.g., synthetic path or uncreated target)
    }
    const resolved = resolve(trimmed).replaceAll('\\', '/');
    if (!candidates.includes(resolved)) candidates.push(resolved);
    if (!candidates.includes(rawPosix)) candidates.push(rawPosix);

    for (const candidate of candidates) {
      const stripped = stripAnyRoot(candidate, candidateRoots);
      if (stripped !== undefined) return stripped;
    }

    // Fallback: resolve canonical parent directory when file doesn't exist yet
    try {
      const parentReal = realpathSync(dirname(trimmed)).replaceAll('\\', '/');
      const leaf = posix.basename(rawPosix);
      const joined = `${parentReal.replace(/\/+$/, '')}/${leaf}`;
      const stripped = stripAnyRoot(joined, candidateRoots);
      if (stripped !== undefined) return stripped;
    } catch {
      // Ignore non-existent parent
    }

    return toPosixPath(resolved);
  }

  const strippedDirect = stripAnyRoot(rawPosix, candidateRoots);
  if (strippedDirect !== undefined) return strippedDirect;
  return toPosixPath(rawPosix);
}

/**
 * Compile a normalized POSIX glob pattern into a RegExp.
 * Supports `**`, `*`, `?`, and character classes `[...]`.
 */
function globToRegExp(pattern: string): RegExp {
  const clean = toPosixPath(pattern.trim());
  let regex = '^';
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i]!;
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        if (clean[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
        } else {
          regex += '.*';
          i += 2;
        }
      } else {
        regex += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regex += '[^/]';
      i += 1;
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

export function isExcludedByPatterns(relPath: string, excludePatterns: readonly string[]): boolean {
  const normalized = toPosixPath(relPath);
  if (!normalized) return true;
  const segments = normalized.split('/');
  if (segments.some(seg => ALWAYS_EXCLUDED_DIRS.has(seg))) return true;
  for (const pattern of excludePatterns) {
    if (!pattern) continue;
    const re = globToRegExp(pattern);
    if (re.test(normalized)) return true;
  }
  return false;
}

export function finalParityInventoryArtifactPath(
  ctx: MigrationFlowContext,
  iterationTag?: string,
): string {
  const filename = iterationTag
    ? `final-parity-inventory-${iterationTag}.json`
    : 'final-parity-inventory.json';
  return join(ctx.paths.artifactsPlanningDir, filename);
}

async function loadPersistedTasks(ctx: MigrationFlowContext): Promise<MigrationTask[]> {
  const tasksPath = join(ctx.paths.artifactsPlanningDir, 'tasks-merged.json');
  if (!(await fileExists(tasksPath))) return [];
  try {
    const parsed = await readJson<unknown>(tasksPath);
    return Array.isArray(parsed) ? (parsed as MigrationTask[]) : [];
  } catch {
    return [];
  }
}

async function loadPersistedCompilationUnits(ctx: MigrationFlowContext): Promise<CompilationUnit[]> {
  const cuPath = join(ctx.paths.artifactsPlanningDir, 'compilation-units.json');
  if (!(await fileExists(cuPath))) return [];
  try {
    const parsed = await readJson<unknown>(cuPath);
    return Array.isArray(parsed) ? (parsed as CompilationUnit[]) : [];
  } catch {
    return [];
  }
}

async function loadPersistedContracts(ctx: MigrationFlowContext): Promise<UnitInterfaceContract[]> {
  const contractsPath = join(ctx.paths.artifactsPlanningDir, 'interface-contracts.json');
  if (!(await fileExists(contractsPath))) return [];
  try {
    const parsed = await readJson<unknown>(contractsPath);
    return Array.isArray(parsed) ? (parsed as UnitInterfaceContract[]) : [];
  } catch {
    return [];
  }
}

async function walkSourceFiles(
  sourceRoot: string,
  excludePatterns: readonly string[],
): Promise<{ files: string[]; rootManifests: string[] }> {
  const files: string[] = [];
  const rootManifests: string[] = [];

  try {
    const rootStat = await stat(sourceRoot);
    if (!rootStat.isDirectory()) return { files, rootManifests };
  } catch {
    return { files, rootManifests };
  }

  const visit = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const sortedEntries = [...entries].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sortedEntries) {
      if (ALWAYS_EXCLUDED_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      const relPath = toPosixPath(relative(sourceRoot, fullPath));
      if (isExcludedByPatterns(relPath, excludePatterns)) continue;
      if (entry.isDirectory()) {
        await visit(fullPath, depth + 1);
      } else if (entry.isFile()) {
        if (depth === 0 && isRootManifestFilename(entry.name)) {
          rootManifests.push(relPath);
        }
        files.push(relPath);
      }
    }
  };

  await visit(sourceRoot, 0);
  files.sort();
  rootManifests.sort();
  return { files, rootManifests };
}

async function discoverTargetRootManifests(targetRoot: string): Promise<string[]> {
  try {
    const entries = await readdir(targetRoot, { withFileTypes: true });
    return entries
      .filter(entry => entry.isFile() && isRootManifestFilename(entry.name))
      .map(entry => toPosixPath(entry.name))
      .sort();
  } catch {
    return [];
  }
}

async function countFileLines(absPath: string): Promise<number | undefined> {
  try {
    const buf = await readFile(absPath);
    // Treat binary files (containing NUL bytes) as opaque single-unit assets rather than line-counted text.
    if (buf.includes(0)) return undefined;
    if (buf.length === 0) return 0;
    let lines = 1;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) lines++;
    }
    if (buf[buf.length - 1] === 0x0a) lines--;
    return Math.max(1, lines);
  } catch {
    return undefined;
  }
}

function spanLines(range?: { start: number; end: number }): number | undefined {
  if (!range) return undefined;
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end < range.start) {
    return undefined;
  }
  return Math.max(1, range.end - range.start + 1);
}

/**
 * Resolve a task's line range for `sourceFile`, preferring `task.fileRanges`
 * and falling back to `task.lineRange` ONLY for single-file tasks.
 */
function resolveTaskRangeForSourceFile(
  task: MigrationTask,
  sourceFile: string,
  sourceRoot: string,
): { start: number; end: number } | undefined {
  if (task.fileRanges) {
    for (const [rawKey, range] of Object.entries(task.fileRanges)) {
      if (normalizeRelativeToRoot(rawKey, sourceRoot) === sourceFile && spanLines(range) !== undefined) {
        return range;
      }
    }
  }
  if (task.sourceFiles.length === 1 && spanLines(task.lineRange) !== undefined) {
    return task.lineRange;
  }
  return undefined;
}

/**
 * Attempt to subdivide an oversized span `[fullSpan.start, fullSpan.end]` of
 * `sourceFile` along symbol boundaries belonging strictly to `sourceFile`.
 *
 * Guarantees:
 * - Only symbols whose normalized `file` matches `sourceFile` are considered.
 * - Subdivided chunks partition the ENTIRE `[fullSpan.start, fullSpan.end]`
 *   span contiguously with zero uncovered lines dropped.
 * - Every resulting chunk has `estimatedLines <= maxLinesPerShard`.
 * - Never collapses an oversized span into a single non-oversized chunk
 *   (requires `chunks.length >= 2`); returns `undefined` otherwise so the
 *   caller fails closed by marking the item `oversized: true`.
 */
function trySubdivideTaskBySymbols(
  sourceFile: string,
  sourceRoot: string,
  task: MigrationTask,
  targetFiles: string[],
  unitId: string | undefined,
  fullSpan: { start: number; end: number },
  maxLinesPerShard: number,
): AuditInventoryItem[] | undefined {
  const fullLines = fullSpan.end - fullSpan.start + 1;
  if (fullLines <= maxLinesPerShard) return undefined;

  const symbols = (task.symbols ?? [])
    .filter(s =>
      normalizeRelativeToRoot(s.file, sourceRoot) === sourceFile &&
      Number.isFinite(s.startLine) &&
      Number.isFinite(s.endLine) &&
      s.endLine >= s.startLine &&
      s.endLine >= fullSpan.start &&
      s.startLine <= fullSpan.end,
    )
    .map(s => ({
      name: s.name,
      startLine: Math.max(fullSpan.start, s.startLine),
      endLine: Math.min(fullSpan.end, s.endLine),
    }))
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine || a.name.localeCompare(b.name));

  if (symbols.length < 2) return undefined;

  // Merge overlapping symbols into atomic non-overlapping symbol intervals
  const atomicIntervals: Array<{ start: number; end: number }> = [];
  for (const sym of symbols) {
    const prev = atomicIntervals[atomicIntervals.length - 1];
    if (prev && sym.startLine <= prev.end) {
      prev.end = Math.max(prev.end, sym.endLine);
    } else {
      atomicIntervals.push({ start: sym.startLine, end: sym.endLine });
    }
  }
  if (atomicIntervals.length < 2) return undefined;

  // Extend atomic intervals to partition the full [fullSpan.start, fullSpan.end]
  // contiguously (leading lines -> first interval, gaps -> preceding interval,
  // trailing lines -> last interval) so NO line is ever dropped.
  const partitionSpans: Array<{ start: number; end: number }> = atomicIntervals.map((iv, idx) => ({
    start: idx === 0 ? fullSpan.start : iv.start,
    end: idx === atomicIntervals.length - 1
      ? fullSpan.end
      : atomicIntervals[idx + 1]!.start - 1,
  }));

  for (const part of partitionSpans) {
    if (part.end < part.start || (part.end - part.start + 1) > maxLinesPerShard) {
      return undefined;
    }
  }

  // Greedily pack adjacent partition spans up to maxLinesPerShard
  const directory = toPosixPath(dirname(sourceFile));
  const chunks: AuditInventoryItem[] = [];
  let chunkStart = partitionSpans[0]!.start;
  let chunkEnd = partitionSpans[0]!.end;

  for (let i = 1; i < partitionSpans.length; i++) {
    const part = partitionSpans[i]!;
    const proposedLines = part.end - chunkStart + 1;
    if (proposedLines > maxLinesPerShard) {
      chunks.push({
        itemId: `task:${task.id}:${sourceFile}:${chunkStart}-${chunkEnd}`,
        sourceFile,
        lineRange: { start: chunkStart, end: chunkEnd },
        estimatedLines: chunkEnd - chunkStart + 1,
        taskIds: [task.id],
        targetFiles: [...targetFiles],
        unitId,
        directory,
        oversized: false,
      });
      chunkStart = part.start;
      chunkEnd = part.end;
    } else {
      chunkEnd = part.end;
    }
  }

  chunks.push({
    itemId: `task:${task.id}:${sourceFile}:${chunkStart}-${chunkEnd}`,
    sourceFile,
    lineRange: { start: chunkStart, end: chunkEnd },
    estimatedLines: chunkEnd - chunkStart + 1,
    taskIds: [task.id],
    targetFiles: [...targetFiles],
    unitId,
    directory,
    oversized: false,
  });

  // Never collapse an oversized span into a single chunk
  if (chunks.length < 2) return undefined;
  return chunks;
}

/**
 * Compute uncovered line intervals within `[1, totalLines]` given a list of
 * covered inclusive ranges.
 */
function findUncoveredLineRanges(
  totalLines: number,
  coveredRanges: ReadonlyArray<{ start: number; end: number }>,
): Array<{ start: number; end: number }> {
  if (totalLines <= 0) return [];
  const clamped = coveredRanges
    .map(r => ({ start: Math.max(1, r.start), end: Math.min(totalLines, r.end) }))
    .filter(r => r.end >= r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const gaps: Array<{ start: number; end: number }> = [];
  let cursor = 1;
  for (const r of clamped) {
    if (r.start > cursor) {
      gaps.push({ start: cursor, end: r.start - 1 });
    }
    if (r.end >= cursor) {
      cursor = r.end + 1;
    }
  }
  if (cursor <= totalLines) {
    gaps.push({ start: cursor, end: totalLines });
  }
  return gaps;
}

function buildTaskTargetIndex(
  tasks: readonly MigrationTask[],
  contracts: readonly UnitInterfaceContract[],
  sourceRoot: string,
  targetRoot: string,
): {
  tasksBySource: Map<string, MigrationTask[]>;
  taskOrderRank: Map<string, number>;
  contractTargetsBySource: Map<string, Set<string>>;
} {
  let orderedTaskIds: string[];
  try {
    orderedTaskIds = topologicalSort(
      tasks.map(t => ({ id: t.id, dependencies: t.dependencies })),
      { missingDependencyPolicy: 'ignore' },
    ).map(t => t.id);
  } catch {
    orderedTaskIds = tasks.map(t => t.id).sort();
  }
  const taskOrderRank = new Map<string, number>(orderedTaskIds.map((id, idx) => [id, idx]));

  const tasksBySource = new Map<string, MigrationTask[]>();
  for (const task of tasks) {
    for (const rawSource of task.sourceFiles) {
      const rel = normalizeRelativeToRoot(rawSource, sourceRoot);
      if (!rel) continue;
      const list = tasksBySource.get(rel) ?? [];
      list.push(task);
      tasksBySource.set(rel, list);
    }
  }
  for (const list of tasksBySource.values()) {
    list.sort((a, b) =>
      (a.lineRange?.start ?? 0) - (b.lineRange?.start ?? 0) ||
      (taskOrderRank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (taskOrderRank.get(b.id) ?? Number.MAX_SAFE_INTEGER) ||
      a.id.localeCompare(b.id),
    );
  }

  const contractTargetsBySource = new Map<string, Set<string>>();
  for (const contract of contracts) {
    if (contract.sourceFileMappings) {
      for (const [rawSrc, rawTgt] of Object.entries(contract.sourceFileMappings)) {
        const relSrc = normalizeRelativeToRoot(rawSrc, sourceRoot);
        const relTgt = normalizeRelativeToRoot(rawTgt, targetRoot);
        if (!relSrc || !relTgt) continue;
        const set = contractTargetsBySource.get(relSrc) ?? new Set<string>();
        set.add(relTgt);
        contractTargetsBySource.set(relSrc, set);
      }
    }
    if (contract.symbolTargetMappings) {
      for (const mapping of contract.symbolTargetMappings) {
        const relSrc = normalizeRelativeToRoot(mapping.sourceFile, sourceRoot);
        const relTgt = normalizeRelativeToRoot(mapping.targetFile, targetRoot);
        if (!relSrc || !relTgt) continue;
        const set = contractTargetsBySource.get(relSrc) ?? new Set<string>();
        set.add(relTgt);
        if (mapping.facadeFile) {
          const relFacade = normalizeRelativeToRoot(mapping.facadeFile, targetRoot);
          if (relFacade) set.add(relFacade);
        }
        contractTargetsBySource.set(relSrc, set);
      }
    }
  }

  return { tasksBySource, taskOrderRank, contractTargetsBySource };
}

function resolveItemTargetFiles(
  sourceFile: string,
  tasks: readonly MigrationTask[],
  contractTargetsBySource: ReadonlyMap<string, ReadonlySet<string>>,
  targetRoot: string,
): string[] {
  const targets = new Set<string>();
  for (const task of tasks) {
    for (const rawTgt of task.targetFiles) {
      const rel = normalizeRelativeToRoot(rawTgt, targetRoot);
      if (rel) targets.add(rel);
    }
  }
  const fromContracts = contractTargetsBySource.get(sourceFile);
  if (fromContracts) {
    for (const rel of fromContracts) targets.add(rel);
  }
  return [...targets].sort();
}

async function buildItemsForSourceFiles(
  sourceFiles: readonly string[],
  unitId: string | undefined,
  sourceRoot: string,
  targetRoot: string,
  tasksBySource: ReadonlyMap<string, MigrationTask[]>,
  contractTargetsBySource: ReadonlyMap<string, ReadonlySet<string>>,
  maxLinesPerShard: number,
): Promise<AuditInventoryItem[]> {
  const items: AuditInventoryItem[] = [];
  const uniqueSources = [...new Set(sourceFiles)].sort();

  for (const sourceFile of uniqueSources) {
    const absSource = resolve(sourceRoot, sourceFile);
    const diskLines = await countFileLines(absSource);
    const coveringTasks = tasksBySource.get(sourceFile) ?? [];
    const directory = toPosixPath(dirname(sourceFile));

    const tasksWithRanges = coveringTasks
      .map(task => ({ task, range: resolveTaskRangeForSourceFile(task, sourceFile, sourceRoot) }))
      .filter((entry): entry is { task: MigrationTask; range: { start: number; end: number } } =>
        entry.range !== undefined,
      );

    // Subdivide by distinct task line ranges when multiple tasks partition the file
    if (tasksWithRanges.length > 1) {
      tasksWithRanges.sort(
        (a, b) => a.range.start - b.range.start || a.range.end - b.range.end || a.task.id.localeCompare(b.task.id),
      );
      for (const { task, range } of tasksWithRanges) {
        const estimatedLines = spanLines(range)!;
        const targetFiles = resolveItemTargetFiles(sourceFile, [task], contractTargetsBySource, targetRoot);

        if (estimatedLines > maxLinesPerShard) {
          const subdivided = trySubdivideTaskBySymbols(
            sourceFile,
            sourceRoot,
            task,
            targetFiles,
            unitId,
            range,
            maxLinesPerShard,
          );
          if (subdivided) {
            items.push(...subdivided);
          } else {
            items.push({
              itemId: `task:${task.id}:${sourceFile}:${range.start}-${range.end}`,
              sourceFile,
              lineRange: { start: range.start, end: range.end },
              estimatedLines,
              taskIds: [task.id],
              targetFiles,
              unitId,
              directory,
              oversized: true,
              oversizedReason:
                `Oversized task slice ${task.id} (${sourceFile}:${range.start}-${range.end}, ` +
                `${estimatedLines} lines) exceeds shard limit (${maxLinesPerShard} lines) and cannot be validly subdivided`,
            });
          }
        } else {
          items.push({
            itemId: `task:${task.id}:${sourceFile}:${range.start}-${range.end}`,
            sourceFile,
            lineRange: { start: range.start, end: range.end },
            estimatedLines,
            taskIds: [task.id],
            targetFiles,
            unitId,
            directory,
            oversized: false,
          });
        }
      }

      // Ensure any lines on disk outside the task line ranges are never silently dropped
      if (diskLines !== undefined && diskLines > 0) {
        const uncoveredGaps = findUncoveredLineRanges(diskLines, tasksWithRanges.map(e => e.range));
        const allTaskTargets = resolveItemTargetFiles(sourceFile, coveringTasks, contractTargetsBySource, targetRoot);
        for (const gap of uncoveredGaps) {
          const gapLines = gap.end - gap.start + 1;
          const isOversizedGap = gapLines > maxLinesPerShard;
          items.push({
            itemId: `file:${sourceFile}:${gap.start}-${gap.end}`,
            sourceFile,
            lineRange: { start: gap.start, end: gap.end },
            estimatedLines: gapLines,
            taskIds: [],
            targetFiles: allTaskTargets,
            unitId,
            directory,
            oversized: isOversizedGap,
            ...(isOversizedGap
              ? {
                  oversizedReason:
                    `Uncovered source range "${sourceFile}:${gap.start}-${gap.end}" (${gapLines} lines) ` +
                    `exceeds shard limit (${maxLinesPerShard} lines) and has no valid task/symbol subdivision`,
                }
              : {}),
          });
        }
      }
      continue;
    }

    // Single task or un-tasked file
    const singleTask = coveringTasks.length === 1 ? coveringTasks[0] : undefined;
    const singleTaskRange = singleTask
      ? resolveTaskRangeForSourceFile(singleTask, sourceFile, sourceRoot)
      : undefined;
    const singleRangeSpan = spanLines(singleTaskRange);
    const estimatedLines = diskLines ?? singleRangeSpan ?? 1;
    const targetFiles = resolveItemTargetFiles(sourceFile, coveringTasks, contractTargetsBySource, targetRoot);
    const taskIds = coveringTasks.map(t => t.id).sort();

    if (estimatedLines > maxLinesPerShard) {
      if (singleTask) {
        const fullSpan = diskLines !== undefined && diskLines > 0
          ? { start: 1, end: diskLines }
          : (singleTaskRange ?? { start: 1, end: estimatedLines });
        const subdivided = trySubdivideTaskBySymbols(
          sourceFile,
          sourceRoot,
          singleTask,
          targetFiles,
          unitId,
          fullSpan,
          maxLinesPerShard,
        );
        if (subdivided) {
          items.push(...subdivided);
          continue;
        }
      }
      items.push({
        itemId: singleTask
          ? `task:${singleTask.id}:${sourceFile}`
          : `file:${sourceFile}`,
        sourceFile,
        ...(singleTaskRange ? { lineRange: singleTaskRange } : {}),
        estimatedLines,
        taskIds,
        targetFiles,
        unitId,
        directory,
        oversized: true,
        oversizedReason:
          `Oversized source item "${sourceFile}" (${estimatedLines} lines) exceeds shard limit ` +
          `(${maxLinesPerShard} lines) and has no valid task/symbol subdivision`,
      });
      continue;
    }

    items.push({
      itemId: singleTask ? `task:${singleTask.id}:${sourceFile}` : `file:${sourceFile}`,
      sourceFile,
      ...(singleTaskRange ? { lineRange: singleTaskRange } : {}),
      estimatedLines,
      taskIds,
      targetFiles,
      unitId,
      directory,
      oversized: false,
    });
  }

  return items;
}

interface PackedShard {
  items: AuditInventoryItem[];
  sourceFiles: string[];
  targetFiles: string[];
  lineRanges: AuditLineRange[];
  totalLines: number;
  oversized: boolean;
  oversizedReason?: string;
}

function packItemsIntoBoundedShards(
  items: readonly AuditInventoryItem[],
  taskOrderRank: ReadonlyMap<string, number>,
  maxSourceFilesPerShard: number,
  maxLinesPerShard: number,
): PackedShard[] {
  const normalItems = items.filter(item => !item.oversized);
  const oversizedItems = items
    .filter(item => item.oversized)
    .sort((a, b) => a.sourceFile.localeCompare(b.sourceFile) || a.itemId.localeCompare(b.itemId));

  // Group normal items by directory for semantic/module locality, ordering directories
  // by earliest topological task rank (then lexicographically).
  const byDir = new Map<string, AuditInventoryItem[]>();
  for (const item of normalItems) {
    const list = byDir.get(item.directory) ?? [];
    list.push(item);
    byDir.set(item.directory, list);
  }

  const itemRank = (item: AuditInventoryItem): number => {
    let best = Number.MAX_SAFE_INTEGER;
    for (const id of item.taskIds) {
      const rank = taskOrderRank.get(id);
      if (rank !== undefined && rank < best) best = rank;
    }
    return best;
  };

  const orderedDirs = [...byDir.entries()]
    .map(([dir, dirItems]) => {
      dirItems.sort(
        (a, b) =>
          itemRank(a) - itemRank(b) ||
          a.sourceFile.localeCompare(b.sourceFile) ||
          (a.lineRange?.start ?? 0) - (b.lineRange?.start ?? 0) ||
          a.itemId.localeCompare(b.itemId),
      );
      const minRank = dirItems.reduce((min, it) => Math.min(min, itemRank(it)), Number.MAX_SAFE_INTEGER);
      return { dir, dirItems, minRank };
    })
    .sort((a, b) => a.minRank - b.minRank || a.dir.localeCompare(b.dir));

  const orderedNormalItems = orderedDirs.flatMap(entry => entry.dirItems);
  const shards: PackedShard[] = [];

  const finalizeShard = (bucket: AuditInventoryItem[], oversized: boolean, oversizedReason?: string): PackedShard => {
    const sourceSet = new Set<string>();
    const targetSet = new Set<string>();
    const lineRanges: AuditLineRange[] = [];
    let totalLines = 0;
    for (const item of bucket) {
      sourceSet.add(item.sourceFile);
      for (const tf of item.targetFiles) targetSet.add(tf);
      if (item.lineRange) {
        lineRanges.push({
          sourceFile: item.sourceFile,
          start: item.lineRange.start,
          end: item.lineRange.end,
          ...(item.taskIds.length === 1 ? { taskId: item.taskIds[0] } : {}),
        });
      }
      totalLines += item.estimatedLines;
    }
    return {
      items: bucket,
      sourceFiles: [...sourceSet].sort(),
      targetFiles: [...targetSet].sort(),
      lineRanges,
      totalLines,
      oversized,
      ...(oversizedReason ? { oversizedReason } : {}),
    };
  };

  let currentBucket: AuditInventoryItem[] = [];
  let currentFiles = new Set<string>();
  let currentLines = 0;

  for (const item of orderedNormalItems) {
    const addsNewFile = !currentFiles.has(item.sourceFile);
    const nextFileCount = currentFiles.size + (addsNewFile ? 1 : 0);
    const nextLines = currentLines + item.estimatedLines;

    if (
      currentBucket.length > 0 &&
      (nextFileCount > maxSourceFilesPerShard || nextLines > maxLinesPerShard)
    ) {
      shards.push(finalizeShard(currentBucket, false));
      currentBucket = [];
      currentFiles = new Set<string>();
      currentLines = 0;
    }

    currentBucket.push(item);
    currentFiles.add(item.sourceFile);
    currentLines += item.estimatedLines;
  }

  if (currentBucket.length > 0) {
    shards.push(finalizeShard(currentBucket, false));
  }

  for (const oversized of oversizedItems) {
    shards.push(finalizeShard([oversized], true, oversized.oversizedReason));
  }

  return shards;
}

/**
 * Build a deterministic, reproducible Phase 5 audit inventory and bounded
 * review shard plan from available migration artifacts and source files.
 */
export async function buildFinalParityAuditInventory(
  ctx: MigrationFlowContext,
  options: BuildAuditInventoryOptions = {},
): Promise<FinalParityAuditInventory> {
  const maxSourceFilesPerShard = Math.max(
    1,
    options.maxSourceFilesPerShard ?? DEFAULT_MAX_SOURCE_FILES_PER_SHARD,
  );
  const maxLinesPerShard = Math.max(
    1,
    options.maxLinesPerShard ?? DEFAULT_MAX_LINES_PER_SHARD,
  );

  const sourceRoot = resolve(ctx.config.source.path);
  const targetRoot = resolve(ctx.config.target.outputPath);
  const exclusions = [...(ctx.config.source.excludePatterns ?? [])].sort();
  const buildProfiles = [...(ctx.config.source.buildProfiles ?? [])];
  const nonCodeAssets = [...(ctx.config.source.nonCodeAssets ?? [])];

  const [units, tasks, contracts, walkedSource, targetManifests] = await Promise.all([
    loadPersistedCompilationUnits(ctx),
    loadPersistedTasks(ctx),
    loadPersistedContracts(ctx),
    walkSourceFiles(sourceRoot, exclusions),
    discoverTargetRootManifests(targetRoot),
  ]);

  const targetTreeOid = options.targetTreeOid ?? await ctx.targetChanges.captureSnapshotTree();
  const rootManifests = [...new Set([...walkedSource.rootManifests, ...targetManifests])].sort();

  const { tasksBySource, taskOrderRank, contractTargetsBySource } = buildTaskTargetIndex(
    tasks,
    contracts,
    sourceRoot,
    targetRoot,
  );

  // Order compilation units topologically for determinism
  let orderedUnits: CompilationUnit[];
  try {
    orderedUnits = topologicalSort(
      units.map(u => ({ ...u, dependencies: u.dependsOn })),
      { missingDependencyPolicy: 'ignore' },
    ).map(({ dependencies: _deps, ...u }): CompilationUnit => u);
  } catch {
    orderedUnits = [...units].sort((a, b) => a.id.localeCompare(b.id));
  }

  const contractsByUnit = new Map(contracts.map(c => [c.unitId, c]));
  const crossUnitBoundaries: AuditCrossUnitBoundary[] = orderedUnits.map(u => {
    const contract = contractsByUnit.get(u.id);
    return {
      unitId: u.id,
      unitName: u.name,
      targetPath: u.targetPath,
      dependsOn: [...u.dependsOn].sort(),
      contractCount: contract?.contracts.length ?? 0,
      contractOutputFiles: [...(contract?.outputFiles ?? [])].sort(),
    };
  });

  // Collect all candidate source files across walked source tree, tasks, and units
  const allDiscoveredSources = new Set<string>();
  for (const f of walkedSource.files) {
    if (!isExcludedByPatterns(f, exclusions)) allDiscoveredSources.add(f);
  }
  for (const task of tasks) {
    for (const raw of task.sourceFiles) {
      const rel = normalizeRelativeToRoot(raw, sourceRoot);
      if (rel && !isExcludedByPatterns(rel, exclusions)) {
        allDiscoveredSources.add(rel);
      }
    }
  }
  for (const unit of orderedUnits) {
    for (const raw of unit.sourceFiles) {
      const rel = normalizeRelativeToRoot(raw, sourceRoot);
      if (rel && !isExcludedByPatterns(rel, exclusions)) {
        allDiscoveredSources.add(rel);
      }
    }
  }

  const allOversized: AuditOversizedItem[] = [];
  const collectOversized = (items: readonly AuditInventoryItem[]) => {
    for (const item of items) {
      if (item.oversized) {
        allOversized.push({
          itemId: item.itemId,
          sourceFile: item.sourceFile,
          ...(item.unitId ? { unitId: item.unitId } : {}),
          estimatedLines: item.estimatedLines,
          limit: maxLinesPerShard,
          reason: item.oversizedReason ?? `Exceeds maxLinesPerShard (${maxLinesPerShard})`,
        });
      }
    }
  };

  // Single-unit or zero-unit repository: still bound & shard if large or oversized!
  if (orderedUnits.length <= 1) {
    const singleUnit = orderedUnits[0];
    const allSources = [...allDiscoveredSources].sort();
    const items = await buildItemsForSourceFiles(
      allSources,
      singleUnit?.id,
      sourceRoot,
      targetRoot,
      tasksBySource,
      contractTargetsBySource,
      maxLinesPerShard,
    );
    collectOversized(items);

    const packedShards = packItemsIntoBoundedShards(
      items,
      taskOrderRank,
      maxSourceFilesPerShard,
      maxLinesPerShard,
    );
    const totalLines = items.reduce((sum, it) => sum + it.estimatedLines, 0);

    // Small single/zero-unit repository fitting within one bounded non-oversized shard
    if (packedShards.length <= 1 && allOversized.length === 0) {
      const sole = packedShards[0];
      const singleScope: AuditScope = {
        scopeId: 'whole-repo',
        stepId: 'final-parity-single',
        workItemId: '',
        kind: 'whole-repo',
        ...(singleUnit ? { unitId: singleUnit.id, unitName: singleUnit.name, targetPath: singleUnit.targetPath } : {}),
        sourceFiles: sole?.sourceFiles ?? allSources,
        targetFiles: sole?.targetFiles ?? [],
        lineRanges: sole?.lineRanges ?? [],
        rootManifests,
        crossUnitBoundaries,
        items: sole?.items ?? [],
        totalLines,
        oversized: false,
      };

      return {
        version: 1,
        generatedAt: new Date().toISOString(),
        targetTreeOid,
        mode: 'single',
        limits: { maxSourceFilesPerShard, maxLinesPerShard },
        sourceFileCount: allSources.length,
        totalLines,
        exclusions,
        buildProfiles,
        nonCodeAssets,
        rootManifests,
        crossUnitBoundaries,
        oversizedItems: [],
        scopes: [singleScope],
      };
    }

    // Large single-unit or zero-unit repository: NEVER retain an unbounded whole-repo fallback!
    const scopes: AuditScope[] = packedShards.map((shard, idx) => {
      const scopeId = singleUnit ? `shard-${singleUnit.id}-${idx}` : `shard-${idx}`;
      return {
        scopeId,
        stepId: `check-${scopeId}`,
        workItemId: scopeId,
        kind: 'shard',
        ...(singleUnit ? { unitId: singleUnit.id, unitName: singleUnit.name, targetPath: singleUnit.targetPath } : {}),
        sourceFiles: shard.sourceFiles,
        targetFiles: shard.targetFiles,
        lineRanges: shard.lineRanges,
        rootManifests: [],
        crossUnitBoundaries: [],
        items: shard.items,
        totalLines: shard.totalLines,
        oversized: shard.oversized,
        ...(shard.oversizedReason ? { oversizedReason: shard.oversizedReason } : {}),
      };
    });

    // Dedicated workspace-level audit scope covering root manifests, cross-unit boundaries, and assets
    scopes.push({
      scopeId: 'workspace',
      stepId: 'check-workspace',
      workItemId: 'workspace',
      kind: 'workspace',
      sourceFiles: [],
      targetFiles: [],
      lineRanges: [],
      rootManifests,
      crossUnitBoundaries,
      items: [],
      totalLines: 0,
      oversized: false,
    });

    return {
      version: 1,
      generatedAt: new Date().toISOString(),
      targetTreeOid,
      mode: 'sharded',
      limits: { maxSourceFilesPerShard, maxLinesPerShard },
      sourceFileCount: allSources.length,
      totalLines,
      exclusions,
      buildProfiles,
      nonCodeAssets,
      rootManifests,
      crossUnitBoundaries,
      oversizedItems: allOversized,
      scopes,
    };
  }

  // Multi-unit repository: shard any large unit, preserve `check-unit-<id>` for single-shard units,
  // handle unassigned files, and always include dedicated `check-workspace`.
  const assignedSources = new Set<string>();
  const scopes: AuditScope[] = [];
  let totalLines = 0;

  for (const unit of orderedUnits) {
    const unitSources = [...new Set(
      unit.sourceFiles
        .map(f => normalizeRelativeToRoot(f, sourceRoot))
        .filter(f => f.length > 0 && !isExcludedByPatterns(f, exclusions)),
    )].sort();
    for (const f of unitSources) assignedSources.add(f);

    const unitItems = await buildItemsForSourceFiles(
      unitSources,
      unit.id,
      sourceRoot,
      targetRoot,
      tasksBySource,
      contractTargetsBySource,
      maxLinesPerShard,
    );
    collectOversized(unitItems);
    totalLines += unitItems.reduce((sum, it) => sum + it.estimatedLines, 0);

    const unitShards = packItemsIntoBoundedShards(
      unitItems,
      taskOrderRank,
      maxSourceFilesPerShard,
      maxLinesPerShard,
    );

    if (unitShards.length <= 1 && !unitShards[0]?.oversized) {
      const sole = unitShards[0];
      scopes.push({
        scopeId: unit.id,
        stepId: `check-unit-${unit.id}`,
        workItemId: unit.id,
        kind: 'unit',
        unitId: unit.id,
        unitName: unit.name,
        targetPath: unit.targetPath,
        sourceFiles: sole?.sourceFiles ?? unitSources,
        targetFiles: sole?.targetFiles ?? [],
        lineRanges: sole?.lineRanges ?? [],
        rootManifests: [],
        crossUnitBoundaries: [],
        items: sole?.items ?? [],
        totalLines: sole?.totalLines ?? 0,
        oversized: false,
      });
    } else {
      for (let idx = 0; idx < unitShards.length; idx++) {
        const shard = unitShards[idx]!;
        const scopeId = `shard-${unit.id}-${idx}`;
        scopes.push({
          scopeId,
          stepId: `check-${scopeId}`,
          workItemId: scopeId,
          kind: 'shard',
          unitId: unit.id,
          unitName: unit.name,
          targetPath: unit.targetPath,
          sourceFiles: shard.sourceFiles,
          targetFiles: shard.targetFiles,
          lineRanges: shard.lineRanges,
          rootManifests: [],
          crossUnitBoundaries: [],
          items: shard.items,
          totalLines: shard.totalLines,
          oversized: shard.oversized,
          ...(shard.oversizedReason ? { oversizedReason: shard.oversizedReason } : {}),
        });
      }
    }
  }

  // Handle source files not assigned to any compilation unit
  const unassignedSources = [...allDiscoveredSources]
    .filter(f => !assignedSources.has(f))
    .sort();
  const unassignedItems = await buildItemsForSourceFiles(
    unassignedSources,
    undefined,
    sourceRoot,
    targetRoot,
    tasksBySource,
    contractTargetsBySource,
    maxLinesPerShard,
  );
  collectOversized(unassignedItems);
  totalLines += unassignedItems.reduce((sum, it) => sum + it.estimatedLines, 0);

  const unassignedShards = packItemsIntoBoundedShards(
    unassignedItems,
    taskOrderRank,
    maxSourceFilesPerShard,
    maxLinesPerShard,
  );

  let workspaceUnassignedShard: PackedShard | undefined;
  if (unassignedShards.length === 1 && !unassignedShards[0]!.oversized) {
    // Small set of unassigned source files fits cleanly inside the workspace scope
    workspaceUnassignedShard = unassignedShards[0];
  } else if (unassignedShards.length > 0) {
    // Large or oversized unassigned files get their own bounded shards
    for (let idx = 0; idx < unassignedShards.length; idx++) {
      const shard = unassignedShards[idx]!;
      const scopeId = `shard-unassigned-${idx}`;
      scopes.push({
        scopeId,
        stepId: `check-${scopeId}`,
        workItemId: scopeId,
        kind: 'shard',
        sourceFiles: shard.sourceFiles,
        targetFiles: shard.targetFiles,
        lineRanges: shard.lineRanges,
        rootManifests: [],
        crossUnitBoundaries: [],
        items: shard.items,
        totalLines: shard.totalLines,
        oversized: shard.oversized,
        ...(shard.oversizedReason ? { oversizedReason: shard.oversizedReason } : {}),
      });
    }
  }

  // Dedicated workspace-level audit scope (always included when chunked/sharded)
  scopes.push({
    scopeId: 'workspace',
    stepId: 'check-workspace',
    workItemId: 'workspace',
    kind: 'workspace',
    sourceFiles: workspaceUnassignedShard?.sourceFiles ?? [],
    targetFiles: workspaceUnassignedShard?.targetFiles ?? [],
    lineRanges: workspaceUnassignedShard?.lineRanges ?? [],
    rootManifests,
    crossUnitBoundaries,
    items: workspaceUnassignedShard?.items ?? [],
    totalLines: workspaceUnassignedShard?.totalLines ?? 0,
    oversized: false,
  });

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    targetTreeOid,
    mode: 'sharded',
    limits: { maxSourceFilesPerShard, maxLinesPerShard },
    sourceFileCount: allDiscoveredSources.size,
    totalLines,
    exclusions,
    buildProfiles,
    nonCodeAssets,
    rootManifests,
    crossUnitBoundaries,
    oversizedItems: allOversized,
    scopes,
  };
}

/**
 * Persist the deterministic audit inventory artifact (both per-iteration when
 * `iterationTag` is present and the latest `final-parity-inventory.json`).
 */
export async function persistFinalParityAuditInventory(
  ctx: MigrationFlowContext,
  inventory: FinalParityAuditInventory,
  iterationTag?: string,
): Promise<string> {
  await ensureDir(ctx.paths.artifactsPlanningDir);
  const latestPath = finalParityInventoryArtifactPath(ctx);
  await writeJson(latestPath, inventory);
  if (iterationTag) {
    const iterPath = finalParityInventoryArtifactPath(ctx, iterationTag);
    await writeJson(iterPath, inventory);
    return iterPath;
  }
  return latestPath;
}
