import type { RecordGateResultInput, RunLedger } from '../../src/workspace/run-ledger.js';

export function recordFixtureGate(ledger: RunLedger, generation: number, gate: RecordGateResultInput, profileId?: string): void {
  const { scopeKind, scopeId, treeOid, stage, spanId } = gate;
  const execution = ledger.beginVerification(generation, {
    scopeKind, scopeId, treeOid, stage: stage ?? null, spanId: spanId ?? null, ...(profileId ? { profileId } : {}),
  });
  ledger.endVerification(generation, execution, gate.passed, [gate]);
}
