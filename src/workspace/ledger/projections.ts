import { stringifyStructuredFacts } from './structured-json.js';
/**
 * Publication commits, receipt lookup, recovery intents, and generation
 * rewind logic for `run.db`.
 *
 * @module workspace/ledger/projections
 */

import { isDeepStrictEqual } from 'node:util';
import { getSafePointRow, getTaskRow, getUnitRow, listUnitRows, readRunMetaRow, recordSafePointOp, recordUnitCertificateOp, upsertTaskOp, upsertUnitOp } from './entities.js';
import { HEAD_PIN_HOLDER, isObjectPinnedRow, recordUnitVersionOp, releaseGenerationObjectsOp, retainObjectsOp } from './objects.js';
import type { LedgerSql } from './sql.js';
import {
  PromotionReceiptSchema,
  UnitCertificateSchema,
  type ObligationWitness,
  type PromotionReceipt,
  type SafePointRecord,
  type UnitCertificate,
} from '../../spec/contracts.js';
import { RecoveryIntentSchema, parseJsonWithSchema } from '../ledger-schemas.js';
import { unitCertificateFromPublication } from '../git/receipts.js';
import {
  mapIntent,
  mapUnit,
  optStr,
  num,
  serializeObligationEvidence,
  str,
  type RawRow,
} from './mappers.js';
import { interruptExecutionOp } from './telemetry.js';
import type {
  BumpGenerationOptions,
  CommitPublicationInput,
  IntentRow,
  RecoveryIntent,
  RunMetaRow,
} from './types.js';

const INTENT_COLUMNS = `op_id, generation, kind, task_id, unit_id, expected_parent,
  candidate_tree, result_tree, receipt_json, commit_oid, created_at, committed_at`;

export function getIntentRow(db: LedgerSql, opId: string): IntentRow | undefined {
  const row = db.prepare(`SELECT ${INTENT_COLUMNS} FROM intents WHERE op_id = ?`).get(opId) as RawRow | undefined;
  return row ? mapIntent(row) : undefined;
}

export function getIntentByCommitRow(db: LedgerSql, commitOid: string): IntentRow | undefined {
  const row = db.prepare(`SELECT ${INTENT_COLUMNS} FROM intents WHERE commit_oid = ?`).get(commitOid) as RawRow | undefined;
  return row ? mapIntent(row) : undefined;
}

/** Publications strictly after `fromCommit` up to `toCommit`, oldest first, following recorded parents. */
export function listReceiptsSinceRows(
  db: LedgerSql,
  fromCommit: string,
  toCommit: string,
): Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> {
  const out: Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> = [];
  let current = toCommit;
  while (current !== fromCommit) {
    const intent = getIntentByCommitRow(db, current);
    if (!intent) {
      throw new UnrecordedPublicationError(current, `${fromCommit} is not on the recorded publication line of ${toCommit}`);
    }
    out.push({ commitOid: current, receipt: intent.receipt });
    current = intent.expectedParent;
  }
  return out.reverse();
}

export function getCommittedReceiptRows(
  db: LedgerSql,
  generation?: number,
): Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> {
  const rows = (
    generation !== undefined
      ? db
          .prepare(
            `SELECT commit_oid, receipt_json FROM intents
             WHERE generation = ? ORDER BY committed_at ASC, rowid ASC`,
          )
          .all(generation)
      : db
          .prepare(
            `SELECT commit_oid, receipt_json FROM intents
             ORDER BY committed_at ASC, rowid ASC`,
          )
          .all()
  ) as RawRow[];
  return rows.map((row) => ({
    commitOid: str(row['commit_oid']),
    receipt: parseJsonWithSchema(
      str(row['receipt_json']),
      PromotionReceiptSchema,
      `intents.receipt_json (${str(row['commit_oid'])})`,
    ),
  }));
}

function matchesRecordedReceipt(intent: IntentRow, receipt: PromotionReceipt): boolean {
  return isDeepStrictEqual(intent.receipt, receipt);
}

/**
 * Accept one publication: compare the head and dependency tips, then record the
 * receipt, unit versions, projections, head pin, and optional safe point together.
 */
export function commitPublicationOp(
  db: LedgerSql,
  meta: RunMetaRow,
  input: CommitPublicationInput,
): { readonly safePoint?: SafePointRecord } {
  const receipt = PromotionReceiptSchema.parse(input.receipt);
  const existing = getIntentRow(db, receipt.opId);
  if (existing) {
    if (existing.commitOid !== input.commitOid || !matchesRecordedReceipt(existing, receipt)) {
      throw new Error(`Publication ${receipt.opId} was already committed as ${existing.commitOid}`);
    }
    const safePoint = input.safePoint ? getSafePointRow(db, input.safePoint.name) : undefined;
    return safePoint?.commitOid === input.commitOid ? { safePoint } : {};
  }
  if (meta.activeCommit !== receipt.expectedParentCommit) {
    throw new CasConflictError('run head', receipt.expectedParentCommit, meta.activeCommit);
  }
  for (const [unitId, expected] of Object.entries(input.expectedUnitTips ?? {})) {
    const actual = getUnitRow(db, unitId)?.unitCommit;
    if (actual !== expected) throw new CasConflictError(`unit ${unitId}`, expected, actual);
  }
  if (input.safePoint && getSafePointRow(db, input.safePoint.name)) {
    throw new Error(`Safe point ${input.safePoint.name} is already recorded`);
  }
  for (const binding of input.unitVersions ?? []) recordUnitVersionOp(db, binding);
  applyPublication(db, meta, receipt, input.commitOid);
  if (!input.safePoint) return {};
  const safePoint: SafePointRecord = {
    name: input.safePoint.name,
    generation: meta.generation,
    kind: input.safePoint.kind,
    commitOid: input.commitOid,
    treeOid: receipt.resultTreeOid,
    unitCerts: listUnitRows(db).flatMap(unit => unit.cert ? [unit.cert] : []),
    createdAt: receipt.timestamp,
  };
  recordSafePointOp(db, meta.generation, safePoint);
  return { safePoint };
}

export function setHeadPinOp(db: LedgerSql, commitOid: string): void {
  retainObjectsOp(db, HEAD_PIN_HOLDER, [commitOid]);
}

export function getRecoveryRow(db: LedgerSql): RecoveryIntent | undefined {
  const row = db
    .prepare(`SELECT r.data_json FROM run_control c JOIN recovery_intents r ON r.id = c.active_recovery_id
      WHERE c.singleton = 1`)
    .get() as RawRow | undefined;
  return row
    ? parseJsonWithSchema(str(row['data_json']), RecoveryIntentSchema, 'recovery_intents.data_json')
    : undefined;
}

export function listRecoveryRows(db: LedgerSql, page?: import('./types.js').LedgerPage): RecoveryIntent[] {
  return db.prepare(`SELECT data_json FROM recovery_intents ORDER BY rowid ${page ? 'DESC LIMIT ? OFFSET ?' : 'ASC'}`)
    .all(...(page ? [page.limit, page.offset] : [])).map(row =>
    parseJsonWithSchema(str(row['data_json']), RecoveryIntentSchema, 'recovery_intents.data_json'));
}

export function listGenerationChangesOp(db: LedgerSql, page?: import('./types.js').LedgerPage): GenerationChange[] {
  return db.prepare(`SELECT * FROM generation_changes ORDER BY generation ${page ? 'DESC LIMIT ? OFFSET ?' : 'ASC'}`)
    .all(...(page ? [page.limit, page.offset] : [])).map(row => ({
    generation: num(row['generation']), previousGeneration: num(row['previous_generation']),
    sessionId: optStr(row['session_id']), recoveryId: optStr(row['recovery_id']), reason: optStr(row['reason']),
    targetCommit: str(row['target_commit']), recordedAt: str(row['recorded_at']),
  }));
}

export function reuseVerifiedSafePointOp(db: LedgerSql, generation: number, treeOid: string): void {
  const recovery = getRecoveryRow(db);
  if (recovery?.kind !== 'rewind' || recovery.target !== 'verified' || recovery.state !== 'done'
    || recovery.generation !== generation || recovery.targetSafePointId === undefined
    || recovery.treeOid !== treeOid) throw new LedgerFactError('Verification reuse requires an exact completed rewind to verified');
  if (!db.prepare('SELECT 1 FROM safe_points WHERE id = ? AND tree_oid = ? AND generation < ?')
    .get(recovery.targetSafePointId, treeOid, generation)) throw new LedgerFactError('Invalid source safe point for verification reuse');
  db.prepare(`INSERT INTO verification_reuses (generation, tree_oid, source_safe_point_id, recovery_id)
    VALUES (?, ?, ?, ?) ON CONFLICT(generation, tree_oid) DO NOTHING`)
    .run(generation, treeOid, recovery.targetSafePointId, recovery.id);
}

export function getVerificationSourceGenerationsOp(db: LedgerSql, generation: number, treeOid: string): number[] {
  return db.prepare(`WITH RECURSIVE sources(generation) AS (
      SELECT ? UNION ALL
      SELECT sp.generation FROM sources s JOIN verification_reuses r ON r.generation = s.generation
      JOIN safe_points sp ON sp.id = r.source_safe_point_id WHERE r.tree_oid = ? AND sp.generation < s.generation
    ) SELECT generation FROM sources ORDER BY generation`)
    .all(generation, treeOid).map(row => num(row['generation']));
}
export function beginRecoveryOp(
  db: LedgerSql,
  input: Omit<RecoveryIntent, 'state' | 'generation' | 'commitOid'>,
): RecoveryIntent {
  const existing = getRecoveryRow(db);
  if (existing && existing.state !== 'done') {
    if (existing.kind !== input.kind || existing.target !== input.target) {
      throw new Error(`Another recovery is already pending: ${existing.id}`);
    }
    return existing;
  }
  if (existing?.id === input.id && existing.state === 'done') return existing;
  const value: RecoveryIntent = { ...input, state: 'pending' };
  db.prepare('INSERT INTO recovery_intents (id, data_json) VALUES (?, ?)').run(
    input.id,
    stringifyStructuredFacts(value),
  );
  db.prepare('UPDATE run_control SET active_recovery_id = ? WHERE singleton = 1').run(input.id);
  return value;
}

export function fenceRecoveryOp(db: LedgerSql, meta: RunMetaRow, id: string): RecoveryIntent {
  const existing = getRecoveryRow(db);
  if (!existing || existing.id !== id) throw new Error(`Recovery intent not found: ${id}`);
  if (existing.state !== 'pending') return existing;
  const preservedStages = existing.kind === 'retry'
    ? ['stage0', 'stage1', 'stage2']
    : existing.target === 'init'
      ? ['stage0']
      : existing.target === 'plan'
        ? ['stage0', 'stage1']
        : existing.target === 'skeleton' || existing.target.startsWith('cut-')
          ? ['stage0', 'stage1', 'stage2']
          : existing.target === 'oracle' || existing.target === 'verified'
            ? ['stage0', 'stage1', 'stage2', 'stage3', 'stage4']
            : existing.target === 'final'
              ? ['stage0', 'stage1', 'stage2', 'stage3', 'stage4', 'stage5']
              : ['stage0', 'stage1', 'stage2'];
  const generation = bumpGenerationOp(db, meta, existing.oldTip, {
    preservedUnitCerts: existing.preservedUnitCerts,
    preservedTaskIds: new Set(existing.preservedTasks.map((t) => t.taskId)),
    preservedStages,
    retainedSafePointIds: existing.retainedSafePointIds,
  }, { recoveryId: existing.id, targetCommit: existing.targetCommit });
  const value: RecoveryIntent = { ...existing, state: 'fenced', generation };
  db.prepare('UPDATE recovery_intents SET data_json = ? WHERE id = ?').run(stringifyStructuredFacts(value), id);
  return value;
}

export function updateRecoveryOp(
  db: LedgerSql,
  id: string,
  patch: Pick<Partial<RecoveryIntent>, 'state' | 'commitOid' | 'retryObligationsCleaned'>,
): RecoveryIntent {
  const existing = getRecoveryRow(db);
  if (!existing || existing.id !== id) throw new Error(`Recovery intent not found: ${id}`);
  const value = { ...existing, ...patch };
  db.prepare('UPDATE recovery_intents SET data_json = ?1 WHERE id = ?2 AND data_json IS NOT ?1').run(stringifyStructuredFacts(value), id);
  return value;
}

function replayUnitPublishReceipt(
  db: LedgerSql,
  parsed: PromotionReceipt,
  commitOid: string,
  now: string,
): void {
  const unitId = parsed.unitId!;
  db.prepare(
    `UPDATE tasks
     SET status = 'integrated', integrated_commit = ?, generation = ?, wip_completed = 0,
         authored_tree = COALESCE(?, authored_tree)
     WHERE unit_id = ?`,
  ).run(commitOid, parsed.generation, parsed.unitMeta?.taskAuthoredTreeOid ?? parsed.candidateTreeOid ?? null, unitId);

  const metaInfo = parsed.unitMeta;
  const recoveredCert = unitCertificateFromPublication(parsed, commitOid);
  if (metaInfo && recoveredCert) {
    if (!getUnitRow(db, unitId) && metaInfo.targetPath !== undefined) {
      upsertUnitOp(db, parsed.generation, {
        unitId, targetPath: metaInfo.targetPath, packageName: metaInfo.packageName, status: recoveredCert.status,
      });
    }
    recordUnitCertificateOp(db, parsed.generation, recoveredCert);

    for (const debt of metaInfo.openAuditDebt ?? []) {
      const obId = `audit-debt:${unitId}:${debt.id}`;
      const targetPath = debt.filePath ?? metaInfo.targetPath;
      db.prepare(
        `INSERT INTO obligations (
           obligation_id, kind, subject, target_path, owner_task_id, unit_id,
           status, evidence_tree, evidence_json, waiver_reason, generation, updated_at
         ) VALUES (?, 'audit-debt', ?, ?, NULL, ?, 'open', NULL, NULL, NULL, ?, ?)
         ON CONFLICT(obligation_id) DO NOTHING`,
      ).run(obId, `[${debt.category}] ${targetPath ?? unitId}: ${debt.message}`, targetPath ?? null, unitId, parsed.generation, now);
    }
    dischargePublicationObligations(db, recoveredCert, metaInfo.obligationEffects ?? [], now);
  } else {
    db.prepare(`UPDATE units SET unit_commit = ?, generation = ? WHERE unit_id = ?`).run(
      commitOid,
      parsed.generation,
      unitId,
    );
  }
}

function dischargePublicationObligations(
  db: LedgerSql,
  cert: UnitCertificate,
  effects: NonNullable<NonNullable<PromotionReceipt['unitMeta']>['obligationEffects']>,
  timestamp: string,
): void {
  const update = db.prepare(`UPDATE obligations
    SET status = 'discharged', evidence_tree = ?, evidence_json = ?, waiver_reason = NULL, generation = ?, updated_at = ?
    WHERE obligation_id = ? AND kind = ? AND status = ?`);
  for (const effect of effects) {
    const { unitId, unitVersion, commitOid, treeOid, status, evidenceClass } = cert;
    const placeholder = effect.kind === 'skeleton-placeholder';
    const summary = effect.kind === 'audit-debt' ? `Superseded by Unit Gate audit (${status}) for unit "${unitId}"`
      : placeholder ? `Placeholder certified in unit "${unitId}@v${unitVersion}" (${status})`
        : `Unit "${unitId}@v${unitVersion}" reached ${status} (${evidenceClass})`;
    const witness: ObligationWitness = {
      kind: 'unit-certificate', unitId, unitVersion, certCommitOid: commitOid, treeOid, status, evidenceClass, summary,
      ...(placeholder && effect.originTask ? { provenance: `task:${effect.originTask}` } : {}),
    };
    if (update.run(treeOid, serializeObligationEvidence(summary, witness), cert.generation, timestamp,
      effect.id, effect.kind, placeholder ? 'discharged' : 'open').changes !== 1) {
      throw new LedgerFactError(`Publication cannot discharge unmatched obligation ${effect.id}`);
    }
  }
}

function replayApiEvolutionReceipt(
  db: LedgerSql,
  parsed: PromotionReceipt,
  commitOid: string,
): void {
  const unitId = parsed.unitId!;
  const metaInfo = parsed.unitMeta;
  const existingTargetRow = db
    .prepare(
      'SELECT unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json FROM units WHERE unit_id = ?',
    )
    .get(unitId) as RawRow | undefined;
  if (existingTargetRow) {
    const existingTarget = mapUnit(existingTargetRow);
    const nextVer = metaInfo?.unitVersion ?? Math.max(1, existingTarget.unitVersion + 1);
    if (existingTarget.cert) {
      const nextCert = UnitCertificateSchema.parse({
        ...existingTarget.cert,
        generation: parsed.generation,
        unitVersion: nextVer,
        commitOid,
        treeOid: parsed.resultTreeOid,
        ...(metaInfo ? { status: metaInfo.status, dependencyVersions: metaInfo.dependencyVersions } : {}),
        checks: [...existingTarget.cert.checks, ...parsed.gateEvidence.slice(0, metaInfo?.certificationGateCount)],
        certifiedAt: parsed.timestamp,
      });
      db.prepare(
        `UPDATE units
         SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
         WHERE unit_id = ?`,
      ).run(
        parsed.generation,
        nextCert.status,
        nextCert.unitVersion,
        commitOid,
        commitOid,
        parsed.resultTreeOid,
        stringifyStructuredFacts(nextCert),
        unitId,
      );
    } else {
      db.prepare(`UPDATE units SET generation = ?, unit_version = ?, unit_commit = ? WHERE unit_id = ?`).run(
        parsed.generation,
        nextVer,
        commitOid,
        unitId,
      );
    }
  } else if (metaInfo?.targetPath) {
    upsertUnitOp(db, parsed.generation, {
      unitId, targetPath: metaInfo.targetPath, packageName: metaInfo.packageName,
      status: metaInfo.status, unitVersion: metaInfo.unitVersion, unitCommit: commitOid,
    });
  }

  for (const dep of metaInfo?.upgradedDependents ?? []) {
    const depRow = db
      .prepare(
        'SELECT unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json FROM units WHERE unit_id = ?',
      )
      .get(dep.unitId) as RawRow | undefined;
    if (!depRow) continue;
    const mapped = mapUnit(depRow);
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
        [unitId]: commitOid,
      },
      prerequisiteContracts: {
        ...mapped.cert.prerequisiteContracts,
        [unitId]: parsed.resultTreeOid,
      },
      certifiedAt: parsed.timestamp,
    });
    db.prepare(
      `UPDATE units
       SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
       WHERE unit_id = ?`,
    ).run(
      parsed.generation,
      nextDepCert.status,
      nextDepCert.unitVersion,
      nextDepCert.commitOid,
      nextDepCert.commitOid,
      nextDepCert.treeOid,
      stringifyStructuredFacts(nextDepCert),
      dep.unitId,
    );
  }
}

function insertIntentRow(db: LedgerSql, parsed: PromotionReceipt, commitOid: string): void {
  db.prepare(
    `INSERT INTO intents (${INTENT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    parsed.opId,
    parsed.generation,
    parsed.kind,
    parsed.taskId ?? null,
    parsed.unitId ?? null,
    parsed.expectedParentCommit,
    parsed.candidateTreeOid ?? null,
    parsed.resultTreeOid,
    stringifyStructuredFacts(parsed),
    commitOid,
    parsed.timestamp,
    parsed.timestamp,
  );
}

function applyPublication(
  db: LedgerSql,
  meta: RunMetaRow,
  parsed: PromotionReceipt,
  commitOid: string,
): void {
  if (parsed.runId !== meta.runId || parsed.generation !== meta.generation) {
    throw new LedgerFactError(`Publication ${parsed.opId} does not match the active run and generation`);
  }
  const now = parsed.timestamp;
  insertIntentRow(db, parsed, commitOid);

  if (parsed.kind === 'task' && parsed.taskId) {
    const candidateTree = parsed.candidateTreeOid;
    if (parsed.taskBinding && parsed.unitId) {
      upsertTaskOp(db, parsed.generation, {
        ...parsed.taskBinding, taskId: parsed.taskId, unitId: parsed.unitId, status: 'integrated',
        integratedCommit: commitOid, authoredTree: candidateTree,
        lastAttemptId: getTaskRow(db, parsed.taskId)?.lastAttemptId,
      });
    } else {
      db.prepare(
        `UPDATE tasks
         SET status = 'integrated', integrated_commit = ?, generation = ?, wip_completed = 0,
             authored_tree = COALESCE(?, authored_tree)
         WHERE task_id = ?`,
      ).run(commitOid, parsed.generation, candidateTree ?? null, parsed.taskId);
    }
  } else if (parsed.kind === 'unit-publish' && parsed.unitId) {
    replayUnitPublishReceipt(db, parsed, commitOid, now);
  } else if (parsed.kind === 'api-evolution' && parsed.unitId) {
    replayApiEvolutionReceipt(db, parsed, commitOid);
  }

  db.prepare('UPDATE run_meta SET active_commit = ?, updated_at = ? WHERE run_id = ?').run(
    commitOid,
    now,
    meta.runId,
  );
  setHeadPinOp(db, commitOid);
}

export function bumpGenerationOp(
  db: LedgerSql,
  meta: RunMetaRow,
  newActiveCommit: string,
  options?: BumpGenerationOptions,
  cause?: { readonly reason: string } | { readonly recoveryId: string; readonly targetCommit: string },
): number {
  const nextGeneration = meta.generation + 1;
  const now = new Date().toISOString();
  if (!cause) throw new Error('Generation change requires a recorded cause');
  db.prepare(`INSERT INTO generation_changes
    (generation, previous_generation, session_id, recovery_id, reason, target_commit, recorded_at)
    VALUES (?, ?, (SELECT owner_session_id FROM run_control WHERE singleton = 1), ?, ?, ?, ?)`)
    .run(nextGeneration, meta.generation, 'recoveryId' in cause ? cause.recoveryId : null,
      'reason' in cause ? cause.reason : null, 'targetCommit' in cause ? cause.targetCommit : newActiveCommit, now);

  db.prepare(
    `UPDATE run_meta
     SET generation = ?,
         active_commit = ?,
         status = CASE WHEN status IN ('completed', 'failed', 'cancelled') THEN 'stopped' ELSE status END,
         updated_at = ?
     WHERE run_id = ?`,
  ).run(nextGeneration, newActiveCommit, now, meta.runId);

  if (!isObjectPinnedRow(db, newActiveCommit)) {
    throw new LedgerFactError(`Generation head ${newActiveCommit} is not a retained object`);
  }
  setHeadPinOp(db, newActiveCommit);
  releaseGenerationObjectsOp(db);
  db.prepare('DELETE FROM flow_snapshots').run();
  db.prepare('DELETE FROM unit_wip').run();
  const stages = ['stage0', 'stage1', 'stage2', 'stage3', 'stage4', 'stage5'];
  const lastPreservedStage = stages.findLastIndex(stage => options?.preservedStages?.includes(stage));
  db.prepare(`UPDATE run_control SET current_stage = ?,
    active_plan_id = CASE WHEN ? THEN active_plan_id ELSE NULL END,
    proposal_json = CASE WHEN ? THEN proposal_json ELSE NULL END WHERE singleton = 1`)
    .run(lastPreservedStage < 0 ? null : lastPreservedStage, Number(options?.preservedStages?.includes('stage2') ?? false),
      Number(options?.preservedStages?.includes('stage1') ?? false));

  const stageSafePoints = ['init', 'plan', 'skeleton', null, 'oracle', 'verified'];
  const preservedSafePoints = stageSafePoints.slice(0, lastPreservedStage + 1).filter(name => name !== null);
  const priorPoints = db.prepare('SELECT name FROM safe_points WHERE active_line = 1 AND current_record = 1').all();
  const retire = db.prepare('UPDATE safe_points SET active_line = 0 WHERE name = ? AND active_line = 1');
  for (const point of priorPoints) {
    const name = str(point['name']);
    if (!preservedSafePoints.includes(name) && !(name === 'final' && lastPreservedStage === 5)) retire.run(name);
  }
  if (options?.retainedSafePointIds !== undefined) {
    db.prepare('UPDATE safe_points SET active_line = 0 WHERE active_line = 1').run();
    const activate = db.prepare('UPDATE safe_points SET active_line = 1 WHERE rowid = ?');
    for (const id of options.retainedSafePointIds) {
      if (activate.run(id).changes !== 1) throw new Error(`Unknown retained safe-point receipt ${id}`);
    }
  }
  if (options?.preservedStages?.length) {
    db.prepare(
      'DELETE FROM stage_outputs WHERE NOT (' + options.preservedStages.map(() => 'stage_id LIKE ?').join(' OR ') + ')',
    ).run(...options.preservedStages.map((stage) => `${stage}-%`));
    db.prepare('UPDATE stage_outputs SET generation = ?').run(nextGeneration);
  } else {
    db.prepare('DELETE FROM stage_outputs').run();
  }

  const preservedUnits = new Map<string, UnitCertificate>();
  for (const cert of options?.preservedUnitCerts ?? []) {
    preservedUnits.set(cert.unitId, cert);
  }

  const allUnits = db.prepare('SELECT unit_id FROM units').all() as RawRow[];
  const resetUnitStmt = db.prepare(
    `UPDATE units
     SET generation = ?, status = 'pending', unit_version = 0, unit_commit = NULL, cert_commit = NULL, cert_tree = NULL, cert_json = NULL,
       execution_mode = NULL, execution_max_parallel_width = NULL, execution_zero_spine = 0
     WHERE unit_id = ?`,
  );
  const restoreUnitStmt = db.prepare(
    `UPDATE units
     SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
     WHERE unit_id = ?`,
  );
  for (const row of allUnits) {
    const unitId = str(row['unit_id']);
    const cert = preservedUnits.get(unitId);
    if (cert) {
      recordUnitVersionOp(db, { unitId, version: cert.unitVersion, commitOid: cert.commitOid });
      restoreUnitStmt.run(
        nextGeneration,
        cert.status,
        cert.unitVersion,
        cert.commitOid,
        cert.commitOid,
        cert.treeOid,
        stringifyStructuredFacts(cert),
        unitId,
      );
    } else {
      resetUnitStmt.run(nextGeneration, unitId);
    }
  }

  const allTasks = db.prepare('SELECT task_id, unit_id FROM tasks').all() as RawRow[];
  const resetTaskStmt = db.prepare(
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

  interruptExecutionOp(db, 'generation < ?', nextGeneration, now);

  return nextGeneration;
}
import { CasConflictError, LedgerFactError, UnrecordedPublicationError, type GenerationChange } from './types.js';

/** Walk back from the head to the most recent rewind publication or the run root; oldest first. */
export function listActiveLineReceiptRows(db: LedgerSql): {
  readonly receipts: Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }>;
  readonly rewoundSafePointCommit?: string;
} {
  const receipts: Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> = [];
  let current = readRunMetaRow(db)?.activeCommit;
  while (current) {
    const intent = getIntentByCommitRow(db, current);
    if (!intent) break;
    if (intent.receipt.kind === 'rewind') {
      return { receipts: receipts.reverse(), rewoundSafePointCommit: intent.receipt.prerequisiteReceipts[0] };
    }
    receipts.push({ commitOid: current, receipt: intent.receipt });
    current = intent.expectedParent;
  }
  return { receipts: receipts.reverse() };
}
