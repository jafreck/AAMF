/**
 * Deterministic Stage 4 failure extraction, family clustering, and safe
 * parallel convergence waves ("Cluster -> Parallel Isolated Warm Worktrees ->
 * Serialized 3-Way Merge").
 *
 * 100% repository- and language-agnostic.
 *
 * @module pipeline/stage4-waves
 */

import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ResolverOutput } from '../agents/index.js';
import { applyOfflineVerifyFlag } from '../languages/registry.js';
import type {
  CompilationUnitSpec,
  GateFinding,
  GateResult,
  Stage4OwnershipBlockedFinding,
} from '../spec/contracts.js';
import {
  GateRunner,
  bindGate,
  computeFindingId,
  createCommandGate,
  normalizeDiagnosticMessage,
  type BoundGateStep,
  type DiagnosticPack,
  type NormalizedDiagnosticFinding,
} from '../verification/index.js';
import type { WorktreeLease } from '../workspace/index.js';
import type { SpanStatus } from '../workspace/run-ledger.js';
import {
  buildChangedManifestPolicySteps,
  buildSourceContextSection,
  mergeCandidateWithResolution,
  snapshotWithManifestAwareLockfiles,
} from './remediation-batch.js';
import {
  buildStage4WorkspaceUnitPrefix,
  runWithSpan,
  type PipelineContext,
} from './types.js';

const MIN_PARALLEL_WAVE_ITEMS = 4;
const DOMINANT_BLOCKER_THRESHOLD = 0.6;
const MAX_ITEMS_PER_CLUSTER_PROMPT = 30;
const MAX_FINDINGS_PER_CLUSTER_PROMPT = 30;
const MAX_LINE_LEN = 260;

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

export interface Stage4FailureFamilyGroup {
  readonly family: string;
  readonly targetUnits: readonly string[];
  readonly repairPaths?: readonly string[];
  readonly count: number;
  readonly subjects: readonly string[];
  readonly sampleReasons: readonly string[];
}

export interface Stage4FailureCluster {
  readonly clusterIndex: number;
  readonly clusterId: string;
  readonly label: string;
  readonly families: readonly string[];
  readonly targetUnits: readonly string[];
  readonly items: readonly Stage4FailureItem[];
  readonly summary: string;
}

export interface DominantBlockerInfo {
  readonly reason: string;
  readonly count: number;
  readonly totalReasoned: number;
  readonly ratio: number;
}

export interface Stage4FailurePartition {
  readonly totalItems: number;
  readonly families: readonly Stage4FailureFamilyGroup[];
  readonly clusters: readonly Stage4FailureCluster[];
  readonly fallbackReason?:
    | 'width-below-two'
    | 'too-few-items'
    | 'too-few-families'
    | 'overlapping-repair-footprints'
    | 'dominant-global-blocker';
  readonly dominantBlocker?: DominantBlockerInfo;
}

export interface PartitionStage4FailureClustersInput {
  readonly results: readonly GateResult[];
  readonly maxClusters: number;
  readonly units?: readonly CompilationUnitSpec[];
}

export type Stage4WaveClusterOutcomeStatus =
  | 'merged'
  | 'conflicted'
  | 'regressed'
  | 'no-edits'
  | 'failed';

export interface Stage4WaveClusterOutcome {
  readonly clusterId: string;
  readonly clusterIndex: number;
  readonly label: string;
  readonly status: Stage4WaveClusterOutcomeStatus;
  readonly invocationId?: string;
  readonly model?: string;
  readonly durationMs?: number;
  readonly costUsd?: number;
  readonly conflictedPaths?: readonly string[];
  readonly failedGates?: readonly string[];
  readonly lintRescued?: boolean;
  readonly mergeResolved?: boolean;
  readonly ownershipBlockedFindings?: readonly Stage4OwnershipBlockedFinding[];
  readonly summary?: string;
  readonly error?: string;
}

export interface Stage4ParallelWaveInput {
  readonly ctx: PipelineContext;
  readonly attempt: number;
  readonly sessionAttempt?: number;
  readonly maxAttempts: number;
  readonly roundLabel?: string;
  readonly verifiedCommit: string;
  readonly verifiedTree: string;
  readonly clusters: readonly Stage4FailureCluster[];
  readonly pack: DiagnosticPack;
  /** Optional untruncated findings list used for cluster filtering when `pack.truncatedFindings > 0`. */
  readonly allFindings?: readonly NormalizedDiagnosticFinding[];
  readonly roundDiagDir: string;
  readonly diagLogPath: string;
  readonly failureSummaryPath: string;
  readonly failureManifestPath: string;
  readonly stage4CacheKey: string;
  readonly parentSpanId?: string;
}

export interface Stage4ParallelWaveResult {
  readonly mergedCommit: string;
  readonly mergedTree: string;
  readonly promotedCount: number;
  readonly skippedCount: number;
  readonly noEditCount: number;
  readonly failedCount: number;
  readonly candidateCount: number;
  readonly ownershipBlockedFindings: readonly Stage4OwnershipBlockedFinding[];
  readonly outcomes: readonly Stage4WaveClusterOutcome[];
}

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

/**
 * Returns true iff all deterministic workspace gates (build, lint, test) in
 * `results` passed and at least one gate failed overall.
 */
export function areDeterministicGatesPassing(results: readonly GateResult[]): boolean {
  if (!results.some((r) => !r.passed)) return false;
  for (const r of results) {
    const gateKind = r.evidence?.['gateKind'];
    const isDeterministic =
      gateKind === 'build'
      || gateKind === 'lint'
      || gateKind === 'test'
      || /-(?:build|lint|test)$/.test(r.gateName);
    if (isDeterministic && !r.passed) {
      return false;
    }
  }
  return true;
}

function normalizeFailureReason(reason: string): string {
  return normalizeStage4DiagnosticText(reason)
    .replace(/:\d+(?::\d+)?\b/g, ':<LINE>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<HEX>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\btimed?\s*out(?:\s+after\s+(?:<dur>|\d+(?:\.\d+)?\s*(?:ms|s|m)\b)|\b)/g, 'timed out')
    .slice(0, 120);
}

/**
 * Validate and normalize a repository-relative POSIX path, rejecting empty,
 * absolute, Windows-drive, NUL-containing, or parent-traversal (`..`) paths.
 */
export function normalizeRepoRelativePath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  const slashes = trimmed.replaceAll('\\', '/');
  if (slashes.startsWith('/') || /^[A-Za-z]:/.test(slashes)) return undefined;
  const segments = slashes.split('/');
  if (segments.some((seg) => seg === '..')) return undefined;
  const norm = posix.normalize(slashes.replace(/^\.\//, '')).replace(/\/+$/, '');
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
    return undefined;
  }
  return norm;
}

function normalizeUniqueRepoRelativePaths(paths: readonly string[] | undefined): string[] {
  if (!paths || paths.length === 0) return [];
  const unique = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeRepoRelativePath(raw);
    if (norm) unique.add(norm);
  }
  return [...unique].sort();
}

export function matchPathToCompilationUnit(
  relPath: string,
  units: readonly CompilationUnitSpec[] | undefined,
): CompilationUnitSpec | undefined {
  if (!units || units.length === 0) return undefined;
  const normFile = normalizeRepoRelativePath(relPath);
  if (!normFile) return undefined;
  const sortedByPath = [...units].sort((a, b) => b.targetPath.length - a.targetPath.length);
  for (const unit of sortedByPath) {
    const normPath = normalizeUnitTargetPath(unit.targetPath);
    if (!normPath) continue;
    if (normFile === normPath || normFile.startsWith(`${normPath}/`)) {
      return unit;
    }
  }
  return undefined;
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

function boundLine(text: string): string {
  const clean = stripVTControlCharacters(text).replace(/\s+/g, ' ').trim();
  return clean.length > MAX_LINE_LEN ? `${clean.slice(0, MAX_LINE_LEN)}...` : clean;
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

    const repairPaths = normalizeUniqueRepoRelativePaths(item.repairPaths);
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
      const matchedUnit = item.forcedUnitId
        ? units?.find((u) => u.id === item.forcedUnitId)
        : matchCompilationUnit(item.subject, item.rawLine, units, stem);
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

function buildClusterSummary(
  label: string,
  families: readonly string[],
  targetUnits: readonly string[],
  items: readonly Stage4FailureItem[],
): string {
  const lines: string[] = [
    `### Assigned Cluster \`${label}\` (${items.length} failing item(s) across ${families.length} family/families)`,
    `- Families: ${families.map((f) => `\`${f}\``).join(', ')}`,
  ];
  if (targetUnits.length > 0) {
    lines.push(`- Primary target unit(s): ${targetUnits.map((u) => `\`${u}\``).join(', ')}`);
  }
  lines.push('- Assigned failure items:');
  for (const item of items.slice(0, MAX_ITEMS_PER_CLUSTER_PROMPT)) {
    const repairSuffix =
      item.repairPaths && item.repairPaths.length > 0
        ? ` [repair: ${item.repairPaths.join(', ')}]`
        : '';
    lines.push(`  - \`${item.subject}\` (${item.gateName})${repairSuffix}: ${boundLine(item.reason)}`);
  }
  if (items.length > MAX_ITEMS_PER_CLUSTER_PROMPT) {
    lines.push(`  - ... (+${items.length - MAX_ITEMS_PER_CLUSTER_PROMPT} additional item(s); see \`failure-summary.md\`)`);
  }
  return lines.join('\n');
}

/**
 * Deterministically ($0) group Stage 4 failures by subsystem/family and bin-pack
 * them into `2..maxClusters` balanced disjoint clusters.
 *
 * Returns `clusters: []` with an explicit `fallbackReason` whenever parallel
 * execution is unsafe (width < 2, < 4 items, < 2 families, or a single
 * normalized failure reason accounts for > 60% of reasoned failure items).
 */
export function partitionStage4FailureClusters(
  input: PartitionStage4FailureClustersInput,
): Stage4FailurePartition {
  const items = extractStage4FailureItems(input.results, input.units);

  // Build family groups sorted deterministically (count desc, family name asc)
  const byFamily = new Map<string, Stage4FailureItem[]>();
  for (const item of items) {
    const list = byFamily.get(item.family);
    if (list) list.push(item);
    else byFamily.set(item.family, [item]);
  }

  const families: Stage4FailureFamilyGroup[] = [...byFamily.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([family, groupItems]) => {
      const targetUnitSet = new Set<string>();
      const repairPathSet = new Set<string>();
      for (const item of groupItems) {
        if (item.targetUnit) targetUnitSet.add(item.targetUnit);
        for (const u of item.targetUnits ?? []) targetUnitSet.add(u);
        for (const rp of item.repairPaths ?? []) repairPathSet.add(rp);
      }
      const targetUnits = [...targetUnitSet].sort();
      const repairPaths = [...repairPathSet].sort();
      const sampleReasons = [
        ...new Set(
          groupItems
            .map((i) => i.specificReason ?? i.reason)
            .map((r) => boundLine(r))
            .filter(Boolean),
        ),
      ].slice(0, 3);
      return {
        family,
        targetUnits,
        ...(repairPaths.length > 0 ? { repairPaths } : {}),
        count: groupItems.length,
        subjects: groupItems.map((i) => i.subject),
        sampleReasons,
      };
    });

  // Dominant global-blocker check over items with concrete extracted failure reasons
  const reasonedItems = items.filter((i) => i.specificReason !== undefined);
  let dominantBlocker: DominantBlockerInfo | undefined;
  if (reasonedItems.length >= 2) {
    const reasonCounts = new Map<string, number>();
    for (const item of reasonedItems) {
      const norm = normalizeFailureReason(item.specificReason!);
      if (!norm) continue;
      reasonCounts.set(norm, (reasonCounts.get(norm) ?? 0) + 1);
    }
    let topReason = '';
    let topCount = 0;
    for (const [reason, count] of reasonCounts.entries()) {
      if (count > topCount || (count === topCount && reason < topReason)) {
        topReason = reason;
        topCount = count;
      }
    }
    const ratio = topCount / reasonedItems.length;
    if (topCount >= 2 && ratio > DOMINANT_BLOCKER_THRESHOLD) {
      dominantBlocker = {
        reason: topReason,
        count: topCount,
        totalReasoned: reasonedItems.length,
        ratio: Number(ratio.toFixed(3)),
      };
    }
  }

  if (input.maxClusters < 2) {
    return {
      totalItems: items.length,
      families,
      clusters: [],
      fallbackReason: 'width-below-two',
      ...(dominantBlocker ? { dominantBlocker } : {}),
    };
  }
  if (dominantBlocker) {
    return {
      totalItems: items.length,
      families,
      clusters: [],
      fallbackReason: 'dominant-global-blocker',
      dominantBlocker,
    };
  }
  if (items.length < MIN_PARALLEL_WAVE_ITEMS) {
    return {
      totalItems: items.length,
      families,
      clusters: [],
      fallbackReason: 'too-few-items',
    };
  }
  if (families.length < 2) {
    return {
      totalItems: items.length,
      families,
      clusters: [],
      fallbackReason: 'too-few-families',
    };
  }

  // Combine families with overlapping repair footprints (shared targetUnit or
  // overlapping explicit repairPaths) into indivisible ownership groups via
  // union-find, without merging along static compilation-unit dependencies.
  const parent = families.map((_, i) => i);
  const findRoot = (x: number): number => {
    let curr = x;
    while (parent[curr] !== curr) {
      parent[curr] = parent[parent[curr]!]!;
      curr = parent[curr]!;
    }
    return curr;
  };
  const unionIdx = (a: number, b: number): void => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const unitTargetPathById = new Map<string, string>();
  for (const unit of input.units ?? []) {
    const norm = normalizeUnitTargetPath(unit.targetPath);
    if (norm) unitTargetPathById.set(unit.id, norm);
  }

  const effectiveFootprints: string[][] = families.map((fam) => {
    const paths = new Set<string>();
    for (const u of fam.targetUnits) {
      const unitPath = unitTargetPathById.get(u);
      if (unitPath) paths.add(unitPath);
    }
    for (const rp of fam.repairPaths ?? []) {
      paths.add(rp);
    }
    for (const item of byFamily.get(fam.family) ?? []) {
      if ((!item.repairPaths || item.repairPaths.length === 0) && item.filePath) {
        paths.add(item.filePath);
      }
    }
    return [...paths].sort();
  });

  for (let i = 0; i < families.length; i++) {
    const famA = families[i]!;
    const footA = effectiveFootprints[i]!;
    for (let j = i + 1; j < families.length; j++) {
      const famB = families[j]!;
      const footB = effectiveFootprints[j]!;
      const sharesUnit = famA.targetUnits.some((u) => famB.targetUnits.includes(u));
      const sharesFootprint =
        !sharesUnit
        && footA.length > 0
        && footB.length > 0
        && footA.some((pa) => footB.some((pb) => pathsOverlapHierarchy(pa, pb)));
      if (sharesUnit || sharesFootprint) {
        unionIdx(i, j);
      }
    }
  }

  const groupMap = new Map<
    number,
    {
      families: string[];
      targetUnits: Set<string>;
      items: Stage4FailureItem[];
    }
  >();
  for (let i = 0; i < families.length; i++) {
    const root = findRoot(i);
    let group = groupMap.get(root);
    if (!group) {
      group = { families: [], targetUnits: new Set<string>(), items: [] };
      groupMap.set(root, group);
    }
    const fam = families[i]!;
    group.families.push(fam.family);
    for (const u of fam.targetUnits) group.targetUnits.add(u);
    group.items.push(...byFamily.get(fam.family)!);
  }

  const ownershipGroups = [...groupMap.values()].sort(
    (a, b) =>
      b.items.length - a.items.length
      || (a.families[0] ?? '').localeCompare(b.families[0] ?? ''),
  );

  if (ownershipGroups.length < 2) {
    return {
      totalItems: items.length,
      families,
      clusters: [],
      fallbackReason: 'overlapping-repair-footprints',
    };
  }

  // Greedy LPT bin-packing: keep every ownership group intact inside a single cluster
  const clusterCount = Math.min(input.maxClusters, ownershipGroups.length);
  const buckets: Array<{
    families: string[];
    targetUnits: Set<string>;
    items: Stage4FailureItem[];
  }> = Array.from({ length: clusterCount }, () => ({
    families: [],
    targetUnits: new Set<string>(),
    items: [],
  }));

  for (const group of ownershipGroups) {
    let targetBucketIdx = 0;
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i]!.items.length < buckets[targetBucketIdx]!.items.length) {
        targetBucketIdx = i;
      }
    }
    const bucket = buckets[targetBucketIdx]!;
    bucket.families.push(...group.families);
    for (const u of group.targetUnits) bucket.targetUnits.add(u);
    bucket.items.push(...group.items);
  }

  const clusters: Stage4FailureCluster[] = buckets
    .filter((b) => b.items.length > 0)
    .map((bucket, idx) => {
      const labelTokens = [
        ...new Set(
          bucket.families.flatMap((f) =>
            f.startsWith('units:')
              ? f.slice('units:'.length).split('+')
              : [f.replace(/^unit:/, '')],
          ),
        ),
      ];
      const label = labelTokens.slice(0, 3).join('+').slice(0, 48);
      const targetUnits = [...bucket.targetUnits].sort();
      return {
        clusterIndex: idx,
        clusterId: `cluster-${idx + 1}`,
        label: label || `cluster-${idx + 1}`,
        families: bucket.families,
        targetUnits,
        items: bucket.items,
        summary: buildClusterSummary(label || `cluster-${idx + 1}`, bucket.families, targetUnits, bucket.items),
      };
    });

  return {
    totalItems: items.length,
    families,
    clusters,
  };
}

export function formatStage4FailureSummaryMarkdown(
  partition: Stage4FailurePartition,
  results: readonly GateResult[],
): string {
  const failedGates = results.filter((r) => !r.passed);
  const lines: string[] = [
    '# Stage 4 Grouped Failure Summary',
    '',
    `- Failed gates (${failedGates.length}): ${failedGates.map((g) => `\`${g.gateName}\``).join(', ') || 'none'}`,
    `- Total extracted failure items: ${partition.totalItems}`,
    `- Distinct failure families: ${partition.families.length}`,
  ];

  if (partition.dominantBlocker) {
    const pct = Math.round(partition.dominantBlocker.ratio * 100);
    lines.push(
      `- Dominant global blocker detected (${partition.dominantBlocker.count}/${partition.dominantBlocker.totalReasoned}, ${pct}%): \`${partition.dominantBlocker.reason}\``,
    );
  }

  if (partition.families.length > 0) {
    lines.push('', '## Failures by Family', '');
    for (const fam of partition.families) {
      const unitNote = fam.targetUnits.length > 0 ? ` [units: ${fam.targetUnits.join(', ')}]` : '';
      const subjectList = fam.subjects.slice(0, 12).join(', ');
      const extra = fam.subjects.length > 12 ? `, ... (+${fam.subjects.length - 12} more)` : '';
      lines.push(`- **${fam.family}** (${fam.count})${unitNote}: ${subjectList}${extra}`);
      for (const reason of fam.sampleReasons.slice(0, 2)) {
        lines.push(`  - ${reason}`);
      }
    }
  }

  if (partition.clusters.length >= 2) {
    lines.push('', '## Planned Parallel Wave Clusters', '');
    for (const c of partition.clusters) {
      lines.push(
        `- \`${c.clusterId}\` (**${c.label}**, ${c.items.length} item(s)): ${c.families.join(', ')}`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

export function buildStage4FailureManifestJson(
  partition: Stage4FailurePartition,
  results: readonly GateResult[],
): Record<string, unknown> {
  return {
    failedGates: results
      .filter((r) => !r.passed)
      .map((g) => ({
        gateName: g.gateName,
        tier: g.tier,
        findingCount: g.findings.length,
      })),
    totalItems: partition.totalItems,
    ...(partition.fallbackReason ? { fallbackReason: partition.fallbackReason } : {}),
    ...(partition.dominantBlocker ? { dominantBlocker: partition.dominantBlocker } : {}),
    families: partition.families,
    clusters: partition.clusters.map((c) => ({
      clusterId: c.clusterId,
      label: c.label,
      families: c.families,
      targetUnits: c.targetUnits,
      itemCount: c.items.length,
      subjects: c.items.map((i) => i.subject),
    })),
  };
}

/**
 * Construct the bound deterministic workspace gate steps (`build`, `lint`,
 * `test`) for a Stage 4 verification lease.
 */
export function buildStage4DeterministicGateSteps(
  ctx: PipelineContext,
  lease: WorktreeLease,
  treeOid: string,
  scopeLabel: string,
  gateEnv?: Readonly<Record<string, string | undefined>>,
): BoundGateStep[] {
  const steps: BoundGateStep[] = [];
  const offline = ctx.spec.verification.offlineVerify;
  const writableRoots = [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])];

  if (ctx.spec.target.commands.build) {
    steps.push(
      bindGate(
        createCommandGate({
          name: `${scopeLabel}-build`,
          tier: 3,
          kind: 'build',
          command: applyOfflineVerifyFlag(
            ctx.spec.target.language,
            ctx.spec.target.commands.build,
            offline,
            ctx.spec.languages,
          ),
          cwd: lease.path,
          sandbox: ctx.sandbox,
          writableRoots,
          ...(gateEnv ? { env: gateEnv } : {}),
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
        }),
        { treeOid },
        { gateKind: 'build' },
      ),
    );
  }

  if (ctx.spec.target.commands.lint) {
    steps.push(
      bindGate(
        createCommandGate({
          name: `${scopeLabel}-lint`,
          tier: 3,
          kind: 'lint',
          command: applyOfflineVerifyFlag(
            ctx.spec.target.language,
            ctx.spec.target.commands.lint,
            offline,
            ctx.spec.languages,
          ),
          cwd: lease.path,
          sandbox: ctx.sandbox,
          writableRoots,
          ...(gateEnv ? { env: gateEnv } : {}),
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
          relaxDeadCode: false,
        }),
        { treeOid },
        { gateKind: 'lint' },
      ),
    );
  }

  if (ctx.spec.target.commands.test) {
    steps.push(
      bindGate(
        createCommandGate({
          name: `${scopeLabel}-test`,
          tier: 3,
          kind: 'test',
          command: applyOfflineVerifyFlag(
            ctx.spec.target.language,
            ctx.spec.target.commands.test,
            offline,
            ctx.spec.languages,
          ),
          cwd: lease.path,
          sandbox: ctx.sandbox,
          writableRoots,
          ...(gateEnv ? { env: gateEnv } : {}),
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
        }),
        { treeOid },
        { gateKind: 'test', waiverScope: 'stage4' },
      ),
    );
  }

  return steps;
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
 * Run fast warm deterministic workspace gates (`build`, `lint`, `test` — NO
 * oracle) inside an existing warm worktree lease to guard 3-way merges during
 * a Stage 4 parallel convergence wave or remediation work package promotion.
 */
export async function runWarmDeterministicGates(
  ctx: PipelineContext,
  lease: WorktreeLease,
  treeOid: string,
  scopeLabel: string,
  extraLeadingSteps?: readonly BoundGateStep[],
): Promise<{ readonly passed: boolean; readonly results: readonly GateResult[] }> {
  const gateEnv = Object.keys(lease.env).length > 0 ? lease.env : undefined;
  const steps: BoundGateStep[] = [
    ...(extraLeadingSteps ?? []),
    ...buildStage4DeterministicGateSteps(ctx, lease, treeOid, scopeLabel, gateEnv),
  ];

  if (steps.length === 0) {
    return { passed: true, results: [] };
  }

  const runner = new GateRunner({
    failFast: true,
    waivers: ctx.spec.policy.waivers,
  });
  const summary = await runner.runAll(treeOid, steps);
  return { passed: summary.passed, results: summary.results };
}

type WaveWorkerOutcome =
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'candidate';
      readonly candidateTreeOid: string;
      readonly assignedFindings: readonly GateFinding[];
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
      readonly ownershipBlockedFindings?: readonly Stage4OwnershipBlockedFinding[];
      readonly summary?: string;
    }
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'no-edits';
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
      readonly ownershipBlockedFindings?: readonly Stage4OwnershipBlockedFinding[];
      readonly summary?: string;
    }
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'failed';
      readonly error: string;
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
    }
  | {
      readonly cluster: Stage4FailureCluster;
      readonly status: 'cancelled';
      readonly error: string;
      readonly invocationId: string;
      readonly model: string;
      readonly durationMs: number;
      readonly costUsd: number;
    };

type SpanResultSetter = (res: {
  readonly status?: Exclude<SpanStatus, 'running'>;
  readonly meta?: Record<string, unknown>;
}) => void;

async function runSpanWithMeta<T>(
  ctx: PipelineContext,
  input: Parameters<NonNullable<PipelineContext['startSpan']>>[0],
  fn: (spanId: string, setResult: SpanResultSetter) => Promise<T>,
): Promise<T> {
  if (ctx.startSpan && ctx.endSpan) {
    const spanId = ctx.startSpan(input);
    let endStatus: Exclude<SpanStatus, 'running'> = 'ok';
    let endMeta: Record<string, unknown> | undefined;
    try {
      const value = await fn(spanId, (res) => {
        if (res.status) endStatus = res.status;
        if (res.meta) endMeta = { ...(endMeta ?? {}), ...res.meta };
      });
      ctx.endSpan(spanId, endStatus, endMeta);
      return value;
    } catch (err) {
      const isCancelled =
        Boolean(ctx.signal?.aborted)
        || (err instanceof Error && /\b(?:cancelled|canceled|aborted)\b/i.test(err.message));
      ctx.endSpan(spanId, isCancelled ? 'cancelled' : 'failed', {
        ...(endMeta ?? {}),
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }
  return runWithSpan(ctx, input, (spanId) => fn(spanId, () => undefined));
}

function summarizeWorkerText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = boundLine(value);
  return trimmed.length > 0 ? trimmed : undefined;
}

export interface ClusterPathBoundaries {
  readonly ownedPaths: readonly string[];
  readonly siblingOwnedPaths: readonly string[];
}

function normalizeUnitTargetPath(targetPath: string): string | undefined {
  const norm = posix
    .normalize(targetPath.replaceAll('\\', '/').replace(/^\.\//, ''))
    .replace(/\/+$/, '');
  if (!norm || norm === '.' || norm === '..') return undefined;
  return norm;
}

function isPathUnderPrefix(filePath: string, prefix: string): boolean {
  const norm = filePath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return norm === prefix || norm.startsWith(`${prefix}/`);
}

function pathsOverlapHierarchy(a: string, b: string): boolean {
  return isPathUnderPrefix(a, b) || isPathUnderPrefix(b, a);
}

/**
 * Compute per-cluster owned target paths and exclusively sibling-owned target
 * paths from `CompilationUnitSpec.targetPath` so parallel wave workers know
 * their boundaries and merge guards can reject cross-cluster edits.
 */
export function resolveClusterPathBoundaries(
  clusters: readonly Stage4FailureCluster[],
  units?: readonly CompilationUnitSpec[],
): ReadonlyMap<number, ClusterPathBoundaries> {
  const unitPathById = new Map<string, string>();
  for (const unit of units ?? []) {
    const norm = normalizeUnitTargetPath(unit.targetPath);
    if (norm) unitPathById.set(unit.id, norm);
  }

  const ownedByCluster = new Map<number, string[]>();
  for (const cluster of clusters) {
    const owned = new Set<string>();
    for (const unitId of cluster.targetUnits) {
      const p = unitPathById.get(unitId);
      if (p) owned.add(p);
    }
    for (const item of cluster.items) {
      for (const rp of item.repairPaths ?? []) {
        const normRp = normalizeRepoRelativePath(rp);
        if (!normRp) continue;
        const alreadyCovered = [...owned].some((own) => isPathUnderPrefix(normRp, own));
        if (!alreadyCovered) owned.add(normRp);
      }
    }
    ownedByCluster.set(cluster.clusterIndex, [...owned].sort());
  }

  const result = new Map<number, ClusterPathBoundaries>();
  for (const cluster of clusters) {
    const ownedPaths = ownedByCluster.get(cluster.clusterIndex) ?? [];
    const siblingPaths = new Set<string>();
    for (const other of clusters) {
      if (other.clusterIndex === cluster.clusterIndex) continue;
      for (const otherPath of ownedByCluster.get(other.clusterIndex) ?? []) {
        if (!ownedPaths.some((own) => pathsOverlapHierarchy(own, otherPath))) {
          siblingPaths.add(otherPath);
        }
      }
    }
    result.set(cluster.clusterIndex, {
      ownedPaths,
      siblingOwnedPaths: [...siblingPaths].sort(),
    });
  }
  return result;
}

function findSiblingOwnedViolations(
  changedPaths: readonly string[],
  siblingOwnedPaths: readonly string[],
): string[] {
  if (siblingOwnedPaths.length === 0) return [];
  return changedPaths
    .filter((p) => siblingOwnedPaths.some((sib) => isPathUnderPrefix(p, sib)))
    .sort();
}

/**
 * Narrow `DiagnosticPack.findings` to findings matching a specific wave
 * cluster's owned paths, repair footprint, or item IDs/subjects, falling back
 * only to coarse/unscoped findings (never sibling-cluster owned paths) when no
 * direct match exists.
 */
export function filterFindingsForCluster<T extends GateFinding>(
  findings: readonly T[],
  cluster: Stage4FailureCluster,
  ownedPaths: readonly string[],
  siblingOwnedPaths: readonly string[] = [],
): readonly T[] {
  if (findings.length === 0) return findings;
  const isSiblingOwned = (f: GateFinding): boolean => {
    if (siblingOwnedPaths.length === 0) return false;
    const explicitRepairPaths = normalizeUniqueRepoRelativePaths(f.repairPaths);
    if (explicitRepairPaths.length > 0) {
      return explicitRepairPaths.some((rp) =>
        siblingOwnedPaths.some((sib) => isPathUnderPrefix(rp, sib)),
      );
    }
    if (!f.filePath) return false;
    const normFile = f.filePath.replaceAll('\\', '/').replace(/^\.\//, '');
    return siblingOwnedPaths.some((sib) => isPathUnderPrefix(normFile, sib));
  };
  const assignedIds = new Set<string>();
  const subjectSet = new Set<string>();
  const clusterGateNames = new Set<string>();
  for (const item of cluster.items) {
    subjectSet.add(item.subject);
    clusterGateNames.add(item.gateName);
    if (item.findingId) assignedIds.add(item.findingId);
    if (item.diagnosticFindingId) assignedIds.add(item.diagnosticFindingId);
  }
  const matched = findings.filter((f) => {
    const rawId = 'rawId' in f && typeof f.rawId === 'string' ? f.rawId : undefined;
    if (assignedIds.has(f.id) || (rawId !== undefined && assignedIds.has(rawId)) || subjectSet.has(f.id)) {
      return true;
    }
    const explicitRepairPaths = normalizeUniqueRepoRelativePaths(f.repairPaths);
    if (explicitRepairPaths.length > 0) {
      if (
        explicitRepairPaths.some((rp) =>
          ownedPaths.some((own) => pathsOverlapHierarchy(rp, own)),
        )
      ) {
        return true;
      }
      return false;
    }
    if (f.filePath) {
      const normFile = f.filePath.replaceAll('\\', '/').replace(/^\.\//, '');
      if (subjectSet.has(normFile) || subjectSet.has(f.filePath)) return true;
      if (f.line !== undefined && subjectSet.has(`${normFile}:${f.line}`)) return true;
      if (ownedPaths.some((own) => isPathUnderPrefix(normFile, own))) return true;
    }
    return cluster.items.some(
      (item) =>
        item.rawLine.includes(f.id)
        || (rawId !== undefined && item.rawLine.includes(rawId))
        || (f.message.length > 0 && (item.reason === f.message || item.rawLine.includes(f.message))),
    );
  });
  if (matched.length > 0) return matched;

  // Fall back only to coarse aggregate findings (no filePath and no repairPaths,
  // and never sibling-cluster owned), never leaking another cluster's scoped findings.
  const isCoarse = (f: T): boolean =>
    !f.filePath
    && normalizeUniqueRepoRelativePaths(f.repairPaths).length === 0
    && !isSiblingOwned(f);
  const coarseSameGate = findings.filter(
    (f) =>
      isCoarse(f)
      && (!('gateName' in f) || typeof f.gateName !== 'string' || clusterGateNames.has(f.gateName)),
  );
  if (coarseSameGate.length > 0) return coarseSameGate;
  return findings.filter(isCoarse);
}

export interface ValidateOwnershipBlockedFindingsInput {
  readonly output: Pick<ResolverOutput, 'blockedFindings'> | undefined;
  readonly cluster: Stage4FailureCluster;
  readonly clusterFindings: readonly NormalizedDiagnosticFinding[];
  readonly boundaries: ClusterPathBoundaries;
}

export interface ValidateOwnershipBlockedFindingsResult {
  readonly accepted: readonly Stage4OwnershipBlockedFinding[];
  readonly rejectedReasons: readonly string[];
}

/**
 * Validate worker-reported `blockedFindings` (`reason: 'ownership'`):
 *   - `findingId` must belong to the worker's assigned cluster findings/items;
 *   - `requiredPaths` must contain at least one valid repository-relative path;
 *   - when the cluster has explicit `ownedPaths`, at least one `requiredPath`
 *     must lie outside `ownedPaths` (otherwise it is not an ownership block).
 */
export function validateOwnershipBlockedFindings(
  input: ValidateOwnershipBlockedFindingsInput,
): ValidateOwnershipBlockedFindingsResult {
  const rawBlocked = input.output?.blockedFindings;
  if (!rawBlocked || rawBlocked.length === 0) {
    return { accepted: [], rejectedReasons: [] };
  }

  interface AssignedMeta {
    readonly canonicalId: string;
    readonly rawFindingId?: string;
    readonly gateName?: string;
    readonly subject?: string;
  }

  const assignedById = new Map<string, AssignedMeta>();
  const register = (key: string | undefined, meta: AssignedMeta): void => {
    if (!key) return;
    const prev = assignedById.get(key);
    if (!prev) {
      assignedById.set(key, meta);
    } else {
      assignedById.set(key, {
        canonicalId: prev.canonicalId,
        ...(prev.rawFindingId ?? meta.rawFindingId
          ? { rawFindingId: prev.rawFindingId ?? meta.rawFindingId }
          : {}),
        ...(prev.gateName ?? meta.gateName ? { gateName: prev.gateName ?? meta.gateName } : {}),
        ...(prev.subject ?? meta.subject ? { subject: prev.subject ?? meta.subject } : {}),
      });
    }
  };

  for (const item of input.cluster.items) {
    const canonicalId = item.diagnosticFindingId ?? item.findingId ?? item.subject;
    const meta: AssignedMeta = {
      canonicalId,
      ...(item.findingId ? { rawFindingId: item.findingId } : {}),
      gateName: item.gateName,
      subject: item.subject,
    };
    register(item.diagnosticFindingId, meta);
    register(item.findingId, meta);
    register(item.subject, meta);
  }

  for (const finding of input.clusterFindings) {
    const existing = assignedById.get(finding.id) ?? (finding.rawId ? assignedById.get(finding.rawId) : undefined);
    const subject = finding.filePath
      ? (finding.line !== undefined ? `${finding.filePath}:${finding.line}` : finding.filePath)
      : finding.id;
    const rawFindingId = existing?.rawFindingId ?? finding.rawId;
    const meta: AssignedMeta = {
      canonicalId: finding.id,
      ...(rawFindingId ? { rawFindingId } : {}),
      gateName: finding.gateName,
      subject: existing?.subject ?? subject,
    };
    register(finding.id, meta);
    register(finding.rawId, meta);
  }

  const byCanonicalId = new Map<
    string,
    {
      findingId: string;
      rawFindingId?: string;
      gateName?: string;
      subject?: string;
      requiredPaths: Set<string>;
      note?: string;
    }
  >();
  const rejectedReasons: string[] = [];

  for (const entry of rawBlocked) {
    if (entry.reason !== 'ownership') continue;
    const assigned = assignedById.get(entry.findingId);
    if (!assigned) {
      rejectedReasons.push(`findingId "${entry.findingId}" is not in cluster "${input.cluster.label}" assignment`);
      continue;
    }

    const validPaths = normalizeUniqueRepoRelativePaths(entry.requiredPaths);
    if (validPaths.length === 0) {
      rejectedReasons.push(`findingId "${entry.findingId}" has no valid repository-relative requiredPaths`);
      continue;
    }

    if (
      input.boundaries.ownedPaths.length > 0
      && validPaths.every((p) => input.boundaries.ownedPaths.some((own) => isPathUnderPrefix(p, own)))
    ) {
      rejectedReasons.push(
        `findingId "${entry.findingId}" requiredPaths (${validPaths.join(', ')}) are already inside cluster "${input.cluster.label}" ownedPaths`,
      );
      continue;
    }

    const existing = byCanonicalId.get(assigned.canonicalId);
    if (existing) {
      for (const p of validPaths) existing.requiredPaths.add(p);
      if (!existing.note && entry.note) existing.note = entry.note;
    } else {
      byCanonicalId.set(assigned.canonicalId, {
        findingId: assigned.canonicalId,
        ...(assigned.rawFindingId && assigned.rawFindingId !== assigned.canonicalId
          ? { rawFindingId: assigned.rawFindingId }
          : {}),
        ...(assigned.gateName ? { gateName: assigned.gateName } : {}),
        ...(assigned.subject ? { subject: assigned.subject } : {}),
        requiredPaths: new Set(validPaths),
        ...(entry.note ? { note: entry.note } : {}),
      });
    }
  }

  const accepted: Stage4OwnershipBlockedFinding[] = [...byCanonicalId.values()]
    .sort((a, b) => a.findingId.localeCompare(b.findingId))
    .map((entry) => ({
      findingId: entry.findingId,
      ...(entry.rawFindingId ? { rawFindingId: entry.rawFindingId } : {}),
      ...(entry.gateName ? { gateName: entry.gateName } : {}),
      ...(entry.subject ? { subject: entry.subject } : {}),
      clusterId: input.cluster.clusterId,
      clusterLabel: input.cluster.label,
      requiredPaths: [...entry.requiredPaths].sort(),
      ...(entry.note ? { note: entry.note } : {}),
    }));

  return { accepted, rejectedReasons };
}

export function mergeOwnershipBlockedFindings(
  lists: readonly (readonly Stage4OwnershipBlockedFinding[] | undefined)[],
): readonly Stage4OwnershipBlockedFinding[] {
  const byId = new Map<
    string,
    {
      findingId: string;
      rawFindingId?: string;
      gateName?: string;
      subject?: string;
      clusterId: string;
      clusterLabel: string;
      requiredPaths: Set<string>;
      note?: string;
    }
  >();

  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      const existing = byId.get(item.findingId);
      if (existing) {
        for (const p of item.requiredPaths) existing.requiredPaths.add(p);
        if (!existing.rawFindingId && item.rawFindingId) existing.rawFindingId = item.rawFindingId;
        if (!existing.gateName && item.gateName) existing.gateName = item.gateName;
        if (!existing.subject && item.subject) existing.subject = item.subject;
        if (!existing.note && item.note) existing.note = item.note;
      } else {
        byId.set(item.findingId, {
          findingId: item.findingId,
          ...(item.rawFindingId ? { rawFindingId: item.rawFindingId } : {}),
          ...(item.gateName ? { gateName: item.gateName } : {}),
          ...(item.subject ? { subject: item.subject } : {}),
          clusterId: item.clusterId,
          clusterLabel: item.clusterLabel,
          requiredPaths: new Set(item.requiredPaths),
          ...(item.note ? { note: item.note } : {}),
        });
      }
    }
  }

  return [...byId.values()]
    .sort((a, b) => a.findingId.localeCompare(b.findingId))
    .map((entry) => ({
      findingId: entry.findingId,
      ...(entry.rawFindingId ? { rawFindingId: entry.rawFindingId } : {}),
      ...(entry.gateName ? { gateName: entry.gateName } : {}),
      ...(entry.subject ? { subject: entry.subject } : {}),
      clusterId: entry.clusterId,
      clusterLabel: entry.clusterLabel,
      requiredPaths: [...entry.requiredPaths].sort(),
      ...(entry.note ? { note: entry.note } : {}),
    }));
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

/**
 * Execute a Stage 4 parallel convergence wave:
 *   1. Acquire K isolated warm worktrees on `verifiedCommit` (each with its own
 *      private cache dir seeded via CoW so concurrent builds never contend).
 *   2. Launch K cluster-scoped resolvers concurrently (bounded by AgentLauncher),
 *      each tracked in its own `stage4-wave-worker` child span with explicit
 *      cluster path boundaries and cluster-filtered diagnostics.
 *   3. Pipeline serialized 3-way merges in deterministic cluster-priority order
 *      as prefix workers complete, enforcing sibling-unit path isolation,
 *      trying `$0` `git merge-tree` + warm deterministic gates (with Tier 0
 *      manifest guards), and launching a bounded Merge-Resolution `resolver`
 *      agent on any merge conflict or post-merge verification regression so
 *      valid worker edits are never silently discarded.
 */
export async function runStage4ParallelWave(
  input: Stage4ParallelWaveInput,
): Promise<Stage4ParallelWaveResult> {
  const { ctx, attempt, maxAttempts, verifiedCommit, verifiedTree, clusters, parentSpanId } = input;
  const sessionAttempt = input.sessionAttempt ?? attempt;
  const roundLabel = input.roundLabel ?? `round ${attempt}/${maxAttempts}`;
  const generation = ctx.getGeneration();
  const totalWorkers = clusters.length;
  const boundariesByCluster = resolveClusterPathBoundaries(clusters, ctx.frozenPlan?.units);
  const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);

  ctx.logger.info(
    `Stage 4 ${roundLabel}: launching parallel convergence wave with ${totalWorkers} cluster worker(s) [${clusters.map((c) => `${c.label}(${c.items.length})`).join(', ')}]`,
  );
  ctx.progress.notify();

  // Serialized in-order merge state (drains contiguous completed prefix while stragglers run)
  let mergedCommit = verifiedCommit;
  let mergedTree = verifiedTree;
  let promotedCount = 0;
  let skippedCount = 0;
  let noEditCount = 0;
  let failedCount = 0;
  let candidateCount = 0;
  let lastCheckLeasePromoted = false;
  let checkLease: WorktreeLease | undefined;
  let mergeSpanId: string | undefined;
  let mergeError: unknown;
  let nextMergeIndex = 0;
  let mergeChain: Promise<void> = Promise.resolve();
  const completedByIndex = new Map<number, WaveWorkerOutcome>();
  const outcomeByCluster = new Map<number, Stage4WaveClusterOutcome>();

  const ensureMergeSpanStarted = (): void => {
    if (mergeSpanId || !ctx.startSpan) return;
    mergeSpanId = ctx.startSpan({
      stage: 4,
      kind: 'stage4-wave-merge',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: 'Serialized 3-way merge & verification',
      meta: {
        round: attempt,
        attempt,
        sessionAttempt,
        maxAttempts,
        clusterCount: totalWorkers,
      },
    });
    ctx.progress.notify();
  };

  const getCheckLease = async (): Promise<WorktreeLease> => {
    if (!checkLease) {
      checkLease = await ctx.worktreePool.acquire(verifiedCommit, {
        leaseId: `stage4-wave-check-r${attempt}-${randomUUID().slice(0, 6)}`,
        ...(ctx.languagePack.cacheSeed
          ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: input.stage4CacheKey }
          : {}),
      });
    }
    return checkLease;
  };

  const processCandidate = async (
    candidate: Extract<WaveWorkerOutcome, { status: 'candidate' }>,
  ): Promise<void> => {
    if (mergeError !== undefined) return;
    if (ctx.signal?.aborted) {
      throw new Error('Stage 4 parallel wave cancelled');
    }

    ensureMergeSpanStarted();
    const boundaries = boundariesByCluster.get(candidate.cluster.clusterIndex) ?? {
      ownedPaths: [],
      siblingOwnedPaths: [],
    };
    const authoredDiffs = await ctx.gitRepo.diffTrees(verifiedTree, candidate.candidateTreeOid);
    const authoredPaths = authoredDiffs.map((d) => d.path);

    const ownershipBlocked =
      candidate.ownershipBlockedFindings && candidate.ownershipBlockedFindings.length > 0
        ? { ownershipBlockedFindings: candidate.ownershipBlockedFindings }
        : {};

    // Guard A: reject edits into directories owned exclusively by sibling clusters
    const siblingViolations = findSiblingOwnedViolations(
      authoredPaths,
      boundaries.siblingOwnedPaths,
    );
    if (siblingViolations.length > 0) {
      ctx.logger.warn(
        `Stage 4 wave round ${attempt} cluster ${candidate.cluster.label} edited sibling-cluster owned path(s) (${siblingViolations.join(', ')}); deferring cleanly`,
      );
      skippedCount += 1;
      outcomeByCluster.set(candidate.cluster.clusterIndex, {
        clusterId: candidate.cluster.clusterId,
        clusterIndex: candidate.cluster.clusterIndex,
        label: candidate.cluster.label,
        status: 'conflicted',
        invocationId: candidate.invocationId,
        model: candidate.model,
        durationMs: candidate.durationMs,
        costUsd: candidate.costUsd,
        conflictedPaths: siblingViolations,
        ...ownershipBlocked,
        ...(candidate.summary ? { summary: candidate.summary } : {}),
        error: `Out-of-scope sibling path(s): ${siblingViolations.slice(0, 4).join(', ')}`,
      });
      return;
    }

    lastCheckLeasePromoted = false;
    const mergeOutcome = await mergeCandidateWithResolution({
      ctx,
      stage: 4,
      kind: 'oracle',
      label: candidate.cluster.label,
      candidateId: candidate.cluster.clusterId,
      scopeLabel: 'oracle',
      round: attempt,
      baseTree: verifiedTree,
      mergedCommit,
      mergedTree,
      candidateTree: candidate.candidateTreeOid,
      getCheckLease,
      verifyInLease: async (lease, treeOid, changedManifestPaths, suffix) => {
        const manifestSteps = await buildChangedManifestPolicySteps(
          ctx,
          lease.path,
          treeOid,
          changedManifestPaths,
        );
        return runWarmDeterministicGates(
          ctx,
          lease,
          treeOid,
          `wave-r${attempt}-${candidate.cluster.clusterId}${suffix}`,
          manifestSteps,
        );
      },
      lockfileOptions: {
        expectedPaths: boundaries.ownedPaths,
        findings: candidate.assignedFindings,
      },
      assignedFindings: candidate.assignedFindings,
      targetUnitIds: candidate.cluster.targetUnits,
      extraContextPaths: boundaries.ownedPaths,
      diagDir: input.roundDiagDir,
      extraReadOnlyDirs: [input.roundDiagDir],
      ...(mergeSpanId ? { parentSpanId: mergeSpanId } : parentSpanId ? { parentSpanId } : {}),
      extraContractLines:
        boundaries.siblingOwnedPaths.length > 0
          ? [
              `**DO NOT EDIT sibling-owned paths:** ${boundaries.siblingOwnedPaths.map((p) => `\`${p}\``).join(', ')}`,
            ]
          : [],
      validateResolvedPaths: (deltaPaths) => {
        const violations = findSiblingOwnedViolations(deltaPaths, boundaries.siblingOwnedPaths);
        return violations.length > 0
          ? `Merge-resolution strayed into sibling-owned path(s): ${violations.join(', ')}`
          : undefined;
      },
      cancelMessage: 'Stage 4 parallel wave cancelled',
      promoteSubject: `aamf: stage4 wave round ${attempt} cluster ${candidate.cluster.label}`,
    });

    const totalDurationMs = candidate.durationMs + mergeOutcome.durationMs;
    const totalCostUsd = candidate.costUsd + mergeOutcome.costUsd;

    if (mergeOutcome.status === 'no-edits') {
      noEditCount += 1;
      outcomeByCluster.set(candidate.cluster.clusterIndex, {
        clusterId: candidate.cluster.clusterId,
        clusterIndex: candidate.cluster.clusterIndex,
        label: candidate.cluster.label,
        status: 'no-edits',
        invocationId: candidate.invocationId,
        model: candidate.model,
        durationMs: totalDurationMs,
        costUsd: totalCostUsd,
        ...ownershipBlocked,
        ...(candidate.summary ? { summary: candidate.summary } : {}),
      });
      return;
    }

    if (mergeOutcome.status === 'merged') {
      mergedCommit = mergeOutcome.commitOid;
      mergedTree = mergeOutcome.treeOid;
      promotedCount += 1;
      outcomeByCluster.set(candidate.cluster.clusterIndex, {
        clusterId: candidate.cluster.clusterId,
        clusterIndex: candidate.cluster.clusterIndex,
        label: candidate.cluster.label,
        status: 'merged',
        invocationId: candidate.invocationId,
        model: candidate.model,
        durationMs: totalDurationMs,
        costUsd: totalCostUsd,
        ...(mergeOutcome.resolvedByAgent && mergeOutcome.initialFailureWasLintOnly
          ? { lintRescued: true }
          : {}),
        ...(mergeOutcome.resolvedByAgent ? { mergeResolved: true } : {}),
        ...ownershipBlocked,
        ...(candidate.summary ? { summary: candidate.summary } : {}),
      });
      const buildGate = mergeOutcome.verify.results.find((r) => r.evidence?.['gateKind'] === 'build');
      lastCheckLeasePromoted = !buildGate || buildGate.passed;
      return;
    }

    skippedCount += 1;
    outcomeByCluster.set(candidate.cluster.clusterIndex, {
      clusterId: candidate.cluster.clusterId,
      clusterIndex: candidate.cluster.clusterIndex,
      label: candidate.cluster.label,
      status: mergeOutcome.status,
      invocationId: candidate.invocationId,
      model: candidate.model,
      durationMs: totalDurationMs,
      costUsd: totalCostUsd,
      ...(mergeOutcome.conflictedPaths && mergeOutcome.conflictedPaths.length > 0
        ? { conflictedPaths: mergeOutcome.conflictedPaths }
        : {}),
      ...(mergeOutcome.failedGates && mergeOutcome.failedGates.length > 0
        ? { failedGates: mergeOutcome.failedGates }
        : {}),
      ...ownershipBlocked,
      ...(candidate.summary ? { summary: candidate.summary } : {}),
      error: mergeOutcome.error,
    });
  };

  const drainReadyOutcomes = (): void => {
    while (completedByIndex.has(nextMergeIndex)) {
      const idx = nextMergeIndex;
      nextMergeIndex += 1;
      const wo = completedByIndex.get(idx)!;
      if (wo.status === 'candidate') {
        candidateCount += 1;
        mergeChain = mergeChain
          .then(() => processCandidate(wo))
          .catch((err) => {
            if (mergeError === undefined) mergeError = err;
          });
      } else if (wo.status === 'no-edits') {
        noEditCount += 1;
        outcomeByCluster.set(wo.cluster.clusterIndex, {
          clusterId: wo.cluster.clusterId,
          clusterIndex: wo.cluster.clusterIndex,
          label: wo.cluster.label,
          status: 'no-edits',
          invocationId: wo.invocationId,
          model: wo.model,
          durationMs: wo.durationMs,
          costUsd: wo.costUsd,
          ...(wo.ownershipBlockedFindings && wo.ownershipBlockedFindings.length > 0
            ? { ownershipBlockedFindings: wo.ownershipBlockedFindings }
            : {}),
          ...(wo.summary ? { summary: wo.summary } : {}),
        });
      } else if (wo.status === 'failed') {
        failedCount += 1;
        outcomeByCluster.set(wo.cluster.clusterIndex, {
          clusterId: wo.cluster.clusterId,
          clusterIndex: wo.cluster.clusterIndex,
          label: wo.cluster.label,
          status: 'failed',
          invocationId: wo.invocationId,
          model: wo.model,
          durationMs: wo.durationMs,
          costUsd: wo.costUsd,
          error: boundLine(wo.error),
        });
      }
    }
  };

  // 1 & 2. Launch K isolated warm worktree resolvers concurrently and pipeline merges
  const settledOutcomes = await Promise.allSettled(
    clusters.map(async (cluster, idx): Promise<WaveWorkerOutcome> => {
      try {
        const outcome = await runSpanWithMeta(
          ctx,
          {
            stage: 4,
            kind: 'stage4-wave-worker',
            ...(parentSpanId ? { parentSpanId } : {}),
            label: `Cluster ${idx + 1}/${totalWorkers}: ${cluster.label}`,
            meta: {
              round: attempt,
              attempt,
              sessionAttempt,
              maxAttempts,
              clusterId: cluster.clusterId,
              clusterIndex: idx,
              totalClusters: totalWorkers,
              label: cluster.label,
              families: cluster.families,
              itemCount: cluster.items.length,
              targetUnits: cluster.targetUnits,
            },
          },
          async (_workerSpanId, setSpanResult): Promise<WaveWorkerOutcome> => {
            const lease = await ctx.worktreePool.acquire(verifiedCommit, {
              leaseId: `stage4-wave-r${attempt}-w${idx}-${randomUUID().slice(0, 6)}`,
              ...(ctx.languagePack.cacheSeed
                ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: input.stage4CacheKey }
                : {}),
            });

            try {
              const boundaries = boundariesByCluster.get(cluster.clusterIndex) ?? {
                ownedPaths: [],
                siblingOwnedPaths: [],
              };
              const clusterFindings = filterFindingsForCluster(
                input.allFindings ?? input.pack.findings,
                cluster,
                boundaries.ownedPaths,
                boundaries.siblingOwnedPaths,
              );
              const promptFindings = clusterFindings.slice(0, MAX_FINDINGS_PER_CLUSTER_PROMPT);
              const sourceContextSection = buildSourceContextSection(ctx, {
                targetUnitIds: cluster.targetUnits,
                findings: promptFindings,
                extraPaths: boundaries.ownedPaths,
              });

              const contractLines = [
                '**There is NO `ApiEvolutionCoordinator` in Stage 4 — DO NOT emit `apiChangeRequest`!**',
                'Compare failing target behavior directly against the mapped upstream source files and preserve behavioral parity — never introduce stubs, test-specific special cases, or weaken clean cross-unit invariants just to turn an oracle test green.',
                ...(boundaries.ownedPaths.length > 0
                  ? [`Primary owned path(s) for this cluster: ${boundaries.ownedPaths.map((p) => `\`${p}\``).join(', ')}.`]
                  : ['Stay strictly within your assigned subsystem files.']),
                ...(boundaries.siblingOwnedPaths.length > 0
                  ? [
                      `**Sibling-cluster owned path(s) — DO NOT EDIT:** ${boundaries.siblingOwnedPaths.map((p) => `\`${p}\``).join(', ')}. Edits to sibling-owned paths or files also modified by sibling workers will be rejected during merge; if a fix genuinely requires editing sibling-owned or out-of-scope paths, leave that finding in \`unresolvedFindingIds\` AND report it in \`blockedFindings\` with \`reason: "ownership"\` and the repository-relative \`requiredPaths\` so the host schedules a guaranteed full-workspace serial follow-up round.`,
                    ]
                  : []),
                'Run fast targeted repro commands (single test / filtered case) while iterating.',
                ...(ctx.spec.target.commands.lint
                  ? [
                      `Before finishing, you MUST run workspace lint (\`${ctx.spec.target.commands.lint}\`) and ensure build/lint/tests pass cleanly so your patch is not rejected during merge.`,
                    ]
                  : []),
              ];

              const extraSections: Record<string, string> = {
                'Stage 4 Parallel Wave Repair Contract': contractLines.join('\n'),
                'Stage 4 Parallel Wave Assignment': [
                  `You are worker ${idx + 1}/${totalWorkers} in a parallel Stage 4 convergence wave.`,
                  'Focus strictly on fixing your assigned failure cluster; do not modify sibling-owned crates or unrelated files so your patch merges cleanly via 3-way Git merge.',
                  'Do NOT emit `apiChangeRequest`.',
                  '',
                  cluster.summary,
                ].join('\n'),
                'Full Untruncated Verification Log & Failure Map': [
                  `- Grouped failure summary: \`${input.failureSummaryPath}\` (structured JSON: \`${input.failureManifestPath}\`)`,
                  `- Full untruncated verification/oracle log: \`${input.diagLogPath}\``,
                ].join('\n'),
              };

              if (sourceContextSection) {
                extraSections['Upstream Source Context'] = sourceContextSection;
              }

              const prompt = await ctx.promptAssembler.assemble({
                role: 'resolver',
                ...(workspaceUnit ? { unit: workspaceUnit } : {}),
                taskContext: { extraSections },
                diagnosticPack: {
                  attempt,
                  reason: `Stage 4 parallel wave worker ${idx + 1}/${totalWorkers} (cluster ${cluster.label}, ${roundLabel})`,
                  commandOutput: input.pack.commandOutput ?? input.pack.summary,
                  findings: promptFindings.map((f) => ({
                    id: f.id,
                    severity: f.severity,
                    category: f.category,
                    message: f.message,
                    ...(f.filePath ? { filePath: f.filePath } : {}),
                    ...(f.line !== undefined ? { line: f.line } : {}),
                    ...(f.repairPaths && f.repairPaths.length > 0 ? { repairPaths: [...f.repairPaths] } : {}),
                    ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
                  })),
                },
              });

              ctx.progress.notify();
              const resolved = await ctx.launcher.launch({
                role: 'resolver',
                stage: 'stage4',
                generation,
                prompt,
                cwd: lease.path,
                writableDirs: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
                readOnlyDirs: [ctx.spec.source.path, input.roundDiagDir],
                attempt,
                mcpServers: ctx.getMcpServers(),
                signal: ctx.signal,
                extraEnv: lease.env,
              });

              const invocationId = resolved.invocation.id;
              const model = resolved.model.model;
              const durationMs = resolved.invocation.durationMs;
              const costUsd = resolved.invocation.costUsd;
              const summary = summarizeWorkerText(resolved.output?.summary);
              const baseMeta = {
                invocationId,
                model,
                durationMs,
                costUsd,
                ...(summary ? { summary } : {}),
              };

              if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
                setSpanResult({
                  status: 'cancelled',
                  meta: { ...baseMeta, workerStatus: 'cancelled', error: resolved.error },
                });
                return {
                  cluster,
                  status: 'cancelled',
                  error: resolved.error,
                  invocationId,
                  model,
                  durationMs,
                  costUsd,
                };
              }
              const canPreservePartial =
                !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
              if (!resolved.ok && !canPreservePartial) {
                ctx.logger.warn(
                  `Stage 4 wave round ${attempt} worker ${idx + 1}/${totalWorkers} (${cluster.label}) failed: ${resolved.error}`,
                );
                setSpanResult({
                  status: 'failed',
                  meta: { ...baseMeta, workerStatus: 'failed', error: resolved.error },
                });
                return {
                  cluster,
                  status: 'failed',
                  error: resolved.error,
                  invocationId,
                  model,
                  durationMs,
                  costUsd,
                };
              }

              const blockedValidation = validateOwnershipBlockedFindings({
                output: resolved.output,
                cluster,
                clusterFindings,
                boundaries,
              });
              if (blockedValidation.rejectedReasons.length > 0) {
                ctx.logger.warn(
                  `Stage 4 wave round ${attempt} cluster ${cluster.label} ignored ${blockedValidation.rejectedReasons.length} invalid ownership blockedFindings entry/entries: ${blockedValidation.rejectedReasons.join('; ')}`,
                );
              }
              const ownershipBlockedFindings = blockedValidation.accepted;
              const blockedMeta =
                ownershipBlockedFindings.length > 0
                  ? {
                      ownershipBlockedCount: ownershipBlockedFindings.length,
                      ownershipBlockedFindingIds: ownershipBlockedFindings.map((b) => b.findingId),
                    }
                  : {};

              const snap = await snapshotWithManifestAwareLockfiles(ctx, verifiedTree, lease.path, {
                expectedPaths: boundaries.ownedPaths,
                findings: promptFindings,
              });
              const candidateTreeOid = snap.treeOid;
              if (candidateTreeOid === verifiedTree) {
                setSpanResult({
                  status: 'ok',
                  meta: { ...baseMeta, ...blockedMeta, workerStatus: 'no-edits' },
                });
                return {
                  cluster,
                  status: 'no-edits',
                  invocationId,
                  model,
                  durationMs,
                  costUsd,
                  ...(ownershipBlockedFindings.length > 0 ? { ownershipBlockedFindings } : {}),
                  ...(summary ? { summary } : {}),
                };
              }
              setSpanResult({
                status: 'ok',
                meta: { ...baseMeta, ...blockedMeta, workerStatus: 'candidate' },
              });
              return {
                cluster,
                status: 'candidate',
                candidateTreeOid,
                assignedFindings: promptFindings,
                invocationId,
                model,
                durationMs,
                costUsd,
                ...(ownershipBlockedFindings.length > 0 ? { ownershipBlockedFindings } : {}),
                ...(summary ? { summary } : {}),
              };
            } finally {
              await lease.release();
            }
          },
        );
        completedByIndex.set(cluster.clusterIndex, outcome);
        drainReadyOutcomes();
        return outcome;
      } finally {
        ctx.progress.notify();
      }
    }),
  );

  // Wait for any in-flight pipelined merges before finalizing leases and spans
  await mergeChain;

  const firstRejected = settledOutcomes.find(
    (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected',
  );
  const workerOutcomes: WaveWorkerOutcome[] = firstRejected
    ? []
    : settledOutcomes.map((outcome) => (outcome as PromiseFulfilledResult<WaveWorkerOutcome>).value);
  const cancelled = workerOutcomes.find((o) => o.status === 'cancelled');

  const finalError =
    firstRejected?.reason
    ?? (cancelled
      ? new Error(`Stage 4 parallel wave cancelled on attempt ${attempt}: ${cancelled.error}`)
      : undefined)
    ?? mergeError
    ?? (ctx.signal?.aborted ? new Error('Stage 4 parallel wave cancelled') : undefined);

  const orderedOutcomes = [...outcomeByCluster.values()].sort(
    (a, b) => a.clusterIndex - b.clusterIndex,
  );
  const ownershipBlockedFindings = mergeOwnershipBlockedFindings(
    orderedOutcomes.map((o) => o.ownershipBlockedFindings),
  );

  try {
    if (!finalError && lastCheckLeasePromoted && checkLease?.cacheDir && ctx.languagePack.cacheSeed) {
      await ctx.worktreePool
        .promoteSeed(checkLease.cacheDir, input.stage4CacheKey, ctx.languagePack.cacheSeed)
        .catch(() => undefined);
    }
  } finally {
    if (checkLease) {
      await checkLease.release();
    }
    if (!finalError) {
      ensureMergeSpanStarted();
    }
    if (mergeSpanId && ctx.endSpan) {
      const blockedCountMeta =
        ownershipBlockedFindings.length > 0
          ? { ownershipBlockedCount: ownershipBlockedFindings.length }
          : {};
      if (finalError) {
        const isCancelled =
          Boolean(ctx.signal?.aborted)
          || (finalError instanceof Error && /\b(?:cancelled|canceled|aborted)\b/i.test(finalError.message));
        ctx.endSpan(mergeSpanId, isCancelled ? 'cancelled' : 'failed', {
          promotedCount,
          skippedCount,
          noEditCount,
          failedCount,
          candidateCount,
          ...blockedCountMeta,
          outcomes: orderedOutcomes,
          error: finalError instanceof Error ? finalError.message : String(finalError),
        });
      } else {
        ctx.endSpan(mergeSpanId, 'ok', {
          promotedCount,
          skippedCount,
          noEditCount,
          failedCount,
          candidateCount,
          ...blockedCountMeta,
          outcomes: orderedOutcomes,
        });
      }
    }
    ctx.progress.notify();
  }

  if (finalError) {
    throw finalError;
  }

  const blockedSuffix =
    ownershipBlockedFindings.length > 0
      ? `, ${ownershipBlockedFindings.length} ownership-blocked`
      : '';
  ctx.logger.info(
    `Stage 4 ${roundLabel} parallel wave: ${promotedCount}/${candidateCount} cluster(s) merged cleanly (${skippedCount} conflicted/regressed, ${noEditCount} zero-edit, ${failedCount} failed${blockedSuffix})`,
  );

  return {
    mergedCommit,
    mergedTree,
    promotedCount,
    skippedCount,
    noEditCount,
    failedCount,
    candidateCount,
    ownershipBlockedFindings,
    outcomes: orderedOutcomes,
  };
}
