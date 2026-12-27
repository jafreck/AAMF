import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCodebaseSummary,
  createLore,
  getFileByPath,
  getLoreMeta,
  listResolvedEdges,
  listSymbols,
  listTypeRefs,
  LoreSchemaCompatibilityError,
  openDb,
  openReadOnly,
  readRecordedIndexRoot,
  resolveScipExecutablePath,
  setLoreMeta,
  walkFiles,
  type FileRow,
  type WalkerConfig,
} from '@jafreck/lore';
import { z } from 'zod';
import { absolute, type Spec } from '../config.ts';
import {
  canonical,
  path,
  sourceOverview as sourceOverviewSchema,
  type Plan,
  type Source,
  type SourceOverview,
  type SourceOverviewDeclaration,
  type SourceRetrieval,
} from '../contracts.ts';
import { sourceAdapters } from '../languages/index.ts';
import { makeWritableRecursive, nullDevice, preservesPosixMode } from '../platform.ts';
import { indexerConfiguration } from './indexers.ts';
import { seamId, symbolId, validate, type Evidence } from './plan.ts';
import { nativeDatabase, projectInputs } from './project.ts';
import { assignedSnippets } from './snippets.ts';

interface Snapshot extends Evidence {
  readonly manifest: string;
  readonly digests: Map<string, string>;
  readonly executable: Set<string>;
  readonly retrieval: SourceRetrieval;
  release(): Promise<void>;
}

interface LoreEdge {
  readonly from: string;
  readonly to: string | null;
  readonly kind: string;
  readonly name: string;
  readonly line: number;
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

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const loreCli = join(dirname(fileURLToPath(import.meta.resolve('@jafreck/lore'))), 'cli.js');
const lorePackage = dirname(dirname(loreCli));
const loreModules = dirname(dirname(lorePackage));

const loreMetaKeys = {
  entryPoints: 'aamf:entryPoints',
  lines: 'aamf:lines',
} as const;

export function lorePathForRun(runDbFile: string): string {
  return join(dirname(runDbFile), 'lore.db');
}

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function isRecoverableLoreError(error: unknown): boolean {
  if (error instanceof LoreSchemaCompatibilityError || error instanceof LoreSnapshotMismatchError) {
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

export function serializeSourceOverview(overview: SourceOverview, assets: Spec['source']['assets']): string {
  return JSON.stringify({ ...overview, assets });
}

async function promoteLoreDatabase(
  staging: string,
  target: string,
  meta: { entryPoints: readonly string[]; lines: Record<string, number> },
) {
  const writer = openDb(staging);
  try {
    setLoreMeta(writer, loreMetaKeys.entryPoints, JSON.stringify(meta.entryPoints));
    setLoreMeta(writer, loreMetaKeys.lines, JSON.stringify(meta.lines));
    writer.pragma('wal_checkpoint(TRUNCATE)');
    writer.pragma('journal_mode = DELETE');
  } finally {
    writer.close();
  }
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

function references(db: ReturnType<typeof openReadOnly>, rootDir: string, row: FileRow) {
  const symbols = listSymbols(db, { pathPrefix: row.path, limit: null })
    .filter(s => s.file_id === row.id)
    .map(s => ({ ...s, signature: s.signature?.replaceAll(`${rootDir}${sep}`, '').replaceAll(`${rootDir}/`, '') ?? null }))
    .sort((a, b) => a.start_line - b.start_line || b.end_line - a.end_line);
  const options = { fileId: row.id, limit: -1 };
  const calls = listResolvedEdges(db, options).map(e => ({
    kind: 'call',
    line: e.call_line,
    caller: e.caller_name,
    name: e.callee_name,
    to: e.callee_file_path && local(rootDir, e.callee_file_path),
  }));
  const types = listTypeRefs(db, options).map(e => ({
    kind: 'type',
    line: e.ref_line,
    caller: e.symbol_name,
    name: e.type_name,
    to: e.type_file_path && local(rootDir, e.type_file_path),
  }));
  return { symbols, calls, types };
}

function dependencyOverview(edges: readonly LoreEdge[]) {
  const seams = new Map<string, { id: string; from: string; to: string; kind: string; name: string; lines: number[] }>();
  for (const edge of edges) {
    if (!edge.to) continue;
    const id = seamId(edge);
    let seam = seams.get(id);
    if (!seam) {
      seam = { id, from: edge.from, to: edge.to, kind: edge.kind, name: edge.name, lines: [] };
      seams.set(id, seam);
    }
    if (!seam.lines.includes(edge.line)) seam.lines.push(edge.line);
  }
  for (const seam of seams.values()) seam.lines.sort((a, b) => a - b);
  const unresolved = Map.groupBy(edges.filter(edge => !edge.to), edge => edge.from);
  const order = (seam: { from: string; to: string; kind: string; name: string; id: string }) =>
    `${seam.from}\0${seam.to}\0${seam.kind}\0${seam.name}\0${seam.id}`;
  return {
    seams: [...seams.values()].sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0)),
    unresolved: [...unresolved].map(([file, refs]) => [file, refs.length] as [string, number]),
  };
}

function extractLoreGraph(
  db: ReturnType<typeof openReadOnly>,
  rootDir: string,
  options: {
    readonly files?: readonly string[];
    readonly digests?: ReadonlyMap<string, string>;
    readonly entryPoints: readonly string[];
    readonly lines: ReadonlyMap<string, number> | null;
  },
): { readonly overview: SourceOverview; readonly structure: string } {
  const summary = buildCodebaseSummary(db);
  const files: Record<string, number> = {};
  const declarations: Record<string, SourceOverviewDeclaration[]> = {};
  const edges: LoreEdge[] = [];
  const structure = createHash('sha256');
  const targets = options.files
    ? options.files.map(file => ({ file, fullPath: join(rootDir, file) }))
    : Object.keys(summary.fileMetrics).sort().map(fullPath => ({ file: local(rootDir, fullPath), fullPath }));

  for (const { file, fullPath } of targets) {
    const row = getFileByPath(db, fullPath);
    if (options.digests) {
      if (!row || row.last_hash !== options.digests.get(file)) {
        throw new LoreSnapshotMismatchError(file);
      }
    } else if (!row) {
      continue;
    }
    const { symbols, calls, types } = references(db, rootDir, row);
    files[file] = options.lines?.get(file) ?? summary.fileMetrics[fullPath]?.lines ?? 0;
    declarations[file] = symbols.filter(s => !s.parent_symbol_id).map(s => ({
      id: symbolId(file, { kind: s.kind, name: s.name, signature: s.signature, startLine: s.start_line }),
      name: s.name,
      kind: s.kind,
      signature: s.signature,
      startLine: s.start_line,
      endLine: s.end_line,
    }));
    structure.update(JSON.stringify([file, symbols.map(s => [s.start_line, s.end_line, s.kind, s.name]), calls, types]));
    for (const edge of [...calls, ...types]) {
      if (edge.to !== file) edges.push({ from: file, ...edge });
    }
  }
  const overview = sourceOverviewSchema.parse({
    files,
    entryPoints: [...options.entryPoints],
    declarations,
    modules: summary.modules.map(module => ({ ...module, files: module.files.map(file => local(rootDir, file)) })),
    cycles: summary.cyclicGroups,
    ...dependencyOverview(edges),
  });
  return { overview, structure: structure.digest('hex') };
}

export function readLoreOverview(dbPath: string): SourceOverview | null {
  if (!existsSync(dbPath)) return null;
  const db = openReadOnly(dbPath);
  try {
    const rootDir = readRecordedIndexRoot(db);
    if (!rootDir) throw new Error(`Lore database missing recorded root_dir: ${dbPath}`);
    const entryPointsRaw = getLoreMeta(db, loreMetaKeys.entryPoints);
    const entryPoints = entryPointsRaw === undefined ? [] : z.array(z.string()).parse(JSON.parse(entryPointsRaw));
    const linesRaw = getLoreMeta(db, loreMetaKeys.lines);
    const storedLines = linesRaw === undefined
      ? null
      : new Map(Object.entries(z.record(z.string(), z.int().nonnegative()).parse(JSON.parse(linesRaw))));
    return extractLoreGraph(db, rootDir, { entryPoints, lines: storedLines }).overview;
  } finally {
    db.close();
  }
}

export function validatePlan(spec: Spec, source: Source, plan: Plan): Plan {
  if (released.has(source)) throw new Error('Source snapshot released');
  return validate(spec, source, plan, snapshots.get(source));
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
  for (const adapter of adapters) {
    if (!adapter.scip?.command) throw new Error(`No SCIP indexer for ${adapter.id}`);
  }
  const indexer = indexerConfiguration(spec);
  const walker: WalkerConfig = {
    rootDir,
    branch: source.branch,
    includeGlobs: source.include,
    excludeGlobs,
    extensions: [...new Set(adapters.flatMap(adapter => adapter.extensions))],
  };
  const entries = await walkFiles(walker);
  const files = entries.map(entry => local(rootDir, entry.path)).sort();
  if (!files.length) throw new Error('No source files selected for Lore SCIP indexing');
  for (const file of source.entryPoints) {
    if (!files.includes(file)) throw new Error(`Entry point not selected for indexing: ${file}`);
  }
  for (const asset of source.assets) await regular(rootDir, asset.path);
  const languages = [...new Set(entries.map(entry => entry.language))].sort();
  const commands = new Set<string>();
  for (const lang of languages) {
    const command = indexer.effective[lang]?.command;
    if (!command) throw new Error(`No SCIP indexer for ${lang}`);
    if (!skipIndex && !resolveScipExecutablePath(command)) {
      throw new Error(`Missing SCIP indexer for ${lang}: ${command}`);
    }
    commands.add(command);
  }
  return {
    walker,
    files,
    languages,
    indexers: [...commands],
    projectExclude,
    indexerArgs: Object.fromEntries(languages.map(lang => [lang, indexer.effective[lang].args])),
    explicitIndexing: Object.keys(spec.source.indexers).length > 0,
  };
}

export async function probeSource(spec: Spec, skipIndex = false) {
  const { files, indexers, walker, languages, indexerArgs } = await selection(spec, skipIndex);
  nativeDatabase(spec, walker.rootDir, languages, files, indexerArgs);
  for (const file of files) await regular(walker.rootDir, file);
  return { files, indexers };
}

async function capture(
  spec: Spec,
  selected: Awaited<ReturnType<typeof selection>>,
  root: string,
  dirs: Set<string>,
  signal: AbortSignal,
) {
  const { walker, files } = selected;
  const digests = new Map<string, string>();
  const lines = new Map<string, number>();
  const executable: string[] = [];
  const code = new Set(files);
  const inputs = new Set([...files, ...spec.source.assets.map(asset => asset.path)]);
  for (const file of [...inputs].sort()) {
    signal.throwIfAborted();
    const original = await regular(walker.rootDir, file);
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

let environmentLock = Promise.resolve();

async function waitForLock(priorLock: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([priorLock, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function withIndexerEnvironment<T>(
  environment: Record<string, string>,
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> {
  if (!Object.keys(environment).length) {
    signal.throwIfAborted();
    return run();
  }
  const priorLock = environmentLock;
  let release = () => {};
  environmentLock = new Promise<void>(resolveLock => { release = resolveLock; });
  let acquired = false;
  try {
    await waitForLock(priorLock, signal);
    acquired = true;
    signal.throwIfAborted();
    const previous = Object.entries(environment).map(([name]) => [name, process.env[name]] as const);
    for (const [name, value] of Object.entries(environment)) process.env[name] = value;
    try {
      return await run();
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  } finally {
    if (acquired) release();
    else void priorLock.finally(release);
  }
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
    name => name.startsWith('source-') || name.startsWith('aamf-input-') || name.startsWith('aamf-stage-'),
  );
  await sweepEntries(join(root, 'sandbox'), name => name.startsWith('agent-cache-'));
  await sweepEntries(join(root, 'checks'), () => true);
}

function createSourceSnapshot(params: {
  root: string;
  files: string[];
  manifest: string;
  fingerprint: string;
  overview: string;
  lines: Map<string, number>;
  digests: Map<string, string>;
  executable: string[];
  dbPath: string;
  release: () => Promise<void>;
  isActive: () => boolean;
  signal: AbortSignal;
}): Source {
  const {
    root, files, manifest, fingerprint, overview, lines, digests, executable,
    dbPath, release, isActive, signal,
  } = params;
  const snapshot: Source = {
    root,
    files: Object.freeze(files),
    fingerprint,
    overview,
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
    release,
    digests,
    manifest,
    executable: new Set(executable),
    retrieval: {
      command: process.execPath,
      args: [loreCli, 'mcp', '--db', dbPath, '--log-level', 'silent', '--log-file', nullDevice()],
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

  let graph: ReturnType<typeof extractLoreGraph> | null = null;
  try {
    const db = openReadOnly(dbPath);
    try {
      const recordedRoot = readRecordedIndexRoot(db);
      if (recordedRoot) {
        const loaded = extractLoreGraph(db, recordedRoot, {
          files: selected.files,
          digests: new Map(Object.entries(parsedManifest.inputs)),
          entryPoints: spec.source.entryPoints,
          lines: new Map(Object.entries(parsedManifest.lines)),
        });
        if (loaded.structure === parsedManifest.structure) graph = loaded;
      }
    } finally {
      db.close();
    }
  } catch (error) {
    if (isRecoverableLoreError(error)) return null;
    throw error;
  }
  if (!graph) return null;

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
      manifest: binding.manifest,
      fingerprint: binding.fingerprint,
      overview: serializeSourceOverview(graph.overview, spec.source.assets),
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
  const { walker, files, languages } = selected;
  const run = join(state, `source-${randomUUID()}`);
  const root = join(run, 'snapshot');
  const rootDir = join(run, 'project');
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
    await projectInputs(
      spec,
      walker.rootDir,
      files,
      languages,
      signal,
      { root: rootDir, snapshot: root },
      selected.projectExclude,
      { indexerArgs: selected.indexerArgs, explicitIndexing: selected.explicitIndexing },
    );
    const lore = createLore({
      dbPath: staging,
      workspace: { ...walker, rootDir, scipScope: { languages } },
      execution: {
        allowSubprocessExecution: true,
        allowCustomIndexerCommands: Object.keys(indexer.overrides).length > 0,
      },
      indexing: {
        lsp: false,
        embeddings: false,
        history: false,
        scip: {
          enabled: true,
          indexDir: null,
          indexers: indexer.overrides,
          ...(indexer.timeoutMs !== undefined ? { timeoutMs: indexer.timeoutMs } : {}),
        },
        validation: { profile: 'migration-grade', thresholds: { minFiles: files.length, minSymbols: 1 } },
      },
    });
    await withIndexerEnvironment(indexer.environment, signal, async () => {
      try {
        await lore.index.build({ signal });
      } finally {
        await lore.close();
      }
    });
    signal.throwIfAborted();
    const db = openReadOnly(staging);
    let graph: ReturnType<typeof extractLoreGraph>;
    try {
      graph = extractLoreGraph(db, rootDir, {
        files,
        digests,
        entryPoints: spec.source.entryPoints,
        lines,
      });
    } finally {
      db.close();
    }
    const lineCounts = Object.fromEntries(lines);
    const manifest = canonical({
      files,
      inputs: Object.fromEntries(digests),
      lines: lineCounts,
      executable,
      structure: graph.structure,
    });
    const fingerprint = sha256(manifest);
    if (expectedFingerprint && fingerprint !== expectedFingerprint) {
      throw new Error('Source identity changed');
    }
    await promoteLoreDatabase(staging, dbPath, { entryPoints: spec.source.entryPoints, lines: lineCounts });
    for (const dir of dirs) await chmod(dir, 0o500);
    return createSourceSnapshot({
      root,
      files,
      manifest,
      fingerprint,
      overview: serializeSourceOverview(graph.overview, spec.source.assets),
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
