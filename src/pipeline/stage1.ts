/**
 * Stage 1: Architect & Propose with Deterministic Validation, Bounded Repair,
 * UTF-8 Prompt Budgeting, and Optional Rollback-Guarded `$0` Scheduling Refinement.
 *
 * Produces validated `ArchitectureProposal`, `architecture.md`, `patterns.md`,
 * `charter.md`, `scheduling-refinement.json`, and restart safe point `plan`
 * (`refs/aamf/runs/<id>/safe/plan`).
 *
 * @module pipeline/stage1
 */

import { join } from 'node:path';
import {
  analyzeConsumerClusters,
  buildDirectedFileCallGraph,
  buildFreezePlanOptions,
  computePreProposalBoundarySummary,
  computeProposalBoundaryReview,
  estimateUnitDagCriticalPath,
  freezeExecutablePlan,
  normalizeSourcePath,
  renderStructuralHintsMarkdown,
  validateArchitectureProposal,
  type ArchitectureProposal,
  type ConsumerClusterHint,
  type DirectedFileCallGraph,
  type ProposalBoundaryReview,
  type ProposalValidationResult,
  type StructuralHintsReport,
  type UnitDagCriticalPathReport,
} from '../analysis/index.js';
import {
  DEFAULT_MAX_DYNAMIC_BYTES,
  type ArchitectOutput,
  type DiagnosticPack as PromptDiagnosticPack,
} from '../agents/index.js';
import type { GateFinding } from '../spec/contracts.js';
import { atomicWrite, ensureDir, writeJson } from '../util/fs.js';
import {
  runWithSpan,
  type PipelineContext,
  type SchedulingRefinementPlanSnapshot,
  type SchedulingRefinementRecord,
  type Stage1Output,
} from './types.js';

const MAX_REPAIR_ROUNDS = 3;
const DETERMINISTIC_PROJECTION_CREATED_AT = '1970-01-01T00:00:00.000Z';

// Conservative eligibility & bottleneck thresholds for optional $0 scheduling refinement
const MIN_REFINEMENT_FILES = 20;
const MIN_REFINEMENT_REPO_LINES = 20_000;
const MIN_LINE_PROXY_COVERAGE = 0.90;
const MIN_BOTTLENECK_FILES = 6;
const MIN_BOTTLENECK_TASKS = 15;
const MIN_BOTTLENECK_LINE_SHARE = 0.25;
const MIN_BOTTLENECK_CP_SHARE = 0.35;
const MIN_NON_LARGEST_FILE_LINE_SHARE = 0.20;
const MIN_PLAUSIBLE_CLUSTERS = 2;
const MIN_CLUSTER_FILES = 2;
const MIN_CLUSTER_LINE_SHARE = 0.05;
const MIN_CLUSTER_OUT_CALLS = 5;
const MAX_CLUSTER_REVERSE_RATIO = 0.10;
const MIN_CP_IMPROVEMENT_FACTOR = 0.90;
const MAX_UNIT_COUNT_GROWTH = 3;
const MAX_TASK_COUNT_DELTA_RATIO = 0.20;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function architectOutputToProposal(output: ArchitectOutput): ArchitectureProposal {
  const contractByUnit = new Map<string, string>();
  for (const bc of output.boundaryContracts) {
    if (!contractByUnit.has(bc.unitId)) {
      contractByUnit.set(bc.unitId, bc.contract);
    }
  }

  const units = output.units.map((u) => {
    const inferredContract = u.externalContract ?? contractByUnit.get(u.id);
    return {
      ...u,
      ...(inferredContract !== undefined ? { externalContract: inferredContract } : {}),
    };
  });

  const hasSplits =
    output.submoduleSplits !== undefined && Object.keys(output.submoduleSplits).length > 0;
  const hasCycleBreaks = output.cycleBreaks !== undefined && output.cycleBreaks.length > 0;
  const hasBoundaryContracts = output.boundaryContracts.length > 0;
  return {
    units,
    ...(hasSplits ? { submoduleSplits: output.submoduleSplits } : {}),
    ...(hasCycleBreaks ? { cycleBreaks: output.cycleBreaks } : {}),
    ...(hasBoundaryContracts
      ? {
          boundaryContracts: output.boundaryContracts.map((bc) => ({
            unitId: bc.unitId,
            contract: bc.contract,
            ...(bc.sharedTypes.length > 0 ? { sharedTypes: [...bc.sharedTypes] } : {}),
          })),
        }
      : {}),
  };
}

function estimateDiagnosticBytes(pack?: PromptDiagnosticPack): number {
  if (!pack) return 0;
  let bytes = Buffer.byteLength(pack.reason, 'utf-8') + 256;
  if (pack.commandOutput) bytes += Buffer.byteLength(pack.commandOutput, 'utf-8') + 64;
  if (pack.failedDiff) bytes += Buffer.byteLength(pack.failedDiff, 'utf-8') + 64;
  for (const f of pack.findings ?? []) {
    bytes +=
      Buffer.byteLength(f.id, 'utf-8')
      + Buffer.byteLength(f.category, 'utf-8')
      + Buffer.byteLength(f.message, 'utf-8')
      + Buffer.byteLength(f.filePath ?? '', 'utf-8')
      + Buffer.byteLength(f.suggestedFix ?? '', 'utf-8')
      + 48;
  }
  return bytes;
}

function truncateUtf8Clean(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf-8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf-8');
  let cut = Math.min(maxBytes, buf.length);
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) {
    cut -= 1;
  }
  return buf.subarray(0, cut).toString('utf-8');
}

function budgetLineList(
  items: readonly string[],
  maxBytes: number,
  moduleDocsDir: string,
): string {
  if (items.length === 0) return '*(none)*';
  const full = items.join('\n');
  if (Buffer.byteLength(full, 'utf-8') <= maxBytes) return full;

  const worstNotice = `\n... (${items.length} omitted; full inventory available in moduleDocsDir: ${moduleDocsDir})`;
  const noticeReserve = Buffer.byteLength(worstNotice, 'utf-8');
  const contentBudget = Math.max(0, maxBytes - noticeReserve);

  const kept: string[] = [];
  let usedBytes = 0;
  for (const item of items) {
    const lineBytes = Buffer.byteLength(item, 'utf-8') + (kept.length > 0 ? 1 : 0);
    if (usedBytes + lineBytes > contentBudget) break;
    kept.push(item);
    usedBytes += lineBytes;
  }

  const omitted = items.length - kept.length;
  const notice = `... (${omitted} omitted; full inventory available in moduleDocsDir: ${moduleDocsDir})`;
  if (kept.length === 0) {
    return truncateUtf8Clean(notice, maxBytes);
  }
  return `${kept.join('\n')}\n${notice}`;
}

function budgetMarkdownSection(
  text: string,
  maxBytes: number,
  moduleDocsDir: string,
): string {
  if (Buffer.byteLength(text, 'utf-8') <= maxBytes) return text;
  const lines = text.split('\n');
  const worstNotice = `\n... (${lines.length} line(s) omitted; full inventory available in moduleDocsDir: ${moduleDocsDir})`;
  const reserve = Buffer.byteLength(worstNotice, 'utf-8');
  const contentBudget = Math.max(0, maxBytes - reserve);

  const kept: string[] = [];
  let usedBytes = 0;
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, 'utf-8') + (kept.length > 0 ? 1 : 0);
    if (usedBytes + lineBytes > contentBudget) break;
    kept.push(line);
    usedBytes += lineBytes;
  }

  const omitted = lines.length - kept.length;
  const notice = `... (${omitted} line(s) omitted; full inventory available in moduleDocsDir: ${moduleDocsDir})`;
  if (kept.length === 0) {
    return truncateUtf8Clean(notice, maxBytes);
  }
  return `${kept.join('\n')}\n${notice}`;
}

interface ArchitectInputCache {
  readonly summaryJson: string;
  readonly fileItems: readonly string[];
  readonly sccItems: readonly string[];
  readonly preBoundaryMarkdown: string;
  readonly structuralHintsMarkdown?: string;
  readonly giantSymbolItems: readonly string[];
  readonly moduleDocsDir: string;
}

function prepareArchitectInputCache(
  ctx: PipelineContext,
  fileGraph: DirectedFileCallGraph,
  repoHints: StructuralHintsReport,
): ArchitectInputCache {
  const sourceIndex = ctx.sourceIndex;
  if (!sourceIndex) {
    throw new Error('Stage 1 requires Stage 0 sourceIndex');
  }

  const summaryJson = JSON.stringify(
    {
      totalFiles: sourceIndex.summary.totalFiles,
      totalSymbols: sourceIndex.summary.totalSymbols,
      totalEdges: sourceIndex.summary.totalEdges,
      totalLines: sourceIndex.summary.totalLines,
      estimatedSymbolSpanLines: fileGraph.totalEstimatedLines,
      unresolvedCallEdgesExcluded: fileGraph.unresolvedCallEdgeCount,
    },
    null,
    2,
  );

  const fileItems = sourceIndex.graph.files.map((f) => {
    const stats = fileGraph.nodeStats.get(f.path);
    const syms = stats?.symbolCount ?? (sourceIndex.graph.symbolsByFile.get(f.path)?.length ?? 0);
    const estLines = stats?.estimatedLines ?? 0;
    const inW = stats?.inWeight ?? 0;
    const outW = stats?.outWeight ?? 0;
    return `- \`${f.path}\` (${f.language}, ~${estLines} lines proxy, ${syms} symbols, in=${inW}, out=${outW})`;
  });

  const sccItems = sourceIndex.fileSccs.map(
    (scc, idx) => `- SCC ${idx + 1} (${scc.length} files): ${scc.map((f) => `\`${f}\``).join(', ')}`,
  );

  const maxLines = ctx.spec.pipeline.maxLinesPerTask;
  const giantSymbolItems = sourceIndex.graph.symbols
    .filter((s) => (s.end_line - s.start_line + 1) > maxLines)
    .map((s) => {
      const lines = s.end_line - s.start_line + 1;
      const metrics = sourceIndex.graph.symbolMetricsById.get(s.id);
      return {
        file: s.file_path ?? '',
        name: s.name,
        startLine: s.start_line,
        endLine: s.end_line,
        lines,
        cyclomatic: metrics?.cyclomatic,
      };
    })
    .sort((a, b) => (b.lines - a.lines) || cmp(a.file, b.file) || (a.startLine - b.startLine))
    .map(
      (g) =>
        `- \`${g.file}\` \`${g.name}\` (lines ${g.startLine}..${g.endLine}, ${g.lines} lines${g.cyclomatic !== undefined ? `, cyclomatic=${g.cyclomatic}` : ''})`,
    );

  const preBoundary = computePreProposalBoundarySummary(sourceIndex.graph);
  const structuralHintsMarkdown =
    repoHints.clusters.length > 0 || repoHints.omittedOversizedSccs.length > 0
      ? renderStructuralHintsMarkdown(repoHints)
      : undefined;

  return {
    summaryJson,
    fileItems,
    sccItems,
    preBoundaryMarkdown: preBoundary.summaryMarkdown,
    ...(structuralHintsMarkdown ? { structuralHintsMarkdown } : {}),
    giantSymbolItems,
    moduleDocsDir: sourceIndex.moduleDocsDir,
  };
}

/**
 * Assemble UTF-8 byte-budgeted `extraSections` for Stage 1 `architect` prompts,
 * reserving UTF-8 budget for `diagnosticPack` first so diagnostics are NEVER
 * truncated on 500–5,000-file repositories.
 */
function buildBudgetedArchitectSections(
  cache: ArchitectInputCache,
  diagnosticPack?: PromptDiagnosticPack,
  maxDynamicBytes: number = DEFAULT_MAX_DYNAMIC_BYTES,
): Record<string, string> {
  const diagReserve = estimateDiagnosticBytes(diagnosticPack);
  const framingReserve = 4 * 1024;
  const totalSectionsBudget = Math.max(8 * 1024, maxDynamicBytes - diagReserve - framingReserve);

  const summaryBlock = `\`\`\`json\n${cache.summaryJson}\n\`\`\``;
  const summaryBytes = Buffer.byteLength(summaryBlock, 'utf-8');
  const remaining = Math.max(4 * 1024, totalSectionsBudget - summaryBytes);

  const hasHints = Boolean(cache.structuralHintsMarkdown);
  const hasGiants = cache.giantSymbolItems.length > 0;

  const fileWeight = 45;
  const sccWeight = 15;
  const boundaryWeight = 18;
  const hintsWeight = hasHints ? 12 : 0;
  const giantsWeight = hasGiants ? 10 : 0;
  const totalWeight = fileWeight + sccWeight + boundaryWeight + hintsWeight + giantsWeight;

  const budgetFor = (w: number): number => Math.max(512, Math.floor((remaining * w) / totalWeight));

  const sections: Record<string, string> = {
    'Codebase Summary': summaryBlock,
    'In-Scope Source Files (100% Ownership Required)': budgetLineList(
      cache.fileItems,
      budgetFor(fileWeight),
      cache.moduleDocsDir,
    ),
    'File-Level Call SCCs':
      cache.sccItems.length > 0
        ? budgetLineList(cache.sccItems, budgetFor(sccWeight), cache.moduleDocsDir)
        : '*(none — source file call graph is acyclic)*',
    '$0 Lore Boundary Review (Pre-Proposal)': budgetMarkdownSection(
      cache.preBoundaryMarkdown,
      budgetFor(boundaryWeight),
      cache.moduleDocsDir,
    ),
  };

  if (cache.structuralHintsMarkdown) {
    sections['$0 Structural Hints (Candidate Consumer Clusters)'] = budgetMarkdownSection(
      cache.structuralHintsMarkdown,
      budgetFor(hintsWeight),
      cache.moduleDocsDir,
    );
  }

  if (cache.giantSymbolItems.length > 0) {
    sections['Giant Monolithic Symbols (Consider submoduleSplits)'] = budgetLineList(
      cache.giantSymbolItems,
      budgetFor(giantsWeight),
      cache.moduleDocsDir,
    );
  }

  return sections;
}

function renderArchitectureMarkdown(
  projectName: string,
  output: ArchitectOutput,
  proposal: ArchitectureProposal,
): string {
  const lines: string[] = [
    `# Migration Architecture — ${projectName}`,
    '',
    '## Summary',
    '',
    output.summary,
    '',
    '## Compilation Units',
    '',
  ];

  for (const unit of proposal.units) {
    lines.push(
      `### \`${unit.id}\` — ${unit.name}`,
      `- **Target Path**: \`${unit.targetPath}\``,
      ...(unit.packageName ? [`- **Package Name**: \`${unit.packageName}\``] : []),
      `- **Depends On**: ${unit.dependsOn.length > 0 ? unit.dependsOn.map((d) => `\`${d}\``).join(', ') : '*(none)*'}`,
      ...(unit.externalContract ? [`- **External Contract**: ${unit.externalContract}`] : []),
      `- **Source Files (${unit.sourceFiles.length})**: ${unit.sourceFiles.map((f) => `\`${f}\``).join(', ')}`,
      '',
    );
  }

  if (output.boundaryContracts.length > 0) {
    lines.push('## Boundary Contracts', '');
    for (const bc of output.boundaryContracts) {
      const types = bc.sharedTypes.length > 0 ? ` (types: ${bc.sharedTypes.join(', ')})` : '';
      lines.push(`- \`${bc.unitId}\`: ${bc.contract}${types}`);
    }
    lines.push('');
  }

  if (proposal.cycleBreaks && proposal.cycleBreaks.length > 0) {
    lines.push('## Cross-Unit Cycle Breaks', '');
    for (const cb of proposal.cycleBreaks) {
      lines.push(`- \`${cb.fromUnit}\` <-> \`${cb.toUnit}\`: ${cb.contract}`);
    }
    lines.push('');
  }

  if (output.risks.length > 0) {
    lines.push('## Identified Risks', '');
    for (const risk of output.risks) {
      lines.push(`- ${risk}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function deriveCharterMarkdown(
  projectName: string,
  output: ArchitectOutput,
  proposal: ArchitectureProposal,
  boundaryReview: ProposalBoundaryReview,
): string {
  if (output.charter && output.charter.trim().length > 0) {
    const base = output.charter.trimEnd();
    const missingCycleBreaks = (proposal.cycleBreaks ?? []).filter(
      (cb) => !base.includes(cb.contract),
    );
    const missingBoundaries = output.boundaryContracts.filter(
      (bc) => !base.includes(bc.contract),
    );
    if (missingCycleBreaks.length === 0 && missingBoundaries.length === 0) {
      return `${base}\n`;
    }
    const appended: string[] = [base, '', '## Explicit Cross-Unit Seam & Cycle-Break Contracts', ''];
    if (missingCycleBreaks.length > 0) {
      appended.push('### Cross-Unit Cycle Breaks', '');
      for (const cb of missingCycleBreaks) {
        appended.push(`- **\`${cb.fromUnit}\` <-> \`${cb.toUnit}\`**: ${cb.contract}`);
      }
      appended.push('');
    }
    if (missingBoundaries.length > 0) {
      appended.push('### Boundary Contracts', '');
      for (const bc of missingBoundaries) {
        const shared = bc.sharedTypes.length > 0 ? ` (shared types: ${bc.sharedTypes.join(', ')})` : '';
        appended.push(`- **\`${bc.unitId}\`**: ${bc.contract}${shared}`);
      }
      appended.push('');
    }
    return `${appended.join('\n').trimEnd()}\n`;
  }
  const lines: string[] = [
    `# Cross-Cutting Contract Charter — ${projectName}`,
    '',
    '## Core Conventions & Patterns',
    '',
    output.patterns.trim(),
    '',
  ];
  if (output.boundaryContracts.length > 0) {
    lines.push('## Boundary & ABI Contracts', '');
    for (const bc of output.boundaryContracts) {
      const shared = bc.sharedTypes.length > 0 ? ` (shared types: ${bc.sharedTypes.join(', ')})` : '';
      lines.push(`- **\`${bc.unitId}\`**: ${bc.contract}${shared}`);
    }
    lines.push('');
  }
  if (proposal.cycleBreaks && proposal.cycleBreaks.length > 0) {
    lines.push('## Cross-Unit Cycle Breaks', '');
    for (const cb of proposal.cycleBreaks) {
      lines.push(`- **\`${cb.fromUnit}\` <-> \`${cb.toUnit}\`**: ${cb.contract}`);
    }
    lines.push('');
  }
  const publicUnits = proposal.units.filter((u) => u.isPublicBoundary || u.externalContract);
  if (publicUnits.length > 0) {
    lines.push('## External / Public Boundary Units', '');
    for (const u of publicUnits) {
      lines.push(`- \`${u.id}\` (\`${u.targetPath}\`): ${u.externalContract ?? 'public boundary unit'}`);
    }
    lines.push('');
  }
  if (boundaryReview.headerOwnedConstants.length > 0) {
    lines.push('## Shared Definition / Header-Owned Constants & Abstractions', '');
    for (const hc of boundaryReview.headerOwnedConstants.slice(0, 15)) {
      lines.push(`- \`${hc.filePath}\` \`${hc.symbolName}\` (${hc.kind}, unit: \`${hc.unitId ?? 'unassigned'}\`)`);
    }
    lines.push('');
  }
  if (output.risks.length > 0) {
    lines.push('## Architectural Invariants & Risks', '');
    for (const risk of output.risks) {
      lines.push(`- ${risk}`);
    }
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function validationToDiagnosticPack(
  attempt: number,
  validation: ProposalValidationResult,
  boundaryReview: ProposalBoundaryReview,
): PromptDiagnosticPack {
  const findings: GateFinding[] = validation.violations.map((v, idx) => ({
    id: `stage1:${v.code}:${idx}`,
    severity: v.severity === 'error' ? 'critical' : 'minor',
    category: v.code,
    message: v.message,
    ...(v.sourceFiles?.[0] ? { filePath: v.sourceFiles[0] } : {}),
  }));

  return {
    attempt,
    reason:
      'ArchitectureProposal failed deterministic SCIP graph validation. Review the $0 Lore Boundary Review Report below to lift shared abstractions upstream, repair unit ownership, or document explicit decoupling / cycle breaks. Do NOT emit raw task lists.',
    commandOutput: `${validation.repairPromptSummary}\n\n${boundaryReview.summaryMarkdown}`,
    findings,
  };
}

function toRefinementPlanSnapshot(
  unitCount: number,
  taskCount: number,
  report: UnitDagCriticalPathReport,
): SchedulingRefinementPlanSnapshot {
  return {
    totalEstimatedCost: report.totalEstimatedCost,
    totalEstimatedLines: report.totalEstimatedLines,
    unitCount,
    taskCount,
    unitsOnAllCriticalPaths: report.unitsOnAllCriticalPaths,
    units: report.units,
  };
}

interface FlaggedBottleneck {
  readonly unitId: string;
  readonly unitEstimate: UnitDagCriticalPathReport['units'][number];
  readonly fileCount: number;
  readonly nonLargestFileShare: number;
  readonly plausibleClusters: readonly ConsumerClusterHint[];
  readonly unitHints: StructuralHintsReport;
}

function selectPlausibleDisjointClusters(
  clusters: readonly ConsumerClusterHint[],
): ConsumerClusterHint[] {
  const selected: ConsumerClusterHint[] = [];
  const used = new Set<string>();
  for (const c of clusters) {
    if (c.files.length < MIN_CLUSTER_FILES) continue;
    if (c.lineShare < MIN_CLUSTER_LINE_SHARE) continue;
    if (c.outCalls < MIN_CLUSTER_OUT_CALLS) continue;
    if (c.reverseWeight > MAX_CLUSTER_REVERSE_RATIO * c.outCalls) continue;
    if (c.files.some((f) => used.has(f))) continue;
    selected.push(c);
    for (const f of c.files) used.add(f);
  }
  return selected;
}

function detectBottleneckUnit(
  proposal: ArchitectureProposal,
  cpReport: UnitDagCriticalPathReport,
  fileGraph: DirectedFileCallGraph,
): { readonly bottleneck?: FlaggedBottleneck; readonly omittedOversizedSccCount: number } {
  const unitById = new Map(proposal.units.map((u) => [u.id, u]));
  const candidates: FlaggedBottleneck[] = [];
  let omittedOversizedSccCount = 0;

  for (const uEst of cpReport.units) {
    const unit = unitById.get(uEst.unitId);
    if (!unit) continue;
    const ownedFiles = [...new Set(unit.sourceFiles.map((f) => normalizeSourcePath(f)))].sort(cmp);
    if (ownedFiles.length < MIN_BOTTLENECK_FILES) continue;
    if (uEst.taskCount < MIN_BOTTLENECK_TASKS) continue;
    if (uEst.lineShare < MIN_BOTTLENECK_LINE_SHARE) continue;
    if (uEst.cpShare < MIN_BOTTLENECK_CP_SHARE || !uEst.onAllCriticalPaths) continue;

    let unitFileLines = 0;
    let maxSingleFileLines = 0;
    for (const f of ownedFiles) {
      const lines = fileGraph.nodeStats.get(f)?.estimatedLines ?? 0;
      unitFileLines += lines;
      if (lines > maxSingleFileLines) maxSingleFileLines = lines;
    }
    const nonLargestFileShare =
      unitFileLines > 0 ? (unitFileLines - maxSingleFileLines) / unitFileLines : 0;
    if (nonLargestFileShare < MIN_NON_LARGEST_FILE_LINE_SHARE) continue;

    const unitHints = analyzeConsumerClusters(fileGraph, ownedFiles);
    omittedOversizedSccCount += unitHints.omittedOversizedSccs.length;
    const plausibleClusters = selectPlausibleDisjointClusters(unitHints.clusters);
    if (plausibleClusters.length < MIN_PLAUSIBLE_CLUSTERS) continue;

    candidates.push({
      unitId: uEst.unitId,
      unitEstimate: uEst,
      fileCount: ownedFiles.length,
      nonLargestFileShare,
      plausibleClusters,
      unitHints,
    });
  }

  candidates.sort(
    (a, b) =>
      (b.unitEstimate.cpShare - a.unitEstimate.cpShare)
      || (b.unitEstimate.lineShare - a.unitEstimate.lineShare)
      || cmp(a.unitId, b.unitId),
  );

  return {
    bottleneck: candidates[0],
    omittedOversizedSccCount,
  };
}

function buildSchedulingDiagnosticPack(
  attempt: number,
  originalCp: UnitDagCriticalPathReport,
  bottleneck: FlaggedBottleneck,
): PromptDiagnosticPack {
  const u = bottleneck.unitEstimate;
  const summaryLines: string[] = [
    `Your validated proposal is correctness-valid, but the $0 execution-aware unit-DAG projection detected critical-path concentration in unit \`${u.unitId}\`:`,
    `- **Unit \`${u.unitId}\`**: ${bottleneck.fileCount} files, ${u.taskCount} projected tasks, mode=\`${u.mode}\`, estimated unit cost=${u.estimatedCost}/${originalCp.totalEstimatedCost} (${(u.cpShare * 100).toFixed(1)}% of unit-DAG critical path, on ALL tied longest paths), ~${u.estimatedLines} lines proxy (${(u.lineShare * 100).toFixed(1)}% of repo; ${(bottleneck.nonLargestFileShare * 100).toFixed(1)}% outside largest single file).`,
    '- Note: Unit cost is an execution-aware lower-bound proxy (not elapsed wall-clock time). Line counts are symbol-span/metric proxies. Static calls exclude unresolved/indirect edges (missing evidence = unknown, not safe).',
    '',
    'Consider splitting one or more separable multi-file consumer families below into parallel downstream units depending on a smaller upstream core, adding explicit `boundaryContracts` and `cycleBreaks` for any reverse seams while keeping the unit DAG acyclic and preserving 100% file ownership.',
    'If splitting is architecturally unsound, return your original proposal unchanged (Stage 1 will keep the validated proposal safely).',
    '',
    renderStructuralHintsMarkdown(
      bottleneck.unitHints,
      `### Candidate Consumer Clusters Inside \`${u.unitId}\``,
    ),
  ];

  return {
    attempt,
    reason: `Optional $0 scheduling refinement: unit "${u.unitId}" concentrates ${(u.cpShare * 100).toFixed(1)}% of the projected unit-DAG critical path and ${(u.lineShare * 100).toFixed(1)}% of repo lines with ${bottleneck.plausibleClusters.length} separable multi-file consumer clusters.`,
    commandOutput: summaryLines.join('\n'),
  };
}

interface ValidatedStage1Tuple {
  readonly proposal: ArchitectureProposal;
  readonly architectOutput: ArchitectOutput;
  readonly boundaryReview: ProposalBoundaryReview;
}

async function runOptionalSchedulingRefinement(
  ctx: PipelineContext,
  original: ValidatedStage1Tuple,
  inputCache: ArchitectInputCache,
  fileGraph: DirectedFileCallGraph,
  repoHints: StructuralHintsReport,
  generation: number,
  nextAttempt: number,
): Promise<{ readonly tuple: ValidatedStage1Tuple; readonly record: SchedulingRefinementRecord }> {
  const graph = ctx.sourceIndex!.graph;
  const freezeOpts = buildFreezePlanOptions(ctx.spec, {
    createdAt: DETERMINISTIC_PROJECTION_CREATED_AT,
  });

  const originalFrozen = freezeExecutablePlan(original.proposal, graph, ctx.spec, freezeOpts);
  const originalCp = estimateUnitDagCriticalPath(
    originalFrozen.plan,
    ctx.spec.agents.concurrency,
    ctx.spec.pipeline.wideUnit,
  );
  const originalEstimate = toRefinementPlanSnapshot(
    originalFrozen.plan.units.length,
    originalFrozen.plan.tasks.length,
    originalCp,
  );

  const skip = (reason: string, extra?: { omittedOversizedSccCount?: number }): {
    readonly tuple: ValidatedStage1Tuple;
    readonly record: SchedulingRefinementRecord;
  } => ({
    tuple: original,
    record: {
      decision: 'skipped',
      reason,
      originalEstimate,
      unresolvedCallEdgeCount: fileGraph.unresolvedCallEdgeCount,
      omittedOversizedSccCount:
        extra?.omittedOversizedSccCount ?? repoHints.omittedOversizedSccs.length,
    },
  });

  // Conservative eligibility guards — skip with ZERO extra LLM calls if any fails
  if (ctx.spec.agents.concurrency <= 1) {
    return skip('concurrency-lte-1');
  }
  if (graph.files.length < MIN_REFINEMENT_FILES) {
    return skip(`fewer-than-${MIN_REFINEMENT_FILES}-indexed-files`);
  }
  if (fileGraph.totalEstimatedLines < MIN_REFINEMENT_REPO_LINES) {
    return skip(`fewer-than-${MIN_REFINEMENT_REPO_LINES}-estimated-lines`);
  }
  if (fileGraph.lineProxyCoverage < MIN_LINE_PROXY_COVERAGE) {
    return skip(`line-proxy-coverage-below-${Math.round(MIN_LINE_PROXY_COVERAGE * 100)}pct`);
  }

  const { bottleneck, omittedOversizedSccCount } = detectBottleneckUnit(
    original.proposal,
    originalCp,
    fileGraph,
  );
  const totalOmittedSccs = repoHints.omittedOversizedSccs.length + omittedOversizedSccCount;

  if (!bottleneck) {
    return skip('no-eligible-bottleneck-unit', { omittedOversizedSccCount: totalOmittedSccs });
  }

  ctx.logger.info(
    `Stage 1 scheduling refinement triggered for bottleneck unit "${bottleneck.unitId}" `
      + `(cpShare=${(bottleneck.unitEstimate.cpShare * 100).toFixed(1)}%, `
      + `lineShare=${(bottleneck.unitEstimate.lineShare * 100).toFixed(1)}%, `
      + `clusters=${bottleneck.plausibleClusters.length})`,
  );

  if (ctx.signal?.aborted) {
    throw new Error('Stage 1 scheduling refinement cancelled: aborted');
  }

  const schedulingDiag = buildSchedulingDiagnosticPack(nextAttempt, originalCp, bottleneck);
  const extraSections = buildBudgetedArchitectSections(inputCache, schedulingDiag);
  const prompt = await ctx.promptAssembler.assemble({
    role: 'architect',
    taskContext: { extraSections },
    diagnosticPack: schedulingDiag,
  });

  const launched = await ctx.launcher.launch({
    role: 'architect',
    stage: 'stage1',
    generation,
    prompt,
    cwd: ctx.spec.source.path,
    readOnlyDirs: [ctx.spec.source.path, ctx.sourceIndex!.moduleDocsDir],
    attempt: nextAttempt,
    mcpServers: ctx.getMcpServers(),
    signal: ctx.signal,
  });

  // Always propagate cancellation — never silently swallow aborted runs
  if (ctx.signal?.aborted || (!launched.ok && launched.errorKind === 'cancelled')) {
    const errMsg = !launched.ok ? launched.error : 'aborted';
    throw new Error(`Stage 1 scheduling refinement cancelled: ${errMsg}`);
  }

  const rollback = (
    reason: string,
    refinedEstimate?: SchedulingRefinementPlanSnapshot,
  ): { readonly tuple: ValidatedStage1Tuple; readonly record: SchedulingRefinementRecord } => {
    ctx.logger.info(`Stage 1 scheduling refinement rolled back to original valid proposal: ${reason}`);
    return {
      tuple: original,
      record: {
        decision: 'rolled-back',
        reason,
        flaggedUnitId: bottleneck.unitId,
        candidateClusters: bottleneck.plausibleClusters,
        originalEstimate,
        ...(refinedEstimate ? { refinedEstimate } : {}),
        unresolvedCallEdgeCount: fileGraph.unresolvedCallEdgeCount,
        omittedOversizedSccCount: totalOmittedSccs,
      },
    };
  };

  if (!launched.ok) {
    return rollback(`launch-failed:${launched.errorKind}:${launched.error}`);
  }

  try {
    const refinedProposal = architectOutputToProposal(launched.output);
    const refinedValidation = validateArchitectureProposal(refinedProposal, graph, ctx.spec);
    if (!refinedValidation.valid) {
      return rollback(`invalid-refined-proposal:${refinedValidation.violations.length}-violation(s)`);
    }

    const refinedBoundaryReview = computeProposalBoundaryReview(refinedProposal, graph);
    const refinedFrozen = freezeExecutablePlan(refinedProposal, graph, ctx.spec, freezeOpts);
    const refinedCp = estimateUnitDagCriticalPath(
      refinedFrozen.plan,
      ctx.spec.agents.concurrency,
      ctx.spec.pipeline.wideUnit,
    );
    const refinedEstimate = toRefinementPlanSnapshot(
      refinedFrozen.plan.units.length,
      refinedFrozen.plan.tasks.length,
      refinedCp,
    );

    if (refinedCp.totalEstimatedCost > originalCp.totalEstimatedCost * MIN_CP_IMPROVEMENT_FACTOR) {
      return rollback(
        `insufficient-cp-improvement:${originalCp.totalEstimatedCost}->${refinedCp.totalEstimatedCost}`,
        refinedEstimate,
      );
    }

    if (refinedFrozen.plan.units.length > originalFrozen.plan.units.length + MAX_UNIT_COUNT_GROWTH) {
      return rollback(
        `excessive-unit-growth:${originalFrozen.plan.units.length}->${refinedFrozen.plan.units.length}`,
        refinedEstimate,
      );
    }

    const taskDeltaRatio =
      Math.abs(refinedFrozen.plan.tasks.length - originalFrozen.plan.tasks.length)
      / Math.max(1, originalFrozen.plan.tasks.length);
    if (taskDeltaRatio > MAX_TASK_COUNT_DELTA_RATIO) {
      return rollback(
        `excessive-task-count-delta:${originalFrozen.plan.tasks.length}->${refinedFrozen.plan.tasks.length}`,
        refinedEstimate,
      );
    }

    ctx.logger.info(
      `Stage 1 scheduling refinement accepted: critical-path cost ${originalCp.totalEstimatedCost} -> ${refinedCp.totalEstimatedCost} `
        + `(units ${originalFrozen.plan.units.length} -> ${refinedFrozen.plan.units.length}, `
        + `tasks ${originalFrozen.plan.tasks.length} -> ${refinedFrozen.plan.tasks.length})`,
    );

    return {
      tuple: {
        proposal: refinedProposal,
        architectOutput: launched.output,
        boundaryReview: refinedBoundaryReview,
      },
      record: {
        decision: 'accepted',
        reason: `cp-improved:${originalCp.totalEstimatedCost}->${refinedCp.totalEstimatedCost}`,
        flaggedUnitId: bottleneck.unitId,
        candidateClusters: bottleneck.plausibleClusters,
        originalEstimate,
        refinedEstimate,
        unresolvedCallEdgeCount: fileGraph.unresolvedCallEdgeCount,
        omittedOversizedSccCount: totalOmittedSccs,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return rollback(`projection-error:${msg}`);
  }
}

/**
 * Execute Stage 1:
 * 1. Invokes read-only `architect` with UTF-8 budgeted Layer 3 inputs + `$0`
 *    boundary & structural hints.
 * 2. Deterministically validates `ArchitectureProposal` via `validateArchitectureProposal`.
 * 3. Runs bounded correctness repair loop (max 3 repair rounds) feeding compact
 *    `repairPromptSummary` back to `architect` on violations.
 * 4. Runs at most 1 optional, rollback-guarded `$0` scheduling refinement pass
 *    when conservative eligibility & bottleneck criteria trigger.
 * 5. Persists `architecture.md`, `patterns.md`, `charter.md`, `boundary-review.json`,
 *    `scheduling-refinement.json`, and validated proposal to state artifacts +
 *    Git baseline ref, and records restart safe point `plan`.
 */
export async function runStage1(ctx: PipelineContext): Promise<Stage1Output> {
  if (!ctx.sourceIndex) {
    throw new Error('Stage 1 requires Stage 0 sourceIndex');
  }

  return runWithSpan(
    ctx,
    { stage: 1, kind: 'stage', label: 'Stage 1: Architect & Propose' },
    async (stageSpanId) => {
      const sourceIndex = ctx.sourceIndex!;
      ctx.progress.setStage(1, 'Stage 1: Architect & Propose');
      ctx.logger.info('Starting Stage 1: Architecture proposal and deterministic validation');

      const generation = ctx.getGeneration();
      const fileGraph = buildDirectedFileCallGraph(sourceIndex.graph);
      const repoHints = analyzeConsumerClusters(fileGraph, fileGraph.files);
      const inputCache = prepareArchitectInputCache(ctx, fileGraph, repoHints);

      let diagnosticPack: PromptDiagnosticPack | undefined;
      let validatedTuple: ValidatedStage1Tuple | undefined;
      let repairRounds = 0;

      for (let round = 0; round <= MAX_REPAIR_ROUNDS; round++) {
        const attempt = round + 1;
        const launched = await runWithSpan(
          ctx,
          {
            stage: 1,
            kind: 'stage1-architect',
            ...(stageSpanId ? { parentSpanId: stageSpanId } : {}),
            label: `Architect round ${attempt}`,
            meta: { attempt },
          },
          async () => {
            const extraSections = buildBudgetedArchitectSections(inputCache, diagnosticPack);
            const prompt = await ctx.promptAssembler.assemble({
              role: 'architect',
              taskContext: {
                extraSections,
              },
              diagnosticPack,
            });

            return ctx.launcher.launch({
              role: 'architect',
              stage: 'stage1',
              generation,
              prompt,
              cwd: ctx.spec.source.path,
              readOnlyDirs: [ctx.spec.source.path, sourceIndex.moduleDocsDir],
              attempt,
              mcpServers: ctx.getMcpServers(),
              signal: ctx.signal,
            });
          },
        );

        if (!launched.ok) {
          if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
            throw new Error(`Stage 1 architect cancelled on attempt ${attempt}: ${launched.error}`);
          }
          if (round >= MAX_REPAIR_ROUNDS) {
            throw new Error(`Stage 1 architect failed on attempt ${attempt}: ${launched.error}`);
          }
          repairRounds += 1;
          diagnosticPack = {
            attempt,
            reason: `Architect invocation failed (${launched.errorKind}): ${launched.error}`,
          };
          continue;
        }

        const candidate = architectOutputToProposal(launched.output);
        const boundaryReview = computeProposalBoundaryReview(candidate, sourceIndex.graph);
        const validation = validateArchitectureProposal(
          candidate,
          sourceIndex.graph,
          ctx.spec,
        );

        if (validation.valid) {
          validatedTuple = {
            proposal: candidate,
            architectOutput: launched.output,
            boundaryReview,
          };
          break;
        }

        ctx.logger.warn(
          `Stage 1 proposal round ${attempt} had ${validation.violations.length} violation(s); requesting bounded repair`,
        );
        if (round >= MAX_REPAIR_ROUNDS) {
          throw new Error(
            `Stage 1 architecture proposal remained invalid after ${MAX_REPAIR_ROUNDS} repair rounds:\n${validation.repairPromptSummary}`,
          );
        }

        repairRounds += 1;
        diagnosticPack = validationToDiagnosticPack(attempt, validation, boundaryReview);
      }

      if (!validatedTuple) {
        throw new Error('Stage 1 did not produce a valid ArchitectureProposal');
      }

      // Optional, rollback-guarded $0 scheduling refinement pass (at most 1 extra architect call)
      const refinement = await runWithSpan(
        ctx,
        {
          stage: 1,
          kind: 'stage1-refine',
          ...(stageSpanId ? { parentSpanId: stageSpanId } : {}),
          label: 'Scheduling refinement',
        },
        () =>
          runOptionalSchedulingRefinement(
            ctx,
            validatedTuple!,
            inputCache,
            fileGraph,
            repoHints,
            generation,
            repairRounds + 2,
          ),
      );
      const {
        proposal: validatedProposal,
        architectOutput: finalArchitectOutput,
        boundaryReview: finalBoundaryReview,
      } = refinement.tuple;

      const planDir = join(ctx.stateDir, 'plan');
      await ensureDir(planDir);
      const architectureMd = renderArchitectureMarkdown(
        ctx.spec.projectName,
        finalArchitectOutput,
        validatedProposal,
      );
      const patternsMd = finalArchitectOutput.patterns;
      const charterMd = deriveCharterMarkdown(
        ctx.spec.projectName,
        finalArchitectOutput,
        validatedProposal,
        finalBoundaryReview,
      );

      await Promise.all([
        atomicWrite(join(planDir, 'architecture.md'), architectureMd),
        atomicWrite(join(planDir, 'patterns.md'), `${patternsMd.trimEnd()}\n`),
        atomicWrite(join(planDir, 'charter.md'), charterMd),
        writeJson(join(planDir, 'boundary-review.json'), finalBoundaryReview),
        writeJson(join(planDir, 'scheduling-refinement.json'), refinement.record),
        writeJson(join(planDir, 'architecture-proposal.json'), validatedProposal),
        writeJson(join(planDir, 'architect-output.json'), finalArchitectOutput),
      ]);

      // Pin plan artifacts as a Git baseline ref without mutating integration files
      const planTreeOid = await ctx.gitRepo.writeTreeFromDir(planDir);
      await ctx.gitRepo.storeBaseline('plan', planTreeOid);

      const tipCommit = await ctx.gitRepo.getTipCommit();
      const tipTreeOid = await ctx.gitRepo.getCommitTree(tipCommit);

      const safePoint = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
        generation,
        name: 'plan',
        kind: 'stage',
        commitOid: tipCommit,
        treeOid: tipTreeOid,
        unitCerts: [],
      });

      ctx.proposal = validatedProposal;
      ctx.architectOutput = finalArchitectOutput;
      ctx.patternsMd = patternsMd;
      ctx.charterMd = charterMd;
      ctx.boundaryReview = finalBoundaryReview;
      ctx.progress.setProposalPreview(validatedProposal.units);
      ctx.progress.onSafePointRecorded(safePoint.name, safePoint.kind);

      const output: Stage1Output = {
        safePointCommit: safePoint.commitOid,
        safePointTree: safePoint.treeOid,
        proposal: validatedProposal,
        patternsMd,
        charterMd,
        boundaryReview: finalBoundaryReview,
        schedulingRefinement: refinement.record,
        repairRounds,
        unitCount: validatedProposal.units.length,
      };
      ctx.stage1 = output;
      await ctx.progress.writeSnapshot(ctx.stateDir);
      return output;
    },
  );
}
