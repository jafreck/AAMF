import { stripVTControlCharacters } from 'node:util';
import type { GateResult } from '../../spec/contracts.js';
import type { DiagnosticPack } from '../diagnostic-pack.js';

const MAX_LINE_LEN = 260;

export interface GateRawStream {
  readonly label: string;
  readonly stderr: string;
  readonly stdout: string;
}

export function extractGateRawStreams(gate: GateResult): readonly GateRawStream[] {
  const streams: GateRawStream[] = [];
  const topStderr =
    typeof gate.evidence?.['stderr'] === 'string'
      ? stripVTControlCharacters(gate.evidence['stderr']).trim()
      : '';
  const topStdout =
    typeof gate.evidence?.['stdout'] === 'string'
      ? stripVTControlCharacters(gate.evidence['stdout']).trim()
      : '';
  if (topStderr || topStdout) {
    streams.push({ label: gate.gateName, stderr: topStderr, stdout: topStdout });
  }
  const outputs = gate.evidence?.['outputs'];
  if (outputs && typeof outputs === 'object' && !Array.isArray(outputs)) {
    for (const key of Object.keys(outputs as Record<string, unknown>).sort()) {
      const entry = (outputs as Record<string, unknown>)[key];
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const stderr =
        typeof rec['stderr'] === 'string' ? stripVTControlCharacters(rec['stderr']).trim() : '';
      const stdout =
        typeof rec['stdout'] === 'string' ? stripVTControlCharacters(rec['stdout']).trim() : '';
      if (stderr || stdout) {
        streams.push({ label: `${gate.gateName}:${key}`, stderr, stdout });
      }
    }
  }
  return streams;
}

export function boundLine(text: string): string {
  const clean = stripVTControlCharacters(text).replace(/\s+/g, ' ').trim();
  return clean.length > MAX_LINE_LEN ? `${clean.slice(0, MAX_LINE_LEN)}...` : clean;
}

export function formatDiagnosticExcerpt(pack: DiagnosticPack, maxChars = 600): string {
  const raw = pack.commandOutput?.trim();
  if (!raw) return '';
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars).trimEnd()}...`;
}

/**
 * Returns true iff a failed oracle gate failed strictly due to wall-clock
 * timeout(s) with zero deterministic assertion/parity mismatches, making a
 * single bounded host-contention retry worthwhile.
 */
export function isPureTimeoutOracleFailure(gate: GateResult): boolean {
  return !gate.passed && gate.findings.length > 0
    && gate.findings.every((finding) => finding.category === 'oracle-command-timeout');
}

/** Build a synthetic GateResult from a read-only AuditorOutput bound to `treeOid`. */
export function auditorOutputToGateResult(
  gateName: string,
  tier: 1 | 2 | 3,
  treeOid: string,
  durationMs: number,
  output: AuditorOutput,
): GateResult {
  const passed = !output.apiChangeRequest && auditorReportsNoBlockers(output);
  return {
    gateName,
    tier,
    passed,
    treeOid,
    durationMs,
    findings: [...output.findings],
    evidence: {
      gateKind: 'semantic-audit',
      status: passed ? 'passed' : 'failed',
      summary: output.summary,
      checkedFiles: [...output.coverage.checkedFiles],
      checkedSymbols: [...output.coverage.checkedSymbols],
      ...(output.apiChangeRequest !== undefined ? { apiChangeRequest: output.apiChangeRequest } : {}),
    },
  };
}
import { auditorReportsNoBlockers, type AuditorOutput } from '../../agents/role-schemas.js';
