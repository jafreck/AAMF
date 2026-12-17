/**
 * Shared types, constants, and row-parsing helpers for Stage 4 & Stage 5
 * convergence progress projection.
 *
 * @module observability/convergence/progress-types
 */

import { stripVTControlCharacters } from "node:util";
import { isOracleGateName } from "../../verification/oracle.js";
import type {
  RunProcessStatus,
  SafePointSummary,
  SessionSummary,
  Stage4FindingExcerpt,
  Stage4GateStatus,
  Stage4InvocationSummary,
  Stage4WaveSummary,
  Stage5WorkPackageBatchSummary,
} from "../progress-types.js";

export type ConvergenceStage = 4 | 5;

export const STAGE4_LABEL = 'Stage 4: Functional & Oracle Convergence';
export const STAGE5_LABEL = 'Stage 5: Cross-Unit Parity Audit & Finalization';

export const MAX_FINDINGS_PER_GATE = 5;
export const MAX_FINDING_MESSAGE_CHARS = 300;
export const MAX_ERROR_CHARS = 300;
export const MAX_OPEN_OBLIGATION_ITEMS = 200;
export const ROUND_CLUSTER_WINDOW_MS = 15_000;
export const ROUND_SPAN_TOLERANCE_MS = 2_000;
export const MAX_RECENT_META_FILES = 24;
export const MAX_AGENTS_DIR_CACHE_ENTRIES = 64;
export const PAUSE_GAP_THRESHOLD_MS = 20 * 60 * 1000;

export type RawRow = Record<string, unknown>;


export interface InternalGateEntry {
  readonly status: Stage4GateStatus;
  readonly durationMs: number;
  readonly sessionId?: string;
}


export interface InternalConvergenceSpan {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly kind: string;
  readonly label?: string;
  readonly invocationId?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly status: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly meta?: Record<string, unknown>;
}


export interface MutableRound {
  readonly scopeId: string;
  readonly treeOid: string;
  readonly startedAt: string;
  lastGateAt: string;
  readonly gates: Stage4GateStatus[];
  readonly gateNames: Set<string>;
  replacedGateNames?: Set<string>;
  verifyDurationMs: number;
  sessionId?: string;
  resolver?: Stage4InvocationSummary;
  resolverAttempts: number;
  wave?: Stage4WaveSummary;
  workPackageBatches?: Stage5WorkPackageBatchSummary[];
}


export interface ActiveConvergenceMetaFilter {
  readonly stage: ConvergenceStage;
  readonly generation: number;
  readonly completedIds: ReadonlySet<string>;
  readonly latestGateAt?: string;
  readonly lockAcquiredAt?: string;
  readonly lockPid?: number;
  readonly activeSessionId?: string;
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
}


export interface LoadConvergenceProgressOptions {
  readonly stage: ConvergenceStage;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly currentStage: number;
  readonly runStatus: RunProcessStatus;
  readonly safePoints: readonly SafePointSummary[];
  readonly maxConvergenceRounds?: number;
  readonly lockAcquiredAt?: string | null;
  readonly lockPid?: number;
  readonly activeSessionId?: string;
  readonly sessions?: readonly SessionSummary[];
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly now?: () => number;
}

export interface ReconcileConvergenceOptions {
  readonly stateDir: string;
  readonly dbPath?: string;
  readonly maxConvergenceRounds?: number;
  readonly lockAcquiredAt?: string | null;
  readonly lockPid?: number;
  readonly activeSessionId?: string;
  readonly sessions?: readonly SessionSummary[];
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly now?: () => number;
}

export interface ConvergenceGateRoundInput {
  readonly scopeId: string;
  readonly gateName: string;
  readonly treeOid: string;
  readonly passed: boolean;
  readonly createdAt: string;
  readonly sessionId?: string;
}


export function primaryScopeForStage(stage: ConvergenceStage): 'oracle' | 'verified' {
  return stage === 4 ? 'oracle' : 'verified';
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function asNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

export function cleanAndTruncate(text: string, maxChars: number): string {
  const cleaned = stripVTControlCharacters(text).replace(/\r\n/g, '\n').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function parseMetaJson(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseGateFindings(rawJson: unknown): {
  readonly findingCount: number;
  readonly findings: readonly Stage4FindingExcerpt[];
} {
  if (typeof rawJson !== 'string' || rawJson.length === 0) {
    return { findingCount: 0, findings: [] };
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!Array.isArray(parsed)) return { findingCount: 0, findings: [] };
    const findings: Stage4FindingExcerpt[] = [];
    for (const item of parsed.slice(0, MAX_FINDINGS_PER_GATE)) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const filePath = asOptionalString(rec['filePath']);
      const line = asOptionalNumber(rec['line']);
      findings.push({
        id: asString(rec['id']) || 'finding',
        severity: asString(rec['severity']) || 'error',
        category: asString(rec['category']) || 'verification',
        message: cleanAndTruncate(asString(rec['message']), MAX_FINDING_MESSAGE_CHARS),
        ...(filePath !== undefined ? { filePath } : {}),
        ...(line !== undefined ? { line } : {}),
      });
    }
    return { findingCount: parsed.length, findings };
  } catch {
    return { findingCount: 0, findings: [] };
  }
}

export function isAuditGateName(gateName: string): boolean {
  return gateName === 'cross-unit-audit' || gateName.endsWith('-cross-unit-audit');
}

export function isDiffAuditGateName(gateName: string): boolean {
  return gateName === 'diff-audit' || gateName.endsWith('-diff-audit');
}

export function canonicalGateRank(gateName: string): number {
  if (gateName.endsWith('-build')) return 0;
  if (gateName.endsWith('-lint')) return 1;
  if (gateName.endsWith('-test')) return 2;
  if (isOracleGateName(gateName)) return 3;
  if (isAuditGateName(gateName)) return 4;
  return 5;
}

export function mapInvocationStatus(raw: string): Stage4InvocationSummary['status'] {
  if (raw === 'ok' || raw === 'failed' || raw === 'cancelled' || raw === 'running') {
    return raw;
  }
  return 'failed';
}

