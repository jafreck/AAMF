/**
 * @module flow/steps/parity-context-bundler
 *
 * Stateless, deterministic, language-agnostic cited-excerpt and shadow-Git
 * unified-diff bundler for Phase 4 `parity-failure-resolver` and
 * `parity-verifier [parity-recheck]` invocations.
 */

import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { InlineContextSection } from '../../agents/scenarios/common.js';
import type { TargetChangeSetManager } from '../../core/target-change-set.js';
import { isPathInsideRoot } from '../../util/fs.js';

/** Default line context expanded above and below each cited line range. */
export const DEFAULT_EXCERPT_CONTEXT_LINES = 30;

/** Default bounded head excerpt length when a citation has no explicit line range. */
export const DEFAULT_BARE_FILE_FALLBACK_LINES = 60;

/** Default UTF-8 byte budget for `parity-failure-resolver` cited source + target excerpts. */
export const DEFAULT_RESOLVER_EXCERPTS_MAX_BYTES = 10 * 1024;

/** Default UTF-8 byte budget for `parity-verifier [parity-recheck]` diff + cited source excerpts. */
export const DEFAULT_RECHECK_BUNDLE_MAX_BYTES = 9 * 1024;

const MAX_READABLE_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_CHECK_BYTES = 8 * 1024;

export interface ParityIssueLocationInput {
  severity?: string;
  sourceLocation?: string;
  targetLocation?: string;
}

export interface ParsedCitedLocation {
  filePath: string;
  startLine?: number;
  endLine?: number;
}

export interface LineWindow {
  startLine: number;
  endLine: number;
}

export interface ExcerptBundleOptions {
  contextLines?: number;
  bareFileFallbackLines?: number;
  maxBytes?: number;
  projectRoot?: string;
}

export interface ExcerptBundleResult {
  content: string;
  truncated: boolean;
  fileCount: number;
}

export interface ResolverBundleInput {
  parityIssues: readonly ParityIssueLocationInput[];
  sourceRoot: string;
  targetRoot: string;
  projectRoot?: string;
  contextLines?: number;
  bareFileFallbackLines?: number;
  maxBytes?: number;
}

export interface RecheckBundleInput {
  priorIssues: readonly ParityIssueLocationInput[];
  sourceRoot: string;
  targetRoot: string;
  projectRoot?: string;
  targetChanges?: Pick<TargetChangeSetManager, 'diffTreesUnified'>;
  preResolveTree?: string;
  postResolveTree?: string;
  diffPaths?: readonly string[];
  contextLines?: number;
  diffContextLines?: number;
  bareFileFallbackLines?: number;
  maxBytes?: number;
}

interface PreparedFileWindows {
  displayPath: string;
  totalLines: number;
  lines: string[];
  windows: LineWindow[];
}

function sliceUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf-8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString('utf-8');
}

function chooseMarkdownFence(content: string): string {
  const matches = content.match(/`{3,}/g);
  if (!matches) return '```';
  const maxRun = matches.reduce((max, run) => Math.max(max, run.length), 3);
  return '`'.repeat(maxRun + 1);
}

function isBlockingIssue(issue: ParityIssueLocationInput): boolean {
  return issue.severity !== 'minor';
}

function isWindowsDrivePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value);
}

/**
 * Parse a `sourceLocation` or `targetLocation` citation string into a file path
 * and optional 1-based inclusive `[startLine, endLine]` range.
 *
 * Supported formats include:
 * - `path/to/file.c:120-145`
 * - `path/to/file.c:120`
 * - `path/to/file.c:L120-L145` / `path/to/file.c#L120-L145`
 * - `path/to/file.c:120:4-145:10`
 * - `path/to/file.c (lines 120-145)` / `path/to/file.c (L120-L145)`
 * - Windows drive prefixes (`C:\repo\file.c:120-145`, `C:/repo/file.c`)
 * - Bare file paths with no line range (`path/to/file.c`)
 */
export function parseCitedLocation(raw: string): ParsedCitedLocation | undefined {
  const trimmed = raw.trim().replace(/^[`'"]+|[`'"]+$/g, '').trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;

  const normalizeRange = (rawStart: string, rawEnd?: string): { startLine: number; endLine: number } => {
    const parsedStart = Number.parseInt(rawStart, 10);
    const parsedEnd = rawEnd !== undefined ? Number.parseInt(rawEnd, 10) : parsedStart;
    const lo = Math.min(parsedStart, parsedEnd);
    const hi = Math.max(parsedStart, parsedEnd);
    const startLine = Math.max(1, lo);
    const endLine = Math.max(startLine, hi);
    return { startLine, endLine };
  };

  // Parenthetical suffix: `path/to/file.c (lines 120-145)` or `path/to/file.c (L120)`
  const parenMatch = trimmed.match(
    /^(.+?)\s*\(\s*(?:lines?\s+|L)?(\d+)(?::\d+)?(?:\s*[-–—]\s*L?(\d+)(?::\d+)?)?\s*\)$/i,
  );
  if (parenMatch && parenMatch[1]?.trim()) {
    const { startLine, endLine } = normalizeRange(parenMatch[2]!, parenMatch[3]);
    return { filePath: parenMatch[1].trim(), startLine, endLine };
  }

  // Standard colon/hash suffix: `:120-145`, `:120`, `:L120-L145`, `#L120-L145`, `:120:5-145:9`
  const suffixMatch = trimmed.match(
    /^(.+?)[:#]L?(\d+)(?::\d+)?(?:\s*[-–—]\s*L?(\d+)(?::\d+)?)?$/i,
  );
  if (suffixMatch) {
    const candidatePath = suffixMatch[1]!.trim();
    // Guard against misparsing a bare Windows drive letter like `C:` as the file path.
    if (candidatePath.length > 0 && !/^[A-Za-z]$/.test(candidatePath)) {
      const { startLine, endLine } = normalizeRange(suffixMatch[2]!, suffixMatch[3]);
      return { filePath: candidatePath, startLine, endLine };
    }
  }

  return { filePath: trimmed };
}

/**
 * Merge overlapping or adjacent 1-based inclusive line windows into sorted,
 * disjoint intervals.
 */
export function mergeLineWindows(windows: readonly LineWindow[]): LineWindow[] {
  if (windows.length <= 1) {
    return windows.map(w => ({ startLine: w.startLine, endLine: w.endLine }));
  }
  const sorted = [...windows].sort((a, b) =>
    a.startLine !== b.startLine ? a.startLine - b.startLine : a.endLine - b.endLine,
  );
  const merged: LineWindow[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const current = merged[merged.length - 1]!;
    const next = sorted[i]!;
    if (next.startLine <= current.endLine + 1) {
      current.endLine = Math.max(current.endLine, next.endLine);
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

async function resolveVerifiedFileInsideRoot(
  candidateAbs: string,
  realRoot: string,
): Promise<{ absPath: string; displayPath: string } | undefined> {
  let realCandidate: string;
  try {
    realCandidate = await realpath(candidateAbs);
  } catch {
    return undefined;
  }

  if (!isPathInsideRoot(realRoot, realCandidate)) return undefined;

  try {
    const targetStat = await lstat(realCandidate);
    if (!targetStat.isFile() || targetStat.size > MAX_READABLE_FILE_BYTES) return undefined;
  } catch {
    return undefined;
  }

  const rel = relative(realRoot, realCandidate).replaceAll('\\', '/');
  if (!rel || rel === '.' || rel.startsWith('..')) return undefined;
  return { absPath: realCandidate, displayPath: rel };
}

/**
 * Resolve a cited path strictly inside `rootDir` (blocking traversal and
 * symlink escapes outside `rootDir`). When `projectRoot` is provided, paths
 * relative to `projectRoot` that still resolve inside `rootDir` are accepted.
 */
export async function resolveSafeFilePath(
  rawFilePath: string,
  rootDir: string,
  projectRoot?: string,
): Promise<{ absPath: string; displayPath: string } | undefined> {
  const trimmed = rawFilePath.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  if (process.platform !== 'win32' && isWindowsDrivePath(trimmed)) return undefined;

  const rootAbs = resolve(rootDir);
  let realRoot: string;
  try {
    realRoot = await realpath(rootAbs);
  } catch {
    return undefined;
  }

  const normalizedInput = isWindowsDrivePath(trimmed) ? trimmed : trimmed.replaceAll('\\', '/');
  const primaryCandidate = isAbsolute(normalizedInput)
    ? resolve(normalizedInput)
    : resolve(rootAbs, normalizedInput);
  const primaryMatch = await resolveVerifiedFileInsideRoot(primaryCandidate, realRoot);
  if (primaryMatch) return primaryMatch;

  if (projectRoot && !isAbsolute(normalizedInput)) {
    const projectCandidate = resolve(projectRoot, normalizedInput);
    return resolveVerifiedFileInsideRoot(projectCandidate, realRoot);
  }

  return undefined;
}

async function prepareCitedFileWindows(
  locations: readonly string[],
  rootDir: string,
  options?: Pick<ExcerptBundleOptions, 'contextLines' | 'bareFileFallbackLines' | 'projectRoot'>,
): Promise<PreparedFileWindows[]> {
  const contextLines = Math.max(0, Math.floor(options?.contextLines ?? DEFAULT_EXCERPT_CONTEXT_LINES));
  const bareFallback = Math.max(1, Math.floor(options?.bareFileFallbackLines ?? DEFAULT_BARE_FILE_FALLBACK_LINES));

  const fileOrder: string[] = [];
  const citationsByFile = new Map<string, { displayPath: string; citations: ParsedCitedLocation[] }>();

  for (const raw of locations) {
    const parsed = parseCitedLocation(raw);
    if (!parsed) continue;
    const resolved = await resolveSafeFilePath(parsed.filePath, rootDir, options?.projectRoot);
    if (!resolved) continue;

    let entry = citationsByFile.get(resolved.absPath);
    if (!entry) {
      entry = { displayPath: resolved.displayPath, citations: [] };
      citationsByFile.set(resolved.absPath, entry);
      fileOrder.push(resolved.absPath);
    }
    entry.citations.push(parsed);
  }

  const prepared: PreparedFileWindows[] = [];
  for (const absPath of fileOrder) {
    const entry = citationsByFile.get(absPath)!;
    let rawBuf: Buffer;
    try {
      rawBuf = await readFile(absPath);
    } catch {
      continue;
    }
    if (rawBuf.length === 0 || rawBuf.length > MAX_READABLE_FILE_BYTES) continue;
    const probeLen = Math.min(rawBuf.length, BINARY_CHECK_BYTES);
    if (rawBuf.subarray(0, probeLen).includes(0)) continue;

    const text = rawBuf.toString('utf-8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const split = text.split('\n');
    if (split.length > 0 && split[split.length - 1] === '') {
      split.pop();
    }
    const totalLines = split.length;
    if (totalLines === 0) continue;

    const rawWindows: LineWindow[] = [];
    for (const citation of entry.citations) {
      if (citation.startLine !== undefined) {
        const clampedStart = Math.min(Math.max(1, citation.startLine), totalLines);
        const clampedEnd = Math.min(Math.max(clampedStart, citation.endLine ?? citation.startLine), totalLines);
        rawWindows.push({
          startLine: Math.max(1, clampedStart - contextLines),
          endLine: Math.min(totalLines, clampedEnd + contextLines),
        });
      } else {
        rawWindows.push({
          startLine: 1,
          endLine: Math.min(totalLines, bareFallback),
        });
      }
    }

    const merged = mergeLineWindows(rawWindows);
    if (merged.length > 0) {
      prepared.push({
        displayPath: entry.displayPath,
        totalLines,
        lines: split,
        windows: merged,
      });
    }
  }

  return prepared;
}

function formatWindowBlock(
  displayPath: string,
  totalLines: number,
  lines: readonly string[],
  window: LineWindow,
): string {
  const width = String(window.endLine).length;
  const numberedLines: string[] = [];
  for (let lineNo = window.startLine; lineNo <= window.endLine; lineNo++) {
    numberedLines.push(`${String(lineNo).padStart(width, ' ')} | ${lines[lineNo - 1] ?? ''}`);
  }
  const body = numberedLines.join('\n');
  const fence = chooseMarkdownFence(body);
  return `#### \`${displayPath}\` (L${window.startLine}-L${window.endLine} of ${totalLines})\n${fence}\n${body}\n${fence}`;
}

function renderPreparedExcerpts(
  prepared: readonly PreparedFileWindows[],
  maxBytes?: number,
): ExcerptBundleResult {
  if (prepared.length === 0) {
    return { content: '', truncated: false, fileCount: 0 };
  }

  const limit = maxBytes !== undefined ? Math.max(0, Math.floor(maxBytes)) : undefined;
  const blocks: Array<{ fileIndex: number; text: string; header: string; fence: string; numberedLines: string[] }> = [];

  for (let f = 0; f < prepared.length; f++) {
    const file = prepared[f]!;
    for (const win of file.windows) {
      const width = String(win.endLine).length;
      const numberedLines: string[] = [];
      for (let lineNo = win.startLine; lineNo <= win.endLine; lineNo++) {
        numberedLines.push(`${String(lineNo).padStart(width, ' ')} | ${file.lines[lineNo - 1] ?? ''}`);
      }
      const body = numberedLines.join('\n');
      const fence = chooseMarkdownFence(body);
      const header = `#### \`${file.displayPath}\` (L${win.startLine}-L${win.endLine} of ${file.totalLines})`;
      const text = formatWindowBlock(file.displayPath, file.totalLines, file.lines, win);
      blocks.push({ fileIndex: f, text, header, fence, numberedLines });
    }
  }

  const fullText = blocks.map(b => b.text).join('\n\n');
  if (limit === undefined || Buffer.byteLength(fullText, 'utf-8') <= limit) {
    return { content: fullText, truncated: false, fileCount: prepared.length };
  }
  if (limit === 0) {
    return { content: '', truncated: true, fileCount: 0 };
  }

  const notice = `... [excerpts truncated at ${limit} bytes; inspect remaining files/lines with view/rg]`;
  const noticeBytes = Buffer.byteLength(notice, 'utf-8');
  if (noticeBytes >= limit) {
    return { content: sliceUtf8Safe(notice, limit), truncated: true, fileCount: 0 };
  }

  const parts: string[] = [];
  const includedFiles = new Set<number>();
  let usedBytes = 0;
  // Reserve space for `\n\n` + notice so final output always stays strictly <= limit.
  const reserveNoticeBytes = noticeBytes + 2;

  for (const block of blocks) {
    const sepBytes = parts.length > 0 ? 2 : 0;
    const blockBytes = Buffer.byteLength(block.text, 'utf-8');
    if (usedBytes + sepBytes + blockBytes + reserveNoticeBytes <= limit) {
      parts.push(block.text);
      includedFiles.add(block.fileIndex);
      usedBytes += sepBytes + blockBytes;
      continue;
    }

    // Attempt to include a clean line-bounded prefix of this window before truncating.
    const availableForPartial = limit - usedBytes - sepBytes - reserveNoticeBytes;
    const partialOverhead = Buffer.byteLength(`${block.header}\n${block.fence}\n\n${block.fence}`, 'utf-8');
    if (availableForPartial > partialOverhead) {
      const keptLines: string[] = [];
      let lineBudget = availableForPartial - partialOverhead;
      for (const line of block.numberedLines) {
        const lineCost = Buffer.byteLength(line, 'utf-8') + (keptLines.length > 0 ? 1 : 0);
        if (lineCost > lineBudget) break;
        keptLines.push(line);
        lineBudget -= lineCost;
      }
      if (keptLines.length > 0) {
        parts.push(`${block.header}\n${block.fence}\n${keptLines.join('\n')}\n${block.fence}`);
        includedFiles.add(block.fileIndex);
      }
    }
    break;
  }

  const finalContent = parts.length > 0 ? `${parts.join('\n\n')}\n\n${notice}` : notice;
  return {
    content: Buffer.byteLength(finalContent, 'utf-8') <= limit
      ? finalContent
      : sliceUtf8Safe(finalContent, limit),
    truncated: true,
    fileCount: includedFiles.size,
  };
}

/**
 * Extract bounded, deduplicated, 1-based line-numbered excerpts around cited
 * locations strictly within `rootDir`.
 */
export async function extractCitedExcerpts(
  locations: readonly string[],
  rootDir: string,
  options?: ExcerptBundleOptions,
): Promise<ExcerptBundleResult> {
  const prepared = await prepareCitedFileWindows(locations, rootDir, options);
  return renderPreparedExcerpts(prepared, options?.maxBytes);
}

function formatFencedDiff(diff: string, maxSectionBytes?: number): string {
  const trimmed = diff.trimEnd();
  if (!trimmed) return '';
  const fence = chooseMarkdownFence(trimmed);
  const full = `${fence}diff\n${trimmed}\n${fence}`;
  if (maxSectionBytes === undefined || Buffer.byteLength(full, 'utf-8') <= maxSectionBytes) {
    return full;
  }
  const wrapperBytes = Buffer.byteLength(`${fence}diff\n\n${fence}`, 'utf-8');
  if (maxSectionBytes <= wrapperBytes) {
    return sliceUtf8Safe(full, maxSectionBytes);
  }
  const slicedBody = sliceUtf8Safe(trimmed, maxSectionBytes - wrapperBytes);
  return `${fence}diff\n${slicedBody}\n${fence}`;
}

/**
 * Build deterministic `inlineContextSections` for `parity-failure-resolver`:
 * bounded cited source and target excerpts for blocking (`severity !== 'minor'`)
 * `parityIssues`, fairly sharing `maxBytes` with rollover.
 */
export async function buildResolverInlineContextSections(
  input: ResolverBundleInput,
): Promise<InlineContextSection[]> {
  const blocking = input.parityIssues.filter(isBlockingIssue);
  if (blocking.length === 0) return [];

  const maxBytes = Math.max(0, Math.floor(input.maxBytes ?? DEFAULT_RESOLVER_EXCERPTS_MAX_BYTES));
  if (maxBytes === 0) return [];

  const sourceLocations = blocking
    .map(issue => issue.sourceLocation)
    .filter((loc): loc is string => typeof loc === 'string' && loc.trim().length > 0);
  const targetLocations = blocking
    .map(issue => issue.targetLocation)
    .filter((loc): loc is string => typeof loc === 'string' && loc.trim().length > 0);

  const [sourcePrepared, targetPrepared] = await Promise.all([
    prepareCitedFileWindows(sourceLocations, input.sourceRoot, {
      contextLines: input.contextLines,
      bareFileFallbackLines: input.bareFileFallbackLines,
      projectRoot: input.projectRoot,
    }),
    prepareCitedFileWindows(targetLocations, input.targetRoot, {
      contextLines: input.contextLines,
      bareFileFallbackLines: input.bareFileFallbackLines,
      projectRoot: input.projectRoot,
    }),
  ]);

  const hasSource = sourcePrepared.length > 0;
  const hasTarget = targetPrepared.length > 0;
  if (!hasSource && !hasTarget) return [];

  if (hasSource && !hasTarget) {
    const rendered = renderPreparedExcerpts(sourcePrepared, maxBytes);
    return rendered.content
      ? [{ title: 'Cited Source Excerpts (Blocking Parity Issues)', content: rendered.content }]
      : [];
  }
  if (!hasSource && hasTarget) {
    const rendered = renderPreparedExcerpts(targetPrepared, maxBytes);
    return rendered.content
      ? [{ title: 'Cited Target Excerpts (Blocking Parity Issues)', content: rendered.content }]
      : [];
  }

  const uncappedSource = renderPreparedExcerpts(sourcePrepared);
  const uncappedTarget = renderPreparedExcerpts(targetPrepared);
  const sourceBytes = Buffer.byteLength(uncappedSource.content, 'utf-8');
  const targetBytes = Buffer.byteLength(uncappedTarget.content, 'utf-8');

  let finalSource: string;
  let finalTarget: string;
  if (sourceBytes + targetBytes <= maxBytes) {
    finalSource = uncappedSource.content;
    finalTarget = uncappedTarget.content;
  } else {
    const half = Math.floor(maxBytes / 2);
    if (sourceBytes <= half) {
      finalSource = uncappedSource.content;
      finalTarget = renderPreparedExcerpts(targetPrepared, maxBytes - sourceBytes).content;
    } else if (targetBytes <= half) {
      finalSource = renderPreparedExcerpts(sourcePrepared, maxBytes - targetBytes).content;
      finalTarget = uncappedTarget.content;
    } else {
      finalSource = renderPreparedExcerpts(sourcePrepared, half).content;
      finalTarget = renderPreparedExcerpts(targetPrepared, maxBytes - half).content;
    }
  }

  const sections: InlineContextSection[] = [];
  if (finalSource) {
    sections.push({ title: 'Cited Source Excerpts (Blocking Parity Issues)', content: finalSource });
  }
  if (finalTarget) {
    sections.push({ title: 'Cited Target Excerpts (Blocking Parity Issues)', content: finalTarget });
  }
  return sections;
}

async function normalizeExplicitDiffPaths(
  rawPaths: readonly string[],
  targetRoot: string,
  projectRoot?: string,
): Promise<string[]> {
  const targetRootAbs = resolve(targetRoot);
  const realTargetRoot = await realpath(targetRootAbs).catch(() => targetRootAbs);
  const realProjectRoot = projectRoot ? await realpath(resolve(projectRoot)).catch(() => resolve(projectRoot)) : undefined;
  const result: string[] = [];

  for (const rawPath of rawPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    if (process.platform !== 'win32' && isWindowsDrivePath(trimmed)) {
      result.push(trimmed);
      continue;
    }
    const posixInput = trimmed.replaceAll('\\', '/');
    if (isAbsolute(posixInput) || !projectRoot) {
      result.push(trimmed);
      continue;
    }

    const targetCandidate = resolve(targetRootAbs, posixInput);
    const targetCandidateExists = isPathInsideRoot(targetRootAbs, targetCandidate)
      && await lstat(targetCandidate).then(() => true).catch(() => false);
    if (targetCandidateExists) {
      result.push(trimmed);
      continue;
    }

    const projectCandidate = resolve(projectRoot, posixInput);
    if (isPathInsideRoot(targetRootAbs, projectCandidate)) {
      result.push(projectCandidate);
      continue;
    }
    if (isPathInsideRoot(realTargetRoot, projectCandidate)) {
      result.push(projectCandidate);
      continue;
    }
    if (realProjectRoot) {
      const realProjectCandidate = resolve(realProjectRoot, posixInput);
      if (isPathInsideRoot(realTargetRoot, realProjectCandidate)) {
        result.push(realProjectCandidate);
        continue;
      }
    }
    const resolvedProjectCandidate = await realpath(projectCandidate).catch(() => undefined);
    if (resolvedProjectCandidate && isPathInsideRoot(realTargetRoot, resolvedProjectCandidate)) {
      result.push(resolvedProjectCandidate);
      continue;
    }

    result.push(trimmed);
  }

  return result;
}

/**
 * Build deterministic `inlineContextSections` for `parity-verifier [parity-recheck]`:
 * exact pre-resolver vs. post-resolver unified shadow-Git diff plus cited source
 * excerpts for blocking `priorIssues`, fairly sharing `maxBytes` with rollover.
 */
export async function buildRecheckInlineContextSections(
  input: RecheckBundleInput,
): Promise<InlineContextSection[]> {
  const maxBytes = Math.max(0, Math.floor(input.maxBytes ?? DEFAULT_RECHECK_BUNDLE_MAX_BYTES));
  if (maxBytes === 0) return [];

  const blocking = input.priorIssues.filter(isBlockingIssue);
  const sourceLocations = blocking
    .map(issue => issue.sourceLocation)
    .filter((loc): loc is string => typeof loc === 'string' && loc.trim().length > 0);

  const hasExplicitDiffPaths = Boolean(input.diffPaths && input.diffPaths.length > 0);
  const explicitDiffPaths = hasExplicitDiffPaths
    ? await normalizeExplicitDiffPaths(input.diffPaths!, input.targetRoot, input.projectRoot)
    : undefined;

  const sourcePrepared = await prepareCitedFileWindows(sourceLocations, input.sourceRoot, {
    contextLines: input.contextLines,
    bareFileFallbackLines: input.bareFileFallbackLines,
    projectRoot: input.projectRoot,
  });

  const uncappedSource = renderPreparedExcerpts(sourcePrepared);
  const uncappedSourceBytes = Buffer.byteLength(uncappedSource.content, 'utf-8');
  const hasSource = sourcePrepared.length > 0 && uncappedSourceBytes > 0;

  // Compute the maximum byte budget available for the raw diff before adding fence overhead.
  const fenceOverheadBytes = 16;
  const preferredDiffShare = Math.floor(maxBytes * 0.6);
  const diffSectionBudget = hasSource
    ? (uncappedSourceBytes <= maxBytes - preferredDiffShare
        ? maxBytes - uncappedSourceBytes
        : preferredDiffShare)
    : maxBytes;
  const diffRawBudget = Math.max(0, diffSectionBudget - fenceOverheadBytes);

  let formattedDiff = '';
  const skipBlankExplicitPaths = hasExplicitDiffPaths && (explicitDiffPaths?.length ?? 0) === 0;
  if (!skipBlankExplicitPaths && input.targetChanges && input.preResolveTree && input.postResolveTree && diffRawBudget > 0) {
    try {
      const diffResult = await input.targetChanges.diffTreesUnified(
        input.preResolveTree,
        input.postResolveTree,
        {
          ...(hasExplicitDiffPaths ? { paths: explicitDiffPaths } : {}),
          contextLines: input.diffContextLines ?? 3,
          maxBytes: diffRawBudget,
        },
      );
      if (diffResult.diff.trim().length > 0) {
        formattedDiff = formatFencedDiff(diffResult.diff, diffSectionBudget);
      }
    } catch {
      formattedDiff = '';
    }
  }

  const sections: InlineContextSection[] = [];
  const diffBytes = Buffer.byteLength(formattedDiff, 'utf-8');
  if (formattedDiff) {
    sections.push({
      title: 'Pre-to-Post Resolver Unified Diff',
      content: formattedDiff,
    });
  }

  if (hasSource) {
    const remainingForSource = Math.max(0, maxBytes - diffBytes);
    if (remainingForSource > 0) {
      const sourceContent = uncappedSourceBytes <= remainingForSource
        ? uncappedSource.content
        : renderPreparedExcerpts(sourcePrepared, remainingForSource).content;
      if (sourceContent) {
        sections.push({
          title: 'Cited Source Excerpts (Prior Parity Issues)',
          content: sourceContent,
        });
      }
    }
  }

  return sections;
}
