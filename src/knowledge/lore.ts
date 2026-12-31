import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FileNotFoundError,
  indexCodebase,
  LoreSchemaError,
  openLore,
  type EdgeKind,
  type LoreIndex,
  type SymbolRecord,
} from '@jafreck/lore';
import type { Spec } from '../config.ts';
import type {
  Source,
  SourceFileGraphEdge,
  SourceRetrieval,
  SourceSymbolEdge,
  UnitDeclaration,
  UnitGraphFile,
  UnitGraphResult,
} from '../contracts.ts';
import { withTempDir } from '../fs.ts';
import { errorCode } from '../platform.ts';
import { sqlitePrimaryCode } from '../sqlite.ts';
import { indexerConfiguration } from './indexers.ts';
import { projectInputs } from './project.ts';
import type { SelectedSource } from './snapshot.ts';

class LoreSnapshotMismatchError extends Error {
  constructor(file: string) {
    super(`Lore snapshot mismatch: ${file}`);
    this.name = 'LoreSnapshotMismatchError';
  }
}

export interface LoreQueryFacade extends Pick<
  Source,
  'communityGraph' | 'resolveCommunity' | 'fileGraph' | 'unitGraph' | 'symbolEdgesFor'
> {
  readonly retrieval: SourceRetrieval;
  readonly close: () => void;
}

const recoverableSqliteCodePrefixes = ['SQLITE_CORRUPT', 'SQLITE_NOTADB', 'SQLITE_CANTOPEN', 'SQLITE_ERROR'] as const;
const recoverableSqliteErrCodes = new Set([1, 11, 14, 26]);
const relationKinds: readonly EdgeKind[] = ['call', 'type_ref', 'implements', 'extends', 'overrides', 'reference'];
const UNIT_DECLARATION_BYTE_BUDGET = 32 * 1024;
const MAX_UNIT_BOUNDARY_EDGES = 200;
const MAX_SYMBOL_RELATIONS_PER_FILE = 5_000;

const loreCli = join(dirname(fileURLToPath(import.meta.resolve('@jafreck/lore'))), 'cli.js');
const lorePackage = dirname(dirname(loreCli));
const loreModules = dirname(dirname(lorePackage));

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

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
    const primary = sqlitePrimaryCode(error);
    return primary === undefined || recoverableSqliteErrCodes.has(primary);
  }
  return false;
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

export function verifyReusableLore(
  dbPath: string,
  files: readonly string[],
  digests: ReadonlyMap<string, string>,
  expectedStructure: string,
): boolean {
  try {
    const lore = openLore(dbPath);
    try {
      if (!lore.status().rootDir) return false;
      const digestInfo = loreStructuralDigest(lore, files, digests);
      return digestInfo.structure === expectedStructure;
    } finally {
      lore.close();
    }
  } catch (error) {
    if (isRecoverableLoreError(error)) return false;
    throw error;
  }
}

export async function runLoreIndexing(
  spec: Spec,
  selected: SelectedSource,
  stagedSnapshot: string,
  stagingDbPath: string,
  digests: ReadonlyMap<string, string>,
  signal: AbortSignal,
): Promise<{ readonly structure: string; readonly totalSymbols: number }> {
  const indexer = indexerConfiguration(spec);
  await withTempDir(await realpath(tmpdir()), 'raa-index-', async indexRoot => {
    const rootDir = join(indexRoot, 'project');
    await projectInputs(
      spec,
      selected.rootDir,
      selected.files,
      selected.languages,
      signal,
      { root: rootDir, snapshot: stagedSnapshot },
      selected.mirrorExclude,
      { indexerArgs: selected.indexerArgs, explicitIndexing: selected.explicitIndexing },
    );
    await indexCodebase({
      rootDir,
      dbPath: stagingDbPath,
      runIndexers: true,
      strict: true,
      include: spec.source.include,
      exclude: selected.excludeGlobs,
      languages: selected.languages,
      indexers: indexer.overrides.length ? indexer.overrides : undefined,
      respectGitignore: false,
      ...(indexer.timeoutMs !== undefined ? { timeoutMs: indexer.timeoutMs } : {}),
      signal,
    });
  });
  signal.throwIfAborted();
  const lore = openLore(stagingDbPath);
  let digestInfo: { readonly structure: string; readonly totalSymbols: number };
  try {
    digestInfo = loreStructuralDigest(lore, selected.files, digests);
  } finally {
    lore.close();
  }
  if (digestInfo.totalSymbols < 1) {
    throw new Error('Lore SCIP indexing produced zero symbols for selected source files');
  }
  return digestInfo;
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

export function createLoreQueryFacade(params: {
  readonly dbPath: string;
  readonly lines: ReadonlyMap<string, number>;
  readonly isActive: () => boolean;
}): LoreQueryFacade {
  const { dbPath, lines, isActive } = params;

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

  const retrieval: SourceRetrieval = Object.freeze({
    command: process.execPath,
    args: Object.freeze([loreCli, 'mcp', '--db', dbPath]),
    readable: Object.freeze([dbPath, loreModules]),
  });

  return {
    retrieval,
    close() {
      const handle = loreHandle;
      loreHandle = null;
      cachedRootDir = null;
      cachedFileGraph = null;
      cachedFileEdgeIndex = null;
      handle?.close();
    },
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
  };
}
