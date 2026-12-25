import type { Gate, Issue } from '../contracts.ts';
import { hash } from '../state/schema.ts';

export interface GateRepairObservation {
  gate: string;
  gates: string[];
  exitCode?: number;
  subject: string;
  log: string;
  diagnostics?: string;
}

export function gateDiagnostics(failed: readonly Gate[]) {
  return failed.map(gate => `${gate.name}: ${gate.diagnostics}`).join('\n');
}

export function gateObservation(gate: Gate, subject: string) {
  return { gate: gate.name, gates: [gate.name], exitCode: gate.exitCode, subject, log: hash(gate.diagnostics) };
}

export function combinedGateObservation(failed: readonly Gate[], subject: string): GateRepairObservation {
  return {
    ...gateObservation(failed[0], subject),
    gate: failed.map(gate => gate.name).join('+'),
    gates: failed.map(gate => gate.name),
    log: hash(failed.map(gate => gate.diagnostics)),
    diagnostics: gateDiagnostics(failed),
  };
}

export function gateRepairs(gates: readonly Gate[], subject: string,
  fallback?: { paths: readonly string[]; id: string }) {
  const findings: Issue[] = [];
  const evidence = new Map<string, GateRepairObservation>();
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
  if (!findings.length && fallback?.paths.length) {
    const failed = gates.filter(gate => !gate.passed);
    if (failed.length) {
      findings.push({ id: fallback.id, rawId: fallback.id, message: 'Local verification failed',
        paths: [...fallback.paths], obligations: [] });
      evidence.set(fallback.id, combinedGateObservation(failed, subject));
    }
  }
  function observation(id: string) {
    const value = evidence.get(id);
    if (!value) throw new Error(`Missing gate observation: ${id}`);
    return value;
  }
  return { findings, observation };
}
