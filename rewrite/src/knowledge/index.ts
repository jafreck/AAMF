import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  buildCodebaseSummary, getFileByPath, IndexBuilder, listResolvedEdges, listSymbols, listTypeRefs,
  openReadOnly, walkFiles, type FileRow, type WalkerConfig,
} from '@jafreck/lore';
import { path, type Plan, type Source } from '../contracts.ts';
import { language } from '../languages/index.ts';
import type { Spec } from '../spec.ts';
import { validate } from './plan.ts';

const snapshots = new WeakMap<Source, { lines: Map<string, number>; release(): Promise<void> }>();

export function validatePlan(spec: Spec, source: Source, plan: Plan): Plan {
  return validate(spec, source, plan, snapshots.get(source)?.lines ?? new Map());
}

export async function releaseSource(source: Source): Promise<void> {
  await snapshots.get(source)?.release();
  snapshots.delete(source);
}

function local(root: string, file: string): string {
  return path.parse(relative(root, file).split(sep).join('/'));
}

async function materialize(
  rootDir: string, root: string, files: string[], assets: Spec['source']['assets'], dirs: Set<string>, signal: AbortSignal,
) {
  const manifest = new Map<string, string>();
  const lines = new Map<string, number>();
  const code = new Set(files);
  const selected = new Set([...files, ...assets.map(asset => path.parse(asset.path))]);
  for (const file of [...selected].sort()) {
    signal.throwIfAborted();
    const input = join(rootDir, file);
    if (await realpath(input) !== input || !(await stat(input)).isFile()) {
      throw new Error(`Expected a regular, non-symlink source file: ${file}`);
    }
    const bytes = await readFile(input, { signal });
    const dest = join(root, file);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    for (let dir = dirname(dest); !dirs.has(dir); dir = dirname(dir)) dirs.add(dir);
    await writeFile(dest, bytes, { flag: 'wx', mode: 0o400, signal });
    manifest.set(file, createHash('sha256').update(bytes).digest('hex'));
    if (code.has(file)) {
      const text = bytes.toString('utf8');
      lines.set(file, text ? text.split('\n').length - Number(text.endsWith('\n')) : 0);
    }
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([...manifest])).digest('hex');
  return { manifest, fingerprint, lines };
}

function references(db: ReturnType<typeof openReadOnly>, rootDir: string, row: FileRow) {
  const symbols = listSymbols(db, { pathPrefix: row.path, limit: null })
    .filter(s => s.file_id === row.id)
    .map(s => [s.start_line, s.end_line, s.kind, s.name, s.signature]);
  const calls = listResolvedEdges(db, { fileId: row.id, resolvedOnly: true })
    .map(e => [e.caller_name, e.callee_name, e.callee_file_path && local(rootDir, e.callee_file_path)]);
  const types = listTypeRefs(db, { fileId: row.id, resolvedOnly: true })
    .map(e => [e.type_name, e.type_file_path && local(rootDir, e.type_file_path)]);
  return { symbols, calls, types };
}

export async function indexSource(spec: Spec, signal: AbortSignal): Promise<Source> {
  signal.throwIfAborted();
  const source = spec.source;
  const rootDir = await realpath(source.path);
  const state = resolve(spec.pipeline.stateDir);
  const excludeGlobs = [...source.exclude];
  for (const dir of [state, resolve(spec.target.outputPath)]) {
    const nested = relative(rootDir, dir).split(sep).join('/');
    if (path.safeParse(nested).success) excludeGlobs.push(`${nested}/**`);
  }
  const walker: WalkerConfig = {
    rootDir, branch: source.branch, includeGlobs: source.include, excludeGlobs,
    extensions: [...new Set([source.language, ...source.languages].flatMap(id => language(spec, id).extensions))],
  };
  const entries = await walkFiles(walker);
  const files = entries.map(entry => local(rootDir, entry.path)).sort();
  if (!files.length) throw new Error('No source files selected for Lore SCIP indexing');
  for (const file of source.entryPoints) {
    if (!files.includes(file)) throw new Error(`Entry point not selected for indexing: ${file}`);
  }

  const run = join(state, `source-${randomUUID()}`);
  const root = join(run, 'snapshot');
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
    const { manifest, fingerprint, lines } = await materialize(rootDir, root, files, source.assets, dirs, signal);
    const builder = new IndexBuilder(dbPath, walker, undefined, {
      signal, lsp: false, embeddings: false, history: false,
      scip: { enabled: true }, execution: { allowSubprocessExecution: true },
      scipScope: { languages: [...new Set(entries.map(entry => entry.language))] },
      validation: { profile: 'migration-grade', thresholds: { minFiles: files.length, minSymbols: 1 } },
    });
    await builder.build();
    signal.throwIfAborted();
    const db = openReadOnly(dbPath);
    database = db;
    const rows = new Map<string, FileRow>();
    for (const file of files) {
      const row = getFileByPath(db, join(rootDir, file));
      if (!row || row.last_hash !== manifest.get(file)) throw new Error(`Lore snapshot mismatch: ${file}`);
      rows.set(file, row);
    }
    const summary = buildCodebaseSummary(db, { maxLinesPerModule: spec.pipeline.maxLinesPerTask });
    if (summary.totalFiles !== files.length) throw new Error('Lore source selection changed during indexing');
    const overview = JSON.stringify({
      files: Object.fromEntries(lines),
      assets: source.assets, entryPoints: source.entryPoints, profiles: source.buildProfiles,
      modules: summary.modules.map(module => ({ ...module, files: module.files.map(file => local(rootDir, file)) })),
      cycles: summary.cyclicGroups,
    });
    for (const dir of dirs) await chmod(dir, 0o500);
    signal.throwIfAborted();
    const snapshot: Source = {
      root, files: Object.freeze(files), fingerprint, overview,
      async context(requested) {
        if (!database) throw new Error('Source snapshot released');
        let budget = spec.pipeline.assignedSourceInlineBytes;
        const context = [];
        for (const file of new Set(requested)) {
          signal.throwIfAborted();
          const row = rows.get(file);
          if (!row) throw new Error(`Unknown indexed source: ${file}`);
          const facts = { file, lines: lines.get(file), ...references(db, rootDir, row) };
          if (row.size_bytes <= budget) {
            budget -= row.size_bytes;
            context.push({ ...facts, text: await readFile(join(root, file), { encoding: 'utf8', signal }) });
          } else {
            context.push({ ...facts, readInChunksOfLines: spec.pipeline.assignedSourceChunkLines });
          }
        }
        return JSON.stringify(context);
      },
    };
    snapshots.set(snapshot, { lines, release });
    return snapshot;
  } catch (error) {
    await release();
    throw error;
  }
}
