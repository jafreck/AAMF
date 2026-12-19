import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  buildCodebaseSummary, getFileByPath, IndexBuilder, listResolvedEdges, listSymbols, listTypeRefs,
  openReadOnly, resolveEffectiveScipSettings, resolveScipExecutablePath, walkFiles, type FileRow, type WalkerConfig,
} from '@jafreck/lore';
import { path, sourceRange, type Plan, type Source, type SourceRange } from '../contracts.ts';
import { sourcePacks } from '../languages/index.ts';
import { applicableProfiles, canonical, type Spec } from '../spec.ts';
import { validate, type Evidence } from './plan.ts';
import { nativeDatabase, projectInputs } from './project.ts';

interface Snapshot extends Evidence {
  manifest: string;
  digests: Map<string, string>;
  executable: Set<string>;
  release(): Promise<void>;
}
const snapshots = new WeakMap<Source, Snapshot>();
const released = new WeakSet<Source>();
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

export function validatePlan(spec: Spec, source: Source, plan: Plan): Plan {
  if (released.has(source)) throw new Error('Source snapshot released');
  return validate(spec, source, plan, snapshots.get(source));
}

export function sourceManifest(source: Source) {
  return snapshots.get(source)?.manifest;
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
  return { input, executable: Boolean(metadata.mode & 0o111) };
}

async function selection(spec: Spec, skipIndex: boolean) {
  const { source } = spec;
  const rootDir = await realpath(source.path);
  const excludeGlobs = [...source.exclude];
  for (const asset of source.assets) excludeGlobs.push(asset.path.replace(/[\\*?[\]{}()!+@]/g, '\\$&'));
  for (const dir of [spec.pipeline.stateDir, spec.target.outputPath]) {
    const nested = relative(rootDir, resolve(dir)).split(sep).join('/');
    if (path.safeParse(nested).success) excludeGlobs.push(`${nested}/**`);
  }
  const packs = sourcePacks(spec);
  for (const pack of packs) if (!pack.scip) throw new Error(`No SCIP indexer for ${pack.id}`);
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
  const { indexers } = resolveEffectiveScipSettings();
  const commands = new Set<string>();
  for (const id of languages) {
    const command = indexers[id]?.command;
    if (!command) throw new Error(`No SCIP indexer for ${id}`);
    if (!skipIndex && !resolveScipExecutablePath(command)) throw new Error(`Missing SCIP indexer for ${id}: ${command}`);
    commands.add(command);
  }
  return { walker, files, languages, indexers: [...commands], packs: packs.map(pack => pack.id) };
}

export async function probeSource(spec: Spec, skipIndex = false) {
  const { files, indexers, walker, languages } = await selection(spec, skipIndex);
  nativeDatabase(walker.rootDir, languages, files);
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

function references(db: ReturnType<typeof openReadOnly>, rootDir: string, row: FileRow) {
  const symbols = listSymbols(db, { pathPrefix: row.path, limit: null })
    .filter(s => s.file_id === row.id)
    .map(s => ({ ...s, signature: s.signature?.replaceAll(`${rootDir}/`, '') ?? null }))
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

type Signatures = Map<string, Map<string, Set<string>>>;

function dependencyOverview(edges: Evidence['edges']) {
  const seams = Map.groupBy(edges.filter(edge => edge.to), edge => edge.from);
  const unresolved = Map.groupBy(edges.filter(edge => !edge.to), edge => edge.from);
  return {
    seams: [...seams].map(([file, refs]) => [file, [...new Set(refs.flatMap(edge => edge.to ? [edge.to] : []))].sort()]),
    unresolved: [...unresolved].map(([file, refs]) => [file, refs.length]),
  };
}

function upstreamSignatures(signatures: Signatures, file: string, edges: Omit<Evidence['edges'][number], 'from'>[],
  inScope: (line: number) => boolean) {
  const selected = new Set<Set<string>>();
  const upstream: [string, string, string][] = [];
  for (const edge of edges) {
    if (!edge.to || edge.to === file || !inScope(edge.line)) continue;
    const matches = signatures.get(edge.to)?.get(edge.name);
    if (!matches || selected.has(matches)) continue;
    selected.add(matches);
    for (const signature of matches) upstream.push([edge.to, edge.name, signature]);
  }
  return upstream.length ? upstream : undefined;
}

function chunks(ranges: readonly SourceRange[], size: number) {
  const result: SourceRange[] = [];
  for (const range of ranges) {
    for (let start = range.start; start <= range.end; start += size) {
      result.push({ path: range.path, start, end: Math.min(range.end, start + size - 1) });
    }
  }
  return result;
}

function slice(text: string, ranges: readonly SourceRange[]) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  return ranges.map(({ start, end }) => lines.slice(start - 1, end).join('')).join('');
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
  const dbPath = join(run, 'lore.db');
  const dirs = new Set([root]);
  let database: ReturnType<typeof openReadOnly> | undefined;
  async function release() {
    database?.close();
    database = undefined;
    for (const dir of dirs) await chmod(dir, 0o700);
    await rm(run, { recursive: true, force: true });
  }

  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    const { lines, digests, executable, verify } = await capture(spec, selected, root, dirs, signal);
    const inputs = await projectInputs(walker.rootDir, files, languages, signal, { root: rootDir, snapshot: root });
    const builder = new IndexBuilder(dbPath, { ...walker, rootDir }, undefined, {
      signal, lsp: false, embeddings: false, history: false,
      scip: { enabled: true, indexDir: null }, execution: { allowSubprocessExecution: true },
      scipScope: { languages },
      validation: { profile: 'migration-grade', thresholds: { minFiles: files.length, minSymbols: 1 } },
    });
    const config = await builder.resolveConfiguration();
    if (config.scip?.indexDir) throw new Error('Precomputed SCIP is not an executed source index');
    await builder.build();
    signal.throwIfAborted();
    await verify();
    if (canonical(inputs) !== canonical(await projectInputs(walker.rootDir, files, languages, signal))) {
      throw new Error('SCIP project configuration changed during indexing');
    }
    const db = openReadOnly(dbPath);
    database = db;
    const rows = new Map<string, FileRow>();
    const declarations: Evidence['declarations'] = new Map();
    const edges: Evidence['edges'] = [];
    const signatures: Signatures = new Map();
    const structure = createHash('sha256');
    for (const file of files) {
      const row = getFileByPath(db, join(rootDir, file));
      if (!row || row.last_hash !== digests.get(file)) throw new Error(`Lore snapshot mismatch: ${file}`);
      rows.set(file, row);
      const { symbols, calls, types } = references(db, rootDir, row);
      if (!symbols.length) throw new Error(`Missing SCIP declarations: ${file}`);
      declarations.set(file, symbols.filter(s => !s.parent_symbol_id).map(s => s.start_line));
      const byName = Map.groupBy(symbols, symbol => symbol.name);
      signatures.set(file, new Map([...byName].map(([name, declarations]) =>
        [name, new Set(declarations.flatMap(symbol => symbol.signature ? [symbol.signature] : []))])));
      structure.update(JSON.stringify([file, symbols.map(s => [s.start_line, s.end_line, s.kind, s.name, s.signature]), calls, types]));
      for (const edge of [...calls, ...types]) {
        if (edge.to !== file) edges.push({ from: file, ...edge });
      }
    }
    const summary = buildCodebaseSummary(db, { maxLinesPerModule: spec.pipeline.maxLinesPerTask });
    if (summary.totalFiles !== files.length) throw new Error('Lore source selection changed during indexing');
    const profiles = applicableProfiles(spec);
    const { entryPoints, assets, buildProfiles } = spec.source;
    const manifest = canonical({
      // The run binding pins the absolute checkout; replay identifies the same project in a fresh root.
      selected: { ...selected, walker: { ...walker, rootDir: '.' } },
      inputs: Object.fromEntries(digests), lines: Object.fromEntries(lines), executable, entryPoints,
      assets: assets.map(({ path, kind, role, targetPath }) => ({ path, kind, role, targetPath })),
      buildProfiles: buildProfiles.map(({ name, platform, defines }) => ({ name, platform, defines })),
      profiles: profiles.map(profile => profile.name),
      index: config, project: inputs, structure: structure.digest('hex'),
    });
    const overview = JSON.stringify({
      files: Object.fromEntries(lines), assets, entryPoints, profiles, declarations: Object.fromEntries(declarations),
      modules: summary.modules.map(module => ({ ...module, files: module.files.map(file => local(rootDir, file)) })),
      cycles: summary.cyclicGroups, ...dependencyOverview(edges),
    });
    for (const dir of dirs) await chmod(dir, 0o500);
    signal.throwIfAborted();
    const snapshot: Source = {
      root, files: Object.freeze(files), fingerprint: digest(manifest), overview,
      async context(requested, ranges) {
        if (!database) throw new Error('Source snapshot released');
        let budget = spec.pipeline.assignedSourceInlineBytes;
        const context = [];
        const paths = new Set(requested);
        for (const range of ranges ?? []) {
          sourceRange.parse(range);
          if (!paths.has(range.path) || range.end > (lines.get(range.path) ?? 0)) {
            throw new Error(`Range outside assigned source: ${range.path}`);
          }
        }
        for (const file of paths) {
          signal.throwIfAborted();
          const row = rows.get(file);
          if (!row) throw new Error(`Unknown indexed source: ${file}`);
          const assigned = ranges?.filter(r => r.path === file) ?? [];
          if (ranges?.length && !assigned.length) throw new Error(`Missing assigned range: ${file}`);
          if (!assigned.length) assigned.push({ path: file, start: 1, end: lines.get(file)! });
          const inScope = (line: number) => assigned.some(r => r.start <= line && line <= r.end);
          const { symbols, calls, types } = references(db, rootDir, row);
          const facts = {
            file, lines: lines.get(file), ranges: assigned,
            symbols: symbols.filter(s => inScope(s.start_line)).map(s => [s.start_line, s.end_line, s.kind, s.name, s.signature]),
            calls: calls.filter(e => inScope(e.line)).map(e => [e.caller, e.name, e.to]),
            types: types.filter(e => inScope(e.line)).map(e => [e.name, e.to]),
            upstream: upstreamSignatures(signatures, file, [...calls, ...types], inScope),
          };
          const text = slice((await readBoundFile(snapshot, file, signal)).bytes.toString('utf8'), assigned);
          const bytes = Buffer.byteLength(text);
          if (bytes <= budget) {
            budget -= bytes;
            context.push({ ...facts, text });
          } else {
            const size = spec.pipeline.assignedSourceChunkLines;
            context.push({ ...facts, readInChunksOfLines: size, chunks: chunks(assigned, size) });
          }
        }
        return JSON.stringify(context);
      },
    };
    snapshots.set(snapshot, { lines, declarations, edges, release, digests, manifest, executable: new Set(executable) });
    return Object.freeze(snapshot);
  } catch (error) {
    await release();
    throw error;
  }
}
