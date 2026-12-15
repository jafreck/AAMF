/**
 * Tier 0 ($0) deterministic, fail-closed static verification gates.
 * @module verification/static-gates
 */

import { basename, extname, posix } from 'node:path';
import { GENERIC_MANIFEST_NAMES } from '../languages/metadata.js';
import type { LanguagePackMetadata } from '../languages/types.js';
import type {
  AuthoredDelta,
  GateFinding,
  GateResult,
  TaskSpec,
  VerificationGate,
} from '../spec/contracts.js';
import type { OperatorWaiver, ResolvedPolicySpec } from '../spec/schema.js';

// ─── Generic Semantic Diff Classifier (~90 LoC, fail-closed) ─────────────────

export type DiffClass =
  | 'whitespace-only'
  | 'comment-only'
  | 'lint-attr-only'
  | 'test-only'
  | 'production-or-unknown';

export interface ClassifyDiffOptions {
  readonly strictLintPolicy?: boolean;
  readonly testPathPatterns?: readonly RegExp[];
}

export interface LintSuppressionHit {
  readonly filePath: string;
  readonly line: string;
  readonly isTestFile: boolean;
}

export interface ClassifiedDiffHunk {
  readonly header: string;
  readonly classification: DiffClass;
  readonly addedLines: number;
  readonly removedLines: number;
}

export interface ClassifiedDiffFile {
  readonly path: string;
  readonly isTestFile: boolean;
  readonly classification: DiffClass;
  readonly hunks: readonly ClassifiedDiffHunk[];
}

export interface DiffClassificationResult {
  readonly overall: DiffClass;
  readonly files: readonly ClassifiedDiffFile[];
  readonly addedLintSuppressions: readonly LintSuppressionHit[];
  readonly rejectedLintSuppressions: readonly LintSuppressionHit[];
  readonly lintPolicyViolated: boolean;
  readonly hasProductionChanges: boolean;
  readonly hasTestChanges: boolean;
}

const DEFAULT_TEST_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:tests?|__tests__|spec)\//i,
  /\.(?:test|spec)\.[^/]+$/i,
  /_test\.go$/i,
  /(?:^|\/)test_[^/]+\.py$/i,
  /Tests?\.(?:cs|java)$/,
];

const LINT_SUPPRESSION_RE =
  /^\s*(?:#!?\[(?:cfg_attr\([^)]*,\s*)?(?:allow|expect)\s*\(|\/\/\s*(?:eslint-disable|@ts-ignore|@ts-expect-error|nolint\b|clippy::)|\/\*\s*eslint-disable|#\s*(?:noqa\b|type:\s*ignore\b|pylint:\s*disable\b)|#pragma\s+warning\s+disable\b)/i;
const SINGLE_LINE_COMMENT_RE =
  /^\s*(?:\/\/(?!.*(?:\/\*|\*\/))|#(?![![])(?!(?:include|define|if|ifdef|ifndef|else|elif|endif|pragma|error|undef|line|warning)\b))/;
const AMBIGUOUS_MULTILINE_RE = /\/\*|\*\/|"""|'''|`|r#*"|<!--|-->|\\$/;
const CLASS_RANK: Readonly<Record<DiffClass, number>> = {
  'whitespace-only': 0,
  'comment-only': 1,
  'test-only': 2,
  'lint-attr-only': 3,
  'production-or-unknown': 4,
};

const maxClass = (a: DiffClass, b: DiffClass): DiffClass => (CLASS_RANK[a] >= CLASS_RANK[b] ? a : b);
const normalizeRepoPath = (raw: string): string =>
  posix.normalize(raw.replaceAll('\\', '/').replace(/^(?:a|b)\//, '').replace(/^\.\//, ''));
const isTestFilePath = (p: string, extra?: readonly RegExp[]): boolean =>
  Boolean(p) && p !== '/dev/null' && (DEFAULT_TEST_PATH_PATTERNS.some((r) => r.test(p)) || (extra?.some((r) => r.test(p)) ?? false));

function isWhitespaceOnly(removed: readonly string[], added: readonly string[]): boolean {
  const r = removed.filter((l) => l.trim().length > 0);
  const a = added.filter((l) => l.trim().length > 0);
  return r.length === a.length && r.every((line, i) => line.trim() === a[i]!.trim());
}

/** Compact, fail-closed unified diff classifier. Any ambiguity classifies as `'production-or-unknown'`. */
export function classifyUnifiedDiff(unifiedDiff: string, opts?: ClassifyDiffOptions): DiffClassificationResult {
  if (!unifiedDiff.trim()) {
    return { overall: 'whitespace-only', files: [], addedLintSuppressions: [], rejectedLintSuppressions: [], lintPolicyViolated: false, hasProductionChanges: false, hasTestChanges: false };
  }
  const files: ClassifiedDiffFile[] = [];
  const addedLintSuppressions: LintSuppressionHit[] = [];
  let curPath: string | undefined;
  let curHunks: ClassifiedDiffHunk[] = [];
  let curClass: DiffClass = 'whitespace-only';
  let curAmbiguous = false;
  let seenHunk = false;
  let hunkHeader: string | undefined;
  let added: string[] = [];
  let removed: string[] = [];
  let ctx: string[] = [];

  const flushHunk = (): void => {
    if (!hunkHeader) return;
    const filePath = curPath ?? '';
    const isTest = isTestFilePath(filePath, opts?.testPathPatterns);
    for (const line of added) {
      if (LINT_SUPPRESSION_RE.test(line)) addedLintSuppressions.push({ filePath, line: line.trim(), isTestFile: isTest });
    }
    const changed = [...removed, ...added];
    const ambiguous = !filePath || filePath === '/dev/null' || [...changed, ...ctx].some((l) => AMBIGUOUS_MULTILINE_RE.test(l));
    let cls: DiffClass = 'production-or-unknown';
    if (!ambiguous || isTest) {
      if (isWhitespaceOnly(removed, added)) cls = 'whitespace-only';
      else if (changed.every((l) => !l.trim() || LINT_SUPPRESSION_RE.test(l))) cls = 'lint-attr-only';
      else if (!ambiguous && changed.every((l) => !l.trim() || SINGLE_LINE_COMMENT_RE.test(l))) cls = 'comment-only';
      else if (isTest && filePath && filePath !== '/dev/null') cls = 'test-only';
    }
    curHunks.push({ header: hunkHeader, classification: cls, addedLines: added.length, removedLines: removed.length });
    curClass = maxClass(curClass, cls);
    hunkHeader = undefined;
    added = [];
    removed = [];
    ctx = [];
  };

  const flushFile = (): void => {
    flushHunk();
    if (curPath === undefined && curHunks.length === 0) return;
    const path = curPath ?? '<unknown>';
    const isTest = isTestFilePath(path, opts?.testPathPatterns);
    files.push({ path, isTestFile: isTest, classification: curAmbiguous || curHunks.length === 0 ? 'production-or-unknown' : curClass, hunks: curHunks });
    curPath = undefined;
    curHunks = [];
    curClass = 'whitespace-only';
    curAmbiguous = false;
  };

  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      flushFile();
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      curPath = m?.[2] ? normalizeRepoPath(m[2]) : undefined;
      if (!curPath) curAmbiguous = true;
    } else if (line.startsWith('+++ ')) {
      const raw = line.slice(4).split('\t')[0]!.trim();
      if (raw !== '/dev/null') curPath = normalizeRepoPath(raw);
      else if (!curPath) curAmbiguous = true;
    } else if (line.startsWith('--- ')) {
      const raw = line.slice(4).split('\t')[0]!.trim();
      if (!curPath && raw !== '/dev/null') curPath = normalizeRepoPath(raw);
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      curAmbiguous = true;
    } else if (line.startsWith('@@ ')) {
      flushHunk();
      seenHunk = true;
      hunkHeader = line;
    } else if (hunkHeader) {
      if (line.startsWith('+')) added.push(line.slice(1));
      else if (line.startsWith('-')) removed.push(line.slice(1));
      else if (line.startsWith(' ')) ctx.push(line.slice(1));
      else if (line.length > 0 && !line.startsWith('\\ No newline')) curAmbiguous = true;
    }
  }
  flushFile();

  if (!seenHunk || files.length === 0) {
    return {
      overall: 'production-or-unknown',
      files: files.length > 0 ? files : [{ path: '<unknown>', isTestFile: false, classification: 'production-or-unknown', hunks: [] }],
      addedLintSuppressions,
      rejectedLintSuppressions: [],
      lintPolicyViolated: false,
      hasProductionChanges: true,
      hasTestChanges: false,
    };
  }

  const overall = files.reduce<DiffClass>((acc, f) => maxClass(acc, f.classification), 'whitespace-only');
  const rejectedLintSuppressions = opts?.strictLintPolicy ? addedLintSuppressions.filter((h) => !h.isTestFile) : [];
  const lintPolicyViolated = rejectedLintSuppressions.length > 0;
  return {
    overall,
    files,
    addedLintSuppressions,
    rejectedLintSuppressions,
    lintPolicyViolated,
    hasProductionChanges: files.some((f) => !f.isTestFile && (f.classification === 'production-or-unknown' || (lintPolicyViolated && f.classification === 'lint-attr-only'))),
    hasTestChanges: files.some((f) => f.isTestFile && f.classification === 'test-only'),
  };
}

// ─── Shared Static-Gate Helpers ──────────────────────────────────────────────

function isSafeRelativePath(filePath: string): boolean {
  if (!filePath || filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)) return false;
  const norm = posix.normalize(filePath.replaceAll('\\', '/'));
  return norm !== '..' && !norm.startsWith('../');
}

function matchesOwnedPath(filePath: string, ownedPath: string): boolean {
  const normFile = normalizeRepoPath(filePath);
  const normOwned = normalizeRepoPath(ownedPath.replace(/\/\*\*$/, '').replace(/\/\*$/, '').replace(/\/$/, ''));
  return normFile === normOwned || normFile.startsWith(`${normOwned}/`);
}

function isProtectedManifest(filePath: string, pack: Pick<LanguagePackMetadata, 'manifestNames' | 'manifestExtensions'>): boolean {
  const base = basename(filePath);
  const ext = extname(base);
  return pack.manifestNames.includes(base) || GENERIC_MANIFEST_NAMES.includes(base) || (ext.length > 0 && pack.manifestExtensions.includes(ext));
}

function isProtectedBarrel(filePath: string, pack: Pick<LanguagePackMetadata, 'unitRootBarrels'>): boolean {
  const norm = normalizeRepoPath(filePath);
  return pack.unitRootBarrels.some((b) => {
    const nb = normalizeRepoPath(b);
    return norm === nb || norm.endsWith(`/${nb}`);
  });
}

function hasMatchingWaiver(waivers: readonly OperatorWaiver[] | undefined, scopes: readonly string[]): OperatorWaiver | undefined {
  return waivers?.find((w) => w.scope === '*' || scopes.includes(w.scope));
}

function staticResult(gateName: string, treeOid: string, start: number, findings: GateFinding[], evidence: Record<string, unknown>): GateResult {
  return { gateName, tier: 0, passed: findings.length === 0, treeOid, durationMs: Date.now() - start, findings, evidence: { gateKind: 'static', ...evidence } };
}

// ─── Gate 1: Owned-Path & Preimage Diff Guard ────────────────────────────────

export interface OwnedPathGuardInput {
  readonly treeOid: string;
  readonly task: Pick<TaskSpec, 'id' | 'ownedPaths'>;
  readonly authoredDelta: AuthoredDelta;
  readonly languagePack: Pick<LanguagePackMetadata, 'manifestNames' | 'manifestExtensions' | 'unitRootBarrels'>;
  readonly declaredRepairPaths?: readonly string[];
  readonly unifiedDiff?: string;
  readonly strictLintPolicy?: boolean;
}

export const ownedPathGuardGate: VerificationGate<OwnedPathGuardInput> = {
  name: 'owned-path-guard',
  tier: 0,
  async run(input: OwnedPathGuardInput): Promise<GateResult> {
    const start = Date.now();
    const findings: GateFinding[] = [];
    const allowedPaths = [...input.task.ownedPaths, ...(input.declaredRepairPaths ?? [])];
    const allChanged = [...input.authoredDelta.added, ...input.authoredDelta.modified, ...input.authoredDelta.deleted];

    for (const rawPath of allChanged) {
      if (!isSafeRelativePath(rawPath)) {
        findings.push({ id: `owned-path:unsafe:${rawPath}`, severity: 'critical', category: 'unsafe-path', message: `Path '${rawPath}' escapes repository root or is absolute`, filePath: rawPath });
        continue;
      }
      const filePath = normalizeRepoPath(rawPath);
      if (isProtectedManifest(filePath, input.languagePack)) {
        findings.push({ id: `owned-path:manifest:${filePath}`, severity: 'critical', category: 'protected-manifest-edit', message: `Direct edit to protected manifest '${filePath}' is forbidden; use declarative wiring`, filePath });
      } else if (isProtectedBarrel(filePath, input.languagePack)) {
        findings.push({ id: `owned-path:barrel:${filePath}`, severity: 'critical', category: 'protected-barrel-edit', message: `Direct edit to shared unit root barrel '${filePath}' is forbidden; use declarative wiring`, filePath });
      } else if (!allowedPaths.some((a) => matchesOwnedPath(filePath, a))) {
        findings.push({ id: `owned-path:unowned:${filePath}`, severity: 'critical', category: 'unowned-path-edit', message: `Task '${input.task.id}' modified unowned path '${filePath}' outside declared ownership`, filePath });
      }
    }

    if (input.unifiedDiff && (input.strictLintPolicy ?? true)) {
      for (const hit of classifyUnifiedDiff(input.unifiedDiff, { strictLintPolicy: true }).rejectedLintSuppressions) {
        findings.push({ id: `owned-path:lint-suppress:${hit.filePath}:${hit.line}`, severity: 'critical', category: 'prohibited-lint-suppression', message: `Strict lint policy forbids adding lint suppression '${hit.line}' in production file '${hit.filePath}'`, filePath: hit.filePath });
      }
    }

    return staticResult('owned-path-guard', input.treeOid, start, findings, { checkedPaths: allChanged.length, taskId: input.task.id });
  },
};

// ─── Gate 2: Prohibited-Dependency Manifest Scanner ──────────────────────────

export interface ManifestFileContent {
  readonly path: string;
  readonly content: string;
}

export interface ProhibitedDepsInput {
  readonly treeOid: string;
  readonly manifests: readonly ManifestFileContent[];
  readonly prohibitedDependencies: readonly string[];
  readonly languagePack?: Pick<LanguagePackMetadata, 'id' | 'policyPatterns'>;
  readonly waivers?: readonly OperatorWaiver[];
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function findManifestDependencyLine(manifestPath: string, content: string, depName: string): number | undefined {
  if (manifestPath.toLowerCase().endsWith('.json')) {
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
      const hasKey = sections.some((s) => {
        const m = parsed[s];
        return Boolean(m && typeof m === 'object' && Object.keys(m as Record<string, unknown>).some((k) => k.toLowerCase() === depName.toLowerCase()));
      });
      if (!hasKey) return undefined;
    } catch {
      // Malformed JSON falls through to conservative text scan (fail closed).
    }
  }
  const esc = escapeRegExp(depName);
  const patterns = [
    new RegExp(`^\\s*["']?${esc}["']?\\s*=`, 'i'),
    new RegExp(`\\bpackage\\s*=\\s*["']${esc}["']`, 'i'),
    new RegExp(`"${esc}"\\s*:`, 'i'),
    new RegExp(`Include\\s*=\\s*["']${esc}["']`, 'i'),
    new RegExp(`<artifactId>\\s*${esc}\\s*</artifactId>`, 'i'),
    new RegExp(`(?:^|[\\s("',:])${esc}(?:[\\s)"',;=<>!~/@]|$)`, 'i'),
  ];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    if (patterns.some((re) => re.test(lines[i]!))) return i + 1;
  }
  return undefined;
}

export const prohibitedDepsGate: VerificationGate<ProhibitedDepsInput> = {
  name: 'prohibited-deps',
  tier: 0,
  async run(input: ProhibitedDepsInput): Promise<GateResult> {
    const start = Date.now();
    const findings: GateFinding[] = [];
    for (const manifest of input.manifests) {
      const normPath = normalizeRepoPath(manifest.path);
      for (const dep of input.prohibitedDependencies) {
        const line = findManifestDependencyLine(normPath, manifest.content, dep);
        if (line === undefined || hasMatchingWaiver(input.waivers, [dep, `dep:${dep}`, `${normPath}:${dep}`])) continue;
        findings.push({
          id: `prohibited-dep:${normPath}:${dep}`,
          severity: 'critical',
          category: 'prohibited-dependency',
          message: `Prohibited dependency '${dep}' found in manifest '${normPath}'`,
          filePath: normPath,
          line,
          suggestedFix: `Remove '${dep}' from '${normPath}' or use an allowed native implementation`,
        });
      }
    }
    return staticResult('prohibited-deps', input.treeOid, start, findings, { manifestsScanned: input.manifests.length, prohibitedCount: input.prohibitedDependencies.length });
  },
};

// ─── Gate 3: Stub & FFI Policy Scanner ───────────────────────────────────────

export interface AuthoredFileContent {
  readonly path: string;
  readonly content: string;
}

export interface StubAndFfiPolicyInput {
  readonly treeOid: string;
  readonly files: readonly AuthoredFileContent[];
  readonly languagePack: Pick<LanguagePackMetadata, 'id' | 'policyPatterns'>;
  readonly policy: Pick<ResolvedPolicySpec, 'ffi' | 'waivers'>;
  readonly internalFfiAllowedPaths?: readonly string[];
  readonly publicBoundaryPaths?: readonly string[];
  readonly allowTrackedStubs?: boolean;
  readonly ownedStubPaths?: readonly string[];
}

function compilePatterns(patterns: readonly string[] | undefined, category: string, findings: GateFinding[]): RegExp[] {
  const compiled: RegExp[] = [];
  for (const raw of patterns ?? []) {
    try {
      compiled.push(new RegExp(raw));
    } catch (err) {
      findings.push({ id: `policy-pattern:invalid:${category}:${raw}`, severity: 'critical', category: 'invalid-policy-pattern', message: `Invalid ${category} regex '${raw}': ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return compiled;
}

function hasMatchingPathWaiver(
  waivers: readonly OperatorWaiver[] | undefined,
  kind: 'stub' | 'ffi',
  normPath: string,
): OperatorWaiver | undefined {
  if (!waivers || waivers.length === 0) return undefined;
  const exactMatch = hasMatchingWaiver(waivers, [normPath, `${kind}:${normPath}`, `${kind}:*`]);
  if (exactMatch) return exactMatch;
  const prefix = `${kind}:`;
  return waivers.find((w) => {
    if (!w.scope.startsWith(prefix)) return false;
    const target = w.scope.slice(prefix.length).trim();
    return target.length > 0 && target !== '*' && matchesOwnedPath(normPath, target);
  });
}

function extractScopedFfiWaiverPaths(waivers: readonly OperatorWaiver[] | undefined): string[] {
  if (!waivers || waivers.length === 0) return [];
  const paths: string[] = [];
  for (const w of waivers) {
    if (!w.scope.startsWith('ffi:')) continue;
    const target = w.scope.slice(4).trim();
    if (target.length > 0 && target !== '*') paths.push(target);
  }
  return paths;
}

export const stubAndFfiPolicyGate: VerificationGate<StubAndFfiPolicyInput> = {
  name: 'stub-and-ffi-policy',
  tier: 0,
  async run(input: StubAndFfiPolicyInput): Promise<GateResult> {
    const start = Date.now();
    const findings: GateFinding[] = [];
    const stubRegexes = compilePatterns(input.languagePack.policyPatterns?.stubPatterns, 'stub', findings);
    const ffiRegexes = compilePatterns(input.languagePack.policyPatterns?.ffiPatterns, 'ffi', findings);
    const scopedFfiWaivers = extractScopedFfiWaiverPaths(input.policy.waivers);
    const effectiveInternalFfiAllowedPaths =
      input.internalFfiAllowedPaths
      ?? (input.policy.ffi === 'allow-internal' && scopedFfiWaivers.length > 0 ? scopedFfiWaivers : undefined);
    let stubHits = 0;
    let ffiHits = 0;

    for (const file of input.files) {
      const normPath = normalizeRepoPath(file.path);
      const lines = file.content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || (trimmed.startsWith('#') && !trimmed.startsWith('#[') && !trimmed.startsWith('#!'))) continue;

        for (const stubRe of stubRegexes) {
          if (!stubRe.test(line)) continue;
          stubHits++;
          const tracked = input.allowTrackedStubs === true && (input.ownedStubPaths?.some((p) => matchesOwnedPath(normPath, p)) ?? false);
          if (!tracked && !hasMatchingPathWaiver(input.policy.waivers, 'stub', normPath)) {
            findings.push({ id: `stub:${normPath}:${i + 1}`, severity: 'critical', category: 'unowned-stub', message: `Unowned placeholder/stub matched '${stubRe.source}' in '${normPath}'`, filePath: normPath, line: i + 1 });
          }
          break;
        }

        for (const ffiRe of ffiRegexes) {
          if (!ffiRe.test(line)) continue;
          ffiHits++;
          if (input.policy.ffi === 'allow') break;
          const forbidden = input.policy.ffi === 'forbid'
            || (input.publicBoundaryPaths?.some((p) => matchesOwnedPath(normPath, p)) ?? false)
            || (effectiveInternalFfiAllowedPaths !== undefined && !effectiveInternalFfiAllowedPaths.some((p) => matchesOwnedPath(normPath, p)));
          if (forbidden && !hasMatchingPathWaiver(input.policy.waivers, 'ffi', normPath)) {
            findings.push({ id: `ffi:${normPath}:${i + 1}`, severity: 'critical', category: 'prohibited-ffi', message: `FFI construct matching '${ffiRe.source}' in '${normPath}' violates ffi='${input.policy.ffi}' policy`, filePath: normPath, line: i + 1 });
          }
          break;
        }
      }
    }
    return staticResult('stub-and-ffi-policy', input.treeOid, start, findings, { filesScanned: input.files.length, ffiPolicy: input.policy.ffi, stubHits, ffiHits });
  },
};

// ─── Gate 4: Lore Symbol Coverage Gate ───────────────────────────────────────

export interface SymbolCoverageInput {
  readonly treeOid: string;
  readonly assignedSymbols: readonly string[];
  readonly mappedSymbols: Readonly<Record<string, string | readonly string[]>> | ReadonlySet<string> | readonly string[];
  readonly waivers?: readonly OperatorWaiver[];
  readonly allowEmptyAssigned?: boolean;
}

function isSymbolMapped(symbol: string, mapped: SymbolCoverageInput['mappedSymbols']): boolean {
  if (mapped instanceof Set) return mapped.has(symbol);
  if (Array.isArray(mapped)) return mapped.includes(symbol);
  const entry = (mapped as Readonly<Record<string, string | readonly string[]>>)[symbol];
  return typeof entry === 'string'
    ? entry.trim().length > 0
    : Array.isArray(entry) && entry.some((item) => typeof item === 'string' && item.trim().length > 0);
}

export const symbolCoverageGate: VerificationGate<SymbolCoverageInput> = {
  name: 'symbol-coverage',
  tier: 0,
  async run(input: SymbolCoverageInput): Promise<GateResult> {
    const start = Date.now();
    const findings: GateFinding[] = [];
    if (input.assignedSymbols.length === 0) {
      if (!input.allowEmptyAssigned) {
        findings.push({ id: 'symbol-coverage:empty-assigned', severity: 'critical', category: 'empty-symbol-coverage', message: 'Symbol coverage gate failed closed: zero assigned source symbols provided' });
      }
      return staticResult('symbol-coverage', input.treeOid, start, findings, { assignedCount: 0, mappedCount: 0, waivedCount: 0, uncoveredSymbols: [] });
    }

    let mappedCount = 0;
    let waivedCount = 0;
    const uncoveredSymbols: string[] = [];
    for (const sym of input.assignedSymbols) {
      if (isSymbolMapped(sym, input.mappedSymbols)) mappedCount++;
      else if (hasMatchingWaiver(input.waivers, [sym, `symbol:${sym}`, 'symbol:*'])) waivedCount++;
      else {
        uncoveredSymbols.push(sym);
        findings.push({ id: `symbol-coverage:missing:${sym}`, severity: 'critical', category: 'uncovered-symbol', message: `Assigned source symbol '${sym}' has no verified target mapping or operator waiver` });
      }
    }
    return staticResult('symbol-coverage', input.treeOid, start, findings, { assignedCount: input.assignedSymbols.length, mappedCount, waivedCount, uncoveredSymbols });
  },
};

// ─── Gate 5: Pre-Build External-Dependency Manifest Policy Guard ─────────────

export interface ExternalDepsGuardInput {
  readonly treeOid: string;
  readonly manifests: readonly ManifestFileContent[];
  readonly allowExternalDependencies: boolean;
  readonly allowedDependencies?: readonly string[];
  readonly workspacePackageNames?: readonly string[];
  readonly waivers?: readonly OperatorWaiver[];
}

interface DetectedExternalDep {
  readonly name: string;
  readonly line?: number;
  readonly detail: string;
}

interface CargoDepAccumulator {
  readonly name: string;
  packageName?: string;
  readonly firstLine: number;
  hasPath: boolean;
  hasWorkspaceRef: boolean;
  readonly details: string[];
}

function unquoteTomlKey(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, '');
}

/**
 * Parse Cargo.toml dependency declarations across standard tables
 * (`[dependencies]`, `[dev-dependencies]`, `[build-dependencies]`,
 * `[workspace.dependencies]`, `[target.<cfg>.dependencies]`), sub-tables
 * (`[dependencies.<crate>]`, `[target.<cfg>.dependencies.<crate>]`), and
 * dotted keys (`my_crate.workspace = true`, `my_crate.path = "../my_crate"`).
 */
function scanCargoExternalDeps(content: string): DetectedExternalDep[] {
  const lines = content.split(/\r?\n/);
  const accumulators = new Map<string, CargoDepAccumulator>();
  let inDepSection = false;
  let inWorkspaceDeps = false;
  let activeSubtableDep: string | undefined;

  const ensureAcc = (key: string, name: string, lineNum: number): CargoDepAccumulator => {
    let acc = accumulators.get(key);
    if (!acc) {
      acc = { name, firstLine: lineNum, hasPath: false, hasWorkspaceRef: false, details: [] };
      accumulators.set(key, acc);
    }
    return acc;
  };

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const sectionMatch = /^\[([^\]]+)\]/.exec(trimmed);
    if (sectionMatch) {
      const sec = sectionMatch[1]!.trim();
      activeSubtableDep = undefined;
      inWorkspaceDeps = false;
      inDepSection = false;

      if (sec === 'workspace.dependencies') {
        inWorkspaceDeps = true;
        inDepSection = true;
      } else if (/^workspace\.dependencies\.(.+)$/.test(sec)) {
        const sub = unquoteTomlKey(sec.slice('workspace.dependencies.'.length).split('.')[0]!);
        inWorkspaceDeps = true;
        inDepSection = true;
        activeSubtableDep = sub;
        ensureAcc(`ws:${sub}`, sub, i + 1);
      } else if (sec === 'dependencies' || sec === 'dev-dependencies' || sec === 'build-dependencies') {
        inDepSection = true;
      } else {
        const subMatch = /^(?:dev-|build-)?dependencies\.(.+)$/.exec(sec);
        const targetMatch = /^target\.(?:'[^']*'|"[^"]*"|[^.]+)\.(?:dev-|build-)?dependencies(?:\.(.+))?$/.exec(sec);
        if (subMatch) {
          const sub = unquoteTomlKey(subMatch[1]!.split('.')[0]!);
          inDepSection = true;
          activeSubtableDep = sub;
          ensureAcc(`dep:${sub}`, sub, i + 1);
        } else if (targetMatch) {
          inDepSection = true;
          if (targetMatch[1]) {
            const sub = unquoteTomlKey(targetMatch[1].split('.')[0]!);
            activeSubtableDep = sub;
            ensureAcc(`dep:${sub}`, sub, i + 1);
          }
        }
      }
      continue;
    }

    if (!inDepSection) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const lhsRaw = trimmed.slice(0, eqIdx).trim();
    const rhs = trimmed.slice(eqIdx + 1).trim();

    if (activeSubtableDep) {
      const fieldKey = unquoteTomlKey(lhsRaw);
      const accKey = `${inWorkspaceDeps ? 'ws' : 'dep'}:${activeSubtableDep}`;
      const acc = ensureAcc(accKey, activeSubtableDep, i + 1);
      if (fieldKey === 'path' && /^["'][^"']+["']/.test(rhs)) {
        acc.hasPath = true;
      } else if (!inWorkspaceDeps && fieldKey === 'workspace' && /^true\b/.test(rhs)) {
        acc.hasWorkspaceRef = true;
      } else if (fieldKey === 'package') {
        const pkgMatch = /^(?:"([^"]+)"|'([^']+)')/.exec(rhs);
        const pkgName = pkgMatch?.[1] ?? pkgMatch?.[2];
        if (pkgName) acc.packageName = pkgName;
      }
      acc.details.push(`${fieldKey} = ${rhs}`);
      continue;
    }

    // Handle both `crate = ...` and dotted keys `crate.workspace = true` / `crate.path = "..."`
    const dotIdx = lhsRaw.indexOf('.');
    const depName = unquoteTomlKey(dotIdx > 0 ? lhsRaw.slice(0, dotIdx) : lhsRaw);
    const subField = dotIdx > 0 ? unquoteTomlKey(lhsRaw.slice(dotIdx + 1)) : undefined;
    if (!depName) continue;

    const accKey = `${inWorkspaceDeps ? 'ws' : 'dep'}:${depName}`;
    const acc = ensureAcc(accKey, depName, i + 1);

    if (subField !== undefined) {
      if (subField === 'path' && /^["'][^"']+["']/.test(rhs)) {
        acc.hasPath = true;
      } else if (!inWorkspaceDeps && subField === 'workspace' && /^true\b/.test(rhs)) {
        acc.hasWorkspaceRef = true;
      } else if (subField === 'package') {
        const pkgMatch = /^(?:"([^"]+)"|'([^']+)')/.exec(rhs);
        const pkgName = pkgMatch?.[1] ?? pkgMatch?.[2];
        if (pkgName) acc.packageName = pkgName;
      }
      acc.details.push(`${subField} = ${rhs}`);
    } else {
      if (/\bpath\s*=\s*["'][^"']+["']/.test(rhs)) {
        acc.hasPath = true;
      }
      if (!inWorkspaceDeps && /\bworkspace\s*=\s*true\b/.test(rhs)) {
        acc.hasWorkspaceRef = true;
      }
      const pkgMatch = /(?:^|[\s,{])(?:"package"|'package'|package)\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(rhs);
      const pkgName = pkgMatch?.[1] ?? pkgMatch?.[2];
      if (pkgName) {
        acc.packageName = pkgName;
      }
      acc.details.push(rhs);
    }
  }

  const detected: DetectedExternalDep[] = [];
  for (const acc of accumulators.values()) {
    if (acc.hasPath || acc.hasWorkspaceRef) continue;
    detected.push({
      name: acc.packageName ?? acc.name,
      line: acc.firstLine,
      detail: acc.details.join(', ') || '(empty dependency table)',
    });
  }
  return detected;
}

function scanPackageJsonExternalDeps(content: string): DetectedExternalDep[] {
  const detected: DetectedExternalDep[] = [];
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    for (const sec of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const block = parsed[sec];
      if (!block || typeof block !== 'object') continue;
      for (const [depName, rawSpec] of Object.entries(block as Record<string, unknown>)) {
        const spec = typeof rawSpec === 'string' ? rawSpec : JSON.stringify(rawSpec ?? '');
        if (spec.startsWith('workspace:') || spec.startsWith('file:') || spec.startsWith('link:')) {
          continue;
        }
        detected.push({ name: depName, detail: `${sec}: "${spec}"` });
      }
    }
  } catch {
    // Ignore malformed JSON here; build gate will surface syntax error
  }
  return detected;
}

function scanGoModExternalDeps(content: string): DetectedExternalDep[] {
  const detected: DetectedExternalDep[] = [];
  const lines = content.split(/\r?\n/);
  let inRequireBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('//')) continue;
    if (/^require\s*\($/.test(trimmed)) {
      inRequireBlock = true;
      continue;
    }
    if (inRequireBlock && trimmed === ')') {
      inRequireBlock = false;
      continue;
    }
    const single = /^require\s+(\S+)\s+(\S+)/.exec(trimmed);
    const blockEntry = inRequireBlock ? /^(\S+)\s+(\S+)/.exec(trimmed) : null;
    const m = single ?? blockEntry;
    if (m) {
      detected.push({ name: m[1]!, line: i + 1, detail: m[2]! });
    }
  }
  return detected;
}

function scanManifestExternalDeps(manifestPath: string, content: string): DetectedExternalDep[] {
  const base = basename(manifestPath).toLowerCase();
  if (base === 'cargo.toml') return scanCargoExternalDeps(content);
  if (base === 'package.json') return scanPackageJsonExternalDeps(content);
  if (base === 'go.mod') return scanGoModExternalDeps(content);
  return [];
}

/**
 * Tier 0 pre-build manifest guard: when `policy.allowExternalDependencies` is
 * `false`, rejects any non-workspace external dependency in target manifests
 * BEFORE invoking build/test commands (preventing offline Cargo/npm failures).
 */
export const externalDepsGuardGate: VerificationGate<ExternalDepsGuardInput> = {
  name: 'external-deps-guard',
  tier: 0,
  async run(input: ExternalDepsGuardInput): Promise<GateResult> {
    const start = Date.now();
    if (input.allowExternalDependencies) {
      return staticResult('external-deps-guard', input.treeOid, start, [], {
        enforced: false,
        manifestsScanned: input.manifests.length,
      });
    }

    const allowedSet = new Set(
      [...(input.allowedDependencies ?? []), ...(input.workspacePackageNames ?? [])].map((d) =>
        d.toLowerCase(),
      ),
    );
    const findings: GateFinding[] = [];

    for (const manifest of input.manifests) {
      const normPath = normalizeRepoPath(manifest.path);
      for (const dep of scanManifestExternalDeps(normPath, manifest.content)) {
        if (allowedSet.has(dep.name.toLowerCase())) continue;
        if (
          hasMatchingWaiver(input.waivers, [
            dep.name,
            `dep:${dep.name}`,
            `external-dep:${dep.name}`,
            'external-dep:*',
          ])
        ) {
          continue;
        }
        findings.push({
          id: `external-dep:${normPath}:${dep.name}`,
          severity: 'critical',
          category: 'external-dependency-forbidden',
          message: `External non-workspace dependency '${dep.name}' in '${normPath}' is forbidden by policy.allowExternalDependencies=false (${dep.detail})`,
          filePath: normPath,
          ...(dep.line !== undefined ? { line: dep.line } : {}),
          suggestedFix: `Remove external dependency '${dep.name}' from '${normPath}' and use standard library or workspace-local path crates instead.`,
        });
      }
    }

    return staticResult('external-deps-guard', input.treeOid, start, findings, {
      enforced: true,
      manifestsScanned: input.manifests.length,
      violations: findings.length,
    });
  },
};
