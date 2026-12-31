import type { DatabaseSync } from 'node:sqlite';
import {
  DomainError,
  type CheckResult,
  type GuidanceOrigin,
  type GuidanceRecord,
  type GuidanceScope,
  type Issue,
  type Revision,
  type Role,
  type Usage,
} from '../contracts.ts';
import {
  bodyRowSchema,
  idRowSchema,
  mapAttempt,
  mapCheckpoint,
  mapEvent,
  mapGuidance,
  mapRun,
  sourceManifestRowSchema,
  totalRowSchema,
  type AttemptKind,
  type AttemptRecord,
  type AttemptScope,
  type AttemptStatus,
  type CheckpointRecord,
  type CheckpointRepo,
  type EventKind,
  type EventRecord,
  type RunRecord,
  type RunStatus,
  type WorkStage,
} from './records.ts';
import * as sql from './sql.generated.ts';
import { atomic, write, type Statements, type Writer } from './transaction.ts';

export function getRun(db: Statements): RunRecord | undefined {
  const row = db.prepare(sql.READ_RUN).get();
  return row ? mapRun(row) : undefined;
}

export function getSourceManifest(db: Statements): string | null {
  const row = db.prepare('SELECT source_manifest FROM runs LIMIT 1').get();
  return row ? sourceManifestRowSchema.parse(row).source_manifest : null;
}

export function setSourceBinding(
  writer: Writer,
  input: { readonly fingerprint: string; readonly manifest: string | null },
): void {
  write(writer, db => {
    const existing = getRun(db);
    if (existing?.sourceFingerprint && existing.sourceFingerprint !== input.fingerprint) {
      throw new Error('Source identity changed');
    }
    db.prepare('UPDATE runs SET source_fingerprint = ?, source_manifest = ?, updated_at = ? WHERE id = ?')
      .run(input.fingerprint, input.manifest, Date.now(), writer.runId);
  });
}

export function setRunHead(writer: Writer, rev: Revision, status?: RunStatus): void {
  write(writer, db => writeRunHeadRow(db, writer.runId, rev, Date.now(), status));
}

export function setOracleHead(writer: Writer, rev: Revision): void {
  write(writer, db => writeOracleHeadRow(db, writer.runId, rev, Date.now()));
}

export function setOracleDigest(writer: Writer, oracleDigest: string | null): void {
  write(writer, db => {
    db.prepare('UPDATE runs SET oracle_digest = ?, updated_at = ? WHERE id = ?')
      .run(oracleDigest, Date.now(), writer.runId);
  });
}

function syncGlobalGuidanceByOrigin(writer: Writer, origin: 'config' | 'oracle', entries: readonly string[]): void {
  write(writer, db => {
    const desired = new Set(entries);
    const existing = listGuidance(db).filter(item => item.scope === 'global' && item.origin === origin);
    const byBody = new Map(existing.map(item => [item.body, item]));
    const now = Date.now();
    const updateActive = db.prepare('UPDATE guidance SET active = ? WHERE id = ?');
    for (const item of existing) {
      const wantActive = desired.has(item.body);
      if (item.active !== wantActive) updateActive.run(wantActive ? 1 : 0, item.id);
    }
    const insert = db.prepare(
      "INSERT INTO guidance(scope, target_id, body, active, origin, created_at) VALUES('global', NULL, ?, 1, ?, ?)",
    );
    for (const body of desired) {
      if (!byBody.has(body)) insert.run(body, origin, now);
    }
  });
}

export function syncConfigGuidance(writer: Writer, entries: readonly string[]): void {
  syncGlobalGuidanceByOrigin(writer, 'config', entries);
}

export function syncOracleGuidance(writer: Writer, entries: readonly string[]): void {
  syncGlobalGuidanceByOrigin(writer, 'oracle', entries);
}

export function addGuidance(
  db: DatabaseSync,
  input: { readonly scope: GuidanceScope; readonly targetId?: string | null; readonly body: string; readonly origin?: GuidanceOrigin },
): GuidanceRecord {
  const targetId = input.scope === 'global' ? null : (input.targetId ?? null);
  if (input.scope !== 'global' && !targetId) {
    throw new DomainError('bad_request', `Guidance with scope ${input.scope} requires a targetId`);
  }
  return atomic(db, () => {
    if (input.scope === 'unit' && targetId && !db.prepare('SELECT 1 FROM units WHERE id = ?').get(targetId)) {
      throw new DomainError('not_found', `Unknown unit for guidance: ${targetId}`);
    }
    if (input.scope === 'task' && targetId && !db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(targetId)) {
      throw new DomainError('not_found', `Unknown task for guidance: ${targetId}`);
    }
    const now = Date.now();
    const origin = input.origin ?? 'operator';
    const id = Number(
      db.prepare('INSERT INTO guidance(scope, target_id, body, active, origin, created_at) VALUES(?, ?, ?, 1, ?, ?)')
        .run(input.scope, targetId, input.body, origin, now).lastInsertRowid,
    );
    db.prepare("INSERT INTO events(kind, target, detail_json, created_at) VALUES('guidance', ?, ?, ?)")
      .run(targetId ?? 'global', JSON.stringify({ action: 'add', id, scope: input.scope, body: input.body }), now);
    return { id, scope: input.scope, targetId, body: input.body, active: true, origin, createdAt: now };
  });
}

export function setGuidanceActive(db: DatabaseSync, guidanceId: number, active: boolean): GuidanceRecord {
  return atomic(db, () => {
    const changed = db.prepare('UPDATE guidance SET active = ? WHERE id = ?').run(active ? 1 : 0, guidanceId).changes;
    if (!changed) throw new DomainError('not_found', `Unknown guidance id: ${guidanceId}`);
    const row = db.prepare('SELECT * FROM guidance WHERE id = ?').get(guidanceId);
    const mapped = mapGuidance(row);
    db.prepare("INSERT INTO events(kind, target, detail_json, created_at) VALUES('guidance', ?, ?, ?)")
      .run(mapped.targetId ?? 'global', JSON.stringify({ action: active ? 'enable' : 'disable', id: guidanceId }), Date.now());
    return mapped;
  });
}

export function listGuidance(db: Statements, activeOnly = false): GuidanceRecord[] {
  const rows = activeOnly
    ? db.prepare('SELECT * FROM guidance WHERE active = 1 ORDER BY id').all()
    : db.prepare(sql.READ_GUIDANCE).all();
  return rows.map(mapGuidance);
}

export function activeGuidanceFor(
  db: Statements,
  unitId?: string,
  taskId?: string,
  options?: { readonly excludeOracle?: boolean },
): string[] {
  return db.prepare(sql.READ_ACTIVE_GUIDANCE)
    .all(options?.excludeOracle ? 1 : 0, unitId ?? null, unitId ?? null, taskId ?? null, taskId ?? null)
    .map(raw => bodyRowSchema.parse(raw).body);
}

export function startAttempt(
  writer: Writer,
  input: {
    readonly unitId?: string | null;
    readonly taskId?: string | null;
    readonly scope?: AttemptScope;
    readonly kind: AttemptKind;
    readonly role?: Role | null;
    readonly model?: string | null;
    readonly promptHash?: string | null;
    readonly baseCommit?: string | null;
  },
): number {
  const scope: AttemptScope = input.scope
    ?? (input.unitId
      ? 'unit'
      : input.kind === 'plan' || input.kind === 'scaffold'
        ? 'setup'
        : 'finalization');
  return write(writer, db => Number(
    db.prepare(sql.INSERT_ATTEMPT).run(
      writer.session,
      input.unitId ?? null,
      input.taskId ?? null,
      scope,
      input.kind,
      input.role ?? null,
      input.model ?? null,
      input.promptHash ?? null,
      input.baseCommit ?? null,
      Date.now(),
    ).lastInsertRowid,
  ));
}

export function setAttemptModel(writer: Writer, attemptId: number, model: string, promptHash: string): void {
  write(writer, db => {
    db.prepare('UPDATE attempts SET model = ?, prompt_hash = ? WHERE id = ?').run(model, promptHash, attemptId);
  });
}

export function setAttemptCommit(writer: Writer, attemptId: number, commit: string): void {
  write(writer, db => {
    db.prepare('UPDATE attempts SET result_commit = ? WHERE id = ?').run(commit, attemptId);
  });
}

export function updateAttemptChecks(
  writer: Writer,
  attemptId: number,
  checks: readonly CheckResult[],
): void {
  write(writer, db => {
    db.prepare('UPDATE attempts SET checks_json = ? WHERE id = ?').run(
      checks.length ? JSON.stringify(checks) : null,
      attemptId,
    );
  });
}

export function finishAttempt(
  writer: Writer,
  attemptId: number,
  input: {
    readonly status: AttemptStatus;
    readonly resultCommit?: string | null;
    readonly summary?: string | null;
    readonly diagnostics?: string | null;
    readonly findings?: readonly Issue[];
    readonly checks?: readonly CheckResult[];
    readonly usage?: Usage;
    readonly durationMs?: number;
  },
): void {
  write(writer, db => {
    const now = Date.now();
    db.prepare(sql.FINISH_ATTEMPT).run(
      input.status,
      input.resultCommit ?? null,
      input.summary ?? null,
      input.diagnostics ?? null,
      input.findings?.length ? JSON.stringify(input.findings) : null,
      input.checks?.length ? JSON.stringify(input.checks) : null,
      input.usage?.input ?? null,
      input.usage?.output ?? null,
      input.usage?.cacheRead ?? null,
      input.usage?.cacheWrite ?? null,
      input.usage?.cost ?? null,
      input.durationMs ?? null,
      now,
      now,
      attemptId,
    );
  });
}

export function listAttempts(
  db: Statements,
  filter?: { readonly unitId?: string; readonly taskId?: string; readonly limit?: number },
): AttemptRecord[] {
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (filter?.unitId !== undefined) {
    conditions.push('unit_id = ?');
    params.push(filter.unitId);
  }
  if (filter?.taskId !== undefined) {
    conditions.push('task_id = ?');
    params.push(filter.taskId);
  }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  if (filter?.limit !== undefined) {
    const limit = Number.isFinite(filter.limit) ? Math.max(0, Math.trunc(filter.limit)) : 0;
    if (limit === 0) return [];
    return db.prepare(`SELECT * FROM attempts${where} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit)
      .reverse()
      .map(mapAttempt);
  }
  const query = where ? `SELECT * FROM attempts${where} ORDER BY id` : sql.READ_ATTEMPTS;
  return db.prepare(query).all(...params).map(mapAttempt);
}

export function totalTokensUsed(db: Statements): number {
  const row = db.prepare(
    'SELECT COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0) AS total FROM attempts',
  ).get();
  return totalRowSchema.parse(row).total;
}

function writeCheckpointRow(
  db: DatabaseSync,
  session: string,
  input: {
    readonly name: string;
    readonly stage: number;
    readonly revision: Revision;
    readonly unitId?: string | null;
    readonly repo?: CheckpointRepo;
  },
  now: number,
): CheckpointRecord {
  const repo: CheckpointRepo = input.repo ?? (input.stage === 1 ? 'oracle' : 'target');
  db.prepare(
    'INSERT OR REPLACE INTO checkpoints(name, stage, repo, commit_sha, tree_sha, unit_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
  ).run(input.name, input.stage, repo, input.revision.commit, input.revision.tree, input.unitId ?? null, now);
  db.prepare("INSERT INTO events(session_id, kind, target, to_commit, created_at) VALUES(?, 'checkpoint', ?, ?, ?)")
    .run(session, input.name, input.revision.commit, now);
  return {
    name: input.name,
    stage: input.stage,
    repo,
    commit: input.revision.commit,
    tree: input.revision.tree,
    unitId: input.unitId ?? null,
    createdAt: now,
  };
}

function writeRunHeadRow(
  db: DatabaseSync,
  runId: string,
  rev: Revision,
  now: number,
  status?: RunStatus,
): void {
  if (status) {
    db.prepare('UPDATE runs SET head_commit = ?, head_tree = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(rev.commit, rev.tree, status, now, runId);
  } else {
    db.prepare('UPDATE runs SET head_commit = ?, head_tree = ?, updated_at = ? WHERE id = ?')
      .run(rev.commit, rev.tree, now, runId);
  }
}

function writeOracleHeadRow(
  db: DatabaseSync,
  runId: string,
  rev: Revision,
  now: number,
): void {
  db.prepare('UPDATE runs SET oracle_head_commit = ?, oracle_head_tree = ?, updated_at = ? WHERE id = ?')
    .run(rev.commit, rev.tree, now, runId);
}

export function recordCheckpoint(
  writer: Writer,
  input: {
    readonly name: string;
    readonly stage: number;
    readonly revision: Revision;
    readonly unitId?: string | null;
    readonly repo?: CheckpointRepo;
  },
): CheckpointRecord {
  return write(writer, db => writeCheckpointRow(db, writer.session, input, Date.now()));
}

export function recordHeadAndCheckpoint(
  writer: Writer,
  input: {
    readonly name: string;
    readonly stage: number;
    readonly revision: Revision;
    readonly unitId?: string | null;
    readonly repo?: CheckpointRepo;
    readonly runStatus?: RunStatus;
  },
): CheckpointRecord {
  const checkpointRepo: CheckpointRepo = input.repo ?? (input.stage === 1 ? 'oracle' : 'target');
  return write(writer, db => {
    const now = Date.now();
    if (checkpointRepo === 'oracle') {
      writeOracleHeadRow(db, writer.runId, input.revision, now);
    } else {
      writeRunHeadRow(db, writer.runId, input.revision, now, input.runStatus);
    }
    return writeCheckpointRow(db, writer.session, { ...input, repo: checkpointRepo }, now);
  });
}

export function recordMergedUnitState(
  writer: Writer,
  input: {
    readonly unitId: string;
    readonly mergeAttemptId: number;
    readonly baseHead: Revision;
    readonly finalRev: Revision;
    readonly stage?: WorkStage;
    readonly checkpointName?: string;
    readonly checkpointStage?: number;
  },
): void {
  const stage: WorkStage = input.stage ?? 'migration';
  const repo: CheckpointRepo = stage === 'oracle' ? 'oracle' : 'target';
  const checkpointName = input.checkpointName ?? (stage === 'oracle' ? `oracle:unit:${input.unitId}` : `unit:${input.unitId}`);
  const checkpointStage = input.checkpointStage ?? (stage === 'oracle' ? 1 : 4);
  write(writer, db => {
    const now = Date.now();
    if (stage === 'oracle') {
      writeOracleHeadRow(db, writer.runId, input.finalRev, now);
    } else {
      writeRunHeadRow(db, writer.runId, input.finalRev, now, 'running');
    }
    writeCheckpointRow(
      db,
      writer.session,
      { name: checkpointName, stage: checkpointStage, repo, revision: input.finalRev, unitId: input.unitId },
      now,
    );
    const mergedCommit = input.finalRev.tree === input.baseHead.tree ? null : input.finalRev.commit;
    const unitResult = db.prepare(
      "UPDATE units SET status = 'done', merged_commit = ?, needs_reverify = 0, updated_at = ? WHERE id = ?",
    ).run(mergedCommit, now, input.unitId);
    if (!unitResult.changes) throw new Error(`Unknown unit: ${input.unitId}`);
    const attemptResult = db.prepare(
      "UPDATE attempts SET status = 'passed', result_commit = ?, summary = ?, duration_ms = MAX(0, ? - started_at), ended_at = ? WHERE id = ?",
    ).run(input.finalRev.commit, `Merged unit ${input.unitId}`, now, now, input.mergeAttemptId);
    if (!attemptResult.changes) throw new Error(`Unknown attempt: ${input.mergeAttemptId}`);
  });
}

export function applyRecoveryState(
  writer: Writer,
  options: {
    readonly resetUnits?: readonly string[];
    readonly deleteCheckpoints?: readonly string[];
    readonly clearAllPlanState?: boolean;
    readonly clearMigrationPlanState?: boolean;
    readonly head?: { readonly revision: Revision; readonly status?: RunStatus };
  },
): string[] {
  return write(writer, db => {
    const now = Date.now();
    const resetTaskIds: string[] = [];
    for (const unitId of options.resetUnits ?? []) {
      const taskIds = db.prepare('SELECT id FROM tasks WHERE unit_id = ? ORDER BY order_index, id')
        .all(unitId)
        .map(raw => idRowSchema.parse(raw).id);
      const result = db.prepare(
        "UPDATE units SET status = 'pending', base_commit = NULL, branch_commit = NULL, merged_commit = NULL, needs_reverify = 0, repair_attempts = 0, review_rounds = 0, updated_at = ? WHERE id = ?",
      ).run(now, unitId);
      if (!result.changes) throw new Error(`Unknown unit: ${unitId}`);
      db.prepare(
        "UPDATE tasks SET status = 'pending', base_commit = NULL, commit_sha = NULL, attempts = 0, updated_at = ? WHERE unit_id = ?",
      ).run(now, unitId);
      resetTaskIds.push(...taskIds);
    }
    for (const name of options.deleteCheckpoints ?? []) {
      db.prepare('DELETE FROM checkpoints WHERE name = ?').run(name);
    }
    if (options.clearAllPlanState) {
      db.prepare('DELETE FROM task_deps').run();
      db.prepare('DELETE FROM tasks').run();
      db.prepare('DELETE FROM unit_deps').run();
      db.prepare('DELETE FROM units').run();
      db.prepare("DELETE FROM guidance WHERE scope IN ('unit', 'task') OR origin = 'oracle'").run();
      db.prepare(
        "UPDATE runs SET architecture = NULL, oracle_architecture = NULL, oracle_digest = NULL, oracle_head_commit = NULL, oracle_head_tree = NULL, skipped_sources_json = '[]', updated_at = ? WHERE id = ?",
      ).run(now, writer.runId);
    } else if (options.clearMigrationPlanState) {
      db.prepare("DELETE FROM units WHERE stage = 'migration'").run();
      db.prepare("DELETE FROM guidance WHERE scope = 'unit' AND target_id NOT IN (SELECT id FROM units)").run();
      db.prepare("DELETE FROM guidance WHERE scope = 'task' AND target_id NOT IN (SELECT id FROM tasks)").run();
      db.prepare("UPDATE runs SET architecture = NULL, skipped_sources_json = '[]', updated_at = ? WHERE id = ?")
        .run(now, writer.runId);
    }
    if (options.head) {
      writeRunHeadRow(db, writer.runId, options.head.revision, now, options.head.status);
    }
    return resetTaskIds;
  });
}

export function getCheckpoint(db: Statements, name: string): CheckpointRecord | undefined {
  const row = db.prepare('SELECT * FROM checkpoints WHERE name = ?').get(name);
  return row ? mapCheckpoint(row) : undefined;
}

export function listCheckpoints(db: Statements): CheckpointRecord[] {
  return db.prepare(sql.READ_CHECKPOINTS).all().map(mapCheckpoint);
}

export function latestCheckpoint(db: Statements): CheckpointRecord | undefined {
  const row = db.prepare('SELECT * FROM checkpoints ORDER BY created_at DESC, stage DESC LIMIT 1').get();
  return row ? mapCheckpoint(row) : undefined;
}

export function recordEvent(
  db: DatabaseSync,
  input: {
    readonly sessionId?: string | null;
    readonly kind: EventKind;
    readonly target?: string | null;
    readonly fromCommit?: string | null;
    readonly toCommit?: string | null;
    readonly archiveRef?: string | null;
    readonly detail?: unknown;
  },
): number {
  return atomic(db, () => Number(
    db.prepare(
      'INSERT INTO events(session_id, kind, target, from_commit, to_commit, archive_ref, detail_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      input.sessionId ?? null,
      input.kind,
      input.target ?? null,
      input.fromCommit ?? null,
      input.toCommit ?? null,
      input.archiveRef ?? null,
      input.detail === undefined ? null : JSON.stringify(input.detail),
      Date.now(),
    ).lastInsertRowid,
  ));
}

export function listEvents(db: Statements): EventRecord[] {
  return db.prepare(sql.READ_EVENTS).all().map(mapEvent);
}
