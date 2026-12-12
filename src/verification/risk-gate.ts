/**
 * Tier 1 host-deterministic risk gate for immediate vs. deferred semantic audit.
 * Computed purely on the host from actual landed diff, Lore graph, and task metadata.
 * @module verification/risk-gate
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { LanguagePackMetadata } from '../languages/types.js';
import type { AuthoredDelta, GateResult, TaskSpec, VerificationGate } from '../spec/contracts.js';
import type { AuditMode } from '../spec/schema.js';
import { classifyUnifiedDiff } from './static-gates.js';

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
  readonly usedOwnershipRepair?: boolean;
  readonly usedWaiver?: boolean;
  readonly publicBoundaryPaths?: readonly string[];
  readonly independentTestsPassed?: number;
  readonly graphFanOut?: number;
  readonly languagePack?: Pick<LanguagePackMetadata, 'unitRootBarrels' | 'policyPatterns'>;
  readonly highFanOutThreshold?: number;
  readonly crossUnitFanInThreshold?: number;
  readonly maxLinesPerTask?: number;
}

export interface RiskDecision {
  readonly requiresImmediateAudit: boolean;
  readonly reasons: readonly string[];
  readonly sampledForBenchmark: boolean;
  readonly riskScore: number;
  readonly deferralReason?: string;
  readonly sampleHashValue: number;
}

const PUBLIC_API_OR_WIRE_RE =
  /#\[repr\s*\(|\bpub\s+extern\b|\bexport\s+(?:declare\s+)?(?:interface|type|class|function|enum)\b|#\w*export\b|__declspec\s*\(\s*dllexport|@Export\b|\bproto[23]\b|\bwire_format\b|\bwireType\b/;
const CONCURRENCY_UNSAFE_PLATFORM_RE =
  /#\[cfg\s*\(\s*(?:target_|unix\b|windows\b|macos\b|linux\b)|\b(?:unsafe\b|extern\s+"[^"]+"|std::sync::|Atomic(?:Bool|I8|I16|I32|I64|Isize|U8|U16|U32|U64|Usize|Ptr)|Mutex\b|RwLock\b|std::thread|tokio::spawn|pthread_|libc::|syscall\b|sync\.(?:Mutex|RWMutex|WaitGroup|atomic)|go\s+func\b|DllImport\b|LibraryImport\b|Marshal\.|ctypes\b|cffi\b|process\.dlopen\b)/;
const PURE_MODULE_DECL_LINE_RE =
  /^\s*(?:(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*;|export\s+\*\s+from\s+['"][^'"]+['"]\s*;?|from\s+\.[A-Za-z0-9_.]+\s+import\s+[A-Za-z0-9_,\s*]+)$/;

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

/** Evaluate task risk purely on the host from landed diff, Lore graph, and task metadata. */
export function evaluateTaskRisk(input: RiskEvaluationInput): RiskDecision {
  const reasons: string[] = [];
  let riskScore = 0;
  let hasHardTrigger = false;

  const changedPaths = [...input.authoredDelta.added, ...input.authoredDelta.modified, ...input.authoredDelta.deleted].map(normalizePath);
  const diffClass = classifyUnifiedDiff(input.unifiedDiff);
  const testFilePaths = new Set(
    diffClass.files.filter((f) => f.isTestFile).map((f) => normalizePath(f.path)),
  );
  const prodAddedLines = extractProductionAddedLines(input.unifiedDiff, testFilePaths);
  const threshold = input.highFanOutThreshold ?? DEFAULT_HIGH_FAN_OUT_THRESHOLD;
  const crossUnitFanInThreshold = input.crossUnitFanInThreshold ?? DEFAULT_CROSS_UNIT_FAN_IN_THRESHOLD;
  const maxLinesPerTask = input.maxLinesPerTask ?? DEFAULT_MAX_LINES_PER_TASK;

  if (input.auditMode === 'every-task') reasons.push('audit-mode:every-task');

  const diffHasPublicOrWire = prodAddedLines.some((l) => PUBLIC_API_OR_WIRE_RE.test(l));
  if (diffHasPublicOrWire) hasHardTrigger = true;
  if (
    input.task.touchesPublicApi
    || matchesAnyPath(changedPaths, input.publicBoundaryPaths ?? [])
    || diffHasPublicOrWire
  ) {
    reasons.push('public-api-or-wire-format');
    riskScore += 30;
  }

  const packFfiRegexes = (input.languagePack?.policyPatterns?.ffiPatterns ?? []).flatMap((raw) => {
    try { return [new RegExp(raw)]; } catch { return []; }
  });
  const diffHasUnsafeOrPlatform = prodAddedLines.some(
    (l) => CONCURRENCY_UNSAFE_PLATFORM_RE.test(l) || packFfiRegexes.some((re) => re.test(l)),
  );
  if (diffHasUnsafeOrPlatform) hasHardTrigger = true;
  if (input.task.touchesConcurrencyOrUnsafe || diffHasUnsafeOrPlatform) {
    reasons.push('concurrency-unsafe-or-platform');
    riskScore += 35;
  }

  // Cross-unit blast radius: prefer crossUnitFanIn when populated; fallback to raw fanOut otherwise.
  if (input.task.crossUnitFanIn !== undefined) {
    if (input.task.crossUnitFanIn >= crossUnitFanInThreshold) {
      reasons.push(`high-cross-unit-fan-in:${input.task.crossUnitFanIn}>=${crossUnitFanInThreshold}`);
      riskScore += 25;
    }
  } else {
    const effectiveFanOut = Math.max(input.task.fanOut ?? 0, input.graphFanOut ?? 0);
    if (effectiveFanOut >= threshold) {
      reasons.push(`high-fan-out:${effectiveFanOut}>=${threshold}`);
      riskScore += 25;
    }
  }

  // Extreme complexity or oversized task
  const isExtremeComplexity = (input.task.maxCyclomatic ?? 0) >= 150;
  const isOversized =
    maxLinesPerTask > 0 && (input.task.estimatedLines ?? 0) / maxLinesPerTask > 1.2;
  if (isExtremeComplexity || isOversized) {
    reasons.push(isExtremeComplexity ? 'extreme-complexity' : 'oversized-task');
    riskScore += 30;
  }

  if (input.task.isFacadeOrShared || matchesAnyPath(changedPaths, input.languagePack?.unitRootBarrels ?? [])) {
    reasons.push('facade-or-shared');
    riskScore += 20;
  }

  const wiringPaths = input.wiringPaths ?? [];
  const hasNonTrivialWiring =
    wiringPaths.length > 0
    && !input.isPureModuleDeclarationWiring
    && !(input.wiringDiff !== undefined && isPureModuleDeclDiff(input.wiringDiff));
  if (hasNonTrivialWiring) {
    reasons.push('non-declaration-wiring');
    riskScore += 25;
  }

  if (input.usedOwnershipRepair) {
    hasHardTrigger = true;
    reasons.push('ownership-repair-used');
    riskScore += 25;
  }
  if (input.usedWaiver) {
    hasHardTrigger = true;
    reasons.push('operator-waiver-used');
    riskScore += 20;
  }
  if (diffClass.hasProductionChanges && !diffClass.hasTestChanges && (input.independentTestsPassed ?? 0) <= 0) {
    hasHardTrigger = true;
    reasons.push('missing-independent-test-evidence');
    riskScore += 25;
  }

  const cappedScore = Math.min(100, riskScore);
  const sampleHashValue = computeDeterministicSampleValue(input.planHash, input.task.id);
  const highRisk =
    input.auditMode === 'every-task'
    || hasHardTrigger
    || cappedScore >= RISK_SCORE_IMMEDIATE_AUDIT_THRESHOLD;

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
