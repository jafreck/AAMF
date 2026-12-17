/**
 * Tier 1 host-deterministic risk gate for immediate vs. deferred semantic audit.
 * Computed purely on the host from actual landed diff, Lore graph, and task metadata.
 * @module verification/risk-gate
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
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

export const DEFAULT_HIGH_FAN_OUT_THRESHOLD = 5;
export const DEFAULT_CROSS_UNIT_FAN_IN_THRESHOLD = 50;
export const DEFAULT_MAX_LINES_PER_TASK = 1500;
export const RISK_SCORE_IMMEDIATE_AUDIT_THRESHOLD = 30;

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
  readonly independentTestsPassed?: number;
  readonly graphFanOut?: number;
  readonly languagePack?: Pick<LanguagePackMetadata, 'unitRootBarrels' | 'policyPatterns'>;
  readonly highFanOutThreshold?: number;
  readonly crossUnitFanInThreshold?: number;
  readonly maxLinesPerTask?: number;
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

const CFG_TEST_LINE_RE = /^\s*#\[\s*cfg\s*\(\s*test\s*\)\s*\]/;
const INLINE_TEST_RE = /(?:^|\s|[{};])#\[\s*(?:test|tokio::test|async_std::test)(?:\s*\([^)]*\))?\s*\]|\b(?:fn|function)\s+test_[A-Za-z0-9_]+\s*\(|(?:it|test|describe)\s*\(/;
const HARD_WIRE_OR_ABI_FORMAT_RE =
  /#\[repr\s*\([^)]*\b(?:C|packed|align)\b|\bpub\s+extern\b|#\[(?:no_mangle|export_name)\b|#\w*export\b|__declspec\s*\(\s*dllexport|@Export\b|\bproto[23]\b|\bwire_format\b|\bwireType\b|\b(?:varint|endian|big_?endian|little_?endian|be16|be32|be64|le16|le32|le64|checksum|crc\d*|page_?hdr|wal_?frame)\b/i;
const PRIMITIVE_OR_TRANSPARENT_REPR_RE =
  /#\[repr\s*\(\s*(?:u8|i8|u16|i16|u32|i32|u64|i64|usize|isize|transparent)\b/;
const FFI_OR_EXTERN_CONTEXT_RE =
  /(?:#\[(?:no_mangle|export_name)\b|\b(?:unsafe\b|extern\s+"[^"]+"|pub\s+extern\b|c_void\b|c_char\b|c_int\b|HRESULT\b|GUID\b|IUnknown\b))/;
const CONCURRENCY_UNSAFE_PLATFORM_RE =
  /#\[cfg\s*\(\s*(?:target_|unix\b|windows\b|macos\b|linux\b)|\b(?:unsafe\b|extern\s+"[^"]+"|std::sync::(?:Mutex|RwLock|Condvar|Barrier|atomic::|mpsc::)|Atomic(?:Bool|I8|I16|I32|I64|Isize|U8|U16|U32|U64|Usize|Ptr)|Mutex\b|RwLock\b|std::thread|tokio::spawn|pthread_|libc::|syscall\b|sync\.(?:Mutex|RWMutex|WaitGroup|atomic)|go\s+func\b|DllImport\b|LibraryImport\b|Marshal\.|ctypes\b|cffi\b|process\.dlopen\b)/;
const PURE_MODULE_DECL_LINE_RE =
  /^\s*(?:(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*;|export\s+\*\s+from\s+['"][^'"]+['"]\s*;?|from\s+\.[A-Za-z0-9_.]+\s+import\s+[A-Za-z0-9_,\s*]+)$/;

export function isCommentOnlyLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('//')) return true;
  if (trimmed.startsWith('/*')) {
    const closeIdx = trimmed.indexOf('*/', 2);
    return closeIdx === -1 || trimmed.slice(closeIdx + 2).trim().length === 0;
  }
  if (trimmed === '*' || trimmed.startsWith('* ') || trimmed.startsWith('*\t')) return true;
  if (trimmed === '*/') return true;
  // Shell/Python/YAML comments (never Rust attributes `#[...]` or `#![...]` or C preprocessor `#define`)
  if (trimmed.startsWith('#') && !/^#(?:!|\[|[A-Za-z])/.test(trimmed)) return true;
  return false;
}

const EXTERNAL_BINARY_OR_FFI_MANIFEST_RE =
  /\b(?:cdylib|staticlib)\b|\[\[\s*bin\s*\]\]|"bin"\s*:/;

/**
 * Scope `publicBoundaryPaths` for task-level risk gating to genuine external
 * boundary units: L0 foundational hubs, leaf deliverables with no downstream
 * workspace dependents, or units whose manifest declares `cdylib`/`staticlib`/`bin`.
 */
export function resolveUnitPublicBoundaryPaths(
  plan: Pick<FrozenPlan, 'units'>,
  unit: Pick<CompilationUnitSpec, 'id' | 'targetPath' | 'dependsOn' | 'isPublicBoundary'>,
  manifests: readonly ManifestFileContent[],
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
      && EXTERNAL_BINARY_OR_FFI_MANIFEST_RE.test(m.content);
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

function isPureModuleDeclDiff(wiringDiff: string): boolean {
  const changed = wiringDiff
    .split(/\r?\n/)
    .filter((l) => (l.startsWith('+') && !l.startsWith('+++ ')) || (l.startsWith('-') && !l.startsWith('--- ')))
    .map((l) => l.slice(1).trim())
    .filter(Boolean);
  return changed.length > 0 && changed.every((l) => PURE_MODULE_DECL_LINE_RE.test(l));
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
  languagePack?: Pick<LanguagePackMetadata, 'policyPatterns'>,
  testFilePaths?: ReadonlySet<string>,
): ProductionDiffHardRisk {
  const effectiveTestPaths =
    testFilePaths
    ?? new Set(
      classifyUnifiedDiff(unifiedDiff)
        .files.filter((f) => f.isTestFile)
        .map((f) => normalizePath(f.path)),
    );
  const prodAddedLines = extractProductionAddedLines(unifiedDiff, effectiveTestPaths).filter(
    (l) => !isCommentOnlyLine(l) && !CFG_TEST_LINE_RE.test(l),
  );
  if (prodAddedLines.length === 0) {
    return {
      hasWireOrAbi: false,
      hasConcurrencyUnsafeOrPlatform: false,
      productionAddedLineCount: 0,
    };
  }
  const hasFfiContext = prodAddedLines.some((l) => FFI_OR_EXTERN_CONTEXT_RE.test(l));
  const hasWireOrAbi = prodAddedLines.some(
    (l) => HARD_WIRE_OR_ABI_FORMAT_RE.test(l) || (hasFfiContext && PRIMITIVE_OR_TRANSPARENT_REPR_RE.test(l)),
  );
  const packFfiRegexes = (languagePack?.policyPatterns?.ffiPatterns ?? []).flatMap((raw) => {
    try { return [new RegExp(raw)]; } catch { return []; }
  });
  const hasConcurrencyUnsafeOrPlatform = prodAddedLines.some(
    (l) => CONCURRENCY_UNSAFE_PLATFORM_RE.test(l) || packFfiRegexes.some((re) => re.test(l)),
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
  const diffClass = classifyUnifiedDiff(input.unifiedDiff);
  const testFilePaths = new Set(
    diffClass.files.filter((f) => f.isTestFile).map((f) => normalizePath(f.path)),
  );
  const hasInlineTests = input.unifiedDiff.split(/\r?\n/).some((line) =>
    line.startsWith('+') && !line.startsWith('+++') && INLINE_TEST_RE.test(line.slice(1)),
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
    && !(input.wiringDiff !== undefined && isPureModuleDeclDiff(input.wiringDiff));
  if (hasNonTrivialWiring) {
    reasons.push('non-declaration-wiring');
    riskScore += 15;
  }

  if (input.usedWaiver) {
    hasHardTrigger = true;
    reasons.push('operator-waiver-used');
    riskScore += 20;
  }
  if (diffClass.hasProductionChanges && !diffClass.hasTestChanges && !hasInlineTests && (input.independentTestsPassed ?? 0) <= 0) {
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
