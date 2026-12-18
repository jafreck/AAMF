/**
 * Pure TypeScript types for node & entity inspection payloads
 * (browser-safe; zero Node.js imports).
 *
 * @module observability/inspector/types
 */

import type {
  GateFinding,
  ObligationRecord,
  SafePointRecord,
} from "../../spec/contracts.js";
import type { Stage5AssuranceReceipt } from "../../workspace/ledger-schemas.js";
import type {
  ActivitySpanRow,
  InvocationMetering,
  RunSessionRow,
} from "../../workspace/ledger/types.js";

export interface NodeInvocationDetail extends InvocationMetering {
  readonly id: string;
  readonly spanId?: string;
  readonly attemptId?: string;
  readonly role: string;
  readonly stage: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly model: string;
  readonly attempt: number;
  readonly status: 'running' | 'unsettled' | 'ok' | 'failed' | 'cancelled' | 'interrupted';
  readonly startedAt?: string;
  readonly dispatchedAt?: string;
  readonly registeredAt: string;
  readonly createdAt: string;
  readonly completedAt?: string;
  readonly durationMs?: number;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly error?: string;
  readonly hasLogFile: boolean;
  readonly generation?: number;
  readonly sessionId?: string;
}

export interface NodeAttemptDetail {
  readonly attemptId: string;
  readonly taskId: string;
  readonly unitId?: string;
  readonly sessionId?: string;
  readonly endedAt?: string;
  readonly interruptedAt?: string;
  readonly status: string;
  readonly createdAt: string;
  readonly generation?: number;
  readonly summary?: string;
  readonly commandOutput?: string;
  readonly findings: readonly GateFinding[];
}

export interface NodeGateDetail {
  readonly id?: string;
  readonly spanId?: string;
  readonly verificationId?: string;
  readonly roundSpanId?: string;
  readonly decisionKind?: 'deferral' | 'assurance';
  readonly sourceGateId?: string;
  readonly deferred?: boolean;
  readonly deferralReason?: string;
  readonly gateName: string;
  readonly scopeKind?: string;
  readonly scopeId: string;
  readonly passed: boolean;
  readonly createdAt: string;
  readonly generation?: number;
  readonly durationMs?: number;
  readonly sessionId?: string;
  readonly treeOid?: string;
  readonly findings: readonly GateFinding[];
  readonly findingCount?: number;
}

export interface MigrationLogItem {
  readonly timestamp: string;
  readonly level: string;
  readonly source: string;
  readonly message: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly stage?: number;
}

export interface MigrationLogFilter {
  readonly level?: string;
  readonly stage?: number;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly invocationId?: string;
}

export interface NodePlanMetadata {
  readonly description?: string;
  readonly sourceFiles: readonly string[];
  readonly ownedPaths: readonly string[];
  readonly symbolNames: readonly string[];
  readonly acceptanceCriteria: readonly string[];
}

export interface ChronologicalTraceItem {
  readonly kind: 'invocation' | 'attempt' | 'gate' | 'span';
  readonly id: string;
  readonly parentSpanId?: string;
  readonly timestamp: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly status: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly generation?: number;
  readonly sessionId?: string;
  readonly role?: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly invocationId?: string;
  readonly costUsd?: number;
  readonly findingCount?: number;
}

export type InspectionEntityKind =
  | 'stage'
  | 'session'
  | 'unit'
  | 'task'
  | 'invocation'
  | 'gate'
  | 'round'
  | 'safe-point';

export interface EntityInspectionOptions {
  readonly invocationId?: string;
  readonly includePriorGenerations?: boolean;
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly includeEvidence?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface UnitActivityBreakdown {
  readonly kind: string;
  readonly label: string;
  readonly count: number;
  readonly durationMs: number;
  readonly costUsd: number;
}

export interface EntityInspectionTaskItem {
  readonly taskId: string;
  readonly name: string;
  readonly status: string;
  readonly wipCompleted?: boolean;
}

export interface EntityInspectionPayload {
  readonly kind: InspectionEntityKind;
  readonly id: string;
  readonly runId?: string;
  readonly revision?: number;
  readonly nextCursor?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly status?: string;
  readonly currentGeneration?: number;
  readonly summary?: Record<string, unknown>;
  readonly assurance?: Stage5AssuranceReceipt | null;
  readonly plan?: NodePlanMetadata;
  readonly invocations: readonly NodeInvocationDetail[];
  readonly selectedInvocationId?: string;
  readonly outputFormatted: string;
  readonly outputRaw: string;
  readonly outputTruncated: boolean;
  readonly evidenceState?: 'available' | 'absent' | 'unavailable' | 'unreadable' | 'not-included';
  readonly attempts: readonly NodeAttemptDetail[];
  readonly gates: readonly NodeGateDetail[];
  readonly spans: readonly ActivitySpanRow[];
  readonly trace: readonly ChronologicalTraceItem[];
  readonly logs: readonly MigrationLogItem[];
  readonly diagnosticSearch?: {
    readonly state: 'absent' | 'unreadable' | 'available';
    readonly bytesRead: number;
    readonly byteLimit: number;
    readonly retentionBytes: number;
    readonly completeWithinRetention: boolean;
    readonly limited: boolean;
  };
  readonly breakdown?: readonly UnitActivityBreakdown[];
  readonly obligations?: readonly ObligationRecord[];
  readonly tasks?: readonly EntityInspectionTaskItem[];
  readonly safePoint?: SafePointRecord;
  readonly session?: RunSessionRow;
}


export type TranscriptTail =
  | { readonly state: 'absent' | 'unavailable' | 'unreadable'; readonly detail?: string }
  | { readonly state: 'available'; readonly raw: string; readonly formatted: string; readonly truncated: boolean };
