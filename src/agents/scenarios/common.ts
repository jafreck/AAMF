/**
 * @module agents/scenarios/common
 *
 * Shared schema primitives, context-construction helpers, and the
 * `defineScenario()` builder that derives each scenario's exact context
 * schema and JSON output schema from a single self-contained definition.
 */

import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import {
  ApiCompatibilitySchema,
  FfiPolicySchema,
  MigrationStyleSchema,
  SourceBuildProfileSchema,
  SourceNonCodeAssetSchema,
  WaiverPolicySchema,
  type MigrationConfig,
} from '../../config/schema.js';
import type { RuntimePaths } from '../../core/runtime-paths.js';
import { isPathInsideRoot } from '../../util/fs.js';

// ─── Shared Domain Types (kept minimal & independent of scenario names) ──────

export type ScenarioCapability =
  | 'read'
  | 'search'
  | 'write'
  | 'execute'
  | 'source-kb'
  | 'target-kb';

export type JsonSchema = Record<string, unknown>;

export type ArtifactPolicy = 'required' | 'structured-only';

// ─── Shared Zod Primitives ───────────────────────────────────────────────────

export const PathArraySchema = z.array(z.string().min(1));
export const StringArraySchema = z.array(z.string());
export const LooseObjectSchema = z.object({}).passthrough();

export const OwnershipBlockerSchema = z.object({
  entryPoint: z.string().trim().min(1),
  reason: z.string().trim().min(1),
  facadeFile: z.string().trim().min(1).describe('One facade declared read-only for this task.'),
  relatedFiles: PathArraySchema.optional().describe('Only directly affected, already migrated same-unit implementation files.'),
});
export type OwnershipBlocker = z.infer<typeof OwnershipBlockerSchema>;

export const InlineContextSectionSchema = z.object({
  title: z.string().min(1),
  content: z.string(),
});

export type InlineContextSection = z.infer<typeof InlineContextSectionSchema>;

export const BuildProfileSymbolMatchSchema = z.object({
  name: z.string().min(1),
  kind: z.string().min(1),
  file: z.string().min(1),
  startLine: z.number().int(),
  endLine: z.number().int(),
  profiles: z.array(z.string().min(1)),
  defines: z.array(z.string().min(1)),
});

export const BuildProfileHintsSchema = z.object({
  matches: z.array(BuildProfileSymbolMatchSchema),
  totalMatches: z.number().int().min(0),
  truncated: z.boolean(),
});

export const TaskScopeSchema = z.object({
  description: z.string().optional(),
  acceptanceCriteria: StringArraySchema.optional(),
  parityChecks: StringArraySchema.optional(),
  lineRange: z.object({ start: z.number().int(), end: z.number().int() }).optional(),
  symbols: z.array(LooseObjectSchema).optional(),
  compilationUnit: z.string().min(1).optional(),
  unitContext: z.object({
    unitId: z.string().min(1),
    targetPath: z.string().min(1),
    upstreamUnits: z.array(z.string().min(1)),
    sameFileTasks: z.array(z.object({
      taskId: z.string().min(1),
      status: z.enum(['completed', 'pending']),
      symbolsPreview: z.array(z.string().min(1)),
    })),
  }).optional(),
  buildProfileHints: BuildProfileHintsSchema.optional(),
}).passthrough();

export const RemediationContextSchema = z.object({
  failureKind: z.string(),
  failureTarget: z.object({
    wave: z.number().int().optional(),
    taskId: z.string().optional(),
    check: z.string().optional(),
  }).passthrough(),
  artifactPaths: StringArraySchema,
  expectedSuccessCondition: z.string(),
  adjudicationReportPath: z.string().optional(),
  resolverNotes: z.string().optional(),
  parityIssues: z.array(LooseObjectSchema).optional(),
  priorAttempts: z.array(LooseObjectSchema).optional(),
}).passthrough();

export const ExecutionStrategySchema = z.object({
  executionMode: z.enum(['per-task', 'sync-epoch']),
  maxParallelAgents: z.number().int().min(1),
  epochControl: z.object({
    levelsPerSync: z.number().int().min(1),
    testEveryNEpochs: z.number().int().min(1),
    preferCompilationUnitClosure: z.boolean(),
    maxConvergenceIterations: z.number().int().min(0),
  }),
  maxRetriesPerTask: z.number().int().min(1),
  buildCommand: z.string().optional(),
  testCommand: z.string().optional(),
  formatCommand: z.string().optional(),
  lintCommand: z.string().optional(),
  requiresNonOverlappingTargets: z.literal(true),
});

export type ExecutionStrategy = z.infer<typeof ExecutionStrategySchema>;

export const ResolvedMigrationPolicyContextSchema = z.object({
  style: MigrationStyleSchema,
  ffi: FfiPolicySchema,
  apiCompatibility: ApiCompatibilitySchema,
  waivers: WaiverPolicySchema,
  prohibitedDependencies: z.array(z.string().min(1)).default([]),
  allowedDependencies: z.array(z.string().min(1)).optional(),
  nonFunctionalRequirements: z.array(z.string().min(1)).default([]),
});

export const AgentContextBaseSchema = z.object({
  agent: z.string().min(1),
  projectName: z.string().min(1),
  phase: z.number().int().min(0).max(8),
  taskId: z.string().min(1).optional(),
  config: z.object({
    source: z.object({ path: z.string().min(1), language: z.string().min(1) }),
    target: z.object({
      language: z.string().min(1),
      framework: z.string().optional(),
      outputPath: z.string().min(1),
    }),
  }),
  inputFiles: PathArraySchema,
  outputPath: z.string().min(1),
  guidance: z.array(z.string().min(1)).optional(),
  policy: ResolvedMigrationPolicyContextSchema.optional(),
  buildProfiles: z.array(SourceBuildProfileSchema).optional(),
  nonCodeAssets: z.array(SourceNonCodeAssetSchema).optional(),
  inlineContextSections: z.array(InlineContextSectionSchema).optional(),
});

// ─── Shared Context-Construction Helpers ─────────────────────────────────────

export interface Phase4TaskInputOptions {
  includeTaskPlanSlice?: boolean;
  includeStrategy?: boolean;
  includeAdjudication?: boolean;
  includeContracts?: boolean;
  includeKbIndex?: boolean;
  includeKbPatterns?: boolean;
}

export interface ScenarioContextParts {
  inputFiles: string[];
  outputPath: string;
  agentPayload?: Record<string, unknown>;
}

export interface ScenarioContextHelpers {
  readonly config: MigrationConfig;
  readonly progressDir: string;
  readonly paths: RuntimePaths;
  isRecord(value: unknown): value is Record<string, unknown>;
  getStringArray(value: unknown): string[];
  resolveSourcePath(path: string): string;
  resolveTargetPath(path: string): string;
  resolveInsideTarget(path: string): string;
  getRemediationContext(payload?: Record<string, unknown>): Record<string, unknown> | undefined;
  getTaskScope(payload?: Record<string, unknown>): Record<string, unknown> | undefined;
  getPlanningContextFiles(compilationUnit?: string): string[];
  extractPhase4TaskInputs(
    payload: Record<string, unknown> | undefined,
    options?: boolean | Phase4TaskInputOptions,
  ): { sourceFiles: string[]; targetFiles: string[]; readOnlyContextFiles: string[]; inputFiles: string[] };
  buildExecutionStrategy(): ExecutionStrategy;
}

export interface ScenarioContextBuildInput {
  readonly taskId?: string;
  readonly payload?: Record<string, unknown>;
  readonly helpers: ScenarioContextHelpers;
}

export function sanitizeContractSliceFilename(unitId: string): string {
  const cleaned = unitId
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+/, '_');
  return cleaned.length > 0 ? cleaned : '_unit';
}

export function resolveUnitContractSlicePath(
  artifactsPlanningDir: string,
  unitId: string,
): string | undefined {
  const trimmed = unitId.trim();
  if (trimmed.length === 0) return undefined;
  const contractsDir = resolve(artifactsPlanningDir, 'contracts');
  const candidate = resolve(contractsDir, `${sanitizeContractSliceFilename(trimmed)}.md`);
  return isPathInsideRoot(contractsDir, candidate) ? candidate : undefined;
}

export function createScenarioContextHelpers(
  config: MigrationConfig,
  progressDir: string,
  paths: RuntimePaths,
): ScenarioContextHelpers {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

  const getStringArray = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

  const resolveSourcePath = (path: string): string =>
    isAbsolute(path) ? path : join(config.source.path, path);

  const resolveTargetPath = (path: string): string =>
    isAbsolute(path) ? path : join(config.target.outputPath, path);

  const resolveInsideTarget = (path: string): string => {
    const targetRoot = resolve(config.target.outputPath);
    const outputPath = resolve(targetRoot, path);
    if (!isPathInsideRoot(targetRoot, outputPath)) {
      throw new Error(`E2E suite outputLocation escapes target.outputPath: ${path}`);
    }
    return outputPath;
  };

  const getRemediationContext = (payload?: Record<string, unknown>): Record<string, unknown> | undefined => {
    const nestedRemediation = payload?.remediationContext ?? payload?.remediation;
    if (isRecord(nestedRemediation)) {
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
  };

  const getTaskScope = (payload?: Record<string, unknown>): Record<string, unknown> | undefined =>
    isRecord(payload?.taskScope) ? (payload!.taskScope as Record<string, unknown>) : undefined;

  const getPlanningContextFiles = (
    compilationUnit?: string,
    opts?: { includeStrategy?: boolean; includeAdjudication?: boolean; includeContracts?: boolean },
  ): string[] => {
    const includeStrategy = opts?.includeStrategy ?? true;
    const includeAdjudication = opts?.includeAdjudication ?? true;
    const includeContracts = opts?.includeContracts ?? true;
    const unitContractSlice = compilationUnit
      ? resolveUnitContractSlicePath(paths.artifactsPlanningDir, compilationUnit)
      : undefined;
    const contractFile = unitContractSlice && existsSync(unitContractSlice)
      ? unitContractSlice
      : join(paths.artifactsPlanningDir, 'interface-contracts.md');
    const candidates: string[] = [];
    if (includeStrategy) candidates.push(paths.strategyFile);
    if (includeAdjudication) candidates.push(paths.adjudicationResultFile);
    if (includeContracts) candidates.push(contractFile);
    const files: string[] = [];
    for (const candidate of candidates) {
      if (existsSync(candidate) && !files.includes(candidate)) files.push(candidate);
    }
    return files;
  };

  const getPhase4ContextFiles = (
    taskPlanSlice?: string,
    compilationUnit?: string,
    opts?: Phase4TaskInputOptions,
  ): string[] => {
    const includeKbIndex = opts?.includeKbIndex ?? true;
    const includeKbPatterns = opts?.includeKbPatterns ?? true;
    const files: string[] = [];
    if (taskPlanSlice) files.push(taskPlanSlice);
    files.push(...getPlanningContextFiles(compilationUnit, {
      includeStrategy: opts?.includeStrategy,
      includeAdjudication: opts?.includeAdjudication,
      includeContracts: opts?.includeContracts,
    }));
    const kbCandidates: string[] = [];
    if (includeKbIndex) kbCandidates.push(join(paths.knowledgeBaseDir, 'index.md'));
    if (includeKbPatterns) kbCandidates.push(join(paths.knowledgeBaseDir, 'patterns.md'));
    for (const candidate of kbCandidates) {
      if (existsSync(candidate)) files.push(candidate);
    }
    return files;
  };

  const extractPhase4TaskInputs = (
    payload: Record<string, unknown> | undefined,
    options: boolean | Phase4TaskInputOptions = false,
  ) => {
    const resolvedOpts: Phase4TaskInputOptions = typeof options === 'boolean'
      ? { includeTaskPlanSlice: options }
      : options;
    const sourceFiles = getStringArray(payload?.sourceFiles);
    const targetFiles = getStringArray(payload?.targetFiles);
    const readOnlyContextFiles = getStringArray(payload?.readOnlyContextFiles)
      .filter(file => !targetFiles.includes(file));
    const taskPlanSlice =
      resolvedOpts.includeTaskPlanSlice && typeof payload?.taskPlanSlice === 'string' && payload.taskPlanSlice.length > 0
        ? payload.taskPlanSlice
        : undefined;
    const taskScope = getTaskScope(payload);
    const compilationUnit = typeof taskScope?.compilationUnit === 'string' && taskScope.compilationUnit.length > 0
      ? taskScope.compilationUnit
      : undefined;
    const inputFiles = Array.from(new Set([
      ...sourceFiles,
      ...targetFiles,
      ...readOnlyContextFiles,
      ...getPhase4ContextFiles(taskPlanSlice, compilationUnit, resolvedOpts),
    ]));
    return {
      sourceFiles,
      targetFiles,
      readOnlyContextFiles,
      inputFiles,
    };
  };

  const buildExecutionStrategy = (): ExecutionStrategy => {
    const mig = config.pipeline.migration;
    const epochControl = mig.epochs;
    return {
      executionMode: mig.mode,
      maxParallelAgents: config.execution.maxParallelAgents,
      epochControl: {
        levelsPerSync: epochControl.levelsPerSync,
        testEveryNEpochs: epochControl.testEveryNEpochs,
        preferCompilationUnitClosure: epochControl.preferCompilationUnitClosure,
        maxConvergenceIterations: epochControl.maxConvergenceIterations,
      },
      maxRetriesPerTask: config.execution.maxRetriesPerTask,
      buildCommand: config.target.buildCommand,
      testCommand: config.target.testCommand,
      formatCommand: config.target.formatCommand,
      lintCommand: config.target.lintCommand,
      requiresNonOverlappingTargets: true,
    };
  };

  return {
    config,
    progressDir,
    paths,
    isRecord,
    getStringArray,
    resolveSourcePath,
    resolveTargetPath,
    resolveInsideTarget,
    getRemediationContext,
    getTaskScope,
    getPlanningContextFiles,
    extractPhase4TaskInputs,
    buildExecutionStrategy,
  };
}

// ─── Self-Contained Scenario Builder ─────────────────────────────────────────

export function capabilities(...values: ScenarioCapability[]): readonly ScenarioCapability[] {
  return Object.freeze(values);
}

type BaseShape = (typeof AgentContextBaseSchema)['shape'];

type BuildContextSchema<
  TName extends string,
  TPayload extends z.ZodTypeAny,
  TRequireTaskId extends boolean,
  TReadOnly extends boolean,
> = z.ZodObject<
  Omit<BaseShape, 'agent' | 'taskId' | 'outputPath'> & {
    agent: z.ZodLiteral<TName>;
    payload: z.ZodOptional<TPayload>;
    taskId: TRequireTaskId extends true ? z.ZodString : z.ZodOptional<z.ZodString>;
    outputPath: TReadOnly extends true ? z.ZodOptional<z.ZodNever> : z.ZodString;
  }
>;

export interface ScenarioDefinition<
  TName extends string = string,
  TPayload extends z.ZodTypeAny = z.ZodTypeAny,
  TOutput extends z.ZodTypeAny = z.ZodTypeAny,
  TRequireTaskId extends boolean = boolean,
  TReadOnly extends boolean = boolean,
> {
  readonly name: TName;
  readonly description: string;
  readonly payloadSchema: TPayload;
  readonly contextSchema: BuildContextSchema<TName, TPayload, TRequireTaskId, TReadOnly>;
  readonly outputSchema: TOutput;
  readonly outputJsonSchema: JsonSchema;
  readonly artifactPolicy: ArtifactPolicy;
  readonly phases: readonly number[];
  readonly capabilities: readonly ScenarioCapability[];
  readonly requireTaskId: TRequireTaskId;
  readonly readOnly: TReadOnly;
  readonly buildContext: (input: ScenarioContextBuildInput) => ScenarioContextParts;
}

export function defineScenario<
  const TName extends string,
  TPayload extends z.ZodTypeAny,
  TOutput extends z.ZodTypeAny,
  const TRequireTaskId extends boolean = false,
  const TReadOnly extends boolean = false,
>(spec: {
  name: TName;
  description: string;
  payloadSchema: TPayload;
  outputSchema: TOutput;
  artifactPolicy: ArtifactPolicy;
  phases: readonly number[];
  capabilities: readonly ScenarioCapability[];
  requireTaskId?: TRequireTaskId;
  readOnly?: TReadOnly;
  buildContext: (input: ScenarioContextBuildInput) => ScenarioContextParts;
}): ScenarioDefinition<TName, TPayload, TOutput, TRequireTaskId, TReadOnly> {
  const requireTaskId = (spec.requireTaskId ?? false) as TRequireTaskId;
  const readOnly = (spec.readOnly ?? false) as TReadOnly;

  let ctxSchema: z.ZodObject<Record<string, z.ZodTypeAny>> = AgentContextBaseSchema.extend({
    agent: z.literal(spec.name),
    payload: spec.payloadSchema.optional(),
  }).strict();

  if (requireTaskId) {
    ctxSchema = ctxSchema.extend({ taskId: z.string().min(1) });
  }
  if (readOnly) {
    ctxSchema = ctxSchema.extend({ outputPath: z.never().optional() });
  }

  return {
    name: spec.name,
    description: spec.description,
    payloadSchema: spec.payloadSchema,
    contextSchema: ctxSchema as unknown as BuildContextSchema<TName, TPayload, TRequireTaskId, TReadOnly>,
    outputSchema: spec.outputSchema,
    outputJsonSchema: z.toJSONSchema(spec.outputSchema, { io: 'input' }) as JsonSchema,
    artifactPolicy: spec.artifactPolicy,
    phases: spec.phases,
    capabilities: spec.capabilities,
    requireTaskId,
    readOnly,
    buildContext: spec.buildContext,
  };
}
