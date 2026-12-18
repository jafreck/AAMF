/**
 * Tier 0 ($0) deterministic, fail-closed static verification gates.
 * @module verification/static-gates
 */

import { posix } from 'node:path';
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
import type { OperatorWaiver } from '../spec/schema.js';

export { isProtectedManifest } from '../workspace/manifests.js';
const normalizeRepoPath = (raw: string): string =>
  posix.normalize(raw.replaceAll('\\', '/').replace(/^(?:a|b)\//, '').replace(/^\.\//, ''));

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
  readonly languagePack: Pick<LanguagePackMetadata, 'manifestNames' | 'manifestExtensions' | 'unitRootBarrels'>;
  readonly declaredRepairPaths?: readonly string[];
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

// ─── Gate 4: Lore Symbol Coverage Gate ───────────────────────────────────────

export interface SymbolCoverageInput {
  readonly treeOid: string;
  readonly assignedSymbols: readonly string[];
  /** Target symbols observed on this tree; absent when no observation exists, leaving coverage unverified. */
  readonly mappedSymbols?: Readonly<Record<string, string | readonly string[]>> | ReadonlySet<string> | readonly string[];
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

    const observed = input.mappedSymbols;
    if (observed === undefined) {
      const isWaived = (sym: string) => hasMatchingWaiver(input.waivers, [sym, `symbol:${sym}`, 'symbol:*']);
      const unverifiedSymbols = input.assignedSymbols.filter((sym) => !isWaived(sym));
      const evidence = {
        coverageStatus: unverifiedSymbols.length > 0 ? 'unverified' : 'verified',
        assignedCount: input.assignedSymbols.length,
        waivedCount: input.assignedSymbols.length - unverifiedSymbols.length,
        unverifiedSymbols,
      };
      return staticResult('symbol-coverage', input.treeOid, start, findings, evidence);
    }

    let mappedCount = 0;
    let waivedCount = 0;
    const uncoveredSymbols: string[] = [];
    for (const sym of input.assignedSymbols) {
      if (isSymbolMapped(sym, observed)) mappedCount++;
      else if (hasMatchingWaiver(input.waivers, [sym, `symbol:${sym}`, 'symbol:*'])) waivedCount++;
      else {
        uncoveredSymbols.push(sym);
        findings.push({ id: `symbol-coverage:missing:${sym}`, severity: 'critical', category: 'uncovered-symbol', message: `Assigned source symbol '${sym}' has no verified target mapping or operator waiver` });
      }
    }
    return staticResult('symbol-coverage', input.treeOid, start, findings, { coverageStatus: 'verified', assignedCount: input.assignedSymbols.length, mappedCount, waivedCount, uncoveredSymbols });
  },
};

/** Execution receipts cannot be deferred, so unobserved symbol coverage is deferred as a disposition. */
export function deferUnverifiedSymbolCoverage(result: GateResult): GateResult {
  if (!result.passed || result.deferred || result.evidence?.['coverageStatus'] !== 'unverified') return result;
  return {
    ...result,
    deferred: true,
    deferralReason: 'Symbol coverage unverified: no target symbol observation is available for this tree',
  };
}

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
