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
import { applyOfflineVerifyFlag } from '../languages/registry.js';
import type {
  CompilationUnitSpec,
  GateResult,
  ObligationRecord,
} from '../spec/contracts.js';
import { ensureDir } from '../util/fs.js';
import {
  GateRunner,
  bindGate,
  createCommandGate,
  type BoundGateStep,
  type DiagnosticPack,
} from '../verification/index.js';
import type { WorktreeLease } from '../workspace/index.js';
import type { PipelineContext } from './types.js';

const MIN_PARALLEL_WAVE_ITEMS = 4;
const DOMINANT_BLOCKER_THRESHOLD = 0.6;
const MAX_ITEMS_PER_CLUSTER_PROMPT = 30;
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
  readonly reason: string;
  /** Present only when extracted from a concrete failure message (never synthetic overflow labels). */
  readonly specificReason?: string;
  readonly rawLine: string;
}

export interface Stage4FailureFamilyGroup {
  readonly family: string;
  readonly targetUnits: readonly string[];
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
    | 'dominant-global-blocker';
  readonly dominantBlocker?: DominantBlockerInfo;
}

export interface PartitionStage4FailureClustersInput {
  readonly results: readonly GateResult[];
  readonly maxClusters: number;
  readonly units?: readonly CompilationUnitSpec[];
  readonly openAuditDebt?: readonly ObligationRecord[];
}

export interface Stage4ParallelWaveInput {
  readonly ctx: PipelineContext;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly verifiedCommit: string;
  readonly verifiedTree: string;
  readonly clusters: readonly Stage4FailureCluster[];
  readonly pack: DiagnosticPack;
  readonly roundDiagDir: string;
  readonly diagLogPath: string;
  readonly failureSummaryPath: string;
  readonly failureManifestPath: string;
  readonly stage4CacheKey: string;
  readonly openAuditDebtSection?: string;
}

export interface Stage4ParallelWaveResult {
  readonly mergedCommit: string;
  readonly mergedTree: string;
  readonly promotedCount: number;
  readonly skippedCount: number;
  readonly noEditCount: number;
  readonly failedCount: number;
  readonly candidateCount: number;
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
    .replace(/(?:[A-Za-z]:)?(?:[/\\][^\s:'"`)\]]*)?[/\\]stage4-diagnostics[/\\][^/\\\s:'"`)\]]+[/\\]round-\d+/g, '<DIAG_DIR>')
    .replace(/\/var\/folders\/[^\s:'"`)\]]+\/T\/[^/\s:'"`)\]]+/g, '<TMP_DIR>')
    .replace(/\/(?:private\/)?tmp\/[^/\s:'"`)\]]+/g, '<TMP_DIR>')
    .replace(/\bstage4-(?:verify|verified|resolver|audit|wave)-[A-Za-z0-9._-]+/g, '<LEASE_ID>')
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
    .slice(0, 120);
}

function matchCompilationUnit(
  subject: string,
  rawLine: string,
  units: readonly CompilationUnitSpec[] | undefined,
): CompilationUnitSpec | undefined {
  if (!units || units.length === 0) return undefined;
  const haystacks = [subject.replaceAll('\\', '/'), rawLine.replaceAll('\\', '/')];
  // Prefer longest targetPath match first, then exact unit ID token match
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
 * Extract structured failure items from failing Stage 4 gate results and
 * optional open `audit-debt` obligations.
 */
export function extractStage4FailureItems(
  results: readonly GateResult[],
  units?: readonly CompilationUnitSpec[],
  openAuditDebt?: readonly ObligationRecord[],
): readonly Stage4FailureItem[] {
  const failedGates = results.filter((r) => !r.passed);
  if (failedGates.length === 0) return [];

  const items: Stage4FailureItem[] = [];
  const seenKeys = new Set<string>();

  const pushItem = (item: Omit<Stage4FailureItem, 'family' | 'targetUnit'> & {
    readonly forcedUnitId?: string;
  }): void => {
    const dedupKey = `${item.gateName}\0${item.subject}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);

    const matchedUnit = item.forcedUnitId
      ? units?.find((u) => u.id === item.forcedUnitId)
      : matchCompilationUnit(item.subject, item.rawLine, units);
    const targetUnit = matchedUnit?.id ?? item.forcedUnitId;
    const family = targetUnit ? `unit:${targetUnit}` : deriveGenericFamilyStem(item.subject);
    items.push({
      gateName: item.gateName,
      subject: item.subject,
      family,
      ...(targetUnit ? { targetUnit } : {}),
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
        const subject = finding.filePath ?? finding.id;
        pushItem({
          gateName: gate.gateName,
          subject,
          reason: finding.message,
          specificReason: finding.message,
          rawLine: `[${finding.category}] ${subject}: ${finding.message}`,
        });
      }
    }
  }

  if (openAuditDebt && openAuditDebt.length > 0) {
    for (const ob of openAuditDebt) {
      const subject = ob.unitId ? `${ob.unitId}:${ob.id}` : ob.id;
      pushItem({
        gateName: 'open-audit-debt',
        subject,
        reason: ob.subject,
        rawLine: `[audit-debt] ${subject}: ${ob.subject}`,
        ...(ob.unitId ? { forcedUnitId: ob.unitId } : {}),
      });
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
    lines.push(`  - \`${item.subject}\` (${item.gateName}): ${boundLine(item.reason)}`);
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
  const items = extractStage4FailureItems(input.results, input.units, input.openAuditDebt);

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
      const targetUnits = [
        ...new Set(groupItems.map((i) => i.targetUnit).filter((u): u is string => Boolean(u))),
      ].sort();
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

  // Greedy LPT bin-packing: keep every family intact inside a single cluster
  const clusterCount = Math.min(input.maxClusters, families.length);
  const buckets: Array<{
    families: string[];
    targetUnits: Set<string>;
    items: Stage4FailureItem[];
  }> = Array.from({ length: clusterCount }, () => ({
    families: [],
    targetUnits: new Set<string>(),
    items: [],
  }));

  for (const fam of families) {
    let targetBucketIdx = 0;
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i]!.items.length < buckets[targetBucketIdx]!.items.length) {
        targetBucketIdx = i;
      }
    }
    const bucket = buckets[targetBucketIdx]!;
    bucket.families.push(fam.family);
    for (const u of fam.targetUnits) bucket.targetUnits.add(u);
    bucket.items.push(...byFamily.get(fam.family)!);
  }

  const clusters: Stage4FailureCluster[] = buckets
    .filter((b) => b.items.length > 0)
    .map((bucket, idx) => {
      const label = bucket.families
        .slice(0, 3)
        .map((f) => f.replace(/^unit:/, ''))
        .join('+')
        .slice(0, 48);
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
 * Run fast warm deterministic workspace gates (`build`, `lint`, `test` — NO
 * oracle) inside an existing warm worktree lease to guard 3-way merges during
 * a Stage 4 parallel convergence wave.
 */
async function runWarmDeterministicGates(
  ctx: PipelineContext,
  lease: WorktreeLease,
  treeOid: string,
  scopeLabel: string,
): Promise<{ readonly passed: boolean; readonly results: readonly GateResult[] }> {
  const steps: BoundGateStep[] = [];
  const offline = ctx.spec.verification.offlineVerify;
  const writableRoots = [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])];
  const env = Object.keys(lease.env).length > 0 ? lease.env : undefined;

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
          ...(env ? { env } : {}),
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
          ...(env ? { env } : {}),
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
          ...(env ? { env } : {}),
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
  | { readonly cluster: Stage4FailureCluster; readonly status: 'candidate'; readonly candidateTreeOid: string }
  | { readonly cluster: Stage4FailureCluster; readonly status: 'no-edits' }
  | { readonly cluster: Stage4FailureCluster; readonly status: 'failed'; readonly error: string }
  | { readonly cluster: Stage4FailureCluster; readonly status: 'cancelled'; readonly error: string };

/**
 * Execute a Stage 4 parallel convergence wave:
 *   1. Acquire K isolated warm worktrees on `verifiedCommit` (each with its own
 *      private cache dir seeded via CoW so concurrent builds never contend).
 *   2. Launch K full-workspace resolvers concurrently (bounded by AgentLauncher).
 *   3. Serially 3-way merge non-empty candidates via `gitRepo.mergeTrees`,
 *      verify each merged tree with fast warm deterministic gates (build/lint/test),
 *      and promote clean non-regressing candidates onto `integration`.
 */
export async function runStage4ParallelWave(
  input: Stage4ParallelWaveInput,
): Promise<Stage4ParallelWaveResult> {
  const { ctx, attempt, maxAttempts, verifiedCommit, verifiedTree, clusters } = input;
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const totalWorkers = clusters.length;

  ctx.logger.info(
    `Stage 4 round ${attempt}/${maxAttempts}: launching parallel convergence wave with ${totalWorkers} cluster worker(s) [${clusters.map((c) => `${c.label}(${c.items.length})`).join(', ')}]`,
  );

  // 1 & 2. Launch K isolated warm worktree resolvers concurrently
  const workerOutcomes: WaveWorkerOutcome[] = await Promise.all(
    clusters.map(async (cluster, idx): Promise<WaveWorkerOutcome> => {
      const lease = await ctx.worktreePool.acquire(verifiedCommit, {
        leaseId: `stage4-wave-r${attempt}-w${idx}-${randomUUID().slice(0, 6)}`,
        ...(ctx.languagePack.cacheSeed
          ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: input.stage4CacheKey }
          : {}),
      });
      if (lease.cacheDir) {
        await ensureDir(lease.cacheDir);
      }

      try {
        const extraSections: Record<string, string> = {
          'Stage 4 Full-Workspace Repair Contract': [
            'You have write access to **ALL compilation units and packages** in this Stage 4 workspace.',
            '**There is NO `ApiEvolutionCoordinator` in Stage 4 — DO NOT emit `apiChangeRequest`!** Edit upstream and downstream units directly.',
            'Run fast targeted repro commands (single test / filtered case) while iterating before running full workspace tests.',
          ].join('\n'),
          'Stage 4 Parallel Wave Assignment': [
            `You are worker ${idx + 1}/${totalWorkers} in a parallel Stage 4 convergence wave.`,
            'Focus strictly on fixing your assigned failure cluster; minimize edits outside your cluster\'s primary subsystem so your patch merges cleanly with sibling workers via 3-way Git merge.',
            'Do NOT emit `apiChangeRequest`.',
            '',
            cluster.summary,
          ].join('\n'),
          'Full Untruncated Verification Log & Failure Map': [
            `- Grouped failure summary: \`${input.failureSummaryPath}\` (structured JSON: \`${input.failureManifestPath}\`)`,
            `- Full untruncated verification/oracle log: \`${input.diagLogPath}\``,
          ].join('\n'),
        };

        if (input.openAuditDebtSection) {
          extraSections['Open Audit-Debt Obligations'] = input.openAuditDebtSection;
        }

        const prompt = await ctx.promptAssembler.assemble({
          role: 'resolver',
          taskContext: { extraSections },
          diagnosticPack: {
            attempt,
            reason: `Stage 4 parallel wave worker ${idx + 1}/${totalWorkers} (cluster ${cluster.label}, round ${attempt}/${maxAttempts})`,
            commandOutput: `${cluster.summary}\n\n${input.pack.commandOutput ?? input.pack.summary}`,
            findings: input.pack.findings.map((f) => ({
              id: f.id,
              severity: f.severity,
              category: f.category,
              message: f.message,
              ...(f.filePath ? { filePath: f.filePath } : {}),
              ...(f.line !== undefined ? { line: f.line } : {}),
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

        if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
          return { cluster, status: 'cancelled', error: resolved.error };
        }
        const canPreservePartial =
          !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
        if (!resolved.ok && !canPreservePartial) {
          ctx.logger.warn(
            `Stage 4 wave round ${attempt} worker ${idx + 1}/${totalWorkers} (${cluster.label}) failed: ${resolved.error}`,
          );
          return { cluster, status: 'failed', error: resolved.error };
        }

        const candidateTreeOid = await ctx.gitRepo.writeTreeFromDir(
          lease.path,
          ctx.excludeMatcher,
        );
        if (candidateTreeOid === verifiedTree) {
          return { cluster, status: 'no-edits' };
        }
        return { cluster, status: 'candidate', candidateTreeOid };
      } finally {
        await lease.release();
      }
    }),
  );

  const cancelled = workerOutcomes.find((o) => o.status === 'cancelled');
  if (cancelled) {
    throw new Error(`Stage 4 parallel wave cancelled on attempt ${attempt}: ${cancelled.error}`);
  }

  const candidates = workerOutcomes
    .filter((o): o is Extract<WaveWorkerOutcome, { status: 'candidate' }> => o.status === 'candidate')
    .sort((a, b) => a.cluster.clusterIndex - b.cluster.clusterIndex);
  const noEditCount = workerOutcomes.filter((o) => o.status === 'no-edits').length;
  const failedCount = workerOutcomes.filter((o) => o.status === 'failed').length;

  // 3. Serialized 3-way merge & fast warm deterministic regression gate
  let mergedCommit = verifiedCommit;
  let mergedTree = verifiedTree;
  let promotedCount = 0;
  let skippedCount = 0;

  if (candidates.length > 0) {
    const checkLease = await ctx.worktreePool.acquire(verifiedCommit, {
      leaseId: `stage4-wave-check-r${attempt}-${randomUUID().slice(0, 6)}`,
      ...(ctx.languagePack.cacheSeed
        ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: input.stage4CacheKey }
        : {}),
    });
    if (checkLease.cacheDir) {
      await ensureDir(checkLease.cacheDir);
    }

    try {
      for (const candidate of candidates) {
        let proposedTreeOid: string;
        if (mergedTree === verifiedTree) {
          proposedTreeOid = candidate.candidateTreeOid;
        } else {
          const mergeRes = await ctx.gitRepo.mergeTrees(
            verifiedTree,
            mergedTree,
            candidate.candidateTreeOid,
          );
          if (!mergeRes.clean || !mergeRes.treeOid) {
            ctx.logger.warn(
              `Stage 4 wave round ${attempt} cluster ${candidate.cluster.label} conflicted during 3-way merge (${mergeRes.conflictedPaths.join(', ') || 'unknown paths'}); deferring cleanly`,
            );
            skippedCount += 1;
            continue;
          }
          if (mergeRes.treeOid === mergedTree) {
            continue;
          }
          proposedTreeOid = mergeRes.treeOid;
        }

        await ctx.gitRepo.materializeTreeToDir(proposedTreeOid, checkLease.path);
        const detCheck = await runWarmDeterministicGates(
          ctx,
          checkLease,
          proposedTreeOid,
          `wave-r${attempt}-${candidate.cluster.clusterId}`,
        );
        if (!detCheck.passed) {
          const failedNames = detCheck.results
            .filter((r) => !r.passed)
            .map((r) => r.gateName)
            .join(', ');
          ctx.logger.warn(
            `Stage 4 wave round ${attempt} cluster ${candidate.cluster.label} regressed deterministic gate(s) [${failedNames}]; discarding candidate cleanly`,
          );
          skippedCount += 1;
          continue;
        }

        const diffs = await ctx.gitRepo.diffTrees(mergedTree, proposedTreeOid);
        const promoted = await ctx.gitRepo.promote(ctx.ledger, {
          generation,
          planHash: runPlanHash,
          kind: 'repair',
          expectedParentCommit: mergedCommit,
          resultTreeOid: proposedTreeOid,
          authoredDelta: {
            added: diffs.filter((d) => d.status === 'A').map((d) => d.path),
            modified: diffs.filter((d) => d.status === 'M' || d.status === 'T').map((d) => d.path),
            deleted: diffs.filter((d) => d.status === 'D').map((d) => d.path),
          },
          subject: `aamf: stage4 wave round ${attempt} cluster ${candidate.cluster.label}`,
        });
        mergedCommit = promoted.commitOid;
        mergedTree = promoted.treeOid;
        promotedCount += 1;
      }

      if (promotedCount > 0 && checkLease.cacheDir && ctx.languagePack.cacheSeed) {
        await ctx.worktreePool
          .promoteSeed(checkLease.cacheDir, input.stage4CacheKey, ctx.languagePack.cacheSeed)
          .catch(() => undefined);
      }
    } finally {
      await checkLease.release();
    }
  }

  ctx.logger.info(
    `Stage 4 round ${attempt}/${maxAttempts} parallel wave: ${promotedCount}/${candidates.length} cluster(s) merged cleanly (${skippedCount} conflicted/regressed, ${noEditCount} zero-edit, ${failedCount} failed)`,
  );

  return {
    mergedCommit,
    mergedTree,
    promotedCount,
    skippedCount,
    noEditCount,
    failedCount,
    candidateCount: candidates.length,
  };
}
