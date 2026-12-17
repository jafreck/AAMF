import { stripVTControlCharacters } from 'node:util';
import { posix } from 'node:path';
import type { CompilationUnitSpec, GateResult } from '../../spec/contracts.js';
import { computeFindingId, normalizeDiagnosticMessage } from '../diagnostic-pack.js';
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
  /** Present only when extracted from a concrete failure message (never synthetic overflow labels). */
  readonly specificReason?: string;
  readonly rawLine: string;
}

const GENERIC_PATH_PREFIXES = new Set([
  'src',
  'lib',
  'pkg',
  'pkgs',
  'packages',
  'crates',
  'modules',
  'internal',
  'cmd',
  'test',
  'tests',
  'spec',
  'specs',
  '__tests__',
]);

const SKIP_SUMMARY_LINE_RE =
  /^(?:\.{3}\s*\(\d+\s+more\b|test result:\s*(?:ok|FAILED)\b|failures:\s*$|\d+\s+errors?\s+out\s+of\b)/i;

const BRACKET_FAIL_RE =
  /^\[[^\]]*\bFAIL(?:ED)?\b[^\]]*\]\s+(\S+)(?:\s*\([^)]*\))?(?:\s*:\s*(.*)|\s+(.*))?$/i;
const CARGO_TEST_FAIL_RE = /^test\s+(\S+)\s+\.\.\.\s+FAILED\b(.*)$/;
const GO_TEST_FAIL_RE = /^---\s+FAIL:\s+(\S+)(.*)$/;
const GENERIC_FAIL_RE = /^(?:FAILED|FAIL|✗|✕)\s+(\S+)(?:\s*[-:]\s*(.*)|\s+(.*))?$/;
const COMPILER_ERROR_RE = /^error(?:\[([A-Z0-9]+)\])?:\s+(.+)$/;
const GROUPED_OVERFLOW_RE = /^\s{2,}([A-Za-z0-9_.* -]+?)\s*\((\d+)\):\s*(.+)$/;
const OVERFLOW_TOKEN_RE = /^[\w./:@-]{2,}$/;

/**
 * Strip volatile per-run noise (worktree/lease/scratch paths, PIDs, durations,
 * and timestamps) before hashing Stage 4 failure signatures or normalizing
 * failure reasons so identical failures across different lease directories compare equal.
 */
export function normalizeStage4DiagnosticText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n/g, '\n')
    // Normalize lease/worktree/diagnostics paths while preserving trailing relative paths
    .replace(/(?:[A-Za-z]:)?(?:[/\\][^\s:'"`)\]]*)?[/\\](?:worktrees|leases)[/\\][^/\\\s:'"`)\]]+/g, '<WORKTREE>')
    .replace(/(?:[A-Za-z]:)?(?:[/\\][^\s:'"`)\]]*)?[/\\]stage[45]-diagnostics[/\\][^/\\\s:'"`)\]]+[/\\]round-\d+/g, '<DIAG_DIR>')
    .replace(/\/var\/folders\/[^\s:'"`)\]]+\/T\/[^/\s:'"`)\]]+/g, '<TMP_DIR>')
    .replace(/\/(?:private\/)?tmp\/[^/\s:'"`)\]]+/g, '<TMP_DIR>')
    .replace(/\bstage[45]-(?:verify|oracle|verified|final|resolver|audit|wave|wp)-[A-Za-z0-9._-]+/g, '<LEASE_ID>')
    // Normalize PIDs
    .replace(/\b(?:pid|process(?:\s+id)?)\s*[:=#]\s*\d+\b/gi, 'pid=<PID>')
    .replace(/\(\s*pid\s+\d+\s*\)/gi, '(pid <PID>)')
    // Normalize timestamps (ISO-8601 and HH:MM:SS(.fff))
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<TIMESTAMP>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?\b/g, '<TIME>')
    // Normalize elapsed durations (e.g. `in 1.45s`, `12.3ms`, `Duration 2.10s`, `1m 04s`)
    .replace(/\b(?:duration|elapsed|time)\s*[:=]?\s*\d+(?:\.\d+)?\s*(?:ms|s|m)\b/gi, '<DUR>')
    .replace(/\bin\s+\d+(?:\.\d+)?\s*(?:ms|s|m|us|µs|ns)\b/gi, 'in <DUR>')
    .replace(/\b\d+m\s*\d+(?:\.\d+)?s\b/gi, '<DUR>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|us|µs|ns)\b/gi, '<DUR>')
    .trim();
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

export function normalizeFailureReason(reason: string): string {
  return normalizeStage4DiagnosticText(reason)
    .replace(/:\d+(?::\d+)?\b/g, ':<LINE>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<HEX>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\btimed?\s*out(?:\s+after\s+(?:<dur>|\d+(?:\.\d+)?\s*(?:ms|s|m)\b)|\b)/g, 'timed out')
    .slice(0, 120);
}

function matchCompilationUnit(
  subject: string,
  rawLine: string,
  units: readonly CompilationUnitSpec[] | undefined,
  stem?: string,
): CompilationUnitSpec | undefined {
  if (!units || units.length === 0) return undefined;
  const haystacks = [subject.replaceAll('\\', '/'), rawLine.replaceAll('\\', '/')];
  // Prefer longest targetPath match first, then exact unit ID token match, then generic family stem match
  const sortedByPath = [...units].sort((a, b) => b.targetPath.length - a.targetPath.length);
  for (const unit of sortedByPath) {
    const normPath = posix.normalize(unit.targetPath.replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');
    if (!normPath || normPath === '.') continue;
    for (const h of haystacks) {
      if (h === normPath || h.includes(`${normPath}/`) || h.endsWith(`/${normPath}`)) {
        return unit;
      }
    }
  }
  const sortedById = [...units].sort((a, b) => b.id.length - a.id.length);
  for (const unit of sortedById) {
    const escaped = unit.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tokenRe = new RegExp(`(?:^|[^A-Za-z0-9_-])${escaped}(?:$|[^A-Za-z0-9_-])`);
    if (tokenRe.test(haystacks[0]!)) {
      return unit;
    }
  }
  if (stem) {
    const stemMatch = sortedById.find((u) => u.id.toLowerCase() === stem);
    if (stemMatch) {
      return stemMatch;
    }
  }
  return undefined;
}

/**
 * Derive a generic subsystem/family stem from an arbitrary test, path, or
 * symbol identifier without any language- or repo-specific hardcoding.
 */
export function deriveGenericFamilyStem(subject: string): string {
  const cleaned = subject.replaceAll('\\', '/').replace(/^['"`(]+|['"`),:;]+$/g, '').trim();
  if (!cleaned) return 'general';

  // Split path segments and choose the most informative stem
  const pathParts = cleaned.split('/').filter(Boolean);
  let candidate = pathParts[pathParts.length - 1] ?? cleaned;
  if (pathParts.length >= 2) {
    const meaningfulDir = pathParts.slice(0, -1).find((seg) => !GENERIC_PATH_PREFIXES.has(seg.toLowerCase()));
    if (meaningfulDir && !/^\.+$/.test(meaningfulDir)) {
      candidate = meaningfulDir;
    }
  }

  // Strip common compound module/test separators (keep leading module or test stem)
  const colonParts = candidate.split('::').filter(Boolean);
  if (colonParts.length > 1) {
    const nonGeneric = colonParts.find((seg) => !GENERIC_PATH_PREFIXES.has(seg.toLowerCase()));
    candidate = nonGeneric ?? colonParts[0]!;
  }

  // Strip file extension(s) such as `.test`, `.spec.ts`, `.rs`, `.sqllogictest`
  candidate = candidate.replace(/(?:\.(?:test|spec))?\.[A-Za-z0-9]{1,14}$/, '');

  const lower = candidate.toLowerCase();
  const tokens = lower.split(/[_.-]+/).filter(Boolean);
  let stem = tokens[0] ?? lower;
  if ((stem === 'test' || stem === 'spec') && tokens.length > 1) {
    stem = tokens[1]!;
  }

  // Preserve versioned family prefixes like `fts3aa` -> `fts3`, `http2client` -> `http2`, `utf8decode` -> `utf8`
  const versionedMatch = /^([a-z]{2,}\d+)[a-z]/.exec(stem);
  if (versionedMatch?.[1]) {
    return versionedMatch[1];
  }

  // Otherwise strip trailing test numbering (`alter2` -> `alter`, `window1` -> `window`, `json101` -> `json`)
  const stripped = stem.replace(/\d+$/, '');
  return stripped.length >= 2 ? stripped : (stem || 'general');
}

function parseDetailedFailureLine(
  line: string,
): { readonly subject: string; readonly reason: string } | undefined {
  const trimmed = line.trim();
  if (!trimmed || SKIP_SUMMARY_LINE_RE.test(trimmed)) return undefined;

  const bracket = BRACKET_FAIL_RE.exec(trimmed);
  if (bracket?.[1]) {
    return {
      subject: bracket[1],
      reason: (bracket[2] ?? bracket[3] ?? '').trim() || trimmed,
    };
  }

  const cargo = CARGO_TEST_FAIL_RE.exec(trimmed);
  if (cargo?.[1]) {
    return {
      subject: cargo[1],
      reason: (cargo[2] ?? '').trim() || 'test failed',
    };
  }

  const goTest = GO_TEST_FAIL_RE.exec(trimmed);
  if (goTest?.[1]) {
    return {
      subject: goTest[1],
      reason: (goTest[2] ?? '').trim() || 'test failed',
    };
  }

  const generic = GENERIC_FAIL_RE.exec(trimmed);
  if (generic?.[1] && !generic[1].startsWith('(') && !/^\d+$/.test(generic[1])) {
    return {
      subject: generic[1],
      reason: (generic[2] ?? generic[3] ?? '').trim() || trimmed,
    };
  }

  const compiler = COMPILER_ERROR_RE.exec(trimmed);
  if (compiler?.[2]) {
    return {
      subject: compiler[1] ? `error[${compiler[1]}]` : 'compiler-error',
      reason: compiler[2].trim(),
    };
  }

  return undefined;
}

function parseGroupedOverflowLine(
  rawLine: string,
): { readonly label: string; readonly subjects: readonly string[]; readonly specificReason?: string } | undefined {
  const match = GROUPED_OVERFLOW_RE.exec(rawLine);
  if (!match?.[1] || !match[3]) return undefined;
  const label = match[1].trim();
  const listRaw = match[3].replace(/\.\.\.\s*\(\+\d+\s+more\)\s*$/i, '').trim();
  if (!listRaw) return undefined;

  const tokens = listRaw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && OVERFLOW_TOKEN_RE.test(s) && /[./_:-]/.test(s));
  if (tokens.length === 0) return undefined;

  const specificReason = /timed?\s*out/i.test(label) ? 'timed out' : undefined;
  return { label, subjects: tokens, ...(specificReason ? { specificReason } : {}) };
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
  if (failedGates.length === 0) return [];

  const items: Stage4FailureItem[] = [];
  const seenKeys = new Set<string>();

  const pushItem = (item: Omit<Stage4FailureItem, 'family' | 'targetUnit' | 'targetUnits'> & {
    readonly forcedUnitId?: string;
    readonly dedupId?: string;
  }): void => {
    const dedupKey = item.dedupId
      ? `${item.gateName}\0id:${item.dedupId}`
      : `${item.gateName}\0${item.subject}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);

    const repairPaths = item.repairPaths?.length ? effectiveRepairPaths(item) : [];
    let targetUnit: string | undefined;
    let targetUnits: string[] | undefined;
    let family: string;

    if (repairPaths.length > 0 && !item.forcedUnitId) {
      const repairUnitSet = new Set<string>();
      for (const rp of repairPaths) {
        const matched = matchPathToCompilationUnit(rp, units);
        if (matched) repairUnitSet.add(matched.id);
      }
      const resolvedUnits = [...repairUnitSet].sort();
      if (resolvedUnits.length === 1) {
        targetUnit = resolvedUnits[0];
        targetUnits = resolvedUnits;
        family = `unit:${targetUnit}`;
      } else if (resolvedUnits.length > 1) {
        targetUnit = resolvedUnits[0];
        targetUnits = resolvedUnits;
        family = `units:${resolvedUnits.join('+')}`;
      } else {
        family = deriveGenericFamilyStem(repairPaths[0]!);
      }
    } else {
      const stem = deriveGenericFamilyStem(item.subject);
      const fileUnit = item.filePath ? matchPathToCompilationUnit(item.filePath, units) : undefined;
      const matchedUnit = item.forcedUnitId
        ? units?.find((u) => u.id === item.forcedUnitId)
        : fileUnit ?? matchCompilationUnit(item.subject, item.rawLine, units, stem);
      targetUnit = matchedUnit?.id ?? item.forcedUnitId;
      if (targetUnit) targetUnits = [targetUnit];
      family = targetUnit ? `unit:${targetUnit}` : stem;
    }

    const normFilePath = item.filePath ? normalizeRepoRelativePath(item.filePath) : undefined;
    items.push({
      gateName: item.gateName,
      subject: item.subject,
      family,
      ...(targetUnit ? { targetUnit } : {}),
      ...(targetUnits && targetUnits.length > 0 ? { targetUnits } : {}),
      ...(item.findingId ? { findingId: item.findingId } : {}),
      ...(item.diagnosticFindingId ? { diagnosticFindingId: item.diagnosticFindingId } : {}),
      ...(normFilePath ? { filePath: normFilePath } : {}),
      ...(repairPaths.length > 0 ? { repairPaths } : {}),
      reason: item.reason,
      ...(item.specificReason ? { specificReason: item.specificReason } : {}),
      rawLine: boundLine(item.rawLine),
    });
  };

  for (const gate of failedGates) {
    const beforeCount = items.length;
    const streams = extractGateRawStreams(gate);
    const overflowLines: string[] = [];

    for (const stream of streams) {
      const combinedLines = [
        ...(stream.stderr ? stream.stderr.split(/\r?\n/) : []),
        ...(stream.stdout ? stream.stdout.split(/\r?\n/) : []),
      ];
      for (const rawLine of combinedLines) {
        const parsed = parseDetailedFailureLine(rawLine);
        if (parsed) {
          pushItem({
            gateName: gate.gateName,
            subject: parsed.subject,
            reason: parsed.reason,
            specificReason: parsed.reason,
            rawLine,
          });
        } else if (GROUPED_OVERFLOW_RE.test(rawLine)) {
          overflowLines.push(rawLine);
        }
      }
    }

    // Second pass: expand grouped summary lines for overflow subjects not already listed individually
    if (items.length > beforeCount) {
      for (const rawLine of overflowLines) {
        const grouped = parseGroupedOverflowLine(rawLine);
        if (!grouped) continue;
        for (const subject of grouped.subjects) {
          pushItem({
            gateName: gate.gateName,
            subject,
            reason: grouped.specificReason ?? `failed in group ${grouped.label}`,
            ...(grouped.specificReason ? { specificReason: grouped.specificReason } : {}),
            rawLine: `${grouped.label}: ${subject}`,
          });
        }
      }
    }

    // Fallback to structured gate findings when raw streams yielded no individual failure lines
    if (items.length === beforeCount) {
      for (const finding of gate.findings) {
        const subject = finding.filePath
          ? (finding.line !== undefined ? `${finding.filePath}:${finding.line}` : finding.filePath)
          : finding.id;
        const diagnosticFindingId = computeFindingId(
          gate.gateName,
          finding.category,
          finding.filePath,
          normalizeDiagnosticMessage(finding.message),
        );
        pushItem({
          gateName: gate.gateName,
          subject,
          dedupId: finding.id,
          findingId: finding.id,
          diagnosticFindingId,
          ...(finding.filePath ? { filePath: finding.filePath } : {}),
          ...(finding.repairPaths && finding.repairPaths.length > 0
            ? { repairPaths: finding.repairPaths }
            : {}),
          reason: finding.message,
          specificReason: finding.message,
          rawLine: `[${finding.category}] ${subject} (${finding.id}): ${finding.message}`,
        });
      }
    }
  }

  return items;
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
  if (gate.passed) return false;
  if (gate.evidence?.['timedOut'] === true) return true;
  const items = extractStage4FailureItems([gate]);
  if (items.length > 0) {
    return items.every(
      (item) =>
        item.specificReason !== undefined
        && normalizeFailureReason(item.specificReason) === 'timed out',
    );
  }
  if (gate.findings.length > 0) {
    return gate.findings.every((f) => /\btimed?\s*out\b/i.test(f.message));
  }
  return false;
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
