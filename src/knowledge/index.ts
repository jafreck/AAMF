import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCodebaseSummary, createLore, getFileByPath, getLoreMeta, listResolvedEdges, listSymbols, listTypeRefs,
  LoreSchemaCompatibilityError, openDb, openReadOnly, readRecordedIndexRoot, resolveScipExecutablePath, setLoreMeta,
  walkFiles, type FileRow, type WalkerConfig,
} from '@jafreck/lore';
import { z } from 'zod';
import { path, sourceOverview as sourceOverviewSchema, type Plan, type PlanPatch, type Source, type SourceOverview,
  type SourceOverviewDeclaration, type SourceRetrieval } from '../contracts.ts';
import { sourcePacks } from '../languages/index.ts';
import { makeWritableRecursive, nullDevice, preservesPosixMode } from '../platform.ts';
import { applicableProfiles, canonical, type Spec } from '../spec.ts';
import { mergePlanPatch, seamId, symbolId, validate, type Evidence } from './plan.ts';
import { indexerConfiguration } from './indexers.ts';
import { nativeDatabase, projectInputs } from './project.ts';
import { assignedSnippets } from './snippets.ts';

interface Snapshot extends Evidence {
  manifest: string;
  digests: Map<string, string>;
  executable: Set<string>;
  retrieval: SourceRetrieval;
  release(): Promise<void>;
}
const snapshots = new WeakMap<Source, Snapshot>();
const released = new WeakSet<Source>();
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const loreCli = join(dirname(fileURLToPath(import.meta.resolve('@jafreck/lore'))), 'cli.js');
const lorePackage = dirname(dirname(loreCli));
const loreModules = dirname(dirname(lorePackage));

const loreMetaKeys = {
  entryPoints: 'aamf:entryPoints',
  maxLinesPerModule: 'aamf:maxLinesPerModule',
  lines: 'aamf:lines',
} as const;

export function lorePathForRun(runDbFile: string) {
  return join(dirname(runDbFile), 'lore.db');
}

async function promoteLoreDatabase(
  staging: string,
  target: string,
  meta: { entryPoints: readonly string[]; maxLinesPerModule: number; lines: Record<string, number> },
) {
  const writer = openDb(staging);
  try {
    setLoreMeta(writer, loreMetaKeys.entryPoints, JSON.stringify(meta.entryPoints));
    setLoreMeta(writer, loreMetaKeys.maxLinesPerModule, String(meta.maxLinesPerModule));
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

const entryPointsSchema = z.array(z.string());
const lineCountsSchema = z.record(z.string(), z.int().nonnegative());

export function readLoreOverview(dbPath: string): SourceOverview | null {
  if (!existsSync(dbPath)) return null;
  const db = openReadOnly(dbPath);
  try {
    const rootDir = readRecordedIndexRoot(db);
    if (!rootDir) throw new Error(`Lore database missing recorded root_dir: ${dbPath}`);
    const entryPointsRaw = getLoreMeta(db, loreMetaKeys.entryPoints);
    const entryPoints = entryPointsRaw === undefined ? [] : entryPointsSchema.parse(JSON.parse(entryPointsRaw));
    const linesRaw = getLoreMeta(db, loreMetaKeys.lines);
    const storedLines = linesRaw === undefined ? null : lineCountsSchema.parse(JSON.parse(linesRaw));
    const maxLinesRaw = getLoreMeta(db, loreMetaKeys.maxLinesPerModule);
    const maxLines = maxLinesRaw !== undefined ? Number(maxLinesRaw) : undefined;
    const summary = buildCodebaseSummary(db, maxLines && Number.isFinite(maxLines) && maxLines > 0
      ? { maxLinesPerModule: maxLines } : undefined);
    const files: Record<string, number> = {};
    const declarations: Record<string, SourceOverviewDeclaration[]> = {};
    const edges: Evidence['edges'] = [];
    for (const fullPath of Object.keys(summary.fileMetrics).sort()) {
      const row = getFileByPath(db, fullPath);
      if (!row) continue;
      const file = local(rootDir, fullPath);
      const { symbols, calls, types } = references(db, rootDir, row);
      files[file] = storedLines?.[file] ?? summary.fileMetrics[fullPath]?.lines ?? 0;
      declarations[file] = symbols.filter(s => !s.parent_symbol_id).map(s => ({
        id: symbolId(file, { kind: s.kind, name: s.name, signature: s.signature, startLine: s.start_line }),
        name: s.name, kind: s.kind, signature: s.signature, startLine: s.start_line, endLine: s.end_line,
      }));
      for (const edge of [...calls, ...types]) {
        if (edge.to !== file) edges.push({ from: file, ...edge });
      }
    }
    return sourceOverviewSchema.parse({
      files,
      entryPoints,
      declarations,
      modules: summary.modules.map(module => ({ ...module, files: module.files.map(file => local(rootDir, file)) })),
      cycles: summary.cyclicGroups,
      ...dependencyOverview(edges),
    });
  } finally {
    db.close();
  }
}

export function validatePlan(spec: Spec, source: Source, plan: Plan): Plan {
  if (released.has(source)) throw new Error('Source snapshot released');
  return validate(spec, source, plan, snapshots.get(source));
}

export function applyPlanPatch(spec: Spec, source: Source, current: Plan, patch: PlanPatch): Plan {
  return validatePlan(spec, source, mergePlanPatch(current, patch));
}

export function sourceManifest(source: Source) {
  return snapshots.get(source)?.manifest;
}

export function sourceRetrieval(source: Source) {
  return snapshots.get(source)?.retrieval;
}

export async function releaseSource(source: Source): Promise<void> {
  const snapshot = snapshots.get(source);
  if (!snapshot) return;
  await snapshot.release();
  released.add(source);
  snapshots.delete(source);
}

function local(root: string, file: string): string {
  return path.parse(relative(root, file).split(sep).join('/'));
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
  for (const dir of [spec.pipeline.stateDir, spec.target.outputPath]) {
    const nested = relative(rootDir, resolve(dir)).split(sep).join('/');
    if (path.safeParse(nested).success) {
      excludeGlobs.push(`${nested}/**`);
      projectExclude.push(`${nested}/**`);
    }
  }
  for (const asset of source.assets) excludeGlobs.push(asset.path.replace(/[\\*?[\]{}()!+@]/g, '\\$&'));
  const packs = sourcePacks(spec);
  for (const pack of packs) if (!pack.indexing.scip) throw new Error(`No SCIP indexer for ${pack.id}`);
  for (const language of Object.keys(spec.source.indexers)) {
    if (!packs.some(pack => pack.id === language)) throw new Error(`Unknown SCIP indexer language: ${language}`);
  }
  const indexer = indexerConfiguration(spec);
  const walker: WalkerConfig = {
    rootDir, branch: source.branch, includeGlobs: source.include, excludeGlobs,
    extensions: [...new Set(packs.flatMap(pack => pack.extensions))],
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
  for (const id of languages) {
    const command = indexer.effective[id]?.command;
    if (!command) throw new Error(`No SCIP indexer for ${id}`);
    if (!skipIndex && !resolveScipExecutablePath(command)) throw new Error(`Missing SCIP indexer for ${id}: ${command}`);
    commands.add(command);
  }
  return {
    walker, files, languages, indexers: [...commands], packs: packs.map(pack => pack.id), projectExclude,
    indexerArgs: Object.fromEntries(languages.map(id => [id, indexer.effective[id].args])),
    explicitIndexing: Object.keys(spec.source.indexers).length > 0,
  };
}

export async function probeSource(spec: Spec, skipIndex = false) {
  const { files, indexers, walker, languages, indexerArgs } = await selection(spec, skipIndex);
  nativeDatabase(walker.rootDir, languages, files, indexerArgs);
  for (const file of files) await regular(walker.rootDir, file);
  return { files, indexers };
}

async function capture(
  spec: Spec, selected: Awaited<ReturnType<typeof selection>>, root: string, dirs: Set<string>, signal: AbortSignal,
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
    digests.set(file, digest(bytes));
    if (code.has(file)) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      lines.set(file, text.split('\n').length - Number(text.endsWith('\n')));
    }
  }
  async function verify() {
    if (JSON.stringify(await selection(spec, false)) !== JSON.stringify(selected)) {
      throw new Error('Lore source selection changed during indexing');
    }
    const modes = new Set(executable);
    for (const [file, hash] of digests) {
      const current = await regular(walker.rootDir, file);
      if (current.executable !== modes.has(file) || digest(await readFile(current.input, { signal })) !== hash) {
        throw new Error(`Source changed during SCIP indexing: ${file}`);
      }
    }
  }
  return { lines, digests, executable, verify };
}

export async function readBoundFile(source: Source, file: string, signal: AbortSignal) {
  const saved = snapshots.get(source);
  const hash = saved?.digests.get(file);
  if (!saved || !hash) throw new Error(`File not in source manifest: ${file}`);
  const { input, executable } = await regular(source.root, file);
  const bytes = await readFile(input, { signal });
  if (digest(bytes) !== hash || executable !== saved.executable.has(file)) throw new Error(`Source snapshot changed: ${file}`);
  return { bytes, executable };
}

function declarationsFor(db: ReturnType<typeof openReadOnly>, row: FileRow) {
  return listSymbols(db, { pathPrefix: row.path, limit: null }).filter(s => s.file_id === row.id);
}

function references(db: ReturnType<typeof openReadOnly>, rootDir: string, row: FileRow) {
  const symbols = declarationsFor(db, row)
    .map(s => ({ ...s, signature: s.signature?.replaceAll(`${rootDir}${sep}`, '').replaceAll(`${rootDir}/`, '') ?? null }))
    .sort((a, b) => a.start_line - b.start_line || b.end_line - a.end_line);
  const options = { fileId: row.id, limit: -1 };
  const calls = listResolvedEdges(db, options).map(e => ({
    kind: 'call', line: e.call_line, caller: e.caller_name, name: e.callee_name,
    to: e.callee_file_path && local(rootDir, e.callee_file_path),
  }));
  const types = listTypeRefs(db, options).map(e => ({
    kind: 'type', line: e.ref_line, caller: e.symbol_name, name: e.type_name,
    to: e.type_file_path && local(rootDir, e.type_file_path),
  }));
  return { symbols, calls, types };
}

function dependencyOverview(edges: Evidence['edges']) {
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
    seams: [...seams.values()].sort((a, b) => order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0),
    unresolved: [...unresolved].map(([file, refs]) => [file, refs.length]),
  };
}

let environmentLock = Promise.resolve();

async function withIndexerEnvironment<T>(
  environment: Record<string, string>, signal: AbortSignal, run: () => Promise<T>,
): Promise<T> {
  if (!Object.keys(environment).length) {
    signal.throwIfAborted();
    return run();
  }
  const priorLock = environmentLock;
  let release = () => {};
  environmentLock = new Promise<void>(resolve => { release = resolve; });
  await priorLock;
  try {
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
    release();
  }
}

export async function cleanupOrphans(stateDir: string) {
  const root = resolve(stateDir);
  const entries = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of entries) {
    if (!name.startsWith('source-') && !name.startsWith('aamf-input-')) continue;
    const target = join(root, name);
    await makeWritableRecursive(target);
    await rm(target, { recursive: true, force: true });
  }
}

const manifestSchema = z.strictObject({
  selected: z.strictObject({
    walker: z.strictObject({
      rootDir: z.string(),
      branch: z.string().optional(),
      includeGlobs: z.array(z.string()),
      excludeGlobs: z.array(z.string()),
      extensions: z.array(z.string()),
    }),
    files: z.array(z.string()),
    languages: z.array(z.string()),
    indexers: z.array(z.string()),
    packs: z.array(z.string()),
    projectExclude: z.array(z.string()),
    indexerArgs: z.record(z.string(), z.array(z.string())),
    explicitIndexing: z.boolean(),
  }),
  inputs: z.record(z.string(), z.string()),
  lines: z.record(z.string(), z.int().nonnegative()),
  executable: z.array(z.string()),
  entryPoints: z.array(z.string()),
  assets: z.array(z.strictObject({
    path: z.string(),
    kind: z.string().optional(),
    role: z.string().optional(),
    targetPath: z.string().optional(),
  })),
  buildProfiles: z.array(z.strictObject({
    name: z.string(),
    platform: z.string().optional(),
    defines: z.array(z.string()).optional(),
  })),
  profiles: z.array(z.string()),
  index: z.unknown(),
  project: z.record(z.string(), z.string()),
  structure: z.string(),
});

function specManifestFields(spec: Spec) {
  const profiles = applicableProfiles(spec);
  const { entryPoints, assets, buildProfiles } = spec.source;
  return {
    entryPoints,
    assets: assets.map(({ path, kind, role, targetPath }) => ({ path, kind, role, targetPath })),
    buildProfiles: buildProfiles.map(({ name, platform, defines }) => ({ name, platform, defines })),
    profiles: profiles.map(profile => profile.name),
  };
}

function createLoreSession(
  dbPath: string,
  walker: WalkerConfig,
  rootDir: string,
  languages: string[],
  files: string[],
  indexer: ReturnType<typeof indexerConfiguration>,
) {
  return createLore({
    dbPath,
    workspace: { ...walker, rootDir, scipScope: { languages } },
    execution: { allowSubprocessExecution: true, allowCustomIndexerCommands: Object.keys(indexer.overrides).length > 0 },
    indexing: {
      lsp: false, embeddings: false, history: false,
      scip: {
        enabled: true, indexDir: null, indexers: indexer.overrides,
        ...(indexer.timeoutMs !== undefined ? { timeoutMs: indexer.timeoutMs } : {}),
      },
      validation: { profile: 'migration-grade', thresholds: { minFiles: files.length, minSymbols: 1 } },
    },
  });
}

function readIndexEvidence(
  db: ReturnType<typeof openReadOnly>,
  rootDir: string,
  files: string[],
  digests: Map<string, string>,
  maxLinesPerModule: number,
  createError: (message: string) => Error = message => new Error(message),
) {
  const declarations: Evidence['declarations'] = new Map();
  const edges: Evidence['edges'] = [];
  const structure = createHash('sha256');
  for (const file of files) {
    const row = getFileByPath(db, join(rootDir, file));
    if (!row || row.last_hash !== digests.get(file)) throw createError(`Lore snapshot mismatch: ${file}`);
    const { symbols, calls, types } = references(db, rootDir, row);
    if (!symbols.length) throw createError(`Missing SCIP declarations: ${file}`);
    declarations.set(file, symbols.filter(s => !s.parent_symbol_id).map(s => ({
      id: symbolId(file, { kind: s.kind, name: s.name, signature: s.signature, startLine: s.start_line }),
      name: s.name, kind: s.kind, signature: s.signature, startLine: s.start_line, endLine: s.end_line,
    })));
    structure.update(JSON.stringify([file, symbols.map(s => [s.start_line, s.end_line, s.kind, s.name, s.signature]), calls, types]));
    for (const edge of [...calls, ...types]) {
      if (edge.to !== file) edges.push({ from: file, ...edge });
    }
  }
  const summary = buildCodebaseSummary(db, { maxLinesPerModule });
  if (summary.totalFiles !== files.length) throw createError('Lore source selection changed during indexing');
  return {
    declarations,
    edges,
    structure: structure.digest('hex'),
    modules: summary.modules.map(module => ({ ...module, files: module.files.map(file => local(rootDir, file)) })),
    cycles: summary.cyclicGroups,
  };
}

function buildOverview(
  spec: Spec,
  lines: Map<string, number>,
  evidence: Pick<ReturnType<typeof readIndexEvidence>, 'declarations' | 'edges' | 'modules' | 'cycles'>,
) {
  const lineCounts = Object.fromEntries(lines);
  const { entryPoints, assets } = spec.source;
  const profiles = applicableProfiles(spec);
  const graph = {
    files: lineCounts,
    entryPoints,
    declarations: Object.fromEntries(evidence.declarations),
    modules: evidence.modules,
    cycles: evidence.cycles,
    ...dependencyOverview(evidence.edges),
  };
  sourceOverviewSchema.parse(graph);
  return { lineCounts, overview: JSON.stringify({ ...graph, assets, profiles }) };
}

function createSourceSnapshot(params: {
  root: string;
  files: string[];
  manifest: string;
  fingerprint: string;
  overview: string;
  lines: Map<string, number>;
  declarations: Evidence['declarations'];
  edges: Evidence['edges'];
  digests: Map<string, string>;
  executable: string[];
  dbPath: string;
  release: () => Promise<void>;
  isActive: () => boolean;
  signal: AbortSignal;
}): Source {
  const { root, files, manifest, fingerprint, overview, lines, declarations, edges, digests, executable, dbPath,
    release, isActive, signal } = params;
  const snapshot: Source = {
    root, files: Object.freeze(files), fingerprint, overview,
    async context(requested, ranges) {
      if (!isActive()) throw new Error('Source snapshot released');
      return assignedSnippets(requested, ranges, lines, async file => {
        signal.throwIfAborted();
        return (await readBoundFile(snapshot, file, signal)).bytes.toString('utf8');
      });
    },
  };
  snapshots.set(snapshot, {
    lines, declarations, edges, release, digests, manifest, executable: new Set(executable),
    retrieval: {
      command: process.execPath,
      args: [loreCli, 'mcp', '--db', dbPath, '--log-level', 'silent', '--log-file', nullDevice()],
      readable: [dbPath, loreModules],
    },
  });
  return Object.freeze(snapshot);
}

class BoundLoreMismatch extends Error {}

const sqliteFallbackCodes = new Set([
  'SQLITE_CORRUPT',
  'SQLITE_CORRUPT_VTAB',
  'SQLITE_NOTADB',
  'SQLITE_ERROR',
  'SQLITE_FORMAT',
  'SQLITE_RANGE',
  'SQLITE_SCHEMA',
  'SQLITE_MISMATCH',
]);

function isRecoverableLoreError(error: unknown) {
  if (error instanceof BoundLoreMismatch || error instanceof LoreSchemaCompatibilityError) return true;
  if (!(error instanceof Error)) return false;
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'string' && sqliteFallbackCodes.has(code);
}

function tryLoadBoundEvidence(
  dbPath: string,
  files: string[],
  digests: Map<string, string>,
  maxLinesPerModule: number,
  expectedStructure: string,
) {
  try {
    const db = openReadOnly(dbPath);
    try {
      if (db.pragma('quick_check(1)', { simple: true }) !== 'ok') return null;
      const recordedRoot = readRecordedIndexRoot(db);
      if (!recordedRoot) return null;
      const evidence = readIndexEvidence(
        db, recordedRoot, files, digests, maxLinesPerModule, message => new BoundLoreMismatch(message),
      );
      if (evidence.structure !== expectedStructure) return null;
      return evidence;
    } finally {
      db.close();
    }
  } catch (error) {
    if (!isRecoverableLoreError(error)) throw error;
    return null;
  }
}

export async function reuseSource(
  spec: Spec,
  binding: { fingerprint: string; manifest: string },
  signal: AbortSignal,
): Promise<Source | null> {
  signal.throwIfAborted();
  if (digest(binding.manifest) !== binding.fingerprint) throw new Error('Invalid source manifest');
  const state = resolve(spec.pipeline.stateDir);
  const dbPath = join(state, 'lore.db');
  if (!existsSync(dbPath)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(binding.manifest);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) return null;
  const saved = parsed.data;
  if (canonical(specManifestFields(spec)) !== canonical({
    entryPoints: saved.entryPoints,
    assets: saved.assets,
    buildProfiles: saved.buildProfiles,
    profiles: saved.profiles,
  })) {
    throw new Error('Source identity changed');
  }
  const selected = await selection(spec, true);
  const { walker, files, languages } = selected;
  if (canonical({ ...selected, walker: { ...walker, rootDir: '.' } }) !== canonical(saved.selected)) {
    throw new Error('Source identity changed');
  }
  const inputs = await projectInputs(walker.rootDir, files, languages, signal, undefined,
    selected.projectExclude, { indexerArgs: selected.indexerArgs, explicitIndexing: selected.explicitIndexing });
  if (canonical(inputs) !== canonical(saved.project)) {
    throw new Error('Source identity changed');
  }
  const indexer = indexerConfiguration(spec);
  const lore = createLoreSession(dbPath, walker, walker.rootDir, languages, files, indexer);
  const config = await withIndexerEnvironment(indexer.environment, signal, async () => {
    try {
      return await lore.index.resolveConfiguration();
    } finally {
      await lore.close();
    }
  });
  if (canonical(config) !== canonical(saved.index)) {
    throw new Error('Source identity changed');
  }
  signal.throwIfAborted();
  const evidence = tryLoadBoundEvidence(
    dbPath, files, new Map(Object.entries(saved.inputs)), spec.pipeline.maxLinesPerTask, saved.structure,
  );
  if (!evidence) return null;
  const run = join(state, `source-${randomUUID()}`);
  const root = join(run, 'snapshot');
  const dirs = new Set([root]);
  let active = true;
  async function release() {
    active = false;
    await makeWritableRecursive(run);
    await rm(run, { recursive: true, force: true });
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    const { lines, digests, executable } = await capture(spec, selected, root, dirs, signal);
    if (canonical(Object.fromEntries(digests)) !== canonical(saved.inputs)
      || canonical(Object.fromEntries(lines)) !== canonical(saved.lines)
      || canonical(executable) !== canonical(saved.executable)) {
      throw new Error('Source identity changed');
    }
    const { overview } = buildOverview(spec, lines, evidence);
    for (const dir of dirs) await chmod(dir, 0o500);
    signal.throwIfAborted();
    return createSourceSnapshot({
      root, files, manifest: binding.manifest, fingerprint: binding.fingerprint, overview,
      lines, declarations: evidence.declarations, edges: evidence.edges, digests, executable, dbPath,
      release, isActive: () => active, signal,
    });
  } catch (error) {
    await release();
    throw error;
  }
}

export async function indexSource(spec: Spec, signal: AbortSignal): Promise<Source> {
  signal.throwIfAborted();
  const state = resolve(spec.pipeline.stateDir);
  await mkdir(state, { recursive: true, mode: 0o700 });
  const selected = await selection(spec, false);
  const { walker, files, languages } = selected;
  const run = join(state, `source-${randomUUID()}`);
  const root = join(run, 'snapshot');
  const rootDir = join(run, 'project');
  const staging = join(run, 'lore.db');
  const dbPath = join(state, 'lore.db');
  const dirs = new Set([root]);
  let database: ReturnType<typeof openReadOnly> | undefined;
  let active = true;
  async function release() {
    active = false;
    database?.close();
    database = undefined;
    await makeWritableRecursive(run);
    await rm(run, { recursive: true, force: true });
  }

  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    const { lines, digests, executable, verify } = await capture(spec, selected, root, dirs, signal);
    const indexer = indexerConfiguration(spec);
    const inputs = await projectInputs(walker.rootDir, files, languages, signal,
      { root: rootDir, snapshot: root }, selected.projectExclude,
      { indexerArgs: selected.indexerArgs, explicitIndexing: selected.explicitIndexing });
    const lore = createLoreSession(staging, walker, rootDir, languages, files, indexer);
    const config = await withIndexerEnvironment(indexer.environment, signal, async () => {
      try {
        const resolved = await lore.index.resolveConfiguration();
        if (resolved.scip?.indexDir) throw new Error('Precomputed SCIP is not an executed source index');
        await lore.index.build({ signal });
        return resolved;
      } finally {
        await lore.close();
      }
    });
    signal.throwIfAborted();
    await verify();
    if (canonical(inputs) !== canonical(await projectInputs(walker.rootDir, files, languages, signal, undefined,
      selected.projectExclude, { indexerArgs: selected.indexerArgs, explicitIndexing: selected.explicitIndexing }))) {
      throw new Error('SCIP project configuration changed during indexing');
    }
    const db = openReadOnly(staging);
    database = db;
    const evidence = readIndexEvidence(db, rootDir, files, digests, spec.pipeline.maxLinesPerTask);
    const manifest = canonical({
      selected: { ...selected, walker: { ...walker, rootDir: '.' } },
      inputs: Object.fromEntries(digests), lines: Object.fromEntries(lines), executable,
      ...specManifestFields(spec),
      index: config, project: inputs, structure: evidence.structure,
    });
    const { lineCounts, overview } = buildOverview(spec, lines, evidence);
    database.close();
    database = undefined;
    await promoteLoreDatabase(staging, dbPath, {
      entryPoints: spec.source.entryPoints, maxLinesPerModule: spec.pipeline.maxLinesPerTask, lines: lineCounts,
    });
    for (const dir of dirs) await chmod(dir, 0o500);
    signal.throwIfAborted();
    return createSourceSnapshot({
      root, files, manifest, fingerprint: digest(manifest), overview,
      lines, declarations: evidence.declarations, edges: evidence.edges, digests, executable, dbPath,
      release, isActive: () => active, signal,
    });
  } catch (error) {
    await release();
    throw error;
  }
}
