import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { dirname as posixDirname, matchesGlob } from 'node:path/posix';
import { fileURLToPath } from 'node:url';
import {
  FileNotFoundError,
  indexCodebase,
  LoreSchemaError,
  openLore,
  resolveExecutable,
  type EdgeKind,
  type EdgeRecord,
  type LoreIndex,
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
  type SourceOverviewModule,
  type SourceRetrieval,
} from '../contracts.ts';
import { sourceAdapters } from '../languages/index.ts';
import { makeWritableRecursive, preservesPosixMode } from '../platform.ts';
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

export function serializeSourceOverview(overview: SourceOverview, assets: Spec['source']['assets']): string {
  return JSON.stringify({ ...overview, assets });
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

function collectFileList(lore: LoreIndex): string[] {
  const total = lore.status().files;
  if (total === 0) return [];
  const found = new Set(lore.search({ query: '', target: 'files', limit: 200 }).files.map(file => file.path));
  if (found.size < total) {
    const dirs = lore.overview({ maxDirectories: 200, directoryDepth: 5 }).directories;
    for (const entry of dirs) {
      if (entry.directory === '.') continue;
      for (const file of lore.search({ query: '', target: 'files', pathPrefix: entry.directory, limit: 200 }).files) {
        found.add(file.path);
      }
    }
  }
  return [...found].sort();
}

function collectFileEdges(
  lore: LoreIndex,
  file: string,
  symbols: readonly { readonly id: string }[],
): EdgeRecord[] {
  const result = lore.relations({
    file,
    direction: 'outgoing',
    kinds: relationKinds,
    depth: 1,
    includeExternal: true,
    limit: 1000,
  });
  if (!result.truncated || symbols.length === 0) return result.edges;
  const deduped = new Map<string, EdgeRecord>();
  const add = (edge: EdgeRecord) => {
    const key = `${edge.kind}\0${edge.sourceId ?? ''}\0${edge.targetId}\0${edge.line ?? ''}\0${edge.col ?? ''}`;
    if (!deduped.has(key)) deduped.set(key, edge);
  };
  for (const edge of result.edges) add(edge);
  for (const sym of symbols) {
    const symEdges = lore.relations({
      symbol: { id: sym.id },
      direction: 'outgoing',
      kinds: relationKinds,
      depth: 1,
      includeExternal: true,
      limit: 1000,
    });
    for (const edge of symEdges.edges) {
      if (edge.sourceFile === file) add(edge);
    }
  }
  return [...deduped.values()];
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

function findStronglyConnectedCycles(adjacency: readonly (readonly number[])[]): number[][] {
  let nextIndex = 0;
  const indices = Array.from({ length: adjacency.length }, () => -1);
  const lowlink = Array.from({ length: adjacency.length }, () => 0);
  const onStack = Array.from({ length: adjacency.length }, () => false);
  const stack: number[] = [];
  const cycles: number[][] = [];

  function visit(node: number) {
    indices[node] = nextIndex;
    lowlink[node] = nextIndex;
    nextIndex++;
    stack.push(node);
    onStack[node] = true;
    for (const dep of adjacency[node]!) {
      if (indices[dep] === -1) {
        visit(dep);
        lowlink[node] = Math.min(lowlink[node]!, lowlink[dep]!);
      } else if (onStack[dep]) {
        lowlink[node] = Math.min(lowlink[node]!, indices[dep]!);
      }
    }
    if (lowlink[node] === indices[node]) {
      const component: number[] = [];
      for (;;) {
        const member = stack.pop()!;
        onStack[member] = false;
        component.push(member);
        if (member === node) break;
      }
      if (component.length > 1) {
        component.sort((a, b) => a - b);
        cycles.push(component);
      }
    }
  }

  for (let i = 0; i < adjacency.length; i++) {
    if (indices[i] === -1) visit(i);
  }
  cycles.sort((a, b) => a[0]! - b[0]!);
  return cycles;
}

export function buildModuleGraph(
  fileList: readonly string[],
  files: Readonly<Record<string, number>>,
  declarations: Readonly<Record<string, readonly SourceOverviewDeclaration[]>>,
  edges: readonly LoreEdge[],
): { readonly modules: SourceOverviewModule[]; readonly cycles: number[][] } {
  const dirs = new Set(fileList.map(file => posixDirname(file)));
  const groupByDir = dirs.size > 1;
  const buckets = new Map<string, string[]>();
  for (const file of fileList) {
    const key = groupByDir ? posixDirname(file) : file;
    const list = buckets.get(key) ?? [];
    list.push(file);
    buckets.set(key, list);
  }
  const orderedKeys = [...buckets.keys()].sort();
  const fileToModule = new Map<string, number>();
  const dependsSets = orderedKeys.map(() => new Set<number>());
  const dependedSets = orderedKeys.map(() => new Set<number>());

  for (let id = 0; id < orderedKeys.length; id++) {
    for (const file of buckets.get(orderedKeys[id]!)!) {
      fileToModule.set(file, id);
    }
  }
  for (const edge of edges) {
    if (!edge.to) continue;
    const fromMod = fileToModule.get(edge.from);
    const toMod = fileToModule.get(edge.to);
    if (fromMod === undefined || toMod === undefined || fromMod === toMod) continue;
    dependsSets[fromMod]!.add(toMod);
    dependedSets[toMod]!.add(fromMod);
  }

  const modules: SourceOverviewModule[] = orderedKeys.map((key, id) => {
    const memberFiles = buckets.get(key)!.toSorted();
    let totalLines = 0;
    let symbolCount = 0;
    const symbolNames = new Set<string>();
    for (const file of memberFiles) {
      totalLines += files[file] ?? 0;
      const decls = declarations[file] ?? [];
      symbolCount += decls.length;
      for (const decl of decls) symbolNames.add(decl.name);
    }
    return {
      id,
      files: memberFiles,
      symbolCount,
      symbols: [...symbolNames].sort(),
      totalLines,
      dependsOn: [...dependsSets[id]!].sort((a, b) => a - b),
      dependedOnBy: [...dependedSets[id]!].sort((a, b) => a - b),
    };
  });
  const cycles = findStronglyConnectedCycles(modules.map(module => module.dependsOn));
  return { modules, cycles };
}

function extractLoreGraph(
  lore: LoreIndex,
  options: {
    readonly files?: readonly string[];
    readonly digests?: ReadonlyMap<string, string>;
    readonly entryPoints: readonly string[];
    readonly lines: ReadonlyMap<string, number> | null;
  },
): {
  readonly overview: SourceOverview;
  readonly structure: string;
  readonly unitIds: Set<string>;
  readonly totalSymbols: number;
} {
  const rootDir = lore.status().rootDir;
  const targetFiles = options.files ? [...options.files] : collectFileList(lore);
  const targetFileSet = new Set(targetFiles);
  const files: Record<string, number> = {};
  const declarations: Record<string, SourceOverviewDeclaration[]> = {};
  const edges: LoreEdge[] = [];
  const unitIds = new Set<string>();
  const structure = createHash('sha256');
  let totalSymbols = 0;

  for (const file of targetFiles) {
    let inspection: ReturnType<LoreIndex['inspectFile']>;
    try {
      inspection = lore.inspectFile(file);
    } catch (error) {
      if (error instanceof FileNotFoundError) {
        if (options.digests) throw new LoreSnapshotMismatchError(file);
        continue;
      }
      throw error;
    }
    if (options.digests && inspection.file.hash !== options.digests.get(file)) {
      throw new LoreSnapshotMismatchError(file);
    }
    if (inspection.file.unitId) unitIds.add(inspection.file.unitId);

    const symbols = inspection.symbols
      .map(s => ({
        ...s,
        signature: s.signature?.replaceAll(`${rootDir}${sep}`, '').replaceAll(`${rootDir}/`, '') ?? null,
      }))
      .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine || a.name.localeCompare(b.name));
    totalSymbols += symbols.length;

    files[file] = options.lines?.get(file) ?? inspection.file.lineCount;
    declarations[file] = symbols.filter(s => !s.parentId).map(s => {
      const startLine = Math.max(1, s.startLine);
      const endLine = Math.max(startLine, s.endLine);
      return {
        id: symbolId(file, { kind: s.kind, name: s.name, signature: s.signature, startLine }),
        name: s.name,
        kind: s.kind,
        signature: s.signature,
        startLine,
        endLine,
      };
    });

    const rawEdges = collectFileEdges(lore, file, symbols);
    const mappedEdges = rawEdges.map(edge => ({
      kind: edge.kind,
      line: edge.line !== null && edge.line >= 1 ? edge.line : 1,
      caller: edge.sourceName,
      name: edge.targetName,
      to: edge.targetFile && targetFileSet.has(edge.targetFile) ? edge.targetFile : null,
    }));
    structure.update(JSON.stringify([
      file,
      symbols.map(s => [s.startLine, s.endLine, s.kind, s.name]),
      mappedEdges,
    ]));
    for (const edge of mappedEdges) {
      if (edge.to !== file) edges.push({ from: file, ...edge });
    }
  }

  const orderedFiles = Object.keys(files).sort();
  const { modules, cycles } = buildModuleGraph(orderedFiles, files, declarations, edges);
  const overview = sourceOverviewSchema.parse({
    files,
    entryPoints: [...options.entryPoints],
    declarations,
    modules,
    cycles,
    ...dependencyOverview(edges),
  });
  return { overview, structure: structure.digest('hex'), unitIds, totalSymbols };
}

export function readLoreOverview(dbPath: string, entryPoints: readonly string[] = []): SourceOverview | null {
  if (!existsSync(dbPath)) return null;
  const lore = openLore(dbPath);
  try {
    if (!lore.status().rootDir) {
      throw new Error(`Lore database missing recorded root_dir: ${dbPath}`);
    }
    return extractLoreGraph(lore, { entryPoints, lines: null }).overview;
  } finally {
    lore.close();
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
    const command = indexer.effective[lang]?.command;
    if (!command) throw new Error(`No SCIP indexer for ${lang}`);
    if (!skipIndex && !resolveExecutable(command)) {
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

  let graph: ReturnType<typeof extractLoreGraph> | null = null;
  try {
    const lore = openLore(dbPath);
    try {
      if (lore.status().rootDir) {
        const loaded = extractLoreGraph(lore, {
          files: selected.files,
          digests: new Map(Object.entries(parsedManifest.inputs)),
          entryPoints: spec.source.entryPoints,
          lines: new Map(Object.entries(parsedManifest.lines)),
        });
        if (loaded.structure === parsedManifest.structure) graph = loaded;
      }
    } finally {
      lore.close();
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
    await makeWritableRecursive(run);
    await rm(run, { recursive: true, force: true });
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
    const indexResult = await withIndexerEnvironment(indexer.environment, signal, () => indexCodebase({
      rootDir,
      dbPath: staging,
      runIndexers: true,
      indexers: indexer.overrides.length ? indexer.overrides : undefined,
      exclude: selected.excludeGlobs,
      respectGitignore: false,
      ...(indexer.timeoutMs !== undefined ? { timeoutMs: indexer.timeoutMs } : {}),
      signal,
    }));
    signal.throwIfAborted();
    const lore = openLore(staging);
    let graph: ReturnType<typeof extractLoreGraph>;
    try {
      graph = extractLoreGraph(lore, {
        files,
        digests,
        entryPoints: spec.source.entryPoints,
        lines,
      });
    } finally {
      lore.close();
    }
    const failedUnits = indexResult.units.filter(unit => graph.unitIds.has(unit.id) && unit.status !== 'indexed');
    if (failedUnits.length) {
      const detail = failedUnits
        .map(unit => `${unit.id} (${unit.status}${unit.error ? `: ${unit.error}` : ''})`)
        .join('; ');
      throw new Error(`Lore SCIP indexing failed for units: ${detail}`);
    }
    if (graph.totalSymbols < 1) {
      throw new Error('Lore SCIP indexing produced zero symbols for selected source files');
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
    await promoteLoreDatabase(staging, dbPath);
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
