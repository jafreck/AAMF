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
import { makeWritableRecursive, preservesPosixMode } from '../platform.ts';
import { deliverables } from './assets.ts';
import { indexerConfiguration } from './indexers.ts';
import { validate, validateUnitTasks, type Evidence, type ValidateOptions } from './plan.ts';
import { nativeDatabase, projectInputs } from './project.ts';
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
const UNIT_DECLARATION_BYTE_BUDGET = 32 * 1024;
const MAX_UNIT_BOUNDARY_EDGES = 200;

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
  hash.update(JSON.stringify(graph.edges));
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

async function resolveAssetFiles(
  rootDir: string,
  assets: Spec['source']['assets'],
  skipGlobs: readonly string[],
): Promise<string[]> {
  if (!assets.length) return [];
  const resolved = new Set<string>();
  const globAssets: string[] = [];
  for (const asset of assets) {
    if (isGlobPath(asset.path)) {
      globAssets.push(asset.path);
    } else {
      await regular(rootDir, asset.path);
      resolved.add(asset.path);
    }
  }
  if (globAssets.length) {
    const candidates: string[] = [];
    async function walk(dir: string) {
      const entries = await readdir(join(rootDir, dir), { withFileTypes: true });
      for (const entry of entries) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (ignoredSourceDirs.has(entry.name)) continue;
          if (skipGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
          await walk(rel);
          continue;
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        if (skipGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
        candidates.push(rel);
      }
    }
    await walk('');
    candidates.sort();
    for (const pattern of globAssets) {
      const matched = candidates.filter(file => matchesGlob(file, pattern));
      if (!matched.length) throw new Error(`Asset glob matched no files: ${pattern}`);
      for (const file of matched) {
        await regular(rootDir, file);
        resolved.add(file);
      }
    }
  }
  return [...resolved].sort();
}

async function selection(spec: Spec, skipIndex: boolean) {
  const { source } = spec;
  const rootDir = await realpath(source.path);
  const excludeGlobs = [...source.exclude, ...source.indexing.exclude];
  const mirrorExclude = [...source.indexing.exclude];
  const nestedSkips: string[] = [];
  for (const dir of [spec.stateDir, spec.target.path]) {
    const resolvedDir = absolute(process.cwd(), dir);
    const nested = relative(rootDir, resolvedDir).split(sep).join('/');
    if (path.safeParse(nested).success) {
      excludeGlobs.push(nested, `${nested}/**`);
      mirrorExclude.push(nested, `${nested}/**`);
      nestedSkips.push(nested, `${nested}/**`);
    }
  }
  const assetFiles = await resolveAssetFiles(rootDir, source.assets, nestedSkips);
  deliverables(spec, assetFiles);
  for (const file of assetFiles) excludeGlobs.push(file.replace(/[\\*?[\]{}()!+@]/g, '\\$&'));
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
    assetFiles,
    languages,
    indexers: [...commands],
    mirrorExclude,
    indexerArgs: Object.fromEntries(languages.map(lang => [lang, indexer.effective[lang]!.args])),
    explicitIndexing: Object.keys(spec.source.indexing.indexers).length > 0,
  };
}

export async function probeSource(spec: Spec, skipIndex = false) {
  const { files, indexers, rootDir, languages, indexerArgs } = await selection(spec, skipIndex);
  nativeDatabase(spec, rootDir, languages, files, indexerArgs);
  for (const file of files) await regular(rootDir, file);
  return { files, indexers };
}

async function capture(
  selected: Awaited<ReturnType<typeof selection>>,
  root: string,
  dirs: Set<string>,
  signal: AbortSignal,
) {
  const { rootDir, files, assetFiles } = selected;
  const digests = new Map<string, string>();
  const lines = new Map<string, number>();
  const executable: string[] = [];
  const code = new Set(files);
  const inputs = new Set([...files, ...assetFiles]);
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

  async function releaseAll(): Promise<void> {
    try {
      if (loreHandle) {
        loreHandle.close();
        loreHandle = null;
      }
      cachedRootDir = null;
      cachedFileGraph = null;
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
        for (const edge of loadFileGraph()) {
          const inSrc = requestedSet.has(edge.sourceFile);
          const inTgt = requestedSet.has(edge.targetFile);
          if (inSrc && inTgt) internalEdges.push(edge);
          else if (inSrc || inTgt) boundaryEdges.push(edge);
        }
        boundaryEdges.sort(
          (a, b) => b.weight - a.weight || compareText(a.sourceFile, b.sourceFile) || compareText(a.targetFile, b.targetFile),
        );
      }

      const maxDeclBytes = options?.maxDeclarationBytes ?? UNIT_DECLARATION_BYTE_BUDGET;
      let declBytes = 0;
      const rootDir = loadRootDir();
      const fileNodes: UnitGraphFile[] = [];

      for (const file of orderedFiles) {
        const rawRanges = rangesByFile.get(file);
        const fileRanges = rawRanges?.map(r => ({ start: r.start, end: r.end }));
        const lineCount = lines.get(file) ?? 0;
        let declarations: UnitDeclaration[] | undefined;
        if (maxDeclBytes > 0 && (!Number.isFinite(maxDeclBytes) || maxDeclBytes - declBytes >= 2)) {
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
            limit: null,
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
      if (lore.status().rootDir) {
        const digestInfo = loreStructuralDigest(
          lore,
          selected.files,
          new Map(Object.entries(parsedManifest.inputs)),
        );
        verified = digestInfo.structure === parsedManifest.structure;
      }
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
    const { lines, digests, executable } = await capture(selected, root, dirs, signal);
    if (canonical(Object.fromEntries(digests)) !== canonical(parsedManifest.inputs)) {
      await release();
      return null;
    }
    for (const dir of dirs) await chmod(dir, 0o500);
    return createSourceSnapshot({
      root,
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
    const { lines, digests, executable } = await capture(selected, root, dirs, signal);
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
      await makeWritableRecursive(indexRoot);
      await rm(indexRoot, { recursive: true, force: true });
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
      throw new Error('Source identity changed');
    }
    await promoteLoreDatabase(staging, dbPath);
    for (const dir of dirs) await chmod(dir, 0o500);
    return createSourceSnapshot({
      root,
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
    await release();
    throw error;
  }
}
