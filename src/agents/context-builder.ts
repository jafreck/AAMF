/**
 * @module agents/context-builder
 *
 * Shared assembly, schema validation, and serialization machinery for agent
 * context files. Scenario-specific context construction lives in each
 * scenario definition composed by `registry.ts`.
 */

import { join } from 'node:path';
import { resolveMigrationPolicy, type MigrationConfig } from '../config/schema.js';
import type { RuntimePaths } from '../core/runtime-paths.js';
import type { PhaseId } from '../flow/phases.js';
import { ensureDir, writeJson } from '../util/fs.js';
import {
  AGENT_REGISTRY,
  type AgentName,
  type AgentPayloadByName,
  type TypedAgentContextByName,
} from './registry.js';
import {
  createScenarioContextHelpers,
  type ScenarioContextHelpers,
} from './scenarios/common.js';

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
 * Shared assembly, validation, and serialization engine for per-agent context
 * JSON files. Delegates scenario-specific file/payload construction to the
 * self-contained scenario definitions in {@link AGENT_REGISTRY}.
 */
export class ContextBuilder {
  private readonly helpers: ScenarioContextHelpers;

  constructor(
    private readonly config: MigrationConfig,
    private readonly progressDir: string,
    paths: RuntimePaths,
  ) {
    this.helpers = createScenarioContextHelpers(config, progressDir, paths);
  }

  /**
   * Assemble, validate, and write the context file for a given scenario invocation.
   */
  async buildContext<A extends AgentName>(
    agent: A,
    phase: PhaseId,
    taskId?: string,
    payload?: AgentPayloadByName[A] | object,
  ): Promise<{ contextPath: string; outputPath: string }> {
    const { context, outputPath } = this.assembleContext(
      agent,
      phase,
      taskId,
      payload as Record<string, unknown> | undefined,
    );
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `${agent}-${taskId ?? 'main'}-${timestamp}.json`;
    const contextDir = join(this.progressDir, 'artifacts', 'contexts');
    await ensureDir(contextDir);
    const contextPath = join(contextDir, filename);
    await writeJson(contextPath, context);
    return { contextPath, outputPath };
  }

  /**
   * Assemble and validate a strongly typed scenario context in memory.
   */
  assembleContext<A extends AgentName>(
    agent: A,
    phase: PhaseId,
    taskId?: string,
    payload?: Record<string, unknown>,
  ): { context: TypedAgentContextByName[A]; outputPath: string } {
    const scenario = AGENT_REGISTRY[agent];
    if (!scenario) {
      throw new Error(`Unknown scenario for context construction: ${String(agent)}`);
    }

    const { inputFiles, outputPath, agentPayload } = scenario.buildContext({
      taskId,
      payload,
      helpers: this.helpers,
    });

    const mergedPayload = payload || agentPayload
      ? { ...(payload ?? {}), ...(agentPayload ?? {}) }
      : undefined;

    const responseOnly = scenario.artifactPolicy === 'structured-only' && !scenario.capabilities.includes('write');
    const rawContext = {
      agent,
      projectName: this.config.projectName,
      phase,
      ...(taskId !== undefined ? { taskId } : {}),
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
      ...(this.config.guidance?.length ? { guidance: this.config.guidance } : {}),
      ...(this.config.policy ? { policy: resolveMigrationPolicy(this.config) } : {}),
      ...(this.config.source.buildProfiles?.length ? { buildProfiles: this.config.source.buildProfiles } : {}),
      ...(this.config.source.nonCodeAssets?.length ? { nonCodeAssets: this.config.source.nonCodeAssets } : {}),
      inputFiles: Array.from(new Set(inputFiles)),
      ...(!responseOnly ? { outputPath } : {}),
      ...(mergedPayload !== undefined ? { payload: mergedPayload } : {}),
    };

    const validated = scenario.contextSchema.parse(rawContext) as TypedAgentContextByName[A];
    return { context: validated, outputPath };
  }
}
