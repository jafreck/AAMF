/**
 * Deterministic, language-agnostic build-profile and conditional-symbol hints
 * extracted from the Lore SQLite knowledge base for a task's assigned source files.
 *
 * Cross-references declared `config.source.buildProfiles` defines and non-generic
 * profile/feature identifiers against indexed source symbols in `task.sourceFiles`
 * to surface a compact, bounded checklist in `taskScope.buildProfileHints`.
 *
 * Gracefully omits hints (`undefined`) whenever `buildProfiles` is empty/absent,
 * the Lore SQLite DB does not exist or cannot be queried, or zero symbols match.
 */

import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { openReadOnly, storageLineToPresentation } from '@jafreck/lore';
import type { SourceBuildProfile } from '../../config/schema.js';

interface ReadOnlySqliteDb {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  close(): void;
}

/** Default maximum number of matched symbol entries surfaced per task. */
export const MAX_BUILD_PROFILE_HINT_ENTRIES = 25;

/** Default maximum serialized UTF-8 JSON byte budget for `taskScope.buildProfileHints`. */
export const MAX_BUILD_PROFILE_HINTS_BYTES = 2 * 1024;

export interface BuildProfileSymbolMatch {
  readonly name: string;
  readonly kind: string;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly profiles: string[];
  readonly defines: string[];
}

export interface BuildProfileHints {
  readonly matches: BuildProfileSymbolMatch[];
  readonly totalMatches: number;
  readonly truncated: boolean;
}

export interface DeclaredProfileIdentifier {
  /** Normalized identifier (e.g., `FOO` from `FOO=1`, or a non-generic profile name). */
  readonly identifier: string;
  /** Lowercased identifier tokens for exact / contiguous-token matching. */
  readonly tokens: readonly string[];
  /** True when derived from an explicit `defines` entry; false when derived from a profile name. */
  readonly fromDefine: boolean;
  /** Deduplicated sorted build profile names declaring this identifier. */
  readonly profiles: readonly string[];
  /** Deduplicated sorted raw define declarations (e.g., `FOO=1`, `FOO`). */
  readonly defines: readonly string[];
}

export interface CollectBuildProfileHintsOptions {
  readonly buildProfiles?: readonly SourceBuildProfile[];
  readonly kbDbPath?: string;
  readonly sourceFiles: readonly string[];
  readonly sourceRoot?: string;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
}

const MAX_SQL_IN_PARAMS = 400;

/** Generic build-profile names that carry no specific feature/symbol signal on their own. */
const GENERIC_PROFILE_NAMES: ReadonlySet<string> = new Set([
  'all',
  'base',
  'build',
  'ci',
  'common',
  'core',
  'debug',
  'default',
  'dev',
  'development',
  'dynamic',
  'full',
  'local',
  'main',
  'minimal',
  'prod',
  'production',
  'profile',
  'release',
  'shared',
  'standard',
  'static',
  'test',
  'testing',
]);

/** Common single-word identifier tokens too generic for standalone non-exact token matching. */
const GENERIC_SINGLE_TOKEN_STOPWORDS: ReadonlySet<string> = new Set([
  ...GENERIC_PROFILE_NAMES,
  'api',
  'arg',
  'bit',
  'buf',
  'cfg',
  'ctx',
  'data',
  'err',
  'flag',
  'get',
  'has',
  'info',
  'init',
  'int',
  'is',
  'key',
  'len',
  'lib',
  'max',
  'min',
  'mode',
  'new',
  'no',
  'num',
  'off',
  'on',
  'opt',
  'out',
  'ptr',
  'run',
  'set',
  'size',
  'src',
  'std',
  'str',
  'tmp',
  'type',
  'use',
  'val',
]);

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Split an identifier into lowercase alphanumeric word tokens across
 * underscore/hyphen/punctuation delimiters and camelCase/PascalCase boundaries.
 */
export function tokenizeIdentifier(value: string): string[] {
  const separated = value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2');
  return separated
    .split(/[^A-Za-z0-9]+/)
    .map(token => token.toLowerCase())
    .filter(token => token.length > 0);
}

/**
 * Normalize a raw define entry (e.g. `FOO=1`, `-DFOO=1`, `-D FOO=1`, `/DFOO=1`,
 * `-UFOO`, `!FOO`, `BAR(x)=2`) into its bare identifier.
 */
export function normalizeDefineIdentifier(rawDefine: string): string | undefined {
  const trimmed = rawDefine.trim();
  if (trimmed.length === 0) return undefined;
  const withoutPrefix = trimmed.replace(/^(?:[-/][DU]\s*|!+\s*)/, '').trim();
  if (withoutPrefix.length === 0) return undefined;
  const eqIdx = withoutPrefix.indexOf('=');
  const lhs = (eqIdx >= 0 ? withoutPrefix.slice(0, eqIdx) : withoutPrefix).trim();
  const parenIdx = lhs.indexOf('(');
  const ident = (parenIdx >= 0 ? lhs.slice(0, parenIdx) : lhs).trim();
  if (ident.length === 0 || /\s/.test(ident) || !/[A-Za-z_]/.test(ident)) {
    return undefined;
  }
  return ident;
}

function isNonGenericProfileIdentifier(profileName: string, tokens: readonly string[]): boolean {
  const trimmed = profileName.trim();
  if (trimmed.length < 3 || tokens.length === 0) return false;
  if (GENERIC_PROFILE_NAMES.has(trimmed.toLowerCase())) return false;
  // Ignore composite generic names such as "default-release" or "ci-build".
  return tokens.some(token => token.length >= 3 && !GENERIC_PROFILE_NAMES.has(token));
}

/**
 * Extract deduplicated, deterministically sorted feature/define identifiers
 * from `config.source.buildProfiles`.
 */
export function extractBuildProfileIdentifiers(
  buildProfiles: readonly SourceBuildProfile[] | undefined,
): DeclaredProfileIdentifier[] {
  if (!buildProfiles || buildProfiles.length === 0) return [];

  const byKey = new Map<string, {
    identifier: string;
    tokens: string[];
    fromDefine: boolean;
    profiles: Set<string>;
    defines: Set<string>;
  }>();

  const register = (
    identifier: string,
    tokens: string[],
    profileName: string,
    fromDefine: boolean,
    rawDefine?: string,
  ) => {
    const key = identifier.toLowerCase();
    const existing = byKey.get(key);
    if (existing) {
      if (fromDefine && !existing.fromDefine) {
        existing.fromDefine = true;
        existing.identifier = identifier;
      }
      existing.profiles.add(profileName);
      if (rawDefine) existing.defines.add(rawDefine);
      return;
    }
    const profiles = new Set<string>([profileName]);
    const defines = new Set<string>();
    if (rawDefine) defines.add(rawDefine);
    byKey.set(key, { identifier, tokens, fromDefine, profiles, defines });
  };

  for (const profile of buildProfiles) {
    const profileName = profile.name.trim();
    if (profileName.length === 0) continue;

    for (const rawDefine of profile.defines ?? []) {
      const cleanedRaw = rawDefine.trim();
      const ident = normalizeDefineIdentifier(cleanedRaw);
      if (!ident) continue;
      const tokens = tokenizeIdentifier(ident);
      if (tokens.length === 0) continue;
      register(ident, tokens, profileName, true, cleanedRaw);
    }

    const profileTokens = tokenizeIdentifier(profileName);
    if (isNonGenericProfileIdentifier(profileName, profileTokens)) {
      register(profileName, profileTokens, profileName, false);
    }
  }

  return [...byKey.values()]
    .map(entry => ({
      identifier: entry.identifier,
      tokens: entry.tokens,
      fromDefine: entry.fromDefine,
      profiles: [...entry.profiles].sort(compareCodePoint),
      defines: [...entry.defines].sort(compareCodePoint),
    }))
    .sort((a, b) => compareCodePoint(a.identifier, b.identifier));
}

function containsContiguousTokens(
  haystack: readonly string[],
  needle: readonly string[],
): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  const maxStart = haystack.length - needle.length;
  for (let i = 0; i <= maxStart; i++) {
    let matched = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Return true when an indexed source symbol name matches a declared build-profile
 * identifier either exactly or via a clear contiguous identifier-token match.
 */
export function matchesProfileIdentifier(
  symbolName: string,
  symbolTokens: readonly string[],
  declared: DeclaredProfileIdentifier,
): boolean {
  const trimmedSymbol = symbolName.trim();
  if (trimmedSymbol.length === 0) return false;

  // Single-character defines require exact case-sensitive matches to avoid noise.
  if (declared.identifier.length === 1) {
    return trimmedSymbol === declared.identifier;
  }

  if (trimmedSymbol.toLowerCase() === declared.identifier.toLowerCase()) {
    return true;
  }

  if (declared.tokens.length === 0 || symbolTokens.length === 0) {
    return false;
  }

  if (declared.tokens.length === 1) {
    const token = declared.tokens[0]!;
    const minLen = declared.fromDefine ? 2 : 3;
    if (token.length < minLen || GENERIC_SINGLE_TOKEN_STOPWORDS.has(token)) {
      return false;
    }
  }

  return containsContiguousTokens(symbolTokens, declared.tokens);
}

interface SourceRootVariants {
  /** Unique raw/resolved/canonical root paths for joining candidate DB paths. */
  readonly fsRoots: readonly string[];
  /** Unique forward-slash roots (without trailing slash) for prefix stripping. */
  readonly posixRoots: readonly string[];
}

function buildSourceRootVariants(sourceRoot?: string): SourceRootVariants {
  if (!sourceRoot) return { fsRoots: [], posixRoots: [] };

  const fsRoots: string[] = [];
  const posixRoots: string[] = [];
  const addRoot = (candidate: string) => {
    if (!candidate) return;
    if (!fsRoots.includes(candidate)) fsRoots.push(candidate);
    const asPosix = candidate.replace(/\\/g, '/').replace(/\/+$/, '');
    if (asPosix && !posixRoots.includes(asPosix)) posixRoots.push(asPosix);
  };

  addRoot(sourceRoot);
  addRoot(resolve(sourceRoot));
  try {
    addRoot(realpathSync(sourceRoot));
  } catch {
    // Non-existent synthetic sourceRoot in unit tests — use raw/resolved roots only.
  }

  return { fsRoots, posixRoots };
}

function stripPosixRoot(candidatePath: string, posixRoots: readonly string[]): string | undefined {
  for (const root of posixRoots) {
    if (candidatePath === root) return '';
    if (candidatePath.startsWith(`${root}/`)) {
      return candidatePath.slice(root.length + 1);
    }
  }
  return undefined;
}

function normalizePathWithRoots(
  filePath: string,
  posixRoots: readonly string[],
  allowCanonicalizeInput: boolean,
): string {
  const cleanRaw = filePath.replace(/\\/g, '/');
  let relativePath = cleanRaw;

  const stripped = stripPosixRoot(relativePath, posixRoots);
  if (stripped !== undefined) {
    relativePath = stripped;
  } else if (allowCanonicalizeInput && posixRoots.length > 0 && isAbsolute(filePath)) {
    try {
      const canonical = realpathSync(filePath).replace(/\\/g, '/');
      const strippedCanonical = stripPosixRoot(canonical, posixRoots);
      if (strippedCanonical !== undefined) {
        relativePath = strippedCanonical;
      }
    } catch {
      // Non-existent synthetic path in unit tests.
    }
  }

  const normalized = posix.normalize(relativePath).replace(/^\.\//, '');
  if (normalized === '' || normalized === '.') {
    return cleanRaw.replace(/^\.\//, '');
  }
  return normalized;
}

function hasEffectiveViews(db: ReadOnlySqliteDb): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'view' AND name = 'effective_files' LIMIT 1")
    .get() as { ok: number } | undefined;
  return row?.ok === 1;
}

interface FileIdRow {
  id: number;
  path: string;
}

interface SymbolQueryRow {
  file_id: number;
  name: string;
  kind: string;
  start_line: number;
  end_line: number;
}

function resolveMatchingFileIds(
  db: ReadOnlySqliteDb,
  filesTable: 'effective_files' | 'files',
  sourceFiles: readonly string[],
  sourceRoot?: string,
): Map<number, string> {
  const { fsRoots, posixRoots } = buildSourceRootVariants(sourceRoot);
  const uniqueTargetNormPaths = new Set<string>();
  const normalizedTargets = new Set<string>();
  const queryCandidates = new Set<string>();

  for (const sf of sourceFiles) {
    const cleanRaw = sf.replace(/\\/g, '/').replace(/^\.\//, '');
    const norm = normalizePathWithRoots(sf, posixRoots, true);
    if (norm.length > 0) {
      uniqueTargetNormPaths.add(norm);
      normalizedTargets.add(norm);
    }
    if (cleanRaw.length > 0) normalizedTargets.add(cleanRaw);

    for (const candidate of [sf, cleanRaw, norm]) {
      if (candidate.length > 0) queryCandidates.add(candidate);
    }
    if (norm.length > 0) {
      for (const root of fsRoots) {
        const joined = join(root, norm);
        queryCandidates.add(joined);
        queryCandidates.add(joined.replace(/\\/g, '/'));
      }
    }
  }

  if (normalizedTargets.size === 0) return new Map();

  const matched = new Map<number, string>();
  const matchedNormalizedPaths = new Set<string>();

  const recordRow = (row: FileIdRow) => {
    const displayPath = normalizePathWithRoots(row.path, posixRoots, false);
    const cleanRowPath = row.path.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normalizedTargets.has(displayPath) || normalizedTargets.has(cleanRowPath)) {
      matched.set(row.id, displayPath);
      matchedNormalizedPaths.add(displayPath);
    }
  };

  // Fast indexed lookup by exact candidate paths (including canonical realpath root) first.
  const candidateList = [...queryCandidates];
  if (candidateList.length > 0 && candidateList.length <= MAX_SQL_IN_PARAMS) {
    const placeholders = candidateList.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT id, path FROM ${filesTable} WHERE path IN (${placeholders}) ORDER BY id ASC`)
      .all(...candidateList) as FileIdRow[];
    for (const row of rows) {
      recordRow(row);
    }
  }

  // Fallback normalized scan only when some unique target files remain unmatched.
  if (matchedNormalizedPaths.size < uniqueTargetNormPaths.size) {
    const allRows = db
      .prepare(`SELECT id, path FROM ${filesTable} ORDER BY id ASC`)
      .all() as FileIdRow[];
    for (const row of allRows) {
      if (!matched.has(row.id)) {
        recordRow(row);
      }
    }
  }

  return matched;
}

function loadSymbolsForFiles(
  db: ReadOnlySqliteDb,
  symbolsTable: 'effective_symbols' | 'symbols',
  fileIds: readonly number[],
): SymbolQueryRow[] {
  const results: SymbolQueryRow[] = [];
  for (let offset = 0; offset < fileIds.length; offset += MAX_SQL_IN_PARAMS) {
    const batch = fileIds.slice(offset, offset + MAX_SQL_IN_PARAMS);
    const placeholders = batch.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT file_id, name, kind, start_line, end_line
           FROM ${symbolsTable}
          WHERE file_id IN (${placeholders})
          ORDER BY file_id ASC, start_line ASC, end_line ASC, name ASC, id ASC`,
      )
      .all(...batch) as SymbolQueryRow[];
    results.push(...rows);
  }
  return results;
}

function applyBounds(
  allMatches: readonly BuildProfileSymbolMatch[],
  maxEntries: number,
  maxBytes: number,
): BuildProfileHints | undefined {
  if (allMatches.length === 0 || maxEntries <= 0 || maxBytes <= 0) {
    return undefined;
  }

  const bounded: BuildProfileSymbolMatch[] = [];
  let truncated = false;

  for (let i = 0; i < allMatches.length; i++) {
    if (bounded.length >= maxEntries) {
      truncated = true;
      break;
    }
    const candidate = allMatches[i]!;
    const nextMatches = [...bounded, candidate];
    const nextTruncated = i + 1 < allMatches.length;
    const candidatePayload: BuildProfileHints = {
      matches: nextMatches,
      totalMatches: allMatches.length,
      truncated: nextTruncated,
    };
    if (Buffer.byteLength(JSON.stringify(candidatePayload), 'utf-8') > maxBytes) {
      truncated = true;
      break;
    }
    bounded.push(candidate);
  }

  if (bounded.length === 0) {
    return undefined;
  }

  return {
    matches: bounded,
    totalMatches: allMatches.length,
    truncated: truncated || bounded.length < allMatches.length,
  };
}

/**
 * Deterministically query the Lore SQLite index for source symbols in `sourceFiles`
 * matching declared `buildProfiles` defines/feature identifiers.
 *
 * Returns `undefined` cleanly whenever `buildProfiles` is absent/empty,
 * `kbDbPath` is missing or unreadable, or zero symbols match.
 */
export function collectBuildProfileHints(
  options: CollectBuildProfileHintsOptions,
): BuildProfileHints | undefined {
  const {
    buildProfiles,
    kbDbPath,
    sourceFiles,
    sourceRoot,
    maxEntries = MAX_BUILD_PROFILE_HINT_ENTRIES,
    maxBytes = MAX_BUILD_PROFILE_HINTS_BYTES,
  } = options;

  if (!kbDbPath || sourceFiles.length === 0) return undefined;

  const declaredIdentifiers = extractBuildProfileIdentifiers(buildProfiles);
  if (declaredIdentifiers.length === 0) return undefined;

  if (!existsSync(kbDbPath)) return undefined;

  let db: ReadOnlySqliteDb | undefined;
  try {
    db = openReadOnly(kbDbPath, { consumer: 'AAMF build-profile hints' }) as unknown as ReadOnlySqliteDb;
    const effective = hasEffectiveViews(db);
    const filesTable = effective ? 'effective_files' : 'files';
    const symbolsTable = effective ? 'effective_symbols' : 'symbols';

    const fileIdToPath = resolveMatchingFileIds(db, filesTable, sourceFiles, sourceRoot);
    if (fileIdToPath.size === 0) return undefined;

    const rows = loadSymbolsForFiles(db, symbolsTable, [...fileIdToPath.keys()]);
    if (rows.length === 0) return undefined;

    const mergedByKey = new Map<string, {
      name: string;
      kind: string;
      file: string;
      startLine: number;
      endLine: number;
      profiles: Set<string>;
      defines: Set<string>;
    }>();

    for (const row of rows) {
      const file = fileIdToPath.get(row.file_id);
      if (!file) continue;

      const symbolTokens = tokenizeIdentifier(row.name);
      const matchedProfiles = new Set<string>();
      const matchedDefines = new Set<string>();

      for (const declared of declaredIdentifiers) {
        if (matchesProfileIdentifier(row.name, symbolTokens, declared)) {
          for (const profile of declared.profiles) matchedProfiles.add(profile);
          for (const def of declared.defines) matchedDefines.add(def);
        }
      }

      if (matchedProfiles.size === 0) continue;

      const startLine = storageLineToPresentation(row.start_line);
      const endLine = storageLineToPresentation(row.end_line);
      const dedupeKey = `${file}\0${row.name}\0${row.kind}\0${startLine}\0${endLine}`;
      const existing = mergedByKey.get(dedupeKey);
      if (existing) {
        for (const p of matchedProfiles) existing.profiles.add(p);
        for (const d of matchedDefines) existing.defines.add(d);
      } else {
        mergedByKey.set(dedupeKey, {
          name: row.name,
          kind: row.kind,
          file,
          startLine,
          endLine,
          profiles: matchedProfiles,
          defines: matchedDefines,
        });
      }
    }

    if (mergedByKey.size === 0) return undefined;

    const sortedMatches: BuildProfileSymbolMatch[] = [...mergedByKey.values()]
      .map(entry => ({
        name: entry.name,
        kind: entry.kind,
        file: entry.file,
        startLine: entry.startLine,
        endLine: entry.endLine,
        profiles: [...entry.profiles].sort(compareCodePoint),
        defines: [...entry.defines].sort(compareCodePoint),
      }))
      .sort((a, b) =>
        compareCodePoint(a.file, b.file)
        || (a.startLine - b.startLine)
        || (a.endLine - b.endLine)
        || compareCodePoint(a.name, b.name)
        || compareCodePoint(a.kind, b.kind),
      );

    return applyBounds(sortedMatches, maxEntries, maxBytes);
  } catch {
    // Graceful omission when DB is unavailable, incompatible, or unreadable.
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}
