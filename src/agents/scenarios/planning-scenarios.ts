/**
 * @module agents/scenarios/planning-scenarios
 *
 * Self-contained scenario definitions for Phases 2 and 3:
 * `knowledge-builder`, `migration-planner`, and `adjudicator`.
 */

import { join } from 'node:path';
import { z } from 'zod';
import { AamfOutputBase } from '../agent-output-schemas.js';
import {
  ExecutionStrategySchema,
  LooseObjectSchema,
  PathArraySchema,
  StringArraySchema,
  capabilities,
  defineScenario,
} from './common.js';

export const KnowledgeBuilderSchema = AamfOutputBase;
export const MigrationPlannerSchema = AamfOutputBase;

export const AdjudicatorDecisionSchema = z.object({
  selectedOption: z.string().trim().min(1),
  rationale: z.string().trim().min(1),
  tradeOffs: z.array(z.string().trim().min(1)).default([]),
  risks: z.array(z.object({
    description: z.string().trim().min(1),
    mitigation: z.string().trim().min(1),
  })).default([]),
});

export const AdjudicatorSchema = AamfOutputBase.extend({
  outputFiles: z.array(z.string().min(1)).max(0).default([]),
  decision: AdjudicatorDecisionSchema.optional().describe('Required when status is completed. AAMF persists this decision; do not write files.'),
}).refine(result => result.status !== 'completed' || result.decision !== undefined, {
  message: 'Completed adjudication requires a decision',
  path: ['decision'],
});

export const knowledgeBuilderScenario = defineScenario({
  name: 'knowledge-builder',
  description: 'Investigates a legacy codebase and builds a structured knowledge base documenting its architecture, patterns, and behaviors.',
  payloadSchema: z.object({
    dependencySummaryPath: z.string().min(1),
    moduleGroups: z.array(LooseObjectSchema).optional(),
    chunkScope: z.object({
      chunkId: z.string().min(1),
      moduleIds: StringArraySchema,
      files: StringArraySchema,
      crossChunkDependencies: z.array(z.object({
        moduleId: z.string().min(1),
        dependsOn: z.array(z.object({
          moduleId: z.string().min(1),
          chunkId: z.string().min(1),
        })),
      })).optional(),
    }).passthrough().optional(),
    synthesisOnly: z.boolean().optional(),
    moduleDocs: StringArraySchema.optional(),
  }).passthrough(),
  outputSchema: KnowledgeBuilderSchema,
  artifactPolicy: 'required',
  phases: [2],
  capabilities: capabilities('read', 'search', 'write', 'source-kb'),
  buildContext: ({ payload, helpers }) => {
    const kbDir = helpers.paths.knowledgeBaseDir;
    const chunkScope = helpers.isRecord(payload?.chunkScope) ? payload.chunkScope : undefined;
    const chunkFiles = helpers.getStringArray(chunkScope?.files).filter(file => file.length > 0);
    if (payload?.synthesisOnly === true) {
      const moduleDocs = helpers.getStringArray(payload?.moduleDocs).filter(file => file.length > 0);
      return {
        inputFiles: [...moduleDocs, helpers.paths.dependencySummaryFile],
        outputPath: kbDir,
        agentPayload: { dependencySummaryPath: helpers.paths.dependencySummaryFile },
      };
    }
    if (chunkFiles.length > 0) {
      return {
        inputFiles: [
          ...chunkFiles.map(file => helpers.resolveSourcePath(file)),
          helpers.paths.dependencySummaryFile,
        ],
        outputPath: kbDir,
        agentPayload: { dependencySummaryPath: helpers.paths.dependencySummaryFile },
      };
    }
    return {
      inputFiles: [helpers.config.source.path],
      outputPath: kbDir,
      agentPayload: { dependencySummaryPath: helpers.paths.dependencySummaryFile },
    };
  },
});

export const migrationPlannerScenario = defineScenario({
  name: 'migration-planner',
  description: 'Creates a detailed, ordered migration plan by analyzing the knowledge base and producing task breakdowns for code migration.',
  payloadSchema: z.object({
    executionStrategy: ExecutionStrategySchema,
    dependencySummaryPath: z.string().min(1),
    analysisFiles: PathArraySchema.optional(),
  }).passthrough(),
  outputSchema: MigrationPlannerSchema,
  artifactPolicy: 'required',
  phases: [3],
  capabilities: capabilities('read', 'search', 'write', 'source-kb'),
  buildContext: ({ helpers }) => ({
    inputFiles: [join(helpers.paths.knowledgeBaseDir, 'index.md'), helpers.paths.dependencySummaryFile],
    outputPath: join(helpers.progressDir, 'artifacts', 'planning'),
    agentPayload: {
      executionStrategy: helpers.buildExecutionStrategy(),
      dependencySummaryPath: helpers.paths.dependencySummaryFile,
    },
  }),
});

export const adjudicatorScenario = defineScenario({
  name: 'adjudicator',
  description: 'Evaluates competing implementation plans or design decisions and selects the best option.',
  payloadSchema: z.object({
    competingStrategiesFile: z.string().optional(),
    decisionType: z.string().min(1),
    options: LooseObjectSchema.optional(),
  }).passthrough(),
  outputSchema: AdjudicatorSchema,
  artifactPolicy: 'structured-only',
  readOnly: true,
  phases: [3],
  capabilities: capabilities('read', 'search', 'source-kb'),
  buildContext: ({ payload, helpers }) => ({
    inputFiles: typeof payload?.competingStrategiesFile === 'string' && payload.competingStrategiesFile.length > 0
      ? [payload.competingStrategiesFile]
      : [],
    outputPath: helpers.paths.adjudicationResultFile,
    agentPayload: { decisionType: payload?.decisionType ?? 'migration-strategy' },
  }),
});
