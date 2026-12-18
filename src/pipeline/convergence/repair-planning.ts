import type { PlanReadContext, RemediationExecutionContext } from '../runtime/capabilities.js';
import type { ResolverOutput } from '../../agents/index.js';
import { readFile } from 'node:fs/promises';
import { posix, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { CompilationUnitSpec, FrozenPlan, GateFinding, GateResult, RemediationBatch, RemediationFindingAttempt, RemediationPackage, Stage4OwnershipBlockedFinding } from '../../spec/contracts.js';
import { computeFindingId } from '../../verification/diagnostic-pack.js';
import type { SourceGraphSnapshot } from '../../analysis/source-index.js';
import type { MigrationSpec } from '../../spec/schema.js';
import { buildConflictComponents, effectiveRepairPaths, isPathInsidePrefix, matchPathToCompilationUnit, matchedUnitIds, normalizeRepoRelativePath } from '../../workspace/paths.js';

export const MAX_WORK_PACKAGES_PER_BATCH = 5;
export const MAX_FINDING_HISTORY_ENTRIES = 5;

const SEVERITY_RANK: Readonly<Record<GateFinding['severity'], number>> = {
  critical: 3,
  major: 2,
  minor: 1,
};

export const MAX_GATE_ERROR_CHARS = 12_000;
const MAX_SOURCE_FILES_PER_UNIT = 20;
const MAX_TOTAL_SOURCE_FILES = 40;
const MAX_BOUNDARY_CONTRACTS = 10;
export const MAX_SOURCE_REF_LINES_PER_FINDING = 80;
export const MAX_SOURCE_REF_LINES_TOTAL = 300;
const WORKSPACE_BUCKET = '<workspace>';

export type RemediationStage = 4 | 5;
export type RemediationKind = 'oracle' | 'audit';

export function siblingOwnedEdits(pkg: RemediationPackage, paths: readonly string[]): string[] {
  const siblings = pkg.ownership?.siblingPaths ?? [];
  return paths.filter((path) => siblings.some((prefix) => isPathInsidePrefix(path, prefix))).sort();
}

export function collectVerificationRepairFindings(results: readonly GateResult[]): GateFinding[] {
  const findings = results.filter((gate) => !gate.passed).flatMap((gate) => gate.findings.length
    ? gate.findings.map((finding) => ({ finding, gateName: gate.gateName }))
    : [{ gateName: gate.gateName, finding: {
        id: `${gate.gateName}:fallback`, severity: 'critical' as const, category: 'verification-failure',
        message: `Verification gate ${gate.gateName} failed`,
      } }]);
  const counts = new Map<string, number>();
  for (const { finding } of findings) counts.set(finding.id, (counts.get(finding.id) ?? 0) + 1);
  return [...new Map(findings.map(({ finding, gateName }) => {
    const id = (counts.get(finding.id) ?? 0) > 1 ? computeFindingId(gateName, finding) : finding.id;
    return [id, { ...finding, id }];
  })).values()];
}

export interface BuildSourceContextOptions {
  readonly targetUnitIds?: readonly string[];
  readonly findings?: readonly GateFinding[];
  readonly extraPaths?: readonly string[];
}

export interface SourceRefContext {
  readonly spec: { readonly source: Pick<MigrationSpec['source'], 'path'> };
  readonly sourceIndex?: { readonly graph: Pick<SourceGraphSnapshot, 'symbolsByFile'> };
}

function cleanPathForUnitMatch(rawPath: string): string {
  return rawPath.replace(/:\d+(?::\d+)?$/, '').trim();
}

/**
 * Build a concise Markdown `'Upstream Source Context'` section mapping affected
 * compilation units to bounded upstream `sourceFiles` (up to 20/unit, 40 total)
 * and relevant `boundaryContracts` (up to 10), paired with explicit behavioral
 * parity preservation rules.
 */
export function buildSourceContextSection(
  ctx: { readonly frozenPlan?: Pick<FrozenPlan, 'units' | 'boundaryContracts'> },
  options: BuildSourceContextOptions,
): string | undefined {
  const plan = ctx.frozenPlan;
  if (!plan || plan.units.length === 0) return undefined;

  const unitById = new Map<string, CompilationUnitSpec>(plan.units.map((u) => [u.id, u]));
  const matchedUnitIds = new Set<string>();

  for (const unitId of options.targetUnitIds ?? []) {
    if (unitById.has(unitId)) matchedUnitIds.add(unitId);
  }
  const addMatchedPath = (rawPath: string): void => {
    const matched = matchPathToCompilationUnit(cleanPathForUnitMatch(rawPath), plan.units);
    if (matched) matchedUnitIds.add(matched.id);
  };
  for (const finding of options.findings ?? []) {
    if (finding.filePath) addMatchedPath(finding.filePath);
    for (const repairPath of finding.repairPaths ?? []) addMatchedPath(repairPath);
  }
  for (const extraPath of options.extraPaths ?? []) {
    addMatchedPath(extraPath);
  }

  if (matchedUnitIds.size === 0) return undefined;

  const matchedUnits = [...matchedUnitIds]
    .sort((a, b) => a.localeCompare(b))
    .map((id) => unitById.get(id)!);

  const lines: string[] = ['Mapped upstream source files for the affected target unit(s):'];
  let remainingBudget = MAX_TOTAL_SOURCE_FILES;

  for (const unit of matchedUnits) {
    const uniqueFiles = [...new Set(unit.sourceFiles)];
    if (uniqueFiles.length === 0) {
      lines.push(`- \`${unit.id}\` (\`${unit.targetPath}\`): *(no mapped source files)*`);
      continue;
    }
    const allowed = Math.min(MAX_SOURCE_FILES_PER_UNIT, remainingBudget);
    const shown = uniqueFiles.slice(0, allowed);
    remainingBudget -= shown.length;
    const omitted = uniqueFiles.length - shown.length;
    const fileList = shown.map((f) => `\`${f}\``).join(', ');
    const overflow =
      omitted > 0
        ? `${shown.length > 0 ? ', ' : ''}... (+${omitted} more; use Lore MCP to inspect)`
        : '';
    lines.push(`- \`${unit.id}\` (\`${unit.targetPath}\`): ${fileList}${overflow}`);
  }

  const relevantContracts = (plan.boundaryContracts ?? []).filter((bc) =>
    matchedUnitIds.has(bc.unitId),
  );
  if (relevantContracts.length > 0) {
    lines.push('', 'Relevant boundary contracts:');
    for (const bc of relevantContracts.slice(0, MAX_BOUNDARY_CONTRACTS)) {
      const typesSuffix = bc.sharedTypes?.length
        ? ` (shared types: ${bc.sharedTypes.join(', ')})`
        : '';
      lines.push(`- \`${bc.unitId}\`: ${bc.contract}${typesSuffix}`);
    }
    if (relevantContracts.length > MAX_BOUNDARY_CONTRACTS) {
      lines.push(
        `- ... (+${relevantContracts.length - MAX_BOUNDARY_CONTRACTS} more boundary contract(s))`,
      );
    }
  }

  lines.push(
    '',
    'Compare failing target behavior directly against the mapped upstream source files and boundary contracts before editing. Fix the true behavioral root cause cleanly across units — never introduce stubs, test-specific special cases, or weaken clean cross-unit invariants just to turn an oracle test green.',
    'Use Lore MCP (`aamf-kb`) to inspect additional upstream symbols or call sites when needed.',
  );

  return lines.join('\n');
}

function defaultVerificationHint(ctx: {
  readonly spec: { readonly target: { readonly commands: Pick<MigrationSpec['target']['commands'], 'build' | 'lint' | 'test'> } };
}): string {
  const cmds = [
    ctx.spec.target.commands.build,
    ctx.spec.target.commands.lint,
    ctx.spec.target.commands.test,
  ].filter((c): c is string => Boolean(c));
  return cmds.length > 0
    ? `Run ${cmds.map((c) => `\`${c}\``).join(', ')} and verify all pass cleanly.`
    : 'Verify build, lint, and tests pass cleanly.';
}

export function formatRawFindingBlock(finding: GateFinding): string {
  const loc = finding.filePath
    ? finding.line !== undefined
      ? ` (${finding.filePath}:${finding.line})`
      : ` (${finding.filePath})`
    : '';
  const repair =
    finding.repairPaths && finding.repairPaths.length > 0
      ? ` [repairPaths: ${finding.repairPaths.join(', ')}]`
      : '';
  const srcRef = finding.sourceRef ? ` [sourceRef: ${finding.sourceRef}]` : '';
  const lines = [
    `- \`${finding.id}\` **${finding.severity.toUpperCase()}** [${finding.category}]${loc}${repair}${srcRef}: ${stripVTControlCharacters(finding.message)}`,
  ];
  if (finding.suggestedFix) {
    lines.push(`  - Auditor note: ${stripVTControlCharacters(finding.suggestedFix)}`);
  }
  return lines.join('\n');
}

export interface ParsedSourceRef {
  readonly relPath: string;
  readonly symbolName?: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

/**
 * Parse a soft `sourceRef` token (`path`, `path::symbol`, or `path:start-end`).
 */
export function parseSourceRef(raw: string): ParsedSourceRef | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const symIdx = trimmed.indexOf('::');
  if (symIdx > 0) {
    const relPath = normalizeRepoRelativePath(trimmed.slice(0, symIdx));
    const symbolName = trimmed.slice(symIdx + 2).trim();
    return relPath ? { relPath, ...(symbolName ? { symbolName } : {}) } : undefined;
  }
  const rangeMatch = /^(.+?):(\d+)(?:-(\d+))?$/.exec(trimmed);
  if (rangeMatch?.[1] && rangeMatch[2]) {
    const relPath = normalizeRepoRelativePath(rangeMatch[1]);
    const startLine = Math.max(1, Number.parseInt(rangeMatch[2], 10));
    const parsedEnd = rangeMatch[3] ? Number.parseInt(rangeMatch[3], 10) : startLine;
    const endLine = Math.max(startLine, parsedEnd);
    return relPath ? { relPath, startLine, endLine } : undefined;
  }
  const relPath = normalizeRepoRelativePath(trimmed);
  return relPath ? { relPath } : undefined;
}

/**
 * Best-effort, hard-capped upstream snippet resolver for findings carrying
 * `sourceRef` (`<= 80` lines per finding, `<= 300` lines total per prompt).
 * Resolves `path::symbol` via `ctx.sourceIndex?.graph` symbol spans and
 * `path:start-end` / `path` directly from `ctx.spec.source.path`, falling back
 * cleanly to raw `sourceRef` + read-only source root / `aamf-kb` MCP.
 */
export async function resolveSourceRefSnippetsSection(
  ctx: SourceRefContext,
  findings: readonly GateFinding[],
): Promise<string | undefined> {
  const withRefs = findings.filter((f) => Boolean(f.sourceRef?.trim()));
  if (withRefs.length === 0) return undefined;

  const sourceRoot = resolve(ctx.spec.source.path);
  const graph = ctx.sourceIndex?.graph;
  const blocks: string[] = [];
  let remainingTotal = MAX_SOURCE_REF_LINES_TOTAL;

  const fallback = (f: GateFinding, note?: string): string =>
    `- \`${f.id}\` -> \`${f.sourceRef}\`${note ? ` (${note})` : ''} — inspect under read-only upstream source root or via \`aamf-kb\` MCP.`;

  for (const finding of withRefs) {
    const parsed = parseSourceRef(finding.sourceRef!);
    if (!parsed || remainingTotal <= 0) {
      blocks.push(fallback(finding, remainingTotal <= 0 ? 'snippet budget reached' : undefined));
      continue;
    }

    const absPath = resolve(sourceRoot, parsed.relPath);
    if (absPath !== sourceRoot && !absPath.startsWith(`${sourceRoot}${sep}`)) {
      blocks.push(fallback(finding));
      continue;
    }

    let startLine = parsed.startLine;
    let endLine = parsed.endLine;
    if (parsed.symbolName) {
      const candidates =
        graph?.symbolsByFile.get(parsed.relPath)
        ?? [...(graph?.symbolsByFile.entries() ?? [])].find(([p]) => p.endsWith(`/${parsed.relPath}`))?.[1];
      const sym = candidates?.find(
        (s) =>
          s.name === parsed.symbolName
          || s.name.endsWith(`::${parsed.symbolName}`)
          || s.name.endsWith(`.${parsed.symbolName}`),
      );
      if (!sym) {
        blocks.push(fallback(finding, 'symbol span not in source index'));
        continue;
      }
      startLine = Math.max(1, sym.start_line);
      endLine = Math.max(startLine, sym.end_line);
    }

    let fileLines: string[];
    try {
      const raw = await readFile(absPath, 'utf-8');
      fileLines = raw.replace(/\r?\n$/, '').split(/\r?\n/);
    } catch {
      blocks.push(fallback(finding, 'file unavailable'));
      continue;
    }

    const effectiveStart = Math.max(1, Math.min(startLine ?? 1, fileLines.length));
    const maxForFinding = Math.min(MAX_SOURCE_REF_LINES_PER_FINDING, remainingTotal);
    const requestedEnd = Math.min(endLine ?? effectiveStart + maxForFinding - 1, fileLines.length);
    const clampedEnd = Math.min(requestedEnd, effectiveStart + maxForFinding - 1);
    const slice = fileLines.slice(effectiveStart - 1, clampedEnd);
    remainingTotal -= slice.length;
    const truncated = clampedEnd < requestedEnd;

    blocks.push(
      [
        `#### \`${finding.id}\` — \`${finding.sourceRef}\` (lines ${effectiveStart}-${clampedEnd}${truncated ? `, truncated from ${requestedEnd}` : ''})`,
        '```',
        ...slice.map((line, i) => `${effectiveStart + i}: ${line}`),
        '```',
      ].join('\n'),
    );
  }

  return blocks.length > 0 ? blocks.join('\n\n') : undefined;
}

export function formatFindingHistorySection(
  findingIds: readonly string[],
  findingHistory: Readonly<Record<string, readonly RemediationFindingAttempt[]>>,
): string | undefined {
  const blocks: string[] = [];
  for (const id of findingIds) {
    const attempts = findingHistory[id] ?? [];
    if (attempts.length === 0) continue;
    const lines: string[] = [`#### Finding \`${id}\` (${attempts.length} prior attempt(s))`];
    if (attempts.length >= 2) {
      lines.push(
        `**ESCALATED: Architectural Redesign Mandatory** — this finding survived ${attempts.length} prior remediation attempt(s). Do NOT repeat prior local workarounds; redesign the underlying shared seam, ownership, or contract directly.`,
      );
    }
    for (const att of attempts) {
      const files =
        att.modifiedFiles.length > 0
          ? `; files: ${att.modifiedFiles.map((f) => `\`${f}\``).join(', ')}`
          : '';
      const reason = att.failureReason ? `; reason: ${att.failureReason}` : '';
      lines.push(
        `- Round ${att.round} (\`${att.workPackageId}\`, outcome: \`${att.outcome}\`${files}${reason}): ${att.summary}`,
      );
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.length > 0 ? blocks.join('\n\n') : undefined;
}

export interface DeterministicFindingGroup {
  readonly key: string;
  readonly findings: readonly GateFinding[];
  readonly targetUnits: readonly string[];
  readonly repairPaths: readonly string[];
}

export interface PartitionFindingsOptions {
  readonly maxGroups?: number;
  readonly onOverflow?: (overflowGroupCount: number, overflowFindingCount: number, mergedIntoKey: string) => void;
}

/**
 * Deterministically partition blocking findings at `$0` into balanced,
 * locality-coherent groups using a 2-step file-union + affinity bin-pack:
 *
 * 1. **Atomic Conflict Clusters (file-level union-find):** Any two findings
 *    sharing an overlapping normalized `repairPath` (falling back to `filePath`) are glued
 *    into the same indivisible cluster so parallel workers never intentionally
 *    race on the same file. Unlike unit-level unioning, unrelated files inside
 *    a hub crate stay separate and never collapse into one mega-group.
 * 2. **Locality-Aware Balanced Bin-Packing (`<= maxGroups`):** When more
 *    atomic clusters exist than `maxGroups`, small clusters in the same
 *    directory are coalesced up to `ceil(totalFindings / maxGroups)`, and any
 *    remaining clusters are placed into the lightest bucket sharing a
 *    directory/unit (or lightest bucket overall) — preventing both worker
 *    proliferation and lopsided last-bucket overflow dumps.
 */
export function partitionFindingsDeterministically(
  blockingFindings: readonly GateFinding[],
  units: readonly CompilationUnitSpec[] | undefined,
  options?: PartitionFindingsOptions,
): DeterministicFindingGroup[] {
  if (blockingFindings.length === 0) return [];
  const maxGroups = Math.max(1, options?.maxGroups ?? MAX_WORK_PACKAGES_PER_BATCH);

  const n = blockingFindings.length;
  const entryPaths = blockingFindings.map(effectiveRepairPaths);
  const entryUnits = entryPaths.map((paths) => matchedUnitIds(paths, units));
  const components = buildConflictComponents(
    blockingFindings.map((finding, i) => ({ finding, i })),
    { paths: ({ i }) => entryPaths[i]!, unscoped: 'together' },
  );

  interface MutableCluster {
    findings: GateFinding[];
    targetUnits: Set<string>;
    repairPaths: Set<string>;
    dirs: Set<string>;
  }

  const dirOf = (p: string): string => {
    const d = posix.dirname(p);
    return d === '.' ? '' : d;
  };

  const componentList: MutableCluster[] = [];
  for (const component of components) {
    const comp: MutableCluster = { findings: [], targetUnits: new Set(), repairPaths: new Set(), dirs: new Set() };
    for (const { finding, i } of component) {
      comp.findings.push(finding);
      for (const u of entryUnits[i]!) comp.targetUnits.add(u);
      for (const p of entryPaths[i]!) {
        comp.repairPaths.add(p);
        const d = dirOf(p);
        if (d) comp.dirs.add(d);
      }
    }
    componentList.push(comp);
  }

  const maxSev = (list: readonly GateFinding[]): number =>
    list.reduce((best, f) => Math.max(best, SEVERITY_RANK[f.severity]), 0);

  const clusterKey = (c: MutableCluster): string => {
    const sortedPaths = [...c.repairPaths].sort();
    const sortedUnits = [...c.targetUnits].sort();
    if (sortedPaths.length === 0 && sortedUnits.length === 0) return WORKSPACE_BUCKET;
    if (sortedUnits.length === 0) return sortedPaths[0]!;
    if (sortedPaths.length === 1) return sortedPaths[0]!;
    return sortedUnits.join('+');
  };

  const mergeInto = (dst: MutableCluster, src: MutableCluster): void => {
    dst.findings.push(...src.findings);
    for (const u of src.targetUnits) dst.targetUnits.add(u);
    for (const p of src.repairPaths) dst.repairPaths.add(p);
    for (const d of src.dirs) dst.dirs.add(d);
  };

  let clusters = componentList;

  // Step 2a: If more atomic clusters exist than `maxGroups`, coalesce small
  // clusters sharing the same directory up to a balanced target size.
  if (clusters.length > maxGroups) {
    const targetSize = Math.max(1, Math.ceil(n / maxGroups));
    const sortedForDir = [...clusters].sort(
      (a, b) =>
        b.findings.length - a.findings.length
        || maxSev(b.findings) - maxSev(a.findings)
        || clusterKey(a).localeCompare(clusterKey(b)),
    );
    const coalesced: MutableCluster[] = [];
    for (const c of sortedForDir) {
      if (c.dirs.size === 1) {
        const onlyDir = [...c.dirs][0]!;
        const partner = coalesced.find(
          (existing) =>
            existing.dirs.has(onlyDir)
            && existing.findings.length + c.findings.length <= targetSize,
        );
        if (partner) {
          mergeInto(partner, c);
          continue;
        }
      }
      coalesced.push(c);
    }
    clusters = coalesced;
  }

  // Step 2b: If still > `maxGroups`, balanced affinity bin-packing into
  // `maxGroups` buckets (preferring directory affinity -> unit affinity -> lightest).
  if (clusters.length > maxGroups) {
    const sorted = [...clusters].sort(
      (a, b) =>
        b.findings.length - a.findings.length
        || maxSev(b.findings) - maxSev(a.findings)
        || clusterKey(a).localeCompare(clusterKey(b)),
    );
    const buckets: MutableCluster[] = sorted.slice(0, maxGroups);
    const overflow = sorted.slice(maxGroups);
    let overflowFindings = 0;

    for (const item of overflow) {
      overflowFindings += item.findings.length;
      let bestBucketIdx = 0;
      let bestScore = -1;
      let bestSize = Number.POSITIVE_INFINITY;

      for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
        const bucket = buckets[bIdx]!;
        const affinity = [...item.dirs].some((d) => bucket.dirs.has(d))
          ? 2
          : [...item.targetUnits].some((u) => bucket.targetUnits.has(u)) ? 1 : 0;
        const size = bucket.findings.length;
        if (size < bestSize || (size === bestSize && affinity > bestScore)) {
          bestScore = affinity;
          bestSize = size;
          bestBucketIdx = bIdx;
        }
      }

      mergeInto(buckets[bestBucketIdx]!, item);
    }

    clusters = buckets;
    options?.onOverflow?.(
      overflow.length,
      overflowFindings,
      `${buckets.length} balanced bucket(s)`,
    );
  }

  // Build readable deterministic keys (use unit name when unique across groups,
  // or unit + representative path when a unit spans multiple parallel groups).
  const unitGroupCounts = new Map<string, number>();
  for (const c of clusters) {
    if (c.targetUnits.size > 0) {
      const uKey = [...c.targetUnits].sort().join('+');
      unitGroupCounts.set(uKey, (unitGroupCounts.get(uKey) ?? 0) + 1);
    }
  }

  return clusters
    .map((comp) => {
      const sortedUnits = [...comp.targetUnits].sort();
      const sortedPaths = [...comp.repairPaths].sort();
      const unitKey = sortedUnits.join('+');
      const key =
        sortedUnits.length > 0
          ? (unitGroupCounts.get(unitKey) ?? 0) > 1 && sortedPaths.length > 0
            ? `${unitKey}:${sortedPaths[0]!}`
            : unitKey
          : sortedPaths.length > 0
            ? sortedPaths[0]!
            : WORKSPACE_BUCKET;
      return {
        key,
        findings: comp.findings,
        targetUnits: sortedUnits,
        repairPaths: sortedPaths,
      };
    })
    .sort(
      (a, b) =>
        maxSev(b.findings) - maxSev(a.findings)
        || b.findings.length - a.findings.length
        || a.key.localeCompare(b.key),
    );
}

function makeDeterministicPackage(
  id: string,
  group: DeterministicFindingGroup,
  verificationHint: string,
  findingHistory: Readonly<Record<string, readonly RemediationFindingAttempt[]>>,
): RemediationPackage {
  const escalatedIds = group.findings
    .map((f) => f.id)
    .filter((fid) => (findingHistory[fid]?.length ?? 0) >= 2);
  const title =
    group.key === WORKSPACE_BUCKET
      ? 'Workspace-level remediation'
      : `Remediate findings in ${group.key}`;

  const briefLines = [
    'Resolve the assigned blocking finding(s) at their architectural root cause across the full workspace:',
    ...(escalatedIds.length > 0
      ? [
          `**ESCALATED ARCHITECTURAL REDESIGN MANDATORY**: finding(s) ${escalatedIds.map((fid) => `\`${fid}\``).join(', ')} survived >= 2 prior remediation attempts. Redesign the underlying shared seam, ownership, or contract directly instead of repeating local workarounds.`,
        ]
      : []),
    ...group.findings.map(
      (f) =>
        `- \`${f.id}\`: ${stripVTControlCharacters(f.message)}${f.suggestedFix ? ` (${stripVTControlCharacters(f.suggestedFix)})` : ''}`,
    ),
  ];
  return {
    id,
    title,
    findingIds: group.findings.map((f) => f.id),
    targetUnits: [...group.targetUnits],
    affectedPaths: [...group.repairPaths],
    designBrief: briefLines.join('\n'),
    antiPatterns: [
      'Do not apply per-callsite band-aid workarounds, suppressions, or weakened tests when refactoring the shared internal seam solves the defect class cleanly.',
    ],
    verificationHint,
    status: 'pending',
  };
}

export interface RemediationContext {
  readonly ctx: RemediationExecutionContext;
  readonly stage: RemediationStage;
  readonly scopeLabel: string;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly findingHistory: Record<string, RemediationFindingAttempt[]>;
  readonly onPersist: (batch: RemediationBatch) => void;
  readonly validateOwnershipReport?: (pkg: RemediationPackage, output: ResolverOutput) => readonly Stage4OwnershipBlockedFinding[];
  readonly parentSpanId?: string;
  readonly roundLabel?: string;
  readonly roundDiagDir?: string;
  readonly diagLogPath?: string;
  readonly failureSummaryPath?: string;
  readonly failureManifestPath?: string;
  readonly oracleCommandOutput?: string;
}

export interface NewRemediationBatch extends RemediationContext {
  readonly globalRound: number;
  readonly blockingFindings: readonly GateFinding[];
  readonly workspacePackages?: readonly RemediationPackage[];
  readonly forceSerial?: boolean;
  readonly verification?: RemediationBatch['verification'];
  readonly maxAttempts?: number;
  readonly promptSections?: Readonly<Record<string, string>>;
}

export function buildRemediationSourceContext(
  ctx: Pick<PlanReadContext, 'frozenPlan'>,
  kind: RemediationKind,
  options: BuildSourceContextOptions,
): string | undefined {
  const direct = buildSourceContextSection(ctx, options);
  if (direct || kind !== 'oracle' || !ctx.frozenPlan || ctx.frozenPlan.units.length === 0) {
    return direct;
  }
  return buildSourceContextSection(ctx, {
    targetUnitIds: ctx.frozenPlan.units.map((u) => u.id),
  });
}

/**
 * Build a `$0` deterministic connected-component `RemediationBatch` for Stage 4
 * oracle failures or Stage 5 cross-unit audit findings (zero LLM calls).
 */
export function buildDeterministicRemediationBatch(input: NewRemediationBatch): RemediationBatch {
  const {
    ctx,
    stage,
    commitOid,
    treeOid,
    scopeLabel,
    globalRound,
    blockingFindings,
    findingHistory,
  } = input;
  const kind = stage === 4 ? 'oracle' : 'audit';
  const stageTag = `stage${stage}`;
  const verificationHint = defaultVerificationHint(ctx);
  const batchId = `${stageTag}-batch-${scopeLabel}${input.verification === 'cold' ? '-cold' : ''}-r${globalRound}`;

  const effectiveMaxGroups = input.forceSerial
    ? 1
    : Math.min(8, Math.max(MAX_WORK_PACKAGES_PER_BATCH, ctx.spec.agents.concurrency));
  const groups = partitionFindingsDeterministically(blockingFindings, ctx.frozenPlan?.units, {
    maxGroups: effectiveMaxGroups,
    onOverflow: (overflowGroupCount, overflowFindingCount, mergedIntoKey) => {
      ctx.logger.info(
        `Stage ${stage} ${kind} remediation (${scopeLabel}, round ${globalRound}): balanced ${overflowGroupCount} overflow cluster(s) (${overflowFindingCount} finding(s)) into ${mergedIntoKey} (cap ${effectiveMaxGroups})`,
      );
    },
  });

  const packages = input.workspacePackages ?? groups.map((group, idx) =>
    makeDeterministicPackage(`wp-${idx + 1}`, group, verificationHint, findingHistory),
  );

  ctx.logger.info(
    `Stage ${stage} ${kind} deterministic partitioning (${scopeLabel}, round ${globalRound}): grouped ${blockingFindings.length} blocking finding(s) into ${packages.length} connected-component Work Package(s) [${packages.map((p) => `${p.id}:${p.findingIds.length}`).join(', ')}]`,
  );

  return {
    batchId,
    verification: input.verification,
    maxAttempts: input.maxAttempts,
    forceSerial: input.forceSerial,
    promptSections: input.promptSections ? { ...input.promptSections } : undefined,
    sourceRound: globalRound,
    preBatchCommit: commitOid,
    preBatchTree: treeOid,
    lastPromotedCommit: commitOid,
    lastPromotedTree: treeOid,
    packages: [...packages],
    findings: [...blockingFindings],
  };
}
