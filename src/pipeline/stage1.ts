/**
 * Stage 1: Architect & Propose with Deterministic Validation & Bounded Repair.
 *
 * Produces validated `ArchitectureProposal`, `architecture.md`, `patterns.md`,
 * and restart safe point `plan` (`refs/aamf/runs/<id>/safe/plan`).
 *
 * @module pipeline/stage1
 */

import { join } from 'node:path';
import {
  validateArchitectureProposal,
  type ArchitectureProposal,
  type ProposalValidationResult,
} from '../analysis/index.js';
import type { ArchitectOutput, DiagnosticPack as PromptDiagnosticPack } from '../agents/index.js';
import type { GateFinding } from '../spec/contracts.js';
import { atomicWrite, ensureDir, writeJson } from '../util/fs.js';
import type { PipelineContext, Stage1Output } from './types.js';

const MAX_REPAIR_ROUNDS = 3;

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
  return {
    units,
    ...(hasSplits ? { submoduleSplits: output.submoduleSplits } : {}),
  };
}

function buildArchitectInputSections(ctx: PipelineContext): Record<string, string> {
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
    },
    null,
    2,
  );

  const fileList = sourceIndex.graph.files
    .map((f) => {
      const syms = sourceIndex.graph.symbolsByFile.get(f.path) ?? [];
      return `- \`${f.path}\` (${f.language}, ${syms.length} symbols)`;
    })
    .join('\n');

  const sccSection =
    sourceIndex.fileSccs.length > 0
      ? sourceIndex.fileSccs
          .map((scc, idx) => `- SCC ${idx + 1}: ${scc.map((f) => `\`${f}\``).join(', ')}`)
          .join('\n')
      : '*(none — source file call graph is acyclic)*';

  const maxLines = ctx.spec.pipeline.maxLinesPerTask;
  const giantSymbols = sourceIndex.graph.symbols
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
    .sort((a, b) => (b.lines - a.lines) || a.file.localeCompare(b.file) || (a.startLine - b.startLine));

  const sections: Record<string, string> = {
    'Codebase Summary': `\`\`\`json\n${summaryJson}\n\`\`\``,
    'In-Scope Source Files (100% Ownership Required)': fileList || '*(none)*',
    'File-Level Call SCCs': sccSection,
  };

  if (giantSymbols.length > 0) {
    sections['Giant Monolithic Symbols (Consider submoduleSplits)'] = giantSymbols
      .map(
        (g) =>
          `- \`${g.file}\` \`${g.name}\` (lines ${g.startLine}..${g.endLine}, ${g.lines} lines${g.cyclomatic !== undefined ? `, cyclomatic=${g.cyclomatic}` : ''})`,
      )
      .join('\n');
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

  if (output.risks.length > 0) {
    lines.push('## Identified Risks', '');
    for (const risk of output.risks) {
      lines.push(`- ${risk}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function validationToDiagnosticPack(
  attempt: number,
  validation: ProposalValidationResult,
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
      'ArchitectureProposal failed deterministic SCIP graph validation. Repair the unit boundaries, ownership, or cycle breaks below. Do NOT emit raw task lists.',
    commandOutput: validation.repairPromptSummary,
    findings,
  };
}

/**
 * Execute Stage 1:
 * 1. Invokes read-only `architect` with Layer 1 + `CodebaseSummary` + file-level SCCs.
 * 2. Deterministically validates `ArchitectureProposal` via `validateArchitectureProposal`.
 * 3. Runs bounded repair loop (max 3 repair rounds) feeding compact `repairPromptSummary`
 *    back to `architect` on violations.
 * 4. Persists `architecture.md`, `patterns.md`, and validated proposal to state
 *    artifacts + Git baseline ref, and records restart safe point `plan`.
 */
export async function runStage1(ctx: PipelineContext): Promise<Stage1Output> {
  if (!ctx.sourceIndex) {
    throw new Error('Stage 1 requires Stage 0 sourceIndex');
  }

  ctx.progress.setStage(1, 'Stage 1: Architect & Propose');
  ctx.logger.info('Starting Stage 1: Architecture proposal and deterministic validation');

  const generation = ctx.getGeneration();
  const extraSections = buildArchitectInputSections(ctx);
  let diagnosticPack: PromptDiagnosticPack | undefined;
  let validatedProposal: ArchitectureProposal | undefined;
  let finalArchitectOutput: ArchitectOutput | undefined;
  let repairRounds = 0;

  for (let round = 0; round <= MAX_REPAIR_ROUNDS; round++) {
    const attempt = round + 1;
    const prompt = await ctx.promptAssembler.assemble({
      role: 'architect',
      taskContext: {
        extraSections,
      },
      diagnosticPack,
    });

    const launched = await ctx.launcher.launch({
      role: 'architect',
      stage: 'stage1',
      generation,
      prompt,
      cwd: ctx.spec.source.path,
      readOnlyDirs: [ctx.spec.source.path, ctx.sourceIndex.moduleDocsDir],
      attempt,
      mcpServers: ctx.getMcpServers(),
      signal: ctx.signal,
    });

    if (!launched.ok) {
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
    const validation = validateArchitectureProposal(
      candidate,
      ctx.sourceIndex.graph,
      ctx.spec,
    );

    if (validation.valid) {
      validatedProposal = candidate;
      finalArchitectOutput = launched.output;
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
    diagnosticPack = validationToDiagnosticPack(attempt, validation);
  }

  if (!validatedProposal || !finalArchitectOutput) {
    throw new Error('Stage 1 did not produce a valid ArchitectureProposal');
  }

  const planDir = join(ctx.stateDir, 'plan');
  await ensureDir(planDir);
  const architectureMd = renderArchitectureMarkdown(
    ctx.spec.projectName,
    finalArchitectOutput,
    validatedProposal,
  );
  const patternsMd = finalArchitectOutput.patterns;

  await Promise.all([
    atomicWrite(join(planDir, 'architecture.md'), architectureMd),
    atomicWrite(join(planDir, 'patterns.md'), `${patternsMd.trimEnd()}\n`),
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
  ctx.progress.onSafePointRecorded(safePoint.name, safePoint.kind);

  const output: Stage1Output = {
    safePointCommit: safePoint.commitOid,
    safePointTree: safePoint.treeOid,
    proposal: validatedProposal,
    patternsMd,
    repairRounds,
    unitCount: validatedProposal.units.length,
  };
  ctx.stage1 = output;
  await ctx.progress.writeSnapshot(ctx.stateDir);
  return output;
}
