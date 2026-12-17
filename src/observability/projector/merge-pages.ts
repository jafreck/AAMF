import type { EntityInspectionPayload } from '../inspector/types.js';
import type { HistoryPayload, TimelinePayload } from './types.js';

export function mergeHistoryPage(previous: HistoryPayload, next: HistoryPayload): HistoryPayload {
  return {
    ...next,
    invocations: [...previous.invocations, ...next.invocations],
    failures: [...previous.failures, ...next.failures],
    sessions: [...next.sessions, ...previous.sessions],
    safePoints: [...next.safePoints, ...previous.safePoints],
    recoveries: [...(next.recoveries ?? []), ...(previous.recoveries ?? [])],
    generations: [...(next.generations ?? []), ...(previous.generations ?? [])],
    obligations: { counts: next.obligations.counts, items: [...previous.obligations.items, ...next.obligations.items] },
  };
}

export function mergeTimelinePage(previous: TimelinePayload, next: TimelinePayload): TimelinePayload {
  return {
    ...next,
    units: [...previous.units, ...next.units],
    sessions: [...next.sessions, ...previous.sessions],
    pauseGaps: [...next.pauseGaps, ...previous.pauseGaps],
  };
}

export function mergeInspectionPage(previous: EntityInspectionPayload, next: EntityInspectionPayload): EntityInspectionPayload {
  const previousGate = next.kind === 'gate' ? previous.gates[0] : undefined;
  const nextGate = next.kind === 'gate' ? next.gates[0] : undefined;
  if (previousGate && nextGate) {
    return { ...next, gates: [{ ...nextGate, findings: [...previousGate.findings, ...nextGate.findings] }] };
  }
  const attempts = [...previous.attempts, ...next.attempts];
  const attemptIds = new Set(attempts.map(row => row.attemptId));
  return {
    ...next,
    invocations: [...previous.invocations, ...next.invocations],
    selectedInvocationId: previous.selectedInvocationId ?? next.selectedInvocationId,
    attempts,
    gates: [...previous.gates, ...next.gates],
    spans: [...previous.spans, ...next.spans],
    obligations: next.kind === 'unit' ? [...(previous.obligations ?? []), ...(next.obligations ?? [])] : undefined,
    trace: [...previous.trace, ...next.trace].filter(row => row.kind !== 'span' || !attemptIds.has(row.id))
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id)),
  };
}
