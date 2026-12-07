/**
 * @module agents/scenarios/migration-scenarios
 *
 * Self-contained scenario definitions for Phase 4 iterative migration
 * (and shared remediation/testing roles): `code-migrator`, `parity-verifier`,
 * `test-writer`, and `parity-failure-resolver`.
 */

import { z } from 'zod';
import { AamfOutputBase } from '../agent-output-schemas.js';
import {
  InlineContextSectionSchema,
  LooseObjectSchema,
  OwnershipBlockerSchema,
  PathArraySchema,
  RemediationContextSchema,
  TaskScopeSchema,
  capabilities,
  defineScenario,
} from './common.js';

export const CodeMigratorSchema = AamfOutputBase.extend({
  ownershipBlocker: OwnershipBlockerSchema.optional(),
}).refine(data => !data.ownershipBlocker || data.status === 'needs-review', {
  message: 'A task with an ownership blocker must report needs-review',
});

export const ParityVerifierSchema = AamfOutputBase.extend({
  ownershipBlocker: OwnershipBlockerSchema.optional(),
  parity: z.enum(['pass', 'partial', 'fail']),
  issues: z.array(z.object({
    severity: z.enum(['critical', 'major', 'minor']),
    description: z.string(),
    details: z.string(),
    sourceLocation: z.string(),
    targetLocation: z.string().optional(),
    suggestedFix: z.string().optional(),
  })).default([]),
}).refine(data => !data.ownershipBlocker || (data.parity !== 'pass' && data.issues.some(i => i.severity !== 'minor')), {
  message: 'An ownership blocker requires a blocking parity finding',
});

export const TestWriterSchema = AamfOutputBase;

export const ParityFailureResolverSchema = AamfOutputBase.extend({
  failureType: z.enum(['parity', 'build', 'test', 'blocked', 'lint']).optional()
    .describe('Category of failure resolved during this attempt.'),
  strategyApplied: z.string().optional()
    .describe('Concise description of the recovery strategy applied.'),
  attempts: z.number().int().min(1).optional()
    .describe('Recovery attempt number (>= 1).'),
  scopeReduced: z.boolean().optional()
    .describe('Set to true only when remaining parity issues are out-of-scope or idiomatic target equivalents.'),
});

export const codeMigratorScenario = defineScenario({
  name: 'code-migrator',
  description: 'Migrates source code from legacy to target platform according to a specific task in the migration plan.',
  payloadSchema: z.object({
    taskId: z.string().min(1),
    sourceFiles: PathArraySchema,
    targetFiles: PathArraySchema,
    readOnlyContextFiles: PathArraySchema.optional(),
    taskScope: TaskScopeSchema.optional(),
    remediationContext: RemediationContextSchema.optional(),
    kbEntry: z.string().optional(),
    taskPlanSlice: z.string().optional(),
    inlineContextSections: z.array(InlineContextSectionSchema).optional(),
  }).passthrough(),
  outputSchema: CodeMigratorSchema,
  artifactPolicy: 'required',
  requireTaskId: true,
  phases: [4, 5],
  capabilities: capabilities('read', 'search', 'write', 'execute', 'source-kb', 'target-kb'),
  buildContext: ({ taskId, payload, helpers }) => {
    const { sourceFiles, targetFiles, readOnlyContextFiles, inputFiles } = helpers.extractPhase4TaskInputs(payload, {
      includeTaskPlanSlice: true,
      includeStrategy: true,
      includeAdjudication: true,
      includeContracts: true,
      includeKbIndex: true,
      includeKbPatterns: true,
    });
    const taskScope = helpers.getTaskScope(payload);
    const remediationContext = helpers.getRemediationContext(payload);
    return {
      inputFiles,
      outputPath: helpers.config.target.outputPath,
      agentPayload: {
        taskId,
        sourceFiles,
        targetFiles,
        ...(readOnlyContextFiles.length > 0 ? { readOnlyContextFiles } : {}),
        ...(taskScope ? { taskScope } : {}),
        remediationContext,
      },
    };
  },
});

export const parityVerifierScenario = defineScenario({
  name: 'parity-verifier',
  description: 'Verifies behavioral parity between original source code and migrated target code.',
  payloadSchema: z.object({
    taskId: z.string().min(1),
    sourceFiles: PathArraySchema,
    targetFiles: PathArraySchema,
    readOnlyContextFiles: PathArraySchema.optional(),
    taskScope: TaskScopeSchema.optional(),
    taskPlanSlice: z.string().optional(),
    priorIssues: z.array(LooseObjectSchema).optional(),
    priorAttempts: z.array(LooseObjectSchema).optional(),
    lastResolution: LooseObjectSchema.optional(),
    modifiedFiles: PathArraySchema.optional(),
    inlineContextSections: z.array(InlineContextSectionSchema).optional(),
  }).passthrough(),
  outputSchema: ParityVerifierSchema,
  artifactPolicy: 'structured-only',
  requireTaskId: true,
  readOnly: true,
  phases: [4],
  capabilities: capabilities('read', 'search', 'execute', 'source-kb', 'target-kb'),
  buildContext: ({ taskId, payload, helpers }) => {
    const priorIssues = Array.isArray(payload?.priorIssues) ? payload.priorIssues : undefined;
    const priorAttempts = Array.isArray(payload?.priorAttempts) ? payload.priorAttempts : undefined;
    const lastResolution = payload?.lastResolution && typeof payload.lastResolution === 'object' && !Array.isArray(payload.lastResolution)
      ? payload.lastResolution as Record<string, unknown>
      : undefined;
    const isRecheck = Boolean(
      (priorIssues && priorIssues.length > 0)
      || (priorAttempts && priorAttempts.length > 0)
      || (lastResolution && Object.keys(lastResolution).length > 0),
    );
    const { sourceFiles, targetFiles, readOnlyContextFiles, inputFiles } = helpers.extractPhase4TaskInputs(payload, {
      includeTaskPlanSlice: true,
      includeStrategy: !isRecheck,
      includeAdjudication: !isRecheck,
      includeContracts: true,
      includeKbIndex: false,
      includeKbPatterns: !isRecheck,
    });
    const taskScope = helpers.getTaskScope(payload);
    const modifiedFiles = helpers.getStringArray(payload?.modifiedFiles);
    return {
      inputFiles,
      outputPath: helpers.config.target.outputPath,
      agentPayload: {
        taskId,
        sourceFiles,
        targetFiles,
        ...(readOnlyContextFiles.length > 0 ? { readOnlyContextFiles } : {}),
        ...(taskScope ? { taskScope } : {}),
        ...(priorIssues && priorIssues.length > 0 ? { priorIssues } : {}),
        ...(priorAttempts && priorAttempts.length > 0 ? { priorAttempts } : {}),
        ...(lastResolution && Object.keys(lastResolution).length > 0 ? { lastResolution } : {}),
        ...(modifiedFiles.length > 0 ? { modifiedFiles } : {}),
      },
    };
  },
});

export const testWriterScenario = defineScenario({
  name: 'test-writer',
  description: 'Writes unit and integration tests for changes made by the code-migrator.',
  payloadSchema: z.object({
    taskId: z.string().min(1),
    sourceFiles: PathArraySchema.optional(),
    targetFiles: PathArraySchema.optional(),
    readOnlyContextFiles: PathArraySchema.optional(),
    testType: z.enum(['unit', 'e2e']),
    e2eSuiteBrief: LooseObjectSchema.optional(),
    testCommand: z.string().optional(),
    taskScope: TaskScopeSchema.optional(),
    inlineContextSections: z.array(InlineContextSectionSchema).optional(),
  }).passthrough(),
  outputSchema: TestWriterSchema,
  artifactPolicy: 'structured-only',
  requireTaskId: true,
  phases: [4, 6],
  capabilities: capabilities('read', 'search', 'write', 'execute', 'target-kb'),
  buildContext: ({ taskId, payload, helpers }) => {
    const out = helpers.config.target.outputPath;
    if (helpers.isRecord(payload?.e2eSuiteBrief)) {
      const brief = payload.e2eSuiteBrief;
      const targetFiles = Array.isArray(brief.targetFiles) ? (brief.targetFiles as string[]) : [];
      const kbRefs = Array.isArray(brief.kbReferences) ? (brief.kbReferences as string[]) : [];
      const outputPath = brief.outputLocation && typeof brief.outputLocation === 'string'
        ? helpers.resolveInsideTarget(brief.outputLocation)
        : out;
      const effectiveTestCommand =
        typeof payload?.testCommand === 'string' && payload.testCommand.length > 0
          ? payload.testCommand
          : helpers.config.target.testCommand;
      return {
        inputFiles: [...targetFiles, ...kbRefs],
        outputPath,
        agentPayload: {
          taskId,
          testType: 'e2e',
          e2eSuiteBrief: brief,
          ...(effectiveTestCommand ? { testCommand: effectiveTestCommand } : {}),
        },
      };
    }
    const { sourceFiles, targetFiles, readOnlyContextFiles, inputFiles } = helpers.extractPhase4TaskInputs(payload, {
      includeTaskPlanSlice: false,
      includeStrategy: false,
      includeAdjudication: false,
      includeContracts: true,
      includeKbIndex: false,
      includeKbPatterns: false,
    });
    const taskScope = helpers.getTaskScope(payload);
    const parityReport = typeof payload?.parityReport === 'string' && payload.parityReport.length > 0
      ? [payload.parityReport]
      : [];
    const effectiveTestCommand =
      typeof payload?.testCommand === 'string' && payload.testCommand.length > 0
        ? payload.testCommand
        : helpers.config.target.testCommand;
    return {
      inputFiles: Array.from(new Set([
        ...sourceFiles,
        ...targetFiles,
        ...readOnlyContextFiles,
        ...parityReport,
        ...inputFiles,
      ])),
      outputPath: out,
      agentPayload: {
        taskId,
        sourceFiles,
        targetFiles,
        ...(readOnlyContextFiles.length > 0 ? { readOnlyContextFiles } : {}),
        testType: payload?.testType ?? 'unit',
        e2eSuiteBrief: undefined,
        ...(effectiveTestCommand ? { testCommand: effectiveTestCommand } : {}),
        ...(taskScope ? { taskScope } : {}),
      },
    };
  },
});

export const parityFailureResolverScenario = defineScenario({
  name: 'parity-failure-resolver',
  description: 'Diagnoses migration failures, evaluates competing fix strategies, and selects/executes the best recovery path.',
  payloadSchema: z.object({
    taskId: z.string().min(1),
    sourceFiles: PathArraySchema,
    targetFiles: PathArraySchema,
    readOnlyContextFiles: PathArraySchema.optional(),
    failureType: z.string().optional(),
    failureReport: z.string().optional(),
    attemptNumber: z.number().int().min(1),
    taskScope: TaskScopeSchema.optional(),
    remediationContext: RemediationContextSchema.optional(),
    inlineContextSections: z.array(InlineContextSectionSchema).optional(),
  }).passthrough(),
  outputSchema: ParityFailureResolverSchema,
  artifactPolicy: 'structured-only',
  requireTaskId: true,
  phases: [4, 5, 6, 7],
  capabilities: capabilities('read', 'search', 'write', 'execute', 'source-kb', 'target-kb'),
  buildContext: ({ taskId, payload, helpers }) => {
    const { sourceFiles, targetFiles, readOnlyContextFiles, inputFiles } = helpers.extractPhase4TaskInputs(payload, {
      includeTaskPlanSlice: false,
      includeStrategy: true,
      includeAdjudication: true,
      includeContracts: true,
      includeKbIndex: false,
      includeKbPatterns: true,
    });
    const taskScope = helpers.getTaskScope(payload);
    const remediationContext = helpers.getRemediationContext(payload);
    return {
      inputFiles,
      outputPath: helpers.config.target.outputPath,
      agentPayload: {
        taskId,
        sourceFiles,
        targetFiles,
        ...(readOnlyContextFiles.length > 0 ? { readOnlyContextFiles } : {}),
        failureType: payload?.failureType,
        failureReport: payload?.failureReport,
        attemptNumber: payload?.attemptNumber ?? 1,
        ...(taskScope ? { taskScope } : {}),
        remediationContext,
      },
    };
  },
});
