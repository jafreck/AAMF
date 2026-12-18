/**
 * Deterministic `$0` Lore 1-Hop Context Slicer.
 *
 * Builds a bounded, reproducible `TaskContextPacket` containing assigned source
 * spans, 1-hop callers/callees/types with target path mappings, `#ifdef` /
 * preprocessor build-profile hints, and pinned skeleton paths/interfaces.
 *
 * @module analysis/context-slicer
 */

import { getSourceFilePacks, resolveLanguagePack } from '../languages/metadata.js';
import type { LanguagePackOverrides } from '../languages/types.js';
import type { SymbolRow } from '@jafreck/lore';
import type { CompilationUnitSpec, MigrationSpec, SourceBuildProfile, TaskSpec } from '../spec/index.js';
import { normalizeSourcePath, type SourceGraphSnapshot, type SourceSnippetReader } from './source-index.js';
import { freezeSourceAssignment, resolveSourceAssignment } from './source-assignment.js';

export const DEFAULT_CONTEXT_MAX_BYTES = 64 * 1024;
export const DEFAULT_ASSIGNED_SOURCE_INLINE_BYTES = 12 * 1024;
export const DEFAULT_ASSIGNED_SOURCE_CHUNK_LINES = 300;

export interface ContextSourceSpan {
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly symbolNames: readonly string[];
  readonly signatures: readonly string[];
  readonly snippet?: string;
  readonly truncated?: boolean;
  readonly chunks?: readonly { readonly filePath: string; readonly startLine: number; readonly endLine: number; readonly id: string }[];
  readonly unavailable?: boolean;
  readonly indexUnavailable?: boolean;
}

export interface ContextNeighborRef {
  readonly direction: 'caller' | 'callee' | 'type';
  readonly symbolName: string;
  readonly kind: string;
  readonly sourceFile: string;
  readonly targetFile?: string;
  readonly line: number;
  readonly signature?: string;
  readonly refKind?: string;
  readonly symbolId?: number;
}

export interface PreprocessorProfileHint {
  readonly filePath: string;
  readonly line: number;
  readonly directive: string;
  readonly matchedProfiles: readonly string[];
  readonly matchedDefines: readonly string[];
}

export interface ContextSlicerOptions {
  readonly sourceRoot?: string;
  readonly spec?: Pick<MigrationSpec, 'source' | 'languages'>;
  readonly buildProfiles?: readonly SourceBuildProfile[];
  readonly maxBytes?: number;
  readonly assignedInlineBytes?: number;
  readonly assignedChunkLines?: number;
  readonly includeNeighborSignatures?: boolean;
  readonly fileMappings?: Readonly<Record<string, string>>;
  readonly readFileText?: (relativePath: string) => string | undefined;
  readonly readSnippet?: SourceSnippetReader;
}

export interface TaskContextPacket {
  readonly taskId: string;
  readonly unitId: string;
  readonly maxBytes: number;
  readonly actualBytes: number;
  readonly truncated: boolean;
  readonly pinnedSourcePaths: readonly string[];
  readonly sourceSpans: readonly ContextSourceSpan[];
  readonly oneHopCallers: readonly ContextNeighborRef[];
  readonly oneHopCallees: readonly ContextNeighborRef[];
  readonly referencedTypes: readonly ContextNeighborRef[];
  readonly buildProfileHints: readonly PreprocessorProfileHint[];
  readonly assignedSourceCoverage: readonly { readonly filePath: string; readonly startLine: number; readonly endLine: number; readonly status: 'inline' | 'retrieval-required' | 'unavailable'; readonly indexUnavailable?: boolean }[];
  readonly outOfLineDeclarations?: readonly {
    readonly symbolName: string;
    readonly declarationFile: string;
    readonly definitionFile: string;
  }[];
}

interface DeclaredToken {
  readonly identifier: string;
  readonly profiles: readonly string[];
  readonly defines: readonly string[];
}

const GENERIC_PROFILES = new Set([
  'all', 'base', 'build', 'ci', 'common', 'core', 'debug', 'default', 'dev',
  'development', 'dynamic', 'full', 'local', 'main', 'minimal', 'prod',
  'production', 'profile', 'release', 'shared', 'standard', 'static', 'test', 'testing',
]);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byteSize = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf-8');

function normalizeDefine(raw: string): string | undefined {
  const lhs = raw.trim().replace(/^(?:[-/][DU]\s*|!+\s*)/, '').trim().split('=')[0]?.split('(')[0]?.trim() ?? '';
  return lhs && /[A-Za-z_]/.test(lhs) && !/\s/.test(lhs) ? lhs : undefined;
}

function extractDeclaredTokens(profiles?: readonly SourceBuildProfile[]): DeclaredToken[] {
  if (!profiles?.length) return [];
  const map = new Map<string, { identifier: string; profiles: Set<string>; defines: Set<string> }>();
  const add = (identifier: string, profile: string, rawDef?: string) => {
    const key = identifier.toLowerCase();
    const entry = map.get(key) ?? { identifier, profiles: new Set(), defines: new Set() };
    entry.profiles.add(profile);
    if (rawDef) entry.defines.add(rawDef);
    map.set(key, entry);
  };
  for (const p of profiles) {
    const name = p.name.trim();
    if (!name) continue;
    for (const d of p.defines) {
      const ident = normalizeDefine(d);
      if (ident) add(ident, name, d.trim());
    }
    if (name.length >= 3 && !GENERIC_PROFILES.has(name.toLowerCase())) add(name, name);
  }
  return [...map.values()]
    .map((e) => ({ identifier: e.identifier, profiles: [...e.profiles].sort(cmp), defines: [...e.defines].sort(cmp) }))
    .sort((a, b) => cmp(a.identifier, b.identifier));
}

function extractPreprocessorHints(
  filePath: string, content: string, declared: readonly DeclaredToken[],
  indexedLanguage: string | undefined, customPacks?: LanguagePackOverrides,
): PreprocessorProfileHint[] {
  if (declared.length === 0) return [];
  const indexedDirective = indexedLanguage
    ? resolveLanguagePack(indexedLanguage, customPacks).buildProfileDirective
    : undefined;
  const directives = indexedDirective ? [indexedDirective] : getSourceFilePacks(filePath)
    .flatMap((pack) => pack.buildProfileDirective ? [pack.buildProfileDirective] : []);
  if (directives.length === 0) return [];
  const hints: PreprocessorProfileHint[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (!directives.some((directive) => directive.test(raw))) continue;
    const trimmed = raw.trim();
    const tokens = new Set((trimmed.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).map((t) => t.toLowerCase()));
    const profiles = new Set<string>();
    const defines = new Set<string>();
    for (const d of declared) {
      const needle = d.identifier.toLowerCase();
      if (tokens.has(needle) || trimmed.toLowerCase().includes(needle)) {
        for (const p of d.profiles) profiles.add(p);
        for (const df of d.defines) defines.add(df);
      }
    }
    if (profiles.size > 0) {
      hints.push({
        filePath,
        line: i + 1,
        directive: trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed,
        matchedProfiles: [...profiles].sort(cmp),
        matchedDefines: [...defines].sort(cmp),
      });
    }
  }
  return hints;
}

function sliceLines(content: string | undefined, startLine: number, endLine: number) {
  if (content === undefined) return { truncated: false };
  const all = content.split(/\r?\n/);
  if (all.at(-1) === '') all.pop();
  if (startLine < 1 || endLine < startLine || endLine > all.length) return { truncated: true };
  return { snippet: all.slice(startLine - 1, endLine).join('\n'), truncated: false };
}

function mergeAssignedRanges(ranges: readonly { readonly startLine: number; readonly endLine: number }[]): Array<{ startLine: number; endLine: number }> {
  const merged: Array<{ startLine: number; endLine: number }> = [];
  for (const range of [...ranges].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)) {
    const prev = merged[merged.length - 1];
    if (prev && range.startLine <= prev.endLine + 1) prev.endLine = Math.max(prev.endLine, range.endLine);
    else merged.push({ startLine: range.startLine, endLine: range.endLine });
  }
  return merged;
}

function declarationSignature(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (!text || text.includes('\n') || /no documentation available|^placeholder(?:s)?$|^\s*(?:\/\/|\/\*|\*)/i.test(text)) return undefined;
  return text.length <= 240 ? text : undefined;
}

function buildSpans(
  filePath: string, symbols: readonly SymbolRow[], content: string | undefined,
  ranges?: TaskSpec['sourceRanges'],
  readSnippet?: SourceSnippetReader,
): ContextSourceSpan[] {
  if (symbols.length === 0 && !ranges?.length) {
    const total = content ? content.replace(/\r?\n$/, '').split(/\r?\n/).length : 1;
    const sliced = sliceLines(content, 1, total);
    return [{
      filePath, startLine: 1, endLine: Math.max(1, total), symbolNames: [], signatures: [],
      ...(sliced.snippet !== undefined ? { snippet: sliced.snippet } : {}),
      ...(sliced.truncated ? { truncated: true } : {}),
    }];
  }
  const sorted = [...symbols].sort((a, b) => (a.start_line - b.start_line) || (a.end_line - b.end_line) || cmp(a.name, b.name));
  const merged: Array<{ startLine: number; endLine: number; symbols: SymbolRow[] }> =
    mergeAssignedRanges(ranges ?? []).map((range) => ({
      ...range,
      symbols: sorted.filter((s) => s.start_line <= range.endLine && s.end_line >= range.startLine),
    }));
  for (const s of ranges?.length ? [] : sorted) {
    const startLine = Math.max(1, s.start_line);
    const endLine = Math.max(startLine, s.end_line);
    const prev = merged[merged.length - 1];
    if (prev && startLine <= prev.endLine + 1) { prev.endLine = Math.max(prev.endLine, endLine); prev.symbols.push(s); }
    else merged.push({ startLine, endLine, symbols: [s] });
  }
  return merged.map((g) => {
    const sliced = readSnippet
      ? { snippet: readSnippet(filePath, g.startLine, g.endLine), truncated: false }
      : sliceLines(content, g.startLine, g.endLine);
    return {
      filePath,
      startLine: g.startLine,
      endLine: g.endLine,
      symbolNames: [...new Set(g.symbols.map((s) => s.name))].sort(cmp),
      signatures: [...new Set(g.symbols.map((s) => declarationSignature(s.signature) ?? declarationSignature(s.resolved_type_signature)).filter((v): v is string => v !== undefined))].sort(cmp),
      ...(sliced.snippet !== undefined ? { snippet: sliced.snippet } : {}),
      ...(sliced.truncated ? { truncated: true } : {}),
    };
  });
}

const sortNeighbors = (items: ContextNeighborRef[]): ContextNeighborRef[] =>
  items.sort((a, b) => cmp(a.sourceFile, b.sourceFile) || (a.line - b.line) || cmp(a.symbolName, b.symbolName) || cmp(a.kind, b.kind));

/** Build each projection lazily, once per immutable edge list. */
function byFile<T>(paths: (edge: T) => readonly (string | null | undefined)[]) {
  const projections = new WeakMap<readonly T[], Map<string, T[]>>();
  return function* (edges: readonly T[], files: Iterable<string>) {
    let index = projections.get(edges);
    if (!index) {
      index = new Map();
      for (const edge of edges) {
        for (const file of new Set(paths(edge))) {
          if (!file) continue;
          const bucket = index.get(file) ?? [];
          bucket.push(edge);
          index.set(file, bucket);
        }
      }
      projections.set(edges, index);
    }
    for (const file of files) yield* index.get(file) ?? [];
  };
}

const callsFor = byFile<SourceGraphSnapshot['callEdges'][number]>(e => [e.caller_file_path, e.callee_file_path]);
const typesFor = byFile<SourceGraphSnapshot['typeRefs'][number]>(e => [e.symbol_file_path]);
const relationshipsFor = byFile<SourceGraphSnapshot['relationships'][number]>(e => [e.source_file_path]);

/** Deterministically slice bounded 1-hop context for `task` from `graph`. */
export function sliceTaskContext(
  task: TaskSpec,
  graph: SourceGraphSnapshot,
  options: ContextSlicerOptions = {},
): TaskContextPacket {
  const maxBytes = Math.max(512, options.maxBytes ?? DEFAULT_CONTEXT_MAX_BYTES);
  const includeNeighbors = options.includeNeighborSignatures ?? true;
  const inlineBytes = Math.max(1, options.assignedInlineBytes ?? DEFAULT_ASSIGNED_SOURCE_INLINE_BYTES);
  const chunkLines = Math.max(1, options.assignedChunkLines ?? DEFAULT_ASSIGNED_SOURCE_CHUNK_LINES);

  const fileMappings: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.fileMappings ?? {})) fileMappings[normalizeSourcePath(k)] = normalizeSourcePath(v);

  const pinnedSourcePaths = [...new Set(task.sourceFiles.map((f) => normalizeSourcePath(f)))].sort(cmp);

  const taskSymNames = new Set(task.symbolNames);
  const frozen = resolveSourceAssignment(task, graph);
  const rangesByFile = new Map<string, NonNullable<TaskSpec['sourceRanges']>>();
  for (const range of task.sourceRanges ?? []) {
    const file = normalizeSourcePath(range.filePath);
    const ranges = rangesByFile.get(file) ?? [];
    ranges.push(range);
    rangesByFile.set(file, ranges);
  }
  const includesLine = (file: string, line: number): boolean =>
    !rangesByFile.has(file)
    || rangesByFile.get(file)!.some((range) => range.startLine <= line && range.endLine >= line);
  const taskSymIds = new Set<number>();
  const declarations: NonNullable<TaskContextPacket['outOfLineDeclarations']>[number][] = [];
  const sourceSpans: ContextSourceSpan[] = [];
  const buildProfileHints: PreprocessorProfileHint[] = [];
  const declaredProfiles = extractDeclaredTokens(options.buildProfiles ?? options.spec?.source.buildProfiles);

  for (const fp of pinnedSourcePaths) {
    const fileSyms = graph.symbolsByFile.get(fp) ?? [];
    const matched = task.sourceSymbols ? frozen.get(fp) ?? []
      : taskSymNames.size > 0 ? fileSyms.filter((s) => taskSymNames.has(s.name)) : fileSyms;
    const ranges = rangesByFile.get(fp);
    const indexUnavailable = taskSymNames.size > 0 && !task.sourceSymbols && matched.length === 0;
    if (indexUnavailable && !ranges?.length) throw new Error(`Cannot resolve assigned source symbols in ${fp}`);
    const assigned = matched.filter((s) =>
      !ranges || ranges.some((range) => s.start_line <= range.endLine && s.end_line >= range.startLine),
    );
    for (const s of assigned) taskSymIds.add(s.id);
    for (const s of assigned) {
      if (!s.definition_path) continue;
      const definitionFile = normalizeSourcePath(s.definition_path, options.sourceRoot ?? graph.rootDir);
      if (definitionFile !== fp && graph.fileByPath.has(definitionFile)
        && !pinnedSourcePaths.includes(definitionFile)) {
        declarations.push({ symbolName: s.name, declarationFile: fp, definitionFile });
      }
    }

    const content = options.readFileText?.(fp);
    const spans = buildSpans(fp, assigned, content, ranges, options.readSnippet);
    sourceSpans.push(...spans.map((span) => indexUnavailable ? { ...span, indexUnavailable: true } : span));
    if (content !== undefined && declaredProfiles.length > 0) {
      buildProfileHints.push(...extractPreprocessorHints(
        fp, content, declaredProfiles, graph.fileByPath.get(fp)?.language, options.spec?.languages,
      ));
    }
  }

  sourceSpans.sort((a, b) =>
    cmp(a.filePath, b.filePath) || (a.startLine - b.startLine) || (a.endLine - b.endLine)
    || cmp(a.symbolNames[0] ?? '', b.symbolNames[0] ?? ''),
  );
  const sourceCoverage: Array<{ readonly filePath: string; readonly startLine: number; readonly endLine: number; readonly status: 'inline' | 'retrieval-required' | 'unavailable'; readonly indexUnavailable?: boolean }> = [];
  const assignedBytes = sourceSpans.reduce((total, span) => total + Buffer.byteLength(span.snippet ?? '', 'utf-8'), 0);
  const inline = assignedBytes <= inlineBytes && assignedBytes <= maxBytes;
  const retrievalChunks = (span: ContextSourceSpan) => {
    const chunks = [];
    for (let start = span.startLine; start <= span.endLine; start += chunkLines) {
      const end = Math.min(span.endLine, start + chunkLines - 1);
      chunks.push({ filePath: span.filePath, startLine: start, endLine: end, id: `${span.filePath}:${start}-${end}` });
    }
    return chunks;
  };
  for (let i = 0; i < sourceSpans.length; i++) {
    const span = sourceSpans[i]!;
    const status = span.snippet === undefined ? 'unavailable' : inline ? 'inline' : 'retrieval-required';
    sourceCoverage.push({ filePath: span.filePath, startLine: span.startLine, endLine: span.endLine, status, ...(span.indexUnavailable ? { indexUnavailable: true } : {}) });
    sourceSpans[i] = {
      ...span,
      ...(inline ? {} : { snippet: undefined }),
      ...(status === 'retrieval-required' ? { chunks: retrievalChunks(span) } : {}),
      ...(status === 'unavailable' ? { unavailable: true } : {}),
    };
  }

  const callersMap = new Map<string, ContextNeighborRef>();
  const calleesMap = new Map<string, ContextNeighborRef>();
  const typesMap = new Map<string, ContextNeighborRef>();
  const addNeighbor = (
    map: Map<string, ContextNeighborRef>,
    direction: ContextNeighborRef['direction'],
    symbolName: string, kind: string, sourceFile: string, line: number,
    sym: SymbolRow | undefined, refKind?: string,
  ) => {
    const key = sym ? String(sym.id) : `${sourceFile}:${line}:${symbolName}`;
    if (map.has(key)) return;
    const signature = declarationSignature(sym?.signature) ?? declarationSignature(sym?.resolved_type_signature);
    map.set(key, {
      direction, symbolName, kind, sourceFile, line,
      ...(sym ? { symbolId: sym.id } : {}),
      ...(sourceFile && fileMappings[sourceFile] ? { targetFile: fileMappings[sourceFile] } : {}),
      ...(signature ? { signature } : {}),
      ...(refKind ? { refKind } : {}),
    });
  };

  for (const e of includeNeighbors ? callsFor(graph.callEdges, pinnedSourcePaths) : []) {
    if (e.callee_id === null) continue;
    const callerIn = taskSymIds.has(e.caller_id) && includesLine(e.caller_file_path, e.call_line);
    const calleeIn = taskSymIds.has(e.callee_id);
    if (calleeIn && !callerIn) {
      const sym = graph.symbolById.get(e.caller_id);
      addNeighbor(callersMap, 'caller', e.caller_name, e.caller_kind, e.caller_file_path, sym?.start_line ?? e.call_line, sym, e.call_kind);
    } else if (callerIn && !calleeIn) {
      const sym = graph.symbolById.get(e.callee_id);
      addNeighbor(calleesMap, 'callee', e.callee_name, e.callee_kind ?? sym?.kind ?? 'function', e.callee_file_path ?? '', sym?.start_line ?? e.call_line, sym, e.call_kind);
    }
  }

  const pinnedSourceSet = new Set(pinnedSourcePaths);
  for (const r of includeNeighbors ? typesFor(graph.typeRefs, pinnedSourcePaths) : []) {
    if (r.type_id === null || taskSymIds.has(r.type_id)) continue;
    const fromTask = (r.symbol_id !== null && taskSymIds.has(r.symbol_id))
      || (r.symbol_id === null && r.symbol_file_path !== null && pinnedSourceSet.has(r.symbol_file_path));
    if (!fromTask || !includesLine(r.symbol_file_path ?? '', r.ref_line)) continue;
    const sym = graph.symbolById.get(r.type_id);
    addNeighbor(typesMap, 'type', r.type_name, r.type_kind ?? sym?.kind ?? 'type', r.type_file_path ?? sym?.file_path ?? '', sym?.start_line ?? r.ref_line, sym, r.ref_kind);
  }
  for (const r of includeNeighbors ? relationshipsFor(graph.relationships, pinnedSourcePaths) : []) {
    if (r.source_symbol_id === null || r.target_symbol_id === null) continue;
    if (!taskSymIds.has(r.source_symbol_id) || taskSymIds.has(r.target_symbol_id)) continue;
    if (r.line !== null && !includesLine(graph.symbolById.get(r.source_symbol_id)?.file_path ?? '', r.line)) continue;
    const sym = graph.symbolById.get(r.target_symbol_id);
    addNeighbor(typesMap, 'type', r.target_symbol_name, r.target_kind ?? sym?.kind ?? 'type', r.target_file_path ?? sym?.file_path ?? '', sym?.start_line ?? r.line ?? 1, sym, r.relationship_type);
  }

  const mutableSpans = [...sourceSpans];
  const mutableCallers = sortNeighbors([...callersMap.values()]);
  const mutableCallees = sortNeighbors([...calleesMap.values()]);
  const mutableTypes = sortNeighbors([...typesMap.values()]);
  const mutableHints = [...buildProfileHints].sort((a, b) => cmp(a.filePath, b.filePath) || (a.line - b.line) || cmp(a.directive, b.directive));

  let truncated = mutableSpans.some((s) => s.truncated === true);
  const makePacket = (actualBytes = 0): TaskContextPacket => ({
    taskId: task.id,
    unitId: task.unitId,
    maxBytes,
    actualBytes,
    truncated,
    pinnedSourcePaths,
    sourceSpans: mutableSpans,
    assignedSourceCoverage: sourceCoverage,
    oneHopCallers: mutableCallers,
    oneHopCallees: mutableCallees,
    referencedTypes: mutableTypes,
    buildProfileHints: mutableHints,
    ...(declarations.length > 0 ? { outOfLineDeclarations: declarations } : {}),
  });

  // Optional context never evicts assignment ranges or their chunk manifest.
  for (const queue of [mutableCallers, mutableCallees, mutableTypes, mutableHints, declarations] as unknown[][]) {
    while (queue.length > 0 && byteSize(makePacket(maxBytes)) > maxBytes) {
      truncated = true;
      queue.pop();
    }
  }
  if (byteSize(makePacket(maxBytes)) > maxBytes) {
    for (const span of mutableSpans) {
      if (span.signatures.length > 0) mutableSpans[mutableSpans.indexOf(span)] = { ...span, signatures: [] };
    }
  }
  if (byteSize(makePacket(maxBytes)) > maxBytes) {
    for (let i = 0; i < mutableSpans.length; i++) {
      const span = mutableSpans[i]!;
      if (span.snippet === undefined) continue;
      mutableSpans[i] = { ...span, snippet: undefined, chunks: retrievalChunks(span) };
      sourceCoverage[i] = { ...sourceCoverage[i]!, status: 'retrieval-required' };
      truncated = true;
    }
  }
  if (byteSize(makePacket(maxBytes)) > maxBytes) {
    // Keep the exact, retrievable ranges ahead of redundant symbol metadata.
    for (const [i, span] of mutableSpans.entries()) {
      mutableSpans[i] = { ...span, symbolNames: [] };
    }
    truncated = true;
  }

  const draft = makePacket(0);
  return { ...draft, actualBytes: byteSize({ ...draft, actualBytes: byteSize(draft) }) };
}

/**
 * Deterministically build a `$0` Markdown inventory of high-fan-in intra-unit
 * shared types/enums/constants (referenced across >= 2 source files inside
 * `unit`) so Wide-Unit Step A spines expose them upfront.
 */
export function buildScipSharedTypeInventory(
  graph: SourceGraphSnapshot | undefined,
  unit: Pick<CompilationUnitSpec, 'sourceFiles'>,
) {
  if (!graph) return undefined;
  const unitFileSet = new Set(unit.sourceFiles.map((f) => normalizeSourcePath(f)));
  const refFilesByTypeId = new Map<number, Set<string>>();

  for (const ref of typesFor(graph.typeRefs, unitFileSet)) {
    if (ref.type_id === null || !ref.symbol_file_path) continue;
    const callerFile = normalizeSourcePath(ref.symbol_file_path);
    if (!unitFileSet.has(callerFile)) continue;
    const sym = graph.symbolById.get(ref.type_id);
    if (!sym) continue;
    const rawDefFile = ref.type_file_path ?? graph.pathByFileId.get(sym.file_id);
    if (!rawDefFile) continue;
    if (!unitFileSet.has(normalizeSourcePath(rawDefFile))) continue;
    let set = refFilesByTypeId.get(sym.id);
    if (!set) {
      set = new Set<string>();
      refFilesByTypeId.set(sym.id, set);
    }
    set.add(callerFile);
  }

  const ranked: Array<{ symbol: SymbolRow; file: string; refFiles: number }> = [];
  for (const [symId, refFiles] of refFilesByTypeId) {
    if (refFiles.size < 2) continue;
    const sym = graph.symbolById.get(symId);
    if (!sym) continue;
    ranked.push({
      symbol: sym,
      file: normalizeSourcePath(graph.pathByFileId.get(sym.file_id) ?? ''),
      refFiles: refFiles.size,
    });
  }
  if (ranked.length === 0) return undefined;
  ranked.sort((a, b) => (b.refFiles - a.refFiles) || cmp(a.symbol.name, b.symbol.name)
    || cmp(a.file, b.file) || a.symbol.start_line - b.symbol.start_line);

  const lines = [
    'High-fan-in intra-unit shared types/enums/constants referenced across multiple source files in this unit (define their crate-internal equivalents in the Step A spine so parallel Step B leaves can import them directly without spine evolution):',
  ];
  const selected = ranked.slice(0, 60);
  for (const { symbol, file, refFiles } of selected) {
    lines.push(
      `- \`${symbol.name}\` (${symbol.kind}, ${refFiles} files, from \`${file}\`)`,
    );
  }
  return {
    markdown: lines.join('\n'),
    assignment: {
      sourceFiles: [...new Set(selected.map(item => item.file))].sort(cmp),
      ...freezeSourceAssignment(selected.map(item => item.symbol)),
    },
  };
}
