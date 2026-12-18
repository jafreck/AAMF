/**
 * AAMF minimal-to-expressive configuration schema (`MigrationSpecSchema`).
 *
 * A valid configuration requires only `{ projectName, source: { path, language },
 * target: { outputPath, language } }`. Target Git is mandatory and Ready-DAG is
 * the sole scheduler.
 *
 * @module spec/schema
 */

import { z } from 'zod';
import { AgentRoleSchema, ModelTierSchema } from './contracts.js';
import { normalizeSourceExcludePatterns } from './source-scope.js';
import { getDefaultSourceExcludes } from '../languages/metadata.js';

// ─── Source Section ──────────────────────────────────────────────────────────

export const SourceBuildProfileSchema = z.object({
  name: z.string().min(1),
  defines: z.array(z.string().min(1)).default([]),
  platform: z.string().min(1).optional(),
  notes: z.string().min(1).optional(),
}).strict();

export type SourceBuildProfile = z.infer<typeof SourceBuildProfileSchema>;

export const SourceAssetRoleSchema = z.enum(['deliverable', 'fixture', 'schema', 'reference']);

export type SourceAssetRole = z.infer<typeof SourceAssetRoleSchema>;

export const SourceAssetSchema = z.object({
  path: z.string().min(1),
  kind: z.enum(['fixture', 'corpus', 'config', 'build', 'schema', 'asset', 'other']).default('asset'),
  /** Explicit handling role distinguishing target deliverables from read-only fixtures/schemas. */
  role: SourceAssetRoleSchema.optional(),
  targetPath: z.string().min(1).optional(),
  notes: z.string().min(1).optional(),
}).strict();

export type SourceAsset = z.infer<typeof SourceAssetSchema>;

/**
 * Resolve effective asset role: explicit `role` takes precedence; otherwise
 * `fixture`/`corpus` → `'fixture'`, `schema` → `'schema'`, explicit
 * `targetPath` on non-fixture/schema kinds → `'deliverable'`, else `'reference'`.
 */
export function resolveSourceAssetRole(asset: SourceAsset): SourceAssetRole {
  if (asset.role !== undefined) return asset.role;
  if (asset.kind === 'fixture' || asset.kind === 'corpus') return 'fixture';
  if (asset.kind === 'schema') return 'schema';
  if (asset.targetPath !== undefined) return 'deliverable';
  return 'reference';
}

export const SourceSpecSchema = z.object({
  path: z.string().min(1),
  language: z.string().min(1),
  /** Optional explicit Lore language list for multi-language source repos (e.g. `['cpp', 'c']`). */
  languages: z.array(z.string().min(1)).min(1).optional(),
  /** Source branch identity recorded in Lore fingerprints. */
  branch: z.string().min(1).default('main'),
  /** Root-relative globs excluded from source scanning and SCIP indexing. */
  exclude: z.array(z.string()).default(getDefaultSourceExcludes).transform(normalizeSourceExcludePatterns),
  /** Root-relative globs included in source scanning and SCIP indexing. */
  include: z.array(z.string().min(1)).min(1).default(['**/*']),
  /** Optional explicit entry-point source paths. */
  entryPoints: z.array(z.string().min(1)).optional(),
  /** Preprocessor / platform / feature-flag build profiles. */
  buildProfiles: z.array(SourceBuildProfileSchema).default([]),
  /** Non-code assets (corpora, fixtures, schemas, configs) tracked in the Obligation Ledger. */
  assets: z.array(SourceAssetSchema).default([]),
}).strict();

export type SourceSpec = z.infer<typeof SourceSpecSchema>;

// ─── Target Section ──────────────────────────────────────────────────────────

export const TargetCommandsSchema = z.object({
  build: z.string().min(1).optional(),
  test: z.string().min(1).optional(),
  /** Explicit structured evidence adapter for the workspace test command. */
  testRunner: z.string().min(1).optional(),
  unitBuild: z.string().min(1).optional(),
  unitTest: z.string().min(1).optional(),
  /** Override the workspace adapter for unit-scoped test commands. */
  unitTestRunner: z.string().min(1).optional(),
  /** Optional deterministic boundary/export verification command run on public-boundary units (supports `{unit}`). */
  unitBoundaryCheck: z.string().min(1).optional(),
  lint: z.string().min(1).optional(),
  format: z.string().min(1).optional(),
}).strict();

export type TargetCommands = z.infer<typeof TargetCommandsSchema>;

/** Mandatory target Git settings (always enabled). */
export const TargetGitSchema = z.object({
  authorName: z.string().min(1).default('AAMF Migration Bot'),
  authorEmail: z.string().min(1).default('aamf@local.invalid'),
  autoInit: z.boolean().default(true),
}).strict();

export type TargetGit = z.infer<typeof TargetGitSchema>;

export const TargetSpecSchema = z.object({
  outputPath: z.string().min(1),
  language: z.string().min(1),
  framework: z.string().min(1).optional(),
  commands: TargetCommandsSchema.prefault({}),
  git: TargetGitSchema.prefault({}),
}).strict();

export type TargetSpec = z.infer<typeof TargetSpecSchema>;

// ─── Policy Section ──────────────────────────────────────────────────────────

export const MigrationStyleSchema = z.enum([
  'native-rewrite',
  'idiomatic-redesign',
  'safe-bindings',
  'incremental-strangler',
  'framework-upgrade',
]);

export type MigrationStyle = z.infer<typeof MigrationStyleSchema>;

export const FfiPolicySchema = z.enum(['forbid', 'allow-internal', 'allow']);

export type FfiPolicy = z.infer<typeof FfiPolicySchema>;

export const ApiCompatibilitySchema = z.enum([
  'idiomatic',
  'strict',
  'contract-defined',
]);

export type ApiCompatibility = z.infer<typeof ApiCompatibilitySchema>;

/** Explicit operator-approved waiver recorded in configuration. */
export const OperatorWaiverSchema = z.object({
  id: z.string().min(1),
  scope: z.string().min(1),
  reason: z.string().min(1),
  approvedBy: z.string().min(1).optional(),
}).strict();

export type OperatorWaiver = z.infer<typeof OperatorWaiverSchema>;

export const PolicySpecSchema = z.object({
  style: MigrationStyleSchema.default('native-rewrite'),
  /**
   * Policy for FFI/native delegation. When omitted, resolves to
   * `'allow-internal'` for `safe-bindings`, `'allow'` for
   * `incremental-strangler`, and `'forbid'` otherwise.
   */
  ffi: FfiPolicySchema.optional(),
  apiCompatibility: ApiCompatibilitySchema.default('idiomatic'),
  prohibitedDependencies: z.array(z.string().min(1)).default([]),
  allowedDependencies: z.array(z.string().min(1)).optional(),
  /** When false, reject any newly added non-workspace external dependency before running builds. */
  allowExternalDependencies: z.boolean().default(true),
  nonFunctionalRequirements: z.array(z.string().min(1)).default([]),
  waivers: z.array(OperatorWaiverSchema).default([]),
  strictDeadCodeLint: z.boolean().default(true),
}).strict();

export type PolicySpec = z.infer<typeof PolicySpecSchema>;

export interface ResolvedPolicySpec {
  readonly style: MigrationStyle;
  readonly ffi: FfiPolicy;
  readonly apiCompatibility: ApiCompatibility;
  readonly prohibitedDependencies: readonly string[];
  readonly allowedDependencies?: readonly string[];
  readonly allowExternalDependencies: boolean;
  readonly nonFunctionalRequirements: readonly string[];
  readonly waivers: readonly OperatorWaiver[];
  readonly strictDeadCodeLint: boolean;
}

/**
 * Resolve effective policy defaults (notably deriving `ffi` from `style` when
 * not explicitly specified).
 */
export function resolvePolicySpec(policy: PolicySpec): ResolvedPolicySpec {
  const defaultFfi: FfiPolicy = policy.style === 'safe-bindings'
    ? 'allow-internal'
    : policy.style === 'incremental-strangler'
      ? 'allow'
      : 'forbid';
  return {
    style: policy.style,
    ffi: policy.ffi ?? defaultFfi,
    apiCompatibility: policy.apiCompatibility,
    prohibitedDependencies: policy.prohibitedDependencies,
    ...(policy.allowedDependencies !== undefined ? { allowedDependencies: policy.allowedDependencies } : {}),
    allowExternalDependencies: policy.allowExternalDependencies,
    nonFunctionalRequirements: policy.nonFunctionalRequirements,
    waivers: policy.waivers,
    strictDeadCodeLint: policy.strictDeadCodeLint,
  };
}

// ─── Verification & Oracle Sections ──────────────────────────────────────────

export const AuditModeSchema = z.enum(['risk-gated', 'every-task']);

export type AuditMode = z.infer<typeof AuditModeSchema>;

export const VerificationSpecSchema = z.object({
  auditMode: AuditModeSchema.default('risk-gated'),
  sampleRate: z.number().min(0).max(1).default(0.15),
  maxTaskRetries: z.number().int().min(0).max(20).default(3),
  maxUnitRetries: z.number().int().min(0).max(20).default(2),
  /** Maximum focused resolver rounds on the frozen unit audit finding queue F_0. */
  maxAuditRounds: z.number().int().min(1).max(10).default(2),
  /** Retries for each Stage 5 finalization role and its post-edit verification. */
  maxFinalRetries: z.number().int().min(0).max(20).default(3),
  /** Round limit for each Stage 4 oracle and Stage 5 audit convergence loop. */
  maxConvergenceRounds: z.number().int().min(1).max(50).default(15),
  /** Maximum concurrent resolvers in a Stage 4 parallel convergence wave (1 disables parallel waves). */
  stage4ParallelWidth: z.number().int().min(1).max(8).default(3),
  /** Optional explicit safety ceiling for cross-unit API evolutions per unit. */
  maxApiEvolutionsPerUnit: z.number().int().min(1).max(100).optional(),
  /** Pass offline flags (e.g. Cargo `--offline`) during verification builds/tests/lints. */
  offlineVerify: z.boolean().default(false),
  commandTimeoutMs: z.number().int().min(1).default(300_000),
}).strict();

export type VerificationSpec = z.infer<typeof VerificationSpecSchema>;

export const OracleSpecSchema = z.object({
  captureCommand: z.string().min(1).optional(),
  verifyCommand: z.string().min(1).optional(),
  differentialCommand: z.string().min(1).optional(),
  unitCommand: z.string().min(1).optional(),
  /** Optional progressive differential oracle slice commands keyed by milestone unit ID. */
  sliceCommands: z.record(z.string().min(1), z.string().min(1)).optional(),
  policyCommand: z.string().min(1).optional(),
  /** Introduce a known behavioral defect in a disposable checkout after a full pass. */
  mutationCommand: z.string().trim().min(1).optional(),
  timeoutMs: z.number().int().min(1).optional(),
}).strict().refine(
  (oracle) => !oracle.mutationCommand || Boolean(oracle.verifyCommand?.trim() || oracle.differentialCommand?.trim()),
  { path: ['mutationCommand'], message: 'Mutation validation requires verifyCommand or differentialCommand' },
);

export type OracleSpec = z.infer<typeof OracleSpecSchema>;

// ─── Agents Section ──────────────────────────────────────────────────────────

export const AgentRuntimeSchema = z.enum(['copilot', 'claude-code', 'replay']);

export type AgentRuntime = z.infer<typeof AgentRuntimeSchema>;

export const EffortLevelSchema = z.enum([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export type EffortLevel = z.infer<typeof EffortLevelSchema>;

export const ModelProfileSchema = z.object({
  model: z.string().min(1),
  effort: EffortLevelSchema.optional(),
  context: z.string().trim().min(1).nullable().optional(),
}).strict();

export type ModelProfile = z.infer<typeof ModelProfileSchema>;

export function claudeModelControlError(profile: { effort?: EffortLevel; context?: string | null }): string | undefined {
  if (profile.effort === 'none' || profile.effort === 'minimal') {
    return `Claude Code does not support reasoning effort "${profile.effort}"; use low, medium, high, xhigh, or max`;
  }
  if (typeof profile.context === 'string' && profile.context !== 'default') {
    return `Claude Code does not support context "${profile.context}"; omit it or use "default"`;
  }
  return undefined;
}

export const DEFAULT_MODEL_TIERS = {
  fast: { model: 'claude-haiku-4.5', effort: 'low' as const },
  balanced: { model: 'claude-sonnet-4.5', effort: 'medium' as const },
  frontier: { model: 'claude-opus-4.5', effort: 'high' as const },
} as const;

export const ModelTiersSchema = z.object({
  fast: ModelProfileSchema.prefault({ ...DEFAULT_MODEL_TIERS.fast }),
  balanced: ModelProfileSchema.prefault({ ...DEFAULT_MODEL_TIERS.balanced }),
  frontier: ModelProfileSchema.prefault({ ...DEFAULT_MODEL_TIERS.frontier }),
}).strict();

export type ModelTiers = z.infer<typeof ModelTiersSchema>;

export const RoleModelOverrideSchema = z.object({
  tier: ModelTierSchema.optional(),
  model: z.string().min(1).optional(),
  effort: EffortLevelSchema.optional(),
  context: z.string().trim().min(1).nullable().optional(),
}).strict();

export type RoleModelOverride = z.infer<typeof RoleModelOverrideSchema>;

export const RetryEscalationSchema = RoleModelOverrideSchema.extend({
  onAttempt: z.number().int().min(1).default(2),
}).strict();

export type RetryEscalation = z.infer<typeof RetryEscalationSchema>;

export const ModelCostOverrideSchema = z.object({
  inputPerMillionUsd: z.number().nonnegative(),
  cachedInputPerMillionUsd: z.number().nonnegative().optional(),
  cacheWritePerMillionUsd: z.number().nonnegative().optional(),
  outputPerMillionUsd: z.number().nonnegative(),
}).strict();

export type ModelCostOverride = z.infer<typeof ModelCostOverrideSchema>;

export const AgentsSpecSchema = z.object({
  runtime: AgentRuntimeSchema.default('copilot'),
  cliCommand: z.string().min(1).optional(),
  concurrency: z.number().int().min(1).default(4),
  timeoutMs: z.number().int().min(1).default(600_000),
  /** Monotonic inactivity timeout (ms); resets on stdout/stderr/tool streaming output. */
  inactivityTimeoutMs: z.number().int().min(1).optional(),
  /** Monotonic progress timeout (ms); resets on meaningful progress events. */
  progressTimeoutMs: z.number().int().min(1).optional(),
  /** Hard total wall-clock budget timeout (ms); defaults to `timeoutMs`. */
  totalBudgetTimeoutMs: z.number().int().min(1).optional(),
  tiers: ModelTiersSchema.prefault({}),
  byRole: z.partialRecord(AgentRoleSchema, RoleModelOverrideSchema).optional(),
  retryEscalation: RetryEscalationSchema.optional(),
  costOverrides: z.record(z.string().min(1), ModelCostOverrideSchema).optional(),
  tokenBudget: z.number().int().positive().optional(),
  replayDir: z.string().min(1).optional(),
  allowGenericReplayFallback: z.boolean().optional(),
}).strict().superRefine((agents, ctx) => {
  if (agents.runtime !== 'claude-code') return;
  const check = (profile: { effort?: EffortLevel; context?: string | null }, path: string[]): void => {
    const message = claudeModelControlError(profile);
    if (message) ctx.addIssue({ code: 'custom', path, message });
  };
  for (const [tier, profile] of Object.entries(agents.tiers)) check(profile, ['tiers', tier]);
  for (const [role, profile] of Object.entries(agents.byRole ?? {})) check(profile, ['byRole', role]);
  if (agents.retryEscalation) check(agents.retryEscalation, ['retryEscalation']);
});

export type AgentsSpec = z.infer<typeof AgentsSpecSchema>;

// ─── Pipeline Section ────────────────────────────────────────────────────────

export const WideUnitThresholdsSchema = z.object({
  minParallelWidth: z.number().int().min(2).default(3),
  minEstimatedLines: z.number().int().min(1000).default(10_000),
}).strict();

export type WideUnitThresholds = z.infer<typeof WideUnitThresholdsSchema>;

export const PipelineSpecSchema = z.object({
  stateDir: z.string().min(1).default('.aamf'),
  maxLinesPerTask: z.number().int().min(50).default(1500),
  coalesceSmallTasks: z.boolean().default(true),
  assignedSourceInlineBytes: z.number().int().min(1).default(12 * 1024),
  assignedSourceChunkLines: z.number().int().min(1).default(300),
  /** Thresholds for automatically selecting wide-unit JIT-spine + parallel leaf mode. */
  wideUnit: WideUnitThresholdsSchema.prefault({}),
  confinement: z.object({
    enabled: z.boolean().default(true),
  }).strict().prefault({}),
}).strict();

export type PipelineSpec = z.infer<typeof PipelineSpecSchema>;

// ─── Declarative Language Pack Override Section ──────────────────────────────

export const LanguageBuildMarkerSchema = z.object({
  dir: z.string().min(1),
  markerFiles: z.array(z.string().min(1)).min(1),
}).strict();

export const LanguagePromptHintsSchema = z.object({
  compilationUnitExample: z.string().min(1).optional(),
  testPlacement: z.string().min(1).optional(),
  idiomsNote: z.string().min(1).optional(),
  moduleLayoutNote: z.string().min(1).optional(),
  stubSyntax: z.string().min(1).optional(),
  spineVisibility: z.string().min(1).optional(),
  testRaceRepair: z.string().min(1).optional(),
}).strict();

export const LanguageCacheSeedSchema = z.object({
  envVar: z.string().min(1),
  seedSubdir: z.string().min(1),
  lockfiles: z.array(z.string().min(1)).min(1),
  stripPaths: z.array(z.string().min(1)).optional(),
}).strict();

const LanguagePolicyRegexSchema = z.string().min(1).refine((value) => {
  try {
    new RegExp(value);
    return true;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return false;
  }
}, 'Invalid regular expression');

export const LanguagePolicyPatternsSchema = z.object({
  stubPatterns: z.array(LanguagePolicyRegexSchema).optional(),
  ffiPatterns: z.array(LanguagePolicyRegexSchema).optional(),
  prohibitedDepsManifestKey: z.string().min(1).optional(),
}).strict();

/**
 * Declarative language pack override or custom language pack declared under
 * `languages.<id>` in a migration spec.
 */
export const LanguagePackOverrideSchema = z.object({
  aliases: z.array(z.string().min(1)).optional(),
  sourceExtension: z.string().min(1).optional(),
  sourceExtensions: z.array(z.string().min(1)).optional(),
  usesSrcSubdir: z.boolean().optional(),
  estimatedLinesPerStub: z.number().int().min(1).optional(),
  manifestNames: z.array(z.string().min(1)).optional(),
  manifestExtensions: z.array(z.string().min(1)).optional(),
  unitRootBarrels: z.array(z.string().min(1)).optional(),
  moduleEntryNames: z.array(z.string().min(1).regex(/^[^/\\]+$/)).optional(),
  excludedDirs: z.array(z.string().min(1)).optional(),
  buildOutputMarkers: z.array(LanguageBuildMarkerSchema).optional(),
  targetIndexExcludeGlobs: z.array(z.string().min(1)).optional(),
  requiresExplicitBarrelIntegration: z.boolean().optional(),
  dropLeafWiringModules: z.boolean().optional(),
  scipIndexers: z.array(z.string().min(1)).optional(),
  gitignore: z.string().min(1).optional(),
  scaffoldCommand: z.string().min(1).optional(),
  promptHints: LanguagePromptHintsSchema.optional(),
  defaultCommands: TargetCommandsSchema.optional(),
  cacheSeed: LanguageCacheSeedSchema.optional(),
  policyPatterns: LanguagePolicyPatternsSchema.optional(),
}).strict();

export type LanguagePackOverrideSpec = z.infer<typeof LanguagePackOverrideSchema>;

// ─── Top-Level MigrationSpecSchema ───────────────────────────────────────────

const GuidanceSchema = z
  .union([z.string().min(1), z.array(z.string().min(1))])
  .default([])
  .transform((value): string[] => (typeof value === 'string' ? [value] : value));

export const MigrationSpecSchema = z.object({
  projectName: z.string().min(1).regex(/^[a-z0-9-]+$/),
  source: SourceSpecSchema,
  target: TargetSpecSchema,
  policy: PolicySpecSchema.prefault({}),
  verification: VerificationSpecSchema.prefault({}),
  oracle: OracleSpecSchema.prefault({}),
  agents: AgentsSpecSchema.prefault({}),
  pipeline: PipelineSpecSchema.prefault({}),
  languages: z.record(z.string().min(1), LanguagePackOverrideSchema).optional(),
  guidance: GuidanceSchema,
}).strict();

export type MigrationSpec = z.infer<typeof MigrationSpecSchema>;
