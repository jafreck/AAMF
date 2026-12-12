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

export const DEFAULT_CONTEXT_MAX_BYTES = 24 * 1024;
export const DEFAULT_UNIT_BOUNDARY_MAX_BYTES = 16 * 1024;
const DEFAULT_MAX_SNIPPET_LINES = 120;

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

export interface SkeletonInterfaceRef {
  readonly filePath: string;
  readonly unitId?: string;
  readonly signatures?: readonly string[];
}

export interface ContextSlicerOptions {
  readonly sourceRoot?: string;
  readonly spec?: Pick<MigrationSpec, 'source'>;
  readonly buildProfiles?: readonly SourceBuildProfile[];
  readonly maxBytes?: number;
  readonly maxSnippetLinesPerSpan?: number;
  readonly fileMappings?: Readonly<Record<string, string>>;
  readonly skeletonFiles?: readonly string[];
  readonly skeletonInterfaces?: readonly SkeletonInterfaceRef[];
  readonly readFileText?: (relativePath: string) => string | undefined;
}

export interface TaskContextPacket {
  readonly taskId: string;
  readonly unitId: string;
  readonly maxBytes: number;
  readonly actualBytes: number;
  readonly truncated: boolean;
  readonly pinnedSourcePaths: readonly string[];
  readonly pinnedSkeletonPaths: readonly string[];
  readonly sourceSpans: readonly ContextSourceSpan[];
  readonly oneHopCallers: readonly ContextNeighborRef[];
  readonly oneHopCallees: readonly ContextNeighborRef[];
  readonly referencedTypes: readonly ContextNeighborRef[];
  readonly buildProfileHints: readonly PreprocessorProfileHint[];
  readonly skeletonInterfaces: readonly SkeletonInterfaceRef[];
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
  const pinnedSkeletonPaths = [...new Set([
    ...(options.skeletonFiles ?? []),
    ...(options.skeletonInterfaces ?? []).map((s) => s.filePath),
  ].map((p) => normalizeSourcePath(p)))].sort(cmp);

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
  const mutableSkeletons: SkeletonInterfaceRef[] = [...(options.skeletonInterfaces ?? [])]
    .map((s) => ({
      filePath: normalizeSourcePath(s.filePath),
      ...(s.unitId ? { unitId: s.unitId } : {}),
      ...(s.signatures ? { signatures: [...s.signatures].sort(cmp) } : {}),
    }))
    .sort((a, b) => cmp(a.filePath, b.filePath));

  let truncated = mutableSpans.some((s) => s.truncated === true);
  const makePacket = (actualBytes = 0): TaskContextPacket => ({
    taskId: task.id,
    unitId: task.unitId,
    maxBytes,
    actualBytes,
    truncated,
    pinnedSourcePaths,
    pinnedSkeletonPaths,
    sourceSpans: mutableSpans,
    oneHopCallers: mutableCallers,
    oneHopCallees: mutableCallees,
    referencedTypes: mutableTypes,
    buildProfileHints: mutableHints,
    skeletonInterfaces: mutableSkeletons,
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
  for (const queue of [mutableCallers, mutableCallees, mutableTypes, mutableHints, mutableSkeletons, mutableSpans, declarations] as unknown[][]) {
    while (queue.length > 0 && byteSize(makePacket(maxBytes)) > maxBytes) {
      truncated = true;
      queue.pop();
    }
  }

  const draft = makePacket(0);
  return { ...draft, actualBytes: byteSize({ ...draft, actualBytes: byteSize(draft) }) };
}

// ─── Stage 2 Unit Boundary Context Slicer ($0 Lore) ──────────────────────────

export interface BoundaryUnitLike {
  readonly id: string;
  readonly sourceFiles: readonly string[];
  readonly dependsOn: readonly string[];
}

export interface OutboundBoundarySymbol {
  readonly name: string;
  readonly kind: string;
  readonly signature?: string;
  readonly sourceFile: string;
}

export interface InboundBoundarySymbol {
  readonly name: string;
  readonly kind: string;
  readonly signature?: string;
  readonly sourceFile: string;
  readonly refCount: number;
}

export interface UpstreamSkeletonExcerpt {
  readonly filePath: string;
  readonly content: string;
  readonly truncated?: boolean;
}

export interface UnitBoundaryContextOptions {
  readonly maxBytes?: number;
  readonly upstreamSkeletons?: Readonly<Record<string, string>>;
}

export interface UnitBoundaryContextPacket {
  readonly unitId: string;
  readonly maxBytes: number;
  readonly actualBytes: number;
  readonly truncated: boolean;
  readonly outboundByUnit: Readonly<Record<string, readonly OutboundBoundarySymbol[]>>;
  readonly inboundSurface: readonly InboundBoundarySymbol[];
  readonly upstreamSkeletonExcerpts: readonly UpstreamSkeletonExcerpt[];
}

function collectPrerequisiteUnits(
  unit: BoundaryUnitLike,
  allUnits: readonly BoundaryUnitLike[],
): Set<string> {
  const byId = new Map<string, BoundaryUnitLike>(allUnits.map((u) => [u.id, u]));
  const prereqs = new Set<string>();
  const queue = [...unit.dependsOn];
  while (queue.length > 0) {
    const depId = queue.shift()!;
    if (depId === unit.id || prereqs.has(depId)) continue;
    prereqs.add(depId);
    const dep = byId.get(depId);
    if (dep) {
      for (const parentDep of dep.dependsOn) {
        if (!prereqs.has(parentDep)) queue.push(parentDep);
      }
    }
  }
  return prereqs;
}

/**
 * Pure `$0` deterministic cross-unit boundary context slicer for Stage 2
 * `contract-designer`.
 *
 * Extracts:
 * 1. Outbound cross-unit calls & type refs into prerequisite units (grouped by target unit).
 * 2. Inbound cross-unit API surface referenced by downstream units (ranked by refCount).
 * 3. Bounded excerpts of compiled upstream skeleton files already materialized on disk.
 */
export function sliceUnitBoundaryContext(
  unit: BoundaryUnitLike,
  allUnits: readonly BoundaryUnitLike[],
  graph: SourceGraphSnapshot,
  options: UnitBoundaryContextOptions = {},
): UnitBoundaryContextPacket {
  const maxBytes = Math.max(512, options.maxBytes ?? DEFAULT_UNIT_BOUNDARY_MAX_BYTES);

  const fileToUnit = new Map<string, string>();
  for (const u of allUnits) {
    for (const f of u.sourceFiles) {
      fileToUnit.set(normalizeSourcePath(f), u.id);
    }
  }

  const unitFiles = new Set<string>(unit.sourceFiles.map((f) => normalizeSourcePath(f)));
  const prereqUnits = collectPrerequisiteUnits(unit, allUnits);

  const unitSymIds = new Set<number>();
  for (const fp of unitFiles) {
    for (const sym of graph.symbolsByFile.get(fp) ?? []) {
      unitSymIds.add(sym.id);
    }
  }

  const outboundMaps = new Map<string, Map<string, OutboundBoundarySymbol>>();
  const recordOutbound = (
    symId: number | null,
    fallbackName: string,
    fallbackKind: string,
    fallbackFile: string,
  ): void => {
    const sym = symId !== null ? graph.symbolById.get(symId) : undefined;
    const rawFile = sym?.file_path ?? fallbackFile;
    if (!rawFile) return;
    const targetFile = normalizeSourcePath(rawFile);
    const targetUnit = fileToUnit.get(targetFile);
    if (!targetUnit || targetUnit === unit.id || !prereqUnits.has(targetUnit)) return;

    const name = sym?.name ?? fallbackName;
    const kind = sym?.kind ?? fallbackKind;
    const signature = sym?.signature ?? sym?.resolved_type_signature ?? undefined;
    const unitMap = outboundMaps.get(targetUnit) ?? new Map<string, OutboundBoundarySymbol>();
    const key = `${targetFile}:${name}:${kind}`;
    if (!unitMap.has(key)) {
      unitMap.set(key, {
        name,
        kind,
        ...(signature ? { signature } : {}),
        sourceFile: targetFile,
      });
    }
    outboundMaps.set(targetUnit, unitMap);
  };

  const inboundCounts = new Map<
    number,
    { name: string; kind: string; signature?: string; sourceFile: string; refCount: number }
  >();
  const recordInbound = (symId: number, callerFileRaw: string | null | undefined): void => {
    if (!callerFileRaw || !unitSymIds.has(symId)) return;
    const callerFile = normalizeSourcePath(callerFileRaw);
    const callerUnit = fileToUnit.get(callerFile);
    if (!callerUnit || callerUnit === unit.id) return;

    const existing = inboundCounts.get(symId);
    if (existing) {
      existing.refCount += 1;
      return;
    }
    const sym = graph.symbolById.get(symId);
    if (!sym) return;
    const signature = sym.signature ?? sym.resolved_type_signature ?? undefined;
    inboundCounts.set(symId, {
      name: sym.name,
      kind: sym.kind,
      ...(signature ? { signature } : {}),
      sourceFile: sym.file_path ? normalizeSourcePath(sym.file_path) : '',
      refCount: 1,
    });
  };

  for (const e of graph.callEdges) {
    if (e.callee_id === null) continue;
    const callerIn =
      unitSymIds.has(e.caller_id) || unitFiles.has(normalizeSourcePath(e.caller_file_path));
    const calleeIn = unitSymIds.has(e.callee_id);
    if (callerIn && !calleeIn) {
      recordOutbound(
        e.callee_id,
        e.callee_name,
        e.callee_kind ?? 'function',
        e.callee_file_path ?? '',
      );
    } else if (calleeIn && !callerIn) {
      recordInbound(e.callee_id, e.caller_file_path);
    }
  }

  for (const r of graph.typeRefs) {
    if (r.type_id === null) continue;
    const refFile =
      r.symbol_file_path ?? (r.symbol_id !== null ? graph.symbolById.get(r.symbol_id)?.file_path : null);
    const fromUnit =
      (r.symbol_id !== null && unitSymIds.has(r.symbol_id))
      || (refFile !== null && refFile !== undefined && unitFiles.has(normalizeSourcePath(refFile)));
    const targetIn = unitSymIds.has(r.type_id);

    if (fromUnit && !targetIn) {
      recordOutbound(r.type_id, r.type_name, r.type_kind ?? 'type', r.type_file_path ?? '');
    } else if (targetIn && !fromUnit) {
      recordInbound(r.type_id, refFile);
    }
  }

  for (const r of graph.relationships) {
    if (r.source_symbol_id === null || r.target_symbol_id === null) continue;
    const srcIn = unitSymIds.has(r.source_symbol_id);
    const dstIn = unitSymIds.has(r.target_symbol_id);
    if (srcIn && !dstIn) {
      recordOutbound(
        r.target_symbol_id,
        r.target_symbol_name,
        r.target_kind ?? 'type',
        r.target_file_path ?? '',
      );
    } else if (dstIn && !srcIn) {
      const srcSym = graph.symbolById.get(r.source_symbol_id);
      recordInbound(r.target_symbol_id, srcSym?.file_path ?? r.source_file_path);
    }
  }

  const mutableOutbound: Record<string, OutboundBoundarySymbol[]> = {};
  for (const targetUnitId of [...outboundMaps.keys()].sort(cmp)) {
    mutableOutbound[targetUnitId] = [...outboundMaps.get(targetUnitId)!.values()].sort(
      (a, b) => cmp(a.sourceFile, b.sourceFile) || cmp(a.name, b.name) || cmp(a.kind, b.kind),
    );
  }

  const mutableInbound: InboundBoundarySymbol[] = [...inboundCounts.values()].sort(
    (a, b) =>
      (b.refCount - a.refCount)
      || cmp(a.sourceFile, b.sourceFile)
      || cmp(a.name, b.name)
      || cmp(a.kind, b.kind),
  );

  const mutableExcerpts: UpstreamSkeletonExcerpt[] = Object.entries(options.upstreamSkeletons ?? {})
    .map(([filePath, content]) => ({
      filePath: normalizeSourcePath(filePath),
      content,
    }))
    .sort((a, b) => cmp(a.filePath, b.filePath));

  let truncated = false;
  const makePacket = (actualBytes = 0): UnitBoundaryContextPacket => ({
    unitId: unit.id,
    maxBytes,
    actualBytes,
    truncated,
    outboundByUnit: mutableOutbound,
    inboundSurface: mutableInbound,
    upstreamSkeletonExcerpts: mutableExcerpts,
  });

  // Step 1: Progressively trim or drop upstream skeleton excerpts first to preserve Lore signatures.
  if (byteSize(makePacket(maxBytes)) > maxBytes) {
    truncated = true;
    for (let i = mutableExcerpts.length - 1; i >= 0 && byteSize(makePacket(maxBytes)) > maxBytes; i--) {
      const excerpt = mutableExcerpts[i]!;
      const excess = byteSize(makePacket(maxBytes)) - maxBytes;
      const keep = Math.max(0, excerpt.content.length - excess - 72);
      if (keep >= 80) {
        mutableExcerpts[i] = {
          filePath: excerpt.filePath,
          content: `${excerpt.content.slice(0, keep)}\n/* ... truncated to fit ${maxBytes}B budget ... */`,
          truncated: true,
        };
      } else {
        mutableExcerpts.pop();
      }
    }
  }

  // Step 2: If still over budget, drop trailing outbound symbols (by reverse unit key) then lowest-rank inbound symbols.
  const unitKeysDesc = Object.keys(mutableOutbound).sort((a, b) => cmp(b, a));
  for (const unitKey of unitKeysDesc) {
    const list = mutableOutbound[unitKey]!;
    while (list.length > 0 && byteSize(makePacket(maxBytes)) > maxBytes) {
      truncated = true;
      list.pop();
    }
    if (list.length === 0) {
      delete mutableOutbound[unitKey];
    }
  }

  while (mutableInbound.length > 0 && byteSize(makePacket(maxBytes)) > maxBytes) {
    truncated = true;
    mutableInbound.pop();
  }

  const draft = makePacket(0);
  return { ...draft, actualBytes: byteSize({ ...draft, actualBytes: byteSize(draft) }) };
}
