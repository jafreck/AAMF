/**
 * Compact, bounded, deduplicated DiagnosticPack builder for retry suffixes.
 * @module verification/diagnostic-pack
 */

import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import type { GateFindingSeverity, GateResult, GateTier } from '../spec/contracts.js';

export interface DiagnosticPackOptions {
  readonly unifiedDiff?: string;
  readonly maxFindings?: number;
  readonly maxMessageChars?: number;
  readonly maxExcerptChars?: number;
  readonly maxTotalExcerptChars?: number;
  readonly maxFallbackLines?: number;
  readonly maxCommandOutputChars?: number;
}

export interface NormalizedDiagnosticFinding {
  readonly id: string;
  readonly rawId?: string;
  readonly gateName: string;
  readonly tier: GateTier;
  readonly severity: GateFindingSeverity;
  readonly category: string;
  readonly message: string;
  readonly filePath?: string;
  readonly line?: number;
  readonly repairPaths?: string[];
  readonly suggestedFix?: string;
  readonly occurrences: number;
}

export interface DiagnosticDiffExcerpt {
  readonly filePath: string;
  readonly excerpt: string;
  readonly truncated: boolean;
}

export interface DiagnosticPack {
  readonly failedGates: readonly string[];
  readonly findings: readonly NormalizedDiagnosticFinding[];
  readonly totalRawFindings: number;
  readonly deduplicatedCount: number;
  readonly truncatedFindings: number;
  readonly diffExcerpts: readonly DiagnosticDiffExcerpt[];
  readonly summary: string;
  readonly commandOutput?: string;
}

const SEVERITY_RANK: Readonly<Record<GateFindingSeverity, number>> = { critical: 0, major: 1, minor: 2 };

export const normalizeDiagnosticMessage = (message: string): string =>
  stripVTControlCharacters(message).replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();

export function computeFindingId(gateName: string, category: string, filePath: string | undefined, message: string): string {
  const payload = `${gateName}\0${category}\0${filePath ?? ''}\0${normalizeDiagnosticMessage(message)}`;
  return createHash('sha256').update(payload).digest('hex').slice(0, 12);
}

const truncateText = (text: string, maxChars: number): { text: string; truncated: boolean } =>
  text.length <= maxChars ? { text, truncated: false } : { text: `${text.slice(0, maxChars)}\n... (truncated)`, truncated: true };

function splitDiffByFile(unifiedDiff: string): Map<string, string> {
  const byFile = new Map<string, string[]>();
  let currentPath: string | undefined;
  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      currentPath = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)?.[2]?.replace(/^\.\//, '');
      if (currentPath && !byFile.has(currentPath)) byFile.set(currentPath, [line]);
      continue;
    }
    if (line.startsWith('+++ ') && !currentPath) {
      const raw = line.slice(4).split('\t')[0]!.trim().replace(/^b\//, '').replace(/^\.\//, '');
      if (raw && raw !== '/dev/null') {
        currentPath = raw;
        if (!byFile.has(currentPath)) byFile.set(currentPath, []);
      }
    }
    if (currentPath) byFile.get(currentPath)!.push(line);
  }
  return new Map(Array.from(byFile.entries(), ([p, ls]) => [p, ls.join('\n')]));
}

export interface GateRawStream {
  readonly label: string;
  readonly stderr: string;
  readonly stdout: string;
}

/** Top-level and nested (e.g. oracle `outputs[label]`) command streams, ANSI-stripped and trimmed. */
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

function formatGateStreams(gate: GateResult): string[] {
  return extractGateRawStreams(gate).flatMap((stream) => (['stderr', 'stdout'] as const)
    .filter((key) => stream[key])
    .map((key) => (stream.label === gate.gateName ? stream[key] : `[${stream.label}] ${key}:\n${stream[key]}`)));
}

function extractFallbackMessage(gate: GateResult, maxLines: number): string {
  const combined = formatGateStreams(gate).join('\n');
  return combined ? combined.split(/\r?\n/).slice(0, maxLines).join('\n') : `Gate '${gate.gateName}' failed with no diagnostic output`;
}

/** Normalize failed `GateResult`s into a compact, bounded, deduplicated `DiagnosticPack`. */
export function buildDiagnosticPack(failedGateResults: readonly GateResult[], opts?: DiagnosticPackOptions): DiagnosticPack {
  const maxFindings = opts?.maxFindings ?? 25;
  const maxMessageChars = opts?.maxMessageChars ?? 500;
  const maxExcerptChars = opts?.maxExcerptChars ?? 1200;
  const maxTotalExcerptChars = opts?.maxTotalExcerptChars ?? 4000;
  const maxFallbackLines = opts?.maxFallbackLines ?? 15;
  const maxCommandOutputChars = Math.max(0, opts?.maxCommandOutputChars ?? 8000);

  const onlyFailed = failedGateResults.filter((g) => !g.passed);
  const failedGates = Array.from(new Set(onlyFailed.map((g) => g.gateName)));
  const deduped = new Map<string, { id: string; rawId?: string; gateName: string; tier: GateTier; severity: GateFindingSeverity; category: string; message: string; filePath?: string; line?: number; repairPaths?: string[]; suggestedFix?: string; occurrences: number }>();
  let totalRawFindings = 0;

  for (const gate of onlyFailed) {
    const rawList = gate.findings.length > 0
      ? gate.findings
      : [{ id: `${gate.gateName}:fallback`, severity: 'critical' as const, category: 'gate-failure', message: extractFallbackMessage(gate, maxFallbackLines) }];
    for (const finding of rawList) {
      totalRawFindings++;
      const normMsg = normalizeDiagnosticMessage(finding.message);
      const id = computeFindingId(gate.gateName, finding.category, finding.filePath, normMsg);
      const findingRepairPaths =
        'repairPaths' in finding && Array.isArray(finding.repairPaths) && finding.repairPaths.length > 0
          ? [...new Set(finding.repairPaths)].sort()
          : undefined;
      const existing = deduped.get(id);
      if (existing) {
        existing.occurrences++;
        if (SEVERITY_RANK[finding.severity] < SEVERITY_RANK[existing.severity]) existing.severity = finding.severity;
        if (!existing.rawId && finding.id) existing.rawId = finding.id;
        if (existing.line === undefined && finding.line !== undefined) existing.line = finding.line;
        if (findingRepairPaths) {
          existing.repairPaths = [...new Set([...(existing.repairPaths ?? []), ...findingRepairPaths])].sort();
        }
        if (!existing.suggestedFix && finding.suggestedFix) existing.suggestedFix = finding.suggestedFix;
      } else {
        deduped.set(id, {
          id,
          ...(finding.id ? { rawId: finding.id } : {}),
          gateName: gate.gateName,
          tier: gate.tier,
          severity: finding.severity,
          category: finding.category,
          message: truncateText(normMsg, maxMessageChars).text,
          ...(finding.filePath ? { filePath: finding.filePath } : {}),
          ...(finding.line !== undefined ? { line: finding.line } : {}),
          ...(findingRepairPaths ? { repairPaths: findingRepairPaths } : {}),
          ...(finding.suggestedFix ? { suggestedFix: finding.suggestedFix } : {}),
          occurrences: 1,
        });
      }
    }
  }

  const sorted = Array.from(deduped.values()).sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.tier - b.tier || a.id.localeCompare(b.id));
  const boundedFindings = sorted.slice(0, maxFindings);
  const truncatedFindings = Math.max(0, sorted.length - boundedFindings.length);

  const diffExcerpts: DiagnosticDiffExcerpt[] = [];
  if (opts?.unifiedDiff) {
    const byFile = splitDiffByFile(opts.unifiedDiff);
    let remaining = maxTotalExcerptChars;
    for (const filePath of new Set(boundedFindings.map((f) => f.filePath).filter((p): p is string => Boolean(p)))) {
      if (remaining <= 0) break;
      const norm = filePath.replace(/^\.\//, '');
      const raw = byFile.get(norm);
      if (!raw) continue;
      const { text, truncated } = truncateText(raw, Math.min(maxExcerptChars, remaining));
      diffExcerpts.push({ filePath: norm, excerpt: text, truncated });
      remaining -= text.length;
    }
  }

  const summary = failedGates.length === 0
    ? 'No failed gates.'
    : `${failedGates.length} failed gate(s) [${failedGates.join(', ')}]: ${sorted.length} unique finding(s) (${totalRawFindings} total${truncatedFindings > 0 ? `, ${truncatedFindings} omitted` : ''})`;

  const rawCommandOutput = onlyFailed.flatMap((gate) => {
    const output = formatGateStreams(gate);
    return output.length > 0 ? [`[${gate.gateName}]\n${output.join('\n')}`] : [];
  }).join('\n\n');
  let commandOutput = rawCommandOutput.slice(0, maxCommandOutputChars);
  if (rawCommandOutput.length > maxCommandOutputChars) {
    const marker = '\n... (command output truncated) ...\n';
    const available = Math.max(0, maxCommandOutputChars - marker.length);
    const head = Math.floor(available / 2);
    commandOutput = available > 0
      ? rawCommandOutput.slice(0, head) + marker + rawCommandOutput.slice(-(available - head))
      : marker.slice(0, maxCommandOutputChars);
  }

  return {
    failedGates, findings: boundedFindings, totalRawFindings, deduplicatedCount: sorted.length,
    truncatedFindings, diffExcerpts, summary,
    ...(commandOutput ? { commandOutput } : {}),
  };
}
