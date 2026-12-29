import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import { addAbortSignal } from 'node:stream';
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
  type Plan,
  type Source,
  type SourceDeclaration,
  type SourceRetrieval,
} from '../contracts.ts';
import { sourceAdapters } from '../languages/index.ts';
import {
  createFileStager,
  DEFAULT_IO_CONCURRENCY,
  ensureDirectories,
  errorCode,
  preservesPosixMode,
  removeTree,
  runBounded,
  runBoundedQueue,
} from '../platform.ts';
import {
  buildClusterGraph,
  buildUnitGraph,
  DEFAULT_MAX_CLUSTERS,
  normalizePrefix,
  type ClusterGraphSymbolSummary,
} from './graph.ts';
import { indexerConfiguration } from './indexers.ts';
import { validate } from './plan.ts';
import { IGNORED_VCS_AND_CACHE_DIRS, matchesExcludedDir, nativeDatabase, projectInputs } from './project.ts';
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

class SnapshotInputChangedError extends Error {
  constructor(file: string) {
    super(`Snapshot input changed: ${file}`);
    this.name = 'SnapshotInputChangedError';
  }
}

const STREAM_HASH_THRESHOLD_BYTES = 1_048_576;

const snapshots = new WeakMap<Source, Snapshot>();
const released = new WeakSet<Source>();

const recoverableSqliteErrCodes = new Set([1, 11, 14, 26]);
const recoverableSqliteCodePrefixes = ['SQLITE_CORRUPT', 'SQLITE_NOTADB', 'SQLITE_ERROR', 'SQLITE_CANTOPEN'];
const ignoredSourceDirs = new Set([
  ...IGNORED_VCS_AND_CACHE_DIRS,
  'node_modules',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
]);
const relationKinds: readonly EdgeKind[] = ['call', 'type_ref', 'implements', 'extends', 'overrides', 'reference'];
const DETAILED_CLUSTER_FILE_THRESHOLD = 500;

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const loreCli = join(dirname(fileURLToPath(import.meta.resolve('@jafreck/lore'))), 'cli.js');
const lorePackage = dirname(dirname(loreCli));
const loreModules = dirname(dirname(lorePackage));

export function lorePathForRun(runDbFile: string): string {
  return join(dirname(runDbFile), 'lore.db');
}

function isRecoverableLoreError(error: unknown): boolean {
  if (error instanceof LoreSchemaError || error instanceof LoreSnapshotMismatchError) {
    return true;
  }
  const code = errorCode(error);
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

function extractCrossFileEdges(
  lore: LoreIndex,
  files: readonly string[],
  knownFileSet: ReadonlySet<string>,
): { readonly edges: CrossFileEdge[]; readonly unresolvedCount: number } {
  const edges: CrossFileEdge[] = [];
  let unresolvedCount = 0;
  for (const file of files) {
    let rawEdges: ReturnType<LoreIndex['relations']>['edges'];
    try {
      rawEdges = lore.relations({
        file,
        direction: 'outgoing',
        kinds: relationKinds,
        depth: 1,
        includeExternal: true,
        limit: null,
      }).edges;
    } catch (error) {
      if (error instanceof FileNotFoundError) continue;
      throw error;
    }
    for (const edge of rawEdges) {
      if (edge.targetIsExternal || !edge.targetFile) {
        unresolvedCount += 1;
        continue;
      }
      if (!knownFileSet.has(edge.targetFile) || edge.targetFile === file) continue;
      edges.push({
        from: file,
        to: edge.targetFile,
        kind: edge.kind,
        name: edge.targetName,
        line: edge.line !== null && edge.line >= 1 ? edge.line : 1,
        ...(edge.targetId ? { targetId: edge.targetId } : {}),
      });
    }
  }
  return { edges, unresolvedCount };
}

function extractIncidentEdgesForFile(
  lore: LoreIndex,
  file: string,
  knownFileSet: ReadonlySet<string>,
): CrossFileEdge[] {
  let rawEdges: ReturnType<LoreIndex['relations']>['edges'];
  try {
    rawEdges = lore.relations({
      file,
      direction: 'both',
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
    if (edge.sourceFile === edge.targetFile) continue;
    if (!knownFileSet.has(edge.sourceFile) || !knownFileSet.has(edge.targetFile)) continue;
    edges.push({
      from: edge.sourceFile,
      to: edge.targetFile,
      kind: edge.kind,
      name: edge.targetName,
      line: edge.line !== null && edge.line >= 1 ? edge.line : 1,
      ...(edge.targetId ? { targetId: edge.targetId } : {}),
    });
  }
  return edges;
}

function extractSameFileEdges(lore: LoreIndex, files: readonly string[]): CrossFileEdge[] {
  const edges: CrossFileEdge[] = [];
  for (const file of files) {
    let rawEdges: ReturnType<LoreIndex['relations']>['edges'];
    try {
      rawEdges = lore.relations({
        file,
        direction: 'outgoing',
        kinds: relationKinds,
        depth: 1,
        includeExternal: false,
        limit: null,
      }).edges;
    } catch (error) {
      if (error instanceof FileNotFoundError) continue;
      throw error;
    }
    for (const edge of rawEdges) {
      if (edge.targetFile !== file) continue;
      edges.push({
        from: file,
        to: file,
        kind: edge.kind,
        name: edge.targetName,
        line: edge.line !== null && edge.line >= 1 ? edge.line : 1,
        ...(edge.targetId ? { targetId: edge.targetId } : {}),
      });
    }
  }
  return edges;
}

function loreSymbolSummary(lore: LoreIndex): ClusterGraphSymbolSummary {
  const overview = lore.overview({ maxHubs: 500, maxDirectories: 50_000, directoryDepth: 64 });
  const directoryStats = new Map<string, { readonly files: number; readonly symbols: number }>();
  for (const dir of overview.directories) {
    directoryStats.set(dir.directory, { files: dir.files, symbols: dir.symbols });
  }
  return {
    totalSymbols: overview.symbols,
    directoryStats,
    hubs: overview.hubs.map(hub => ({
      filePath: hub.filePath,
      name: hub.name,
      incomingCount: hub.incomingCount,
    })),
  };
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

export function readLoreClusterGraph(
  dbPath: string,
  options: { readonly entryPoints?: readonly string[]; readonly prefix?: string; readonly maxClusters?: number } = {},
): ClusterGraph | null {
  if (!existsSync(dbPath)) return null;
  const lore = openLore(dbPath);
  try {
    const rootDir = lore.status().rootDir;
    if (!rootDir) {
      throw new Error(`Lore database missing recorded root_dir: ${dbPath}`);
    }
    const prefix = normalizePrefix(options.prefix);
    const listed = lore.listFiles(prefix ? { pathPrefix: prefix } : undefined);
    const matching = listed.filter(file => !prefix || file.path === prefix || file.path.startsWith(`${prefix}/`));
    const fileLines = new Map<string, number>();
    const files: string[] = [];
    for (const file of matching) {
      files.push(file.path);
      fileLines.set(file.path, file.lineCount);
    }
    const fileSet = new Set(files);
    const declarations = new Map<string, readonly SourceDeclaration[]>();
    let symbolSummary: ClusterGraphSymbolSummary | undefined;
    if (files.length <= DETAILED_CLUSTER_FILE_THRESHOLD) {
      for (const file of files) {
        declarations.set(file, extractFileDeclarations(lore, rootDir, file));
      }
    } else {
      symbolSummary = loreSymbolSummary(lore);
    }
    const { edges, unresolvedCount } = extractCrossFileEdges(lore, files, fileSet);
    return buildClusterGraph(fileLines, declarations, edges, {
      files,
      prefix,
      entryPoints: options.entryPoints,
      maxClusters: options.maxClusters ?? DEFAULT_MAX_CLUSTERS,
      unresolvedCount,
      symbolSummary,
    });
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

interface RegularFileInfo {
  readonly input: string;
  readonly size: number;
  readonly executable: boolean;
}

async function regular(root: string, file: string): Promise<RegularFileInfo> {
  const input = join(root, path.parse(file));
  const metadata = await stat(input);
  if (!metadata.isFile() || await realpath(input) !== input) {
    throw new Error(`Expected a regular, non-symlink source file: ${file}`);
  }
  return {
    input,
    size: metadata.size,
    executable: preservesPosixMode() && Boolean(metadata.mode & 0o111),
  };
}

function createRegularVerifier(rootDir: string) {
  const verifiedDirs = new Map<string, Promise<boolean>>();

  function verifyCanonicalDir(dir: string): Promise<boolean> {
    if (dir === rootDir) return Promise.resolve(true);
    let check = verifiedDirs.get(dir);
    if (!check) {
      check = realpath(dir).then(resolved => resolved === dir);
      verifiedDirs.set(dir, check);
    }
    return check;
  }

  return {
    async verifyWalked(file: string): Promise<RegularFileInfo> {
      const input = join(rootDir, path.parse(file));
      const parent = dirname(input);
      const [parentCanonical, metadata] = await Promise.all([verifyCanonicalDir(parent), lstat(input)]);
      if (!parentCanonical || metadata.isSymbolicLink() || !metadata.isFile()) {
        throw new Error(`Expected a regular, non-symlink source file: ${file}`);
      }
      return {
        input,
        size: metadata.size,
        executable: preservesPosixMode() && Boolean(metadata.mode & 0o111),
      };
    },
    verifyExplicit(file: string): Promise<RegularFileInfo> {
      return regular(rootDir, file);
    },
  };
}

function countNewlines(bytes: Buffer): number {
  let count = 0;
  let index = bytes.indexOf(0x0a);
  while (index !== -1) {
    count += 1;
    index = bytes.indexOf(0x0a, index + 1);
  }
  return count;
}

function validateAndCountLines(bytes: Buffer, label: string): number {
  if (!isUtf8(bytes)) {
    throw new TypeError(`Invalid UTF-8 source file: ${label}`);
  }
  return bytes.length === 0
    ? 0
    : countNewlines(bytes) + (bytes[bytes.length - 1] === 0x0a ? 0 : 1);
}

async function streamFileDigest(
  filePath: string,
  countLines: boolean,
  signal: AbortSignal,
  onChunk?: (chunk: Buffer) => Promise<void>,
): Promise<{ readonly digest: string; readonly lines?: number }> {
  const hash = createHash('sha256');
  const decoder = countLines ? new TextDecoder('utf-8', { fatal: true }) : null;
  let totalBytes = 0;
  let newlineCount = 0;
  let endsWithNewline = false;
  const stream = addAbortSignal(signal, createReadStream(filePath));
  for await (const rawChunk of stream) {
    signal.throwIfAborted();
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    hash.update(chunk);
    if (decoder && chunk.length > 0) {
      decoder.decode(chunk, { stream: true });
      totalBytes += chunk.length;
      newlineCount += countNewlines(chunk);
      endsWithNewline = chunk[chunk.length - 1] === 0x0a;
    }
    if (onChunk) await onChunk(chunk);
  }
  if (decoder) decoder.decode();
  return {
    digest: hash.digest('hex'),
    ...(countLines ? { lines: totalBytes === 0 ? 0 : newlineCount + (endsWithNewline ? 0 : 1) } : {}),
  };
}

async function inspectCapturedFile(
  dest: string,
  size: number,
  countLines: boolean,
  signal: AbortSignal,
): Promise<{ readonly digest: string; readonly lines?: number }> {
  signal.throwIfAborted();
  if (size <= STREAM_HASH_THRESHOLD_BYTES) {
    const bytes = await readFile(dest, { signal });
    const digest = sha256(bytes);
    if (!countLines) return { digest };
    return { digest, lines: validateAndCountLines(bytes, dest) };
  }
  return streamFileDigest(dest, countLines, signal);
}

async function captureDirectFile(params: {
  readonly src: string;
  readonly dest: string;
  readonly file: string;
  readonly size: number;
  readonly mode: number;
  readonly countLines: boolean;
  readonly expectedDigest?: string;
  readonly signal: AbortSignal;
}): Promise<{ readonly digest: string; readonly lines?: number }> {
  const { src, dest, file, size, mode, countLines, expectedDigest, signal } = params;
  signal.throwIfAborted();
  if (size <= STREAM_HASH_THRESHOLD_BYTES) {
    const bytes = await readFile(src, { signal });
    const digest = sha256(bytes);
    if (expectedDigest !== undefined && digest !== expectedDigest) {
      throw new SnapshotInputChangedError(file);
    }
    const lineCount = countLines ? validateAndCountLines(bytes, file) : undefined;
    await writeFile(dest, bytes, { flag: 'wx', mode, signal });
    return { digest, ...(lineCount !== undefined ? { lines: lineCount } : {}) };
  }
  const handle = await open(dest, 'wx', mode);
  let inspected: { readonly digest: string; readonly lines?: number };
  try {
    inspected = await streamFileDigest(src, countLines, signal, chunk => handle.writeFile(chunk, { signal }));
  } finally {
    await handle.close();
  }
  if (expectedDigest !== undefined && inspected.digest !== expectedDigest) {
    throw new SnapshotInputChangedError(file);
  }
  return inspected;
}

async function walkSelectedFiles(
  rootDir: string,
  includeGlobs: readonly string[],
  excludeGlobs: readonly string[],
  extToLang: ReadonlyMap<string, string>,
  signal?: AbortSignal,
): Promise<Array<{ readonly file: string; readonly language: string }>> {
  const results: Array<{ readonly file: string; readonly language: string }> = [];
  await runBoundedQueue([''], DEFAULT_IO_CONCURRENCY, async (dir, enqueue, laneSignal) => {
    laneSignal.throwIfAborted();
    const entries = await readdir(join(rootDir, dir), { withFileTypes: true });
    for (const entry of entries) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (ignoredSourceDirs.has(entry.name)) continue;
        if (matchesExcludedDir(rel, excludeGlobs)) continue;
        enqueue(rel);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (excludeGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
      if (!includeGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
      const ext = extname(entry.name).toLowerCase();
      const lang = extToLang.get(ext);
      if (!lang) continue;
      results.push({ file: path.parse(rel), language: lang });
    }
  }, signal);
  return results;
}

async function selection(spec: Spec, skipIndex: boolean, signal?: AbortSignal) {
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
  const entries = await walkSelectedFiles(rootDir, source.include, excludeGlobs, extToLang, signal);
  const files = entries.map(entry => entry.file).sort();
  if (!files.length) throw new Error('No source files selected for Lore SCIP indexing');
  const fileSet = new Set(files);
  for (const file of source.entryPoints) {
    if (!fileSet.has(file)) throw new Error(`Entry point not selected for indexing: ${file}`);
  }
  await runBounded(source.assets, DEFAULT_IO_CONCURRENCY, async asset => {
    await regular(rootDir, asset.path);
  }, signal);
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

export async function probeSource(spec: Spec, skipIndex = false, signal?: AbortSignal) {
  const { files, indexers, rootDir, languages, indexerArgs } = await selection(spec, skipIndex, signal);
  nativeDatabase(spec, rootDir, languages, files, indexerArgs);
  const verifier = createRegularVerifier(rootDir);
  await runBounded(files, DEFAULT_IO_CONCURRENCY, async file => {
    await verifier.verifyWalked(file);
  }, signal);
  return { files, indexers };
}

async function capture(
  spec: Spec,
  selected: Awaited<ReturnType<typeof selection>>,
  root: string,
  dirs: Set<string>,
  signal: AbortSignal,
  expected?: {
    readonly inputs: ReadonlyMap<string, string>;
    readonly lines: ReadonlyMap<string, number>;
    readonly executable: ReadonlySet<string>;
  },
) {
  const { rootDir, files } = selected;
  const digests = new Map<string, string>();
  const lines = new Map<string, number>();
  const executableSet = new Set<string>();
  const code = new Set(files);
  const inputList = [...new Set([...files, ...spec.source.assets.map(asset => asset.path)])].sort();
  const parentDirs = new Set<string>();
  for (const file of inputList) {
    const destParent = dirname(join(root, file));
    parentDirs.add(destParent);
    for (let dir = destParent; !dirs.has(dir); dir = dirname(dir)) dirs.add(dir);
  }
  await ensureDirectories(parentDirs, 0o700, signal);
  const verifier = createRegularVerifier(rootDir);
  const stager = createFileStager();
  await runBounded(inputList, DEFAULT_IO_CONCURRENCY, async (file, laneSignal) => {
    const isCode = code.has(file);
    const original = isCode
      ? await verifier.verifyWalked(file)
      : await verifier.verifyExplicit(file);
    if (expected && original.executable !== expected.executable.has(file)) {
      throw new SnapshotInputChangedError(file);
    }
    const dest = join(root, file);
    const mode = original.executable ? 0o500 : 0o400;
    const expectedDigest = expected?.inputs.get(file);
    const cachedLineCount = isCode ? expected?.lines.get(file) : undefined;
    const needLineCount = isCode && (expectedDigest === undefined || cachedLineCount === undefined);
    const reflinked = await stager.tryReflink(original.input, dest, mode, laneSignal);
    const inspected = reflinked
      ? await inspectCapturedFile(dest, original.size, needLineCount, laneSignal)
      : await captureDirectFile({
        src: original.input,
        dest,
        file,
        size: original.size,
        mode,
        countLines: needLineCount,
        expectedDigest,
        signal: laneSignal,
      });
    if (expectedDigest !== undefined && inspected.digest !== expectedDigest) {
      throw new SnapshotInputChangedError(file);
    }
    digests.set(file, inspected.digest);
    if (original.executable) executableSet.add(file);
    if (isCode) {
      const resolvedLines = needLineCount ? inspected.lines : cachedLineCount;
      if (resolvedLines === undefined) {
        throw new Error(`Missing line count for captured file: ${file}`);
      }
      lines.set(file, resolvedLines);
    }
  }, signal);
  return { lines, digests, executable: [...executableSet].sort() };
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
    await removeTree(join(dir, name));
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
  const sameFileEdgeCache = new Map<string, readonly CrossFileEdge[]>();
  const fileIncidentEdgeCache = new Map<string, readonly CrossFileEdge[]>();
  let edgeCache: {
    readonly edges: readonly CrossFileEdge[];
    readonly byFile: ReadonlyMap<string, readonly CrossFileEdge[]>;
    readonly unresolvedCount: number;
  } | null = null;
  let summaryCache: ClusterGraphSymbolSummary | null = null;

  function ensureActive() {
    if (!isActive()) throw new Error('Source snapshot released');
  }

  function loadDeclarations(requested: readonly string[]): ReadonlyMap<string, readonly SourceDeclaration[]> {
    ensureActive();
    const missing = [...new Set(requested)].filter(file => fileSet.has(file) && !declCache.has(file));
    if (missing.length) {
      const lore = openLore(dbPath);
      try {
        const rootDir = lore.status().rootDir;
        for (const file of missing) {
          declCache.set(file, extractFileDeclarations(lore, rootDir, file));
        }
      } finally {
        lore.close();
      }
    }
    const result = new Map<string, readonly SourceDeclaration[]>();
    for (const file of requested) {
      const decls = declCache.get(file);
      if (decls) result.set(file, decls);
    }
    return result;
  }

  function loadSameFileEdges(requested: readonly string[]): CrossFileEdge[] {
    ensureActive();
    const unique = [...new Set(requested)].filter(file => fileSet.has(file));
    const missing = unique.filter(file => !sameFileEdgeCache.has(file));
    if (missing.length) {
      const lore = openLore(dbPath);
      try {
        for (const file of missing) {
          sameFileEdgeCache.set(file, extractSameFileEdges(lore, [file]));
        }
      } finally {
        lore.close();
      }
    }
    const result: CrossFileEdge[] = [];
    for (const file of unique) {
      for (const edge of sameFileEdgeCache.get(file) ?? []) result.push(edge);
    }
    return result;
  }

  function loadEdges(): {
    readonly edges: readonly CrossFileEdge[];
    readonly byFile: ReadonlyMap<string, readonly CrossFileEdge[]>;
    readonly unresolvedCount: number;
  } {
    ensureActive();
    if (edgeCache) return edgeCache;
    const lore = openLore(dbPath);
    try {
      const { edges, unresolvedCount } = extractCrossFileEdges(lore, files, fileSet);
      const byFile = new Map<string, CrossFileEdge[]>();
      for (const edge of edges) {
        const fromList = byFile.get(edge.from);
        if (fromList) fromList.push(edge);
        else byFile.set(edge.from, [edge]);
        const toList = byFile.get(edge.to);
        if (toList) toList.push(edge);
        else byFile.set(edge.to, [edge]);
      }
      edgeCache = { edges, byFile, unresolvedCount };
      return edgeCache;
    } finally {
      lore.close();
    }
  }

  function loadIncidentEdges(requested: readonly string[]): CrossFileEdge[] {
    ensureActive();
    const unique = [...new Set(requested)].filter(file => fileSet.has(file));
    if (!unique.length) return [];
    const uniqueSet = new Set(unique);
    if (edgeCache) {
      const result: CrossFileEdge[] = [];
      for (const file of unique) {
        for (const edge of edgeCache.byFile.get(file) ?? []) {
          if (edge.from === file || !uniqueSet.has(edge.from)) result.push(edge);
        }
      }
      return result;
    }
    const missing = unique.filter(file => !fileIncidentEdgeCache.has(file));
    if (missing.length) {
      const lore = openLore(dbPath);
      try {
        for (const file of missing) {
          fileIncidentEdgeCache.set(file, extractIncidentEdgesForFile(lore, file, fileSet));
        }
      } finally {
        lore.close();
      }
    }
    const result: CrossFileEdge[] = [];
    for (const file of unique) {
      for (const edge of fileIncidentEdgeCache.get(file) ?? []) {
        if (edge.from === file || !uniqueSet.has(edge.from)) result.push(edge);
      }
    }
    return result;
  }

  function loadSymbolSummary(): ClusterGraphSymbolSummary {
    ensureActive();
    if (summaryCache) return summaryCache;
    const lore = openLore(dbPath);
    try {
      summaryCache = loreSymbolSummary(lore);
      return summaryCache;
    } finally {
      lore.close();
    }
  }

  const snapshot: Source = {
    root,
    files: Object.freeze(files),
    lines,
    fingerprint,
    async clusterGraph(query?: ClusterGraphQuery) {
      ensureActive();
      const prefix = normalizePrefix(query?.prefix);
      const targetFiles = (query?.files ?? files).filter(
        file => fileSet.has(file) && (!prefix || file === prefix || file.startsWith(`${prefix}/`)),
      );
      const { edges, unresolvedCount } = loadEdges();
      const declarations = targetFiles.length <= DETAILED_CLUSTER_FILE_THRESHOLD
        ? loadDeclarations(targetFiles)
        : new Map<string, readonly SourceDeclaration[]>();
      const symbolSummary = targetFiles.length > DETAILED_CLUSTER_FILE_THRESHOLD
        ? loadSymbolSummary()
        : undefined;
      return buildClusterGraph(lines, declarations, edges, {
        files: targetFiles,
        prefix,
        entryPoints,
        maxClusters: query?.maxClusters ?? DEFAULT_MAX_CLUSTERS,
        unresolvedCount,
        maxInlineFiles: query?.maxInlineFiles,
        maxInlineBytes: query?.maxInlineBytes,
        symbolSummary,
      });
    },
    async unitGraph(unitFiles, ranges) {
      ensureActive();
      const declarations = loadDeclarations(unitFiles);
      const incident = loadIncidentEdges(unitFiles);
      const allEdges = ranges?.length
        ? [...incident, ...loadSameFileEdges(ranges.map(r => r.path))]
        : incident;
      return buildUnitGraph(unitFiles, ranges, lines, declarations, allEdges, entryPoints);
    },
    async declarationsFor(requested) {
      return loadDeclarations(requested);
    },
    async crossFileEdges() {
      return loadEdges().edges;
    },
    async incidentEdgesFor(requested) {
      return loadIncidentEdges(requested);
    },
    async sameFileEdgesFor(requested) {
      return loadSameFileEdges(requested);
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
      sameFileEdgeCache.clear();
      fileIncidentEdgeCache.clear();
      edgeCache = null;
      summaryCache = null;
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

  const selected = await selection(spec, true, signal);
  if (canonical(selected.files) !== canonical(parsedManifest.files)) return null;
  const expectedInputFiles = [...new Set([...selected.files, ...spec.source.assets.map(asset => asset.path)])].sort();
  if (canonical(expectedInputFiles) !== canonical(Object.keys(parsedManifest.inputs).sort())) return null;
  const expectedInputs = new Map(Object.entries(parsedManifest.inputs));
  const expectedLines = new Map(Object.entries(parsedManifest.lines));
  const expectedExecutable = new Set(parsedManifest.executable);

  let verified = false;
  try {
    const lore = openLore(dbPath);
    try {
      const digestResult = loreStructuralDigest(
        lore,
        selected.files,
        expectedInputs,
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
    await removeTree(run);
  }
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const { lines, digests, executable } = await capture(spec, selected, root, dirs, signal, {
      inputs: expectedInputs,
      lines: expectedLines,
      executable: expectedExecutable,
    });
    if (preservesPosixMode()) {
      await runBounded([...dirs], DEFAULT_IO_CONCURRENCY, async dir => {
        await chmod(dir, 0o500);
      }, signal);
    }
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
    if (error instanceof SnapshotInputChangedError) return null;
    throw error;
  }
}

export async function indexSource(spec: Spec, signal: AbortSignal, expectedFingerprint?: string): Promise<Source> {
  signal.throwIfAborted();
  await mkdir(resolve(spec.stateDir), { recursive: true, mode: 0o700 });
  const state = await realpath(resolve(spec.stateDir));
  const selected = await selection(spec, false, signal);
  const { rootDir: sourceRootDir, files, languages } = selected;
  const run = join(state, `source-${randomUUID()}`);
  const root = join(run, 'snapshot');
  const rootDir = join(run, 'project');
  const staging = join(run, 'lore.db');
  const dbPath = join(state, 'lore.db');
  const dirs = new Set([root]);
  let active = true;
  async function release() {
    active = false;
    await removeTree(run);
  }

  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const { lines, digests, executable } = await capture(spec, selected, root, dirs, signal);
    const indexer = indexerConfiguration(spec);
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
    await removeTree(rootDir);
    if (preservesPosixMode()) {
      await runBounded([...dirs], DEFAULT_IO_CONCURRENCY, async dir => {
        await chmod(dir, 0o500);
      }, signal);
    }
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
