/**
 * SQLite operational ledger backed by Node 24's built-in `node:sqlite`.
 *
 * Uses WAL mode with `synchronous = FULL` and strict generation fencing inside
 * `BEGIN IMMEDIATE` transactions so stale-generation workers can never mutate
 * state after a rewind.
 *
 * @module workspace/run-ledger
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  GateFindingSchema,
  PromotionReceiptSchema,
  Stage4OracleStateSchema,
  Stage4PendingSerialHandoffSchema,
  Stage5RemediationStateSchema,
  UnitCertificateSchema,
  type AgentRole,
  type GateFinding,
  type InvocationRecord,
  type ObligationKind,
  type ObligationRecord,
  type ObligationStatus,
  type PromotionKind,
  type PromotionReceipt,
  type SafePointKind,
  type SafePointRecord,
  type Stage4OracleState,
  type Stage4PendingSerialHandoff,
  type Stage5RemediationState,
  type UnitCertificate,
} from '../spec/contracts.js';
import { isPidAlive } from './run-lock.js';

export class StaleGenerationError extends Error {
  readonly expectedGeneration: number;
  readonly actualGeneration: number;

  constructor(expectedGeneration: number, actualGeneration: number, context?: string) {
    const suffix = context ? ` (${context})` : '';
    super(`Stale generation${suffix}: expected ${expectedGeneration}, current is ${actualGeneration}`);
    this.name = 'StaleGenerationError';
    this.expectedGeneration = expectedGeneration;
    this.actualGeneration = actualGeneration;
  }
}

export interface RunMetaRow {
  readonly runId: string;
  readonly generation: number;
  readonly planHash: string;
  readonly status: string;
  readonly activeCommit: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type IntentState = 'pending' | 'committed' | 'aborted';

export interface IntentRow {
  readonly opId: string;
  readonly generation: number;
  readonly kind: PromotionKind;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly expectedParent: string;
  readonly candidateTree?: string;
  readonly resultTree: string;
  readonly receipt: PromotionReceipt;
  readonly state: IntentState;
  readonly commitOid?: string;
  readonly createdAt: string;
  readonly committedAt?: string;
}

export interface UnitRow {
  readonly unitId: string;
  readonly generation: number;
  readonly packageName?: string;
  readonly targetPath: string;
  readonly status: string;
  readonly unitVersion: number;
  readonly unitCommit?: string;
  readonly certCommit?: string;
  readonly certTree?: string;
  readonly cert?: UnitCertificate;
}

export type SessionExitStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'crashed';
export type SessionCommand = 'run' | 'resume' | 'retry' | 'adopt';
export type SpanStatus = 'running' | 'ok' | 'failed' | 'cancelled' | 'interrupted';

export interface MergeMetricsSnapshot {
  readonly mergeQueueWaitMs: number;
  readonly rebaseRetries: number;
  readonly discardedCandidates: number;
}

export interface RunSessionRow {
  readonly sessionId: string;
  readonly generation: number;
  readonly pid: number;
  readonly hostname: string;
  readonly command: SessionCommand;
  readonly fromSafePoint?: string;
  readonly startedAt: string;
  readonly lastHeartbeatAt: string;
  readonly endedAt?: string;
  readonly exitStatus: SessionExitStatus;
  readonly exitReason?: string;
  readonly mergeWaitMs: number;
  readonly rebaseRetries: number;
  readonly discardedCandidates: number;
}

export interface ActivitySpanRow {
  readonly spanId: string;
  readonly sessionId?: string;
  readonly generation: number;
  readonly parentSpanId?: string;
  readonly stage: number;
  readonly kind: string;
  readonly label?: string;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly invocationId?: string;
  readonly status: SpanStatus;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly meta?: Record<string, unknown>;
}

export interface StartSessionInput {
  readonly sessionId: string;
  readonly generation: number;
  readonly pid: number;
  readonly hostname: string;
  readonly command: SessionCommand;
  readonly fromSafePoint?: string;
  readonly startedAt?: string;
}

export interface HeartbeatSessionOptions {
  readonly now?: string;
  readonly mergeMetrics?: MergeMetricsSnapshot;
}

export interface EndSessionInput {
  readonly status: Exclude<SessionExitStatus, 'running'>;
  readonly reason?: string;
  readonly endedAt?: string;
  readonly mergeMetrics?: MergeMetricsSnapshot;
}

export interface ReconcileDeadSessionsOptions {
  readonly localHostname?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly excludeSessionId?: string;
}

export interface StartSpanInput {
  readonly spanId?: string;
  readonly sessionId?: string;
  readonly generation: number;
  readonly parentSpanId?: string;
  readonly stage: number;
  readonly kind: string;
  readonly label?: string;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly invocationId?: string;
  readonly startedAt?: string;
  readonly meta?: Record<string, unknown>;
}

export interface EndSpanInput {
  readonly status: Exclude<SpanStatus, 'running'>;
  readonly endedAt?: string;
  readonly meta?: Record<string, unknown>;
}

export interface ListSpansFilter {
  readonly generation?: number;
  readonly stage?: number;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly status?: SpanStatus;
  readonly sessionId?: string;
}

export interface ListSafePointsFilter {
  readonly generation?: number;
  readonly maxGeneration?: number;
}

export interface TaskRow {
  readonly taskId: string;
  readonly unitId: string;
  readonly generation: number;
  readonly ownedPaths: string[];
  readonly dependsOn: string[];
  readonly status: string;
  readonly integratedCommit?: string;
  readonly authoredTree?: string;
  readonly lastAttemptId?: string;
  readonly wipCompleted?: boolean;
}

export interface AttemptRow {
  readonly attemptId: string;
  readonly taskId: string;
  readonly generation: number;
  readonly baseCommit: string;
  readonly authoredTree?: string;
  readonly status: string;
  readonly diagnostic?: Record<string, unknown>;
  readonly createdAt: string;
}

export interface GateResultRow {
  readonly id: string;
  readonly generation: number;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly gateName: string;
  readonly treeOid: string;
  readonly passed: boolean;
  readonly findings: GateFinding[];
  readonly evidence?: Record<string, unknown>;
  readonly deferred: boolean;
  readonly deferralReason?: string;
  readonly durationMs: number;
  readonly sessionId?: string;
  readonly createdAt: string;
}

export interface GateResultSummaryRow {
  readonly id: string;
  readonly generation: number;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly gateName: string;
  readonly treeOid: string;
  readonly passed: boolean;
  readonly findingCount: number;
  readonly firstFindingMessage?: string;
  readonly deferred: boolean;
  readonly deferralReason?: string;
  readonly durationMs: number;
  readonly sessionId?: string;
  readonly createdAt: string;
}

export type InvocationLedgerRow = Readonly<Omit<InvocationRecord, 'stage'> & {
  stage: number;
  pending?: true;
  sessionId?: string;
  startedAt?: string;
}>;

export interface FlowSnapshotRow {
  readonly flowId: string;
  readonly generation: number;
  readonly snapshot: unknown;
  readonly updatedAt: string;
}

export interface FlowStatusSummary {
  readonly status?: string;
  readonly error?: string;
  readonly updatedAt: string;
}

export interface CostBreakdown {
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
  readonly invocations: number;
}

export type UsageCoverage = Record<NonNullable<InvocationRecord['usageStatus']> | 'unknown', number>;

export function emptyUsageCoverage(): UsageCoverage {
  return { complete: 0, partial: 0, unavailable: 0, unknown: 0 };
}

export interface CostSummary extends CostBreakdown {
  readonly costBasis: 'estimated';
  readonly usageCoverage: UsageCoverage;
  /** Model invocation counts indicate participation; a mixed invocation appears under each contributing model. */
  readonly byModel: Record<string, CostBreakdown>;
  readonly byRole: Record<string, CostBreakdown>;
  readonly byStage: Record<number, CostBreakdown>;
}

export function summarizeInvocationCosts(invocations: readonly InvocationLedgerRow[]): CostSummary {
  const empty = () => ({
    costUsd: 0,
    inputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    durationMs: 0,
    invocations: 0,
  });
  const total = empty();
  const usageCoverage = emptyUsageCoverage();
  const byModel: Record<string, ReturnType<typeof empty>> = Object.create(null) as Record<string, ReturnType<typeof empty>>;
  const byRole: Record<string, ReturnType<typeof empty>> = {};
  const byStage: Record<number, ReturnType<typeof empty>> = {};

  const add = (bucket: ReturnType<typeof empty>, inv: Pick<InvocationLedgerRow,
    'costUsd' | 'inputTokens' | 'cachedTokens' | 'cacheWriteTokens' | 'outputTokens' | 'durationMs'>): void => {
    bucket.costUsd += inv.costUsd;
    bucket.inputTokens += inv.inputTokens;
    bucket.cachedTokens += inv.cachedTokens;
    bucket.cacheWriteTokens += inv.cacheWriteTokens ?? 0;
    bucket.outputTokens += inv.outputTokens;
    bucket.durationMs += inv.durationMs;
    bucket.invocations += 1;
  };

  for (const inv of invocations) {
    add(total, inv);
    usageCoverage[inv.usageStatus ?? 'unknown']++;
    const models = Object.entries(inv.usageByModel ?? {});
    if (models.length === 0) {
      add(byModel[inv.model] ??= empty(), inv);
    } else {
      for (const [model, usage] of models) {
        add(byModel[model] ??= empty(), {
          inputTokens: usage.input, cachedTokens: usage.cachedInput ?? 0,
          cacheWriteTokens: usage.cacheWriteInput, outputTokens: usage.output, costUsd: usage.costUsd,
          // Wall time cannot be attributed to individual models in a mixed-model invocation.
          durationMs: models.length === 1 ? inv.durationMs : 0,
        });
      }
    }
    add(byRole[inv.role] ??= empty(), inv);
    add(byStage[inv.stage] ??= empty(), inv);
  }

  return { ...total, costBasis: 'estimated', usageCoverage, byModel, byRole, byStage };
}

export interface FailureSummary {
  readonly failedTasks: TaskRow[];
  readonly failedAttempts: AttemptRow[];
  readonly failedGates: GateResultRow[];
  readonly failedInvocations: InvocationLedgerRow[];
  /** Pending receipts may be in flight or interrupted; a terminal outcome is not known. */
  readonly unsettledInvocations: (Omit<InvocationLedgerRow, 'status' | 'error'> & { readonly status: 'unsettled' })[];
}

export interface PendingIntentInput {
  readonly opId: string;
  readonly kind: PromotionKind;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly expectedParent: string;
  readonly candidateTree?: string;
  readonly resultTree: string;
  readonly receipt: PromotionReceipt;
  readonly createdAt?: string;
}

export interface CommitIntentInput {
  readonly opId: string;
  readonly commitOid: string;
  readonly activeCommit?: string;
  readonly receipt?: PromotionReceipt;
  readonly committedAt?: string;
  readonly project?: () => void;
}

export interface UpsertUnitInput {
  readonly unitId: string;
  readonly packageName?: string;
  readonly targetPath: string;
  readonly status: string;
  readonly unitVersion?: number;
  readonly unitCommit?: string;
  readonly certCommit?: string;
  readonly certTree?: string;
  readonly cert?: UnitCertificate;
}

export interface UpsertTaskInput {
  readonly taskId: string;
  readonly unitId: string;
  readonly ownedPaths: readonly string[];
  readonly dependsOn: readonly string[];
  readonly status: string;
  readonly integratedCommit?: string;
  readonly authoredTree?: string;
  readonly lastAttemptId?: string;
  readonly wipCompleted?: boolean;
}

export interface RecordAttemptInput {
  readonly attemptId: string;
  readonly taskId: string;
  readonly baseCommit: string;
  readonly authoredTree?: string;
  readonly status: string;
  readonly diagnostic?: Record<string, unknown>;
  readonly createdAt?: string;
}

export interface RecordGateResultInput {
  readonly id: string;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly gateName: string;
  readonly treeOid: string;
  readonly passed: boolean;
  readonly findings: readonly GateFinding[];
  readonly evidence?: Record<string, unknown>;
  readonly deferred?: boolean;
  readonly deferralReason?: string;
  readonly durationMs?: number;
  readonly sessionId?: string;
  readonly createdAt?: string;
}

export interface RecordInvocationInput extends Omit<InvocationLedgerRow, 'createdAt' | 'pending'> {
  readonly createdAt?: string;
}

export interface BumpGenerationOptions {
  readonly preservedUnitCerts?: readonly UnitCertificate[];
  readonly preservedTaskIds?: ReadonlySet<string>;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS run_meta (
  run_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  plan_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  active_commit TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS intents (
  op_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL,
  task_id TEXT,
  unit_id TEXT,
  expected_parent TEXT NOT NULL,
  candidate_tree TEXT,
  result_tree TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','committed','aborted')),
  commit_oid TEXT,
  created_at TEXT NOT NULL,
  committed_at TEXT
);

CREATE TABLE IF NOT EXISTS units (
  unit_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  package_name TEXT,
  target_path TEXT NOT NULL,
  status TEXT NOT NULL,
  unit_version INTEGER NOT NULL DEFAULT 0,
  unit_commit TEXT,
  cert_commit TEXT,
  cert_tree TEXT,
  cert_json TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  owned_paths_json TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  status TEXT NOT NULL,
  integrated_commit TEXT,
  authored_tree TEXT,
  last_attempt_id TEXT,
  wip_completed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  base_commit TEXT NOT NULL,
  authored_tree TEXT,
  status TEXT NOT NULL,
  diagnostic_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS safe_points (
  name TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('stage','cut','adopted')),
  commit_oid TEXT NOT NULL,
  tree_oid TEXT NOT NULL,
  unit_certs_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS obligations (
  obligation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  owner_task_id TEXT,
  unit_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('open','discharged','unverified','waived')),
  evidence_tree TEXT,
  evidence_json TEXT,
  waiver_reason TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS gate_results (
  id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  gate_name TEXT NOT NULL,
  tree_oid TEXT NOT NULL,
  passed INTEGER NOT NULL,
  findings_json TEXT NOT NULL,
  evidence_json TEXT,
  deferred INTEGER NOT NULL DEFAULT 0,
  deferral_reason TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gate_results_created_at ON gate_results(created_at);

CREATE TABLE IF NOT EXISTS invocations (
  id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  stage INTEGER NOT NULL,
  role TEXT NOT NULL,
  task_id TEXT,
  unit_id TEXT,
  model TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  duration_ms INTEGER NOT NULL,
  transport_retries INTEGER NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  session_id TEXT,
  started_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS flow_snapshots (
  flow_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage4_pending_handoffs (
  scope_label TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  source_round INTEGER NOT NULL,
  base_tree_oid TEXT NOT NULL,
  handoff_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage4_oracle_state (
  scope_label TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage5_remediation_state (
  scope_label TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_sessions (
  session_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  pid INTEGER NOT NULL,
  hostname TEXT NOT NULL,
  command TEXT NOT NULL,
  from_safe_point TEXT,
  started_at TEXT NOT NULL,
  last_heartbeat_at TEXT NOT NULL,
  ended_at TEXT,
  exit_status TEXT NOT NULL,
  exit_reason TEXT,
  merge_wait_ms INTEGER NOT NULL DEFAULT 0,
  rebase_retries INTEGER NOT NULL DEFAULT 0,
  discarded_candidates INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS activity_spans (
  span_id TEXT PRIMARY KEY,
  session_id TEXT,
  generation INTEGER NOT NULL,
  parent_span_id TEXT,
  stage INTEGER NOT NULL,
  kind TEXT NOT NULL,
  label TEXT,
  unit_id TEXT,
  task_id TEXT,
  invocation_id TEXT,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  meta_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_activity_spans_gen_stage ON activity_spans(generation, stage);
CREATE INDEX IF NOT EXISTS idx_activity_spans_status ON activity_spans(status);
`;

const SCHEMA_COLUMN_MIGRATIONS: ReadonlyArray<readonly [table: string, column: string, definition: string]> = [
  ['gate_results', 'duration_ms', 'INTEGER NOT NULL DEFAULT 0'],
  ['gate_results', 'session_id', 'TEXT'],
  ['invocations', 'session_id', 'TEXT'],
  ['invocations', 'started_at', 'TEXT'],
  // Nullable metering columns leave pre-metering rows with unknown coverage.
  ['invocations', 'requested_model', 'TEXT'],
  ['invocations', 'cache_write_tokens', 'INTEGER'],
  ['invocations', 'usage_status', "TEXT CHECK (usage_status IN ('complete', 'partial', 'unavailable'))"],
  ['invocations', 'usage_by_model_json', 'TEXT'],
  ['invocations', 'pending', 'INTEGER NOT NULL DEFAULT 0'],
  ['tasks', 'wip_completed', 'INTEGER NOT NULL DEFAULT 0'],
  ['obligations', 'generation', 'INTEGER NOT NULL DEFAULT 0'],
  ['obligations', 'updated_at', 'TEXT'],
];

type RawRow = Record<string, unknown>;

function str(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return '';
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

function optNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return undefined;
}

function parseJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

export type InvocationMetering = Pick<InvocationLedgerRow,
  'requestedModel' | 'cacheWriteTokens' | 'usageStatus' | 'usageByModel' | 'pending'>;

export function decodeInvocationMetering(row: RawRow): InvocationMetering {
  return {
    ...(row['pending'] === 1 ? { pending: true } : {}),
    ...(row['requested_model'] != null ? { requestedModel: str(row['requested_model']) } : {}),
    ...(row['cache_write_tokens'] != null ? { cacheWriteTokens: num(row['cache_write_tokens']) } : {}),
    ...(row['usage_status'] != null ? { usageStatus: str(row['usage_status']) as InvocationRecord['usageStatus'] } : {}),
    ...(row['usage_by_model_json'] != null ? {
      usageByModel: parseJson<InvocationRecord['usageByModel']>(str(row['usage_by_model_json'])),
    } : {}),
  };
}

function computeDurationMs(startedAt: string, endedAt: string): number {
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return 0;
  }
  return Math.max(0, Math.round(endMs - startMs));
}

export class RunLedger {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;
  private txDepth = 0;
  private readonly tablePresenceCache = new Map<string, boolean>();
  private readonly tableColumnsCache = new Map<string, ReadonlySet<string>>();

  constructor(dbPath: string, options?: { readonly readOnly?: boolean }) {
    this.dbPath = dbPath;
    if (options?.readOnly) {
      this.db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      this.db.exec('PRAGMA busy_timeout = 5000;');
      return;
    }
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = FULL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA_SQL);
    this.withImmediateTx(undefined, () => this.migrateSchema());
  }

  private migrateSchema(): void {
    for (const [table, column, definition] of SCHEMA_COLUMN_MIGRATIONS) {
      if (!this.hasTable(table)) continue;
      if (!this.hasColumn(table, column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
        this.tableColumnsCache.delete(table);
      }
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS invocation_budget_usage ON invocations (input_tokens, output_tokens, usage_status)');
    if (Number(this.getPragma('user_version')) < 2) this.db.exec('PRAGMA user_version = 2');
  }

  private hasTable(tableName: string): boolean {
    const cached = this.tablePresenceCache.get(tableName);
    if (cached !== undefined) return cached;
    const row = this.db
      .prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(tableName) as RawRow | undefined;
    const exists = row !== undefined;
    this.tablePresenceCache.set(tableName, exists);
    return exists;
  }

  private hasColumn(tableName: string, columnName: string): boolean {
    let cols = this.tableColumnsCache.get(tableName);
    if (!cols) {
      if (!this.hasTable(tableName)) {
        cols = new Set<string>();
      } else {
        const rows = this.db.prepare(`PRAGMA table_info(${tableName})`).all() as RawRow[];
        cols = new Set<string>(rows.map((r) => str(r['name'])));
      }
      this.tableColumnsCache.set(tableName, cols);
    }
    return cols.has(columnName);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /**
   * Read a SQLite PRAGMA scalar value (useful for diagnostics and tests).
   */
  getPragma(name: string): unknown {
    const row = this.db.prepare(`PRAGMA ${name}`).get() as RawRow | undefined;
    if (!row) return undefined;
    const values = Object.values(row);
    return values[0];
  }

  /**
   * Initialize `run_meta` if absent, or return existing metadata if already
   * initialized for the same `runId`.
   */
  initRun(input: {
    readonly runId: string;
    readonly planHash: string;
    readonly activeCommit: string;
    readonly status?: string;
    readonly generation?: number;
  }): RunMetaRow {
    return this.withImmediateTx(undefined, () => {
      const existing = this.readRunMetaRow();
      if (existing) {
        if (existing.runId !== input.runId) {
          throw new Error(`Ledger already initialized for runId=${existing.runId}, cannot open for runId=${input.runId}`);
        }
        return existing;
      }
      const now = new Date().toISOString();
      const generation = input.generation ?? 0;
      const status = input.status ?? 'running';
      this.db
        .prepare(
          `INSERT INTO run_meta (run_id, generation, plan_hash, status, active_commit, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.runId, generation, input.planHash, status, input.activeCommit, now, now);
      return {
        runId: input.runId,
        generation,
        planHash: input.planHash,
        status,
        activeCommit: input.activeCommit,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  getRunMeta(): RunMetaRow | undefined {
    return this.readRunMetaRow();
  }

  updateRunStatus(expectedGeneration: number, status: string): void {
    this.withImmediateTx(expectedGeneration, (meta) => {
      this.db
        .prepare('UPDATE run_meta SET status = ?, updated_at = ? WHERE run_id = ?')
        .run(status, new Date().toISOString(), meta.runId);
    });
  }

  // ─── Intents & Receipts ───────────────────────────────────────────────────

  recordPendingIntent(expectedGeneration: number, input: PendingIntentInput): void {
    const receipt = PromotionReceiptSchema.parse(input.receipt);
    this.withImmediateTx(expectedGeneration, () => {
      const createdAt = input.createdAt ?? new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO intents (
             op_id, generation, kind, task_id, unit_id, expected_parent,
             candidate_tree, result_tree, receipt_json, state, commit_oid,
             created_at, committed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
        )
        .run(
          input.opId,
          expectedGeneration,
          input.kind,
          input.taskId ?? null,
          input.unitId ?? null,
          input.expectedParent,
          input.candidateTree ?? null,
          input.resultTree,
          JSON.stringify(receipt),
          createdAt,
        );
    });
  }

  commitIntent(expectedGeneration: number, input: CommitIntentInput): void {
    this.withImmediateTx(expectedGeneration, (meta) => {
      const committedAt = input.committedAt ?? new Date().toISOString();
      const existing = this.db
        .prepare('SELECT op_id, state, commit_oid FROM intents WHERE op_id = ?')
        .get(input.opId) as RawRow | undefined;

      if (!existing) {
        if (!input.receipt) {
          throw new Error(`Cannot commit unknown intent ${input.opId} without receipt`);
        }
        const parsed = PromotionReceiptSchema.parse(input.receipt);
        this.db
          .prepare(
            `INSERT INTO intents (
               op_id, generation, kind, task_id, unit_id, expected_parent,
               candidate_tree, result_tree, receipt_json, state, commit_oid,
               created_at, committed_at
             ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 'committed', ?, ?, ?)`,
          )
          .run(
            input.opId,
            parsed.generation,
            parsed.kind,
            parsed.taskId ?? null,
            parsed.unitId ?? null,
            parsed.expectedParentCommit,
            parsed.resultTreeOid,
            JSON.stringify(parsed),
            input.commitOid,
            parsed.timestamp,
            committedAt,
          );
      } else {
        const existingState = str(existing['state']);
        const existingCommit = optStr(existing['commit_oid']);
        if (existingState === 'committed' && existingCommit && existingCommit !== input.commitOid) {
          throw new Error(
            `Intent ${input.opId} already committed to ${existingCommit}, cannot re-commit to ${input.commitOid}`,
          );
        }
        if (existingState !== 'committed') {
          this.db
            .prepare(
              `UPDATE intents
               SET state = 'committed', commit_oid = ?, committed_at = ?
               WHERE op_id = ?`,
            )
            .run(input.commitOid, committedAt, input.opId);
        }
      }

      const nextActive = input.activeCommit ?? input.commitOid;
      this.db
        .prepare('UPDATE run_meta SET active_commit = ?, updated_at = ? WHERE run_id = ?')
        .run(nextActive, committedAt, meta.runId);

      input.project?.();
    });
  }

  abortIntent(expectedGeneration: number, opId: string): void {
    this.withImmediateTx(expectedGeneration, () => {
      this.db
        .prepare(`UPDATE intents SET state = 'aborted' WHERE op_id = ? AND state = 'pending'`)
        .run(opId);
    });
  }

  /**
   * Idempotently replay a committed Git promotion receipt into SQLite during
   * crash reconciliation (Step 2 completed in Git before Step 3 finished).
   */
  replayCommittedReceipt(receipt: PromotionReceipt, commitOid: string): void {
    const parsed = PromotionReceiptSchema.parse(receipt);
    this.withImmediateTx(undefined, (meta) => {
      const now = new Date().toISOString();
      const existing = this.db
        .prepare('SELECT op_id, state FROM intents WHERE op_id = ?')
        .get(parsed.opId) as RawRow | undefined;

      if (existing) {
        this.db
          .prepare(
            `UPDATE intents
             SET state = 'committed', commit_oid = ?, committed_at = COALESCE(committed_at, ?)
             WHERE op_id = ?`,
          )
          .run(commitOid, now, parsed.opId);
      } else {
        this.db
          .prepare(
            `INSERT INTO intents (
               op_id, generation, kind, task_id, unit_id, expected_parent,
               candidate_tree, result_tree, receipt_json, state, commit_oid,
               created_at, committed_at
             ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 'committed', ?, ?, ?)`,
          )
          .run(
            parsed.opId,
            parsed.generation,
            parsed.kind,
            parsed.taskId ?? null,
            parsed.unitId ?? null,
            parsed.expectedParentCommit,
            parsed.resultTreeOid,
            JSON.stringify(parsed),
            commitOid,
            parsed.timestamp,
            now,
          );
      }

      if (parsed.kind === 'task' && parsed.taskId) {
        this.db
          .prepare(
            `UPDATE tasks
             SET status = 'integrated', integrated_commit = ?, generation = ?, wip_completed = 0
             WHERE task_id = ?`,
          )
          .run(commitOid, parsed.generation, parsed.taskId);
      } else if (parsed.kind === 'unit-publish' && parsed.unitId) {
        this.db
          .prepare(
            `UPDATE tasks
             SET status = 'integrated', integrated_commit = ?, generation = ?, wip_completed = 0
             WHERE unit_id = ?`,
          )
          .run(commitOid, parsed.generation, parsed.unitId);

        const metaInfo = parsed.unitMeta;
        if (metaInfo) {
          const recoveredCert: UnitCertificate = UnitCertificateSchema.parse({
            unitId: parsed.unitId,
            generation: parsed.generation,
            planHash: parsed.planHash,
            treeOid: parsed.resultTreeOid,
            commitOid,
            status: metaInfo.status,
            unitVersion: metaInfo.unitVersion,
            dependencyVersions: metaInfo.dependencyVersions,
            ...(metaInfo.profileFingerprint !== undefined ? { profileFingerprint: metaInfo.profileFingerprint } : {}),
            evidenceClass: metaInfo.evidenceClass,
            ...(metaInfo.openAuditDebt && metaInfo.openAuditDebt.length > 0
              ? { openAuditDebt: metaInfo.openAuditDebt }
              : {}),
            prerequisiteContracts: metaInfo.prerequisiteContracts,
            checks: parsed.gateEvidence,
            certifiedAt: parsed.timestamp,
          });
          const res = this.db
            .prepare(
              `UPDATE units
               SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
               WHERE unit_id = ?`,
            )
            .run(
              parsed.generation,
              recoveredCert.status,
              recoveredCert.unitVersion,
              commitOid,
              commitOid,
              parsed.resultTreeOid,
              JSON.stringify(recoveredCert),
              parsed.unitId,
            );
          if (res.changes === 0) {
            this.db
              .prepare(
                `INSERT INTO units (unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json)
                 VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                parsed.unitId,
                parsed.generation,
                parsed.unitId,
                recoveredCert.status,
                recoveredCert.unitVersion,
                commitOid,
                commitOid,
                parsed.resultTreeOid,
                JSON.stringify(recoveredCert),
              );
          }

          for (const debt of metaInfo.openAuditDebt ?? []) {
            const obId = `audit-debt:${parsed.unitId}:${debt.id}`;
            this.db
              .prepare(
                `INSERT INTO obligations (
                   obligation_id, kind, subject, owner_task_id, unit_id,
                   status, evidence_tree, evidence_json, waiver_reason, generation, updated_at
                 ) VALUES (?, 'audit-debt', ?, NULL, ?, 'open', NULL, NULL, NULL, ?, ?)
                 ON CONFLICT(obligation_id) DO NOTHING`,
              )
              .run(obId, `${debt.filePath ?? parsed.unitId}: ${debt.message}`, parsed.unitId, parsed.generation, now);
          }
        } else {
          this.db
            .prepare(
              `UPDATE units
               SET unit_commit = ?, generation = ?
               WHERE unit_id = ?`,
            )
            .run(commitOid, parsed.generation, parsed.unitId);
        }
      } else if (parsed.kind === 'api-evolution' && parsed.unitId) {
        const metaInfo = parsed.unitMeta;
        const existingTargetRow = this.db
          .prepare(
            'SELECT unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json FROM units WHERE unit_id = ?',
          )
          .get(parsed.unitId) as RawRow | undefined;
        if (existingTargetRow) {
          const existingTarget = this.mapUnit(existingTargetRow);
          const nextVer = metaInfo?.unitVersion ?? Math.max(1, existingTarget.unitVersion + 1);
          if (existingTarget.cert) {
            const nextCert = UnitCertificateSchema.parse({
              ...existingTarget.cert,
              generation: parsed.generation,
              unitVersion: nextVer,
              commitOid,
              treeOid: parsed.resultTreeOid,
              ...(metaInfo ? { status: metaInfo.status, dependencyVersions: metaInfo.dependencyVersions } : {}),
              checks: [...existingTarget.cert.checks, ...parsed.gateEvidence],
              certifiedAt: parsed.timestamp,
            });
            this.db
              .prepare(
                `UPDATE units
                 SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
                 WHERE unit_id = ?`,
              )
              .run(
                parsed.generation,
                nextCert.status,
                nextCert.unitVersion,
                commitOid,
                commitOid,
                parsed.resultTreeOid,
                JSON.stringify(nextCert),
                parsed.unitId,
              );
          } else {
            this.db
              .prepare(
                `UPDATE units SET generation = ?, unit_version = ?, unit_commit = ? WHERE unit_id = ?`,
              )
              .run(parsed.generation, nextVer, commitOid, parsed.unitId);
          }
        }

        for (const dep of metaInfo?.upgradedDependents ?? []) {
          const depRow = this.db
            .prepare(
              'SELECT unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json FROM units WHERE unit_id = ?',
            )
            .get(dep.unitId) as RawRow | undefined;
          if (!depRow) continue;
          const mapped = this.mapUnit(depRow);
          if (!mapped.cert) continue;
          const nextDepCert = UnitCertificateSchema.parse({
            ...mapped.cert,
            generation: parsed.generation,
            ...(dep.coEvolved
              ? {
                  unitVersion: dep.unitVersion ?? mapped.cert.unitVersion + 1,
                  commitOid,
                  treeOid: parsed.resultTreeOid,
                }
              : {}),
            dependencyVersions: {
              ...mapped.cert.dependencyVersions,
              [parsed.unitId]: commitOid,
            },
            prerequisiteContracts: {
              ...mapped.cert.prerequisiteContracts,
              [parsed.unitId]: parsed.resultTreeOid,
            },
            certifiedAt: parsed.timestamp,
          });
          this.db
            .prepare(
              `UPDATE units
               SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
               WHERE unit_id = ?`,
            )
            .run(
              parsed.generation,
              nextDepCert.status,
              nextDepCert.unitVersion,
              nextDepCert.commitOid,
              nextDepCert.commitOid,
              nextDepCert.treeOid,
              JSON.stringify(nextDepCert),
              dep.unitId,
            );
        }
      }

      const nextGeneration = Math.max(meta.generation, parsed.generation);
      this.db
        .prepare('UPDATE run_meta SET generation = ?, active_commit = ?, updated_at = ? WHERE run_id = ?')
        .run(nextGeneration, commitOid, now, meta.runId);
    });
  }

  // ─── Units, Tasks & Attempts ──────────────────────────────────────────────

  upsertUnit(expectedGeneration: number, input: UpsertUnitInput): void {
    const parsedCert = input.cert ? UnitCertificateSchema.parse(input.cert) : undefined;
    const certJson = parsedCert ? JSON.stringify(parsedCert) : null;
    const unitVersion = input.unitVersion ?? parsedCert?.unitVersion ?? 0;
    const unitCommit = input.unitCommit ?? input.certCommit ?? parsedCert?.commitOid ?? null;
    this.withImmediateTx(expectedGeneration, () => {
      this.db
        .prepare(
          `INSERT INTO units (unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(unit_id) DO UPDATE SET
             generation = excluded.generation,
             package_name = excluded.package_name,
             target_path = excluded.target_path,
             status = excluded.status,
             unit_version = excluded.unit_version,
             unit_commit = excluded.unit_commit,
             cert_commit = excluded.cert_commit,
             cert_tree = excluded.cert_tree,
             cert_json = excluded.cert_json`,
        )
        .run(
          input.unitId,
          expectedGeneration,
          input.packageName ?? null,
          input.targetPath,
          input.status,
          unitVersion,
          unitCommit,
          input.certCommit ?? null,
          input.certTree ?? null,
          certJson,
        );
    });
  }

  recordUnitCertificate(expectedGeneration: number, cert: UnitCertificate): void {
    const parsed = UnitCertificateSchema.parse(cert);
    const unitStatus = parsed.status;
    this.withImmediateTx(expectedGeneration, () => {
      const res = this.db
        .prepare(
          `UPDATE units
           SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
           WHERE unit_id = ?`,
        )
        .run(
          expectedGeneration,
          unitStatus,
          parsed.unitVersion,
          parsed.commitOid,
          parsed.commitOid,
          parsed.treeOid,
          JSON.stringify(parsed),
          parsed.unitId,
        );
      if (res.changes === 0) {
        this.db
          .prepare(
            `INSERT INTO units (unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json)
             VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            parsed.unitId,
            expectedGeneration,
            parsed.unitId,
            unitStatus,
            parsed.unitVersion,
            parsed.commitOid,
            parsed.commitOid,
            parsed.treeOid,
            JSON.stringify(parsed),
          );
      }
    });
  }

  /**
   * Atomically upgrade an existing unit's `UnitCertificate` (e.g., binding an
   * upstream unit's evolved `U@v(N+1)` commit OID into `dependencyVersions`).
   */
  upgradeUnitCertificate(
    expectedGeneration: number,
    unitId: string,
    updater: (existing: UnitCertificate) => UnitCertificate,
  ): UnitCertificate | undefined {
    return this.withImmediateTx(expectedGeneration, () => {
      const row = this.db
        .prepare(
          'SELECT unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json FROM units WHERE unit_id = ?',
        )
        .get(unitId) as RawRow | undefined;
      if (!row) return undefined;
      const existing = this.mapUnit(row);
      if (!existing.cert) return undefined;
      const next = UnitCertificateSchema.parse(updater(existing.cert));
      this.db
        .prepare(
          `UPDATE units
           SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
           WHERE unit_id = ?`,
        )
        .run(
          expectedGeneration,
          next.status,
          next.unitVersion,
          next.commitOid,
          next.commitOid,
          next.treeOid,
          JSON.stringify(next),
          unitId,
        );
      return next;
    });
  }

  upsertTask(expectedGeneration: number, input: UpsertTaskInput): void {
    const explicitWip =
      input.wipCompleted !== undefined
        ? (input.wipCompleted ? 1 : 0)
        : input.status === 'integrated'
          ? 0
          : null;
    this.withImmediateTx(expectedGeneration, () => {
      this.db
        .prepare(
          `INSERT INTO tasks (
             task_id, unit_id, generation, owned_paths_json, depends_on_json,
             status, integrated_commit, authored_tree, last_attempt_id, wip_completed
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET
             unit_id = excluded.unit_id,
             generation = excluded.generation,
             owned_paths_json = excluded.owned_paths_json,
             depends_on_json = excluded.depends_on_json,
             status = excluded.status,
             integrated_commit = excluded.integrated_commit,
             authored_tree = excluded.authored_tree,
             last_attempt_id = excluded.last_attempt_id,
             wip_completed = CASE WHEN ? IS NOT NULL THEN ? ELSE tasks.wip_completed END`,
        )
        .run(
          input.taskId,
          input.unitId,
          expectedGeneration,
          JSON.stringify([...input.ownedPaths]),
          JSON.stringify([...input.dependsOn]),
          input.status,
          input.integratedCommit ?? null,
          input.authoredTree ?? null,
          input.lastAttemptId ?? null,
          explicitWip ?? 0,
          explicitWip,
          explicitWip,
        );
    });
  }

  markTaskWipCompleted(
    expectedGeneration: number,
    taskId: string,
    unitId: string,
    completed = true,
  ): void {
    this.withImmediateTx(expectedGeneration, () => {
      this.db
        .prepare(
          `UPDATE tasks SET wip_completed = ? WHERE task_id = ? AND unit_id = ?`,
        )
        .run(completed ? 1 : 0, taskId, unitId);
    });
  }

  recordAttempt(expectedGeneration: number, input: RecordAttemptInput): void {
    this.withImmediateTx(expectedGeneration, () => {
      const createdAt = input.createdAt ?? new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO attempts (
             attempt_id, task_id, generation, base_commit, authored_tree,
             status, diagnostic_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.attemptId,
          input.taskId,
          expectedGeneration,
          input.baseCommit,
          input.authoredTree ?? null,
          input.status,
          input.diagnostic ? JSON.stringify(input.diagnostic) : null,
          createdAt,
        );
      this.db
        .prepare('UPDATE tasks SET last_attempt_id = ? WHERE task_id = ?')
        .run(input.attemptId, input.taskId);
    });
  }

  // ─── Safe Points, Obligations, Gates, Snapshots, Invocations ─────────────

  recordSafePoint(expectedGeneration: number, safePoint: SafePointRecord): void {
    this.withImmediateTx(expectedGeneration, () => {
      const validatedCerts = safePoint.unitCerts.map((c) => UnitCertificateSchema.parse(c));
      this.db
        .prepare(
          `INSERT INTO safe_points (name, generation, kind, commit_oid, tree_oid, unit_certs_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             generation = excluded.generation,
             kind = excluded.kind,
             commit_oid = excluded.commit_oid,
             tree_oid = excluded.tree_oid,
             unit_certs_json = excluded.unit_certs_json,
             created_at = excluded.created_at`,
        )
        .run(
          safePoint.name,
          expectedGeneration,
          safePoint.kind,
          safePoint.commitOid,
          safePoint.treeOid,
          JSON.stringify(validatedCerts),
          safePoint.createdAt,
        );
    });
  }

  upsertObligation(expectedGeneration: number, obligation: ObligationRecord): void {
    this.withImmediateTx(expectedGeneration, () => {
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO obligations (
             obligation_id, kind, subject, owner_task_id, unit_id,
             status, evidence_tree, evidence_json, waiver_reason, generation, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(obligation_id) DO UPDATE SET
             kind = excluded.kind,
             subject = excluded.subject,
             owner_task_id = excluded.owner_task_id,
             unit_id = excluded.unit_id,
             status = excluded.status,
             evidence_tree = excluded.evidence_tree,
             evidence_json = excluded.evidence_json,
             waiver_reason = excluded.waiver_reason,
             generation = excluded.generation,
             updated_at = excluded.updated_at`,
        )
        .run(
          obligation.id,
          obligation.kind,
          obligation.subject,
          obligation.ownerTaskId ?? null,
          obligation.unitId ?? null,
          obligation.status,
          obligation.evidenceTreeOid ?? null,
          obligation.evidence !== undefined ? JSON.stringify(obligation.evidence) : null,
          obligation.waiverReason ?? null,
          expectedGeneration,
          now,
        );
    });
  }

  deleteObligation(expectedGeneration: number, obligationId: string): void {
    this.withImmediateTx(expectedGeneration, () => {
      this.db.prepare('DELETE FROM obligations WHERE obligation_id = ?').run(obligationId);
    });
  }

  recordGateResult(expectedGeneration: number, input: RecordGateResultInput): void {
    this.withImmediateTx(expectedGeneration, () => {
      const createdAt = input.createdAt ?? new Date().toISOString();
      const durationMs = Math.max(0, Math.round(input.durationMs ?? 0));
      const findings = input.findings.map((f) => GateFindingSchema.parse(f));
      this.db
        .prepare(
          `INSERT INTO gate_results (
             id, generation, scope_kind, scope_id, gate_name, tree_oid,
             passed, findings_json, evidence_json, deferred, deferral_reason,
             duration_ms, session_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          expectedGeneration,
          input.scopeKind,
          input.scopeId,
          input.gateName,
          input.treeOid,
          input.passed ? 1 : 0,
          JSON.stringify(findings),
          input.evidence ? JSON.stringify(input.evidence) : null,
          input.deferred ? 1 : 0,
          input.deferralReason ?? null,
          durationMs,
          input.sessionId ?? null,
          createdAt,
        );
    });
  }

  saveFlowSnapshot(expectedGeneration: number, flowId: string, snapshot: unknown): void {
    this.withImmediateTx(expectedGeneration, () => {
      this.db
        .prepare(
          `INSERT INTO flow_snapshots (flow_id, generation, snapshot_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(flow_id) DO UPDATE SET
             generation = excluded.generation,
             snapshot_json = excluded.snapshot_json,
             updated_at = excluded.updated_at`,
        )
        .run(flowId, expectedGeneration, JSON.stringify(snapshot), new Date().toISOString());
    });
  }

  saveStage4PendingHandoff(
    expectedGeneration: number,
    handoff: Omit<Stage4PendingSerialHandoff, 'generation' | 'updatedAt' | 'blockedFindings'> & {
      readonly blockedFindings: readonly Stage4PendingSerialHandoff['blockedFindings'][number][];
      readonly updatedAt?: string;
    },
  ): Stage4PendingSerialHandoff {
    const record: Stage4PendingSerialHandoff = Stage4PendingSerialHandoffSchema.parse({
      ...handoff,
      generation: expectedGeneration,
      updatedAt: handoff.updatedAt ?? new Date().toISOString(),
    });
    this.withImmediateTx(expectedGeneration, () => {
      this.db
        .prepare(
          `INSERT INTO stage4_pending_handoffs (
             scope_label, generation, source_round, base_tree_oid, handoff_json, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_label) DO UPDATE SET
             generation = excluded.generation,
             source_round = excluded.source_round,
             base_tree_oid = excluded.base_tree_oid,
             handoff_json = excluded.handoff_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          record.scopeLabel,
          record.generation,
          record.sourceRound,
          record.baseTreeOid,
          JSON.stringify(record),
          record.updatedAt,
        );
    });
    return record;
  }

  clearStage4PendingHandoff(expectedGeneration: number, scopeLabel: string): void {
    this.withImmediateTx(expectedGeneration, () => {
      this.db
        .prepare('DELETE FROM stage4_pending_handoffs WHERE scope_label = ?')
        .run(scopeLabel);
    });
  }

  saveStage4OracleState(
    expectedGeneration: number,
    state: Omit<Stage4OracleState, 'generation' | 'updatedAt'> & {
      readonly updatedAt?: string;
    },
  ): Stage4OracleState {
    const record: Stage4OracleState = Stage4OracleStateSchema.parse({
      ...state,
      generation: expectedGeneration,
      updatedAt: state.updatedAt ?? new Date().toISOString(),
    });
    this.withImmediateTx(expectedGeneration, () => {
      this.db
        .prepare(
          `INSERT INTO stage4_oracle_state (
             scope_label, generation, state_json, updated_at
           )
           VALUES (?, ?, ?, ?)
           ON CONFLICT(scope_label) DO UPDATE SET
             generation = excluded.generation,
             state_json = excluded.state_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          record.scopeLabel,
          record.generation,
          JSON.stringify(record),
          record.updatedAt,
        );
    });
    return record;
  }

  clearStage4OracleState(expectedGeneration: number, scopeLabel?: string): void {
    this.withImmediateTx(expectedGeneration, () => {
      if (!this.hasTable('stage4_oracle_state')) return;
      if (scopeLabel !== undefined) {
        this.db
          .prepare('DELETE FROM stage4_oracle_state WHERE scope_label = ?')
          .run(scopeLabel);
      } else {
        this.db.prepare('DELETE FROM stage4_oracle_state').run();
      }
    });
  }

  saveStage5RemediationState(
    expectedGeneration: number,
    state: Omit<Stage5RemediationState, 'generation' | 'updatedAt'> & {
      readonly updatedAt?: string;
    },
  ): Stage5RemediationState {
    const record: Stage5RemediationState = Stage5RemediationStateSchema.parse({
      ...state,
      generation: expectedGeneration,
      updatedAt: state.updatedAt ?? new Date().toISOString(),
    });
    this.withImmediateTx(expectedGeneration, () => {
      this.db
        .prepare(
          `INSERT INTO stage5_remediation_state (
             scope_label, generation, state_json, updated_at
           )
           VALUES (?, ?, ?, ?)
           ON CONFLICT(scope_label) DO UPDATE SET
             generation = excluded.generation,
             state_json = excluded.state_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          record.scopeLabel,
          record.generation,
          JSON.stringify(record),
          record.updatedAt,
        );
    });
    return record;
  }

  clearStage5RemediationState(expectedGeneration: number, scopeLabel?: string): void {
    this.withImmediateTx(expectedGeneration, () => {
      if (!this.hasTable('stage5_remediation_state')) return;
      if (scopeLabel !== undefined) {
        this.db
          .prepare('DELETE FROM stage5_remediation_state WHERE scope_label = ?')
          .run(scopeLabel);
      } else {
        this.db.prepare('DELETE FROM stage5_remediation_state').run();
      }
    });
  }

  /** Reserve a receipt before dispatch so a process crash cannot disappear from usage coverage. */
  beginInvocation(input: RecordInvocationInput): void {
    this.writeInvocation({ ...input, status: 'failed', usageStatus: 'unavailable' }, true);
  }

  /** Settle a pending launch, or append its final receipt. Duplicate final receipts are rejected. */
  recordInvocation(input: RecordInvocationInput): void {
    this.writeInvocation(input, false);
  }

  private writeInvocation(input: RecordInvocationInput, pending: boolean): void {
    this.withImmediateTx(undefined, () => {
      const createdAt = input.createdAt ?? new Date().toISOString();
      const createdMs = Date.parse(createdAt);
      const startedAt =
        input.startedAt
        ?? (!pending && Number.isFinite(createdMs)
          ? new Date(createdMs - Math.max(0, input.durationMs)).toISOString()
          : createdAt);
      const { changes } = this.db
        .prepare(
          `INSERT INTO invocations (
             id, generation, stage, role, task_id, unit_id, model, attempt,
             input_tokens, cached_tokens, output_tokens, cost_usd, duration_ms,
             transport_retries, status, error, session_id, started_at, created_at, requested_model,
             cache_write_tokens, usage_status, usage_by_model_json, pending
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             model = excluded.model, requested_model = COALESCE(excluded.requested_model, invocations.requested_model),
             input_tokens = excluded.input_tokens, cached_tokens = excluded.cached_tokens,
             cache_write_tokens = excluded.cache_write_tokens, output_tokens = excluded.output_tokens,
             cost_usd = excluded.cost_usd, duration_ms = excluded.duration_ms, transport_retries = excluded.transport_retries,
             usage_status = excluded.usage_status, usage_by_model_json = excluded.usage_by_model_json,
             status = excluded.status, error = excluded.error,
             session_id = COALESCE(invocations.session_id, excluded.session_id),
             started_at = COALESCE(invocations.started_at, invocations.created_at),
             created_at = excluded.created_at, pending = 0
           WHERE invocations.pending = 1 AND excluded.pending = 0 AND invocations.generation = excluded.generation`,
        )
        .run(
          input.id,
          input.generation,
          input.stage,
          input.role,
          input.taskId ?? null,
          input.unitId ?? null,
          input.model,
          input.attempt,
          input.inputTokens,
          input.cachedTokens,
          input.outputTokens,
          input.costUsd,
          input.durationMs,
          input.transportRetries,
          input.status,
          input.error ?? null,
          input.sessionId ?? null,
          startedAt,
          createdAt,
          input.requestedModel ?? null,
          input.cacheWriteTokens ?? null,
          input.usageStatus ?? null,
          input.usageByModel === undefined ? null : JSON.stringify(input.usageByModel),
          pending ? 1 : 0,
        );
      if (changes === 0) throw new Error(`Duplicate or mismatched invocation receipt: ${input.id}`);
    });
  }

  // ─── Run Sessions & Activity Spans ────────────────────────────────────────

  startSession(input: StartSessionInput): RunSessionRow {
    const startedAt = input.startedAt ?? new Date().toISOString();
    return this.withImmediateTx(undefined, () => {
      this.db
        .prepare(
          `INSERT INTO run_sessions (
             session_id, generation, pid, hostname, command, from_safe_point,
             started_at, last_heartbeat_at, ended_at, exit_status, exit_reason,
             merge_wait_ms, rebase_retries, discarded_candidates
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'running', NULL, 0, 0, 0)`,
        )
        .run(
          input.sessionId,
          input.generation,
          input.pid,
          input.hostname,
          input.command,
          input.fromSafePoint ?? null,
          startedAt,
          startedAt,
        );
      return {
        sessionId: input.sessionId,
        generation: input.generation,
        pid: input.pid,
        hostname: input.hostname,
        command: input.command,
        ...(input.fromSafePoint !== undefined ? { fromSafePoint: input.fromSafePoint } : {}),
        startedAt,
        lastHeartbeatAt: startedAt,
        exitStatus: 'running',
        mergeWaitMs: 0,
        rebaseRetries: 0,
        discardedCandidates: 0,
      };
    });
  }

  heartbeatSession(sessionId: string, opts?: HeartbeatSessionOptions): void {
    const now = opts?.now ?? new Date().toISOString();
    this.withImmediateTx(undefined, () => {
      if (opts?.mergeMetrics) {
        this.db
          .prepare(
            `UPDATE run_sessions
             SET last_heartbeat_at = ?,
                 merge_wait_ms = ?,
                 rebase_retries = ?,
                 discarded_candidates = ?
             WHERE session_id = ? AND exit_status = 'running'`,
          )
          .run(
            now,
            Math.max(0, Math.round(opts.mergeMetrics.mergeQueueWaitMs)),
            Math.max(0, Math.round(opts.mergeMetrics.rebaseRetries)),
            Math.max(0, Math.round(opts.mergeMetrics.discardedCandidates)),
            sessionId,
          );
      } else {
        this.db
          .prepare(
            `UPDATE run_sessions
             SET last_heartbeat_at = ?
             WHERE session_id = ? AND exit_status = 'running'`,
          )
          .run(now, sessionId);
      }
    });
  }

  endSession(sessionId: string, input: EndSessionInput): void {
    const endedAt = input.endedAt ?? new Date().toISOString();
    this.withImmediateTx(undefined, () => {
      if (input.mergeMetrics) {
        this.db
          .prepare(
            `UPDATE run_sessions
             SET exit_status = ?,
                 exit_reason = ?,
                 ended_at = ?,
                 last_heartbeat_at = ?,
                 merge_wait_ms = ?,
                 rebase_retries = ?,
                 discarded_candidates = ?
             WHERE session_id = ?`,
          )
          .run(
            input.status,
            input.reason ?? null,
            endedAt,
            endedAt,
            Math.max(0, Math.round(input.mergeMetrics.mergeQueueWaitMs)),
            Math.max(0, Math.round(input.mergeMetrics.rebaseRetries)),
            Math.max(0, Math.round(input.mergeMetrics.discardedCandidates)),
            sessionId,
          );
      } else {
        this.db
          .prepare(
            `UPDATE run_sessions
             SET exit_status = ?,
                 exit_reason = ?,
                 ended_at = ?,
                 last_heartbeat_at = ?
             WHERE session_id = ?`,
          )
          .run(input.status, input.reason ?? null, endedAt, endedAt, sessionId);
      }

      if (this.hasTable('activity_spans')) {
        const openSpans = this.db
          .prepare(
            `SELECT span_id, started_at
             FROM activity_spans
             WHERE session_id = ? AND status = 'running'`,
          )
          .all(sessionId) as RawRow[];
        const interruptSpanStmt = this.db.prepare(
          `UPDATE activity_spans
           SET status = 'interrupted',
               ended_at = ?,
               duration_ms = ?
           WHERE span_id = ?`,
        );
        for (const span of openSpans) {
          const spanId = str(span['span_id']);
          const startedAt = str(span['started_at']);
          const spanEndedAt = endedAt >= startedAt ? endedAt : startedAt;
          interruptSpanStmt.run(spanEndedAt, computeDurationMs(startedAt, spanEndedAt), spanId);
        }
      }
    });
  }

  reconcileDeadSessions(opts?: ReconcileDeadSessionsOptions): number {
    if (!this.hasTable('run_sessions')) return 0;
    const localHost = opts?.localHostname ?? osHostname();
    const checkPidAlive = opts?.isPidAlive ?? isPidAlive;
    return this.withImmediateTx(undefined, () => {
      const runningRows = this.db
        .prepare(
          `SELECT session_id, pid, hostname, last_heartbeat_at
           FROM run_sessions
           WHERE exit_status = 'running'`,
        )
        .all() as RawRow[];

      const updateSessionStmt = this.db.prepare(
        `UPDATE run_sessions
         SET exit_status = 'crashed',
             ended_at = ?,
             exit_reason = 'Process exited unexpectedly'
         WHERE session_id = ?`,
      );
      const hasSpans = this.hasTable('activity_spans');
      const selectSpansStmt = hasSpans
        ? this.db.prepare(
            `SELECT span_id, started_at
             FROM activity_spans
             WHERE session_id = ? AND status = 'running'`,
          )
        : undefined;
      const updateSpanStmt = hasSpans
        ? this.db.prepare(
            `UPDATE activity_spans
             SET status = 'interrupted',
                 ended_at = ?,
                 duration_ms = ?
             WHERE span_id = ?`,
          )
        : undefined;

      let reconciled = 0;
      for (const row of runningRows) {
        const sid = str(row['session_id']);
        if (opts?.excludeSessionId !== undefined && sid === opts.excludeSessionId) {
          continue;
        }
        const host = str(row['hostname']);
        if (host !== localHost) {
          continue;
        }
        const pid = num(row['pid']);
        if (checkPidAlive(pid)) {
          continue;
        }
        const endedAt = str(row['last_heartbeat_at']);
        updateSessionStmt.run(endedAt, sid);

        if (selectSpansStmt && updateSpanStmt) {
          const openSpans = selectSpansStmt.all(sid) as RawRow[];
          for (const span of openSpans) {
            const spanId = str(span['span_id']);
            const startedAt = str(span['started_at']);
            const spanEndedAt = endedAt >= startedAt ? endedAt : startedAt;
            updateSpanStmt.run(spanEndedAt, computeDurationMs(startedAt, spanEndedAt), spanId);
          }
        }
        reconciled += 1;
      }
      return reconciled;
    });
  }

  listSessions(): RunSessionRow[] {
    if (!this.hasTable('run_sessions')) return [];
    const rows = this.db
      .prepare(
        `SELECT session_id, generation, pid, hostname, command, from_safe_point,
                started_at, last_heartbeat_at, ended_at, exit_status, exit_reason,
                merge_wait_ms, rebase_retries, discarded_candidates
         FROM run_sessions
         ORDER BY started_at ASC, rowid ASC`,
      )
      .all() as RawRow[];
    return rows.map((row) => this.mapSession(row));
  }

  getCumulativeMergeMetrics(): MergeMetricsSnapshot {
    if (!this.hasTable('run_sessions')) {
      return { mergeQueueWaitMs: 0, rebaseRetries: 0, discardedCandidates: 0 };
    }
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(merge_wait_ms), 0) AS merge_wait_ms,
                COALESCE(SUM(rebase_retries), 0) AS rebase_retries,
                COALESCE(SUM(discarded_candidates), 0) AS discarded_candidates
         FROM run_sessions`,
      )
      .get() as RawRow | undefined;
    if (!row) {
      return { mergeQueueWaitMs: 0, rebaseRetries: 0, discardedCandidates: 0 };
    }
    return {
      mergeQueueWaitMs: num(row['merge_wait_ms'] ?? 0),
      rebaseRetries: num(row['rebase_retries'] ?? 0),
      discardedCandidates: num(row['discarded_candidates'] ?? 0),
    };
  }

  startSpan(input: StartSpanInput): string {
    const spanId = input.spanId ?? randomUUID();
    const startedAt = input.startedAt ?? new Date().toISOString();
    this.withImmediateTx(undefined, () => {
      this.db
        .prepare(
          `INSERT INTO activity_spans (
             span_id, session_id, generation, parent_span_id, stage, kind, label,
             unit_id, task_id, invocation_id, status, started_at, ended_at, duration_ms, meta_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, NULL, NULL, ?)`,
        )
        .run(
          spanId,
          input.sessionId ?? null,
          input.generation,
          input.parentSpanId ?? null,
          input.stage,
          input.kind,
          input.label ?? null,
          input.unitId ?? null,
          input.taskId ?? null,
          input.invocationId ?? null,
          startedAt,
          input.meta !== undefined ? JSON.stringify(input.meta) : null,
        );
    });
    return spanId;
  }

  endSpan(spanId: string, input: EndSpanInput): void {
    const endedAt = input.endedAt ?? new Date().toISOString();
    this.withImmediateTx(undefined, () => {
      const existing = this.db
        .prepare('SELECT started_at, meta_json FROM activity_spans WHERE span_id = ?')
        .get(spanId) as RawRow | undefined;
      if (!existing) return;

      const startedAt = str(existing['started_at']);
      const durationMs = computeDurationMs(startedAt, endedAt);

      let nextMetaJson = optStr(existing['meta_json']) ?? null;
      if (input.meta !== undefined) {
        const prevMeta =
          nextMetaJson !== null ? parseJson<Record<string, unknown>>(nextMetaJson) : {};
        nextMetaJson = JSON.stringify({ ...prevMeta, ...input.meta });
      }

      this.db
        .prepare(
          `UPDATE activity_spans
           SET status = ?, ended_at = ?, duration_ms = ?, meta_json = ?
           WHERE span_id = ?`,
        )
        .run(input.status, endedAt, durationMs, nextMetaJson, spanId);
    });
  }

  listSpans(filter?: ListSpansFilter): ActivitySpanRow[] {
    if (!this.hasTable('activity_spans')) return [];
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.generation !== undefined) {
      clauses.push('generation = ?');
      params.push(filter.generation);
    }
    if (filter?.stage !== undefined) {
      clauses.push('stage = ?');
      params.push(filter.stage);
    }
    if (filter?.unitId !== undefined) {
      clauses.push('unit_id = ?');
      params.push(filter.unitId);
    }
    if (filter?.taskId !== undefined) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter?.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.sessionId !== undefined) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT span_id, session_id, generation, parent_span_id, stage, kind, label,
                unit_id, task_id, invocation_id, status, started_at, ended_at, duration_ms, meta_json
         FROM activity_spans ${where}
         ORDER BY started_at ASC, rowid ASC`,
      )
      .all(...params) as RawRow[];
    return rows.map((row) => this.mapSpan(row));
  }

  // ─── Rewind & Generation Fencing ──────────────────────────────────────────

  /**
   * Increment `run_meta.generation`, update `active_commit`, abort any pending
   * intents, and invalidate downstream `tasks`, `units`, and `flow_snapshots`
   * projections while preserving `invocations` and historical `safe_points`.
   */
  bumpGeneration(newActiveCommit: string, _reason: string, options?: BumpGenerationOptions): number {
    return this.withImmediateTx(undefined, (meta) => {
      const nextGeneration = meta.generation + 1;
      const now = new Date().toISOString();

      this.db
        .prepare(
          `UPDATE run_meta
           SET generation = ?,
               active_commit = ?,
               status = CASE WHEN status IN ('completed', 'failed', 'cancelled') THEN 'stopped' ELSE status END,
               updated_at = ?
           WHERE run_id = ?`,
        )
        .run(nextGeneration, newActiveCommit, now, meta.runId);

      // Abort any uncommitted pending intents from prior generations.
      this.db.prepare(`UPDATE intents SET state = 'aborted' WHERE state = 'pending'`).run();

      // Invalidate flow snapshots, pending Stage 4 handoffs, and Stage 4/5 remediation state so the pipeline resumes cleanly at the rewind target.
      this.db.prepare('DELETE FROM flow_snapshots').run();
      this.db.prepare('DELETE FROM stage4_pending_handoffs').run();
      if (this.hasTable('stage4_oracle_state')) {
        this.db.prepare('DELETE FROM stage4_oracle_state').run();
      }
      if (this.hasTable('stage5_remediation_state')) {
        this.db.prepare('DELETE FROM stage5_remediation_state').run();
      }

      const preservedUnits = new Map<string, UnitCertificate>();
      for (const cert of options?.preservedUnitCerts ?? []) {
        preservedUnits.set(cert.unitId, cert);
      }

      // Reset downstream units while restoring certificates carried by the rewind target.
      const allUnits = this.db.prepare('SELECT unit_id FROM units').all() as RawRow[];
      const resetUnitStmt = this.db.prepare(
        `UPDATE units
         SET generation = ?, status = 'pending', unit_version = 0, unit_commit = NULL, cert_commit = NULL, cert_tree = NULL, cert_json = NULL
         WHERE unit_id = ?`,
      );
      const restoreUnitStmt = this.db.prepare(
        `UPDATE units
         SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
         WHERE unit_id = ?`,
      );
      for (const row of allUnits) {
        const unitId = str(row['unit_id']);
        const cert = preservedUnits.get(unitId);
        if (cert) {
          restoreUnitStmt.run(
            nextGeneration,
            cert.status,
            cert.unitVersion,
            cert.commitOid,
            cert.commitOid,
            cert.treeOid,
            JSON.stringify(cert),
            unitId,
          );
        } else {
          resetUnitStmt.run(nextGeneration, unitId);
        }
      }

      // Reset downstream tasks whose unit is not certified in the rewind target
      // and not explicitly preserved.
      const allTasks = this.db.prepare('SELECT task_id, unit_id FROM tasks').all() as RawRow[];
      const resetTaskStmt = this.db.prepare(
        `UPDATE tasks
         SET generation = ?, status = 'pending', integrated_commit = NULL, authored_tree = NULL, wip_completed = 0
         WHERE task_id = ?`,
      );
      for (const row of allTasks) {
        const taskId = str(row['task_id']);
        const unitId = str(row['unit_id']);
        const isPreserved = preservedUnits.has(unitId) || Boolean(options?.preservedTaskIds?.has(taskId));
        if (!isPreserved) {
          resetTaskStmt.run(nextGeneration, taskId);
        }
      }

      // Mark any still-running spans from older generations as interrupted.
      if (this.hasTable('activity_spans')) {
        const staleSpans = this.db
          .prepare(
            `SELECT span_id, started_at
             FROM activity_spans
             WHERE status = 'running' AND generation < ?`,
          )
          .all(nextGeneration) as RawRow[];
        const interruptSpanStmt = this.db.prepare(
          `UPDATE activity_spans
           SET status = 'interrupted', ended_at = ?, duration_ms = ?
           WHERE span_id = ?`,
        );
        for (const span of staleSpans) {
          const spanId = str(span['span_id']);
          const startedAt = str(span['started_at']);
          interruptSpanStmt.run(now, computeDurationMs(startedAt, now), spanId);
        }
      }

      return nextGeneration;
    });
  }

  // ─── Inspection & Queries ─────────────────────────────────────────────────

  listSafePoints(filter?: ListSafePointsFilter): SafePointRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.generation !== undefined) {
      clauses.push('generation = ?');
      params.push(filter.generation);
    }
    if (filter?.maxGeneration !== undefined) {
      clauses.push('generation <= ?');
      params.push(filter.maxGeneration);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT name, generation, kind, commit_oid, tree_oid, unit_certs_json, created_at
         FROM safe_points ${where} ORDER BY created_at ASC`,
      )
      .all(...params) as RawRow[];
    return rows.map((row) => this.mapSafePoint(row));
  }

  getSafePoint(name: string): SafePointRecord | undefined {
    const row = this.db
      .prepare('SELECT name, generation, kind, commit_oid, tree_oid, unit_certs_json, created_at FROM safe_points WHERE name = ?')
      .get(name) as RawRow | undefined;
    return row ? this.mapSafePoint(row) : undefined;
  }

  /** Clear stale unit/task/placeholder projections from prior generations before persisting a newly frozen plan. */
  clearPlanProjections(expectedGeneration: number): void {
    this.withImmediateTx(expectedGeneration, () => {
      this.db.prepare('DELETE FROM tasks').run();
      this.db.prepare('DELETE FROM units').run();
      this.db.prepare(`DELETE FROM obligations WHERE kind = 'skeleton-placeholder'`).run();
    });
  }

  listUnits(): UnitRow[] {
    const rows = this.db
      .prepare('SELECT unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json FROM units ORDER BY unit_id ASC')
      .all() as RawRow[];
    return rows.map((row) => this.mapUnit(row));
  }

  getUnit(unitId: string): UnitRow | undefined {
    const row = this.db
      .prepare('SELECT unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json FROM units WHERE unit_id = ?')
      .get(unitId) as RawRow | undefined;
    return row ? this.mapUnit(row) : undefined;
  }

  listTasks(filter?: { readonly unitId?: string; readonly status?: string }): TaskRow[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.unitId !== undefined) {
      clauses.push('unit_id = ?');
      params.push(filter.unitId);
    }
    if (filter?.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const wipCol = this.hasColumn('tasks', 'wip_completed') ? 'wip_completed' : '0 AS wip_completed';
    const rows = this.db
      .prepare(
        `SELECT task_id, unit_id, generation, owned_paths_json, depends_on_json,
                status, integrated_commit, authored_tree, last_attempt_id, ${wipCol}
         FROM tasks ${where} ORDER BY task_id ASC`,
      )
      .all(...params) as RawRow[];
    return rows.map((row) => this.mapTask(row));
  }

  getTask(taskId: string): TaskRow | undefined {
    const wipCol = this.hasColumn('tasks', 'wip_completed') ? 'wip_completed' : '0 AS wip_completed';
    const row = this.db
      .prepare(
        `SELECT task_id, unit_id, generation, owned_paths_json, depends_on_json,
                status, integrated_commit, authored_tree, last_attempt_id, ${wipCol}
         FROM tasks WHERE task_id = ?`,
      )
      .get(taskId) as RawRow | undefined;
    return row ? this.mapTask(row) : undefined;
  }

  listAttempts(taskId?: string): AttemptRow[] {
    const rows = (
      taskId !== undefined
        ? this.db
            .prepare(
              `SELECT attempt_id, task_id, generation, base_commit, authored_tree, status, diagnostic_json, created_at
               FROM attempts WHERE task_id = ? ORDER BY created_at ASC`,
            )
            .all(taskId)
        : this.db
            .prepare(
              `SELECT attempt_id, task_id, generation, base_commit, authored_tree, status, diagnostic_json, created_at
               FROM attempts ORDER BY created_at ASC`,
            )
            .all()
    ) as RawRow[];
    return rows.map((row) => this.mapAttempt(row));
  }

  getLatestAttempt(taskId: string, generation: number): AttemptRow | undefined {
    const row = this.db
      .prepare(
        `SELECT attempt_id, task_id, generation, base_commit, authored_tree, status, diagnostic_json, created_at
         FROM attempts
         WHERE task_id = ? AND generation = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(taskId, generation) as RawRow | undefined;
    return row ? this.mapAttempt(row) : undefined;
  }

  listObligations(filter?: { readonly status?: ObligationStatus; readonly unitId?: string }): ObligationRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.unitId !== undefined) {
      clauses.push('unit_id = ?');
      params.push(filter.unitId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT obligation_id, kind, subject, owner_task_id, unit_id, status,
                evidence_tree, evidence_json, waiver_reason
         FROM obligations ${where} ORDER BY obligation_id ASC`,
      )
      .all(...params) as RawRow[];
    return rows.map((row) => this.mapObligation(row));
  }

  listGateResults(filter?: {
    readonly scopeKind?: string;
    readonly scopeId?: string;
    readonly generation?: number;
  }): GateResultRow[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.scopeKind !== undefined) {
      clauses.push('scope_kind = ?');
      params.push(filter.scopeKind);
    }
    if (filter?.scopeId !== undefined) {
      clauses.push('scope_id = ?');
      params.push(filter.scopeId);
    }
    if (filter?.generation !== undefined) {
      clauses.push('generation = ?');
      params.push(filter.generation);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const durationCol = this.hasColumn('gate_results', 'duration_ms')
      ? 'duration_ms'
      : '0 AS duration_ms';
    const sessionCol = this.hasColumn('gate_results', 'session_id')
      ? 'session_id'
      : 'NULL AS session_id';
    const rows = this.db
      .prepare(
        `SELECT id, generation, scope_kind, scope_id, gate_name, tree_oid,
                passed, findings_json, evidence_json, deferred, deferral_reason,
                ${durationCol}, ${sessionCol}, created_at
         FROM gate_results ${where} ORDER BY rowid ASC`,
      )
      .all(...params) as RawRow[];
    return rows
      .map((row) => this.mapGateResult(row))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Lightweight gate summary listing that avoids loading or parsing full
   * `findings_json` / `evidence_json` blobs (which can grow to tens of MB).
   */
  listGateResultSummaries(filter?: {
    readonly scopeKind?: string;
    readonly scopeId?: string;
    readonly generation?: number;
  }): GateResultSummaryRow[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.scopeKind !== undefined) {
      clauses.push('scope_kind = ?');
      params.push(filter.scopeKind);
    }
    if (filter?.scopeId !== undefined) {
      clauses.push('scope_id = ?');
      params.push(filter.scopeId);
    }
    if (filter?.generation !== undefined) {
      clauses.push('generation = ?');
      params.push(filter.generation);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const durationCol = this.hasColumn('gate_results', 'duration_ms')
      ? 'duration_ms'
      : '0 AS duration_ms';
    const sessionCol = this.hasColumn('gate_results', 'session_id')
      ? 'session_id'
      : 'NULL AS session_id';
    const rows = this.db
      .prepare(
        `SELECT id, generation, scope_kind, scope_id, gate_name, tree_oid,
                passed, deferred, deferral_reason,
                ${durationCol}, ${sessionCol}, created_at,
                CASE WHEN passed = 0 AND json_valid(findings_json)
                  THEN COALESCE(json_array_length(findings_json), 0)
                  ELSE 0
                END AS finding_count,
                CASE WHEN passed = 0 AND json_valid(findings_json)
                  THEN json_extract(findings_json, '$[0].message')
                  ELSE NULL
                END AS first_finding_message
         FROM gate_results ${where} ORDER BY rowid ASC`,
      )
      .all(...params) as RawRow[];
    return rows
      .map((row): GateResultSummaryRow => {
        const deferralReason = optStr(row['deferral_reason']);
        const sessionId = optStr(row['session_id']);
        const firstFindingMessage = optStr(row['first_finding_message']);
        return {
          id: str(row['id']),
          generation: num(row['generation']),
          scopeKind: str(row['scope_kind']),
          scopeId: str(row['scope_id']),
          gateName: str(row['gate_name']),
          treeOid: str(row['tree_oid']),
          passed: num(row['passed']) === 1,
          findingCount: num(row['finding_count']),
          ...(firstFindingMessage !== undefined ? { firstFindingMessage } : {}),
          deferred: num(row['deferred']) === 1,
          ...(deferralReason !== undefined ? { deferralReason } : {}),
          durationMs: num(row['duration_ms'] ?? 0),
          ...(sessionId !== undefined ? { sessionId } : {}),
          createdAt: str(row['created_at']),
        };
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  getFlowSnapshot(flowId: string): FlowSnapshotRow | undefined {
    const row = this.db
      .prepare('SELECT flow_id, generation, snapshot_json, updated_at FROM flow_snapshots WHERE flow_id = ?')
      .get(flowId) as RawRow | undefined;
    if (!row) return undefined;
    return {
      flowId: str(row['flow_id']),
      generation: num(row['generation']),
      snapshot: parseJson<unknown>(str(row['snapshot_json'])),
      updatedAt: str(row['updated_at']),
    };
  }

  loadStage4PendingHandoff(
    generation: number,
    scopeLabel: string,
  ): Stage4PendingSerialHandoff | undefined {
    if (!this.hasTable('stage4_pending_handoffs')) return undefined;
    const row = this.db
      .prepare(
        `SELECT handoff_json
         FROM stage4_pending_handoffs
         WHERE scope_label = ? AND generation = ?`,
      )
      .get(scopeLabel, generation) as RawRow | undefined;
    if (!row) return undefined;
    let raw: unknown;
    try {
      raw = parseJson<unknown>(str(row['handoff_json']));
    } catch {
      return undefined;
    }
    const parsed = Stage4PendingSerialHandoffSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }

  loadStage4OracleState(
    generation: number,
    scopeLabel: string,
  ): Stage4OracleState | undefined {
    if (!this.hasTable('stage4_oracle_state')) return undefined;
    const row = this.db
      .prepare(
        `SELECT state_json
         FROM stage4_oracle_state
         WHERE scope_label = ? AND generation = ?`,
      )
      .get(scopeLabel, generation) as RawRow | undefined;
    if (!row) return undefined;
    let raw: unknown;
    try {
      raw = parseJson<unknown>(str(row['state_json']));
    } catch {
      return undefined;
    }
    const parsed = Stage4OracleStateSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }

  loadStage5RemediationState(
    generation: number,
    scopeLabel: string,
  ): Stage5RemediationState | undefined {
    if (!this.hasTable('stage5_remediation_state')) return undefined;
    const row = this.db
      .prepare(
        `SELECT state_json
         FROM stage5_remediation_state
         WHERE scope_label = ? AND generation = ?`,
      )
      .get(scopeLabel, generation) as RawRow | undefined;
    if (!row) return undefined;
    let raw: unknown;
    try {
      raw = parseJson<unknown>(str(row['state_json']));
    } catch {
      return undefined;
    }
    const parsed = Stage5RemediationStateSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }

  /**
   * Extract latest flow `status` and `error` directly in SQLite without
   * transferring or parsing multi-megabyte `snapshot_json` payloads.
   */
  getLatestFlowStatus(generation?: number): FlowStatusSummary | undefined {
    const selectClause = `
      SELECT
        CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json, '$.status') = 'text'
          THEN json_extract(snapshot_json, '$.status')
          ELSE NULL
        END AS status,
        CASE
          WHEN NOT json_valid(snapshot_json) THEN NULL
          WHEN json_type(snapshot_json, '$.error') = 'text'
            THEN json_extract(snapshot_json, '$.error')
          WHEN json_type(snapshot_json, '$.error') = 'object'
               AND json_type(snapshot_json, '$.error.message') = 'text'
            THEN json_extract(snapshot_json, '$.error.message')
          ELSE NULL
        END AS error,
        updated_at
      FROM flow_snapshots
    `;
    let row: RawRow | undefined;
    if (generation !== undefined) {
      row = this.db
        .prepare(`${selectClause} WHERE generation = ? ORDER BY updated_at DESC LIMIT 1`)
        .get(generation) as RawRow | undefined;
    }
    if (!row) {
      row = this.db
        .prepare(`${selectClause} ORDER BY updated_at DESC LIMIT 1`)
        .get() as RawRow | undefined;
    }
    if (!row) return undefined;
    const status = optStr(row['status']);
    const rawError = optStr(row['error'])?.trim();
    const error = rawError && rawError.length > 0 ? rawError : undefined;
    return {
      ...(status !== undefined ? { status } : {}),
      ...(error !== undefined ? { error } : {}),
      updatedAt: str(row['updated_at']),
    };
  }

  listFlowSnapshots(): FlowSnapshotRow[] {
    const rows = this.db
      .prepare('SELECT flow_id, generation, snapshot_json, updated_at FROM flow_snapshots ORDER BY updated_at DESC')
      .all() as RawRow[];
    return rows.map((row) => ({
      flowId: str(row['flow_id']),
      generation: num(row['generation']),
      snapshot: parseJson<unknown>(str(row['snapshot_json'])),
      updatedAt: str(row['updated_at']),
    }));
  }

  listInvocations(): InvocationLedgerRow[] {
    const rows = this.db
      .prepare('SELECT * FROM invocations ORDER BY created_at ASC')
      .all() as RawRow[];
    return rows.map((row) => this.mapInvocation(row));
  }

  getTokenBudgetUsage(): { totalTokens: number; incompleteInvocations: number } {
    const filter = this.hasColumn('invocations', 'usage_status') ? " FILTER (WHERE usage_status IS NOT 'complete')" : '';
    const row = this.db.prepare(`SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
      COUNT(*)${filter} AS incomplete_invocations FROM invocations`).get()!;
    return { totalTokens: num(row['total_tokens']), incompleteInvocations: num(row['incomplete_invocations']) };
  }

  getCostSummary(): CostSummary {
    return summarizeInvocationCosts(this.listInvocations());
  }

  getFailures(generation?: number): FailureSummary {
    const failedTasks = this.listTasks({ status: 'failed' }).filter(
      (t) => generation === undefined || t.generation === generation,
    );
    const failedAttempts = this.listAttempts().filter(
      (a) => a.status === 'failed' && (generation === undefined || a.generation === generation),
    );
    const failedGates = this.listGateResults({ generation }).filter((g) => !g.passed);
    const failedInvocations: InvocationLedgerRow[] = [];
    const unsettledInvocations: FailureSummary['unsettledInvocations'] = [];
    for (const inv of this.listInvocations()) {
      if (generation !== undefined && inv.generation !== generation) continue;
      if (inv.pending) {
        const { error: _provisionalError, ...receipt } = inv;
        unsettledInvocations.push({ ...receipt, status: 'unsettled' });
      } else if (inv.status !== 'ok') {
        failedInvocations.push(inv);
      }
    }
    return { failedTasks, failedAttempts, failedGates, failedInvocations, unsettledInvocations };
  }

  getPendingIntents(): IntentRow[] {
    const rows = this.db
      .prepare(
        `SELECT op_id, generation, kind, task_id, unit_id, expected_parent,
                candidate_tree, result_tree, receipt_json, state, commit_oid,
                created_at, committed_at
         FROM intents WHERE state = 'pending' ORDER BY created_at ASC`,
      )
      .all() as RawRow[];
    return rows.map((row) => this.mapIntent(row));
  }

  getCommittedReceipts(generation?: number): Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> {
    const rows = (
      generation !== undefined
        ? this.db
            .prepare(
              `SELECT commit_oid, receipt_json FROM intents
               WHERE state = 'committed' AND generation = ? ORDER BY committed_at ASC, rowid ASC`,
            )
            .all(generation)
        : this.db
            .prepare(
              `SELECT commit_oid, receipt_json FROM intents
               WHERE state = 'committed' ORDER BY committed_at ASC, rowid ASC`,
            )
            .all()
    ) as RawRow[];
    return rows.map((row) => ({
      commitOid: str(row['commit_oid']),
      receipt: PromotionReceiptSchema.parse(parseJson<unknown>(str(row['receipt_json']))),
    }));
  }

  // ─── Internal Transaction & Mapping Helpers ──────────────────────────────

  private withImmediateTx<T>(expectedGeneration: number | undefined, fn: (meta: RunMetaRow) => T): T {
    const isOuter = this.txDepth === 0;
    const savepoint = `aamf_sp_${this.txDepth}`;
    if (isOuter) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT ${savepoint}`);
    }
    this.txDepth += 1;
    try {
      const meta = this.readRunMetaRow();
      if (expectedGeneration !== undefined) {
        if (!meta) {
          throw new Error('RunLedger has not been initialized (run_meta is empty)');
        }
        if (meta.generation !== expectedGeneration) {
          throw new StaleGenerationError(expectedGeneration, meta.generation);
        }
      }
      const result = fn(meta as RunMetaRow);
      if (isOuter) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      return result;
    } catch (err) {
      if (isOuter) {
        this.db.exec('ROLLBACK');
      } else {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  private readRunMetaRow(): RunMetaRow | undefined {
    const row = this.db
      .prepare('SELECT run_id, generation, plan_hash, status, active_commit, created_at, updated_at FROM run_meta LIMIT 1')
      .get() as RawRow | undefined;
    if (!row) return undefined;
    return {
      runId: str(row['run_id']),
      generation: num(row['generation']),
      planHash: str(row['plan_hash']),
      status: str(row['status']),
      activeCommit: str(row['active_commit']),
      createdAt: str(row['created_at']),
      updatedAt: str(row['updated_at']),
    };
  }

  private mapIntent(row: RawRow): IntentRow {
    const taskId = optStr(row['task_id']);
    const unitId = optStr(row['unit_id']);
    const candidateTree = optStr(row['candidate_tree']);
    const commitOid = optStr(row['commit_oid']);
    const committedAt = optStr(row['committed_at']);
    return {
      opId: str(row['op_id']),
      generation: num(row['generation']),
      kind: str(row['kind']) as PromotionKind,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(unitId !== undefined ? { unitId } : {}),
      expectedParent: str(row['expected_parent']),
      ...(candidateTree !== undefined ? { candidateTree } : {}),
      resultTree: str(row['result_tree']),
      receipt: PromotionReceiptSchema.parse(parseJson<unknown>(str(row['receipt_json']))),
      state: str(row['state']) as IntentState,
      ...(commitOid !== undefined ? { commitOid } : {}),
      createdAt: str(row['created_at']),
      ...(committedAt !== undefined ? { committedAt } : {}),
    };
  }

  private mapUnit(row: RawRow): UnitRow {
    const packageName = optStr(row['package_name']);
    const unitCommit = optStr(row['unit_commit']);
    const certCommit = optStr(row['cert_commit']);
    const certTree = optStr(row['cert_tree']);
    const certRaw = optStr(row['cert_json']);
    return {
      unitId: str(row['unit_id']),
      generation: num(row['generation']),
      ...(packageName !== undefined ? { packageName } : {}),
      targetPath: str(row['target_path']),
      status: str(row['status']),
      unitVersion: num(row['unit_version'] ?? 0),
      ...(unitCommit !== undefined ? { unitCommit } : {}),
      ...(certCommit !== undefined ? { certCommit } : {}),
      ...(certTree !== undefined ? { certTree } : {}),
      ...(certRaw !== undefined ? { cert: UnitCertificateSchema.parse(parseJson<unknown>(certRaw)) } : {}),
    };
  }

  private mapTask(row: RawRow): TaskRow {
    const integratedCommit = optStr(row['integrated_commit']);
    const authoredTree = optStr(row['authored_tree']);
    const lastAttemptId = optStr(row['last_attempt_id']);
    return {
      taskId: str(row['task_id']),
      unitId: str(row['unit_id']),
      generation: num(row['generation']),
      ownedPaths: parseJson<string[]>(str(row['owned_paths_json'])),
      dependsOn: parseJson<string[]>(str(row['depends_on_json'])),
      status: str(row['status']),
      ...(integratedCommit !== undefined ? { integratedCommit } : {}),
      ...(authoredTree !== undefined ? { authoredTree } : {}),
      ...(lastAttemptId !== undefined ? { lastAttemptId } : {}),
      wipCompleted: num(row['wip_completed'] ?? 0) === 1,
    };
  }

  private mapAttempt(row: RawRow): AttemptRow {
    const authoredTree = optStr(row['authored_tree']);
    const diagRaw = optStr(row['diagnostic_json']);
    return {
      attemptId: str(row['attempt_id']),
      taskId: str(row['task_id']),
      generation: num(row['generation']),
      baseCommit: str(row['base_commit']),
      ...(authoredTree !== undefined ? { authoredTree } : {}),
      status: str(row['status']),
      ...(diagRaw !== undefined ? { diagnostic: parseJson<Record<string, unknown>>(diagRaw) } : {}),
      createdAt: str(row['created_at']),
    };
  }

  private mapSafePoint(row: RawRow): SafePointRecord {
    const certsRaw = parseJson<unknown[]>(str(row['unit_certs_json']));
    return {
      name: str(row['name']),
      generation: num(row['generation']),
      kind: str(row['kind']) as SafePointKind,
      commitOid: str(row['commit_oid']),
      treeOid: str(row['tree_oid']),
      unitCerts: certsRaw.map((c) => UnitCertificateSchema.parse(c)),
      createdAt: str(row['created_at']),
    };
  }

  private mapObligation(row: RawRow): ObligationRecord {
    const ownerTaskId = optStr(row['owner_task_id']);
    const unitId = optStr(row['unit_id']);
    const evidenceTreeOid = optStr(row['evidence_tree']);
    const evidenceRaw = optStr(row['evidence_json']);
    const waiverReason = optStr(row['waiver_reason']);
    return {
      id: str(row['obligation_id']),
      kind: str(row['kind']) as ObligationKind,
      subject: str(row['subject']),
      ...(ownerTaskId !== undefined ? { ownerTaskId } : {}),
      ...(unitId !== undefined ? { unitId } : {}),
      status: str(row['status']) as ObligationStatus,
      ...(evidenceTreeOid !== undefined ? { evidenceTreeOid } : {}),
      ...(evidenceRaw !== undefined ? { evidence: parseJson<string>(evidenceRaw) } : {}),
      ...(waiverReason !== undefined ? { waiverReason } : {}),
    };
  }

  private mapGateResult(row: RawRow): GateResultRow {
    const evidenceRaw = optStr(row['evidence_json']);
    const deferralReason = optStr(row['deferral_reason']);
    const sessionId = optStr(row['session_id']);
    const findingsRaw = parseJson<unknown[]>(str(row['findings_json']));
    return {
      id: str(row['id']),
      generation: num(row['generation']),
      scopeKind: str(row['scope_kind']),
      scopeId: str(row['scope_id']),
      gateName: str(row['gate_name']),
      treeOid: str(row['tree_oid']),
      passed: num(row['passed']) === 1,
      findings: findingsRaw.map((f) => GateFindingSchema.parse(f)),
      ...(evidenceRaw !== undefined ? { evidence: parseJson<Record<string, unknown>>(evidenceRaw) } : {}),
      deferred: num(row['deferred']) === 1,
      ...(deferralReason !== undefined ? { deferralReason } : {}),
      durationMs: num(row['duration_ms'] ?? 0),
      ...(sessionId !== undefined ? { sessionId } : {}),
      createdAt: str(row['created_at']),
    };
  }

  private mapInvocation(row: RawRow): InvocationLedgerRow {
    const taskId = optStr(row['task_id']);
    const unitId = optStr(row['unit_id']);
    const error = optStr(row['error']);
    const sessionId = optStr(row['session_id']);
    // Pre-telemetry provisional receipts used created_at for the durable dispatch time.
    const startedAt = optStr(row['started_at']) ?? (row['pending'] === 1 ? optStr(row['created_at']) : undefined);
    return {
      id: str(row['id']),
      ...decodeInvocationMetering(row),
      generation: num(row['generation']),
      stage: num(row['stage']),
      role: str(row['role']) as AgentRole,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(unitId !== undefined ? { unitId } : {}),
      model: str(row['model']),
      attempt: num(row['attempt']),
      inputTokens: num(row['input_tokens']),
      cachedTokens: num(row['cached_tokens']),
      outputTokens: num(row['output_tokens']),
      costUsd: num(row['cost_usd']),
      durationMs: num(row['duration_ms']),
      transportRetries: num(row['transport_retries']),
      status: str(row['status']) as InvocationRecord['status'],
      ...(error !== undefined ? { error } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      createdAt: str(row['created_at']),
    };
  }

  private mapSession(row: RawRow): RunSessionRow {
    const fromSafePoint = optStr(row['from_safe_point']);
    const endedAt = optStr(row['ended_at']);
    const exitReason = optStr(row['exit_reason']);
    return {
      sessionId: str(row['session_id']),
      generation: num(row['generation']),
      pid: num(row['pid']),
      hostname: str(row['hostname']),
      command: str(row['command']) as SessionCommand,
      ...(fromSafePoint !== undefined ? { fromSafePoint } : {}),
      startedAt: str(row['started_at']),
      lastHeartbeatAt: str(row['last_heartbeat_at']),
      ...(endedAt !== undefined ? { endedAt } : {}),
      exitStatus: str(row['exit_status']) as SessionExitStatus,
      ...(exitReason !== undefined ? { exitReason } : {}),
      mergeWaitMs: num(row['merge_wait_ms'] ?? 0),
      rebaseRetries: num(row['rebase_retries'] ?? 0),
      discardedCandidates: num(row['discarded_candidates'] ?? 0),
    };
  }

  private mapSpan(row: RawRow): ActivitySpanRow {
    const sessionId = optStr(row['session_id']);
    const parentSpanId = optStr(row['parent_span_id']);
    const label = optStr(row['label']);
    const unitId = optStr(row['unit_id']);
    const taskId = optStr(row['task_id']);
    const invocationId = optStr(row['invocation_id']);
    const endedAt = optStr(row['ended_at']);
    const durationMs = optNum(row['duration_ms']);
    const metaRaw = optStr(row['meta_json']);
    return {
      spanId: str(row['span_id']),
      ...(sessionId !== undefined ? { sessionId } : {}),
      generation: num(row['generation']),
      ...(parentSpanId !== undefined ? { parentSpanId } : {}),
      stage: num(row['stage']),
      kind: str(row['kind']),
      ...(label !== undefined ? { label } : {}),
      ...(unitId !== undefined ? { unitId } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      ...(invocationId !== undefined ? { invocationId } : {}),
      status: str(row['status']) as SpanStatus,
      startedAt: str(row['started_at']),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(metaRaw !== undefined ? { meta: parseJson<Record<string, unknown>>(metaRaw) } : {}),
    };
  }
}
