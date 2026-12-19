import type { Gate, Issue } from '../contracts.ts';
import { hash } from '../state/schema.ts';

export function gateObservation(gate: Gate, subject: string) {
  return { gate: gate.name, exitCode: gate.exitCode, subject, log: hash(gate.diagnostics) };
}

export function gateRepairs(gates: readonly Gate[], subject: string) {
  const findings: Issue[] = [];
  const evidence = new Map<string, ReturnType<typeof gateObservation>>();
  for (const gate of gates) {
    if (gate.passed || !gate.findings?.length) continue;
    const observation = gateObservation(gate, subject);
    for (const finding of gate.findings) {
      const id = `gate-${hash([gate.name, finding.id])}`;
      if (evidence.has(id)) throw new Error(`Duplicate finding: ${gate.name}/${finding.id}`);
      findings.push({ ...finding, id, rawId: finding.rawId ?? finding.id });
      evidence.set(id, observation);
    }
  }
  function observation(id: string) {
    const value = evidence.get(id);
    if (!value) throw new Error(`Missing gate observation: ${id}`);
    return value;
  }
  return { findings, observation };
}
