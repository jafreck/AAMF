/**
 * @module agents/scenarios/finalization-scenarios
 *
 * Self-contained scenario definitions for Phases 5 and 6:
 * `final-parity-checker`, `e2e-test-crafter`, and `documentation-writer`.
 */

import { join } from 'node:path';
import { z } from 'zod';
import { AamfOutputBase } from '../agent-output-schemas.js';
import {
  LooseObjectSchema,
  PathArraySchema,
  capabilities,
  defineScenario,
} from './common.js';

export const FinalParityCoverageEntrySchema = z.object({
  scopeId: z.string().min(1),
  target: z.string().min(1).optional(),
  status: z.enum(['passed', 'failed', 'not-checked']),
  evidence: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
});

export type FinalParityCoverageEntry = z.infer<typeof FinalParityCoverageEntrySchema>;

export const FinalParityCheckerSchema = AamfOutputBase.extend({
  fixes: z.array(z.object({
    id: z.string().min(1).optional(),
    severity: z.enum(['critical', 'major', 'minor']).default('major'),
    confidence: z.enum(['high', 'medium', 'low']).optional(),
    description: z.string().min(1),
    details: z.string(),
    sourceFile: z.string().min(1),
    targetFile: z.string().min(1),
    targetFiles: z.array(z.string().min(1)).optional(),
    sourceLocation: z.string(),
    targetLocation: z.string().optional(),
  })).default([]),
  coverage: z.array(FinalParityCoverageEntrySchema).default([]),
});

export const E2eSuiteBriefSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  purpose: z.string().default(''),
  targetFiles: z.array(z.string().min(1)).default([]),
  kbReferences: z.array(z.string().min(1)).default([]),
  framework: z.string().default(''),
  outputLocation: z.string().default(''),
  scenarios: z.array(z.string().min(1)).default([]),
});

export const E2eTestCrafterSchema = AamfOutputBase.extend({
  outputFiles: z.array(z.string().min(1)).max(0).default([]),
  suites: z.array(E2eSuiteBriefSchema).default([]),
});

export const DocumentationWriterSchema = AamfOutputBase;

export const finalParityCheckerScenario = defineScenario({
  name: 'final-parity-checker',
  description: 'Performs a comprehensive post-migration audit to ensure the entire migrated codebase is complete with no gaps, stubs, or behavioral differences.',
  payloadSchema: z.object({
    scope: z.object({
      scopeId: z.string().min(1).optional(),
      kind: z.enum(['whole-repo', 'unit', 'shard', 'workspace']).optional(),
      unitId: z.string().min(1).optional(),
      unitName: z.string().min(1).optional(),
      targetPath: z.string().min(1).optional(),
      sourceFiles: PathArraySchema.optional(),
      targetFiles: PathArraySchema.optional(),
      lineRanges: z.array(z.object({
        sourceFile: z.string().min(1),
        start: z.number().int().min(1),
        end: z.number().int().min(1),
        taskId: z.string().min(1).optional(),
      })).optional(),
      rootManifests: PathArraySchema.optional(),
      crossUnitBoundaries: z.array(LooseObjectSchema).optional(),
      exclusions: z.array(z.string()).optional(),
    }).passthrough().optional(),
    priorResolutions: z.array(LooseObjectSchema).optional(),
  }).passthrough(),
  outputSchema: FinalParityCheckerSchema,
  artifactPolicy: 'structured-only',
  readOnly: true,
  phases: [5],
  capabilities: capabilities('read', 'search', 'source-kb', 'target-kb'),
  buildContext: ({ payload, helpers }) => {
    const src = helpers.config.source.path;
    const out = helpers.config.target.outputPath;
    const scope = helpers.isRecord(payload?.scope) ? payload.scope : undefined;
    if (scope) {
      const kind = typeof scope.kind === 'string' ? scope.kind : undefined;
      if (kind === 'whole-repo') {
        return {
          inputFiles: [src, out, ...helpers.getPlanningContextFiles()],
          outputPath: out,
        };
      }
      const scopedSourceFiles = helpers.getStringArray(scope.sourceFiles)
        .filter(file => file.length > 0)
        .map(file => helpers.resolveSourcePath(file));
      const scopedTargetFiles = helpers.getStringArray(scope.targetFiles)
        .filter(file => file.length > 0)
        .map(file => helpers.resolveTargetPath(file));
      const targetPath = typeof scope.targetPath === 'string' && scope.targetPath.length > 0
        ? helpers.resolveTargetPath(scope.targetPath)
        : out;
      const unitId = typeof scope.unitId === 'string' && scope.unitId.length > 0
        ? scope.unitId
        : undefined;

      if (kind === 'workspace') {
        return {
          inputFiles: [
            ...scopedSourceFiles,
            ...scopedTargetFiles,
            out,
            ...helpers.getPlanningContextFiles(),
          ],
          outputPath: out,
        };
      }

      return {
        inputFiles: [
          ...(scopedSourceFiles.length > 0 ? scopedSourceFiles : [src]),
          ...scopedTargetFiles,
          targetPath,
          ...helpers.getPlanningContextFiles(unitId),
        ],
        outputPath: out,
      };
    }
    return {
      inputFiles: [src, out, ...helpers.getPlanningContextFiles()],
      outputPath: out,
    };
  },
});

export const e2eTestCrafterScenario = defineScenario({
  name: 'e2e-test-crafter',
  description: 'Produces a validated end-to-end suite plan for the fully migrated codebase.',
  payloadSchema: z.object({
    planOnly: z.boolean().optional(),
    testCommand: z.string().optional(),
  }).passthrough(),
  outputSchema: E2eTestCrafterSchema,
  artifactPolicy: 'structured-only',
  readOnly: true,
  phases: [6],
  capabilities: capabilities('read', 'search', 'source-kb', 'target-kb'),
  buildContext: ({ helpers }) => {
    const kbDir = helpers.paths.knowledgeBaseDir;
    const testCommand = helpers.config.target.testCommand;
    return {
      inputFiles: [
        join(kbDir, 'architecture.md'),
        join(kbDir, 'integrations.md'),
        join(kbDir, 'index.md'),
      ],
      outputPath: join(helpers.config.target.outputPath, 'e2e'),
      ...(testCommand ? { agentPayload: { testCommand } } : {}),
    };
  },
});

export const documentationWriterScenario = defineScenario({
  name: 'documentation-writer',
  description: 'Produces comprehensive documentation for the migrated codebase including architecture guides, API docs, and migration notes.',
  payloadSchema: z.object({ documentationPaths: PathArraySchema.optional() }).passthrough(),
  outputSchema: DocumentationWriterSchema,
  artifactPolicy: 'required',
  phases: [6],
  capabilities: capabilities('read', 'search', 'write', 'source-kb', 'target-kb'),
  buildContext: ({ helpers }) => ({
    inputFiles: [helpers.paths.knowledgeBaseDir, ...helpers.getPlanningContextFiles()],
    outputPath: join(helpers.config.target.outputPath, 'docs'),
  }),
});
