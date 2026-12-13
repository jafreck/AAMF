/**
 * Deterministic `$0` Lore 1-Hop Context Slicer.
 *
 * Builds a bounded, reproducible `TaskContextPacket` containing assigned source
 * spans, 1-hop callers/callees/types with target path mappings, `#ifdef` /
 * preprocessor build-profile hints, and pinned skeleton paths/interfaces.
 *
 * @module analysis/context-slicer
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SymbolRow } from '@jafreck/lore';
import type { MigrationSpec, SourceBuildProfile, TaskSpec } from '../spec/index.js';
import { normalizeSourcePath, type SourceGraphSnapshot } from './source-index.js';

export const DEFAULT_CONTEXT_MAX_BYTES = 64 * 1024;
const DEFAULT_MAX_SNIPPET_LINES = 300;
export const DEFAULT_TARGET_API_SIGNATURES_MAX_BYTES = 16 * 1024;

export interface ContextSourceSpan {
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly symbolNames: readonly string[];
  readonly signatures: readonly string[];
  readonly snippet?: string;
  readonly truncated?: boolean;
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
  readonly spec?: Pick<MigrationSpec, 'source'>;
  readonly buildProfiles?: readonly SourceBuildProfile[];
  readonly maxBytes?: number;
  readonly maxSnippetLinesPerSpan?: number;
  readonly fileMappings?: Readonly<Record<string, string>>;
  readonly readFileText?: (relativePath: string) => string | undefined;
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

const PREPROCESSOR_RE =
  /^\s*(?:#\s*(?:if|ifdef|ifndef|elif|define|undef)\b.*|#\[\s*cfg\s*\(.*\)\]|\/\/\s*(?:go:build|\+build)\b.*)/;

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
): PreprocessorProfileHint[] {
  if (declared.length === 0) return [];
  const hints: PreprocessorProfileHint[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (!PREPROCESSOR_RE.test(raw)) continue;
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

function sliceLines(content: string | undefined, startLine: number, endLine: number, maxLines: number) {
  if (content === undefined) return { truncated: false };
  const all = content.split(/\r?\n/);
  const slice = all.slice(Math.max(0, startLine - 1), Math.min(all.length, Math.max(startLine, endLine)));
  if (slice.length > maxLines) {
    return { snippet: `${slice.slice(0, maxLines).join('\n')}\n/* ... truncated (${slice.length - maxLines} more lines) ... */`, truncated: true };
  }
  return { snippet: slice.join('\n'), truncated: false };
}

function buildSpans(
  filePath: string, symbols: readonly SymbolRow[], content: string | undefined, maxSnippetLines: number,
  ranges?: TaskSpec['sourceRanges'],
): ContextSourceSpan[] {
  if (symbols.length === 0 && !ranges?.length) {
    const total = content ? content.split(/\r?\n/).length : 1;
    const sliced = sliceLines(content, 1, total, maxSnippetLines);
    return [{
      filePath, startLine: 1, endLine: Math.max(1, total), symbolNames: [], signatures: [],
      ...(sliced.snippet !== undefined ? { snippet: sliced.snippet } : {}),
      ...(sliced.truncated ? { truncated: true } : {}),
    }];
  }
  const sorted = [...symbols].sort((a, b) => (a.start_line - b.start_line) || (a.end_line - b.end_line) || cmp(a.name, b.name));
  const merged: Array<{ startLine: number; endLine: number; symbols: SymbolRow[] }> =
    (ranges ?? []).map((range) => ({
      startLine: range.startLine,
      endLine: range.endLine,
      symbols: sorted.filter((s) => s.start_line <= range.endLine && s.end_line >= range.startLine),
    }));
  for (const s of ranges?.length ? [] : sorted) {
    const endLine = Math.max(s.start_line, s.end_line);
    const prev = merged[merged.length - 1];
    if (prev && s.start_line <= prev.endLine + 1) { prev.endLine = Math.max(prev.endLine, endLine); prev.symbols.push(s); }
    else merged.push({ startLine: s.start_line, endLine, symbols: [s] });
  }
  return merged.map((g) => {
    const sliced = sliceLines(content, g.startLine, g.endLine, maxSnippetLines);
    return {
      filePath,
      startLine: g.startLine,
      endLine: g.endLine,
      symbolNames: [...new Set(g.symbols.map((s) => s.name))].sort(cmp),
      signatures: [...new Set(g.symbols.map((s) => s.signature ?? s.resolved_type_signature).filter((v): v is string => !!v?.trim()))].sort(cmp),
      ...(sliced.snippet !== undefined ? { snippet: sliced.snippet } : {}),
      ...(sliced.truncated ? { truncated: true } : {}),
    };
  });
}

const sortNeighbors = (items: ContextNeighborRef[]): ContextNeighborRef[] =>
  items.sort((a, b) => cmp(a.sourceFile, b.sourceFile) || (a.line - b.line) || cmp(a.symbolName, b.symbolName) || cmp(a.kind, b.kind));

/** Deterministically slice bounded 1-hop context for `task` from `graph`. */
export function sliceTaskContext(
  task: TaskSpec,
  graph: SourceGraphSnapshot,
  options: ContextSlicerOptions = {},
): TaskContextPacket {
  const maxBytes = Math.max(512, options.maxBytes ?? DEFAULT_CONTEXT_MAX_BYTES);
  const maxSnippetLines = options.maxSnippetLinesPerSpan ?? DEFAULT_MAX_SNIPPET_LINES;
  const readText = (relPath: string): string | undefined => {
    if (options.readFileText) return options.readFileText(relPath);
    if (!options.sourceRoot) return undefined;
    try { return readFileSync(join(options.sourceRoot, relPath), 'utf-8'); } catch { return undefined; }
  };

  const fileMappings: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.fileMappings ?? {})) fileMappings[normalizeSourcePath(k)] = normalizeSourcePath(v);

  const pinnedSourcePaths = [...new Set(task.sourceFiles.map((f) => normalizeSourcePath(f)))].sort(cmp);

  const taskSymNames = new Set(task.symbolNames);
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
    const matched = taskSymNames.size > 0 ? fileSyms.filter((s) => taskSymNames.has(s.name)) : fileSyms;
    const ranges = rangesByFile.get(fp);
    const assigned = (matched.length > 0 ? matched : fileSyms).filter((s) =>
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

    const content = readText(fp);
    sourceSpans.push(...buildSpans(fp, assigned, content, maxSnippetLines, ranges));
    if (content !== undefined && declaredProfiles.length > 0) {
      buildProfileHints.push(...extractPreprocessorHints(fp, content, declaredProfiles));
    }
  }

  sourceSpans.sort((a, b) =>
    cmp(a.filePath, b.filePath) || (a.startLine - b.startLine) || (a.endLine - b.endLine)
    || cmp(a.symbolNames[0] ?? '', b.symbolNames[0] ?? ''),
  );

  const callersMap = new Map<string, ContextNeighborRef>();
  const calleesMap = new Map<string, ContextNeighborRef>();
  const typesMap = new Map<string, ContextNeighborRef>();
  const addNeighbor = (
    map: Map<string, ContextNeighborRef>,
    direction: ContextNeighborRef['direction'],
    symbolName: string, kind: string, sourceFile: string, line: number,
    sym: SymbolRow | undefined, refKind?: string,
  ) => {
    const key = `${sourceFile}:${line}:${symbolName}`;
    if (map.has(key)) return;
    const signature = sym?.signature ?? sym?.resolved_type_signature ?? undefined;
    map.set(key, {
      direction, symbolName, kind, sourceFile, line,
      ...(sourceFile && fileMappings[sourceFile] ? { targetFile: fileMappings[sourceFile] } : {}),
      ...(signature ? { signature } : {}),
      ...(refKind ? { refKind } : {}),
    });
  };

  for (const e of graph.callEdges) {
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
  for (const r of graph.typeRefs) {
    if (r.type_id === null || taskSymIds.has(r.type_id)) continue;
    const fromTask = (r.symbol_id !== null && taskSymIds.has(r.symbol_id))
      || (r.symbol_id === null && r.symbol_file_path !== null && pinnedSourceSet.has(r.symbol_file_path));
    if (!fromTask || !includesLine(r.symbol_file_path ?? '', r.ref_line)) continue;
    const sym = graph.symbolById.get(r.type_id);
    addNeighbor(typesMap, 'type', r.type_name, r.type_kind ?? sym?.kind ?? 'type', r.type_file_path ?? sym?.file_path ?? '', sym?.start_line ?? r.ref_line, sym, r.ref_kind);
  }
  for (const r of graph.relationships) {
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
    oneHopCallers: mutableCallers,
    oneHopCallees: mutableCallees,
    referencedTypes: mutableTypes,
    buildProfileHints: mutableHints,
    ...(declarations.length > 0 ? { outOfLineDeclarations: declarations } : {}),
  });

  // Step 1: Progressively truncate or drop source snippets while keeping line ranges and signatures.
  if (byteSize(makePacket(maxBytes)) > maxBytes) {
    truncated = true;
    for (let i = mutableSpans.length - 1; i >= 0 && byteSize(makePacket(maxBytes)) > maxBytes; i--) {
      const span = mutableSpans[i]!;
      if (span.snippet === undefined) continue;
      const excess = byteSize(makePacket(maxBytes)) - maxBytes;
      const keep = Math.max(0, span.snippet.length - excess - 64);
      if (keep >= 80) {
        mutableSpans[i] = { ...span, snippet: `${span.snippet.slice(0, keep)}\n/* ... truncated to fit ${maxBytes}B budget ... */`, truncated: true };
      } else {
        const { snippet: _removed, ...rest } = span;
        mutableSpans[i] = { ...rest, truncated: true };
      }
    }
  }

  // Step 2: Drop trailing non-pinned items if still over budget.
  for (const queue of [mutableCallers, mutableCallees, mutableTypes, mutableHints, mutableSpans, declarations] as unknown[][]) {
    while (queue.length > 0 && byteSize(makePacket(maxBytes)) > maxBytes) {
      truncated = true;
      queue.pop();
    }
  }

  const draft = makePacket(0);
  return { ...draft, actualBytes: byteSize({ ...draft, actualBytes: byteSize(draft) }) };
}

export interface TargetApiSignatureFile {
  readonly path: string;
  readonly content: string;
}

export interface ExtractTargetApiSignaturesOptions {
  readonly maxBytes?: number;
  readonly includePackageInternal?: boolean;
}

const PUBLIC_DECL_RE =
  /^\s*(?:pub(?:\s*\(\s*(?:crate|super|in\s+[^)]+)\s*\))?\s+(?:(?:async|unsafe|const)\s+)*(?:extern\s+"[^"]+"\s+)?(?:fn|struct|enum|trait|type|const|static|mod|use)\b|export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let)\b|func\s+(?:\([^)]*\)\s+)?[A-Z][A-Za-z0-9_]*\b|type\s+[A-Z][A-Za-z0-9_]*\s+(?:struct|interface)\b|(?:public|protected)\s+(?:static\s+|abstract\s+|final\s+|sealed\s+|async\s+|readonly\s+|virtual\s+|override\s+)*(?:class|interface|struct|enum|record|void|[A-Za-z_][A-Za-z0-9_<>,?[\]\s]*\s+[A-Za-z_][A-Za-z0-9_]*\s*\()|(?:def|class)\s+[A-Za-z][A-Za-z0-9_]*\b)/;
const PACKAGE_INTERNAL_RE = /^\s*pub\s*\(\s*(?:crate|super|in\s+[^)]+)\s*\)/;
const TEST_ATTR_RE = /^\s*#\[\s*(?:cfg\s*\(\s*test\s*\)|test)\s*\]/;

/**
 * Deterministically extract compact public (and optionally package-internal)
 * declaration signatures from compiled target files so Implementer sessions see
 * exact live upstream/spine APIs without guessing imports or visibility.
 */
export function extractTargetApiSignatures(
  files: readonly TargetApiSignatureFile[],
  options: ExtractTargetApiSignaturesOptions = {},
): string {
  const maxBytes = Math.max(512, options.maxBytes ?? DEFAULT_TARGET_API_SIGNATURES_MAX_BYTES);
  const includeInternal = options.includePackageInternal ?? false;
  const sorted = [...files].sort((a, b) => cmp(a.path, b.path));
  const sections: string[] = [];
  let totalBytes = 0;

  for (const file of sorted) {
    const lines = file.content.split(/\r?\n/);
    const decls: string[] = [];
    let cfgTestPending = false;
    let cfgTestBraceDepth = 0;
    const countBraces = (s: string): number => {
      let delta = 0;
      for (let k = 0; k < s.length; k++) {
        if (s[k] === '{') delta += 1;
        else if (s[k] === '}') delta -= 1;
      }
      return delta;
    };
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!;
      const trimmed = raw.trim();
      if (cfgTestBraceDepth > 0) {
        cfgTestBraceDepth = Math.max(0, cfgTestBraceDepth + countBraces(raw));
        continue;
      }
      if (TEST_ATTR_RE.test(raw)) {
        if (/cfg\s*\(\s*test\s*\)/.test(raw)) cfgTestPending = true;
        continue;
      }
      if (cfgTestPending) {
        if (!trimmed || trimmed.startsWith('#[') || trimmed.startsWith('//')) continue;
        const braceDelta = countBraces(raw);
        if (raw.includes('{')) {
          cfgTestPending = false;
          cfgTestBraceDepth = Math.max(0, braceDelta);
        } else if (trimmed.endsWith(';')) {
          cfgTestPending = false;
        }
        continue;
      }
      if (!PUBLIC_DECL_RE.test(raw)) continue;
      if (!includeInternal && PACKAGE_INTERNAL_RE.test(raw)) continue;
      let joined = trimmed;
      let parenDelta = (joined.match(/\(/g)?.length ?? 0) - (joined.match(/\)/g)?.length ?? 0);
      let extra = 0;
      while (parenDelta > 0 && extra < 4 && i + 1 < lines.length && !joined.endsWith('{') && !joined.endsWith(';')) {
        i += 1;
        extra += 1;
        const nextTrimmed = lines[i]!.trim();
        joined = `${joined} ${nextTrimmed}`;
        parenDelta += (nextTrimmed.match(/\(/g)?.length ?? 0) - (nextTrimmed.match(/\)/g)?.length ?? 0);
      }
      const cleaned = joined.replace(/\s*\{\s*$/, '').replace(/\s+/g, ' ').trim();
      if (cleaned.length > 0) {
        decls.push(cleaned.length <= 240 ? cleaned : `${cleaned.slice(0, 237)}...`);
      }
    }
    if (decls.length === 0) continue;
    const block = `### \`${file.path}\`\n${decls.map((d) => `- \`${d}\``).join('\n')}`;
    const blockBytes = Buffer.byteLength(block, 'utf-8') + 2;
    if (totalBytes + blockBytes > maxBytes) {
      if (sections.length === 0) {
        sections.push(`${block.slice(0, Math.max(128, maxBytes - 48))}\n... [truncated]`);
      } else {
        sections.push('... [additional target API signatures truncated to budget]');
      }
      break;
    }
    sections.push(block);
    totalBytes += blockBytes;
  }

  return sections.join('\n\n');
}
