/**
 * Durable Stage 4 Finding Queue state machine: empirical reconciliation,
 * `repairPaths` override enrichment, smart parallel re-routing vs. serial
 * escalation, auditor dispute lifecycle, and per-finding convergence bounds.
 *
 * @module pipeline/stage4-queue
 */

import { posix } from 'node:path';
import type {
  CompilationUnitSpec,
  GateFinding,
  GateResult,
  ObligationRecord,
  Stage4FindingBlockedReason,
  Stage4FindingDisputeReason,
  Stage4FindingRecord,
} from '../spec/contracts.js';
import {
  computeFindingId,
  normalizeDiagnosticMessage,
} from '../verification/index.js';
import {
  extractStage4FailureItems,
  normalizeRepoRelativePath,
} from './stage4-waves.js';

/** Maximum number of times a resolver may dispute the same Stage 4 finding before ping-pong protection locks it out. */
export const MAX_STAGE4_DISPUTES_PER_FINDING = 1;

export interface ValidatedStage4BlockedFinding {
  readonly findingId: string;
  readonly rawFindingId?: string;
  readonly gateName?: string;
  readonly subject?: string;
  readonly clusterId?: string;
  readonly clusterLabel?: string;
  readonly reason: Stage4FindingBlockedReason;
  readonly requiredPaths: readonly string[];
  readonly note?: string;
}

export interface ValidatedStage4DisputedFinding {
  readonly findingId: string;
  readonly rawFindingId?: string;
  readonly gateName?: string;
  readonly subject?: string;
  readonly clusterId?: string;
  readonly clusterLabel?: string;
  readonly reason: Stage4FindingDisputeReason;
  readonly evidence: string;
}

export interface Stage4AttemptedBatch {
  /** Finding IDs (canonical, raw, diagnostic, or raw-stream subject) assigned to this worker/resolver. */
  readonly assignedFindingIds: ReadonlySet<string>;
  /** Finding IDs explicitly claimed fixed (`resolvedFindingIds`) — still incremented if verification proves them unfixed. */
  readonly claimedResolvedIds?: ReadonlySet<string>;
}

export interface ReconcileStage4FindingQueueInput {
  readonly scopeLabel: string;
  readonly generation: number;
  readonly round: number;
  readonly existingRecords: readonly Stage4FindingRecord[];
  readonly roundResults: readonly GateResult[];
  readonly units?: readonly CompilationUnitSpec[];
  readonly openAuditDebt?: readonly ObligationRecord[];
  readonly attemptedFindingIds?: ReadonlySet<string>;
  /** Per-worker/resolver assignment batches used to avoid penalizing untouched sibling findings when a batch made empirical progress. */
  readonly attemptedBatches?: readonly Stage4AttemptedBatch[];
  readonly evaluatedThisRound: boolean;
  readonly maxAttemptsPerFinding: number;
}

export interface ReconcileStage4FindingQueueResult {
  readonly records: readonly Stage4FindingRecord[];
  readonly activeRecords: readonly Stage4FindingRecord[];
  readonly clearedRecords: readonly Stage4FindingRecord[];
  readonly escalatedSerialRecords: readonly Stage4FindingRecord[];
  readonly exhaustedRecords: readonly Stage4FindingRecord[];
  readonly enrichedResults: readonly GateResult[];
  readonly repairPathOverrides: ReadonlyMap<string, readonly string[]>;
}

export interface ApplyStage4DispositionsInput {
  readonly records: readonly Stage4FindingRecord[];
  readonly blockedFindings: readonly ValidatedStage4BlockedFinding[];
  readonly disputedFindings: readonly ValidatedStage4DisputedFinding[];
  readonly scopeLabel: string;
  readonly generation: number;
  readonly round: number;
  readonly units?: readonly CompilationUnitSpec[];
  readonly maxAttemptsPerFinding: number;
}

export interface ApplyStage4DispositionsResult {
  readonly records: readonly Stage4FindingRecord[];
  readonly changedRecords: readonly Stage4FindingRecord[];
  readonly reroutedFindingIds: ReadonlySet<string>;
  readonly disputedFindingIds: ReadonlySet<string>;
  readonly anyForcedSerial: boolean;
}

export function isSemanticAuditGateName(gateName: string | undefined): boolean {
  return Boolean(
    gateName && (gateName.endsWith('-cross-unit-audit') || gateName === 'open-audit-debt'),
  );
}

function isBlockingSeverity(severity: GateFinding['severity']): boolean {
  return severity === 'critical' || severity === 'major';
}

function isCoarseAggregateFinding(finding: GateFinding): boolean {
  return (
    !finding.filePath
    && (finding.category.includes('oracle')
      || finding.category === 'gate-failure'
      || finding.id.endsWith(':fallback'))
  );
}

function normalizeUniquePaths(paths: readonly string[] | undefined): string[] {
  if (!paths || paths.length === 0) return [];
  const unique = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeRepoRelativePath(raw);
    if (norm) unique.add(norm);
  }
  return [...unique].sort();
}

function normalizeUnitPath(targetPath: string): string | undefined {
  const norm = posix
    .normalize(targetPath.replaceAll('\\', '/').replace(/^\.\//, ''))
    .replace(/\/+$/, '');
  return !norm || norm === '.' || norm === '..' ? undefined : norm;
}

function matchPathToUnit(
  relPath: string,
  units: readonly CompilationUnitSpec[] | undefined,
): CompilationUnitSpec | undefined {
  if (!units || units.length === 0) return undefined;
  const normFile = normalizeRepoRelativePath(relPath);
  if (!normFile) return undefined;
  const sorted = [...units].sort((a, b) => b.targetPath.length - a.targetPath.length);
  for (const unit of sorted) {
    const normPath = normalizeUnitPath(unit.targetPath);
    if (!normPath) continue;
    if (normFile === normPath || normFile.startsWith(`${normPath}/`)) {
      return unit;
    }
  }
  return undefined;
}

/**
 * Determine whether a finding's updated `requiredPaths` can be cleanly routed
 * to a single target compilation unit in a parallel wave or must escalate to
 * full-workspace serial resolution.
 */
export function classifyRequiredPathsEscalation(
  requiredPaths: readonly string[],
  units?: readonly CompilationUnitSpec[],
): { readonly forceSerial: boolean; readonly matchedUnits: readonly string[] } {
  const normalized = normalizeUniquePaths(requiredPaths);
  if (!units || units.length === 0 || normalized.length === 0) {
    return { forceSerial: false, matchedUnits: [] };
  }
  const matched = new Set<string>();
  let hasOutsideUnitPath = false;
  for (const p of normalized) {
    const unit = matchPathToUnit(p, units);
    if (unit) matched.add(unit.id);
    else hasOutsideUnitPath = true;
  }
  const matchedUnits = [...matched].sort();
  const forceSerial =
    matchedUnits.length >= 2
    || (matchedUnits.length >= 1 && hasOutsideUnitPath)
    || matchedUnits.length === 0;
  return { forceSerial, matchedUnits };
}

function readStringArrayEvidence(evidence: Record<string, unknown> | undefined, key: string): string[] {
  const raw = evidence?.[key];
  return Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

function readStringMapEvidence(
  evidence: Record<string, unknown> | undefined,
  key: string,
): Record<string, string> {
  const raw = evidence?.[key];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim().length > 0) out[k] = v;
  }
  return out;
}

function findingSubject(finding: GateFinding): string {
  return finding.filePath
    ? (finding.line !== undefined ? `${finding.filePath}:${finding.line}` : finding.filePath)
    : finding.id;
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  return listA.every((v, i) => v === listB[i]);
}

/**
 * Reconcile the durable Stage 4 Finding Queue against live verification and
 * cross-unit audit results, enforcing empirical-only clearing, per-finding
 * attempt counting, pre-cap serial escalation, and durable `repairPaths`
 * override enrichment.
 */
export function reconcileStage4FindingQueue(
  input: ReconcileStage4FindingQueueInput,
): ReconcileStage4FindingQueueResult {
  const {
    scopeLabel,
    generation,
    round,
    existingRecords,
    roundResults,
    units,
    openAuditDebt,
    attemptedFindingIds,
    attemptedBatches,
    evaluatedThisRound,
    maxAttemptsPerFinding,
  } = input;

  const now = new Date().toISOString();
  const evaluatedGateNames = new Set(roundResults.map((r) => r.gateName));
  const failedGatesByName = new Map(
    roundResults.filter((r) => !r.passed).map((r) => [r.gateName, r]),
  );

  const dismissedIds = new Set<string>();
  const findingShardIds = new Map<string, string>();
  for (const gate of roundResults) {
    for (const did of readStringArrayEvidence(gate.evidence, 'dismissedFindingIds')) {
      dismissedIds.add(did);
    }
    for (const [fid, sid] of Object.entries(readStringMapEvidence(gate.evidence, 'findingShardIds'))) {
      findingShardIds.set(`${gate.gateName}\0${fid}`, sid);
    }
  }

  // Index existing records for stable matching across rounds even when messages change.
  const existingById = new Map<string, Stage4FindingRecord>();
  const existingByGateRawId = new Map<string, Stage4FindingRecord>();
  const existingByGateDiagId = new Map<string, Stage4FindingRecord>();
  const existingByGateSubject = new Map<string, Stage4FindingRecord>();

  for (const rec of existingRecords) {
    existingById.set(rec.findingId, rec);
    if (rec.rawFindingId) {
      existingByGateRawId.set(`${rec.gateName}\0${rec.rawFindingId}`, rec);
    }
    const diagId = computeFindingId(
      rec.gateName,
      rec.finding.category,
      rec.finding.filePath,
      normalizeDiagnosticMessage(rec.finding.message),
    );
    existingByGateDiagId.set(`${rec.gateName}\0${diagId}`, rec);
    if (rec.rawFindingId === undefined && rec.subject) {
      existingByGateSubject.set(`${rec.gateName}\0${rec.subject}`, rec);
    }
  }

  const nextRecordsById = new Map<string, Stage4FindingRecord>();
  const activeFindingIds = new Set<string>();
  const activeRecords: Stage4FindingRecord[] = [];
  const clearedRecords: Stage4FindingRecord[] = [];

  const recordMatchesIdSet = (
    rec: Pick<Stage4FindingRecord, 'findingId' | 'rawFindingId' | 'gateName' | 'subject' | 'finding'>,
    idSet: ReadonlySet<string> | undefined,
  ): boolean => {
    if (!idSet || idSet.size === 0) return false;
    if (idSet.has(rec.findingId)) return true;
    if (rec.rawFindingId && idSet.has(rec.rawFindingId)) return true;
    const diagId = computeFindingId(
      rec.gateName,
      rec.finding.category,
      rec.finding.filePath,
      normalizeDiagnosticMessage(rec.finding.message),
    );
    if (idSet.has(diagId)) return true;
    if (rec.rawFindingId === undefined && rec.subject && idSet.has(rec.subject)) return true;
    return false;
  };

  const coarseMessageChangedIds = new Set<string>();

  const reserveCanonicalId = (
    gateName: string,
    preferredId: string,
    prev: Stage4FindingRecord | undefined,
  ): string => {
    if (prev) return prev.findingId;
    const collision = existingById.get(preferredId) ?? nextRecordsById.get(preferredId);
    if (!collision || collision.gateName === gateName) return preferredId;
    return `${gateName}:${preferredId}`;
  };

  // Build raw-stream items to keep raw-stream-only records reconciled accurately.
  const extractedItems = extractStage4FailureItems(roundResults, units, openAuditDebt);
  const activeRawSubjectsByGate = new Map<string, Set<string>>();
  for (const item of extractedItems) {
    let set = activeRawSubjectsByGate.get(item.gateName);
    if (!set) {
      set = new Set<string>();
      activeRawSubjectsByGate.set(item.gateName, set);
    }
    set.add(item.subject);
  }

  // 1. Reconcile all active structured findings from failed gates.
  const enrichedResults: GateResult[] = roundResults.map((gate) => {
    if (gate.passed) return gate;

    const gateHasRawSubjects = (activeRawSubjectsByGate.get(gate.gateName)?.size ?? 0) > 0;
    const rawFindings: readonly GateFinding[] =
      gate.findings.length > 0
        ? gate.findings
        : gateHasRawSubjects
          ? []
          : [
              {
                id: `${gate.gateName}:fallback`,
                severity: 'critical',
                category: 'gate-failure',
                message: `Gate '${gate.gateName}' failed`,
              },
            ];

    let anyFindingEnriched = false;
    const updatedGateFindings: GateFinding[] = [];

    for (const finding of rawFindings) {
      const diagId = computeFindingId(
        gate.gateName,
        finding.category,
        finding.filePath,
        normalizeDiagnosticMessage(finding.message),
      );
      const prev =
        existingByGateRawId.get(`${gate.gateName}\0${finding.id}`)
        ?? existingByGateDiagId.get(`${gate.gateName}\0${diagId}`)
        ?? (existingById.get(finding.id)?.gateName === gate.gateName
          ? existingById.get(finding.id)
          : undefined);

      const findingId = reserveCanonicalId(gate.gateName, finding.id, prev);
      const subject = findingSubject(finding);
      const shardId = findingShardIds.get(`${gate.gateName}\0${finding.id}`) ?? prev?.shardId;

      const findingPaths = normalizeUniquePaths(finding.repairPaths);
      const repairPaths =
        prev && prev.repairPaths.length > 0
          ? prev.rerouteCount > 0
            ? [...prev.repairPaths]
            : normalizeUniquePaths([...prev.repairPaths, ...findingPaths])
          : findingPaths;

      const attemptCount = prev?.attemptCount ?? 0;
      if (
        prev
        && isCoarseAggregateFinding(finding)
        && normalizeDiagnosticMessage(prev.finding.message)
          !== normalizeDiagnosticMessage(finding.message)
      ) {
        coarseMessageChangedIds.add(findingId);
      }

      let status: Stage4FindingRecord['status'];
      if (prev?.status === 'disputed') {
        status = 'open';
      } else if (prev?.status === 'rerouted') {
        status = 'rerouted';
      } else {
        status = 'open';
      }

      const forceSerial = Boolean(prev?.forceSerial);

      const enrichedFinding: GateFinding =
        repairPaths.length > 0 && !sameStringArray(finding.repairPaths, repairPaths)
          ? { ...finding, repairPaths }
          : finding;
      if (enrichedFinding !== finding) anyFindingEnriched = true;
      updatedGateFindings.push(enrichedFinding);

      const nextRec: Stage4FindingRecord = {
        scopeLabel,
        generation,
        findingId,
        rawFindingId: finding.id,
        gateName: gate.gateName,
        ...(shardId ? { shardId } : {}),
        subject,
        finding: enrichedFinding,
        status,
        repairPaths,
        attemptCount,
        rerouteCount: prev?.rerouteCount ?? 0,
        disputeCount: prev?.disputeCount ?? 0,
        ...(prev?.disputeReason ? { disputeReason: prev.disputeReason } : {}),
        ...(prev?.disputeEvidence ? { disputeEvidence: prev.disputeEvidence } : {}),
        ...(prev?.lastBlockedReason ? { lastBlockedReason: prev.lastBlockedReason } : {}),
        ...(prev?.lastBlockedNote ? { lastBlockedNote: prev.lastBlockedNote } : {}),
        ...(prev?.lastClusterLabel ? { lastClusterLabel: prev.lastClusterLabel } : {}),
        forceSerial,
        sourceRound: prev?.sourceRound ?? round,
        updatedAt: now,
      };
      nextRecordsById.set(findingId, nextRec);
      activeFindingIds.add(findingId);
      activeRecords.push(nextRec);
    }

    if (gate.findings.length === 0 || !anyFindingEnriched) return gate;
    return {
      ...gate,
      findings: updatedGateFindings,
    };
  });

  // 2. Reconcile open audit-debt obligations when evaluated.
  const openDebtIds = new Set<string>();
  if (openAuditDebt !== undefined) {
    for (const ob of openAuditDebt) {
      openDebtIds.add(ob.id);
      if (ob.unitId) openDebtIds.add(`${ob.unitId}:${ob.id}`);
    }
  }

  // 3. Reconcile existing records not matched as structured gate findings above.
  for (const prev of existingRecords) {
    if (nextRecordsById.has(prev.findingId)) continue;

    if (prev.status === 'resolved' || prev.status === 'dismissed') {
      nextRecordsById.set(prev.findingId, prev);
      continue;
    }

    if (prev.gateName === 'open-audit-debt') {
      if (openAuditDebt === undefined) {
        nextRecordsById.set(prev.findingId, prev);
        continue;
      }
      const debtActive =
        openDebtIds.has(prev.findingId)
        || (prev.rawFindingId !== undefined && openDebtIds.has(prev.rawFindingId))
        || (prev.subject !== undefined && openDebtIds.has(prev.subject));
      if (debtActive) {
        const updated: Stage4FindingRecord = {
          ...prev,
          status: prev.status === 'disputed' ? 'open' : prev.status,
          updatedAt: now,
        };
        nextRecordsById.set(prev.findingId, updated);
        activeFindingIds.add(prev.findingId);
        activeRecords.push(updated);
      } else {
        const isDismissed =
          dismissedIds.has(prev.findingId)
          || (prev.rawFindingId !== undefined && dismissedIds.has(prev.rawFindingId));
        const closed: Stage4FindingRecord = {
          ...prev,
          status: isDismissed ? 'dismissed' : 'resolved',
          forceSerial: false,
          updatedAt: now,
        };
        nextRecordsById.set(prev.findingId, closed);
        clearedRecords.push(closed);
      }
      continue;
    }

    if (!evaluatedGateNames.has(prev.gateName)) {
      nextRecordsById.set(prev.findingId, prev);
      continue;
    }

    const failedGate = failedGatesByName.get(prev.gateName);
    if (!failedGate) {
      const isDismissed =
        dismissedIds.has(prev.findingId)
        || (prev.rawFindingId !== undefined && dismissedIds.has(prev.rawFindingId));
      const closed: Stage4FindingRecord = {
        ...prev,
        status: isDismissed ? 'dismissed' : 'resolved',
        forceSerial: false,
        updatedAt: now,
      };
      nextRecordsById.set(prev.findingId, closed);
      clearedRecords.push(closed);
      continue;
    }

    // Raw-stream-only record (no rawFindingId) stays active while its subject is still failing.
    const gateRawSubjects = activeRawSubjectsByGate.get(prev.gateName);
    if (
      prev.rawFindingId === undefined
      && prev.subject !== undefined
      && gateRawSubjects?.has(prev.subject)
    ) {
      const updated: Stage4FindingRecord = {
        ...prev,
        status: prev.status === 'disputed' ? 'open' : prev.status,
        updatedAt: now,
      };
      nextRecordsById.set(prev.findingId, updated);
      activeFindingIds.add(prev.findingId);
      activeRecords.push(updated);
      continue;
    }

    // Partial audit shard failure cannot clear unseen findings.
    if (failedGate.evidence?.['auditorInvocationFailed'] === true) {
      nextRecordsById.set(prev.findingId, prev);
      continue;
    }

    const isDismissed =
      dismissedIds.has(prev.findingId)
      || (prev.rawFindingId !== undefined && dismissedIds.has(prev.rawFindingId));
    const closed: Stage4FindingRecord = {
      ...prev,
      status: isDismissed ? 'dismissed' : 'resolved',
      forceSerial: false,
      updatedAt: now,
    };
    nextRecordsById.set(prev.findingId, closed);
    clearedRecords.push(closed);
  }

  // 3. Apply per-finding attempt counting & pre-cap serial escalation.
  //    When per-worker `attemptedBatches` are provided, a batch that empirically
  //    cleared >= 1 of its assigned findings does NOT penalize untouched sibling
  //    findings still waiting their turn in the cluster — only findings the
  //    worker explicitly claimed resolved (`claimedResolvedIds`) yet failed
  //    verification increment `attemptCount`. Batches with zero empirical
  //    progress increment `attemptCount` on all of their remaining findings.
  if (evaluatedThisRound) {
    const useBatches = Boolean(attemptedBatches && attemptedBatches.length > 0);
    const batchProgress = useBatches
      ? attemptedBatches!.map((batch) => ({
          batch,
          madeProgress: clearedRecords.some((cleared) =>
            recordMatchesIdSet(cleared, batch.assignedFindingIds),
          ),
        }))
      : [];

    for (let i = 0; i < activeRecords.length; i++) {
      const rec = activeRecords[i]!;
      let shouldIncrement = false;
      if (useBatches) {
        for (const entry of batchProgress) {
          if (!recordMatchesIdSet(rec, entry.batch.assignedFindingIds)) continue;
          if (!entry.madeProgress || recordMatchesIdSet(rec, entry.batch.claimedResolvedIds)) {
            shouldIncrement = true;
            break;
          }
        }
      } else if (recordMatchesIdSet(rec, attemptedFindingIds)) {
        shouldIncrement = true;
      }

      const nextAttemptCount = shouldIncrement
        ? coarseMessageChangedIds.has(rec.findingId)
          ? 0
          : rec.attemptCount + 1
        : rec.attemptCount;
      const escalatedByAttempts =
        nextAttemptCount > 0
        && maxAttemptsPerFinding > 1
        && nextAttemptCount >= maxAttemptsPerFinding - 1;
      const nextForceSerial = rec.forceSerial || escalatedByAttempts;

      if (nextAttemptCount !== rec.attemptCount || nextForceSerial !== rec.forceSerial) {
        const updated: Stage4FindingRecord = {
          ...rec,
          attemptCount: nextAttemptCount,
          forceSerial: nextForceSerial,
        };
        activeRecords[i] = updated;
        nextRecordsById.set(rec.findingId, updated);
      }
    }
  }

  // Build repairPathOverrides map for active findings (including raw-stream subjects).
  const repairPathOverrides = new Map<string, readonly string[]>();
  for (const rec of activeRecords) {
    if (rec.repairPaths.length === 0) continue;
    repairPathOverrides.set(rec.findingId, rec.repairPaths);
    if (rec.rawFindingId) repairPathOverrides.set(rec.rawFindingId, rec.repairPaths);
    const diagId = computeFindingId(
      rec.gateName,
      rec.finding.category,
      rec.finding.filePath,
      normalizeDiagnosticMessage(rec.finding.message),
    );
    repairPathOverrides.set(diagId, rec.repairPaths);
    if (rec.rawFindingId === undefined && rec.subject) {
      repairPathOverrides.set(rec.subject, rec.repairPaths);
    }
  }

  const sortedRecords = [...nextRecordsById.values()].sort((a, b) =>
    a.findingId.localeCompare(b.findingId),
  );
  const sortedActive = activeRecords.sort((a, b) => a.findingId.localeCompare(b.findingId));
  const escalatedSerialRecords = sortedActive.filter((r) => r.forceSerial);
  const exhaustedRecords = sortedActive.filter(
    (r) => isBlockingSeverity(r.finding.severity) && r.attemptCount >= maxAttemptsPerFinding,
  );

  return {
    records: sortedRecords,
    activeRecords: sortedActive,
    clearedRecords,
    escalatedSerialRecords,
    exhaustedRecords,
    enrichedResults,
    repairPathOverrides,
  };
}

/**
 * Apply validated resolver dispositions (`blockedFindings` and
 * `disputedFindings`) onto the durable Stage 4 Finding Queue.
 */
export function applyStage4DispositionsToQueue(
  input: ApplyStage4DispositionsInput,
): ApplyStage4DispositionsResult {
  const {
    records,
    blockedFindings,
    disputedFindings,
    scopeLabel,
    generation,
    round,
    units,
    maxAttemptsPerFinding,
  } = input;

  const now = new Date().toISOString();
  const byId = new Map<string, Stage4FindingRecord>(records.map((r) => [r.findingId, r]));
  const changedIds = new Set<string>();
  const reroutedFindingIds = new Set<string>();
  const disputedFindingIds = new Set<string>();
  let anyForcedSerial = false;

  const findExisting = (
    findingId: string,
    rawFindingId: string | undefined,
    gateName: string | undefined,
    subject: string | undefined,
  ): Stage4FindingRecord | undefined => {
    const direct = byId.get(findingId);
    if (direct && (!gateName || direct.gateName === gateName)) return direct;
    if (rawFindingId) {
      const byRawDirect = byId.get(rawFindingId);
      if (byRawDirect && (!gateName || byRawDirect.gateName === gateName)) return byRawDirect;
    }
    for (const rec of byId.values()) {
      if (gateName && rec.gateName !== gateName) continue;
      if (rec.rawFindingId && (rec.rawFindingId === findingId || rec.rawFindingId === rawFindingId)) {
        return rec;
      }
      const diagId = computeFindingId(
        rec.gateName,
        rec.finding.category,
        rec.finding.filePath,
        normalizeDiagnosticMessage(rec.finding.message),
      );
      if (diagId === findingId) return rec;
      if (rec.rawFindingId === undefined && subject && rec.subject === subject) return rec;
    }
    return undefined;
  };

  for (const blocked of blockedFindings) {
    const existing = findExisting(
      blocked.findingId,
      blocked.rawFindingId,
      blocked.gateName,
      blocked.subject,
    );
    const normalizedPaths = normalizeUniquePaths(blocked.requiredPaths);

    if (blocked.reason === 'ownership') {
      const nextRerouteCount = (existing?.rerouteCount ?? 0) + 1;
      const effectivePaths =
        normalizedPaths.length > 0 ? normalizedPaths : (existing?.repairPaths ?? []);
      const pathEscalation = classifyRequiredPathsEscalation(effectivePaths, units);
      const attemptCount = existing?.attemptCount ?? 0;
      const attemptEscalation =
        attemptCount > 0 && maxAttemptsPerFinding > 1 && attemptCount >= maxAttemptsPerFinding - 1;
      const forceSerial =
        Boolean(existing?.forceSerial)
        || nextRerouteCount >= 2
        || pathEscalation.forceSerial
        || attemptEscalation;
      if (forceSerial) anyForcedSerial = true;

      const canonicalId = existing?.findingId ?? blocked.rawFindingId ?? blocked.findingId;
      const baseFinding: GateFinding = existing?.finding ?? {
        id: blocked.rawFindingId ?? blocked.findingId,
        severity: 'critical',
        category: 'verification-failure',
        message: blocked.note ?? `Ownership-blocked finding ${blocked.subject ?? canonicalId}`,
      };
      const updatedFinding: GateFinding =
        effectivePaths.length > 0 ? { ...baseFinding, repairPaths: effectivePaths } : baseFinding;

      const updated: Stage4FindingRecord = {
        scopeLabel,
        generation,
        findingId: canonicalId,
        ...(existing?.rawFindingId ?? blocked.rawFindingId
          ? { rawFindingId: existing?.rawFindingId ?? blocked.rawFindingId }
          : {}),
        gateName: existing?.gateName ?? blocked.gateName ?? 'stage4-verification',
        ...(existing?.shardId ? { shardId: existing.shardId } : {}),
        ...(existing?.subject ?? blocked.subject
          ? { subject: existing?.subject ?? blocked.subject }
          : {}),
        finding: updatedFinding,
        status: 'rerouted',
        repairPaths: effectivePaths,
        attemptCount,
        rerouteCount: nextRerouteCount,
        disputeCount: existing?.disputeCount ?? 0,
        ...(existing?.disputeReason ? { disputeReason: existing.disputeReason } : {}),
        ...(existing?.disputeEvidence ? { disputeEvidence: existing.disputeEvidence } : {}),
        lastBlockedReason: 'ownership',
        ...(blocked.note ?? existing?.lastBlockedNote
          ? { lastBlockedNote: blocked.note ?? existing?.lastBlockedNote }
          : {}),
        ...(blocked.clusterLabel ?? existing?.lastClusterLabel
          ? { lastClusterLabel: blocked.clusterLabel ?? existing?.lastClusterLabel }
          : {}),
        forceSerial,
        sourceRound: round,
        updatedAt: now,
      };
      byId.set(canonicalId, updated);
      changedIds.add(canonicalId);
      reroutedFindingIds.add(canonicalId);
      if (updated.rawFindingId) reroutedFindingIds.add(updated.rawFindingId);
      reroutedFindingIds.add(blocked.findingId);
    } else {
      // 'external-dependency' | 'contract-mismatch': persist durably and escalate to serial.
      anyForcedSerial = true;
      const canonicalId = existing?.findingId ?? blocked.rawFindingId ?? blocked.findingId;
      const effectivePaths =
        normalizedPaths.length > 0 ? normalizedPaths : (existing?.repairPaths ?? []);
      const baseFinding: GateFinding = existing?.finding ?? {
        id: blocked.rawFindingId ?? blocked.findingId,
        severity: 'critical',
        category: 'verification-failure',
        message: blocked.note ?? `${blocked.reason}-blocked finding ${blocked.subject ?? canonicalId}`,
      };
      const updated: Stage4FindingRecord = {
        scopeLabel,
        generation,
        findingId: canonicalId,
        ...(existing?.rawFindingId ?? blocked.rawFindingId
          ? { rawFindingId: existing?.rawFindingId ?? blocked.rawFindingId }
          : {}),
        gateName: existing?.gateName ?? blocked.gateName ?? 'stage4-verification',
        ...(existing?.shardId ? { shardId: existing.shardId } : {}),
        ...(existing?.subject ?? blocked.subject
          ? { subject: existing?.subject ?? blocked.subject }
          : {}),
        finding:
          effectivePaths.length > 0 ? { ...baseFinding, repairPaths: effectivePaths } : baseFinding,
        status: existing?.status === 'disputed' ? 'disputed' : 'open',
        repairPaths: effectivePaths,
        attemptCount: existing?.attemptCount ?? 0,
        rerouteCount: existing?.rerouteCount ?? 0,
        disputeCount: existing?.disputeCount ?? 0,
        ...(existing?.disputeReason ? { disputeReason: existing.disputeReason } : {}),
        ...(existing?.disputeEvidence ? { disputeEvidence: existing.disputeEvidence } : {}),
        lastBlockedReason: blocked.reason,
        ...(blocked.note ?? existing?.lastBlockedNote
          ? { lastBlockedNote: blocked.note ?? existing?.lastBlockedNote }
          : {}),
        ...(blocked.clusterLabel ?? existing?.lastClusterLabel
          ? { lastClusterLabel: blocked.clusterLabel ?? existing?.lastClusterLabel }
          : {}),
        forceSerial: true,
        sourceRound: round,
        updatedAt: now,
      };
      byId.set(canonicalId, updated);
      changedIds.add(canonicalId);
    }
  }

  for (const disputed of disputedFindings) {
    const existing = findExisting(
      disputed.findingId,
      disputed.rawFindingId,
      disputed.gateName,
      disputed.subject,
    );
    const prevDisputeCount = existing?.disputeCount ?? 0;
    if (prevDisputeCount >= MAX_STAGE4_DISPUTES_PER_FINDING) continue;

    const canonicalId = existing?.findingId ?? disputed.rawFindingId ?? disputed.findingId;
    const baseFinding: GateFinding = existing?.finding ?? {
      id: disputed.rawFindingId ?? disputed.findingId,
      severity: 'major',
      category: 'audit',
      message: `Disputed finding ${disputed.subject ?? canonicalId}`,
    };
    const updated: Stage4FindingRecord = {
      scopeLabel,
      generation,
      findingId: canonicalId,
      ...(existing?.rawFindingId ?? disputed.rawFindingId
        ? { rawFindingId: existing?.rawFindingId ?? disputed.rawFindingId }
        : {}),
      gateName: existing?.gateName ?? disputed.gateName ?? 'verified-cross-unit-audit',
      ...(existing?.shardId ? { shardId: existing.shardId } : {}),
      ...(existing?.subject ?? disputed.subject
        ? { subject: existing?.subject ?? disputed.subject }
        : {}),
      finding: baseFinding,
      status: 'disputed',
      repairPaths: existing?.repairPaths ?? [],
      attemptCount: existing?.attemptCount ?? 0,
      rerouteCount: existing?.rerouteCount ?? 0,
      disputeCount: prevDisputeCount + 1,
      disputeReason: disputed.reason,
      disputeEvidence: disputed.evidence,
      ...(existing?.lastBlockedReason ? { lastBlockedReason: existing.lastBlockedReason } : {}),
      ...(existing?.lastBlockedNote ? { lastBlockedNote: existing.lastBlockedNote } : {}),
      ...(disputed.clusterLabel ?? existing?.lastClusterLabel
        ? { lastClusterLabel: disputed.clusterLabel ?? existing?.lastClusterLabel }
        : {}),
      forceSerial: existing?.forceSerial ?? false,
      sourceRound: round,
      updatedAt: now,
    };
    byId.set(canonicalId, updated);
    changedIds.add(canonicalId);
    disputedFindingIds.add(canonicalId);
    if (updated.rawFindingId) disputedFindingIds.add(updated.rawFindingId);
    disputedFindingIds.add(disputed.findingId);
  }

  const updatedRecords = [...byId.values()].sort((a, b) => a.findingId.localeCompare(b.findingId));
  const changedRecords = updatedRecords.filter((r) => changedIds.has(r.findingId));

  return {
    records: updatedRecords,
    changedRecords,
    reroutedFindingIds,
    disputedFindingIds,
    anyForcedSerial,
  };
}

/**
 * Format prompt context for ownership-blocked findings handed off to the
 * full-workspace serial resolver.
 */
export function formatOwnershipHandoffPromptSection(
  records: readonly Stage4FindingRecord[],
): string {
  const latestRound = records.reduce((max, r) => Math.max(max, r.sourceRound), 1);
  const lines: string[] = [
    `A prior parallel convergence wave (round ${latestRound}) deferred ${records.length} ownership-blocked finding(s) that required edits outside their assigned cluster boundaries.`,
    'You now have **full-workspace write access** on the latest merged tree (preserving sibling workers\' promoted edits). Apply the cross-boundary fixes directly in the required paths below:',
  ];
  for (const r of records) {
    const loc = r.subject ? ` (${r.subject})` : '';
    const cluster = r.lastClusterLabel ? ` [from cluster \`${r.lastClusterLabel}\`]` : '';
    const bounce = r.rerouteCount >= 2 ? ` [bounced ${r.rerouteCount}x]` : '';
    const note = r.lastBlockedNote ? ` — ${r.lastBlockedNote}` : '';
    const paths = r.repairPaths.map((p) => `\`${p}\``).join(', ');
    lines.push(`- \`${r.findingId}\`${loc}${cluster}${bounce}: edit ${paths || '(workspace-wide)'}${note}`);
  }
  return lines.join('\n');
}

/**
 * Format prompt context for re-routed findings now assigned cleanly to their
 * owning cluster in a parallel wave.
 */
export function formatReroutedClusterPromptSection(
  records: readonly Stage4FindingRecord[],
): string {
  const lines: string[] = [
    'The following finding(s) were re-routed to your cluster from another cluster whose worker identified your owned paths as the true repair location:',
  ];
  for (const r of records) {
    const from = r.lastClusterLabel ? ` (from \`${r.lastClusterLabel}\`)` : '';
    const note = r.lastBlockedNote ? ` — ${r.lastBlockedNote}` : '';
    const paths = r.repairPaths.map((p) => `\`${p}\``).join(', ');
    lines.push(`- \`${r.findingId}\`${from}: edit ${paths}${note}`);
  }
  return lines.join('\n');
}

/**
 * Format prompt context for non-ownership escalated findings (external-dependency,
 * contract-mismatch, stubborn attempt escalation, or auditor-reaffirmed disputes).
 */
export function formatStage4EscalationPromptSection(
  records: readonly Stage4FindingRecord[],
  maxAttemptsPerFinding: number,
): string | undefined {
  const relevant = records.filter(
    (r) =>
      r.lastBlockedReason === 'external-dependency'
      || r.lastBlockedReason === 'contract-mismatch'
      || r.disputeCount > 0
      || (r.attemptCount > 0 && maxAttemptsPerFinding > 1 && r.attemptCount >= maxAttemptsPerFinding - 1),
  );
  if (relevant.length === 0) return undefined;

  const lines: string[] = [
    'Attention — the durable Stage 4 Finding Queue flagged the following escalated finding(s):',
  ];
  for (const r of relevant) {
    const tags: string[] = [];
    if (r.lastBlockedReason === 'external-dependency' || r.lastBlockedReason === 'contract-mismatch') {
      tags.push(`blocked: ${r.lastBlockedReason}`);
    }
    if (r.attemptCount > 0 && r.attemptCount >= maxAttemptsPerFinding - 1) {
      tags.push(`attempt ${r.attemptCount}/${maxAttemptsPerFinding} — final attempt before fast-fail`);
    }
    if (r.disputeCount >= MAX_STAGE4_DISPUTES_PER_FINDING && r.status !== 'disputed') {
      tags.push('prior dispute REAFFIRMED by auditor — do NOT re-dispute; apply a concrete fix');
    }
    const paths = r.repairPaths.length > 0 ? ` [paths: ${r.repairPaths.join(', ')}]` : '';
    const note = r.lastBlockedNote ? ` — ${r.lastBlockedNote}` : '';
    lines.push(`- \`${r.findingId}\` (${tags.join('; ')})${paths}${note}`);
  }
  return lines.join('\n');
}

/**
 * Format a crisp, actionable fast-fail error message when one or more blocking
 * Stage 4 findings exceed `stage4MaxAttemptsPerFinding`.
 */
export function formatExhaustedStage4FindingsError(
  prefix: string,
  roundLabel: string,
  maxAttemptsPerFinding: number,
  exhaustedRecords: readonly Stage4FindingRecord[],
): string {
  const details = exhaustedRecords.map((r) => {
    const parts: string[] = [
      `${r.findingId} (${r.attemptCount}/${maxAttemptsPerFinding} attempts, gate=${r.gateName})`,
    ];
    if (r.lastBlockedReason) {
      parts.push(`blocked=${r.lastBlockedReason}${r.lastBlockedNote ? `: ${r.lastBlockedNote}` : ''}`);
    }
    if (r.disputeCount > 0) {
      parts.push(
        `disputes=${r.disputeCount}${r.disputeReason ? ` (${r.disputeReason})` : ''}`,
      );
    }
    if (r.repairPaths.length > 0) {
      parts.push(`paths=[${r.repairPaths.join(', ')}]`);
    }
    return parts.join(' ');
  });
  return `${prefix}: exceeded stage4MaxAttemptsPerFinding (${maxAttemptsPerFinding}) (${roundLabel}) for ${exhaustedRecords.length} stuck finding(s): ${details.join('; ')}`;
}
