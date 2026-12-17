/**
 * Tier 1 host-deterministic risk gate for immediate vs. deferred semantic audit.
 * Computed purely on the host from actual landed diff, Lore graph, and task metadata.
 * @module verification/risk-gate
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { isCommentOnlyLine, type DiffSyntaxPack } from '../languages/diff-syntax.js';
import { BUILT_IN_LANGUAGE_METADATA, resolveManifestFormat } from '../languages/metadata.js';
import type { LanguagePackMetadata } from '../languages/types.js';
import type {
  AuthoredDelta,
  CompilationUnitSpec,
  FrozenPlan,
  GateResult,
  TaskSpec,
  VerificationGate,
} from '../spec/contracts.js';
import type { AuditMode } from '../spec/schema.js';
import { classifyUnifiedDiff, type ManifestFileContent } from './static-gates.js';

type RiskPack = Pick<LanguagePackMetadata, 'apiSyntax' | 'riskSyntax' | 'policyPatterns' | 'pureModuleDeclaration'> & DiffSyntaxPack;

export interface RiskEvaluationInput {
  readonly planHash: string;
  readonly treeOid?: string;
  readonly task: Pick<
    TaskSpec,
    | 'id'
    | 'unitId'
    | 'ownedPaths'
    | 'isFacadeOrShared'
    | 'touchesPublicApi'
    | 'touchesConcurrencyOrUnsafe'
    | 'fanOut'
    | 'crossUnitFanIn'
    | 'maxCyclomatic'
  > & { readonly estimatedLines?: number };
  readonly auditMode: AuditMode;
  readonly sampleRate: number;
  readonly authoredDelta: AuthoredDelta;
  readonly unifiedDiff: string;
  readonly wiringPaths?: readonly string[];
  readonly wiringDiff?: string;
  readonly isPureModuleDeclarationWiring?: boolean;
  readonly usedWaiver?: boolean;
  readonly publicBoundaryPaths?: readonly string[];
  /** Passing tests attributable to this task, not the unit-wide test total. */
  readonly independentTestsPassed?: number;
  readonly languagePack?: RiskPack;
  /**
   * When true and production added lines are present in `unifiedDiff`, evaluate
   * concurrency/unsafe risk from the actual landed target diff instead of stale
   * Stage 2 source-symbol regex metadata (`task.touchesConcurrencyOrUnsafe`).
   */
  readonly preferLiveDiffForConcurrency?: boolean;
}

export interface RiskDecision {
  readonly requiresImmediateAudit: boolean;
  readonly reasons: readonly string[];
  readonly sampledForBenchmark: boolean;
  readonly riskScore: number;
  readonly deferralReason?: string;
  readonly sampleHashValue: number;
}

const wireFormat = /\b(?:proto[23]|wire_format|wireType|varint|endian|big_?endian|little_?endian|be16|be32|be64|le16|le32|le64|checksum|crc\d*|page_?hdr|wal_?frame)\b/i;
const concurrencyPrimitives = /\b(?:Mutex|RwLock)\b/;

/**
 * Scope `publicBoundaryPaths` for task-level risk gating to genuine external
 * boundary units: L0 foundational hubs, leaf deliverables with no downstream
 * workspace dependents, or units whose manifest declares an external target.
 */
export function resolveUnitPublicBoundaryPaths(
  plan: Pick<FrozenPlan, 'units'>,
  unit: Pick<CompilationUnitSpec, 'id' | 'targetPath' | 'dependsOn' | 'isPublicBoundary'>,
  manifests: readonly ManifestFileContent[],
  pack?: Pick<LanguagePackMetadata, 'manifestFormats'>,
): string[] {
  if (!unit.isPublicBoundary) return [];
  const isL0Foundation = unit.dependsOn.length === 0;
  const hasDownstreamDependents = plan.units.some(
    (other) => other.id !== unit.id && other.dependsOn.includes(unit.id),
  );
  const normUnitTarget = normalizePath(unit.targetPath);
  const unitManifestDeclaresExternalTarget = manifests.some((m) => {
    const nm = normalizePath(m.path);
    return (nm === normUnitTarget || nm.startsWith(`${normUnitTarget}/`))
      && resolveManifestFormat(nm, pack)?.declaresExternalTarget?.(m.content);
  });
  return isL0Foundation || !hasDownstreamDependents || unitManifestDeclaresExternalTarget
    ? [unit.targetPath]
    : [];
}

const normalizePath = (p: string): string => posix.normalize(p.replaceAll('\\', '/').replace(/^\.\//, ''));

function extractProductionAddedLines(diff: string, testFilePaths: ReadonlySet<string>): string[] {
  const lines = diff.split(/\r?\n/);
  const hasFileHeaders = lines.some((l) => l.startsWith('diff --git ') || l.startsWith('+++ '));
  if (!hasFileHeaders) {
    return lines.filter((l) => l.startsWith('+') && !l.startsWith('+++ ')).map((l) => l.slice(1));
  }
  const result: string[] = [];
  let inTestFile = false;
  for (const line of lines) {
    if (line.startsWith('+++ ')) {
      const rawPath = line.slice(4).trim().replace(/^b\//, '');
      inTestFile = testFilePaths.has(normalizePath(rawPath));
      continue;
    }
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (m?.[2]) {
        inTestFile = testFilePaths.has(normalizePath(m[2]));
      }
      continue;
    }
    if (!inTestFile && line.startsWith('+')) {
      result.push(line.slice(1));
    }
  }
  return result;
}

function isPureModuleDeclDiff(wiringDiff: string, pack?: RiskPack): boolean {
  const changed = wiringDiff
    .split(/\r?\n/)
    .filter((l) => (l.startsWith('+') && !l.startsWith('+++ ')) || (l.startsWith('-') && !l.startsWith('--- ')))
    .map((l) => l.slice(1).trim())
    .filter(Boolean);
  const packs = pack ? [pack] : BUILT_IN_LANGUAGE_METADATA;
  return changed.length > 0 && changed.every((line) => packs.some((p) => p.pureModuleDeclaration?.test(line)));
}

function matchesAnyPath(changed: readonly string[], targets: readonly string[]): boolean {
  if (targets.length === 0) return false;
  const normTargets = targets.map(normalizePath);
  return changed.some((p) => normTargets.some((t) => p === t || p.startsWith(`${t}/`) || p.endsWith(`/${t}`)));
}

/** Reproducible deterministic hash in `[0, 1)` from `sha256(planHash + ':' + taskId)`. */
export function computeDeterministicSampleValue(planHash: string, taskId: string): number {
  const digest = createHash('sha256').update(`${planHash}:${taskId}`).digest('hex');
  return Number.parseInt(digest.slice(0, 8), 16) / 0x1_0000_0000;
}

export interface ProductionDiffHardRisk {
  readonly hasWireOrAbi: boolean;
  readonly hasConcurrencyUnsafeOrPlatform: boolean;
  readonly productionAddedLineCount: number;
}

/**
 * Inspect non-test, non-comment added lines in a unified diff for hard-risk
 * signals (`wire-format-or-external-abi` and `concurrency-unsafe-or-platform`).
 */
export function detectProductionDiffHardRisk(
  unifiedDiff: string,
  languagePack?: RiskPack,
  testFilePaths?: ReadonlySet<string>,
): ProductionDiffHardRisk {
  const effectiveTestPaths =
    testFilePaths
    ?? new Set(
      classifyUnifiedDiff(unifiedDiff, { languagePack })
        .files.filter((f) => f.isTestFile)
        .map((f) => normalizePath(f.path)),
    );
  const packs = languagePack ? [languagePack] : BUILT_IN_LANGUAGE_METADATA;
  const prodAddedLines = extractProductionAddedLines(unifiedDiff, effectiveTestPaths)
    .filter((line) => !isCommentOnlyLine(line) && !packs.some((pack) => pack.apiSyntax?.testModule?.test(line)));
  if (prodAddedLines.length === 0) {
    return {
      hasWireOrAbi: false,
      hasConcurrencyUnsafeOrPlatform: false,
      productionAddedLineCount: 0,
    };
  }
  const risks = packs.flatMap((pack) => pack.riskSyntax ? [pack.riskSyntax] : []);
  const hasFfiContext = prodAddedLines.some((line) => risks.some((risk) => risk.ffiContext?.test(line)));
  const hasWireOrAbi = prodAddedLines.some(
    (line) => wireFormat.test(line) || risks.some((risk) =>
      risk.externalAbi?.test(line) || (hasFfiContext && risk.abiRepresentation?.test(line)),
    ),
  );
  const packFfiRegexes = (languagePack?.policyPatterns?.ffiPatterns ?? []).map((raw) => new RegExp(raw));
  const hasConcurrencyUnsafeOrPlatform = prodAddedLines.some(
    (line) => concurrencyPrimitives.test(line) || risks.some((risk) => risk.concurrencyUnsafeOrPlatform?.test(line))
      || packFfiRegexes.some((re) => re.test(line)),
  );
  return {
    hasWireOrAbi,
    hasConcurrencyUnsafeOrPlatform,
    productionAddedLineCount: prodAddedLines.length,
  };
}

/**
 * Evaluate task risk purely on the host from landed diff and task metadata.
 *
 * Task-level immediate LLM audit triggers ONLY on genuine
 * hard-risk signals (`unsafe`/FFI/platform code, wire/on-disk binary formats,
 * explicit external ABI boundary paths, `auditMode: 'every-task'`, waiver /
 * repair use, missing test evidence, or deterministic benchmark sample) — NOT
 * ordinary `touchesPublicApi` or routine `fanOut` on internal modules that are
 * audited holistically at the Unit Gate.
 */
export function evaluateTaskRisk(input: RiskEvaluationInput): RiskDecision {
  const reasons: string[] = [];
  let riskScore = 0;
  let hasHardTrigger = false;

  const changedPaths = [...input.authoredDelta.added, ...input.authoredDelta.modified, ...input.authoredDelta.deleted].map(normalizePath);
  const diffClass = classifyUnifiedDiff(input.unifiedDiff, { languagePack: input.languagePack });
  const testFilePaths = new Set(
    diffClass.files.filter((f) => f.isTestFile).map((f) => normalizePath(f.path)),
  );
  const diffHardRisk = detectProductionDiffHardRisk(
    input.unifiedDiff,
    input.languagePack,
    testFilePaths,
  );

  if (input.auditMode === 'every-task') reasons.push('audit-mode:every-task');

  // Hard trigger 1: Wire / on-disk binary format or explicit external ABI boundary path.
  const touchesExplicitPublicBoundary = matchesAnyPath(changedPaths, input.publicBoundaryPaths ?? []);
  if (diffHardRisk.hasWireOrAbi || touchesExplicitPublicBoundary) {
    hasHardTrigger = true;
    reasons.push('wire-format-or-external-abi');
    riskScore += 35;
  }

  // Hard trigger 2: Unsafe / FFI / concurrency / platform-specific code
  const useTaskConcurrencyMeta = !(
    input.preferLiveDiffForConcurrency && diffHardRisk.productionAddedLineCount > 0
  );
  if (
    (useTaskConcurrencyMeta && input.task.touchesConcurrencyOrUnsafe)
    || diffHardRisk.hasConcurrencyUnsafeOrPlatform
  ) {
    hasHardTrigger = true;
    reasons.push('concurrency-unsafe-or-platform');
    riskScore += 35;
  }

  // Informational (non-triggering) signals deferred to Unit Gate unless paired with a hard trigger
  const wiringPaths = input.wiringPaths ?? [];
  const hasNonTrivialWiring =
    wiringPaths.length > 0
    && !input.isPureModuleDeclarationWiring
    && !(input.wiringDiff !== undefined && isPureModuleDeclDiff(input.wiringDiff, input.languagePack));
  if (hasNonTrivialWiring) {
    reasons.push('non-declaration-wiring');
    riskScore += 15;
  }

  if (input.usedWaiver) {
    hasHardTrigger = true;
    reasons.push('operator-waiver-used');
    riskScore += 20;
  }
  const independentTestsPassed = input.independentTestsPassed ?? 0;
  if (diffClass.hasProductionChanges && !(Number.isSafeInteger(independentTestsPassed) && independentTestsPassed > 0)) {
    hasHardTrigger = true;
    reasons.push('missing-independent-test-evidence');
    riskScore += 25;
  }

  const cappedScore = Math.min(100, riskScore);
  const sampleHashValue = computeDeterministicSampleValue(input.planHash, input.task.id);
  const highRisk = input.auditMode === 'every-task' || hasHardTrigger;

  if (highRisk) {
    return {
      requiresImmediateAudit: true,
      reasons,
      sampledForBenchmark: false,
      riskScore: cappedScore,
      sampleHashValue,
    };
  }

  const clampedRate = Math.max(0, Math.min(1, input.sampleRate));
  const sampledForBenchmark = clampedRate > 0 && (clampedRate >= 1 || sampleHashValue < clampedRate);
  if (sampledForBenchmark) {
    return {
      requiresImmediateAudit: true,
      reasons: [...reasons, 'benchmark-sample'],
      sampledForBenchmark: true,
      riskScore: cappedScore,
      sampleHashValue,
    };
  }

  return {
    requiresImmediateAudit: false,
    reasons,
    sampledForBenchmark: false,
    riskScore: cappedScore,
    deferralReason: `low-risk task '${input.task.id}' deferred to unit gate (auditMode=risk-gated, riskScore=${cappedScore}, sampleHash=${sampleHashValue.toFixed(4)} >= sampleRate=${clampedRate})`,
    sampleHashValue,
  };
}

/** Wrap host-deterministic risk evaluation as a Tier 1 `VerificationGate`. */
export function createRiskGate(): VerificationGate<RiskEvaluationInput> {
  return {
    name: 'task-risk-gate',
    tier: 1,
    async run(input: RiskEvaluationInput): Promise<GateResult> {
      const start = Date.now();
      const decision = evaluateTaskRisk(input);
      return {
        gateName: 'task-risk-gate',
        tier: 1,
        passed: true,
        treeOid: input.treeOid ?? 'unbound',
        durationMs: Date.now() - start,
        findings: [],
        deferred: !decision.requiresImmediateAudit,
        ...(decision.deferralReason ? { deferralReason: decision.deferralReason } : {}),
        evidence: { gateKind: 'static', ...decision },
      };
    },
  };
}
