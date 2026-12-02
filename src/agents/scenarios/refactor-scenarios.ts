/**
 * @module agents/scenarios/refactor-scenarios
 *
 * Self-contained scenario definitions for Phase 7 idiomatic refactoring:
 * `idiomatic-reviewer`, `idiomatic-planner`, and `idiomatic-refactorer`.
 */

import { z } from 'zod';
import { AamfOutputBase } from '../agent-output-schemas.js';
import {
  LooseObjectSchema,
  PathArraySchema,
  StringArraySchema,
  capabilities,
  defineScenario,
} from './common.js';

export const IdiomaticReviewerSchema = AamfOutputBase.extend({
  issues: z.array(z.object({
    file: z.string().min(1),
    location: z.string(),
    category: z.string().optional(),
    issue: z.string().min(1),
    suggestion: z.string().min(1),
    details: z.string(),
    relatedFiles: z.array(z.string()).optional(),
  })).default([]),
});

export const IdiomaticPlannerSchema = AamfOutputBase.extend({
  tasks: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string(),
    files: z.array(z.string().min(1)),
    issues: z.array(z.object({
      file: z.string().min(1),
      location: z.string(),
      issue: z.string().min(1),
      suggestion: z.string().min(1),
    })),
    dependencies: z.array(z.string()).default([]),
  })).default([]),
});

export const IdiomaticRefactorerSchema = AamfOutputBase;

export const idiomaticReviewerScenario = defineScenario({
  name: 'idiomatic-reviewer',
  description: 'Reviews the migrated codebase for idiomatic patterns in the target language, producing a report of issues and suggestions.',
  payloadSchema: z.object({
    scope: z.object({
      unitId: z.string().optional(),
      unitName: z.string().optional(),
      targetPath: z.string().optional(),
    }).passthrough().optional(),
  }).passthrough(),
  outputSchema: IdiomaticReviewerSchema,
  artifactPolicy: 'structured-only',
  requireTaskId: true,
  readOnly: true,
  phases: [7],
  capabilities: capabilities('read', 'search', 'target-kb'),
  buildContext: ({ payload, helpers }) => {
    const out = helpers.config.target.outputPath;
    const scope = helpers.isRecord(payload?.scope) ? payload.scope : undefined;
    const targetPath = typeof scope?.targetPath === 'string' ? scope.targetPath : undefined;
    return {
      inputFiles: [targetPath ? helpers.resolveTargetPath(targetPath) : out],
      outputPath: out,
    };
  },
});

export const idiomaticPlannerScenario = defineScenario({
  name: 'idiomatic-planner',
  description: 'Analyzes holistic idiomatic review findings and constructs a dependency-ordered task graph for refactoring.',
  payloadSchema: z.object({
    reviewFindings: z.object({ issues: z.array(LooseObjectSchema) }).passthrough(),
  }).passthrough(),
  outputSchema: IdiomaticPlannerSchema,
  artifactPolicy: 'structured-only',
  readOnly: true,
  phases: [7],
  capabilities: capabilities('read', 'search', 'target-kb'),
  buildContext: ({ helpers }) => ({
    inputFiles: [helpers.paths.artifactsPlanningDir],
    outputPath: helpers.paths.artifactsPlanningDir,
  }),
});

export const idiomaticRefactorerScenario = defineScenario({
  name: 'idiomatic-refactorer',
  description: 'Applies idiomatic improvements from a refactoring task to one or more files in the migrated codebase.',
  payloadSchema: z.object({
    task: z.object({
      id: z.string().optional(),
      name: z.string().optional(),
      description: z.string().optional(),
      files: PathArraySchema,
      issues: z.array(LooseObjectSchema).optional(),
      dependencies: StringArraySchema.optional(),
    }).passthrough(),
  }).passthrough(),
  outputSchema: IdiomaticRefactorerSchema,
  artifactPolicy: 'required',
  requireTaskId: true,
  phases: [7],
  capabilities: capabilities('read', 'search', 'write', 'target-kb'),
  buildContext: ({ payload, helpers }) => {
    const task = helpers.isRecord(payload?.task) ? payload.task : undefined;
    const files = helpers.getStringArray(task?.files).map(file => helpers.resolveTargetPath(file));
    return {
      inputFiles: files,
      outputPath: helpers.config.target.outputPath,
      agentPayload: task ? { task } : {},
    };
  },
});
