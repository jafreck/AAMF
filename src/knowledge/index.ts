import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import { fileURLToPath } from 'node:url';
import {
  FileNotFoundError,
  indexCodebase,
  LoreSchemaError,
  openLore,
  resolveExecutable,
  type EdgeKind,
  type LoreIndex,
} from '@jafreck/lore';
import { z } from 'zod';
import { absolute, type Spec } from '../config.ts';
import {
  canonical,
  path,
  type ClusterGraph,
  type ClusterGraphQuery,
  type CrossFileEdge,
  type FileGraphEdge,
  type Plan,
  type Source,
  type SourceDeclaration,
  type SourceRetrieval,
} from '../contracts.ts';
import { sourceAdapters } from '../languages/index.ts';
import { makeWritableRecursive, preservesPosixMode } from '../platform.ts';
import {
  buildClusterGraphPartition,
  buildUnitGraph,
  DEFAULT_MAX_CLUSTERS,
  SYMBOL_CLUSTER_FILE_LIMIT,
  type HubSymbolHint,
} from './graph.ts';
import { indexerConfiguration } from './indexers.ts';
import { validate } from './plan.ts';
import { nativeDatabase, projectInputs } from './project.ts';
import { assignedSnippets } from './snippets.ts';

interface Snapshot {
  readonly lines: ReadonlyMap<string, number>;
  readonly manifest: string;
  readonly digests: Map<string, string>;
  readonly executable: Set<string>;
  readonly retrieval: SourceRetrieval;
  release(): Promise<void>;
}

class LoreSnapshotMismatchError extends Error {
  constructor(file: string) {
    super(`Lore snapshot mismatch: ${file}`);
    this.name = 'LoreSnapshotMismatchError';
  }
}

const snapshots = new WeakMap<Source, Snapshot>();
const released = new WeakSet<Source>();

const recoverableSqliteErrCodes = new Set([1, 11, 14, 26]);
const recoverableSqliteCodePrefixes = ['SQLITE_CORRUPT', 'SQLITE_NOTADB', 'SQLITE_ERROR', 'SQLITE_CANTOPEN'];
const ignoredSourceDirs = new Set([
  '.git',
  '.lore',
  'node_modules',
  '.hg',
  '.svn',
  '__pycache__',
  '.venv',
  'venv',
  '.mypy_cache',
  '.pytest_cache',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
]);
const relationKinds: readonly EdgeKind[] = ['call', 'type_ref', 'implements', 'extends', 'overrides', 'reference'];

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const loreCli = join(dirname(fileURLToPath(import.meta.resolve('@jafreck/lore'))), 'cli.js');
const lorePackage = dirname(dirname(loreCli));
const loreModules = dirname(dirname(lorePackage));

export function lorePathForRun(runDbFile: string): string {
  return join(dirname(runDbFile), 'lore.db');
}

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function isRecoverableLoreError(error: unknown): boolean {
  if (error instanceof LoreSchemaError || error instanceof LoreSnapshotMismatchError) {
    return true;
  }
  const code = errnoCode(error);
  if (code === 'ENOENT') return true;
  if (code && recoverableSqliteCodePrefixes.some(prefix => code === prefix || code.startsWith(`${prefix}_`))) {
    return true;
  }
  if (code === 'ERR_SQLITE_ERROR') {
    const errcode = error && typeof error === 'object' && 'errcode' in error && typeof error.errcode === 'number'
      ? error.errcode
      : undefined;
    return errcode === undefined || recoverableSqliteErrCodes.has(errcode & 0xff);
  }
  return false;
}

async function promoteLoreDatabase(staging: string, target: string) {
  await rename(staging, target);
  await Promise.all([
    rm(`${staging}-wal`, { force: true }),
    rm(`${staging}-shm`, { force: true }),
    rm(`${target}-wal`, { force: true }),
    rm(`${target}-shm`, { force: true }),
  ]);
}

function local(root: string, file: string): string {
  return path.parse(relative(root, file).split(sep).join('/'));
}

function extractFileDeclarations(lore: LoreIndex, rootDir: string, file: string): SourceDeclaration[] {
  let inspection: ReturnType<LoreIndex['inspectFile']>;
  try {
    inspection = lore.inspectFile(file);
  } catch (error) {
    if (error instanceof FileNotFoundError) return [];
    throw error;
  }
  return inspection.symbols
    .map(symbol => {
      const startLine = Math.max(1, symbol.startLine);
      const endLine = Math.max(startLine, symbol.endLine);
      const signature = symbol.signature
        ?.replaceAll(`${rootDir}${sep}`, '')
        .replaceAll(`${rootDir}/`, '') ?? null;
      return {
        id: symbol.id,
        name: symbol.name,
        ...(symbol.qualifiedName ? { qualifiedName: symbol.qualifiedName } : {}),
        kind: symbol.kind,
        signature,
        startLine,
        endLine,
        parentId: symbol.parentId,
      };
    })
    .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine || a.name.localeCompare(b.name));
}

function extractFileGraph(
  lore: LoreIndex,
  knownFileSet: ReadonlySet<string>,
  prefix?: string,
): { readonly edges: FileGraphEdge[]; readonly unresolvedCount: number } {
  const result = lore.fileGraph({
    ...(prefix ? { pathPrefix: prefix, scope: 'internal' as const } : {}),
    kinds: relationKinds,
    includeSameFile: false,
  });
  const edges: FileGraphEdge[] = [];
  for (const edge of result.edges) {
    if (edge.sourceFile === edge.targetFile) continue;
    if (!knownFileSet.has(edge.sourceFile) || !knownFileSet.has(edge.targetFile)) continue;
    edges.push({
      from: edge.sourceFile,
      to: edge.targetFile,
      weight: edge.weight,
    });
  }
  return { edges, unresolvedCount: result.externalEdgeCount };
}

function extractIncidentEdgesForFile(
  lore: LoreIndex,
  file: string,
  knownFileSet: ReadonlySet<string>,
  options: { readonly includeSameFile?: boolean; readonly direction?: 'both' | 'outgoing' } = {},
): CrossFileEdge[] {
  let rawEdges: ReturnType<LoreIndex['relations']>['edges'];
  try {
    rawEdges = lore.relations({
      file,
      direction: options.direction ?? 'both',
      kinds: relationKinds,
      depth: 1,
      includeExternal: false,
      limit: null,
    }).edges;
  } catch (error) {
    if (error instanceof FileNotFoundError) return [];
    throw error;
  }
  const edges: CrossFileEdge[] = [];
  for (const edge of rawEdges) {
    if (edge.targetIsExternal || !edge.targetFile) continue;
    if (!options.includeSameFile && edge.sourceFile === edge.targetFile) continue;
    if (!knownFileSet.has(edge.sourceFile) || !knownFileSet.has(edge.targetFile)) continue;
    edges.push({
      from: edge.sourceFile,
      to: edge.targetFile,
      kind: edge.kind,
      name: edge.targetName,
      line: edge.line !== null && edge.line >= 1 ? edge.line : 1,
      ...(edge.sourceId ? { sourceId: edge.sourceId } : {}),
      ...(edge.targetId ? { targetId: edge.targetId } : {}),
    });
  }
  return edges;
}

function extractHubSymbolHints(lore: LoreIndex): HubSymbolHint[] {
  return lore.overview({ maxHubs: 500, maxDirectories: 1 }).hubs.map(hub => ({
    file: hub.filePath,
    name: hub.qualifiedName || hub.name,
    incomingCount: hub.incomingCount,
  }));
}

function loreStructuralDigest(
  lore: LoreIndex,
  files: readonly string[],
  digests?: ReadonlyMap<string, string>,
): { readonly structure: string; readonly totalSymbols: number } {
  const status = lore.status();
  if (!status.rootDir) {
    throw new Error('Lore database missing recorded root_dir');
  }
  const byPath = new Map(lore.listFiles().map(file => [file.path, file]));
  const hash = createHash('sha256');
  for (const file of files) {
    const record = byPath.get(file);
    if (!record) {
      if (digests) throw new LoreSnapshotMismatchError(file);
      continue;
    }
    if (digests && record.hash !== digests.get(file)) {
      throw new LoreSnapshotMismatchError(file);
    }
    hash.update(JSON.stringify([file, record.hash, record.lineCount, record.scipIndexed]));
  }
  hash.update(JSON.stringify([status.symbols, status.edges, status.imports]));
  return { structure: hash.digest('hex'), totalSymbols: status.symbols };
}

function loadSymbolGraphForFiles(
  lore: LoreIndex,
  rootDir: string,
  targetFiles: readonly string[],
  knownFileSet: ReadonlySet<string>,
): {
  readonly declarations: Map<string, readonly SourceDeclaration[]>;
  readonly symbolEdges: CrossFileEdge[];
} {
  const declarations = new Map<string, readonly SourceDeclaration[]>();
  const symbolEdges: CrossFileEdge[] = [];
  for (const file of targetFiles) {
    declarations.set(file, extractFileDeclarations(lore, rootDir, file));
    for (const edge of extractIncidentEdgesForFile(lore, file, knownFileSet, {
      includeSameFile: true,
      direction: 'outgoing',
    })) {
      symbolEdges.push(edge);
    }
  }
  return { declarations, symbolEdges };
}

export function readLoreClusterGraph(
  dbPath: string,
  options: {
    readonly entryPoints?: readonly string[];
    readonly clusterPath?: readonly string[];
    readonly maxClusters?: number;
    readonly fileOwners?: ReadonlyMap<string, readonly string[]>;
  } = {},
): ClusterGraph | null {
  if (!existsSync(dbPath)) return null;
  const lore = openLore(dbPath);
  try {
    const status = lore.status();
    if (!status.rootDir) {
      throw new Error(`Lore database missing recorded root_dir: ${dbPath}`);
    }
    const listed = lore.listFiles();
    const fileLines = new Map<string, number>();
    const files: string[] = [];
    for (const file of listed) {
      files.push(file.path);
      fileLines.set(file.path, file.lineCount);
    }
    const fileSet = new Set(files);
    const { edges, unresolvedCount } = extractFileGraph(lore, fileSet);
    const clusterPath = options.clusterPath ?? [];

    if (files.length <= SYMBOL_CLUSTER_FILE_LIMIT) {
      const { declarations, symbolEdges } = loadSymbolGraphForFiles(lore, status.rootDir, files, fileSet);
      return buildClusterGraphPartition(fileLines, declarations, edges, {
        files,
        clusterPath,
        entryPoints: options.entryPoints,
        maxClusters: options.maxClusters ?? DEFAULT_MAX_CLUSTERS,
        totalSymbols: status.symbols,
        unresolvedCount,
        fileOwners: options.fileOwners,
        symbolEdges,
      }).graph;
    }

    const hubHints = extractHubSymbolHints(lore);
    const partition = buildClusterGraphPartition(fileLines, new Map(), edges, {
      files,
      clusterPath,
      entryPoints: options.entryPoints,
      maxClusters: options.maxClusters ?? DEFAULT_MAX_CLUSTERS,
      totalSymbols: clusterPath.length ? 0 : status.symbols,
      unresolvedCount,
      fileOwners: options.fileOwners,
      hubHints,
    });

    if (clusterPath.length > 0 && partition.graph.totalFiles > 0 && partition.graph.totalFiles <= SYMBOL_CLUSTER_FILE_LIMIT) {
      const scopedFiles = [...new Set([...partition.memberFilesByCluster.values()].flat())];
      const scopedFileSet = new Set(scopedFiles);
      const { declarations, symbolEdges } = loadSymbolGraphForFiles(lore, status.rootDir, scopedFiles, scopedFileSet);
      const refined = buildClusterGraphPartition(fileLines, declarations, edges, {
        files: scopedFiles,
        entryPoints: options.entryPoints,
        maxClusters: options.maxClusters ?? DEFAULT_MAX_CLUSTERS,
        unresolvedCount,
        fileOwners: options.fileOwners,
        symbolEdges,
      }).graph;
      return { ...refined, scope: partition.graph.scope };
    }

    return partition.graph;
  } finally {
    lore.close();
  }
}

export async function validatePlan(spec: Spec, source: Source, plan: Plan): Promise<Plan> {
  if (released.has(source)) throw new Error('Source snapshot released');
  return validate(spec, source, plan);
}

export function sourceManifest(source: Source): string | undefined {
  return snapshots.get(source)?.manifest;
}

export function sourceRetrieval(source: Source): SourceRetrieval | undefined {
  return snapshots.get(source)?.retrieval;
}

export async function releaseSource(source: Source): Promise<void> {
  const snapshot = snapshots.get(source);
  if (!snapshot) return;
  await snapshot.release();
  released.add(source);
  snapshots.delete(source);
}

async function regular(root: string, file: string) {
  const input = join(root, path.parse(file));
  const metadata = await stat(input);
  if (!metadata.isFile() || await realpath(input) !== input) {
    throw new Error(`Expected a regular, non-symlink source file: ${file}`);
  }
  return { input, executable: preservesPosixMode() && Boolean(metadata.mode & 0o111) };
}

async function walkSelectedFiles(
  rootDir: string,
  includeGlobs: readonly string[],
  excludeGlobs: readonly string[],
  extToLang: ReadonlyMap<string, string>,
): Promise<Array<{ readonly path: string; readonly language: string }>> {
  const results: Array<{ readonly path: string; readonly language: string }> = [];
  async function walk(dir: string) {
    const entries = await readdir(join(rootDir, dir), { withFileTypes: true });
    for (const entry of entries) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (ignoredSourceDirs.has(entry.name)) continue;
        if (excludeGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
        await walk(rel);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (excludeGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
      if (!includeGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
      const ext = extname(entry.name).toLowerCase();
      const lang = extToLang.get(ext);
      if (!lang) continue;
      results.push({ path: join(rootDir, rel), language: lang });
    }
  }
  await walk('');
  return results;
}

async function selection(spec: Spec, skipIndex: boolean) {
  const { source } = spec;
  const rootDir = await realpath(source.path);
  const excludeGlobs = [...source.exclude];
  const projectExclude = [...source.exclude];
  for (const dir of [spec.stateDir, spec.target.path]) {
    const resolvedDir = absolute(process.cwd(), dir);
    const nested = relative(rootDir, resolvedDir).split(sep).join('/');
    if (path.safeParse(nested).success) {
      excludeGlobs.push(`${nested}/**`);
      projectExclude.push(`${nested}/**`);
    }
  }
  for (const asset of source.assets) excludeGlobs.push(asset.path.replace(/[\\*?[\]{}()!+@]/g, '\\$&'));
  const adapters = sourceAdapters(spec);
  const extToLang = new Map<string, string>();
  for (const adapter of adapters) {
    if (!adapter.scip?.command) throw new Error(`No SCIP indexer for ${adapter.id}`);
    for (const ext of adapter.extensions) {
      const key = ext.toLowerCase();
      if (!extToLang.has(key)) extToLang.set(key, adapter.id);
    }
  }
  const indexer = indexerConfiguration(spec);
  const entries = await walkSelectedFiles(rootDir, source.include, excludeGlobs, extToLang);
  const files = entries.map(entry => local(rootDir, entry.path)).sort();
  if (!files.length) throw new Error('No source files selected for Lore SCIP indexing');
  for (const file of source.entryPoints) {
    if (!files.includes(file)) throw new Error(`Entry point not selected for indexing: ${file}`);
  }
  for (const asset of source.assets) await regular(rootDir, asset.path);
  const languages = [...new Set(entries.map(entry => entry.language))].sort();
  const commands = new Set<string>();
  for (const lang of languages) {
    const entry = indexer.effective[lang];
    const command = entry?.command;
    if (!command) throw new Error(`No SCIP indexer for ${lang}`);
    if (!skipIndex && !resolveExecutable(command, {
      ...(entry.cwd ? { cwd: resolve(rootDir, entry.cwd) } : {}),
      ...(entry.env ? { env: { ...process.env, ...entry.env } } : {}),
    })) {
      throw new Error(`Missing SCIP indexer for ${lang}: ${command}`);
    }
    commands.add(command);
  }
  return {
    rootDir,
    excludeGlobs,
    files,
    languages,
    indexers: [...commands],
    projectExclude,
    indexerArgs: Object.fromEntries(languages.map(lang => [lang, indexer.effective[lang]!.args])),
    explicitIndexing: Object.keys(spec.source.indexers).length > 0,
  };
}

export async function probeSource(spec: Spec, skipIndex = false) {
  const { files, indexers, rootDir, languages, indexerArgs } = await selection(spec, skipIndex);
  nativeDatabase(spec, rootDir, languages, files, indexerArgs);
  for (const file of files) await regular(rootDir, file);
  return { files, indexers };
}

async function capture(
  spec: Spec,
  selected: Awaited<ReturnType<typeof selection>>,
  root: string,
  dirs: Set<string>,
  signal: AbortSignal,
) {
  const { rootDir, files } = selected;
  const digests = new Map<string, string>();
  const lines = new Map<string, number>();
  const executable: string[] = [];
  const code = new Set(files);
  const inputs = new Set([...files, ...spec.source.assets.map(asset => asset.path)]);
  for (const file of [...inputs].sort()) {
    signal.throwIfAborted();
    const original = await regular(rootDir, file);
    const bytes = await readFile(original.input, { signal });
    const dest = join(root, file);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    for (let dir = dirname(dest); !dirs.has(dir); dir = dirname(dir)) dirs.add(dir);
    if (original.executable) executable.push(file);
    await writeFile(dest, bytes, { flag: 'wx', mode: original.executable ? 0o500 : 0o400, signal });
    digests.set(file, sha256(bytes));
    if (code.has(file)) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      lines.set(file, text.length === 0 ? 0 : text.split('\n').length - Number(text.endsWith('\n')));
    }
  }
  return { lines, digests, executable };
}

export async function readBoundFile(source: Source, file: string, signal: AbortSignal) {
  const saved = snapshots.get(source);
  const expected = saved?.digests.get(file);
  if (!saved || !expected) throw new Error(`File not in source manifest: ${file}`);
  const { input, executable } = await regular(source.root, file);
  const bytes = await readFile(input, { signal });
  if (sha256(bytes) !== expected || executable !== saved.executable.has(file)) {
    throw new Error(`Source snapshot changed: ${file}`);
  }
  return { bytes, executable };
}

async function sweepEntries(dir: string, match: (name: string) => boolean): Promise<void> {
  const entries = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of entries) {
    if (!match(name)) continue;
    const target = join(dir, name);
    await makeWritableRecursive(target);
    await rm(target, { recursive: true, force: true });
  }
}

export async function cleanupOrphans(stateDir: string): Promise<void> {
  const root = await realpath(resolve(stateDir)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!root) return;
  await sweepEntries(
    root,
    name => name.startsWith('source-') || name.startsWith('raa-input-') || name.startsWith('raa-stage-'),
  );
  await sweepEntries(join(root, 'sandbox'), name => name.startsWith('agent-cache-'));
  await sweepEntries(join(root, 'checks'), () => true);
  await sweepEntries(join(root, 'oracle-logs'), () => true);
}

function createSourceSnapshot(params: {
  root: string;
  files: string[];
  entryPoints: readonly string[];
  manifest: string;
  fingerprint: string;
  lines: Map<string, number>;
  digests: Map<string, string>;
  executable: string[];
  dbPath: string;
  release: () => Promise<void>;
  isActive: () => boolean;
  signal: AbortSignal;
}): Source {
  const {
    root, files, entryPoints, manifest, fingerprint, lines, digests, executable,
    dbPath, release, isActive, signal,
  } = params;
  const fileSet = new Set(files);
  const declCache = new Map<string, readonly SourceDeclaration[]>();
  const fileIncidentEdgeCache = new Map<string, readonly CrossFileEdge[]>();
  const outgoingSymbolEdgeCache = new Map<string, readonly CrossFileEdge[]>();
  let fileGraphCache: {
    readonly edges: readonly FileGraphEdge[];
    readonly unresolvedCount: number;
  } | null = null;
  let hubHintsCache: readonly HubSymbolHint[] | null = null;
  let totalSymbolsCache: number | null = null;
  let topPartitionCache: ReadonlyMap<string, readonly string[]> | null = null;

  function ensureActive() {
    if (!isActive()) throw new Error('Source snapshot released');
  }

  function withLore<T>(fn: (lore: LoreIndex) => T): T {
    const lore = openLore(dbPath);
    try {
      return fn(lore);
    } finally {
      lore.close();
    }
  }

  function loadDeclarations(requested: readonly string[]): ReadonlyMap<string, readonly SourceDeclaration[]> {
    ensureActive();
    const missing = [...new Set(requested)].filter(file => fileSet.has(file) && !declCache.has(file));
    if (missing.length) {
      withLore(lore => {
        const rootDir = lore.status().rootDir;
        for (const file of missing) {
          declCache.set(file, extractFileDeclarations(lore, rootDir, file));
        }
      });
    }
    const result = new Map<string, readonly SourceDeclaration[]>();
    for (const file of requested) {
      const decls = declCache.get(file);
      if (decls) result.set(file, decls);
    }
    return result;
  }

  function loadOutgoingSymbolEdges(requested: readonly string[]): CrossFileEdge[] {
    ensureActive();
    const unique = [...new Set(requested)].filter(file => fileSet.has(file));
    if (!unique.length) return [];
    const uniqueSet = new Set(unique);
    const missing = unique.filter(file => !outgoingSymbolEdgeCache.has(file));
    if (missing.length) {
      withLore(lore => {
        for (const file of missing) {
          outgoingSymbolEdgeCache.set(
            file,
            extractIncidentEdgesForFile(lore, file, fileSet, { includeSameFile: true, direction: 'outgoing' }),
          );
        }
      });
    }
    const result: CrossFileEdge[] = [];
    for (const file of unique) {
      for (const edge of outgoingSymbolEdgeCache.get(file) ?? []) {
        if (uniqueSet.has(edge.to)) result.push(edge);
      }
    }
    return result;
  }

  function loadFileGraph(): {
    readonly edges: readonly FileGraphEdge[];
    readonly unresolvedCount: number;
  } {
    ensureActive();
    if (fileGraphCache) return fileGraphCache;
    fileGraphCache = withLore(lore => extractFileGraph(lore, fileSet));
    return fileGraphCache;
  }

  function loadHubHints(): readonly HubSymbolHint[] {
    ensureActive();
    if (hubHintsCache) return hubHintsCache;
    hubHintsCache = withLore(lore => extractHubSymbolHints(lore));
    return hubHintsCache;
  }

  function loadIncidentEdges(requested: readonly string[]): CrossFileEdge[] {
    ensureActive();
    const unique = [...new Set(requested)].filter(file => fileSet.has(file));
    if (!unique.length) return [];
    const uniqueSet = new Set(unique);
    const missing = unique.filter(file => !fileIncidentEdgeCache.has(file));
    if (missing.length) {
      withLore(lore => {
        for (const file of missing) {
          fileIncidentEdgeCache.set(file, extractIncidentEdgesForFile(lore, file, fileSet));
        }
      });
    }
    const result: CrossFileEdge[] = [];
    for (const file of unique) {
      for (const edge of fileIncidentEdgeCache.get(file) ?? []) {
        if (edge.from === file || !uniqueSet.has(edge.from)) result.push(edge);
      }
    }
    return result;
  }

  function loadTotalSymbols(): number {
    ensureActive();
    if (totalSymbolsCache !== null) return totalSymbolsCache;
    totalSymbolsCache = withLore(lore => lore.status().symbols);
    return totalSymbolsCache;
  }

  function computeClusterPartition(query?: ClusterGraphQuery) {
    ensureActive();
    const targetFiles = (query?.files ?? files).filter(file => fileSet.has(file));
    const maxClusters = query?.maxClusters ?? DEFAULT_MAX_CLUSTERS;
    const maxInlineFiles = query?.maxInlineFiles ?? maxClusters;
    const clusterPath = query?.clusterPath ?? [];
    const { edges, unresolvedCount } = loadFileGraph();
    const useSymbolLevel = targetFiles.length <= SYMBOL_CLUSTER_FILE_LIMIT;
    const declarations = useSymbolLevel || targetFiles.length <= maxInlineFiles
      ? loadDeclarations(targetFiles)
      : new Map<string, readonly SourceDeclaration[]>();
    const symbolEdges = useSymbolLevel ? loadOutgoingSymbolEdges(targetFiles) : undefined;
    const hubHints = useSymbolLevel ? undefined : loadHubHints();
    const partition = buildClusterGraphPartition(lines, declarations, edges, {
      files: targetFiles,
      clusterPath,
      entryPoints,
      maxClusters,
      totalSymbols: clusterPath.length || query?.files ? 0 : loadTotalSymbols(),
      unresolvedCount,
      maxInlineFiles,
      maxInlineBytes: query?.maxInlineBytes,
      symbolEdges,
      hubHints,
    });
    if (!query?.files && !clusterPath.length && maxClusters === DEFAULT_MAX_CLUSTERS) {
      topPartitionCache = partition.primaryFilesByCluster;
    }
    return partition;
  }

  const snapshot: Source = {
    root,
    files: Object.freeze(files),
    lines,
    fingerprint,
    async clusterGraph(query?: ClusterGraphQuery) {
      return computeClusterPartition(query).graph;
    },
    async clusterFiles(clusterId: string) {
      ensureActive();
      if (!topPartitionCache) computeClusterPartition();
      return topPartitionCache?.get(clusterId) ?? null;
    },
    async unitGraph(unitFiles) {
      ensureActive();
      const declarations = loadDeclarations(unitFiles);
      const incident = loadIncidentEdges(unitFiles);
      return buildUnitGraph(unitFiles, lines, declarations, incident, entryPoints);
    },
    async declarationsFor(requested) {
      return loadDeclarations(requested);
    },
    async fileGraph() {
      return loadFileGraph().edges;
    },
    async incidentEdgesFor(requested) {
      return loadIncidentEdges(requested);
    },
    async context(requested, ranges) {
      ensureActive();
      return assignedSnippets(requested, ranges, lines, async file => {
        signal.throwIfAborted();
        return (await readBoundFile(snapshot, file, signal)).bytes.toString('utf8');
      });
    },
  };
  snapshots.set(snapshot, {
    lines,
    release: async () => {
      declCache.clear();
      fileIncidentEdgeCache.clear();
      outgoingSymbolEdgeCache.clear();
      fileGraphCache = null;
      hubHintsCache = null;
      totalSymbolsCache = null;
      topPartitionCache = null;
      await release();
    },
    digests,
    manifest,
    executable: new Set(executable),
    retrieval: {
      command: process.execPath,
      args: [loreCli, 'mcp', '--db', dbPath],
      readable: [dbPath, loreModules],
    },
  });
  return Object.freeze(snapshot);
}

const manifestSchema = z.strictObject({
  files: z.array(z.string()),
  inputs: z.record(z.string(), z.string()),
  lines: z.record(z.string(), z.int().nonnegative()),
  executable: z.array(z.string()),
  structure: z.string(),
});

export async function reuseSource(
  spec: Spec,
  binding: { readonly fingerprint: string; readonly manifest: string },
  signal: AbortSignal,
): Promise<Source | null> {
  signal.throwIfAborted();
  if (sha256(binding.manifest) !== binding.fingerprint) return null;
  const state = await realpath(resolve(spec.stateDir)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!state) return null;
  const dbPath = join(state, 'lore.db');
  if (!existsSync(dbPath)) return null;
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(binding.manifest);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = manifestSchema.safeParse(rawManifest);
  if (!parsed.success) return null;
  const parsedManifest = parsed.data;

  const selected = await selection(spec, true);
  if (canonical(selected.files) !== canonical(parsedManifest.files)) return null;

  let verified = false;
  try {
    const lore = openLore(dbPath);
    try {
      const digestResult = loreStructuralDigest(
        lore,
        selected.files,
        new Map(Object.entries(parsedManifest.inputs)),
      );
      if (digestResult.structure === parsedManifest.structure) verified = true;
    } finally {
      lore.close();
    }
  } catch (error) {
    if (isRecoverableLoreError(error)) return null;
    throw error;
  }
  if (!verified) return null;

  const run = join(state, `source-${randomUUID()}`);
  const root = join(run, 'snapshot');
  const dirs = new Set([root]);
  let active = true;
  async function release() {
    active = false;
    await makeWritableRecursive(run);
    await rm(run, { recursive: true, force: true });
  }
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const { lines, digests, executable } = await capture(spec, selected, root, dirs, signal);
    if (canonical(Object.fromEntries(digests)) !== canonical(parsedManifest.inputs)) {
      await release();
      return null;
    }
    for (const dir of dirs) await chmod(dir, 0o500);
    return createSourceSnapshot({
      root,
      files: selected.files,
      entryPoints: spec.source.entryPoints,
      manifest: binding.manifest,
      fingerprint: binding.fingerprint,
      lines,
      digests,
      executable,
      dbPath,
      release,
      isActive: () => active,
      signal,
    });
  } catch (error) {
    await release();
    throw error;
  }
}

export async function indexSource(spec: Spec, signal: AbortSignal, expectedFingerprint?: string): Promise<Source> {
  signal.throwIfAborted();
  await mkdir(resolve(spec.stateDir), { recursive: true, mode: 0o700 });
  const state = await realpath(resolve(spec.stateDir));
  const selected = await selection(spec, false);
  const { rootDir: sourceRootDir, files, languages } = selected;
  const run = join(state, `source-${randomUUID()}`);
  const root = join(run, 'snapshot');
  const staging = join(run, 'lore.db');
  const dbPath = join(state, 'lore.db');
  const dirs = new Set([root]);
  let active = true;
  async function release() {
    active = false;
    await makeWritableRecursive(run);
    await rm(run, { recursive: true, force: true });
  }

  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const { lines, digests, executable } = await capture(spec, selected, root, dirs, signal);
    const indexer = indexerConfiguration(spec);
    const indexRoot = await mkdtemp(join(await realpath(tmpdir()), 'raa-index-'));
    const rootDir = join(indexRoot, 'project');
    try {
      await projectInputs(
        spec,
        sourceRootDir,
        files,
        languages,
        signal,
        { root: rootDir, snapshot: root },
        selected.projectExclude,
        { indexerArgs: selected.indexerArgs, explicitIndexing: selected.explicitIndexing },
      );
      await indexCodebase({
        rootDir,
        dbPath: staging,
        runIndexers: true,
        strict: true,
        include: spec.source.include,
        exclude: selected.excludeGlobs,
        languages,
        indexers: indexer.overrides.length ? indexer.overrides : undefined,
        respectGitignore: false,
        ...(indexer.timeoutMs !== undefined ? { timeoutMs: indexer.timeoutMs } : {}),
        signal,
      });
    } finally {
      await makeWritableRecursive(indexRoot);
      await rm(indexRoot, { recursive: true, force: true });
    }
    signal.throwIfAborted();
    const lore = openLore(staging);
    let structureResult: ReturnType<typeof loreStructuralDigest>;
    try {
      structureResult = loreStructuralDigest(lore, files, digests);
    } finally {
      lore.close();
    }
    if (structureResult.totalSymbols < 1) {
      throw new Error('Lore SCIP indexing produced zero symbols for selected source files');
    }
    const lineCounts = Object.fromEntries(lines);
    const manifest = canonical({
      files,
      inputs: Object.fromEntries(digests),
      lines: lineCounts,
      executable,
      structure: structureResult.structure,
    });
    const fingerprint = sha256(manifest);
    if (expectedFingerprint && fingerprint !== expectedFingerprint) {
      throw new Error('Source identity changed');
    }
    await promoteLoreDatabase(staging, dbPath);
    for (const dir of dirs) await chmod(dir, 0o500);
    return createSourceSnapshot({
      root,
      files,
      entryPoints: spec.source.entryPoints,
      manifest,
      fingerprint,
      lines,
      digests,
      executable,
      dbPath,
      release,
      isActive: () => active,
      signal,
    });
  } catch (error) {
    await release();
    throw error;
  }
}
