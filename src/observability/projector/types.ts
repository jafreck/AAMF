/**
 * Pure TypeScript payload types for timeline, history, and plan-preview
 * run-state projections (browser-safe; zero Node.js imports).
 *
 * @module observability/projector/types
 */

import type { ObligationRecord } from "../../spec/contracts.js";
import type { CostBreakdown, InvocationMetering } from "../../workspace/ledger/types.js";
import type {
  ProgressWideUnitThresholds,
  SafePointSummary,
  SessionSummary,
  StageProgressSummary,
  TaskProgressEntry,
  UnitProgressStatus,
} from "../progress-types.js";

export interface TimelinePauseGap {
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly beforeSessionIndex: number;
  readonly afterSessionIndex: number;
}

export interface TimelineSpanEntry {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly kind: string;
  readonly label: string;
  readonly stage: number;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly invocationId?: string;
  readonly sessionId?: string;
  readonly generation: number;
  readonly status: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
}

export interface TimelineUnitRow {
  readonly unitId: string;
  readonly name: string;
  readonly status: UnitProgressStatus;
  readonly activeWallMs: number;
  readonly computeMs: number;
  readonly gateMs: number;
  readonly costUsd: number;
  readonly invocations: number;
  readonly spans: readonly TimelineSpanEntry[];
  readonly spanCount?: number;
  readonly nextSpanCursor?: string;
}

export interface TimelineBreakdownEntry extends CostBreakdown {
  readonly key: string;
}

export interface TimelinePayload {
  readonly runId: string;
  readonly revision?: number;
  readonly nextCursor?: string;
  readonly totals?: { readonly units: number; readonly sessions: number };
  readonly generation: number;
  readonly activeWallTimeMs: number;
  readonly calendarSpanMs: number;
  readonly pausedTimeMs: number;
  readonly totalComputeMs: number;
  readonly totalGateMs: number;
  readonly sessions: readonly SessionSummary[];
  readonly pauseGaps: readonly TimelinePauseGap[];
  readonly stages: readonly StageProgressSummary[];
  readonly units: readonly TimelineUnitRow[];
  readonly breakdownByRole: readonly TimelineBreakdownEntry[];
  readonly breakdownByModel: readonly TimelineBreakdownEntry[];
  readonly breakdownByStage: readonly TimelineBreakdownEntry[];
}

export interface HistoryInvocationItem extends InvocationMetering {
  readonly id: string;
  readonly generation: number;
  readonly sessionId?: string;
  readonly stage: number;
  readonly role: string;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly model: string;
  readonly attempt: number;
  readonly status: string;
  readonly startedAt?: string;
  readonly dispatchedAt?: string;
  readonly createdAt: string;
  readonly durationMs?: number;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly error?: string;
  readonly hasLogFile: boolean;
}

export interface HistoryFailureItem {
  readonly kind: 'task' | 'gate' | 'invocation';
  readonly id: string;
  readonly timestamp: string;
  readonly generation?: number;
  readonly stage?: number;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly title: string;
  readonly detail?: string;
}

export interface HistoryPayload {
  readonly runId: string;
  readonly revision?: number;
  readonly nextCursor?: string;
  readonly totals?: {
    readonly sessions: number; readonly safePoints: number; readonly invocations: number;
    readonly failures: number; readonly recoveries: number; readonly generations: number;
  };
  readonly recoveries?: readonly RecoveryIntent[];
  readonly generations?: readonly GenerationChange[];
  readonly generation: number;
  readonly sessions: readonly SessionSummary[];
  readonly safePoints: readonly SafePointSummary[];
  readonly invocations: readonly HistoryInvocationItem[];
  readonly obligations: {
    readonly counts: {
      readonly open: number;
      readonly discharged: number;
      readonly waived: number;
      readonly unverified: number;
      readonly total: number;
    };
    readonly items: readonly ObligationRecord[];
  };
  readonly failures: readonly HistoryFailureItem[];
}

export interface PlanPreviewFile {
  readonly units?: readonly {
    readonly id: string;
    readonly name?: string;
    readonly targetPath?: string;
    readonly dependsOn?: readonly string[];
  }[];
  readonly tasks?: readonly {
    readonly id: string;
    readonly unitId: string;
    readonly name?: string;
    readonly dependsOn?: readonly string[];
    readonly difficulty?: TaskProgressEntry['difficulty'];
    readonly estimatedLines?: number;
    readonly ownedPaths?: readonly string[];
  }[];
  readonly effectiveParallelWidth?: number;
  readonly serializationRatio?: number;
  readonly wideUnitThresholds?: ProgressWideUnitThresholds;
  readonly wideUnit?: ProgressWideUnitThresholds;
  readonly createdAt?: string;
}


export type PlanWideUnitOptions = ProgressWideUnitThresholds & {
  readonly wideUnitThresholds?: ProgressWideUnitThresholds;
  readonly wideUnit?: ProgressWideUnitThresholds;
};
import type { EntityInspectionPayload } from '../inspector/types.js';

export interface OfflineVisualizerViews {
  readonly timeline: TimelinePayload;
  readonly history: HistoryPayload;
  readonly inspections: Readonly<Record<string, EntityInspectionPayload>>;
}
import type { GenerationChange, RecoveryIntent } from '../../workspace/ledger/types.js';
