/**
 * Obligation Ledger managing Stage 0 and Stage 2 migration obligations through
 * discharge, explicit unverified marking, operator-only waiver, and closure.
 * @module verification/obligation-ledger
 */

import {
  ObligationWitnessSchema,
  type ObligationKind,
  type ObligationRecord,
  type ObligationStatus,
  type ObligationWitness,
  type UnitCertificate,
} from '../spec/contracts.js';
import type { OperatorWaiver } from '../spec/schema.js';

export interface SeedObligationInput {
  readonly id: string;
  readonly kind: ObligationKind;
  readonly subject: string;
  readonly ownerTaskId?: string;
  readonly unitId?: string;
}

export interface PlaceholderObligationInput {
  readonly id: string;
  readonly subject: string;
  readonly ownerTaskId?: string;
  readonly unitId?: string;
}

export interface ObligationFilter {
  readonly status?: ObligationStatus;
  readonly kind?: ObligationKind;
  readonly unitId?: string;
  readonly ownerTaskId?: string;
}

export interface ClosureReport {
  readonly total: number;
  readonly discharged: number;
  readonly waived: number;
  readonly unverified: number;
  readonly open: number;
  readonly closed: boolean;
  readonly openIds: readonly string[];
  readonly unverifiedIds: readonly string[];
  /** Discharged records without evidence or with evidence outside the requested tree/certificate scope. */
  readonly mismatchedTreeIds: readonly string[];
}

export interface ObligationLedgerOptions {
  readonly waivers?: readonly OperatorWaiver[];
  readonly initialRecords?: readonly ObligationRecord[];
}

export interface ObligationStore {
  get(id: string): ObligationRecord | undefined;
  list(filter?: ObligationFilter): ObligationRecord[];
  edit<T>(generation: number, mutate: (draft: ObligationLedger) => T): T;
}

export type UnitEvidenceTrees = ReadonlyMap<string, string> | readonly UnitCertificate[];

function unitEvidenceMap(value: UnitEvidenceTrees | undefined): ReadonlyMap<string, string> | undefined {
  if (!value) return undefined;
  return 'get' in value ? value : new Map(value.map((cert) => [cert.unitId, cert.treeOid]));
}

function historicalUnitEvidenceMap(value: UnitEvidenceTrees | undefined): ReadonlyMap<string, string> | undefined {
  if (!value) return undefined;
  return 'get' in value ? value : new Map(value.map((cert) => [cert.treeOid, cert.unitId]));
}

function taskDeferredAuditUnit(record: ObligationRecord): string | undefined {
  if (record.kind !== 'audit-debt') return undefined;
  if (record.unitId && record.id.startsWith(`audit-debt:${record.unitId}:task:`)) return record.unitId;
  return /^audit-debt:([^:]+):task:[^:]+:.+$/.exec(record.id)?.[1];
}

/** Shared closure calculation for ledger-backed and report-only obligation records; certificate trees authorize unit-scoped source and task-debt retirement. */
export function computeObligationClosure(
  records: readonly ObligationRecord[],
  expectedTreeOid?: string,
  unitEvidenceTrees?: UnitEvidenceTrees,
  historicalUnitEvidence?: UnitEvidenceTrees,
): ClosureReport {
  const unitTrees = unitEvidenceMap(unitEvidenceTrees);
  const historicalUnits = historicalUnitEvidenceMap(historicalUnitEvidence);
  let discharged = 0, waived = 0, unverified = 0, open = 0;
  const openIds: string[] = [];
  const unverifiedIds: string[] = [];
  const mismatchedTreeIds: string[] = [];
  for (const rec of records) {
    if (rec.kind === 'stage4-source-parity' && rec.status !== 'open'
      && (rec.status !== 'discharged' || rec.witness?.kind !== 'auditor-verdict'
        || rec.witness.verdict !== 'confirmed-fixed' || rec.witness.sourceParity?.obligationId !== rec.id
        || !rec.witness.sourceParity.checkedPaths.includes(rec.subject))) {
      open++;
      openIds.push(rec.id);
      continue;
    }
    if (rec.status === 'discharged') {
      discharged++;
      const isUnitScopedArtifact = rec.kind === 'source-file' || rec.kind === 'skeleton-placeholder';
      const unitEvidence = isUnitScopedArtifact && unitTrees
        ? rec.unitId !== undefined ? unitTrees.get(rec.unitId)
          : [...unitTrees.values()].find((tree) => tree === rec.evidenceTreeOid)
        : undefined;
      const historicalUnit = rec.evidenceTreeOid ? historicalUnits?.get(rec.evidenceTreeOid) : undefined;
      const recertifiedUnit = isUnitScopedArtifact && historicalUnit && unitTrees?.has(historicalUnit)
        && (rec.unitId === undefined || rec.unitId === historicalUnit);
      const retiredUnit = taskDeferredAuditUnit(rec);
      const retiredAtUnitCertificate = retiredUnit !== undefined && rec.evidenceTreeOid !== undefined
        && unitTrees?.get(retiredUnit) === rec.evidenceTreeOid;
      const witnessTreeMismatch = rec.witness !== undefined && rec.witness.treeOid !== rec.evidenceTreeOid;
      if (!rec.evidenceTreeOid || witnessTreeMismatch || (expectedTreeOid !== undefined && rec.evidenceTreeOid !== expectedTreeOid
        && rec.evidenceTreeOid !== unitEvidence && !recertifiedUnit && !retiredAtUnitCertificate)) mismatchedTreeIds.push(rec.id);
    } else if (rec.status === 'waived') waived++;
    else if (rec.status === 'unverified') {
      unverified++;
      unverifiedIds.push(rec.id);
    } else {
      open++;
      openIds.push(rec.id);
    }
  }
  return { total: records.length, discharged, waived, unverified, open, closed: open === 0 && mismatchedTreeIds.length === 0, openIds, unverifiedIds, mismatchedTreeIds };
}

export interface ObligationWaiverTarget {
  readonly id: string;
  readonly kind: ObligationKind;
  readonly subject: string;
  readonly unitId?: string;
  readonly findingId?: string;
  readonly findingCategory?: string;
}

function extractAuditDebtFindingInfo(
  target: Pick<ObligationWaiverTarget, 'id' | 'kind' | 'subject' | 'unitId' | 'findingId' | 'findingCategory'>,
): { readonly findingId?: string; readonly findingCategory?: string } {
  let findingId = target.findingId?.trim() || undefined;
  if (!findingId && target.kind === 'audit-debt') {
    const unitPrefix = target.unitId ? `audit-debt:${target.unitId}:` : undefined;
    if (unitPrefix && target.id.startsWith(unitPrefix)) {
      const rest = target.id.slice(unitPrefix.length);
      findingId = rest.startsWith('task:') ? rest.replace(/^task:[^:]+:/, '') : rest;
    } else if (target.id.startsWith('audit-debt:')) {
      findingId = target.id.slice('audit-debt:'.length);
    }
  }
  let findingCategory = target.findingCategory?.trim() || undefined;
  if (!findingCategory && target.kind === 'audit-debt') {
    const subjectCategory = /^\[([^\]\s]+)\]/.exec(target.subject.trim())?.[1];
    if (subjectCategory) {
      findingCategory = subjectCategory;
    } else if (findingId && findingId.includes(':')) {
      findingCategory = findingId.slice(0, findingId.indexOf(':'));
    }
  }
  return {
    ...(findingId ? { findingId } : {}),
    ...(findingCategory ? { findingCategory } : {}),
  };
}

/**
 * Shared authoritative waiver-scope matcher used by both unit certification
 * (`determineUnitCertificationStatus` / `getStructuralBlockingAuditFindings`)
 * and `ObligationLedger` settlement so audit waivers behave identically across
 * Stage 3 and Stage 4.
 */
export function matchesObligationWaiverScope(
  waiver: OperatorWaiver,
  target: ObligationWaiverTarget,
): boolean {
  if (target.kind === 'stage4-source-parity' || target.findingId?.startsWith('stage4-parity:')) return false;
  const s = waiver.scope.trim();
  if (
    s === '*'
    || s === target.id
    || s === target.subject
    || s === `${target.kind}:${target.subject}`
    || s === `${target.kind}:${target.id}`
    || (target.unitId !== undefined && s === `${target.kind}:${target.unitId}`)
    || s === `${target.kind}:*`
  ) {
    return true;
  }
  if (target.kind === 'audit-debt') {
    const { findingId, findingCategory } = extractAuditDebtFindingInfo(target);
    if (
      findingId !== undefined
      && (
        s === findingId
        || s === `audit-debt:${findingId}`
        || (target.unitId !== undefined && s === `audit-debt:${target.unitId}:${findingId}`)
      )
    ) {
      return true;
    }
    if (
      findingCategory !== undefined
      && (
        s === findingCategory
        || s === `audit-debt:${findingCategory}`
        || (target.unitId !== undefined && s === `audit-debt:${target.unitId}:${findingCategory}`)
      )
    ) {
      return true;
    }
  }
  return false;
}

export function findMatchingObligationWaiver(
  waivers: readonly OperatorWaiver[] | undefined,
  target: ObligationWaiverTarget,
): OperatorWaiver | undefined {
  return waivers?.find((w) => matchesObligationWaiverScope(w, target));
}

/** Audit-debt obligations waived or discharged on the expected tree (or retired at their unit certificate). */
export function settledAuditDebtIds(
  certificates: readonly UnitCertificate[],
  records: readonly ObligationRecord[],
  expectedTreeOid?: string,
): string[] {
  const unitTrees = new Map(certificates.map((cert) => [cert.unitId, cert.treeOid]));
  return records.filter((ob) => {
    if (ob.kind !== 'audit-debt') return false;
    const retiredUnit = taskDeferredAuditUnit(ob);
    const retiredAtUnitCertificate = retiredUnit !== undefined && ob.evidenceTreeOid !== undefined
      && unitTrees.get(retiredUnit) === ob.evidenceTreeOid;
    return ob.status === 'waived' || (ob.status === 'discharged'
      && (expectedTreeOid === undefined || (ob.evidenceTreeOid !== undefined && ob.evidenceTreeOid === expectedTreeOid) || retiredAtUnitCertificate));
  }).map((ob) => ob.id);
}

/** A retired task-level obligation cannot stand in for a missing unit-level verdict. */
export function openAuditDebtUnits(
  certificates: readonly UnitCertificate[],
  records: readonly ObligationRecord[],
  expectedTreeOid?: string,
): string[] {
  const settled = new Set(settledAuditDebtIds(certificates, records, expectedTreeOid));
  const pending = new Set<string>();
  for (const ob of records) {
    if (ob.kind === 'audit-debt' && !settled.has(ob.id) && ob.unitId) pending.add(ob.unitId);
  }
  for (const cert of certificates) {
    if (cert.status === 'provisional'
      && cert.openAuditDebt?.some((f) => !settled.has(`audit-debt:${cert.unitId}:${f.id}`))) {
      pending.add(cert.unitId);
    }
  }
  return [...pending].sort();
}

/** Authoritative lifecycle manager for `ObligationRecord` entries. */
export class ObligationLedger {
  private readonly records = new Map<string, ObligationRecord>();
  private readonly policyWaivers: readonly OperatorWaiver[];

  constructor(options?: ObligationLedgerOptions) {
    this.policyWaivers = options?.waivers ? [...options.waivers] : [];
    for (const record of options?.initialRecords ?? []) {
      this.records.set(record.id, { ...record });
    }
  }

  seed(entries: readonly SeedObligationInput[]): ObligationRecord[] {
    const created: ObligationRecord[] = [];
    for (const e of entries) {
      if (!e.id.trim() || !e.subject.trim()) throw new Error('Obligation id and subject must be non-empty');
      if (this.records.has(e.id)) throw new Error(`Obligation '${e.id}' already exists in ledger`);
      const rec: ObligationRecord = {
        id: e.id,
        kind: e.kind,
        subject: e.subject,
        ...(e.ownerTaskId ? { ownerTaskId: e.ownerTaskId } : {}),
        ...(e.unitId ? { unitId: e.unitId } : {}),
        status: 'open',
      };
      this.records.set(rec.id, rec);
      created.push({ ...rec });
    }
    return created;
  }

  seedPlaceholders(placeholders: readonly PlaceholderObligationInput[]): ObligationRecord[] {
    return this.seed(placeholders.map((p) => ({ ...p, kind: 'skeleton-placeholder' as const })));
  }

  /** Remove all obligations of `kind` (e.g., retiring stale Stage 2 placeholders before re-freezing). */
  clearByKind(kind: ObligationKind): number {
    let removed = 0;
    for (const [id, rec] of this.records) {
      if (rec.kind === kind) {
        this.records.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  get(id: string): ObligationRecord | undefined {
    const rec = this.records.get(id);
    return rec ? { ...rec } : undefined;
  }

  edit<T>(_generation: number, mutate: (draft: ObligationLedger) => T): T {
    const draft = new ObligationLedger({ initialRecords: this.list(), waivers: this.policyWaivers });
    const result = mutate(draft);
    this.records.clear();
    for (const record of draft.records.values()) this.records.set(record.id, record);
    return result;
  }

  list(filter?: ObligationFilter): ObligationRecord[] {
    return Array.from(this.records.values())
      .filter((r) => (!filter?.status || r.status === filter.status) && (!filter?.kind || r.kind === filter.kind) && (!filter?.unitId || r.unitId === filter.unitId) && (!filter?.ownerTaskId || r.ownerTaskId === filter.ownerTaskId))
      .map((r) => ({ ...r }));
  }

  /** Discharge an obligation with a typed attributable witness or concrete `evidenceTreeOid` (throws if missing/invalid). */
  discharge(id: string, witness: ObligationWitness): ObligationRecord;
  discharge(id: string, evidenceTreeOid: string, evidence?: string | ObligationWitness): ObligationRecord;
  discharge(
    id: string,
    evidenceTreeOidOrWitness: string | ObligationWitness,
    evidenceOrWitness?: string | ObligationWitness,
  ): ObligationRecord {
    const existing = this.requireRecord(id);
    if (typeof evidenceTreeOidOrWitness !== 'string') {
      const parsed = ObligationWitnessSchema.parse(evidenceTreeOidOrWitness);
      const trimmedTree = parsed.treeOid.trim();
      const trimmedSummary = parsed.summary.trim();
      if (!trimmedTree) throw new Error(`Cannot discharge obligation '${id}': concrete evidenceTreeOid is required`);
      if (!trimmedSummary) throw new Error(`Cannot discharge obligation '${id}': witness summary must be non-empty`);
      const normalizedWitness: ObligationWitness = { ...parsed, treeOid: trimmedTree, summary: trimmedSummary };
      return this.put({
        ...this.baseFields(existing),
        status: 'discharged',
        evidenceTreeOid: trimmedTree,
        evidence: trimmedSummary,
        witness: normalizedWitness,
      });
    }

    const trimmedTree = evidenceTreeOidOrWitness.trim();
    if (!trimmedTree) throw new Error(`Cannot discharge obligation '${id}': concrete evidenceTreeOid is required`);

    if (evidenceOrWitness !== undefined && typeof evidenceOrWitness !== 'string') {
      const parsed = ObligationWitnessSchema.parse(evidenceOrWitness);
      const witnessTree = parsed.treeOid.trim();
      const trimmedSummary = parsed.summary.trim();
      if (witnessTree !== trimmedTree) {
        throw new Error(
          `Cannot discharge obligation '${id}': witness treeOid '${witnessTree}' does not match evidenceTreeOid '${trimmedTree}'`,
        );
      }
      if (!trimmedSummary) throw new Error(`Cannot discharge obligation '${id}': witness summary must be non-empty`);
      const normalizedWitness: ObligationWitness = { ...parsed, treeOid: witnessTree, summary: trimmedSummary };
      return this.put({
        ...this.baseFields(existing),
        status: 'discharged',
        evidenceTreeOid: trimmedTree,
        evidence: trimmedSummary,
        witness: normalizedWitness,
      });
    }

    if (typeof evidenceOrWitness === 'string') {
      const trimmedEvidence = evidenceOrWitness.trim();
      if (!trimmedEvidence) {
        throw new Error(`Cannot discharge obligation '${id}': concrete non-empty evidence is required`);
      }
      if (trimmedEvidence === 'Verified during Stage 5 certification') {
        throw new Error(`Cannot discharge obligation '${id}': generic rubber-stamp evidence is rejected; provide an attributable witness`);
      }
      return this.put({
        ...this.baseFields(existing),
        status: 'discharged',
        evidenceTreeOid: trimmedTree,
        evidence: trimmedEvidence,
      });
    }

    return this.put({
      ...this.baseFields(existing),
      status: 'discharged',
      evidenceTreeOid: trimmedTree,
    });
  }

  /** Reopen an obligation back to `'open'` (e.g., when a unit is invalidated during surgical retry). */
  reopen(id: string): ObligationRecord {
    const existing = this.requireRecord(id);
    return this.put({ ...this.baseFields(existing), status: 'open' });
  }

  /** Remove a specific obligation by ID (e.g., retiring invalidated unit audit-debt before re-running Stage 3). */
  remove(id: string): boolean {
    return this.records.delete(id);
  }

  /** Explicitly mark unavailable build profiles/platforms as `'unverified'` (never silently passed). */
  markUnverified(id: string, reason: string): ObligationRecord {
    const existing = this.requireRecord(id);
    const trimmed = reason.trim();
    if (!trimmed) throw new Error(`Cannot mark obligation '${id}' as unverified without a concrete reason`);
    return this.put({ ...this.baseFields(existing), status: 'unverified', evidence: trimmed });
  }

  /** Waive an obligation ONLY against an explicit operator waiver in `spec.policy.waivers`. */
  waive(id: string, waiver: string | OperatorWaiver): ObligationRecord {
    const existing = this.requireRecord(id);
    const waiverId = (typeof waiver === 'string' ? waiver : waiver.id).trim();
    if (!waiverId) throw new Error(`Cannot waive obligation '${id}': waiver id must be non-empty`);
    const approved = this.policyWaivers.find((w) => w.id === waiverId);
    if (!approved) {
      throw new Error(`Rejected unapproved waiver '${waiverId}' for obligation '${id}': waivers must match an explicit operator waiver in spec.policy.waivers`);
    }
    if (typeof waiver !== 'string' && (waiver.scope !== approved.scope || waiver.reason !== approved.reason)) {
      throw new Error(`Waiver '${waiverId}' does not match operator-configured spec.policy.waivers definition`);
    }
    if (!matchesObligationWaiverScope(approved, existing)) {
      throw new Error(`Operator waiver '${waiverId}' with scope '${approved.scope}' does not cover obligation '${id}' (${existing.kind}:${existing.subject})`);
    }
    return this.put({ ...this.baseFields(existing), status: 'waived', waiverReason: `${approved.id}: ${approved.reason}` });
  }

  /** Verify zero `'open'` obligations remain before `safe/verified` certification. */
  assertClosed(expectedTreeOid?: string, unitEvidenceTrees?: UnitEvidenceTrees, historicalUnitEvidence?: UnitEvidenceTrees): ClosureReport {
    return computeObligationClosure([...this.records.values()], expectedTreeOid, unitEvidenceTrees, historicalUnitEvidence);
  }

  private baseFields(rec: ObligationRecord): Pick<ObligationRecord, 'id' | 'kind' | 'subject' | 'ownerTaskId' | 'unitId'> {
    return {
      id: rec.id,
      kind: rec.kind,
      subject: rec.subject,
      ...(rec.ownerTaskId ? { ownerTaskId: rec.ownerTaskId } : {}),
      ...(rec.unitId ? { unitId: rec.unitId } : {}),
    };
  }

  private put(rec: ObligationRecord): ObligationRecord {
    this.records.set(rec.id, rec);
    return { ...rec };
  }

  private requireRecord(id: string): ObligationRecord {
    const existing = this.records.get(id);
    if (!existing) throw new Error(`Obligation '${id}' not found in ledger`);
    return existing;
  }
}
