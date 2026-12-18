/**
 * Tier 0 ($0) deterministic, fail-closed static verification gates.
 * @module verification/static-gates
 */

import { posix } from 'node:path';
import { ambiguousMultilineSyntax, isLintSuppression, isTestFilePath, unambiguousLineComment, type DiffSyntaxPack } from '../languages/diff-syntax.js';
import { readManifestDependencyEvidence, resolveLocalManifestDependency } from '../languages/manifest-policy.js';
import type { LanguagePackMetadata } from '../languages/types.js';
import { isProtectedManifest } from '../workspace/manifests.js';
import type {
  AuthoredDelta,
  GateFinding,
  GateResult,
  TaskSpec,
  VerificationGate,
} from '../spec/contracts.js';
import type { OperatorWaiver, ResolvedPolicySpec } from '../spec/schema.js';

export { isProtectedManifest } from '../workspace/manifests.js';
export { isTestFilePath } from '../languages/diff-syntax.js';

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
  readonly languagePack?: DiffSyntaxPack;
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
    const isTest = isTestFilePath(filePath, opts?.testPathPatterns, opts?.languagePack);
    const isSuppression = (line: string) => isLintSuppression(line, filePath, opts?.languagePack);
    for (const line of added) {
      if (isSuppression(line)) addedLintSuppressions.push({ filePath, line: line.trim(), isTestFile: isTest });
    }
    const changed = [...removed, ...added];
    const ambiguous = !filePath || filePath === '/dev/null' || [...changed, ...ctx].some((l) => ambiguousMultilineSyntax.test(l));
    let cls: DiffClass = 'production-or-unknown';
    if (!ambiguous || isTest) {
      if (isWhitespaceOnly(removed, added)) cls = 'whitespace-only';
      else if (changed.every((l) => !l.trim() || isSuppression(l))) cls = 'lint-attr-only';
      else if (!ambiguous && changed.every((l) => !l.trim() || unambiguousLineComment.test(l))) cls = 'comment-only';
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
    const isTest = isTestFilePath(path, opts?.testPathPatterns, opts?.languagePack);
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
  readonly languagePack: Pick<LanguagePackMetadata, 'manifestNames' | 'manifestExtensions' | 'unitRootBarrels'> & DiffSyntaxPack;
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
      for (const hit of classifyUnifiedDiff(input.unifiedDiff, { strictLintPolicy: true, languagePack: input.languagePack }).rejectedLintSuppressions) {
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
  readonly languagePack?: Pick<LanguagePackMetadata, 'manifestFormats'>;
  readonly waivers?: readonly OperatorWaiver[];
}

function manifestDependencyPolicyInputs(
  gateName: string, manifests: readonly ManifestFileContent[], languagePack?: Pick<LanguagePackMetadata, 'manifestFormats'>,
) {
  const results = manifests.map((manifest) => ({
    path: normalizeRepoPath(manifest.path),
    manifestPath: manifest.path,
    result: readManifestDependencyEvidence(manifest.path, manifest.content, languagePack),
  }));
  const available = results.flatMap(({ path, manifestPath, result }) =>
    result.status === 'available' ? [{ path, manifestPath, dependencies: result.dependencies }] : []);
  const unavailable = results.flatMap(({ path, result }) => result.status === 'unavailable' ? [{ path, reason: result.reason }] : []);
  const findings: GateFinding[] = unavailable.map(({ path, reason }) => ({
    id: `${gateName}:unavailable:${path}`,
    severity: 'critical',
    category: 'manifest-dependency-evidence-unavailable',
    message: `Dependency policy evidence unavailable for manifest '${path}': ${reason}`,
    filePath: path,
  }));
  return {
    available, findings,
    evidence: {
      manifestsScanned: available.length,
      nonDependencyManifests: results.filter(({ result }) => result.status === 'not-applicable').map(({ path }) => path),
      unavailableManifests: unavailable,
    },
  };
}

export const prohibitedDepsGate: VerificationGate<ProhibitedDepsInput> = {
  name: 'prohibited-deps',
  tier: 0,
  async run(input: ProhibitedDepsInput): Promise<GateResult> {
    const start = Date.now();
    if (input.prohibitedDependencies.length === 0) {
      return staticResult('prohibited-deps', input.treeOid, start, [], { enforced: false, manifestsScanned: 0, prohibitedCount: 0 });
    }
    const { available, findings, evidence } = manifestDependencyPolicyInputs('prohibited-dep', input.manifests, input.languagePack);
    for (const { path, dependencies } of available) {
      const byName = new Map<string, number | undefined>();
      for (const dependency of dependencies) {
        for (const name of [dependency.name, ...(dependency.aliases ?? [])]) byName.set(name.toLowerCase(), dependency.line);
      }
      for (const dep of input.prohibitedDependencies) {
        const key = dep.toLowerCase();
        if (!byName.has(key) || hasMatchingWaiver(input.waivers, [dep, `dep:${dep}`, `${path}:${dep}`])) continue;
        const line = byName.get(key);
        findings.push({
          id: `prohibited-dep:${path}:${dep}`,
          severity: 'critical',
          category: 'prohibited-dependency',
          message: `Prohibited dependency '${dep}' found in manifest '${path}'`,
          filePath: path,
          ...(line !== undefined ? { line } : {}),
          suggestedFix: `Remove '${dep}' from '${path}' or use an allowed native implementation`,
        });
      }
    }
    return staticResult('prohibited-deps', input.treeOid, start, findings, { ...evidence, enforced: true, prohibitedCount: input.prohibitedDependencies.length });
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

export const stubAndFfiPolicyGate: VerificationGate<StubAndFfiPolicyInput> = {
  name: 'stub-and-ffi-policy',
  tier: 0,
  async run(input: StubAndFfiPolicyInput): Promise<GateResult> {
    const start = Date.now();
    const findings: GateFinding[] = [];
    const stubRegexes = compilePatterns(input.languagePack.policyPatterns?.stubPatterns, 'stub', findings);
    const ffiRegexes = compilePatterns(input.languagePack.policyPatterns?.ffiPatterns, 'ffi', findings);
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
          if (!tracked && !hasMatchingWaiver(input.policy.waivers, [normPath, `stub:${normPath}`, 'stub:*'])) {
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
            || (input.internalFfiAllowedPaths !== undefined && !input.internalFfiAllowedPaths.some((p) => matchesOwnedPath(normPath, p)));
          if (forbidden && !hasMatchingWaiver(input.policy.waivers, [normPath, `ffi:${normPath}`, 'ffi:*'])) {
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
  readonly languagePack?: Pick<LanguagePackMetadata, 'manifestFormats'>;
  readonly waivers?: readonly OperatorWaiver[];
}

/**
 * Tier 0 pre-build manifest guard: when `policy.allowExternalDependencies` is
 * `false`, rejects any non-workspace external dependency in target manifests
 * BEFORE invoking build/test commands.
 */
export const externalDepsGuardGate: VerificationGate<ExternalDepsGuardInput> = {
  name: 'external-deps-guard',
  tier: 0,
  async run(input: ExternalDepsGuardInput): Promise<GateResult> {
    const start = Date.now();
    if (input.allowExternalDependencies) {
      return staticResult('external-deps-guard', input.treeOid, start, [], {
        enforced: false,
        manifestsScanned: 0,
      });
    }

    const allowedSet = new Set((input.allowedDependencies ?? []).map((name) => name.toLowerCase()));
    const workspaceNames = new Set((input.workspacePackageNames ?? []).map((name) => name.toLowerCase()));
    const { available, findings, evidence } = manifestDependencyPolicyInputs('external-dep', input.manifests, input.languagePack);
    let violations = 0;

    for (const { path, manifestPath, dependencies } of available) {
      const reported = new Set<string>();
      for (const dep of dependencies) {
        if (dep.source === 'workspace' || (dep.source === 'local' && resolveLocalManifestDependency(manifestPath, dep.localPath) !== undefined)) continue;
        const name = dep.name.toLowerCase();
        if (allowedSet.has(name) || reported.has(name) || (dep.source === 'workspace-candidate' && workspaceNames.has(name))) continue;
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
        reported.add(name);
        violations++;
        findings.push({
          id: `external-dep:${path}:${dep.name}`,
          severity: 'critical',
          category: 'external-dependency-forbidden',
          message: `External non-workspace dependency '${dep.name}' in '${path}' is forbidden by policy.allowExternalDependencies=false (${dep.detail}${dep.source === 'local' ? '; path does not resolve inside the candidate repository' : ''})`,
          filePath: path,
          ...(dep.line !== undefined ? { line: dep.line } : {}),
          suggestedFix: `Remove external dependency '${dep.name}' from '${path}' and use the standard library or a workspace-local dependency instead.`,
        });
      }
    }

    return staticResult('external-deps-guard', input.treeOid, start, findings, {
      ...evidence,
      enforced: true,
      violations,
    });
  },
};
