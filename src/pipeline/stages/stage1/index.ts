/**
 * Stage 1: Architect & Propose with Deterministic Validation, Bounded Repair,
 * and UTF-8 Prompt Budgeting.
 *
 * Produces validated `ArchitectureProposal`, `architecture.md`, `patterns.md`,
 * `charter.md`, and restart safe point `plan`
 * (`refs/aamf/runs/<id>/safe/plan`).
 *
 * @module pipeline/stages/stage1
 */

import { launchStageAgent, runWithSpan, type PipelineContext } from '../../runtime/context.js';
import type { Stage1Output } from '../../runtime/contracts.js';
import { join } from 'node:path';
import {
  analyzeConsumerClusters, buildDirectedFileCallGraph, computePreProposalBoundarySummary, computeProposalBoundaryReview, renderStructuralHintsMarkdown, validateArchitectureProposal, type ArchitectureProposal, type DirectedFileCallGraph, type ProposalBoundaryReview, type ProposalValidationResult, type StructuralHintsReport, } from '../../../analysis/index.js';
import {
  DEFAULT_MAX_DYNAMIC_BYTES, type ArchitectOutput, type DiagnosticPack as PromptDiagnosticPack, } from '../../../agents/index.js';
import type { GateFinding } from '../../../spec/contracts.js';
import { atomicWrite, ensureDir, writeJson } from '../../../util/fs.js';

const MAX_REPAIR_ROUNDS = 3;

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

interface ValidatedStage1Tuple {
  readonly proposal: ArchitectureProposal;
  readonly architectOutput: ArchitectOutput;
  readonly boundaryReview: ProposalBoundaryReview;
}

/**
 * Execute Stage 1:
 * 1. Invokes read-only `architect` with UTF-8 budgeted Layer 3 inputs + `$0`
 *    boundary & structural hints.
 * 2. Deterministically validates `ArchitectureProposal` via `validateArchitectureProposal`.
 * 3. Runs bounded correctness repair loop (max 3 repair rounds) feeding compact
 *    `repairPromptSummary` back to `architect` on violations.
 * 4. Persists `architecture.md`, `patterns.md`, `charter.md`, `boundary-review.json`,
 *    and validated proposal to state artifacts +
 *    Git baseline ref, and records restart safe point `plan`.
 */
export async function runStage1(ctx: PipelineContext, input?: import('../../runtime/context.js').Stage1Input): Promise<Stage1Output> {
  const sourceIndex = input?.sourceIndex ?? ctx.sourceIndex;
  if (!sourceIndex) {
    throw new Error('Stage 1 requires Stage 0 sourceIndex');
  }
  if (input) ctx.sourceIndex = sourceIndex;

  return runWithSpan(
    ctx,
    { stage: 1, kind: 'stage', label: 'Stage 1: Architect & Propose' },
    async (stageSpanId) => {
      ctx.progress.setStage(1, 'Stage 1: Architect & Propose');
      ctx.logger.info('Starting Stage 1: Architecture proposal and deterministic validation');

      const generation = ctx.getGeneration();
      const fileGraph = buildDirectedFileCallGraph(sourceIndex.graph);
      const repoHints = analyzeConsumerClusters(fileGraph, fileGraph.files);
      const inputCache = prepareArchitectInputCache({ ...ctx, sourceIndex }, fileGraph, repoHints);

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

            return launchStageAgent(ctx, {
              role: 'architect',
              stage: 1,
              generation,
              prompt,
              workspace: ctx.spec.source.path,
              readOnlyDirs: [sourceIndex.moduleDocsDir],
              attempt,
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

      const {
        proposal: validatedProposal,
        architectOutput: finalArchitectOutput,
        boundaryReview: finalBoundaryReview,
      } = validatedTuple;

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
        repairRounds,
        unitCount: validatedProposal.units.length,
      };
      ctx.stage1 = output;
      await ctx.progress.writeSnapshot(ctx.stateDir);
      return output;
    },
  );
}
