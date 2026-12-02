import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { AgentName, AgentContext, type AgentPayloadByName } from './types.js';
import { AGENT_CONTEXT_SCHEMAS } from './contracts.js';
import { AGENT_REGISTRY } from './registry.js';
import { MigrationConfig } from '../config/schema.js';
import { writeJson, ensureDir, isPathInsideRoot } from '../util/fs.js';
import type { RuntimePaths } from '../core/runtime-paths.js';
import type { PhaseId } from '../flow/phases.js';

/** Options for building an agent context file. */
export interface ContextBuildOptions {
  config: MigrationConfig;
  /** Progress directory, e.g. .aamf/migration/{projectName} */
  progressDir: string;
  phase: PhaseId;
  taskId?: string;
  payload?: Record<string, unknown>;
}

/**
 * Builds per-agent context files.
 *
 * The context builder creates a JSON context file containing ONLY what each
 * agent needs — file paths, not contents. Each agent type receives a tailored
 * set of input files, an output path, and an optional payload.
 */
export class ContextBuilder {
  private readonly paths: RuntimePaths;

  constructor(private config: MigrationConfig, private progressDir: string, paths: RuntimePaths) {
    this.paths = paths;
  }

  /**
   * Build and write the context file for a given agent invocation.
   * @param agent - The agent to build context for.
   * @param phase - The current migration phase number.
   * @param taskId - Optional task identifier within the phase.
   * @param payload - Optional additional data for the agent.
   * @returns The context path and output path for the invocation.
   */
  async buildContext<A extends AgentName>(
    agent: A,
    phase: PhaseId,
    taskId?: string,
    payload?: AgentPayloadByName[A] | object,
  ): Promise<{ contextPath: string; outputPath: string }> {
    const { context, outputPath } = this.createContext(agent, phase, taskId, payload as Record<string, unknown> | undefined);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `${agent}-${taskId ?? 'main'}-${timestamp}.json`;
    const contextDir = join(this.progressDir, 'artifacts', 'contexts');
    await ensureDir(contextDir);
    const contextPath = join(contextDir, filename);
    await writeJson(contextPath, context);
    return { contextPath, outputPath };
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private getRemediationContext(payload?: Record<string, unknown>): Record<string, unknown> | undefined {
    const nestedRemediation = payload?.remediationContext ?? payload?.remediation;
    if (this.isRecord(nestedRemediation)) {
      return nestedRemediation;
    }

    if (
      payload?.failureKind !== undefined ||
      payload?.failureTarget !== undefined ||
      payload?.artifactPaths !== undefined ||
      payload?.expectedSuccessCondition !== undefined
    ) {
      return {
        failureKind: payload?.failureKind,
        failureTarget: payload?.failureTarget,
        artifactPaths: payload?.artifactPaths,
        expectedSuccessCondition: payload?.expectedSuccessCondition,
      };
    }

    return undefined;
  }

  /**
   * Extract the task-scope object from a payload, if present.
   *
   * The orchestrator threads `taskScope` (description, acceptanceCriteria,
   * parityChecks) for every task-scoped agent invocation so that downstream
   * agents can calibrate their work to the task's intended scope.
   */
  private getTaskScope(payload?: Record<string, unknown>): Record<string, unknown> | undefined {
    if (this.isRecord(payload?.taskScope)) {
      return payload!.taskScope as Record<string, unknown>;
    }
    return undefined;
  }

  /** Assemble an {@link AgentContext} object for the given agent and phase. */
  private createContext(
    agent: AgentName,
    phase: PhaseId,
    taskId?: string,
    payload?: Record<string, unknown>,
  ): { context: AgentContext; outputPath: string } {
    const base: Omit<AgentContext, 'inputFiles' | 'outputPath' | 'payload'> = {
      agent,
      projectName: this.config.projectName,
      phase,
      taskId,
      config: {
        source: {
          path: this.config.source.path,
          language: this.config.source.language,
        },
        target: {
          language: this.config.target.language,
          framework: this.config.target.framework,
          outputPath: this.config.target.outputPath,
        },
      },
      // Thread user-provided guidance into every agent context.
      ...(this.config.guidance?.length ? { guidance: this.config.guidance } : {}),
    };

    const { inputFiles, outputPath, agentPayload } = this.getAgentFiles(agent, taskId, payload);
    const mergedPayload = payload || agentPayload
      ? { ...(payload ?? {}), ...(agentPayload ?? {}) }
      : undefined;
    const scenario = AGENT_REGISTRY[agent];
    const responseOnly = scenario.artifactPolicy === 'structured-only' && !scenario.capabilities.includes('write');
    const context = {
      ...base,
      inputFiles: Array.from(new Set(inputFiles)),
      ...(!responseOnly ? { outputPath } : {}),
      payload: mergedPayload,
    };
    return { context: AGENT_CONTEXT_SCHEMAS[agent].parse(context) as AgentContext, outputPath };
  }

  /**
   * Determine the input files, output path, and optional payload overrides
   * for a specific agent type.
   */
  private getAgentFiles(
    agent: AgentName,
    taskId?: string,
    payload?: Record<string, unknown>,
  ): { inputFiles: string[]; outputPath: string; agentPayload?: Record<string, unknown> } {
    const kbDir = this.paths.knowledgeBaseDir;
    const migrationPlan = this.paths.migrationPlanFile;
    const src = this.config.source.path;
    const out = this.config.target.outputPath;
    const remediationContext = this.getRemediationContext(payload);
    const taskScope = this.getTaskScope(payload);

    switch (agent) {
      case 'knowledge-builder': {
        const chunkScope = this.isRecord(payload?.chunkScope) ? payload.chunkScope : undefined;
        const chunkFiles = this.getStringArray(chunkScope?.files).filter(file => file.length > 0);
        if (payload?.synthesisOnly === true) {
          const moduleDocs = this.getStringArray(payload?.moduleDocs).filter(file => file.length > 0);
          return {
            inputFiles: [...moduleDocs, this.paths.dependencySummaryFile],
            outputPath: kbDir,
            agentPayload: { dependencySummaryPath: this.paths.dependencySummaryFile },
          };
        }
        if (chunkFiles.length > 0) {
          return {
            inputFiles: [
              ...chunkFiles.map(file => this.resolveSourcePath(file)),
              this.paths.dependencySummaryFile,
            ],
            outputPath: kbDir,
            agentPayload: { dependencySummaryPath: this.paths.dependencySummaryFile },
          };
        }
        return {
          inputFiles: [src],
          outputPath: kbDir,
          agentPayload: { dependencySummaryPath: this.paths.dependencySummaryFile },
        };
      }

      case 'migration-planner': {
        const planningDir = join(this.progressDir, 'artifacts', 'planning');
        return {
          inputFiles: [join(kbDir, 'index.md'), this.paths.dependencySummaryFile],
          outputPath: planningDir,
          agentPayload: {
            executionStrategy: this.buildExecutionStrategy(),
            dependencySummaryPath: this.paths.dependencySummaryFile,
          },
        };
      }

      case 'adjudicator':
        return {
          inputFiles: typeof payload?.competingStrategiesFile === 'string' && payload.competingStrategiesFile.length > 0
            ? [payload.competingStrategiesFile]
            : [],
          outputPath: this.paths.adjudicationResultFile,
          agentPayload: { decisionType: payload?.decisionType ?? 'migration-strategy' },
        };

      case 'code-migrator': {
        const { sourceFiles, targetFiles, inputFiles } = this.extractPhase4TaskInputs(payload, true);
        // kbEntry is a structured reference string (e.g. "kb/file#L10-L50"),
        // not a file path — pass it in the payload, not inputFiles.
        return {
          inputFiles,
          outputPath: out,
          agentPayload: {
            taskId,
            sourceFiles,
            targetFiles,
            ...(taskScope ? { taskScope } : {}),
            remediationContext,
          },
        };
      }

      case 'parity-verifier': {
        const { sourceFiles, targetFiles, inputFiles } = this.extractPhase4TaskInputs(payload, true);
        return {
          inputFiles,
          outputPath: out,
          agentPayload: {
            taskId,
            sourceFiles,
            targetFiles,
            ...(taskScope ? { taskScope } : {}),
          },
        };
      }

      case 'test-writer': {
        // Phase 6 per-suite E2E path: payload carries a full suite brief
        if (this.isRecord(payload?.e2eSuiteBrief)) {
          const brief = payload!.e2eSuiteBrief as Record<string, unknown>;
          const targetFiles = Array.isArray(brief.targetFiles) ? (brief.targetFiles as string[]) : [];
          const kbRefs = Array.isArray(brief.kbReferences) ? (brief.kbReferences as string[]) : [];
          const outputPath = brief.outputLocation && typeof brief.outputLocation === 'string'
            ? this.resolveInsideTarget(brief.outputLocation)
            : out;
          return {
            inputFiles: [...targetFiles, ...kbRefs],
            outputPath,
            agentPayload: { taskId, testType: 'e2e', e2eSuiteBrief: brief },
          };
        }
        const { sourceFiles, targetFiles, inputFiles } = this.extractPhase4TaskInputs(payload, false);
        const parityReport = typeof payload?.parityReport === 'string' && payload.parityReport.length > 0
          ? [payload.parityReport]
          : [];
        return {
          inputFiles: [...sourceFiles, ...targetFiles, ...parityReport, ...inputFiles.slice(sourceFiles.length + targetFiles.length)],
          outputPath: out,
          agentPayload: {
            taskId,
            sourceFiles,
            targetFiles,
            testType: payload?.testType ?? 'unit',
            e2eSuiteBrief: undefined,
            ...(this.config.target.testCommand ? { testCommand: this.config.target.testCommand } : {}),
            ...(taskScope ? { taskScope } : {}),
          },
        };
      }

      case 'parity-failure-resolver': {
        const { sourceFiles, targetFiles, inputFiles } = this.extractPhase4TaskInputs(payload, false);
        return {
          inputFiles,
          outputPath: out,
          agentPayload: {
            taskId,
            sourceFiles,
            targetFiles,
            failureType: payload?.failureType,
            failureReport: payload?.failureReport,
            attemptNumber: payload?.attemptNumber ?? 1,
            ...(taskScope ? { taskScope } : {}),
            remediationContext,
          },
        };
      }

      case 'final-parity-checker': {
        const scope = this.isRecord(payload?.scope) ? payload.scope : undefined;
        if (scope) {
          const scopedSourceFiles = this.getStringArray(scope.sourceFiles)
            .filter(file => file.length > 0)
            .map(file => this.resolveSourcePath(file));
          const targetPath = typeof scope.targetPath === 'string' && scope.targetPath.length > 0
            ? this.resolveTargetPath(scope.targetPath)
            : out;
          return {
            inputFiles: [
              ...(scopedSourceFiles.length > 0 ? scopedSourceFiles : [src]),
              targetPath,
              migrationPlan,
            ],
            outputPath: out,
          };
        }
        return {
          inputFiles: [src, out, migrationPlan],
          outputPath: out,
        };
      }

      case 'e2e-test-crafter':
        return {
          inputFiles: [
            join(kbDir, 'architecture.md'),
            join(kbDir, 'integrations.md'),
            join(kbDir, 'index.md'),
          ],
          outputPath: join(out, 'e2e'),
        };

      case 'documentation-writer':
        return {
          inputFiles: [kbDir, migrationPlan],
          outputPath: join(out, 'docs'),
        };

      case 'idiomatic-reviewer':
        {
        const scope = this.isRecord(payload?.scope) ? payload.scope : undefined;
        const targetPath = typeof scope?.targetPath === 'string' ? scope.targetPath : undefined;
        return {
          inputFiles: [targetPath ? this.resolveTargetPath(targetPath) : out],
          outputPath: out,
        };
        }

      case 'idiomatic-planner':
        return {
          inputFiles: [this.paths.artifactsPlanningDir],
          outputPath: this.paths.artifactsPlanningDir,
        };

      case 'idiomatic-refactorer': {
        const task = this.isRecord(payload?.task) ? payload.task : undefined;
        const files = this.getStringArray(task?.files).map(file => this.resolveTargetPath(file));
        return {
          inputFiles: files,
          outputPath: out,
          agentPayload: task ? { task } : {},
        };
      }

      default: {
        const exhaustive: never = agent;
        throw new Error(`Unhandled agent context mapping: ${String(exhaustive)}`);
      }
    }
  }

  private extractPhase4TaskInputs(
    payload: Record<string, unknown> | undefined,
    includeTaskPlanSlice: boolean,
  ): { sourceFiles: string[]; targetFiles: string[]; inputFiles: string[] } {
    const sourceFiles = this.getStringArray(payload?.sourceFiles);
    const targetFiles = this.getStringArray(payload?.targetFiles);
    const taskPlanSlice = includeTaskPlanSlice && typeof payload?.taskPlanSlice === 'string' && payload.taskPlanSlice.length > 0
      ? payload.taskPlanSlice
      : undefined;
    return {
      sourceFiles,
      targetFiles,
      inputFiles: [...sourceFiles, ...targetFiles, ...this.getPhase4ContextFiles(taskPlanSlice)],
    };
  }

  private getPhase4ContextFiles(taskPlanSlice?: string): string[] {
    const files: string[] = [];
    if (taskPlanSlice) {
      files.push(taskPlanSlice);
    }
    const candidates = [
      this.paths.strategyFile,
      this.paths.adjudicationResultFile,
      join(this.paths.knowledgeBaseDir, 'index.md'),
      join(this.paths.knowledgeBaseDir, 'patterns.md'),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        files.push(candidate);
      }
    }
    return files;
  }

  private getStringArray(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  }

  private resolveSourcePath(path: string): string {
    return isAbsolute(path) ? path : join(this.config.source.path, path);
  }

  private resolveTargetPath(path: string): string {
    return isAbsolute(path) ? path : join(this.config.target.outputPath, path);
  }

  private resolveInsideTarget(path: string): string {
    const targetRoot = resolve(this.config.target.outputPath);
    const outputPath = resolve(targetRoot, path);
    if (!isPathInsideRoot(targetRoot, outputPath)) {
      throw new Error(`E2E suite outputLocation escapes target.outputPath: ${path}`);
    }
    return outputPath;
  }

  /**
   * Build the execution-strategy descriptor from the current config.
   * Injected into the planning agents' payload so they can reason about
   * how Phase 4 will execute their task graph.
   */
  private buildExecutionStrategy(): import('./types.js').ExecutionStrategy {
    const opts = this.config.options;
    const epochControl = opts.epochControl ?? {
      levelsPerSync: 2,
      testEveryNEpochs: 2,
      preferCompilationUnitClosure: true,
      maxConvergenceIterations: 3,
    };
    return {
      executionMode: opts.executionMode ?? 'sync-epoch',
      maxParallelAgents: opts.maxParallelAgents,
      epochControl: {
        levelsPerSync: epochControl.levelsPerSync,
        testEveryNEpochs: epochControl.testEveryNEpochs,
        preferCompilationUnitClosure: epochControl.preferCompilationUnitClosure,
        maxConvergenceIterations: epochControl.maxConvergenceIterations,
      },
      maxRetriesPerTask: opts.maxRetriesPerTask,
      buildCommand: this.config.target.buildCommand,
      testCommand: this.config.target.testCommand,
      formatCommand: this.config.target.formatCommand,
      lintCommand: this.config.target.lintCommand,
      requiresNonOverlappingTargets: true,
    };
  }
}
