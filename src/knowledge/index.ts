import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import { DatabaseSync } from 'node:sqlite';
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
  type SymbolRecord,
} from '@jafreck/lore';
import { z } from 'zod';
import { absolute, type Spec } from '../config.ts';
import {
  canonical,
  isGlobPath,
  path,
  type Plan,
  type SkippedSource,
  type Source,
  type SourceFileGraphEdge,
  type SourceRetrieval,
  type SourceSymbolEdge,
  type Task,
  type Unit,
  type UnitDeclaration,
  type UnitGraphFile,
  type UnitGraphResult,
} from '../contracts.ts';
import { sourceAdapters } from '../languages/index.ts';
import {
  DEFAULT_IO_CONCURRENCY,
  ensureDirectories,
  errorCode,
  preservesPosixMode,
  removeTree,
  runBounded,
  traverseBounded,
} from '../platform.ts';
import { deliverables } from './assets.ts';
import { indexerConfiguration } from './indexers.ts';
import { validate, validateUnitTasks, type Evidence, type ValidateOptions } from './plan.ts';
import { IGNORED_MIRROR_ENTRIES, matchesExcludedDir, nativeDatabase, projectInputs } from './project.ts';
import { assignedSnippets } from './snippets.ts';

export { computeCommunityCycles, readLoreCommunityDetail, readLoreCommunityGraph } from './lore-dashboard.ts';

interface Snapshot extends Evidence {
  readonly assetFiles: readonly string[];
  readonly manifest: string;
  readonly digests: Map<string, string>;
  readonly executable: Set<string>;
  readonly retrieval: SourceRetrieval;
  release(): Promise<void>;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface SourceBinding {
  readonly fingerprint: string;
  readonly manifest: string;
}

export class SourceIdentityChangedError extends Error {
  constructor() {
    super('Source identity changed');
    this.name = 'SourceIdentityChangedError';
  }
}

class LoreSnapshotMismatchError extends Error {
  constructor(file: string) {
    super(`Lore snapshot mismatch: ${file}`);
    this.name = 'LoreSnapshotMismatchError';
  }
}

const STREAM_HASH_THRESHOLD_BYTES = 1_048_576;
const SNAPSHOTS_DIR = 'snapshots';
const SNAPSHOT_FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

const snapshots = new WeakMap<Source, Snapshot>();
const released = new WeakSet<Source>();

const recoverableSqliteErrCodes = new Set([1, 11, 14, 26]);
const recoverableSqliteCodePrefixes = ['SQLITE_CORRUPT', 'SQLITE_NOTADB', 'SQLITE_ERROR', 'SQLITE_CANTOPEN'];
const ignoredSourceDirs = new Set([
  ...IGNORED_MIRROR_ENTRIES,
  'node_modules',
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
const UNIT_DECLARATION_BYTE_BUDGET = 32 * 1024;
const MAX_UNIT_BOUNDARY_EDGES = 200;
const MAX_SYMBOL_RELATIONS_PER_FILE = 5_000;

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

export async function promoteLoreDatabase(staging: string, target: string): Promise<void> {
  const db = new DatabaseSync(staging);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
  } finally {
    db.close();
  }
  await Promise.all([
    rm(`${staging}-wal`, { force: true }),
    rm(`${staging}-shm`, { force: true }),
  ]);
  await rename(staging, target);
  await Promise.all([
    rm(`${target}-wal`, { force: true }),
    rm(`${target}-shm`, { force: true }),
  ]);
}

export function loreStructuralDigest(
  lore: LoreIndex,
  files: readonly string[],
  digests: ReadonlyMap<string, string>,
): { readonly structure: string; readonly totalSymbols: number } {
  const indexedFiles = new Map(lore.listFiles().map(file => [file.path, file]));
  const hash = createHash('sha256');
  for (const file of files) {
    const row = indexedFiles.get(file);
    if (!row || row.hash !== digests.get(file)) {
      throw new LoreSnapshotMismatchError(file);
    }
    hash.update(JSON.stringify([file, row.hash, row.lineCount]));
  }
  const graph = lore.fileGraph();
  for (const edge of graph.edges) {
    hash.update(edge.sourceFile);
    hash.update('\0');
    hash.update(edge.targetFile);
    hash.update('\0');
    hash.update(String(edge.weight));
    hash.update('\0');
    hash.update(JSON.stringify(edge.kinds));
    hash.update('\n');
  }
  hash.update(String(graph.externalEdgeCount));
  const communities = lore.communityGraph({ maxNodes: 1000, maxEdges: 0 });
  hash.update(JSON.stringify([communities.nodes.map(node => node.id), communities.totals]));
  const status = lore.status();
  return { structure: hash.digest('hex'), totalSymbols: status.symbols };
}

export function validatePlan(spec: Spec, source: Source, plan: Plan, options?: ValidateOptions): Plan {
  if (released.has(source)) throw new Error('Source snapshot released');
  return validate(spec, source, plan, snapshots.get(source), options);
}

export function validateUnitTaskPlan(
  spec: Spec,
  source: Source,
  plan: Plan,
  unit: Unit,
  input: {
    readonly tasks: readonly Task[];
    readonly skippedSources?: readonly SkippedSource[];
  },
  existingIds: ReadonlySet<string>,
) {
  if (released.has(source)) throw new Error('Source snapshot released');
  return validateUnitTasks(spec, source, plan, unit, input, existingIds, snapshots.get(source));
}

export function sourceManifest(source: Source): string | undefined {
  return snapshots.get(source)?.manifest;
}

export function sourceAssetFiles(source: Source): readonly string[] | undefined {
  return snapshots.get(source)?.assetFiles;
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

async function streamCaptureFile(
  src: string,
  dest: string,
  mode: number,
  countLines: boolean,
  signal: AbortSignal,
): Promise<{ readonly digest: string; readonly lines?: number }> {
  const hash = createHash('sha256');
  const decoder = countLines ? new TextDecoder('utf-8', { fatal: true }) : null;
  let totalBytes = 0;
  let newlineCount = 0;
  let endsWithNewline = false;
  const handle = await open(dest, 'wx', mode);
  try {
    const stream = addAbortSignal(signal, createReadStream(src));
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
      await handle.writeFile(chunk, { signal });
    }
  } finally {
    await handle.close();
  }
  if (decoder) decoder.decode();
  return {
    digest: hash.digest('hex'),
    ...(countLines ? { lines: totalBytes === 0 ? 0 : newlineCount + (endsWithNewline ? 0 : 1) } : {}),
  };
}

async function captureFile(params: {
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
      throw new SourceIdentityChangedError();
    }
    const lineCount = countLines ? validateAndCountLines(bytes, file) : undefined;
    await writeFile(dest, bytes, { flag: 'wx', mode, signal });
    return { digest, ...(lineCount !== undefined ? { lines: lineCount } : {}) };
  }
  const inspected = await streamCaptureFile(src, dest, mode, countLines, signal);
  if (expectedDigest !== undefined && inspected.digest !== expectedDigest) {
    throw new SourceIdentityChangedError();
  }
  return inspected;
}

async function walkRepository(params: {
  readonly rootDir: string;
  readonly includeGlobs: readonly string[];
  readonly codeExcludeGlobs: readonly string[];
  readonly nestedSkips: readonly string[];
  readonly extToLang: ReadonlyMap<string, string>;
  readonly literalAssetSet: ReadonlySet<string>;
  readonly globAssets: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<{
  readonly codeEntries: Array<{ readonly file: string; readonly language: string }>;
  readonly globAssetFiles: string[];
}> {
  const {
    rootDir,
    includeGlobs,
    codeExcludeGlobs,
    nestedSkips,
    extToLang,
    literalAssetSet,
    globAssets,
    signal,
  } = params;
  const codeEntries: Array<{ readonly file: string; readonly language: string }> = [];
  const matchedGlobAssets = new Set<string>();
  const matchedPatterns = new Set<string>();
  const hasGlobAssets = globAssets.length > 0;

  await traverseBounded(
    [{ dir: '', codeExcluded: false }],
    DEFAULT_IO_CONCURRENCY,
    async ({ dir, codeExcluded }, enqueue, laneSignal) => {
      laneSignal.throwIfAborted();
      const entries = await readdir(join(rootDir, dir), { withFileTypes: true });
      for (const entry of entries) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (ignoredSourceDirs.has(entry.name)) continue;
          if (matchesExcludedDir(rel, nestedSkips)) continue;
          const childCodeExcluded = codeExcluded || matchesExcludedDir(rel, codeExcludeGlobs);
          if (!hasGlobAssets && childCodeExcluded) continue;
          enqueue({ dir: rel, codeExcluded: childCodeExcluded });
          continue;
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        if (nestedSkips.some(pattern => matchesGlob(rel, pattern))) continue;
        if (hasGlobAssets) {
          let matchedAsset = false;
          for (const pattern of globAssets) {
            if (matchesGlob(rel, pattern)) {
              matchedPatterns.add(pattern);
              matchedAsset = true;
            }
          }
          if (matchedAsset) {
            if (entry.isSymbolicLink()) {
              throw new Error(`Expected a regular, non-symlink source file: ${rel}`);
            }
            matchedGlobAssets.add(path.parse(rel));
            continue;
          }
        }
        if (codeExcluded || literalAssetSet.has(rel)) continue;
        if (codeExcludeGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
        if (!includeGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
        const ext = extname(entry.name).toLowerCase();
        const lang = extToLang.get(ext);
        if (!lang) continue;
        if (entry.isSymbolicLink()) {
          throw new Error(`Expected a regular, non-symlink source file: ${rel}`);
        }
        codeEntries.push({ file: path.parse(rel), language: lang });
      }
    },
    signal,
  );

  for (const pattern of globAssets) {
    if (!matchedPatterns.has(pattern)) {
      throw new Error(`Asset glob matched no files: ${pattern}`);
    }
  }

  return { codeEntries, globAssetFiles: [...matchedGlobAssets].sort() };
}

async function selection(spec: Spec, skipIndex: boolean, signal?: AbortSignal) {
  const { source } = spec;
  const rootDir = await realpath(source.path);
  const codeExcludeGlobs = [...source.exclude, ...source.indexing.exclude];
  const mirrorExclude = [...source.indexing.exclude];
  const nestedSkips: string[] = [];
  for (const dir of [spec.stateDir, spec.target.path]) {
    const resolvedDir = absolute(process.cwd(), dir);
    const nested = relative(rootDir, resolvedDir).split(sep).join('/');
    if (path.safeParse(nested).success) {
      codeExcludeGlobs.push(nested, `${nested}/**`);
      mirrorExclude.push(nested, `${nested}/**`);
      nestedSkips.push(nested, `${nested}/**`);
    }
  }
  const literalAssets: string[] = [];
  const globAssets: string[] = [];
  for (const asset of source.assets) {
    if (isGlobPath(asset.path)) globAssets.push(asset.path);
    else literalAssets.push(asset.path);
  }
  await runBounded(literalAssets, DEFAULT_IO_CONCURRENCY, async asset => {
    await regular(rootDir, asset);
  }, signal);
  const explicitAssets = new Set(literalAssets);
  const adapters = sourceAdapters(spec);
  const indexer = indexerConfiguration(spec);
  const extToLang = new Map<string, string>();
  for (const adapter of adapters) {
    if (!indexer.effective[adapter.id]?.command) throw new Error(`No SCIP indexer for ${adapter.id}`);
    for (const ext of adapter.extensions) {
      const key = ext.toLowerCase();
      if (!extToLang.has(key)) extToLang.set(key, adapter.id);
    }
  }
  const { codeEntries, globAssetFiles } = await walkRepository({
    rootDir,
    includeGlobs: source.include,
    codeExcludeGlobs,
    nestedSkips,
    extToLang,
    literalAssetSet: explicitAssets,
    globAssets,
    signal,
  });
  const assetFiles = [...new Set([...literalAssets, ...globAssetFiles])].sort();
  deliverables(spec, assetFiles);
  const excludeGlobs = [
    ...codeExcludeGlobs,
    ...globAssets,
    ...literalAssets.map(file => file.replace(/[\\*?[\]{}()!+@]/g, '\\$&')),
  ];
  const files = codeEntries.map(entry => entry.file).sort();
  if (!files.length) throw new Error('No source files selected for Lore SCIP indexing');
  const fileSet = new Set(files);
  for (const file of source.entryPoints) {
    if (!fileSet.has(file)) throw new Error(`Entry point not selected for indexing: ${file}`);
  }
  const languages = [...new Set(codeEntries.map(entry => entry.language))].sort();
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
    assetFiles,
    explicitAssets,
    languages,
    indexers: [...commands],
    mirrorExclude,
    indexerArgs: Object.fromEntries(languages.map(lang => [lang, indexer.effective[lang]!.args])),
    explicitIndexing: Object.keys(spec.source.indexing.indexers).length > 0,
  };
}

export async function probeSource(spec: Spec, skipIndex = false, signal?: AbortSignal) {
  const { files, indexers, rootDir, languages, indexerArgs } = await selection(spec, skipIndex, signal);
  nativeDatabase(spec, rootDir, languages, files, indexerArgs);
  return { files, indexers };
}

interface ExpectedSnapshot {
  readonly inputs: ReadonlyMap<string, string>;
  readonly lines: ReadonlyMap<string, number>;
  readonly executable: ReadonlySet<string>;
}

async function capture(
  selected: Awaited<ReturnType<typeof selection>>,
  root: string,
  signal: AbortSignal,
  expected?: ExpectedSnapshot,
) {
  const { rootDir, files, assetFiles, explicitAssets } = selected;
  const digests = new Map<string, string>();
  const lines = new Map<string, number>();
  const executableSet = new Set<string>();
  const code = new Set(files);
  const inputList = [...new Set([...files, ...assetFiles])].sort();
  const parentDirs = new Set<string>();
  for (const file of inputList) {
    parentDirs.add(dirname(join(root, file)));
  }
  await ensureDirectories(parentDirs, 0o700, signal);
  const verifier = createRegularVerifier(rootDir);
  const posixMode = preservesPosixMode();
  await runBounded(inputList, DEFAULT_IO_CONCURRENCY, async (file, laneSignal) => {
    const isCode = code.has(file);
    const original = explicitAssets.has(file)
      ? await verifier.verifyExplicit(file)
      : await verifier.verifyWalked(file);
    if (expected && original.executable !== expected.executable.has(file)) {
      throw new SourceIdentityChangedError();
    }
    const dest = join(root, file);
    const mode = posixMode ? (original.executable ? 0o500 : 0o400) : 0o600;
    const expectedDigest = expected?.inputs.get(file);
    const cachedLineCount = isCode ? expected?.lines.get(file) : undefined;
    const needLineCount = isCode && (expectedDigest === undefined || cachedLineCount === undefined);
    const inspected = await captureFile({
      src: original.input,
      dest,
      file,
      size: original.size,
      mode,
      countLines: needLineCount,
      expectedDigest,
      signal: laneSignal,
    });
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

export async function cleanupOrphans(stateDir: string, keepFingerprint?: string): Promise<void> {
  const root = await realpath(resolve(stateDir)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!root) return;
  await sweepEntries(
    root,
    name => name.startsWith('source-') || name.startsWith('raa-input-') || name.startsWith('raa-stage-'),
  );
  await sweepEntries(
    join(root, SNAPSHOTS_DIR),
    name => name !== keepFingerprint,
  );
  await sweepEntries(join(root, 'sandbox'), name => name.startsWith('agent-cache-'));
  await sweepEntries(join(root, 'checks'), () => true);
  await sweepEntries(join(root, 'oracle-logs'), () => true);
}

function resolveTopLevelSymbol(
  symbolId: string,
  byId: ReadonlyMap<string, SymbolRecord>,
): SymbolRecord | undefined {
  let cur = byId.get(symbolId);
  if (!cur?.parentId) return cur;
  const seen = new Set<string>();
  while (cur.parentId && !seen.has(cur.id)) {
    seen.add(cur.id);
    const parent = byId.get(cur.parentId);
    if (!parent) break;
    cur = parent;
  }
  return cur;
}

function createSourceSnapshot(params: {
  root: string;
  files: string[];
  assetFiles: string[];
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
    root, files, assetFiles, manifest, fingerprint, lines, digests, executable,
    dbPath, release, isActive, signal,
  } = params;

  let loreHandle: LoreIndex | null = null;
  let cachedRootDir: string | null = null;
  let cachedFileGraph: readonly SourceFileGraphEdge[] | null = null;
  let cachedFileEdgeIndex: ReadonlyMap<string, readonly SourceFileGraphEdge[]> | null = null;

  function requireLore(): LoreIndex {
    if (!isActive()) throw new Error('Source snapshot released');
    if (!loreHandle) loreHandle = openLore(dbPath);
    return loreHandle;
  }

  function loadRootDir(): string {
    if (cachedRootDir === null) cachedRootDir = requireLore().status().rootDir ?? '';
    return cachedRootDir;
  }

  function loadFileGraph(): readonly SourceFileGraphEdge[] {
    if (!cachedFileGraph) {
      cachedFileGraph = Object.freeze(requireLore().fileGraph().edges);
    }
    return cachedFileGraph;
  }

  function loadFileEdgeIndex(): ReadonlyMap<string, readonly SourceFileGraphEdge[]> {
    if (!cachedFileEdgeIndex) {
      const byFile = new Map<string, SourceFileGraphEdge[]>();
      const push = (file: string, edge: SourceFileGraphEdge) => {
        const list = byFile.get(file);
        if (list) list.push(edge);
        else byFile.set(file, [edge]);
      };
      for (const edge of loadFileGraph()) {
        push(edge.sourceFile, edge);
        if (edge.targetFile !== edge.sourceFile) push(edge.targetFile, edge);
      }
      cachedFileEdgeIndex = byFile;
    }
    return cachedFileEdgeIndex;
  }

  async function releaseAll(): Promise<void> {
    try {
      if (loreHandle) {
        loreHandle.close();
        loreHandle = null;
      }
      cachedRootDir = null;
      cachedFileGraph = null;
      cachedFileEdgeIndex = null;
    } finally {
      await release();
    }
  }

  const snapshot: Source = {
    root,
    files: Object.freeze(files),
    fingerprint,
    lines,
    communityGraph(options) {
      return requireLore().communityGraph(options);
    },
    resolveCommunity(communityId, options) {
      return requireLore().resolveCommunity(communityId, options);
    },
    fileGraph() {
      return loadFileGraph();
    },
    unitGraph(requestedFiles, ranges, options): UnitGraphResult {
      const lore = requireLore();
      const orderedFiles = [...new Set(requestedFiles)].sort();
      const requestedSet = new Set(orderedFiles);
      const rangesByFile = Map.groupBy(ranges ?? [], range => range.path);

      const internalEdges: SourceFileGraphEdge[] = [];
      const boundaryEdges: SourceFileGraphEdge[] = [];
      if (options?.includeEdges !== false) {
        const edgeIndex = loadFileEdgeIndex();
        const seenEdges = new Set<SourceFileGraphEdge>();
        for (const file of orderedFiles) {
          for (const edge of edgeIndex.get(file) ?? []) {
            if (seenEdges.has(edge)) continue;
            seenEdges.add(edge);
            const inSrc = requestedSet.has(edge.sourceFile);
            const inTgt = requestedSet.has(edge.targetFile);
            if (inSrc && inTgt) internalEdges.push(edge);
            else if (inSrc || inTgt) boundaryEdges.push(edge);
          }
        }
        boundaryEdges.sort(
          (a, b) => b.weight - a.weight || compareText(a.sourceFile, b.sourceFile) || compareText(a.targetFile, b.targetFile),
        );
      }

      const maxDeclBytes = options?.maxDeclarationBytes ?? UNIT_DECLARATION_BYTE_BUDGET;
      let declBytes = 0;
      let declBudgetExhausted = maxDeclBytes <= 0;
      const rootDir = loadRootDir();
      const fileNodes: UnitGraphFile[] = [];

      for (const file of orderedFiles) {
        const rawRanges = rangesByFile.get(file);
        const fileRanges = rawRanges?.map(r => ({ start: r.start, end: r.end }));
        const lineCount = lines.get(file) ?? 0;
        let declarations: UnitDeclaration[] | undefined;
        if (!declBudgetExhausted) {
          try {
            const inspected = lore.inspectFile(file);
            const top: UnitDeclaration[] = [];
            for (const sym of inspected.symbols) {
              if (sym.parentId) continue;
              const startLine = Math.max(1, sym.startLine);
              const endLine = Math.max(startLine, sym.endLine);
              if (fileRanges && !fileRanges.some(r => startLine <= r.end && r.start <= endLine)) continue;
              top.push({
                id: sym.id,
                name: sym.name,
                kind: sym.kind,
                signature: sym.signature
                  ? (rootDir ? sym.signature.replaceAll(`${rootDir}${sep}`, '').replaceAll(`${rootDir}/`, '') : sym.signature)
                  : null,
                startLine,
                endLine,
              });
            }
            if (!Number.isFinite(maxDeclBytes)) {
              declarations = top;
            } else {
              const size = Buffer.byteLength(JSON.stringify(top), 'utf8');
              if (declBytes + size <= maxDeclBytes) {
                declBytes += size;
                declarations = top;
                if (maxDeclBytes - declBytes < 64) declBudgetExhausted = true;
              }
            }
          } catch (error) {
            if (!(error instanceof FileNotFoundError)) throw error;
          }
        }
        fileNodes.push({
          file,
          lines: lineCount,
          ...(fileRanges ? { ranges: fileRanges } : {}),
          ...(declarations ? { declarations } : {}),
        });
      }

      return {
        files: fileNodes,
        internalEdges,
        boundaryEdges: boundaryEdges.slice(0, MAX_UNIT_BOUNDARY_EDGES),
      };
    },
    symbolEdgesFor(requestedFiles): readonly SourceSymbolEdge[] {
      const lore = requireLore();
      const ordered = [...new Set(requestedFiles)].sort();
      const symbolIndexByFile = new Map<string, ReadonlyMap<string, SymbolRecord>>();
      const loadFileSymbols = (file: string): ReadonlyMap<string, SymbolRecord> => {
        let map = symbolIndexByFile.get(file);
        if (!map) {
          try {
            const inspected = lore.inspectFile(file);
            map = new Map(inspected.symbols.map(sym => [sym.id, sym]));
          } catch (error) {
            if (!(error instanceof FileNotFoundError)) throw error;
            map = new Map();
          }
          symbolIndexByFile.set(file, map);
        }
        return map;
      };

      const seen = new Set<string>();
      const edges: SourceSymbolEdge[] = [];

      for (const file of ordered) {
        let rels: ReturnType<LoreIndex['relations']>;
        try {
          rels = lore.relations({
            file,
            direction: 'both',
            kinds: relationKinds,
            depth: 1,
            includeExternal: false,
            limit: MAX_SYMBOL_RELATIONS_PER_FILE,
          });
        } catch (error) {
          if (error instanceof FileNotFoundError) continue;
          throw error;
        }
        for (const edge of rels.edges) {
          if (!edge.targetFile || edge.targetIsExternal) continue;
          const tgtSyms = loadFileSymbols(edge.targetFile);
          const tgtTop = resolveTopLevelSymbol(edge.targetId, tgtSyms);
          if (!tgtTop) continue;
          const srcTop = edge.sourceId
            ? resolveTopLevelSymbol(edge.sourceId, loadFileSymbols(edge.sourceFile))
            : undefined;
          const fromLine = edge.line !== null && edge.line >= 1
            ? edge.line
            : Math.max(1, srcTop?.startLine ?? 1);
          const key = `${edge.sourceFile}\0${fromLine}\0${edge.targetFile}\0${tgtTop.id}\0${edge.kind}`;
          if (seen.has(key)) continue;
          seen.add(key);
          edges.push({
            fromFile: edge.sourceFile,
            fromLine,
            toFile: edge.targetFile,
            toSymbolId: tgtTop.id,
            toStartLine: Math.max(1, tgtTop.startLine),
            toEndLine: Math.max(Math.max(1, tgtTop.startLine), tgtTop.endLine),
            kind: edge.kind,
            name: tgtTop.name,
          });
        }
      }

      edges.sort((a, b) =>
        compareText(a.fromFile, b.fromFile)
        || a.fromLine - b.fromLine
        || compareText(a.toFile, b.toFile)
        || compareText(a.toSymbolId, b.toSymbolId)
        || compareText(a.kind, b.kind),
      );
      return edges;
    },
    async context(requested, ranges) {
      if (!isActive()) throw new Error('Source snapshot released');
      return assignedSnippets(requested, ranges, lines, async file => {
        signal.throwIfAborted();
        return (await readBoundFile(snapshot, file, signal)).bytes.toString('utf8');
      });
    },
  };
  snapshots.set(snapshot, {
    lines,
    assetFiles: Object.freeze([...assetFiles]),
    release: releaseAll,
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

interface ParsedBinding extends ExpectedSnapshot {
  readonly data: z.infer<typeof manifestSchema>;
  readonly inputs: Map<string, string>;
  readonly lines: Map<string, number>;
  readonly executable: Set<string>;
}

function parseExpectedBinding(binding: SourceBinding): ParsedBinding | null {
  if (sha256(binding.manifest) !== binding.fingerprint) return null;
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(binding.manifest);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = manifestSchema.safeParse(rawManifest);
  if (!parsed.success) return null;
  const data = parsed.data;
  return {
    data,
    inputs: new Map(Object.entries(data.inputs)),
    lines: new Map(Object.entries(data.lines)),
    executable: new Set(data.executable),
  };
}

function snapshotPathFor(state: string, fingerprint: string): string | null {
  if (!SNAPSHOT_FINGERPRINT_PATTERN.test(fingerprint)) return null;
  return join(state, SNAPSHOTS_DIR, fingerprint);
}

async function hasPersistedSnapshot(target: string): Promise<boolean> {
  try {
    const info = await lstat(target);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

async function promoteSnapshot(staged: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  try {
    await rename(staged, target);
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EPERM' && code !== 'EACCES') {
      throw error;
    }
    if (!await hasPersistedSnapshot(target)) throw error;
  }
}

function assertSelectionMatchesExpected(
  selected: Pick<Awaited<ReturnType<typeof selection>>, 'files' | 'assetFiles'>,
  expected: z.infer<typeof manifestSchema>,
): void {
  if (canonical(selected.files) !== canonical(expected.files)) {
    throw new SourceIdentityChangedError();
  }
  const expectedInputFiles = [...new Set([...selected.files, ...selected.assetFiles])].sort();
  if (canonical(expectedInputFiles) !== canonical(Object.keys(expected.inputs).sort())) {
    throw new SourceIdentityChangedError();
  }
}

export async function reuseSource(
  spec: Spec,
  binding: SourceBinding,
  signal: AbortSignal,
): Promise<Source | null> {
  signal.throwIfAborted();
  const expected = parseExpectedBinding(binding);
  if (!expected) return null;
  const state = await realpath(resolve(spec.stateDir)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!state) return null;
  const dbPath = join(state, 'lore.db');
  if (!existsSync(dbPath)) return null;

  let verified = false;
  try {
    const lore = openLore(dbPath);
    try {
      if (lore.status().rootDir) {
        const digestInfo = loreStructuralDigest(lore, expected.data.files, expected.inputs);
        verified = digestInfo.structure === expected.data.structure;
      }
    } finally {
      lore.close();
    }
  } catch (error) {
    if (isRecoverableLoreError(error)) return null;
    throw error;
  }
  if (!verified) return null;

  const persistedRoot = snapshotPathFor(state, binding.fingerprint);
  if (!persistedRoot) return null;

  let active = true;
  async function release() {
    active = false;
  }

  if (await hasPersistedSnapshot(persistedRoot)) {
    const codeFileSet = new Set(expected.data.files);
    const assetFiles = Object.keys(expected.data.inputs).filter(file => !codeFileSet.has(file)).sort();
    return createSourceSnapshot({
      root: persistedRoot,
      files: expected.data.files,
      assetFiles,
      manifest: binding.manifest,
      fingerprint: binding.fingerprint,
      lines: expected.lines,
      digests: expected.inputs,
      executable: expected.data.executable,
      dbPath,
      release,
      isActive: () => active,
      signal,
    });
  }

  const selected = await selection(spec, true, signal);
  assertSelectionMatchesExpected(selected, expected.data);

  const run = join(state, `source-${randomUUID()}`);
  const staged = join(run, 'snapshot');
  try {
    await mkdir(staged, { recursive: true, mode: 0o700 });
    const { lines, digests, executable } = await capture(selected, staged, signal, expected);
    await promoteSnapshot(staged, persistedRoot);
    await removeTree(run);
    return createSourceSnapshot({
      root: persistedRoot,
      files: selected.files,
      assetFiles: selected.assetFiles,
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
    await removeTree(run);
    throw error;
  }
}

export async function indexSource(
  spec: Spec,
  signal: AbortSignal,
  expected?: string | SourceBinding,
): Promise<Source> {
  signal.throwIfAborted();
  await mkdir(resolve(spec.stateDir), { recursive: true, mode: 0o700 });
  const state = await realpath(resolve(spec.stateDir));
  const expectedFingerprint = typeof expected === 'string' ? expected : expected?.fingerprint;
  const expectedParsed = typeof expected === 'object' ? parseExpectedBinding(expected) : null;
  const selected = await selection(spec, false, signal);
  if (expectedParsed) {
    assertSelectionMatchesExpected(selected, expectedParsed.data);
  }
  const { rootDir: sourceRootDir, files, languages } = selected;
  const run = join(state, `source-${randomUUID()}`);
  const staged = join(run, 'snapshot');
  const staging = join(run, 'lore.db');
  const dbPath = join(state, 'lore.db');
  let active = true;
  async function release() {
    active = false;
  }

  try {
    await mkdir(staged, { recursive: true, mode: 0o700 });
    const { lines, digests, executable } = await capture(selected, staged, signal, expectedParsed ?? undefined);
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
        { root: rootDir, snapshot: staged },
        selected.mirrorExclude,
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
      await removeTree(indexRoot);
    }
    signal.throwIfAborted();
    const lore = openLore(staging);
    let digestInfo: { readonly structure: string; readonly totalSymbols: number };
    try {
      digestInfo = loreStructuralDigest(lore, files, digests);
    } finally {
      lore.close();
    }
    if (digestInfo.totalSymbols < 1) {
      throw new Error('Lore SCIP indexing produced zero symbols for selected source files');
    }
    const lineCounts = Object.fromEntries(lines);
    const manifest = canonical({
      files,
      inputs: Object.fromEntries(digests),
      lines: lineCounts,
      executable,
      structure: digestInfo.structure,
    });
    const fingerprint = sha256(manifest);
    if (expectedFingerprint && fingerprint !== expectedFingerprint) {
      throw new SourceIdentityChangedError();
    }
    const persistedRoot = snapshotPathFor(state, fingerprint)!;
    await promoteSnapshot(staged, persistedRoot);
    await promoteLoreDatabase(staging, dbPath);
    await removeTree(run);
    return createSourceSnapshot({
      root: persistedRoot,
      files,
      assetFiles: selected.assetFiles,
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
    await removeTree(run);
    throw error;
  }
}
