/**
 * SQLite operational ledger backed by Node 24's built-in `node:sqlite`.
 *
 * Uses WAL mode with `synchronous = FULL` and strict generation fencing inside
 * `BEGIN IMMEDIATE` transactions so stale-generation workers can never mutate
 * state after a rewind.
 *
 * @module workspace/run-ledger
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  GateFindingSchema,
  PromotionReceiptSchema,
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
  type UnitCertificate,
} from '../spec/contracts.js';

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
  readonly createdAt: string;
}

export type InvocationLedgerRow = Readonly<Omit<InvocationRecord, 'stage'> & { stage: number; pending?: true }>;

export interface FlowSnapshotRow {
  readonly flowId: string;
  readonly generation: number;
  readonly snapshot: unknown;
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
  last_attempt_id TEXT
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
  waiver_reason TEXT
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
  created_at TEXT NOT NULL
);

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
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS flow_snapshots (
  flow_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

// Nullable columns deliberately leave pre-metering rows with unknown coverage.
// The covering index keeps budget checks away from large invocation detail/JSON rows.
const INVOCATION_METERING_MIGRATION = `
ALTER TABLE invocations ADD COLUMN requested_model TEXT;
ALTER TABLE invocations ADD COLUMN cache_write_tokens INTEGER;
ALTER TABLE invocations ADD COLUMN usage_status TEXT CHECK (usage_status IN ('complete', 'partial', 'unavailable'));
ALTER TABLE invocations ADD COLUMN usage_by_model_json TEXT;
ALTER TABLE invocations ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;
CREATE INDEX invocation_budget_usage ON invocations (input_tokens, output_tokens, usage_status);
PRAGMA user_version = 1;
`;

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

export class RunLedger {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly hasUsageStatus: boolean;
  private closed = false;
  private txDepth = 0;

  constructor(dbPath: string, options?: { readonly readOnly?: boolean }) {
    this.dbPath = dbPath;
    if (options?.readOnly) {
      this.db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.hasUsageStatus = Number(this.getPragma('user_version')) >= 1;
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
    if (Number(this.getPragma('user_version')) < 1) {
      this.withImmediateTx(undefined, () => {
        if (Number(this.getPragma('user_version')) < 1) this.db.exec(INVOCATION_METERING_MIGRATION);
      });
    }
    this.hasUsageStatus = true;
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
             SET status = 'integrated', integrated_commit = ?, generation = ?
             WHERE task_id = ?`,
          )
          .run(commitOid, parsed.generation, parsed.taskId);
      } else if (parsed.kind === 'unit-publish' && parsed.unitId) {
        this.db
          .prepare(
            `UPDATE tasks
             SET status = 'integrated', integrated_commit = ?, generation = ?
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
                   status, evidence_tree, evidence_json, waiver_reason
                 ) VALUES (?, 'audit-debt', ?, NULL, ?, 'open', NULL, NULL, NULL)
                 ON CONFLICT(obligation_id) DO NOTHING`,
              )
              .run(obId, `${debt.filePath ?? parsed.unitId}: ${debt.message}`, parsed.unitId);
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
    this.withImmediateTx(expectedGeneration, () => {
      this.db
        .prepare(
          `INSERT INTO tasks (
             task_id, unit_id, generation, owned_paths_json, depends_on_json,
             status, integrated_commit, authored_tree, last_attempt_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET
             unit_id = excluded.unit_id,
             generation = excluded.generation,
             owned_paths_json = excluded.owned_paths_json,
             depends_on_json = excluded.depends_on_json,
             status = excluded.status,
             integrated_commit = excluded.integrated_commit,
             authored_tree = excluded.authored_tree,
             last_attempt_id = excluded.last_attempt_id`,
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
        );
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
      this.db
        .prepare(
          `INSERT INTO obligations (
             obligation_id, kind, subject, owner_task_id, unit_id,
             status, evidence_tree, evidence_json, waiver_reason
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(obligation_id) DO UPDATE SET
             kind = excluded.kind,
             subject = excluded.subject,
             owner_task_id = excluded.owner_task_id,
             unit_id = excluded.unit_id,
             status = excluded.status,
             evidence_tree = excluded.evidence_tree,
             evidence_json = excluded.evidence_json,
             waiver_reason = excluded.waiver_reason`,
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
      const findings = input.findings.map((f) => GateFindingSchema.parse(f));
      this.db
        .prepare(
          `INSERT INTO gate_results (
             id, generation, scope_kind, scope_id, gate_name, tree_oid,
             passed, findings_json, evidence_json, deferred, deferral_reason, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      if (!pending) {
        this.db.prepare('DELETE FROM invocations WHERE id = ? AND generation = ? AND pending = 1')
          .run(input.id, input.generation);
      }
      const createdAt = input.createdAt ?? new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO invocations (
             id, generation, stage, role, task_id, unit_id, model, attempt,
             input_tokens, cached_tokens, output_tokens, cost_usd, duration_ms,
             transport_retries, status, error, created_at, requested_model,
             cache_write_tokens, usage_status, usage_by_model_json, pending
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          createdAt,
          input.requestedModel ?? null,
          input.cacheWriteTokens ?? null,
          input.usageStatus ?? null,
          input.usageByModel === undefined ? null : JSON.stringify(input.usageByModel),
          pending ? 1 : 0,
        );
    });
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
        .prepare('UPDATE run_meta SET generation = ?, active_commit = ?, updated_at = ? WHERE run_id = ?')
        .run(nextGeneration, newActiveCommit, now, meta.runId);

      // Abort any uncommitted pending intents from prior generations.
      this.db.prepare(`UPDATE intents SET state = 'aborted' WHERE state = 'pending'`).run();

      // Invalidate flow snapshots so the pipeline resumes cleanly at the rewind target.
      this.db.prepare('DELETE FROM flow_snapshots').run();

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
         SET generation = ?, status = 'pending', integrated_commit = NULL, authored_tree = NULL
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

      return nextGeneration;
    });
  }

  // ─── Inspection & Queries ─────────────────────────────────────────────────

  listSafePoints(): SafePointRecord[] {
    const rows = this.db
      .prepare('SELECT name, generation, kind, commit_oid, tree_oid, unit_certs_json, created_at FROM safe_points ORDER BY created_at ASC')
      .all() as RawRow[];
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
    const rows = this.db
      .prepare(
        `SELECT task_id, unit_id, generation, owned_paths_json, depends_on_json,
                status, integrated_commit, authored_tree, last_attempt_id
         FROM tasks ${where} ORDER BY task_id ASC`,
      )
      .all(...params) as RawRow[];
    return rows.map((row) => this.mapTask(row));
  }

  getTask(taskId: string): TaskRow | undefined {
    const row = this.db
      .prepare(
        `SELECT task_id, unit_id, generation, owned_paths_json, depends_on_json,
                status, integrated_commit, authored_tree, last_attempt_id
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
    const rows = this.db
      .prepare(
        `SELECT id, generation, scope_kind, scope_id, gate_name, tree_oid,
                passed, findings_json, evidence_json, deferred, deferral_reason, created_at
         FROM gate_results ${where} ORDER BY created_at ASC`,
      )
      .all(...params) as RawRow[];
    return rows.map((row) => this.mapGateResult(row));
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
      .prepare(
        'SELECT * FROM invocations ORDER BY created_at ASC',
      )
      .all() as RawRow[];
    return rows.map((row) => this.mapInvocation(row));
  }

  getTokenBudgetUsage(): { totalTokens: number; incompleteInvocations: number } {
    const filter = this.hasUsageStatus ? " FILTER (WHERE usage_status IS NOT 'complete')" : '';
    const row = this.db.prepare(`SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
      COUNT(*)${filter} AS incomplete_invocations FROM invocations`).get()!;
    return { totalTokens: num(row['total_tokens']), incompleteInvocations: num(row['incomplete_invocations']) };
  }

  getCostSummary(): CostSummary {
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

    for (const inv of this.listInvocations()) {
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
      const roleBucket = (byRole[inv.role] ??= empty());
      add(roleBucket, inv);
      const stageBucket = (byStage[inv.stage] ??= empty());
      add(stageBucket, inv);
    }

    return { ...total, costBasis: 'estimated', usageCoverage, byModel, byRole, byStage };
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
      createdAt: str(row['created_at']),
    };
  }

  private mapInvocation(row: RawRow): InvocationLedgerRow {
    const taskId = optStr(row['task_id']);
    const unitId = optStr(row['unit_id']);
    const error = optStr(row['error']);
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
      createdAt: str(row['created_at']),
    };
  }
}
