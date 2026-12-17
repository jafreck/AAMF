/**
 * Intent projections, receipt replay, recovery intents, promotion cuts,
 * and generation rewind logic for `run.db`.
 *
 * @module workspace/ledger/projections
 */

import type { DatabaseSync } from 'node:sqlite';
import {
  PromotionReceiptSchema,
  UnitCertificateSchema,
  type ObligationWitness,
  type PromotionReceipt,
  type UnitCertificate,
} from '../../spec/contracts.js';
import { RecoveryIntentSchema, parseJsonWithSchema } from '../ledger-schemas.js';
import {
  mapIntent,
  mapPromotionCut,
  mapUnit,
  optStr,
  serializeObligationEvidence,
  str,
  type RawRow,
} from './mappers.js';
import { interruptSpansOp } from './telemetry.js';
import type {
  BumpGenerationOptions,
  CommitIntentInput,
  IntentRow,
  PendingIntentInput,
  PromotionCut,
  RecoveryIntent,
  RunMetaRow,
} from './types.js';

export function getIntentRow(db: DatabaseSync, opId: string): IntentRow | undefined {
  const row = db
    .prepare(
      `SELECT op_id, generation, kind, task_id, unit_id, expected_parent,
              candidate_tree, result_tree, receipt_json, state, commit_oid, created_at, committed_at
       FROM intents WHERE op_id = ?`,
    )
    .get(opId) as RawRow | undefined;
  return row ? mapIntent(row) : undefined;
}

export function getPendingIntentRows(db: DatabaseSync): IntentRow[] {
  const rows = db
    .prepare(
      `SELECT op_id, generation, kind, task_id, unit_id, expected_parent,
              candidate_tree, result_tree, receipt_json, state, commit_oid,
              created_at, committed_at
       FROM intents WHERE state = 'pending' ORDER BY created_at ASC`,
    )
    .all() as RawRow[];
  return rows.map((row) => mapIntent(row));
}

export function getCommittedReceiptRows(
  db: DatabaseSync,
  generation?: number,
): Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> {
  const rows = (
    generation !== undefined
      ? db
          .prepare(
            `SELECT commit_oid, receipt_json FROM intents
             WHERE state = 'committed' AND generation = ? ORDER BY committed_at ASC, rowid ASC`,
          )
          .all(generation)
      : db
          .prepare(
            `SELECT commit_oid, receipt_json FROM intents
             WHERE state = 'committed' ORDER BY committed_at ASC, rowid ASC`,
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

export function recordPendingIntentOp(
  db: DatabaseSync,
  expectedGeneration: number,
  input: PendingIntentInput,
): void {
  const receipt = PromotionReceiptSchema.parse(input.receipt);
  const existing = getIntentRow(db, input.opId);
  if (
    existing
    && (existing.state === 'committed'
      || existing.generation !== expectedGeneration
      || existing.kind !== input.kind
      || existing.taskId !== input.taskId
      || existing.unitId !== input.unitId)
  ) {
    throw new Error(`Intent ${input.opId} already exists (${existing.state}) with a different identity`);
  }
  const createdAt = existing?.createdAt ?? input.createdAt ?? new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO intents (
         op_id, generation, kind, task_id, unit_id, expected_parent,
         candidate_tree, result_tree, receipt_json, state, commit_oid,
         created_at, committed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)
      ON CONFLICT(op_id) DO UPDATE SET
        generation = excluded.generation, kind = excluded.kind, task_id = excluded.task_id, unit_id = excluded.unit_id,
        expected_parent = excluded.expected_parent, candidate_tree = excluded.candidate_tree, result_tree = excluded.result_tree,
        receipt_json = excluded.receipt_json, state = 'pending', commit_oid = NULL, created_at = excluded.created_at, committed_at = NULL
      WHERE intents.state IN ('aborted', 'pending')`,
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
  if (result.changes === 0) throw new Error(`Intent ${input.opId} could not be reopened`);
}

export function commitIntentOp(db: DatabaseSync, meta: RunMetaRow, input: CommitIntentInput): void {
  const committedAt = input.committedAt ?? new Date().toISOString();
  const existing = db
    .prepare('SELECT op_id, state, commit_oid FROM intents WHERE op_id = ?')
    .get(input.opId) as RawRow | undefined;

  if (!existing) {
    if (!input.receipt) {
      throw new Error(`Cannot commit unknown intent ${input.opId} without receipt`);
    }
    const parsed = PromotionReceiptSchema.parse(input.receipt);
    db.prepare(
      `INSERT INTO intents (
         op_id, generation, kind, task_id, unit_id, expected_parent,
         candidate_tree, result_tree, receipt_json, state, commit_oid,
         created_at, committed_at
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 'committed', ?, ?, ?)`,
    ).run(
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
      db.prepare(
        `UPDATE intents
         SET state = 'committed', commit_oid = ?, committed_at = ?
         WHERE op_id = ?`,
      ).run(input.commitOid, committedAt, input.opId);
    }
  }

  const nextActive = input.activeCommit ?? input.commitOid;
  db.prepare('UPDATE run_meta SET active_commit = ?, updated_at = ? WHERE run_id = ?').run(
    nextActive,
    committedAt,
    meta.runId,
  );

  input.project?.();
}

export function abortIntentOp(db: DatabaseSync, opId: string): void {
  db.prepare(`UPDATE intents SET state = 'aborted' WHERE op_id = ? AND state = 'pending'`).run(opId);
}

export function getRecoveryRow(db: DatabaseSync): RecoveryIntent | undefined {
  const row = db
    .prepare('SELECT data_json FROM recovery_intents WHERE id = ?')
    .get('active') as RawRow | undefined;
  return row
    ? parseJsonWithSchema(str(row['data_json']), RecoveryIntentSchema, 'recovery_intents.data_json')
    : undefined;
}

export function beginRecoveryOp(
  db: DatabaseSync,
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
  db.prepare('INSERT OR REPLACE INTO recovery_intents (id, data_json) VALUES (?, ?)').run(
    'active',
    JSON.stringify(value),
  );
  return value;
}

export function fenceRecoveryOp(db: DatabaseSync, meta: RunMetaRow, id: string): RecoveryIntent {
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
  });
  const value: RecoveryIntent = { ...existing, state: 'fenced', generation };
  db.prepare('UPDATE recovery_intents SET data_json = ? WHERE id = ?').run(JSON.stringify(value), 'active');
  return value;
}

export function updateRecoveryOp(
  db: DatabaseSync,
  id: string,
  patch: Pick<Partial<RecoveryIntent>, 'state' | 'commitOid' | 'retryObligationsCleaned'>,
): RecoveryIntent {
  const existing = getRecoveryRow(db);
  if (!existing || existing.id !== id) throw new Error(`Recovery intent not found: ${id}`);
  const value = { ...existing, ...patch };
  db.prepare('UPDATE recovery_intents SET data_json = ? WHERE id = ?').run(JSON.stringify(value), 'active');
  return value;
}

export function reservePromotionCutOp(
  db: DatabaseSync,
  expectedGeneration: number,
  opId: string,
  name: string,
  unitCerts: readonly UnitCertificate[],
): PromotionCut {
  const existing = db
    .prepare('SELECT op_id, generation, name, certs_json, state FROM promotion_cuts WHERE op_id = ?')
    .get(opId) as RawRow | undefined;
  if (existing) return mapPromotionCut(existing);
  const reserved = db
    .prepare('SELECT name FROM promotion_cuts WHERE name = ? UNION SELECT name FROM safe_points WHERE name = ?')
    .get(name, name);
  if (reserved) throw new Error(`Safe cut is already reserved: ${name}`);
  db.prepare(`INSERT INTO promotion_cuts (op_id, generation, name, certs_json, state) VALUES (?, ?, ?, ?, 'pending')`)
    .run(opId, expectedGeneration, name, JSON.stringify(unitCerts));
  return { opId, generation: expectedGeneration, name, unitCerts, state: 'pending' };
}

export function listPromotionCutRows(db: DatabaseSync, generation: number): PromotionCut[] {
  const rows = db
    .prepare('SELECT op_id, generation, name, certs_json, state FROM promotion_cuts WHERE generation = ? ORDER BY rowid')
    .all(generation) as RawRow[];
  return rows.map((row) => mapPromotionCut(row));
}

export function finishPromotionCutOp(db: DatabaseSync, opId: string): void {
  db.prepare(`UPDATE promotion_cuts SET state = 'done' WHERE op_id = ?`).run(opId);
}

export function discardPromotionCutOp(db: DatabaseSync, opId: string): void {
  db.prepare(`DELETE FROM promotion_cuts WHERE op_id = ? AND state = 'pending'`).run(opId);
}

function replayUnitPublishReceipt(
  db: DatabaseSync,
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
  ).run(commitOid, parsed.generation, getIntentRow(db, parsed.opId)?.candidateTree ?? parsed.resultTreeOid, unitId);

  const metaInfo = parsed.unitMeta;
  if (metaInfo) {
    const recoveredCert: UnitCertificate = UnitCertificateSchema.parse({
      unitId,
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
    const res = db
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
        unitId,
      );
    if (res.changes === 0) {
      db.prepare(
        `INSERT INTO units (unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        unitId,
        parsed.generation,
        unitId,
        recoveredCert.status,
        recoveredCert.unitVersion,
        commitOid,
        commitOid,
        parsed.resultTreeOid,
        JSON.stringify(recoveredCert),
      );
    }

    for (const debt of metaInfo.openAuditDebt ?? []) {
      const obId = `audit-debt:${unitId}:${debt.id}`;
      db.prepare(
        `INSERT INTO obligations (
           obligation_id, kind, subject, owner_task_id, unit_id,
           status, evidence_tree, evidence_json, waiver_reason, generation, updated_at
         ) VALUES (?, 'audit-debt', ?, NULL, ?, 'open', NULL, NULL, NULL, ?, ?)
         ON CONFLICT(obligation_id) DO NOTHING`,
      ).run(obId, `[${debt.category}] ${debt.filePath ?? unitId}: ${debt.message}`, unitId, parsed.generation, now);
    }
  } else {
    db.prepare(`UPDATE units SET unit_commit = ?, generation = ? WHERE unit_id = ?`).run(
      commitOid,
      parsed.generation,
      unitId,
    );
  }
  const supersedeSummary = `Superseded by Unit Gate audit (${parsed.unitMeta?.status ?? 'certified'}) for unit "${unitId}"`;
  const supersedeWitness: ObligationWitness = {
    kind: 'unit-certificate',
    treeOid: parsed.resultTreeOid,
    unitId,
    unitVersion: parsed.unitMeta?.unitVersion ?? 1,
    certCommitOid: commitOid,
    ...(parsed.unitMeta?.evidenceClass ? { evidenceClass: parsed.unitMeta.evidenceClass } : {}),
    ...(parsed.unitMeta?.status ? { status: parsed.unitMeta.status } : {}),
    summary: supersedeSummary,
  };
  const taskDebtPrefix = `audit-debt:${unitId}:task:`;
  db.prepare(
    `UPDATE obligations SET status = 'discharged', evidence_tree = ?, evidence_json = ?, generation = ?, updated_at = ?
     WHERE unit_id = ? AND kind = 'audit-debt' AND status = 'open' AND substr(obligation_id, 1, ?) = ?`,
  ).run(
    parsed.resultTreeOid,
    serializeObligationEvidence(supersedeSummary, supersedeWitness),
    parsed.generation,
    now,
    unitId,
    taskDebtPrefix.length,
    taskDebtPrefix,
  );
}

function replayApiEvolutionReceipt(
  db: DatabaseSync,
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
        checks: [...existingTarget.cert.checks, ...parsed.gateEvidence],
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
        JSON.stringify(nextCert),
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
      JSON.stringify(nextDepCert),
      dep.unitId,
    );
  }
}

export function replayCommittedReceiptOp(
  db: DatabaseSync,
  meta: RunMetaRow,
  receipt: PromotionReceipt,
  commitOid: string,
): void {
  const parsed = PromotionReceiptSchema.parse(receipt);
  const now = new Date().toISOString();
  const existing = db
    .prepare('SELECT op_id, state FROM intents WHERE op_id = ?')
    .get(parsed.opId) as RawRow | undefined;

  if (existing) {
    db.prepare(
      `UPDATE intents
       SET state = 'committed', commit_oid = ?, committed_at = COALESCE(committed_at, ?)
       WHERE op_id = ?`,
    ).run(commitOid, now, parsed.opId);
  } else {
    db.prepare(
      `INSERT INTO intents (
         op_id, generation, kind, task_id, unit_id, expected_parent,
         candidate_tree, result_tree, receipt_json, state, commit_oid,
         created_at, committed_at
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 'committed', ?, ?, ?)`,
    ).run(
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
    db.prepare(
      `UPDATE tasks
       SET status = 'integrated', integrated_commit = ?, generation = ?, wip_completed = 0,
           authored_tree = COALESCE(?, authored_tree)
       WHERE task_id = ?`,
    ).run(commitOid, parsed.generation, getIntentRow(db, parsed.opId)?.candidateTree ?? null, parsed.taskId);
  } else if (parsed.kind === 'unit-publish' && parsed.unitId) {
    replayUnitPublishReceipt(db, parsed, commitOid, now);
  } else if (parsed.kind === 'api-evolution' && parsed.unitId) {
    replayApiEvolutionReceipt(db, parsed, commitOid);
  }

  const nextGeneration = Math.max(meta.generation, parsed.generation);
  db.prepare('UPDATE run_meta SET generation = ?, active_commit = ?, updated_at = ? WHERE run_id = ?').run(
    nextGeneration,
    commitOid,
    now,
    meta.runId,
  );
}

export function bumpGenerationOp(
  db: DatabaseSync,
  meta: RunMetaRow,
  newActiveCommit: string,
  options?: BumpGenerationOptions,
): number {
  const nextGeneration = meta.generation + 1;
  const now = new Date().toISOString();

  db.prepare(
    `UPDATE run_meta
     SET generation = ?,
         active_commit = ?,
         status = CASE WHEN status IN ('completed', 'failed', 'cancelled') THEN 'stopped' ELSE status END,
         updated_at = ?
     WHERE run_id = ?`,
  ).run(nextGeneration, newActiveCommit, now, meta.runId);

  db.prepare(`UPDATE intents SET state = 'aborted' WHERE state = 'pending'`).run();
  db.prepare('DELETE FROM flow_snapshots').run();
  db.prepare('DELETE FROM stage4_pending_handoffs').run();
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
     SET generation = ?, status = 'pending', unit_version = 0, unit_commit = NULL, cert_commit = NULL, cert_tree = NULL, cert_json = NULL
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

  interruptSpansOp(db, 'generation < ?', nextGeneration, now);

  return nextGeneration;
}
