/**
 * Stage 4 pending ownership handoff reconciliation, prompt formatting,
 * and oracle remediation finding extraction.
 *
 * @module pipeline/stages/stage4/handoff
 */

import type {
  CompilationUnitSpec,
  GateResult,
  Stage4OwnershipBlockedFinding,
  Stage4PendingSerialHandoff,
} from '../../../spec/contracts.js';
import { computeFindingId, normalizeDiagnosticMessage } from '../../../verification/index.js';
import { extractStage4FailureItems } from '../../../verification/workspace/diagnostics.js';
import { normalizeRepoRelativePath } from '../../../workspace/paths.js';

export interface ReconcileStage4PendingHandoffResult {
  /** Blocked findings whose gate was evaluated and still reports them as failing. */
  readonly activeInCurrentRound: readonly Stage4OwnershipBlockedFinding[];
  /** Blocked findings whose gate was not evaluated in this round (retained durably). */
  readonly deferredUntilGateRuns: readonly Stage4OwnershipBlockedFinding[];
  /** Blocked findings empirically cleared by verification in this round. */
  readonly cleared: readonly Stage4OwnershipBlockedFinding[];
}

/**
 * Reconcile a persisted Stage 4 ownership-blocked handoff against live
 * verification results so ONLY verification — never a worker's self-reported
 * resolution — clears pending cross-boundary repairs.
 */
export function reconcileStage4PendingHandoff(
  handoff: Stage4PendingSerialHandoff,
  roundResults: readonly GateResult[],
  units?: readonly CompilationUnitSpec[],
): ReconcileStage4PendingHandoffResult {
  const evaluatedGateNames = new Set(roundResults.map((r) => r.gateName));
  const failedGatesByName = new Map(
    roundResults.filter((r) => !r.passed).map((r) => [r.gateName, r]),
  );

  const activeFindingIdsByGate = new Map<string, Set<string>>();
  const activeSubjectsByGate = new Map<string, Set<string>>();
  const allActiveFindingIds = new Set<string>();
  const allActiveSubjects = new Set<string>();

  const addGateId = (gateName: string, id: string): void => {
    let set = activeFindingIdsByGate.get(gateName);
    if (!set) {
      set = new Set<string>();
      activeFindingIdsByGate.set(gateName, set);
    }
    set.add(id);
    allActiveFindingIds.add(id);
  };
  const addGateSubject = (gateName: string, subject: string): void => {
    const normalized = normalizeRepoRelativePath(subject) ?? subject;
    let set = activeSubjectsByGate.get(gateName);
    if (!set) {
      set = new Set<string>();
      activeSubjectsByGate.set(gateName, set);
    }
    set.add(normalized);
    allActiveSubjects.add(normalized);
  };

  for (const gate of failedGatesByName.values()) {
    if (gate.findings.length === 0) {
      addGateId(gate.gateName, `${gate.gateName}:fallback`);
    }
    for (const f of gate.findings) {
      addGateId(gate.gateName, f.id);
      addGateId(
        gate.gateName,
        computeFindingId(
          gate.gateName,
          f.category,
          f.filePath,
          normalizeDiagnosticMessage(f.message),
        ),
      );
    }
  }

  for (const item of extractStage4FailureItems(roundResults, units)) {
    addGateSubject(item.gateName, item.subject);
    if (item.findingId) addGateId(item.gateName, item.findingId);
    if (item.diagnosticFindingId) addGateId(item.gateName, item.diagnosticFindingId);
  }

  const activeInCurrentRound: Stage4OwnershipBlockedFinding[] = [];
  const deferredUntilGateRuns: Stage4OwnershipBlockedFinding[] = [];
  const cleared: Stage4OwnershipBlockedFinding[] = [];

  for (const b of handoff.blockedFindings) {
    if (b.gateName && !evaluatedGateNames.has(b.gateName)) {
      deferredUntilGateRuns.push(b);
      continue;
    }
    if (b.gateName && !failedGatesByName.has(b.gateName)) {
      cleared.push(b);
      continue;
    }

    const failedGate = b.gateName ? failedGatesByName.get(b.gateName) : undefined;
    const gateIds = b.gateName ? activeFindingIdsByGate.get(b.gateName) : allActiveFindingIds;
    const gateSubjects = b.gateName ? activeSubjectsByGate.get(b.gateName) : allActiveSubjects;

    const idMatch = Boolean(
      gateIds?.has(b.findingId)
      || (b.rawFindingId !== undefined && gateIds?.has(b.rawFindingId)),
    );
    const subjectMatch =
      b.rawFindingId === undefined
      && b.subject !== undefined
      && Boolean(gateSubjects?.has(normalizeRepoRelativePath(b.subject) ?? b.subject));
    const coarseGateMatch = Boolean(
      failedGate
      && failedGate.findings.length === 0
      && (gateSubjects?.size ?? 0) === 0,
    );

    if (idMatch || subjectMatch || coarseGateMatch) {
      activeInCurrentRound.push(b);
    } else {
      cleared.push(b);
    }
  }

  return { activeInCurrentRound, deferredUntilGateRuns, cleared };
}

export function formatPendingOwnershipHandoffSection(
  sourceRound: number,
  blockedFindings: readonly Stage4OwnershipBlockedFinding[],
): string {
  const lines: string[] = [
    `A prior parallel convergence wave (round ${sourceRound}) deferred ${blockedFindings.length} ownership-blocked finding(s) that required edits outside their assigned cluster boundaries.`,
    'You now have **full-workspace write access** on the latest merged tree (preserving sibling workers\' promoted edits). Apply the cross-boundary fixes directly in the required paths below:',
  ];
  for (const b of blockedFindings) {
    const loc = b.subject ? ` (${b.subject})` : '';
    const note = b.note ? ` — ${b.note}` : '';
    lines.push(
      `- \`${b.findingId}\`${loc} [from cluster \`${b.clusterLabel}\`]: edit ${b.requiredPaths.map((p) => `\`${p}\``).join(', ')}${note}`,
    );
  }
  return lines.join('\n');
}
