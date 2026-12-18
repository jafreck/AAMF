import type { RemediationExecutionContext } from '../runtime/capabilities.js';
import type { ResolverBlockedFinding } from '../../agents/role-schemas.js';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { CompilationUnitSpec, FrozenPlan, GateFinding, GateResult, RemediationBatch, RemediationFinding, RemediationFindingAttempt, RemediationPackage } from '../../spec/contracts.js';
import { buildDiagnosticPack, computeFindingId } from '../../verification/diagnostic-pack.js';
import type { SourceGraphSnapshot } from '../../analysis/source-index.js';
import type { MigrationSpec } from '../../spec/schema.js';
import { buildConflictComponents, isPathInsidePrefix, matchPathToCompilationUnit, matchedUnitIds, normalizeRepoRelativePath, normalizeUniqueRepoPrefixes, normalizeUniqueRepoRelativePaths, normalizeUnitTargetPath } from '../../workspace/paths.js';

export const MAX_FINDING_HISTORY_ENTRIES = 5;
const MAX_SOURCE_FILES_PER_UNIT = 20;
const MAX_TOTAL_SOURCE_FILES = 40;
const MAX_BOUNDARY_CONTRACTS = 10;
const MAX_REPAIR_COMMAND_OUTPUT = 2_400;
export const MAX_SOURCE_REF_LINES_PER_FINDING = 80;
export const MAX_SOURCE_REF_LINES_TOTAL = 300;
const WORKSPACE_BUCKET = '<workspace>';

export type RemediationStage = 4 | 5;

export function unownedRepairPaths(pkg: RemediationPackage, paths: readonly string[]): string[] {
  return paths.filter((path) => !pkg.affectedPaths.some((prefix) => isPathInsidePrefix(path, prefix))).sort();
}

export function requestedRepairPaths(
  pkg: RemediationPackage,
  reports: readonly ResolverBlockedFinding[],
): ReadonlyMap<string, readonly string[]> {
  const requested = new Map<string, readonly string[]>();
  for (const report of reports) {
    if (!pkg.findingIds.includes(report.findingId)) continue;
    const paths = normalizeUniqueRepoRelativePaths(report.requiredPaths);
    const outside = unownedRepairPaths(pkg, paths);
    if (outside.length > 0) requested.set(report.findingId, [...new Set([...(requested.get(report.findingId) ?? []), ...outside])].sort());
  }
  return requested;
}

function verificationDiagnostic(gate: GateResult, finding: GateFinding): NonNullable<RemediationFinding['verificationDiagnostic']> {
  const { gateName, evidence } = gate;
  if (normalizeUniqueRepoPrefixes(finding.repairPaths).length > 0) return { gateName };
  const outputs: unknown = evidence?.['outputs'];
  const command = outputs && typeof outputs === 'object'
    ? Object.entries(outputs).find(([label]) =>
      finding.id === `${gateName}:${label}-failed` || finding.id === `${gateName}:${label}-workspace-mutated`)
    : undefined;
  const commandEvidence: unknown = command?.[1] ?? evidence;
  if ((!command && gate.findings.length > 0 && finding.id !== `${gateName}:command-failed`)
    || !commandEvidence || typeof commandEvidence !== 'object') return { gateName };
  const effectiveCommand = 'effectiveCommand' in commandEvidence && typeof commandEvidence.effectiveCommand === 'string'
    ? stripVTControlCharacters(commandEvidence.effectiveCommand) : undefined;
  const { commandOutput } = buildDiagnosticPack([{
    ...gate, gateName: command ? `${gateName}:${command[0]}` : gateName, evidence: { ...commandEvidence },
  }], { maxCommandOutputChars: MAX_REPAIR_COMMAND_OUTPUT });
  return {
    gateName,
    ...(command ? { commandLabel: command[0] } : {}),
    ...(effectiveCommand ? { effectiveCommand } : {}),
    ...(commandOutput ? { commandOutput } : {}),
  };
}

export function collectVerificationRepairFindings(results: readonly GateResult[]): RemediationFinding[] {
  const findings = results.filter((gate) => !gate.passed).flatMap((gate) => {
    const items: readonly GateFinding[] = gate.findings.length > 0 ? gate.findings : [{
      id: `${gate.gateName}:fallback`, severity: 'critical', category: 'gate-failure',
      message: `Gate '${gate.gateName}' failed without a structured finding`,
    }];
    return items.map((finding) => ({ gate, finding }));
  });
  const counts = new Map<string, number>();
  for (const { finding } of findings) counts.set(finding.id, (counts.get(finding.id) ?? 0) + 1);
  const unique = new Map<string, RemediationFinding>();
  for (const { finding, gate } of findings) {
    const id = (counts.get(finding.id) ?? 0) > 1 ? computeFindingId(gate.gateName, finding) : finding.id;
    const prior = unique.get(id);
    if (!prior) {
      unique.set(id, { ...finding, id, verificationDiagnostic: verificationDiagnostic(gate, finding) });
      continue;
    }
    const first = normalizeUniqueRepoPrefixes(prior.repairPaths);
    const next = normalizeUniqueRepoPrefixes(finding.repairPaths);
    unique.set(id, { ...prior, repairPaths: first.length && next.length ? normalizeUniqueRepoPrefixes([...first, ...next]) : undefined });
  }
  return [...unique.values()];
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

export function formatRawFindingBlock(finding: RemediationFinding): string {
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
  const diagnostic = finding.verificationDiagnostic;
  const gate = diagnostic ? ` [gate: ${diagnostic.gateName}${diagnostic.commandLabel ? ` / ${diagnostic.commandLabel}` : ''}]` : '';
  const lines = [
    `- \`${finding.id}\` **${finding.severity.toUpperCase()}** [${finding.category}]${gate}${loc}${repair}${srcRef}: ${stripVTControlCharacters(finding.message)}`,
  ];
  if (diagnostic?.effectiveCommand) lines.push(`  - Effective command: \`${diagnostic.effectiveCommand}\``);
  if (diagnostic?.commandOutput) lines.push('  - Command output:', '', ...diagnostic.commandOutput.split('\n').map((line) => `        ${line}`));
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
    const attempts = Object.hasOwn(findingHistory, id) ? findingHistory[id] ?? [] : [];
    if (attempts.length === 0) continue;
    const lines: string[] = [`#### Finding \`${id}\` (${attempts.length} prior attempt(s))`];
    for (const att of attempts) {
      const reason = att.failureReason ? `; reason: ${att.failureReason}` : '';
      lines.push(`- Round ${att.round}: \`${att.outcome}\`${reason}`);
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

/** A diagnostic location is read evidence, not permission to write there. */
export function partitionFindingsDeterministically(
  blockingFindings: readonly GateFinding[],
  units: readonly CompilationUnitSpec[] | undefined,
): DeterministicFindingGroup[] {
  const entries = blockingFindings.map((finding) => {
    const paths = normalizeUniqueRepoPrefixes(finding.repairPaths);
    return { finding, paths: paths.length > 0 ? paths : ['.'] };
  });
  return buildConflictComponents(entries, { paths: (entry) => entry.paths }).map((group) => {
    const paths = [...new Set(group.flatMap((entry) => entry.paths))].sort();
    const scopedPaths = paths.filter((path) => path !== '.');
    const findings = group.map((entry) => entry.finding).sort((a, b) => a.id.localeCompare(b.id));
    const evidence = normalizeUniqueRepoRelativePaths(findings.flatMap((finding) => finding.filePath ? [finding.filePath] : []));
    const targetUnits = new Set(matchedUnitIds([...scopedPaths, ...evidence], units));
    for (const unit of units ?? []) {
      const target = normalizeUnitTargetPath(unit.targetPath);
      if (target && scopedPaths.some((path) => isPathInsidePrefix(target, path))) targetUnits.add(unit.id);
    }
    return {
      key: paths.includes('.') ? WORKSPACE_BUCKET : paths[0]!,
      findings,
      targetUnits: [...targetUnits].sort(),
      repairPaths: paths.includes('.') ? ['.'] : paths,
    };
  }).sort((a, b) => a.key.localeCompare(b.key));
}

export interface RemediationContext {
  readonly ctx: RemediationExecutionContext;
  readonly stage: RemediationStage;
  readonly scopeLabel: string;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly findingHistory: Record<string, RemediationFindingAttempt[]>;
  readonly onPersist: (batch: RemediationBatch) => void;
  readonly parentSpanId?: string;
  readonly roundLabel?: string;
}

export interface NewRemediationBatch extends RemediationContext {
  readonly globalRound: number;
  readonly blockingFindings: readonly RemediationFinding[];
  readonly verification?: RemediationBatch['verification'];
  readonly coldAttempt?: number;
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
  const batchId = `${stageTag}-batch-${scopeLabel}${input.coldAttempt ? `-cold-${input.coldAttempt}` : ''}-r${globalRound}`;
  const findings = new Map(blockingFindings.map((finding) => [finding.id, finding]));
  // Follow host diagnostics only from findings that are still open.
  for (const { id } of findings.values()) {
    const retry = Object.hasOwn(findingHistory, id) ? findingHistory[id]?.at(-1)?.retryVerification : undefined;
    for (const next of retry ?? []) {
      if (!findings.has(next.id)) findings.set(next.id, next);
    }
  }
  for (const finding of findings.values()) {
    const required = Object.hasOwn(findingHistory, finding.id) ? findingHistory[finding.id]?.at(-1)?.requiredPaths : undefined;
    if (required?.length && normalizeUniqueRepoPrefixes(finding.repairPaths).length > 0) {
      findings.set(finding.id, { ...finding, repairPaths: normalizeUniqueRepoPrefixes([...(finding.repairPaths ?? []), ...required]) });
    }
  }
  const groups = partitionFindingsDeterministically([...findings.values()], ctx.frozenPlan?.units);
  const packages: RemediationPackage[] = groups.map((group, idx) => ({
    id: `wp-${idx + 1}`,
    title: group.key === WORKSPACE_BUCKET ? 'Workspace-level remediation' : `Remediate findings in ${group.key}`,
    findingIds: group.findings.map((finding) => finding.id),
    targetUnits: [...group.targetUnits],
    affectedPaths: [...group.repairPaths],
    status: 'pending',
  }));

  ctx.logger.info(
    `Stage ${stage} ${kind} deterministic partitioning (${scopeLabel}, round ${globalRound}): grouped ${blockingFindings.length} blocking finding(s) into ${packages.length} connected-component Work Package(s) [${packages.map((p) => `${p.id}:${p.findingIds.length}`).join(', ')}]`,
  );

  return {
    batchId,
    verification: input.verification,
    coldAttempt: input.coldAttempt,
    sourceRound: globalRound,
    preBatchCommit: commitOid,
    preBatchTree: treeOid,
    lastPromotedCommit: commitOid,
    lastPromotedTree: treeOid,
    packages: [...packages],
    findings: [...findings.values()],
  };
}
