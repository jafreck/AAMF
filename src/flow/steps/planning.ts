/**
 * Phase 3 — Migration Strategy (native resumable nodes)
 *
 *   phase-3-strategy     → migration-planner writes strategy & compilation units
 *   phase-3-adjudication → conditional adjudicator when competing-strategies.md exists
 *   phase-3-reproject    → re-projects task graph when compilation-units.json exists
 *   phase-3-scaffold     → bounded shadow-Git transaction generating & verifying scaffold
 *   phase-3-contracts    → optional compiled per-unit target interface contracts (Phase 3.5)
 */

import { isAbsolute, join, resolve } from 'node:path';
import { readdir, realpath, rm } from 'node:fs/promises';
import pLimit from 'p-limit';
import { z } from 'zod';
import {
  FlowRunner,
  defineFlow,
  step,
  type FlowDefinition,
  type FlowExecutionContext,
  type FlowNode,
  type FlowRunnerOptions,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseResult, CompilationUnit, MigrationTask } from '../../agents/types.js';
import {
  AdjudicatorSchema,
  InterfaceContractDesignerSchema,
  type UnitInterfaceContract,
  type UnitTaskOwnershipSummary,
} from '../../agents/registry.js';
import { resolveUnitContractSlicePath } from '../../agents/scenarios/common.js';
import { CompilationUnitPayloadSchema } from '../../agents/scenarios/planning-scenarios.js';
import { SubflowCheckpointAdapter } from '../checkpoint-adapter.js';
import { resolveCheckpointFlowId } from '../../core/checkpoint.js';
import {
  buildInvocation, launchAgentWithInfraRetry, runCommand,
  assertPhaseSuccess, assertBudgetAvailable, finalizePhaseTransaction, rollbackPhaseCandidate,
  resolveIndexedTargetFiles, updateTargetIndex,
} from './shared.js';
import { resolveUnitCommandTemplate } from './unit-command.js';
import { atomicWrite, ensureDir, fileExists, isPathInsideRoot, readJson, writeJson } from '../../util/fs.js';
import { generateScaffold } from '../../core/scaffold.js';
import { gitignoreForLanguage } from '../../util/gitignore-templates.js';
import { syncTargetModuleTree } from '../../languages/index.js';
import { buildTaskGraph, computeFileCallSCCs } from '../../core/task-graph-builder.js';
import {
  CompilationUnitValidationError,
  coalescePostContractTasks,
  normalizeSourcePath,
  remapTasksFromInterfaceContracts,
  assertSafeCompilationUnitPaths,
} from '../../core/task-projector.js';
import { computeTopologicalLayers, topologicalSort } from '../../execution/task-graph.js';
import { persistTaskGraphArtifacts, type TaskGraphArtifactRef } from './task-graph.js';
import { PHASE } from '../phases.js';

const PHASE3_SCAFFOLD_SCOPE = 'phase-3-scaffold';
export const PHASE3_CONTRACTS_FLOW_ID = 'phase-3-contracts';

export interface Phase3StrategyOutput {
  strategyPath: string;
  hasCompetingStrategies: boolean;
}

export interface Phase3ReprojectOutput {
  reprojectedTaskGraph?: TaskGraphArtifactRef;
  compilationUnitCount: number;
}

export interface Phase3ContractsOutput {
  contractsJsonPath?: string;
  contractsMarkdownPath?: string;
  unitCount: number;
  contractCount: number;
}

/** Phase 3 aggregate output for callers running the full Phase 3 sequence directly. */
export interface PlanningOutput extends PhaseResult {
  reprojectedTaskGraph?: TaskGraphArtifactRef;
}

/** Step 3.1: Invoke migration-planner to produce strategy & optional compilation units. */
export async function runPhase3Strategy(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<Phase3StrategyOutput> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const planningDir = ctx.paths.artifactsPlanningDir;
  await ensureDir(planningDir);

  const planContext = await ctx.contextBuilder.buildContext('migration-planner', PHASE.PLANNING);
  const planInv = buildInvocation(ctx, 'migration-planner', planContext, PHASE.PLANNING);
  const planResult = await launchAgentWithInfraRetry(ctx, planInv, flowCtx.signal);

  if (!planResult.success) {
    assertPhaseSuccess({
      phase: 3, name: 'Migration Strategy', success: false, duration: Date.now() - start,
      error: planResult.error, exitCode: planResult.exitCode ?? undefined, stderr: planResult.stderr,
    });
  }

  const hasCompetingStrategies = await fileExists(ctx.paths.competingStrategiesFile);
  if (!hasCompetingStrategies) {
    try {
      const planningEntries = await readdir(planningDir);
      const progressEntries = await readdir(ctx.paths.root);
      const hasVariants = [...planningEntries, ...progressEntries]
        .some(name => /^strategy-[a-z0-9_-]+\.md$/i.test(name));
      if (hasVariants) {
        ctx.logger.warn('Detected strategy-* artifacts but missing competing-strategies.md; skipping adjudicator.');
      } else {
        ctx.logger.info('No competing-strategies.md found; adjudicator not invoked.');
      }
    } catch {
      ctx.logger.info('No competing-strategies.md found; adjudicator not invoked.');
    }
  }

  return {
    strategyPath: ctx.paths.strategyFile,
    hasCompetingStrategies,
  };
}

/** Conditional predicate for `phase-3-adjudication`. */
export function shouldRunPhase3Adjudication(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): boolean {
  const strategyOut = flowCtx.getStepOutput<Phase3StrategyOutput>('phase-3-strategy');
  return strategyOut?.hasCompetingStrategies === true;
}

/** Step 3.2 (conditional): Adjudicate competing strategies and persist adjudication.md. */
export async function runPhase3Adjudication(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<{ adjudicationPath: string }> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const adjudicationFile = ctx.paths.competingStrategiesFile;

  const adjCtx = await ctx.contextBuilder.buildContext('adjudicator', PHASE.PLANNING, undefined, {
    competingStrategiesFile: adjudicationFile, decisionType: 'migration-strategy',
  });
  const adjInv = buildInvocation(ctx, 'adjudicator', adjCtx, PHASE.PLANNING);
  const adjResult = await launchAgentWithInfraRetry(ctx, adjInv, flowCtx.signal);

  if (!adjResult.success) {
    assertPhaseSuccess({
      phase: 3, name: 'Migration Strategy', success: false,
      duration: Date.now() - start,
      error: adjResult.error ?? 'adjudicator failed',
      exitCode: adjResult.exitCode ?? undefined,
      stderr: adjResult.stderr,
    });
  }

  const adjudication = AdjudicatorSchema.safeParse(adjResult.extensions.structuredOutput);
  if (!adjudication.success) {
    throw new Error(`Invalid adjudicator decision: ${adjudication.error.message}`);
  }
  const { status, decision } = adjudication.data;
  if (status !== 'completed' || !decision) {
    throw new Error('Adjudicator did not return a completed decision');
  }
  await atomicWrite(adjCtx.outputPath, [
    '# Adjudication', '',
    '## Selected Option', '', decision.selectedOption, '',
    '## Rationale', '', decision.rationale, '',
    '## Trade-offs Accepted', '',
    ...(decision.tradeOffs.length > 0 ? decision.tradeOffs.map(tradeOff => `- ${tradeOff}`) : ['None.']),
    '', '## Risks', '',
    ...(decision.risks.length > 0
      ? decision.risks.map(risk => `- ${risk.description} Mitigation: ${risk.mitigation}`)
      : ['None.']),
    '',
  ].join('\n'));
  ctx.logger.info(`Persisted adjudicator decision: ${adjCtx.outputPath}`);
  return { adjudicationPath: adjCtx.outputPath };
}

const CompilationUnitsFileSchema = z.array(
  CompilationUnitPayloadSchema.extend({
    name: z.string().min(1).optional(),
  }).transform(unit => ({
    ...unit,
    name: unit.name ?? unit.id,
  })),
);

/** Step 3.3: Re-project task graph when compilation-units.json exists, with bounded remediation on unit validation errors. */
export async function runPhase3Reproject(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<Phase3ReprojectOutput> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const planningDir = ctx.paths.artifactsPlanningDir;
  const compilationUnitsFile = join(planningDir, 'compilation-units.json');

  if (!(await fileExists(compilationUnitsFile))) {
    ctx.logger.info('No compilation-units.json — skipping task-graph reprojection');
    return { compilationUnitCount: 0 };
  }

  const maxRemediationAttempts = Math.max(1, ctx.config.execution.maxRetriesPerTask);
  const canonicalSourceRoot = await realpath(ctx.config.source.path).catch(() => ctx.config.source.path);
  let cachedFileCallSccs: string[][] | undefined;

  for (let attempt = 0; attempt <= maxRemediationAttempts; attempt++) {
    try {
      if (attempt > 0 && !(await fileExists(compilationUnitsFile))) {
        throw new CompilationUnitValidationError(
          'invalid-schema',
          'compilation-units.json was removed or not written during re-projection remediation',
        );
      }

      let rawUnits: unknown;
      try {
        rawUnits = await readJson<unknown>(compilationUnitsFile);
      } catch (readErr) {
        if (readErr instanceof SyntaxError) {
          throw new CompilationUnitValidationError(
            'invalid-schema',
            `Invalid JSON in compilation-units.json: ${readErr.message}`,
          );
        }
        const errCode = (readErr as NodeJS.ErrnoException | null)?.code;
        if (attempt > 0 && errCode === 'ENOENT') {
          throw new CompilationUnitValidationError(
            'invalid-schema',
            'compilation-units.json was removed or not written during re-projection remediation',
          );
        }
        throw readErr;
      }

      const parsedUnits = CompilationUnitsFileSchema.safeParse(rawUnits);
      if (!parsedUnits.success) {
        const issues = parsedUnits.error.issues
          .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ');
        throw new CompilationUnitValidationError(
          'invalid-schema',
          `Invalid compilation-units.json schema: ${issues}`,
        );
      }

      const units = parsedUnits.data as CompilationUnit[];
      if (units.length === 0) {
        if (attempt === 0) {
          return { compilationUnitCount: 0 };
        }
        throw new CompilationUnitValidationError(
          'invalid-schema',
          'compilation-units.json must not be empty after re-projection remediation',
        );
      }

      if (!(await fileExists(ctx.paths.kbDbFile))) {
        return { compilationUnitCount: units.length };
      }

      ctx.logger.info(`Re-projecting task graph with ${units.length} compilation unit(s)…`);
      const graphResult = await buildTaskGraph({
        kbDbPath: ctx.paths.kbDbFile,
        sourceRoot: canonicalSourceRoot,
        maxLinesPerTask: ctx.config.pipeline.maxLinesPerTask,
        targetLanguage: ctx.config.target.language,
        outputPath: ctx.config.target.outputPath,
        compilationUnits: units,
        customPacks: ctx.config.languages,
      });
      for (const excluded of graphResult.excludedWeakTypeEdges ?? []) {
        const sampleText = excluded.samples.length > 0 ? ` (${excluded.samples.join(', ')})` : '';
        ctx.logger.warn(
          `Excluded ${excluded.edgeCount} backward cross-unit type/macro ref(s) ${excluded.fromUnit} -> ${excluded.toUnit} ` +
          `running counter to the strong unit DAG${sampleText}`,
        );
      }
      const reprojectedTaskGraph = await persistTaskGraphArtifacts(ctx, graphResult);
      // Clear any stale pre-contract baseline snapshot from an earlier run so
      // Phase 3.5 captures the freshly re-projected tasks-merged.json.
      await rm(join(planningDir, 'tasks-pre-contracts.json'), { force: true }).catch(() => {});
      ctx.logger.info(
        `Re-projected task graph: ${graphResult.tasks.length} task(s), ` +
        `${graphResult.sccs.length} SCC(s), ${graphResult.compilationUnits.length} compilation unit(s)`,
      );

      return {
        reprojectedTaskGraph,
        compilationUnitCount: graphResult.compilationUnits.length,
      };
    } catch (err) {
      if (
        !(err instanceof CompilationUnitValidationError)
        || attempt >= maxRemediationAttempts
        || flowCtx.signal.aborted
      ) {
        assertPhaseSuccess({
          phase: 3, name: 'Migration Strategy', success: false,
          duration: Date.now() - start,
          error: `Failed to re-project task graph: ${err instanceof Error ? err.message : String(err)}`,
        });
        return { compilationUnitCount: 0 }; // unreachable
      }

      const repairAttempt = attempt + 1;
      assertBudgetAvailable(
        ctx,
        PHASE.PLANNING,
        'Migration Strategy',
        `migration-planner (reproject remediation ${repairAttempt}/${maxRemediationAttempts})`,
      );

      if (cachedFileCallSccs === undefined) {
        cachedFileCallSccs = (await fileExists(ctx.paths.kbDbFile))
          ? await computeFileCallSCCs(ctx.paths.kbDbFile, canonicalSourceRoot).catch(() => [])
          : [];
      }

      ctx.logger.warn(
        `Phase 3 re-projection validation failed (${err.reason}); launching migration-planner ` +
        `remediation ${repairAttempt}/${maxRemediationAttempts}: ${err.message}`,
      );

      const repairTaskId = `reproject-repair-${repairAttempt}`;
      const repairContext = await ctx.contextBuilder.buildContext(
        'migration-planner',
        PHASE.PLANNING,
        repairTaskId,
        {
          reprojectionFailure: {
            attempt: repairAttempt,
            maxAttempts: maxRemediationAttempts,
            reason: err.reason,
            error: err.message,
            ...(err.cycles && err.cycles.length > 0 ? { cycles: err.cycles } : {}),
            ...(err.offendingEdges && err.offendingEdges.length > 0
              ? { offendingEdges: err.offendingEdges.slice(0, 60) }
              : {}),
            ...(err.uncoveredFiles && err.uncoveredFiles.length > 0
              ? { uncoveredFiles: err.uncoveredFiles.slice(0, 100) }
              : {}),
            fileCallSccs: cachedFileCallSccs,
            compilationUnitsPath: compilationUnitsFile,
            strategyPath: ctx.paths.strategyFile,
          },
        },
      );
      const repairInv = buildInvocation(ctx, 'migration-planner', repairContext, PHASE.PLANNING, repairTaskId);
      repairInv.extensions = {
        ...repairInv.extensions,
        attemptNumber: repairAttempt,
        maxAttempts: maxRemediationAttempts,
        invocationReason: 'reproject-remediation',
      };

      const repairResult = await launchAgentWithInfraRetry(ctx, repairInv, flowCtx.signal);
      if (!repairResult.success) {
        assertPhaseSuccess({
          phase: 3, name: 'Migration Strategy', success: false,
          duration: Date.now() - start,
          error: repairResult.error ?? 'migration-planner remediation failed',
          exitCode: repairResult.exitCode ?? undefined,
          stderr: repairResult.stderr,
        });
      }
    }
  }

  return { compilationUnitCount: 0 }; // unreachable
}

/** Step 3.4: Generate & verify target-repo scaffold inside a bounded shadow-Git transaction. */
export async function runPhase3Scaffold(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<PlanningOutput> {
  const ctx = flowCtx.context;
  const start = Date.now();
  const planningDir = ctx.paths.artifactsPlanningDir;
  const compilationUnitsFile = join(planningDir, 'compilation-units.json');
  const reprojectedTaskGraph = flowCtx.getStepOutput<Phase3ReprojectOutput>('phase-3-reproject')?.reprojectedTaskGraph;

  if (!(await fileExists(compilationUnitsFile))) {
    ctx.logger.info('No compilation-units.json — skipping scaffold');
    return {
      phase: 3, name: 'Migration Strategy', success: true,
      outputPath: ctx.paths.strategyFile, duration: Date.now() - start,
      ...(reprojectedTaskGraph ? { reprojectedTaskGraph } : {}),
    };
  }

  const scaffoldCompletionRef = {
    executionId: flowCtx.executionId,
    flowId: flowCtx.flowId,
    ownerPhase: PHASE.PLANNING,
  };
  await ctx.targetChanges.begin(PHASE3_SCAFFOLD_SCOPE, { completionRef: scaffoldCompletionRef });
  try {
    const units = await readJson<CompilationUnit[]>(compilationUnitsFile);
    if (units.length > 0) {
      ctx.logger.info(`Scaffolding target repo from ${units.length} compilation unit(s)…`);
      await generateScaffold({
        outputPath: ctx.config.target.outputPath,
        targetLanguage: ctx.config.target.language,
        targetFramework: ctx.config.target.framework,
        projectName: ctx.config.projectName,
        compilationUnits: units,
        buildCommand: ctx.config.target.buildCommand,
        customPacks: ctx.config.languages,
        compilationUnitsFile,
        resolvedPath: ctx.launcher.getResolvedPath(),
        commandTimeoutMs: ctx.config.execution.commandTimeout || ctx.config.agent.timeout,
        signal: flowCtx.signal,
      }, ctx.logger, ctx.nativeConfinement);

      const gitignorePath = join(ctx.config.target.outputPath, '.gitignore');
      if (!(await fileExists(gitignorePath))) {
        await atomicWrite(
          gitignorePath,
          gitignoreForLanguage(ctx.config.target.language, ctx.config.languages),
        );
        ctx.logger.info(`Wrote .gitignore for "${ctx.config.target.language}"`);
      }

      if (ctx.config.target.buildCommand) {
        ctx.logger.info('Verifying scaffold compiles…');
        const buildResult = await runCommand(
          ctx, 'build', ctx.config.target.buildCommand, 'scaffold-verify', flowCtx.signal,
        );
        if (!buildResult.success) {
          assertPhaseSuccess({
            phase: 3,
            name: 'Migration Strategy',
            success: false,
            duration: Date.now() - start,
            error: `Scaffold build verification failed: ${buildResult.error ?? 'unknown'}`,
          });
        }
        ctx.logger.info('Scaffold builds successfully');
      }
    }

    await finalizePhaseTransaction(
      ctx,
      PHASE3_SCAFFOLD_SCOPE,
      PHASE.PLANNING,
      'validated migration scaffold',
      undefined,
      scaffoldCompletionRef,
    );
    return {
      phase: 3, name: 'Migration Strategy', success: true,
      outputPath: ctx.paths.strategyFile, duration: Date.now() - start,
      ...(reprojectedTaskGraph ? { reprojectedTaskGraph } : {}),
    };
  } catch (error) {
    await rollbackPhaseCandidate(ctx, PHASE3_SCAFFOLD_SCOPE, PHASE.PLANNING, {
      stopTargetKbServer: false,
      topLevelNodeId: 'phase-3-scaffold',
    });
    if (error instanceof Error && error.name === 'MigrationError') throw error;
    assertPhaseSuccess({
      phase: 3, name: 'Migration Strategy', success: false,
      duration: Date.now() - start,
      error: `Failed to generate required scaffold: ${error instanceof Error ? error.message : String(error)}`,
    });
    throw error;
  }
}

/** Conditional predicate for `phase-3-contracts` (Phase 3.5). */
export function shouldRunPhase3Contracts(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): boolean {
  return flowCtx.context.config.pipeline.interfaceContracts?.enabled === true;
}

function collectUpstreamContracts(
  unit: CompilationUnit,
  unitsById: ReadonlyMap<string, CompilationUnit>,
  orderedContracts: readonly UnitInterfaceContract[],
): UnitInterfaceContract[] {
  const upstreamIds = new Set<string>();
  const queue = [...unit.dependsOn];
  while (queue.length > 0) {
    const depId = queue.shift()!;
    if (upstreamIds.has(depId)) continue;
    upstreamIds.add(depId);
    const depUnit = unitsById.get(depId);
    if (depUnit) {
      for (const transitive of depUnit.dependsOn) {
        if (!upstreamIds.has(transitive)) queue.push(transitive);
      }
    }
  }
  return orderedContracts.filter(contract => upstreamIds.has(contract.unitId));
}

/** Render persisted unit interface contracts into a concise Markdown reference for Phase 4 agents. */
export function renderInterfaceContractsMarkdown(
  contracts: readonly UnitInterfaceContract[],
): string {
  const lines: string[] = [
    '# Target Interface Contracts',
    '',
    'Authoritative cross-unit public API contracts compiled in Phase 3.',
    'Phase 4 agents MUST conform to these public types, error enums, traits/interfaces, signatures, and module paths.',
    '',
  ];

  for (const unit of contracts) {
    lines.push(`## Unit: ${unit.unitName} (\`${unit.unitId}\`)`);
    lines.push('');
    lines.push(`- **Target path:** \`${unit.targetPath}\``);
    lines.push(`- **Depends on:** ${unit.dependsOn.length > 0 ? unit.dependsOn.map(d => `\`${d}\``).join(', ') : 'none'}`);
    lines.push(`- **Contract files:** ${unit.outputFiles.length > 0 ? unit.outputFiles.map(f => `\`${f}\``).join(', ') : 'none'}`);
    lines.push(`- **Error types:** ${unit.errorTypes.length > 0 ? unit.errorTypes.map(e => `\`${e}\``).join(', ') : 'none'}`);
    if (unit.notes) {
      lines.push(`- **Notes:** ${unit.notes}`);
    }
    lines.push('');

    if (unit.contracts.length > 0) {
      lines.push('### Exported Contracts');
      lines.push('');
      for (const item of unit.contracts) {
        const suffix = item.notes ? ` — ${item.notes}` : '';
        lines.push(`- \`${item.kind}\` **\`${item.name}\`** (\`${item.modulePath}\`): \`${item.signature}\`${suffix}`);
      }
      lines.push('');
    }

    const mappingEntries = Object.entries(unit.sourceFileMappings ?? {}).sort(([a], [b]) => a.localeCompare(b));
    if (mappingEntries.length > 0) {
      lines.push('### Source-to-Target File Mappings');
      lines.push('');
      for (const [src, dst] of mappingEntries) {
        lines.push(`- \`${src}\` → \`${dst}\``);
      }
      lines.push('');
    }

    const symbolMappings = unit.symbolTargetMappings ?? [];
    if (symbolMappings.length > 0) {
      lines.push('### Symbol-Scope Target Module Mappings');
      lines.push('');
      for (const mapping of symbolMappings) {
        const selector = mapping.taskId
          ? `task \`${mapping.taskId}\``
          : `symbols [${(mapping.symbols ?? []).slice(0, 6).join(', ')}]`;
        const facadeNote = mapping.facadeFile ? ` (read-only facade: \`${mapping.facadeFile}\`)` : '';
        lines.push(`- ${selector} from \`${mapping.sourceFile}\` → \`${mapping.targetFile}\`${facadeNote}`);
      }
      lines.push('');
    }

    const decisions = unit.designDecisions ?? [];
    if (decisions.length > 0) {
      lines.push('### Design Decisions & Replaced Source APIs');
      lines.push('');
      for (const decision of decisions) {
        lines.push(`- **${decision.sourcePattern}** → ${decision.targetRepresentation} — ${decision.rationale}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

async function resolveContractVerifyBuildCommand(
  ctx: MigrationFlowContext,
  unit: CompilationUnit,
): Promise<string | undefined> {
  if (ctx.config.target.unitBuildCommand) {
    return resolveUnitCommandTemplate(ctx.config.target.unitBuildCommand, {
      targetRoot: ctx.config.target.outputPath,
      unitId: unit.id,
      unitTargetPath: unit.targetPath,
      targetLanguage: ctx.config.target.language,
      customPacks: ctx.config.languages,
    });
  }
  return ctx.config.target.buildCommand;
}

async function loadPersistedInterfaceContracts(
  contractsJsonPath: string,
): Promise<UnitInterfaceContract[]> {
  if (!(await fileExists(contractsJsonPath))) return [];
  const loaded = await readJson<UnitInterfaceContract[]>(contractsJsonPath);
  return Array.isArray(loaded) ? loaded : [];
}

/**
 * Build a compact inventory of Phase 4 tasks belonging to `unitId` that share
 * a monolithic source file with at least one other task in the same unit,
 * including `sameLevelPeers` that could run concurrently if assigned disjoint
 * target submodules via `symbolTargetMappings`.
 */
export function buildUnitTaskOwnershipSummaries(
  tasks: readonly MigrationTask[],
  unitId: string,
  sourceRoot: string,
): UnitTaskOwnershipSummary[] {
  const unitTasks = tasks.filter(t => t.compilationUnit === unitId);
  if (unitTasks.length <= 1) return [];

  const normSource = (sf: string): string => normalizeSourcePath(sf, sourceRoot) || sf;
  const tasksBySourceFile = new Map<string, string[]>();
  for (const task of unitTasks) {
    for (const sf of new Set(task.sourceFiles.map(normSource))) {
      const list = tasksBySourceFile.get(sf) ?? [];
      list.push(task.id);
      tasksBySourceFile.set(sf, list);
    }
  }

  const sharedSourceFiles = new Set(
    [...tasksBySourceFile.entries()]
      .filter(([, ids]) => ids.length > 1)
      .map(([sf]) => sf),
  );
  if (sharedSourceFiles.size === 0) return [];

  const layers = computeTopologicalLayers(unitTasks, { missingDependencyPolicy: 'ignore' });
  const sameLevelPeersByTask = new Map<string, Set<string>>();
  for (const layer of layers) {
    if (layer.length <= 1) continue;
    const byFile = new Map<string, string[]>();
    for (const task of layer) {
      for (const sf of new Set(task.sourceFiles.map(normSource))) {
        if (!sharedSourceFiles.has(sf)) continue;
        const list = byFile.get(sf) ?? [];
        list.push(task.id);
        byFile.set(sf, list);
      }
    }
    for (const ids of byFile.values()) {
      if (ids.length <= 1) continue;
      for (const id of ids) {
        let peers = sameLevelPeersByTask.get(id);
        if (!peers) {
          peers = new Set();
          sameLevelPeersByTask.set(id, peers);
        }
        for (const otherId of ids) {
          if (otherId !== id) peers.add(otherId);
        }
      }
    }
  }

  const summaries: UnitTaskOwnershipSummary[] = [];
  for (const task of unitTasks) {
    const normalizedSources = [...new Set(task.sourceFiles.map(normSource))];
    if (!normalizedSources.some(sf => sharedSourceFiles.has(sf))) continue;
    const peers = [...(sameLevelPeersByTask.get(task.id) ?? [])].sort();
    summaries.push({
      taskId: task.id,
      sourceFiles: normalizedSources,
      symbolNames: (task.symbols ?? []).map(s => s.name).slice(0, 20),
      ...(task.totalLines !== undefined ? { totalLines: task.totalLines } : {}),
      sameLevelPeers: peers,
    });
  }
  return summaries;
}

export interface ContractEpoch {
  /** Zero-based sequential contract epoch index. */
  index: number;
  /** Compilation-unit DAG topological layer index. */
  layer: number;
  /** Disjoint sibling units executed in parallel within this epoch. */
  units: CompilationUnit[];
}

function resolveUnitTargetDir(outputPath: string, targetPath: string): string {
  const trimmed = targetPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!trimmed || trimmed === '.') return resolve(outputPath);
  return resolve(outputPath, trimmed);
}

function unitTargetPathsOverlap(dirA: string, dirB: string): boolean {
  return dirA === dirB || isPathInsideRoot(dirA, dirB) || isPathInsideRoot(dirB, dirA);
}

/**
 * Partition compilation units into dependency-ordered Phase 3.5 contract epochs.
 *
 * Units are first grouped by compilation-unit DAG topological layer so every
 * upstream dependency is compiled, indexed, and persisted in an earlier epoch.
 * Within each layer, units are partitioned into greedy batches whose resolved
 * `targetPath` directories are pairwise disjoint so parallel
 * `interface-contract-designer` invocations never contend on files.
 */
export function computePhase3ContractEpochs(
  units: readonly CompilationUnit[],
  outputPath: string,
): ContractEpoch[] {
  if (units.length === 0) return [];

  const layers = computeTopologicalLayers(
    units.map(unit => ({ ...unit, dependencies: unit.dependsOn })),
    { missingDependencyPolicy: 'ignore' },
  );

  const epochs: ContractEpoch[] = [];
  for (let layerIdx = 0; layerIdx < layers.length; layerIdx++) {
    const layerUnits = [...layers[layerIdx]!]
      .map(({ dependencies: _deps, ...unit }): CompilationUnit => unit)
      .sort((a, b) => a.id.localeCompare(b.id));

    const remaining = layerUnits.map(unit => ({
      unit,
      dir: resolveUnitTargetDir(outputPath, unit.targetPath),
    }));

    while (remaining.length > 0) {
      const batch: CompilationUnit[] = [];
      const batchDirs: string[] = [];
      const deferred: typeof remaining = [];

      for (const item of remaining) {
        const conflicts = batchDirs.some(existingDir => unitTargetPathsOverlap(existingDir, item.dir));
        if (conflicts) {
          deferred.push(item);
        } else {
          batch.push(item.unit);
          batchDirs.push(item.dir);
        }
      }

      epochs.push({
        index: epochs.length,
        layer: layerIdx,
        units: batch,
      });

      remaining.length = 0;
      remaining.push(...deferred);
    }
  }

  return epochs;
}

/** Runner options for the Phase 3.5 per-unit interface-contracts dynamic subflow. */
export function computePhase3ContractsRunnerOptions(
  ctx: MigrationFlowContext,
): FlowRunnerOptions<MigrationFlowContext> {
  return {
    checkpoint: new SubflowCheckpointAdapter(
      ctx.checkpoint,
      PHASE3_CONTRACTS_FLOW_ID,
      PHASE.PLANNING,
    ),
    // Epochs themselves run strictly sequentially so each epoch owns a single
    // shadow-Git transaction; disjoint sibling units *within* an epoch execute
    // in parallel up to `execution.maxParallelAgents`.
    concurrency: 1,
  };
}

interface UnitContractAttemptState {
  unit: CompilationUnit;
  upstreamContracts: UnitInterfaceContract[];
  compactUpstreamContracts: UnitInterfaceContract[];
  upstreamContractFiles: string[];
  unitTasks: UnitTaskOwnershipSummary[];
  parsedData?: ReturnType<typeof InterfaceContractDesignerSchema.parse>;
  outputFiles: string[];
  buildFailure?: { error: string; logPath?: string; attempt: number };
}

/**
 * Step 3.5 (dynamic subflow): Design and compile target interface contracts in
 * compilation-unit DAG layer epochs.
 *
 * Each contract epoch groups sibling units in the same topological layer with
 * pairwise-disjoint `targetPath` directories under a single bounded shadow-Git
 * transaction:
 *   1. Parallel `interface-contract-designer` launches (bounded by `maxParallelAgents`)
 *   2. Quiescent `syncTargetModuleTree` + serial build verification
 *   3. Per-failing-unit retry convergence loop (up to `maxRetriesPerTask`)
 *   4. Single-writer persistence of `interface-contracts.json`, per-unit slices,
 *      target KB update, and atomic shadow-Git commit (or clean rollback on failure)
 */
export async function buildPhase3ContractsSubflow(
  parentCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FlowDefinition<MigrationFlowContext>> {
  const ctx = parentCtx.context;
  const planningDir = ctx.paths.artifactsPlanningDir;
  const compilationUnitsFile = join(planningDir, 'compilation-units.json');

  if (!(await fileExists(compilationUnitsFile))) {
    ctx.logger.info('No compilation-units.json — skipping interface contracts');
    return defineFlow<MigrationFlowContext>(PHASE3_CONTRACTS_FLOW_ID, []);
  }

  const units = await readJson<CompilationUnit[]>(compilationUnitsFile);
  if (units.length === 0) {
    ctx.logger.info('Empty compilation-units.json — skipping interface contracts');
    return defineFlow<MigrationFlowContext>(PHASE3_CONTRACTS_FLOW_ID, []);
  }

  assertSafeCompilationUnitPaths(units);
  const orderedUnits = topologicalSort(
    units.map(unit => ({ ...unit, dependencies: unit.dependsOn })),
  ).map(({ dependencies: _deps, ...unit }): CompilationUnit => unit);
  const unitsById = new Map(orderedUnits.map(u => [u.id, u]));
  const unitOrderIndex = new Map(orderedUnits.map((u, idx) => [u.id, idx]));
  const contractEpochs = computePhase3ContractEpochs(orderedUnits, ctx.config.target.outputPath);
  const contractsDir = join(planningDir, 'contracts');
  const contractsJsonPath = join(planningDir, 'interface-contracts.json');
  const contractsMarkdownPath = join(planningDir, 'interface-contracts.md');

  const nodes: FlowNode<MigrationFlowContext>[] = [];
  let prevId: string | undefined;

  for (const epoch of contractEpochs) {
    const isSingleUnitEpoch = epoch.units.length === 1;
    const nodeId = isSingleUnitEpoch
      ? `contract-${epoch.units[0]!.id}`
      : `contract-epoch-${epoch.index}`;
    const epochScope = isSingleUnitEpoch
      ? `phase-3-contract-${epoch.units[0]!.id}`
      : `phase-3-contract-epoch-${epoch.index}`;

    nodes.push(step<MigrationFlowContext>({
      id: nodeId,
      dependsOn: prevId ? [prevId] : undefined,
      run: async (c) => {
        const innerCtx = c.context;
        const start = Date.now();
        await ensureDir(planningDir);
        await ensureDir(contractsDir);

        const persistedContracts = await loadPersistedInterfaceContracts(contractsJsonPath);
        const persistedIds = new Set(persistedContracts.map(item => item.unitId));
        const pendingUnits = epoch.units.filter(u => !persistedIds.has(u.id));
        if (pendingUnits.length === 0) {
          innerCtx.logger.info(
            `Skipping Phase 3.5 contract epoch ${epoch.index} (${epoch.units.map(u => u.id).join(', ')}): already persisted`,
          );
          return {
            ...(isSingleUnitEpoch ? { unitId: epoch.units[0]!.id } : { epochIndex: epoch.index, unitIds: epoch.units.map(u => u.id) }),
            contractCount: 0,
          };
        }

        const epochCompletionRef = {
          executionId: c.executionId,
          flowId: resolveCheckpointFlowId(c),
          ownerPhase: PHASE.PLANNING,
          subflowKey: PHASE3_CONTRACTS_FLOW_ID,
        };
        await innerCtx.targetChanges.begin(epochScope, {
          executionScopePrefix: `${PHASE3_CONTRACTS_FLOW_ID}/${nodeId}`,
          completionRef: epochCompletionRef,
        });

        try {
          const preContractTasksPath = join(planningDir, 'tasks-pre-contracts.json');
          const mergedTasksPath = join(planningDir, 'tasks-merged.json');
          const ownershipSourcePath = (await fileExists(preContractTasksPath))
            ? preContractTasksPath
            : mergedTasksPath;
          const canonicalSourceRoot = await realpath(innerCtx.config.source.path).catch(() => innerCtx.config.source.path);
          const allTasks = (await fileExists(ownershipSourcePath))
            ? await readJson<MigrationTask[]>(ownershipSourcePath)
            : [];

          const unitStates: UnitContractAttemptState[] = [];
          for (const unit of pendingUnits) {
            const upstreamContracts = collectUpstreamContracts(unit, unitsById, persistedContracts);
            const compactUpstreamContracts: UnitInterfaceContract[] = upstreamContracts.map(u => ({
              unitId: u.unitId,
              unitName: u.unitName,
              targetPath: u.targetPath,
              dependsOn: u.dependsOn,
              outputFiles: u.outputFiles,
              errorTypes: u.errorTypes,
              contracts: [],
              ...(u.notes ? { notes: u.notes } : {}),
            }));
            // Each unit slice already includes its transitive upstream contracts, so
            // referencing direct dependencies' contract files covers all upstream contracts concisely.
            const upstreamContractFiles: string[] = [];
            for (const depId of unit.dependsOn) {
              const depSlicePath = resolveUnitContractSlicePath(planningDir, depId);
              if (depSlicePath && await fileExists(depSlicePath)) {
                upstreamContractFiles.push(depSlicePath);
              }
            }
            const unitTasks = allTasks.length > 0
              ? buildUnitTaskOwnershipSummaries(allTasks, unit.id, canonicalSourceRoot)
              : [];

            unitStates.push({
              unit,
              upstreamContracts,
              compactUpstreamContracts,
              upstreamContractFiles,
              unitTasks,
              outputFiles: [],
            });
          }

          if (pendingUnits.length === 1) {
            const st = unitStates[0]!;
            const ordinal = (unitOrderIndex.get(st.unit.id) ?? 0) + 1;
            innerCtx.logger.info(
              `Designing target interface contracts for compilation unit "${st.unit.id}" ` +
              `(${ordinal}/${orderedUnits.length}, ${st.upstreamContracts.length} upstream contract(s))…`,
            );
          } else {
            innerCtx.logger.info(
              `Designing target interface contracts in parallel for contract epoch ${epoch.index} ` +
              `(layer ${epoch.layer}, ${pendingUnits.length} disjoint unit(s): ${pendingUnits.map(u => u.id).join(', ')})…`,
            );
          }

          const maxContractAttempts = Math.max(1, innerCtx.config.execution.maxRetriesPerTask);
          const maxConcurrency = Math.max(1, innerCtx.config.execution.maxParallelAgents);
          const modifiedFiles = new Set<string>();

          for (let attempt = 1; attempt <= maxContractAttempts; attempt++) {
            const activeStates = attempt === 1
              ? unitStates
              : unitStates.filter(s => s.buildFailure !== undefined);
            if (activeStates.length === 0) break;

            for (const state of activeStates) {
              assertBudgetAvailable(
                innerCtx,
                PHASE.PLANNING,
                'Migration Strategy',
                attempt > 1
                  ? `interface-contract-designer (${state.unit.id} retry ${attempt}/${maxContractAttempts})`
                  : `interface-contract-designer (${state.unit.id})`,
              );
              if (attempt > 1) {
                innerCtx.logger.warn(
                  `Retrying interface-contract-designer for unit "${state.unit.id}" ` +
                  `(attempt ${attempt}/${maxContractAttempts}) after build failure: ${state.buildFailure?.error ?? 'unknown'}`,
                );
              }
            }

            const limit = pLimit(Math.min(maxConcurrency, activeStates.length));
            const settled = await Promise.allSettled(
              activeStates.map(state => limit(async () => {
                const taskId = `contract-${state.unit.id}`;
                const contractCtx = await innerCtx.contextBuilder.buildContext(
                  'interface-contract-designer',
                  PHASE.PLANNING,
                  taskId,
                  {
                    unit: state.unit,
                    upstreamContracts: state.compactUpstreamContracts,
                    ...(state.upstreamContractFiles.length > 0 ? { upstreamContractFiles: state.upstreamContractFiles } : {}),
                    ...(state.unitTasks.length > 0 ? { unitTasks: state.unitTasks } : {}),
                    ...(state.buildFailure ? { buildFailure: state.buildFailure } : {}),
                  },
                );
                const contractInv = buildInvocation(
                  innerCtx,
                  'interface-contract-designer',
                  contractCtx,
                  PHASE.PLANNING,
                  taskId,
                );
                contractInv.extensions = {
                  ...contractInv.extensions,
                  attemptNumber: attempt,
                  maxAttempts: maxContractAttempts,
                  invocationReason: attempt > 1 ? 'contract-retry' : 'initial',
                };
                const contractResult = await launchAgentWithInfraRetry(innerCtx, contractInv, c.signal);
                return { state, contractResult };
              })),
            );

            // Inspect all settled parallel invocations after quiescence.
            for (let idx = 0; idx < settled.length; idx++) {
              const outcome = settled[idx]!;
              const state = activeStates[idx]!;
              if (outcome.status === 'rejected') {
                throw outcome.reason;
              }
              const { contractResult } = outcome.value;
              if (!contractResult.success) {
                assertPhaseSuccess({
                  phase: 3,
                  name: 'Migration Strategy',
                  success: false,
                  duration: Date.now() - start,
                  error: contractResult.error ?? `interface-contract-designer failed for unit ${state.unit.id}`,
                  exitCode: contractResult.exitCode ?? undefined,
                  stderr: contractResult.stderr,
                });
              }

              const parsed = InterfaceContractDesignerSchema.safeParse(contractResult.extensions.structuredOutput);
              if (!parsed.success) {
                assertPhaseSuccess({
                  phase: 3,
                  name: 'Migration Strategy',
                  success: false,
                  duration: Date.now() - start,
                  error: `Invalid interface-contract-designer output for unit ${state.unit.id}: ${parsed.error.message}`,
                });
                throw new Error('unreachable');
              }
              if (parsed.data.status !== 'completed') {
                assertPhaseSuccess({
                  phase: 3,
                  name: 'Migration Strategy',
                  success: false,
                  duration: Date.now() - start,
                  error: `interface-contract-designer did not complete for unit ${state.unit.id} (status=${parsed.data.status})`,
                });
              }

              state.parsedData = parsed.data;
              state.outputFiles = [
                ...new Set([
                  ...state.outputFiles,
                  ...(contractResult.extensions.outputFiles ?? []),
                  ...parsed.data.outputFiles,
                ].filter(Boolean)),
              ];
              for (const file of state.outputFiles) modifiedFiles.add(file);
            }

            // Quiescent module-tree sync before running build verification.
            const syncResult = await syncTargetModuleTree(
              innerCtx.config.target.language,
              innerCtx.config.target.outputPath,
              innerCtx.logger,
              undefined, innerCtx.config.languages,
            );
            for (const file of syncResult.filesUpdated) modifiedFiles.add(file);

            // Quiescent serial build verification: deduplicate identical workspace-wide
            // build commands while still verifying per-unit commands individually so
            // only failing units are retried.
            for (const state of activeStates) state.buildFailure = undefined;
            const statesByBuildCmd = new Map<string, UnitContractAttemptState[]>();
            for (const state of activeStates) {
              const verifyBuildCmd = await resolveContractVerifyBuildCommand(innerCtx, state.unit);
              if (!verifyBuildCmd) continue;
              const group = statesByBuildCmd.get(verifyBuildCmd) ?? [];
              group.push(state);
              statesByBuildCmd.set(verifyBuildCmd, group);
            }

            for (const [verifyBuildCmd, cmdStates] of statesByBuildCmd) {
              const unitListLabel = cmdStates.map(s => s.unit.id).join(', ');
              const verifyTaskId = cmdStates.length === 1
                ? `contracts-verify-${cmdStates[0]!.unit.id}`
                : `contracts-verify-epoch-${epoch.index}`;
              innerCtx.logger.info(
                cmdStates.length === 1
                  ? `Verifying interface contracts compile for unit "${cmdStates[0]!.unit.id}"…`
                  : `Verifying interface contracts compile for epoch ${epoch.index} (${unitListLabel})…`,
              );
              const buildResult = await runCommand(
                innerCtx,
                'build',
                verifyBuildCmd,
                verifyTaskId,
                c.signal,
              );
              if (!buildResult.success) {
                for (const state of cmdStates) {
                  state.buildFailure = {
                    error: buildResult.error ?? 'unknown',
                    ...(buildResult.logPath ? { logPath: buildResult.logPath } : {}),
                    attempt,
                  };
                }
              }
            }

            const failedStates = activeStates.filter(s => s.buildFailure !== undefined);
            if (failedStates.length === 0) {
              break;
            }
            if (attempt === maxContractAttempts) {
              const failedSummary = failedStates
                .map(s => `${s.unit.id}: ${s.buildFailure?.error ?? 'unknown'}`)
                .join('; ');
              assertPhaseSuccess({
                phase: 3,
                name: 'Migration Strategy',
                success: false,
                duration: Date.now() - start,
                error: failedStates.length === 1
                  ? `Interface contract build verification failed for unit ${failedStates[0]!.unit.id}: ${failedStates[0]!.buildFailure?.error ?? 'unknown'}`
                  : `Interface contract build verification failed for epoch ${epoch.index} (${failedSummary})`,
              });
            }
          }

          const newUnitContracts: UnitInterfaceContract[] = unitStates.map(state => ({
            unitId: state.unit.id,
            unitName: state.unit.name,
            targetPath: state.unit.targetPath,
            dependsOn: [...state.unit.dependsOn],
            outputFiles: state.outputFiles,
            contracts: state.parsedData!.contracts,
            errorTypes: state.parsedData!.errorTypes,
            sourceFileMappings: state.parsedData!.sourceFileMappings ?? {},
            ...(state.parsedData!.symbolTargetMappings && state.parsedData!.symbolTargetMappings.length > 0
              ? { symbolTargetMappings: state.parsedData!.symbolTargetMappings }
              : {}),
            ...(state.parsedData!.designDecisions && state.parsedData!.designDecisions.length > 0
              ? { designDecisions: state.parsedData!.designDecisions }
              : {}),
            ...(state.parsedData!.notes ? { notes: state.parsedData!.notes } : {}),
          }));
          const newIds = new Set(newUnitContracts.map(u => u.unitId));
          const updatedContracts = [
            ...persistedContracts.filter(cItem => !newIds.has(cItem.unitId)),
            ...newUnitContracts,
          ];
          const commitScopeLabel = pendingUnits.length === 1
            ? pendingUnits[0]!.id
            : `epoch ${epoch.index}: ${pendingUnits.map(u => u.id).join(', ')}`;

          await finalizePhaseTransaction(
            innerCtx,
            epochScope,
            PHASE.PLANNING,
            `validated target interface contracts (${commitScopeLabel})`,
            async (accepted) => {
              await writeJson(contractsJsonPath, updatedContracts);
              await ensureDir(contractsDir);
              // Write per-unit markdown slices immediately so downstream epochs can reference them via inputFiles.
              for (let idx = 0; idx < unitStates.length; idx++) {
                const state = unitStates[idx]!;
                const unitContract = newUnitContracts[idx]!;
                const unitSlicePath = resolveUnitContractSlicePath(planningDir, state.unit.id);
                if (unitSlicePath) {
                  await atomicWrite(
                    unitSlicePath,
                    renderInterfaceContractsMarkdown([...state.upstreamContracts, unitContract]),
                  );
                }
              }
              const indexedFiles = resolveIndexedTargetFiles(
                innerCtx,
                accepted.changedPaths,
                [...modifiedFiles].map(file =>
                  isAbsolute(file) ? file : resolve(innerCtx.config.target.outputPath, file),
                ),
              );
              await updateTargetIndex(
                innerCtx,
                indexedFiles,
                `Phase 3 target index update (contracts:${commitScopeLabel})`,
              );
            },
            epochCompletionRef,
          );

          const totalContractCount = newUnitContracts.reduce((sum, u) => sum + u.contracts.length, 0);
          return isSingleUnitEpoch
            ? { unitId: epoch.units[0]!.id, contractCount: totalContractCount }
            : { epochIndex: epoch.index, unitIds: epoch.units.map(u => u.id), contractCount: totalContractCount };
        } catch (error) {
          for (const unit of pendingUnits) {
            const failedSlicePath = resolveUnitContractSlicePath(planningDir, unit.id);
            if (failedSlicePath) {
              await rm(failedSlicePath, { force: true }).catch(() => {});
            }
          }
          await rollbackPhaseCandidate(innerCtx, epochScope, PHASE.PLANNING, {
            onlyIfPending: true,
            subflowKey: PHASE3_CONTRACTS_FLOW_ID,
            executionPrefix: `${PHASE3_CONTRACTS_FLOW_ID}/${nodeId}`,
          });
          if (error instanceof Error && error.name === 'MigrationError') throw error;
          const errLabel = pendingUnits.length === 1
            ? `unit ${pendingUnits[0]!.id}`
            : `epoch ${epoch.index} (${pendingUnits.map(u => u.id).join(', ')})`;
          assertPhaseSuccess({
            phase: 3,
            name: 'Migration Strategy',
            success: false,
            duration: Date.now() - start,
            error: `Failed to design target interface contracts for ${errLabel}: ${error instanceof Error ? error.message : String(error)}`,
          });
          throw error;
        }
      },
    }));

    prevId = nodeId;
  }

  nodes.push(step<MigrationFlowContext>({
    id: 'contracts-finalize',
    dependsOn: prevId ? [prevId] : undefined,
    run: async (c) => {
      const innerCtx = c.context;
      await ensureDir(planningDir);
      const allContracts = await loadPersistedInterfaceContracts(contractsJsonPath);
      await atomicWrite(contractsMarkdownPath, renderInterfaceContractsMarkdown(allContracts));
      await ensureDir(contractsDir);
      for (const unitContract of allContracts) {
        const unitDef = unitsById.get(unitContract.unitId);
        const upstream = unitDef ? collectUpstreamContracts(unitDef, unitsById, allContracts) : [];
        const slicePath = resolveUnitContractSlicePath(planningDir, unitContract.unitId);
        if (slicePath) {
          await atomicWrite(
            slicePath,
            renderInterfaceContractsMarkdown([...upstream, unitContract]),
          );
        }
      }
      const allContractFiles = [
        ...new Set(
          allContracts
            .flatMap(u => u.outputFiles)
            .filter(Boolean)
            .map(file => (isAbsolute(file) ? file : resolve(innerCtx.config.target.outputPath, file))),
        ),
      ];
      if (allContractFiles.length > 0) {
        await updateTargetIndex(
          innerCtx,
          allContractFiles,
          'Phase 3 target index update (phase-3-contracts)',
        );
      }

      // Persist an immutable pre-contract snapshot once before remapping & coalescing so
      // retries on --resume always re-derive tasks-merged.json idempotently from the same baseline.
      const mergedTasksPath = join(planningDir, 'tasks-merged.json');
      const preContractTasksPath = join(planningDir, 'tasks-pre-contracts.json');
      const hasPreContractSnapshot = await fileExists(preContractTasksPath);
      if (hasPreContractSnapshot || await fileExists(mergedTasksPath)) {
        const canonicalSourceRoot = await realpath(innerCtx.config.source.path).catch(() => innerCtx.config.source.path);
        const baselineTasks = hasPreContractSnapshot
          ? await readJson<MigrationTask[]>(preContractTasksPath)
          : await readJson<MigrationTask[]>(mergedTasksPath);
        if (!hasPreContractSnapshot) {
          await writeJson(preContractTasksPath, baselineTasks);
        }

        const remapped = remapTasksFromInterfaceContracts({
          tasks: baselineTasks,
          contracts: allContracts,
          units: orderedUnits,
          targetLanguage: innerCtx.config.target.language,
          sourceRoot: canonicalSourceRoot,
          outputPath: innerCtx.config.target.outputPath,
          customPacks: innerCtx.config.languages,
        });
        const coalesced = coalescePostContractTasks({
          tasks: remapped.tasks,
          maxLinesPerTask: innerCtx.config.pipeline.maxLinesPerTask,
          maxParallelAgents: innerCtx.config.execution.maxParallelAgents,
          symbolMappedTaskIds: remapped.symbolMappedTaskIds,
          symbolMappedTargetsByTask: remapped.symbolMappedTargetsByTask,
        });
        if (remapped.remappedTaskCount > 0 || coalesced.totalMergedTasks > 0) {
          await writeJson(mergedTasksPath, coalesced.tasks);
          if (remapped.remappedTaskCount > 0) {
            const symbolSuffix = remapped.symbolTargetMappingCount > 0
              ? ` and ${remapped.symbolTargetMappingCount} symbol-scope mapping(s) (${remapped.symbolMappedTaskCount} task(s))`
              : '';
            innerCtx.logger.info(
              `Remapped targetFiles for ${remapped.remappedTaskCount} task(s) from ` +
              `${remapped.mappedSourceFileCount} interface-contract source file mapping(s)${symbolSuffix}`,
            );
          }
          if (coalesced.totalMergedTasks > 0) {
            innerCtx.logger.info(
              `Coalesced ${baselineTasks.length} → ${coalesced.tasks.length} task(s) post-Phase-3.5 ` +
              `(${coalesced.targetFileMerges} target-file merge(s), ${coalesced.smallTaskMerges} small-task batch merge(s), ` +
              `${coalesced.verticalChainMerges} vertical-chain merge(s))`,
            );
          }
        }
      }

      const contractCount = allContracts.reduce((sum, u) => sum + u.contracts.length, 0);
      innerCtx.logger.info(
        `Compiled and persisted ${contractCount} interface contract(s) across ${allContracts.length} compilation unit(s)`,
      );
      return {
        contractsJsonPath,
        contractsMarkdownPath,
        unitCount: allContracts.length,
        contractCount,
      } satisfies Phase3ContractsOutput;
    },
  }));

  return defineFlow<MigrationFlowContext>(PHASE3_CONTRACTS_FLOW_ID, nodes);
}

/**
 * Convenience runner executing the Phase 3.5 interface-contracts subflow
 * directly (used by direct step tests).
 */
export async function runPhase3Contracts(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<Phase3ContractsOutput> {
  const ctx = flowCtx.context;
  const subflowDef = await buildPhase3ContractsSubflow(flowCtx);
  if (subflowDef.nodes.length === 0) {
    return { unitCount: 0, contractCount: 0 };
  }
  const runner = new FlowRunner<MigrationFlowContext>();
  const runResult = await runner.run(subflowDef, ctx, {
    ...computePhase3ContractsRunnerOptions(ctx),
    signal: flowCtx.signal,
  });
  if (runResult.status !== 'completed') {
    throw runResult.error ?? new Error('Phase 3 interface contracts subflow failed');
  }

  const planningDir = ctx.paths.artifactsPlanningDir;
  const contractsJsonPath = join(planningDir, 'interface-contracts.json');
  const contractsMarkdownPath = join(planningDir, 'interface-contracts.md');
  const allContracts = await loadPersistedInterfaceContracts(contractsJsonPath);
  const contractCount = allContracts.reduce((sum, u) => sum + u.contracts.length, 0);
  return {
    contractsJsonPath,
    contractsMarkdownPath,
    unitCount: allContracts.length,
    contractCount,
  };
}

/** Convenience runner executing the Phase 3 steps in sequence (used by direct step tests). */
export async function launchMigrationPlanner(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<PlanningOutput> {
  const strategy = await runPhase3Strategy(flowCtx);
  if (strategy.hasCompetingStrategies) {
    await runPhase3Adjudication(flowCtx);
  }
  const reproject = await runPhase3Reproject(flowCtx);
  const scaffold = await runPhase3Scaffold(flowCtx);
  if (shouldRunPhase3Contracts(flowCtx)) {
    await runPhase3Contracts(flowCtx);
  }
  return {
    ...scaffold,
    ...(reproject.reprojectedTaskGraph ? { reprojectedTaskGraph: reproject.reprojectedTaskGraph } : {}),
  };
}
