/**
 * Stage 0 SCIP-only Source Indexer & Graph Snapshot Extractor.
 *
 * Enforces strict SCIP indexing via `@jafreck/lore` (LSP permanently disabled,
 * zero Tree-sitter fallback), migration-grade validation, v3 fingerprinting,
 * full non-truncated SQLite graph queries, exact file-level call SCCs,
 * deterministic module docs, and Stage 0 Obligation Inventory.
 *
 * @module analysis/source-index
 */

import { randomUUID } from 'node:crypto';
import { access, chmod, copyFile, mkdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import {
  IndexBuilder, IndexValidationError, LORE_VERSION, LoreHttpServer,
  buildCodebaseSummary, computeIndexFingerprints, findStronglyConnectedComponents,
  getLoreMeta, listResolvedEdges, listSymbolRelationships, listSymbols,
  listTypeRefs, openDb, openReadOnly, resolveSourceRevision, setLoreMeta, validateIndex,
  type CodebaseSummary, type FileRow, type IndexBuilderOptions, type IndexExecutionOptions,
  type IndexHealthReport, type IndexValidationPolicy, type IndexValidationTarget, type ResolvedEdge, type ScipScope,
  type SymbolRelationshipEdge, type SymbolRow, type TypeRefEdge, type ValidateIndexOptions,
  type WalkerConfig,
} from '@jafreck/lore';
import { handler as loreSnippet } from '@jafreck/lore/server/tools/snippet';
import type { Logger } from '../logging/logger.js';
import { resolveSourceAssetRole, type MigrationSpec, type ObligationRecord } from '../spec/index.js';
import { digestSourceAsset } from '../workspace/assets.js';
import { normalizeRepoRelativePath } from '../workspace/paths.js';
import { buildDirectedFileCallGraph, type DirectedFileCallGraph } from './structural-hints.js';
import { normalizeSourcePath } from './source-path.js';

export { normalizeSourcePath };

export type LoreDatabase = ReturnType<typeof openReadOnly>;
export const AAMF_SOURCE_INDEX_FINGERPRINT_KEY = 'aamf_index_fingerprint_v3';

const DEFAULT_INDEX_TIMEOUT_MS = 5 * 60_000;

export const MIGRATION_GRADE_VALIDATION_POLICY: Readonly<IndexValidationPolicy & { profile: 'migration-grade' }> =
  Object.freeze({
    profile: 'migration-grade',
    thresholds: { minCallRefs: 1, maxSymbolLessFiles: 0 },
    requireStructuralIndex: true,
    requireValidSpans: true,
    requireIndexerSuccess: true,
    requireProvenance: true,
    requireExecutedCompilerDiagnostics: true,
  });

export interface SymbolMetricsRow {
  readonly symbol_id: number;
  readonly line_count: number;
  readonly param_count: number;
  readonly cyclomatic: number;
  readonly max_nesting: number;
}

export interface SourceGraphSnapshot {
  readonly branch: string;
  readonly rootDir: string;
  readonly files: readonly FileRow[];
  readonly symbols: readonly SymbolRow[];
  readonly callEdges: readonly ResolvedEdge[];
  readonly typeRefs: readonly TypeRefEdge[];
  readonly relationships: readonly SymbolRelationshipEdge[];
  readonly fileByPath: ReadonlyMap<string, FileRow>;
  readonly pathByFileId: ReadonlyMap<number, string>;
  readonly symbolsByFile: ReadonlyMap<string, readonly SymbolRow[]>;
  readonly symbolById: ReadonlyMap<number, SymbolRow>;
  readonly symbolMetricsById: ReadonlyMap<number, SymbolMetricsRow>;
  readonly fileGraph?: DirectedFileCallGraph;
  readonly fileCallAdjacency: ReadonlyMap<string, readonly string[]>;
  readonly fileSccs: readonly (readonly string[])[];
}

export interface ExtractSourceGraphOptions {
  readonly branch?: string;
  readonly rootDir?: string;
}

export interface SourceIndexBuilderLike {
  resolveConfiguration(): Promise<{ lsp: unknown; scip: { enabled: boolean } | null }>;
  build(): Promise<void>;
}

export interface SourceIndexServiceOptions {
  readonly stateDir?: string;
  readonly execution?: Omit<IndexExecutionOptions, 'allowCustomLspCommands'>;
  readonly reuse?: boolean;
  readonly indexTimeoutMs?: number;
  readonly startMcpServer?: boolean;
  readonly mcpPort?: number;
  readonly logger?: Logger;
  /** Optional builder override for deterministic offline testing. */
  readonly createBuilder?: (dbPath: string, config: ScipIndexConfigBundle) => SourceIndexBuilderLike;
  /** Optional index validator override for deterministic offline testing. */
  readonly validateIndexFn?: (target: IndexValidationTarget, opts: ValidateIndexOptions) => IndexHealthReport;
}

export interface SourceIndexResult {
  readonly snapshotRoot?: string;
  readonly readSnippet?: SourceSnippetReader;
  readonly dbPath: string;
  readonly fingerprint: string;
  readonly summary: CodebaseSummary;
  readonly graph: SourceGraphSnapshot;
  readonly fileSccs: readonly (readonly string[])[];
  readonly obligations: readonly ObligationRecord[];
  readonly moduleDocsDir: string;
  readonly mcpUrl: string;
  close(): Promise<void>;
}

export type SourceSnippetReader = (path: string, startLine?: number, endLine?: number) => string | undefined;

export function requireSourceSnapshot(index: Pick<SourceIndexResult, 'snapshotRoot'> | undefined): string {
  if (!index?.snapshotRoot) throw new Error('Declared source assets require a pinned source snapshot');
  return index.snapshotRoot;
}

/** Lore accepts suffix matches and clamps ranges. Neither is an assignment. */
export function sourceSnippetReader(db: LoreDatabase, graph: SourceGraphSnapshot): SourceSnippetReader {
  const lookup = db.prepare('SELECT path FROM effective_files WHERE id = ? AND branch = ?');
  return (path, startLine = 1, endLine) => {
    const file = normalizeRepoRelativePath(path);
    const row = file && graph.fileByPath.get(file);
    if (!row || !Number.isSafeInteger(startLine) || startLine < 1
      || (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < startLine))) return undefined;
    const indexed = lookup.get(row.id, graph.branch) as { path: string } | undefined;
    if (!indexed || normalizeSourcePath(indexed.path, graph.rootDir) !== file) return undefined;
    const snippet = loreSnippet(db, { path: indexed.path, branch: graph.branch, start_line: startLine, end_line: endLine });
    if (snippet.path !== indexed.path || snippet.start_line !== startLine
      || (endLine !== undefined && snippet.end_line !== endLine)) return undefined;
    return snippet.text;
  };
}

export interface ScipIndexConfigBundle {
  readonly sourceRoot: string;
  readonly walkerConfig: WalkerConfig;
  readonly scipScope: ScipScope;
  readonly execution: IndexExecutionOptions;
  readonly validationPolicy: IndexValidationPolicy & { profile: 'migration-grade' };
  readonly builderOptions: IndexBuilderOptions;
  readonly fingerprintConfiguration: Readonly<Record<string, unknown>>;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Construct strict SCIP-only Lore builder & validation options.
 * LSP is permanently disabled (`lsp: false`, `allowCustomLspCommands: false`)
 * and no Tree-sitter fallback is permitted.
 */
export function buildScipIndexConfig(
  spec: MigrationSpec,
  sourceRoot: string,
  options: Pick<SourceIndexServiceOptions, 'execution' | 'indexTimeoutMs'> = {},
): ScipIndexConfigBundle {
  const includeGlobs = [...spec.source.include];
  const excludeGlobs = [...spec.source.exclude];
  const languages = [...new Set(
    spec.source.language.map((l) => l.toLowerCase()),
  )].sort(cmp);

  const walkerConfig: WalkerConfig = { rootDir: sourceRoot, branch: spec.source.branch, includeGlobs, excludeGlobs };
  const scipScope: ScipScope = { languages, includeGlobs, excludeGlobs };
  const execution: IndexExecutionOptions = {
    allowSubprocessExecution: options.execution?.allowSubprocessExecution ?? true,
    allowBuildExecution: options.execution?.allowBuildExecution ?? false,
    allowCustomIndexerCommands: options.execution?.allowCustomIndexerCommands ?? false,
    allowCustomLspCommands: false,
    allowAutoInstall: options.execution?.allowAutoInstall ?? false,
    allowedCwdRoots: (options.execution?.allowedCwdRoots ?? [sourceRoot]).map((r) =>
      isAbsolute(r) ? r : resolve(sourceRoot, r),
    ),
  };
  const requiredGlobs = [...new Set(spec.source.entryPoints ?? [])].sort(cmp);
  const validationPolicy: IndexValidationPolicy & { profile: 'migration-grade' } = {
    ...MIGRATION_GRADE_VALIDATION_POLICY,
    thresholds: { ...MIGRATION_GRADE_VALIDATION_POLICY.thresholds },
    includeGlobs,
    excludeGlobs,
    ...(requiredGlobs.length > 0 ? { requiredGlobs } : {}),
  };
  const builderOptions: IndexBuilderOptions = {
    scip: true,
    scipScope,
    lsp: false,
    embeddings: false,
    execution,
    validation: validationPolicy,
    pipelineTimeoutMs: options.indexTimeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS,
  };
  const fingerprintConfiguration = {
    loreVersion: LORE_VERSION,
    sourceLanguage: spec.source.language[0],
    sourceLanguages: languages,
    buildProfiles: spec.source.buildProfiles,
    scipScope,
    scip: true,
    lsp: false,
    treeSitterFallback: false,
    execution,
    validation: validationPolicy,
  };
  return { sourceRoot, walkerConfig, scipScope, execution, validationPolicy, builderOptions, fingerprintConfiguration };
}

/**
 * Extract the complete, non-truncated source graph snapshot from a Lore SQLite
 * database handle, including exact file-level call SCCs.
 */
export function extractSourceGraphSnapshot(
  db: LoreDatabase,
  options: ExtractSourceGraphOptions = {},
): SourceGraphSnapshot {
  const { branch, rootDir = '' } = options;
  // listFiles caps at 10,000 and SELECT * also retains the full source text.
  const rawFiles = db.prepare(`SELECT id, path, branch, language, size_bytes, last_hash, indexed_at
    FROM effective_files ${branch === undefined ? '' : 'WHERE branch = ?'}`)
    .all(...(branch === undefined ? [] : [branch])) as FileRow[];
  const rawSymbols = listSymbols(db, { branch, limit: null });
  const rawCallEdges = listResolvedEdges(db, { branch, limit: -1 });
  const rawTypeRefs = listTypeRefs(db, { branch, limit: -1 });
  const rawRelationships = listSymbolRelationships(db, { branch, limit: -1 });

  const pathByFileId = new Map<number, string>();
  const fileByPath = new Map<string, FileRow>();
  const files: FileRow[] = rawFiles
    .map((f) => {
      const p = normalizeSourcePath(f.path, rootDir);
      if (fileByPath.has(p)) throw new Error(`Ambiguous indexed source path: ${p}`);
      const row: FileRow = { ...f, path: p };
      pathByFileId.set(row.id, p);
      fileByPath.set(p, row);
      return row;
    })
    .sort((a, b) => cmp(a.path, b.path) || (a.id - b.id));

  const resolvePath = (fileId: number | null, fallback: string | null | undefined): string | null =>
    fileId !== null
      ? (pathByFileId.get(fileId) ?? (fallback ? normalizeSourcePath(fallback, rootDir) : null))
      : (fallback ? normalizeSourcePath(fallback, rootDir) : null);

  const symbolById = new Map<number, SymbolRow>();
  const symbolsByFileMut = new Map<string, SymbolRow[]>();
  const symbols: SymbolRow[] = rawSymbols
    .map((s) => {
      const fp = resolvePath(s.file_id, s.file_path) ?? '';
      const row: SymbolRow = { ...s, file_path: fp };
      symbolById.set(row.id, row);
      if (fp) {
        const list = symbolsByFileMut.get(fp) ?? [];
        list.push(row);
        symbolsByFileMut.set(fp, list);
      }
      return row;
    })
    .sort((a, b) =>
      cmp(a.file_path ?? '', b.file_path ?? '') || (a.start_line - b.start_line)
      || (a.end_line - b.end_line) || cmp(a.name, b.name) || (a.id - b.id),
    );

  const symbolsByFile = new Map<string, readonly SymbolRow[]>();
  for (const [p, list] of symbolsByFileMut) {
    list.sort((a, b) => (a.start_line - b.start_line) || (a.end_line - b.end_line) || cmp(a.name, b.name) || (a.id - b.id));
    symbolsByFile.set(p, list);
  }

  const callEdges: ResolvedEdge[] = rawCallEdges
    .map((e) => ({
      ...e,
      caller_file_path: resolvePath(e.caller_file_id, e.caller_file_path) ?? '',
      callee_file_path: resolvePath(e.callee_file_id, e.callee_file_path),
    }))
    .sort((a, b) => cmp(a.caller_file_path, b.caller_file_path) || (a.call_line - b.call_line) || (a.caller_id - b.caller_id) || (a.ref_id - b.ref_id));

  const typeRefs: TypeRefEdge[] = rawTypeRefs
    .map((r) => ({
      ...r,
      symbol_file_path: resolvePath(r.symbol_file_id, r.symbol_file_path),
      type_file_path: resolvePath(r.type_file_id, r.type_file_path),
    }))
    .sort((a, b) => cmp(a.symbol_file_path ?? '', b.symbol_file_path ?? '') || (a.ref_line - b.ref_line) || cmp(a.type_name, b.type_name) || (a.ref_id - b.ref_id));

  const relationships: SymbolRelationshipEdge[] = rawRelationships
    .map((r) => ({
      ...r,
      source_file_path: resolvePath(r.source_file_id, r.source_file_path),
      target_file_path: resolvePath(r.target_file_id, r.target_file_path),
    }))
    .sort((a, b) => cmp(a.source_file_path ?? '', b.source_file_path ?? '') || ((a.line ?? 0) - (b.line ?? 0)) || cmp(a.target_symbol_name, b.target_symbol_name) || (a.ref_id - b.ref_id));

  const symbolMetricsById = new Map<number, SymbolMetricsRow>();
  const rawMetrics = db
    .prepare('SELECT symbol_id, line_count, param_count, cyclomatic, max_nesting FROM effective_symbol_metrics')
    .all() as SymbolMetricsRow[];
  for (const row of rawMetrics) {
    if (symbolById.has(row.symbol_id)) symbolMetricsById.set(row.symbol_id, row);
  }

  const fileGraph = buildDirectedFileCallGraph({ files, rootDir, symbolsByFile, symbolById, symbolMetricsById, callEdges });
  const fileCallAdjacency = new Map([...fileGraph.outWeights].map(([file, weights]) => [file, [...weights.keys()]]));
  const fileSccs = findStronglyConnectedComponents(fileGraph.files, fileCallAdjacency, { includeSelfLoops: false })
    .map((scc) => [...scc].sort(cmp))
    .sort((a, b) => cmp(a[0] ?? '', b[0] ?? ''));

  return {
    branch: branch ?? files[0]?.branch ?? '',
    rootDir,
    files,
    symbols,
    callEdges,
    typeRefs,
    relationships,
    fileByPath,
    pathByFileId,
    symbolsByFile,
    symbolById,
    symbolMetricsById,
    fileGraph,
    fileCallAdjacency,
    fileSccs,
  };
}

/**
 * Build the explicit Stage 0 Obligation Inventory covering every in-scope
 * source file, configured build profile, non-code asset, and entry point.
 */
export function buildInitialObligations(spec: MigrationSpec, graph: SourceGraphSnapshot): ObligationRecord[] {
  const byId = new Map<string, ObligationRecord>();
  const add = (rec: ObligationRecord) => { if (!byId.has(rec.id)) byId.set(rec.id, rec); };

  for (const file of graph.files) {
    add({ id: `source-file:${file.path}`, kind: 'source-file', subject: file.path, status: 'open' });
  }
  for (const profile of spec.source.buildProfiles) {
    const name = profile.name.trim();
    if (name) add({ id: `build-profile:${name}`, kind: 'build-profile', subject: name, status: 'open' });
  }
  for (const asset of spec.source.assets) {
    const p = normalizeSourcePath(asset.path, graph.rootDir);
    if (p) add({ id: `non-code-asset:${p}`, kind: 'non-code-asset', subject: p, status: 'open' });
  }
  for (const entryPoint of spec.source.entryPoints ?? []) {
    const p = normalizeSourcePath(entryPoint, graph.rootDir);
    if (p) add({ id: `entry-point:${p}`, kind: 'entry-point', subject: p, status: 'open' });
  }

  return [...byId.values()].sort((a, b) => cmp(a.kind, b.kind) || cmp(a.id, b.id));
}

/** Generate deterministic Markdown module summaries per directory. */
export async function writeDeterministicModuleDocs(
  outputDir: string,
  graph: SourceGraphSnapshot,
  summary: CodebaseSummary,
): Promise<string[]> {
  await mkdir(outputDir, { recursive: true });
  const filesByDir = new Map<string, FileRow[]>();
  for (const file of graph.files) {
    const dir = posix.dirname(file.path);
    const key = dir === '.' ? 'root' : dir;
    const list = filesByDir.get(key) ?? [];
    list.push(file);
    filesByDir.set(key, list);
  }

  const written: string[] = [];
  const indexLines = [
    '# Source Module Index', '',
    `- Total files: ${summary.totalFiles}`,
    `- Total symbols: ${summary.totalSymbols}`,
    `- Total resolved edges: ${summary.totalEdges}`,
    `- Total lines: ${summary.totalLines}`,
    `- File-level call SCCs: ${graph.fileSccs.length}`,
    '', '## Modules', '',
  ];

  for (const dirKey of [...filesByDir.keys()].sort(cmp)) {
    const dirFiles = filesByDir.get(dirKey)!;
    const docFile = `${dirKey.replace(/[^a-zA-Z0-9_-]+/g, '__')}.md`;
    const docPath = join(outputDir, docFile);
    const outgoing = new Set<string>();
    const exported: string[] = [];
    let symbolCount = 0;

    for (const f of dirFiles) {
      const syms = graph.symbolsByFile.get(f.path) ?? [];
      symbolCount += syms.length;
      for (const s of syms) if (s.is_exported === 1) exported.push(`${f.path}:${s.name} (${s.kind})`);
      for (const callee of graph.fileCallAdjacency.get(f.path) ?? []) {
        const cd = posix.dirname(callee);
        const ck = cd === '.' ? 'root' : cd;
        if (ck !== dirKey) outgoing.add(ck);
      }
    }

    const dirSet = new Set(dirFiles.map((f) => f.path));
    const localSccs = graph.fileSccs.filter((scc) => scc.some((f) => dirSet.has(f)));
    const lines = [
      `# Module: \`${dirKey}\``, '',
      `- Files: ${dirFiles.length}`,
      `- Symbols: ${symbolCount}`, '',
      '## Files',
      ...dirFiles.map((f) => {
        const m = summary.fileMetrics[f.path];
        return `- \`${f.path}\` (${f.language}, ${m ? `${m.lines} lines, ${m.symbolCount} symbols` : `${f.size_bytes} bytes`})`;
      }), '',
      '## Outgoing Module Dependencies',
      ...(outgoing.size > 0 ? [...outgoing].sort(cmp).map((d) => `- \`${d}\``) : ['- *(none)*']), '',
      '## Exported Symbols',
      ...(exported.length > 0 ? exported.sort(cmp).slice(0, 50).map((s) => `- \`${s}\``) : ['- *(none)*']), '',
      '## Call SCC Participation',
      ...(localSccs.length > 0 ? localSccs.map((scc, i) => `- SCC ${i + 1}: ${scc.map((f) => `\`${f}\``).join(', ')}`) : ['- *(none)*']), '',
    ];
    await writeFile(docPath, lines.join('\n'), 'utf-8');
    written.push(docPath);
    indexLines.push(`- [\`${dirKey}\`](./${docFile}) — ${dirFiles.length} file(s), ${symbolCount} symbol(s)`);
  }

  const indexPath = join(outputDir, 'INDEX.md');
  await writeFile(indexPath, `${indexLines.join('\n')}\n`, 'utf-8');
  written.push(indexPath);
  return written;
}

const pathExists = async (p: string): Promise<boolean> => access(p).then(() => true, () => false);
const removeSqliteFiles = (p: string): Promise<unknown> =>
  Promise.all([unlink(p), unlink(`${p}-wal`), unlink(`${p}-shm`)].map((pr) => pr.catch(() => undefined)));

function assertReportHealthy(report: IndexHealthReport): void {
  if (!report.ok) {
    const err = new IndexValidationError(report);
    const codes = report.errors.map((i) => i.code).join(', ');
    if (codes) err.message += ` [${codes}]`;
    throw err;
  }
}

async function identifySource(spec: MigrationSpec, config: ScipIndexConfigBundle) {
  const assets = [];
  for (const asset of spec.source.assets) {
    const path = normalizeRepoRelativePath(asset.path);
    if (!path) throw new Error(`Unsafe source asset path "${asset.path}"`);
    assets.push({
      ...asset, path, role: resolveSourceAssetRole(asset),
      sha256: await digestSourceAsset(config.sourceRoot, path),
    });
  }
  const fingerprints = await computeIndexFingerprints(config.sourceRoot, config.walkerConfig, {
    ...config.fingerprintConfiguration, assets,
  });
  return { ...fingerprints, assets };
}

/** A disposable, read-only agent view; never consulted for recovery or indexing. */
async function materializeSnapshot(
  root: string, graph: SourceGraphSnapshot, read: SourceSnippetReader,
  assets: Awaited<ReturnType<typeof identifySource>>['assets'],
): Promise<void> {
  await mkdir(root, { mode: 0o700 });
  for (const { path } of graph.files) {
    if (normalizeRepoRelativePath(path) !== path) throw new Error(`Unsafe indexed source path "${path}"`);
    const text = read(path);
    if (text === undefined) throw new Error(`Missing indexed source for "${path}"`);
    const destination = join(root, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, text, { flag: 'wx', mode: 0o400 });
  }
  for (const { path, sha256 } of assets) {
    const destination = join(root, path);
    if (!graph.fileByPath.has(path) && !(await pathExists(destination))) {
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(graph.rootDir, path), destination);
      await chmod(destination, 0o400);
    }
    if (await digestSourceAsset(root, path) !== sha256) throw new Error(`Source asset "${path}" changed during indexing`);
  }
}

/**
 * Orchestrates Stage 0 SCIP-only source indexing, migration-grade validation,
 * graph extraction, Stage 0 obligation inventory, deterministic module docs,
 * and read-only MCP hosting (`aamf-kb`).
 */
export class SourceIndexService {
  private readonly options: SourceIndexServiceOptions;

  constructor(options: SourceIndexServiceOptions = {}) {
    this.options = options;
  }

  async index(spec: MigrationSpec, checkFingerprint?: (fingerprint: string) => void): Promise<SourceIndexResult> {
    const rawRoot = resolve(spec.source.path);
    const sourceRoot = await realpath(rawRoot).catch(() => rawRoot);
    const stateDir = resolve(this.options.stateDir ?? spec.pipeline.stateDir);
    const dbPath = join(stateDir, 'kb.db');
    const candidateDbPath = `${dbPath}.rebuild`;
    const moduleDocsDir = join(stateDir, 'analysis', 'module-docs');
    await mkdir(dirname(dbPath), { recursive: true });

    const config = buildScipIndexConfig(spec, sourceRoot, this.options);
    const sourceRevision = await resolveSourceRevision(sourceRoot);
    const validateOpts: ValidateIndexOptions = {
      rootDir: config.sourceRoot,
      branch: config.walkerConfig.branch,
      walkerConfig: config.walkerConfig,
      scipScope: config.scipScope,
      policy: config.validationPolicy,
      ...(sourceRevision ? { expectedHeadSha: sourceRevision.headSha } : {}),
    };

    const identity = await identifySource(spec, config);
    const { current: currentFp, stable: stableFp } = identity;
    checkFingerprint?.(currentFp);

    const validateFn = this.options.validateIndexFn
      ?? ((target: IndexValidationTarget, opts: ValidateIndexOptions) => validateIndex(target, opts));

    let fingerprint = currentFp;
    let reused = false;
    if (this.options.reuse !== false && (await pathExists(dbPath))) {
      try {
        const db = openReadOnly(dbPath, { consumer: 'AAMF SourceIndexService' });
        try {
          if (getLoreMeta(db, AAMF_SOURCE_INDEX_FINGERPRINT_KEY) === currentFp && validateFn(db, validateOpts).ok) {
            reused = true;
            this.options.logger?.info(`Reused certified SCIP source index at ${dbPath}`);
          }
        } finally {
          db.close();
        }
      } catch {
        reused = false;
      }
    }

    if (!reused) {
      await removeSqliteFiles(candidateDbPath);
      const builder = this.options.createBuilder
        ? this.options.createBuilder(candidateDbPath, config)
        : new IndexBuilder(candidateDbPath, config.walkerConfig, undefined, config.builderOptions);
      const effective = await builder.resolveConfiguration();
      if (effective.lsp !== null) {
        throw new Error('AAMF requires strictly SCIP-only source indexing; LSP must remain disabled');
      }
      if (effective.scip?.enabled !== true) {
        throw new Error('AAMF requires SCIP structural indexing to be enabled (no Tree-sitter fallback)');
      }
      await builder.build();

      const postFp = await identifySource(spec, config);
      if (postFp.stable !== stableFp) {
        throw new Error('Immutable source or configuration inputs changed during SCIP indexing');
      }
      assertReportHealthy(validateFn(candidateDbPath, validateOpts));

      fingerprint = postFp.current;
      checkFingerprint?.(fingerprint);
      const writable = openDb(candidateDbPath);
      try {
        setLoreMeta(writable, AAMF_SOURCE_INDEX_FINGERPRINT_KEY, fingerprint);
      } finally {
        writable.close();
      }
      await rename(candidateDbPath, dbPath);
      await Promise.all([
        unlink(`${dbPath}-wal`), unlink(`${dbPath}-shm`),
        unlink(`${candidateDbPath}-wal`), unlink(`${candidateDbPath}-shm`),
      ].map((p) => p.catch(() => undefined)));
    }

    const readDb = openReadOnly(dbPath, { consumer: 'AAMF SourceIndexService graph extraction' });
    const snapshotRoot = join(stateDir, `source-view-${randomUUID()}`);
    let httpServer: LoreHttpServer | undefined;
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      readDb.close();
      await Promise.all([httpServer?.stop(), rm(snapshotRoot, { recursive: true, force: true })]);
    };
    try {
      const summary = buildCodebaseSummary(readDb, { branch: spec.source.branch });
      const graph = extractSourceGraphSnapshot(readDb, { branch: spec.source.branch, rootDir: sourceRoot });
      const readSnippet = sourceSnippetReader(readDb, graph);
      await materializeSnapshot(snapshotRoot, graph, readSnippet, identity.assets);
      const obligations = buildInitialObligations(spec, graph);
      await writeDeterministicModuleDocs(moduleDocsDir, graph, summary);

      if (this.options.startMcpServer !== false) {
        httpServer = new LoreHttpServer(dbPath, undefined, undefined, undefined, { port: this.options.mcpPort ?? 0 });
        await httpServer.start();
      }
      return {
        dbPath, fingerprint, summary, graph, fileSccs: graph.fileSccs, obligations,
        moduleDocsDir, mcpUrl: httpServer?.url ?? '', snapshotRoot, readSnippet, close,
      };
    } catch (error) {
      await close();
      throw error;
    }
  }
}
