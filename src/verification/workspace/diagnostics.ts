import { stripVTControlCharacters } from 'node:util';
import type { CompilationUnitSpec, GateResult } from '../../spec/contracts.js';
import { computeFindingId } from '../diagnostic-pack.js';
import type { DiagnosticPack } from '../diagnostic-pack.js';
import { effectiveRepairPaths, matchPathToCompilationUnit, normalizeRepoRelativePath } from '../../workspace/paths.js';

const MAX_LINE_LEN = 260;

export interface GateRawStream {
  readonly label: string;
  readonly stderr: string;
  readonly stdout: string;
}

export interface Stage4FailureItem {
  readonly gateName: string;
  readonly subject: string;
  readonly family: string;
  readonly targetUnit?: string;
  readonly targetUnits?: readonly string[];
  readonly findingId?: string;
  readonly diagnosticFindingId?: string;
  readonly filePath?: string;
  readonly repairPaths?: readonly string[];
  readonly reason: string;
  readonly rawLine: string;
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
 * Extract structured failure items from failing Stage 4 gate results.
 */
export function extractStage4FailureItems(
  results: readonly GateResult[],
  units?: readonly CompilationUnitSpec[],
): readonly Stage4FailureItem[] {
  const failedGates = results.filter((r) => !r.passed);
  return failedGates.flatMap((gate) => {
    const findings = gate.findings.length > 0 ? gate.findings : [{
      id: `${gate.gateName}:fallback`, category: 'unscoped-gate-failure',
      severity: 'critical' as const, message: `Gate '${gate.gateName}' failed without a structured finding`,
    }];
    return findings.map((finding) => {
      const repairPaths = effectiveRepairPaths(finding);
      const targetUnits = [...new Set(repairPaths.flatMap((path) => {
        const unit = matchPathToCompilationUnit(path, units);
        return unit ? [unit.id] : [];
      }))].sort();
      const filePath = finding.filePath ? normalizeRepoRelativePath(finding.filePath) : undefined;
      const subject = filePath ? `${filePath}${finding.line === undefined ? '' : `:${finding.line}`}` : finding.id;
      const family = targetUnits.length === 1 ? `unit:${targetUnits[0]}`
        : targetUnits.length > 1 ? `units:${targetUnits.join('+')}`
          : repairPaths.length ? `paths:${JSON.stringify(repairPaths)}` : 'unscoped';
      return {
        gateName: gate.gateName, subject, family, findingId: finding.id, diagnosticFindingId: computeFindingId(gate.gateName, finding),
        ...(targetUnits.length > 0 ? { targetUnit: targetUnits[0], targetUnits } : {}),
        ...(filePath ? { filePath } : {}),
        ...(repairPaths.length ? { repairPaths } : {}),
        reason: finding.message, rawLine: boundLine(finding.message),
      };
    });
  });
}

/**
 * Format failed Stage 4 gate findings and raw stdout/stderr streams, optionally
 * capped to `maxChars` for prompt injection.
 */
export function formatFullStage4Diagnostics(
  results: readonly GateResult[],
  maxChars?: number,
): string {
  const failed = results.filter((r) => !r.passed);
  const sections: string[] = [];
  for (const gate of failed) {
    const lines: string[] = [
      `=== Gate: ${gate.gateName} (tier ${gate.tier}, ${gate.findings.length} finding(s)) ===`,
    ];
    if (gate.findings.length > 0) {
      lines.push('--- Findings ---');
      for (const f of gate.findings) {
        const loc = f.filePath
          ? f.line !== undefined
            ? ` (${f.filePath}:${f.line})`
            : ` (${f.filePath})`
          : '';
        lines.push(
          `[${f.severity.toUpperCase()}/${f.category}] ${f.id}${loc}: ${stripVTControlCharacters(f.message)}`,
        );
        if (f.suggestedFix) {
          lines.push(`  Suggested fix: ${stripVTControlCharacters(f.suggestedFix)}`);
        }
      }
    }
    for (const stream of extractGateRawStreams(gate)) {
      if (stream.stderr) {
        lines.push(`--- ${stream.label} stderr ---`, stream.stderr);
      }
      if (stream.stdout) {
        lines.push(`--- ${stream.label} stdout ---`, stream.stdout);
      }
    }
    sections.push(lines.join('\n'));
  }
  const combined = `${sections.join('\n\n')}\n`;
  if (maxChars !== undefined && combined.length > maxChars) {
    return `${combined.slice(0, maxChars)}\n... [truncated]`;
  }
  return combined;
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
  output: {
    readonly passed: boolean;
    readonly summary: string;
    readonly coverage: { readonly checkedFiles: readonly string[]; readonly checkedSymbols: readonly string[] };
    readonly findings: readonly GateResult['findings'][number][];
    readonly apiChangeRequest?: unknown;
  },
): GateResult {
  return {
    gateName,
    tier,
    passed: output.passed,
    treeOid,
    durationMs,
    findings: [...output.findings],
    evidence: {
      gateKind: 'semantic-audit',
      status: output.passed ? 'passed' : 'failed',
      summary: output.summary,
      checkedFiles: [...output.coverage.checkedFiles],
      checkedSymbols: [...output.coverage.checkedSymbols],
      ...(output.apiChangeRequest !== undefined ? { apiChangeRequest: output.apiChangeRequest } : {}),
    },
  };
}
