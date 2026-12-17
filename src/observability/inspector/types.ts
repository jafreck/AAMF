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
import type {
  ActivitySpanRow,
  InvocationMetering,
  RunSessionRow,
} from "../../workspace/ledger/types.js";

export interface AgentLogMetaExtended {
  readonly id: string;
  readonly stage: string | number;
  readonly role: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly model: string;
  readonly attempt: number;
  readonly status: 'running' | 'ok' | 'failed' | 'cancelled';
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly durationMs?: number;
  readonly inputTokens?: number;
  readonly cachedTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number;
  readonly error?: string;
  readonly logFile?: string;
  readonly sessionId?: string;
  readonly pid?: number;
  readonly hostname?: string;
  readonly generation?: number;
}

export interface AgentMetaFileEntry {
  readonly meta: AgentLogMetaExtended;
  readonly metaPath: string;
  readonly logPath: string;
  readonly mtimeMs: number;
}

export interface NodeInvocationDetail extends InvocationMetering {
  readonly id: string;
  readonly role: string;
  readonly stage: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly model: string;
  readonly attempt: number;
  readonly status: 'running' | 'unsettled' | 'ok' | 'failed' | 'cancelled';
  readonly startedAt: string;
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
  readonly status: string;
  readonly createdAt: string;
  readonly generation?: number;
  readonly summary?: string;
  readonly commandOutput?: string;
  readonly findings: readonly GateFinding[];
}

export interface NodeGateDetail {
  readonly id?: string;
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
  readonly tokens?: readonly string[];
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

export interface NodeDetailPayload {
  readonly mode: 'tasks' | 'units';
  readonly nodeId: string;
  readonly plan?: NodePlanMetadata;
  readonly invocations: readonly NodeInvocationDetail[];
  readonly selectedInvocationId?: string;
  readonly outputFormatted: string;
  readonly outputRaw: string;
  readonly outputTruncated: boolean;
  readonly attempts: readonly NodeAttemptDetail[];
  readonly gates: readonly NodeGateDetail[];
  readonly logs: readonly MigrationLogItem[];
  readonly trace?: readonly ChronologicalTraceItem[];
}

export type InspectionEntityKind =
  | 'stage'
  | 'session'
  | 'unit'
  | 'task'
  | 'invocation'
  | 'safe-point';

export interface EntityInspectionOptions {
  readonly invocationId?: string;
  readonly includePriorGenerations?: boolean;
  readonly hostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface StageArtifactSummary {
  readonly name: string;
  readonly path: string;
  readonly exists: boolean;
  readonly summary?: Record<string, unknown>;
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
  readonly title: string;
  readonly subtitle?: string;
  readonly status?: string;
  readonly currentGeneration?: number;
  readonly summary?: Record<string, unknown>;
  readonly plan?: NodePlanMetadata;
  readonly invocations: readonly NodeInvocationDetail[];
  readonly selectedInvocationId?: string;
  readonly outputFormatted: string;
  readonly outputRaw: string;
  readonly outputTruncated: boolean;
  readonly attempts: readonly NodeAttemptDetail[];
  readonly gates: readonly NodeGateDetail[];
  readonly spans: readonly ActivitySpanRow[];
  readonly trace: readonly ChronologicalTraceItem[];
  readonly logs: readonly MigrationLogItem[];
  readonly artifacts?: readonly StageArtifactSummary[];
  readonly breakdown?: readonly UnitActivityBreakdown[];
  readonly obligations?: readonly ObligationRecord[];
  readonly tasks?: readonly EntityInspectionTaskItem[];
  readonly safePoint?: SafePointRecord;
  readonly session?: RunSessionRow;
}


export interface CleanAgentOutputTail {
  readonly raw: string;
  readonly formatted: string;
  readonly truncated: boolean;
}

/**
 * Read a large tail window (up to 512 KB) from an agent JSONL/text log,
 * drop any mid-line truncated JSONL head fragment or corrupted encrypted
 * reasoning blob, format cleanly, and tail-cap both `formatted` and `raw`
 * to `maxFormattedChars` (default 64 KB) at line boundaries where possible.
 */

export interface ProposalFileShape {
  readonly units?: readonly {
    readonly id: string;
    readonly name?: string;
    readonly targetPath?: string;
    readonly sourceFiles?: readonly string[];
  }[];
}


export const MAX_AGENT_LOG_CHARS = 64_000;
export const MAX_AGENT_LOG_READ_BYTES = 512_000;
export const MAX_COMMAND_OUTPUT_CHARS = 12_000;
export const MAX_MIGRATION_LOG_TAIL_BYTES = 512_000;
export const DEFAULT_RECENT_META_LIMIT = 24;
export const LEGACY_META_LOCK_GRACE_MS = 2_000;
export const PROGRESS_JSON_WIP_GRACE_MS = 5_000;

export const REASONING_FRAGMENT_RE =
  /"type"\s*:\s*"(?:assistant\.)?reasoning(?:_delta)?"|"(?:encrypted_?[Cc]ontent|reasoningOpaque|reasoning_opaque)"\s*:/;
export const JSONL_TAIL_FRAGMENT_RE =
  /(?:^,\s*"[A-Za-z0-9_]+":|^[^"{}]*"\s*[,:])[\s\S]*\}$/;
export const LONG_BASE64_RUN_RE = /[A-Za-z0-9+/=_-]{256,}/;
export const PURE_LONG_BASE64_RE = /^[A-Za-z0-9+/=_-]{4096,}$/;

export const STAGE_TITLES: Readonly<Record<number, string>> = Object.freeze({
  0: 'Stage 0: Index & Baseline',
  1: 'Stage 1: Architect & Propose',
  2: 'Stage 2: Scaffold & Freeze DAG',
  3: 'Stage 3: Unit-Scoped DAG Build & Certification',
  4: 'Stage 4: Functional & Oracle Convergence',
  5: 'Stage 5: Cross-Unit Parity Audit & Finalization',
});

