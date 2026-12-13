/**
 * Canonical AAMF cross-module domain contracts and Zod schemas.
 *
 * Shared across `workspace/`, `analysis/`, `verification/`, `agents/`, and
 * `pipeline/` without circular dependencies.
 *
 * @module spec/contracts
 */

import { z } from 'zod';

// ─── Agent Roles, Capabilities & Model Tiers ─────────────────────────────────

export const AgentRoleSchema = z.enum([
  'architect',
  'implementer',
  'auditor',
  'resolver',
  'e2e-tester',
  'doc-writer',
  'refactorer',
]);

export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AgentCapabilitySchema = z.enum([
  'read',
  'search',
  'write',
  'execute',
  'source-kb',
  'target-kb',
]);

export type AgentCapability = z.infer<typeof AgentCapabilitySchema>;

export const ModelTierSchema = z.enum(['fast', 'balanced', 'frontier']);

export type ModelTier = z.infer<typeof ModelTierSchema>;

export const AssuranceLevelSchema = z.enum([
  'differentially-verified',
  'synthesized-oracle-verified',
  'built-and-audited',
  'unverified',
]);

export type AssuranceLevel = z.infer<typeof AssuranceLevelSchema>;

// ─── Host-Owned Sandbox Execution Contract ───────────────────────────────────

export const SandboxProfileSchema = z.enum(['online-agent', 'offline-verify']);

export type SandboxProfile = z.infer<typeof SandboxProfileSchema>;

export interface SandboxExecRequest {
  /** Executable path/name or shell command string when `shell` is true. */
  readonly command: string;
  /** Arguments passed directly to the executable (ignored when `shell` is true). */
  readonly args?: readonly string[];
  /** When true, execute `command` via the platform shell inside confinement. */
  readonly shell?: boolean;
  /** Working directory for the spawned process. */
  readonly cwd: string;
  /** Confinement profile (`online-agent` vs `offline-verify`). */
  readonly profile: SandboxProfile;
  /** Additional environment variables merged with the host baseline. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Explicit writable directory roots allowed inside confinement (defaults to `[cwd]`). */
  readonly writableRoots?: readonly string[];
  /** Explicit read-only directory roots allowed inside confinement. */
  readonly readableRoots?: readonly string[];
  /** Optional standard input written to the subprocess. */
  readonly stdin?: string;
  /** Total budget timeout in milliseconds before terminating the subprocess. */
  readonly timeoutMs?: number;
  /** Monotonic inactivity timeout (ms) that resets whenever stdout/stderr emits output. */
  readonly inactivityTimeoutMs?: number;
  /** Monotonic progress timeout (ms) that resets on meaningful progress events. */
  readonly progressTimeoutMs?: number;
  /** Optional predicate identifying stdout/stderr chunks that count as meaningful progress. */
  readonly isProgressChunk?: (chunk: string, stream: 'stdout' | 'stderr') => boolean;
  /** Optional streaming callback invoked as stdout/stderr chunks arrive from the subprocess. */
  readonly onOutputChunk?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  /** Optional explicit total budget timeout (ms) superseding `timeoutMs`. */
  readonly totalTimeoutMs?: number;
  /** Optional abort signal for cooperative cancellation. */
  readonly signal?: AbortSignal;
}

export type TimeoutAxis = 'inactivity' | 'progress' | 'total';

export interface SandboxExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly timeoutAxis?: TimeoutAxis;
  readonly cancelled?: boolean;
  readonly signal?: string;
}

export interface SandboxExecutor {
  /** Whether OS-level confinement is actively enforced by this executor. */
  readonly confined: boolean;
  exec(request: SandboxExecRequest): Promise<SandboxExecResult>;
}

// ─── Plan, Compilation Units & Tasks ─────────────────────────────────────────

export const CompilationUnitSpecSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  targetPath: z.string().min(1),
  packageName: z.string().min(1).optional(),
  sourceFiles: z.array(z.string().min(1)),
  dependsOn: z.array(z.string().min(1)),
  externalContract: z.string().min(1).optional(),
  isPublicBoundary: z.boolean().optional(),
}).strict();

export type CompilationUnitSpec = z.infer<typeof CompilationUnitSpecSchema>;

export const TaskDifficultySchema = z.enum(['low', 'medium', 'high']);

export type TaskDifficulty = z.infer<typeof TaskDifficultySchema>;

export const TaskSpecSchema = z.object({
  id: z.string().min(1),
  unitId: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  sourceFiles: z.array(z.string().min(1)),
  sourceRanges: z.array(z.object({
    filePath: z.string().min(1),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
  }).strict().refine((range) => range.endLine >= range.startLine, {
    message: 'Source range endLine must be at least startLine',
  })).optional(),
  symbolNames: z.array(z.string().min(1)),
  ownedPaths: z.array(z.string().min(1)),
  dependsOn: z.array(z.string().min(1)),
  difficulty: TaskDifficultySchema,
  estimatedLines: z.number().int().nonnegative(),
  acceptanceCriteria: z.array(z.string()),
  isFacadeOrShared: z.boolean().optional(),
  touchesPublicApi: z.boolean().optional(),
  touchesConcurrencyOrUnsafe: z.boolean().optional(),
  fanOut: z.number().int().nonnegative().optional(),
  difficultyScore: z.number().min(0).max(100).optional(),
  maxCyclomatic: z.number().int().nonnegative().optional(),
  crossUnitFanIn: z.number().int().nonnegative().optional(),
  crossUnitFanOut: z.number().int().nonnegative().optional(),
  deferredCycleDeps: z.array(z.string().min(1)).optional(),
}).strict();

export type TaskSpec = z.infer<typeof TaskSpecSchema>;

export const CycleBreakSchema = z.object({
  fromUnit: z.string().min(1),
  toUnit: z.string().min(1),
  contract: z.string().min(1),
  units: z.array(z.string().min(1)).optional(),
}).strict();

export type CycleBreak = z.infer<typeof CycleBreakSchema>;

export const BoundaryContractSchema = z.object({
  unitId: z.string().min(1),
  contract: z.string().min(1),
  sharedTypes: z.array(z.string().min(1)).optional(),
}).strict();

export type BoundaryContract = z.infer<typeof BoundaryContractSchema>;

export const FrozenPlanSchema = z.object({
  planHash: z.string().min(1),
  units: z.array(CompilationUnitSpecSchema),
  tasks: z.array(TaskSpecSchema),
  cycleBreaks: z.array(CycleBreakSchema).optional(),
  boundaryContracts: z.array(BoundaryContractSchema).optional(),
  effectiveParallelWidth: z.number().nonnegative(),
  serializationRatio: z.number().min(0).max(1),
  createdAt: z.string().min(1),
}).strict();

export type FrozenPlan = z.infer<typeof FrozenPlanSchema>;

// ─── Obligation Ledger ───────────────────────────────────────────────────────

export const ObligationKindSchema = z.enum([
  'source-file',
  'skeleton-placeholder',
  'boundary-contract',
  'build-profile',
  'non-code-asset',
  'entry-point',
  'audit-debt',
]);

export type ObligationKind = z.infer<typeof ObligationKindSchema>;

export const ObligationStatusSchema = z.enum([
  'open',
  'discharged',
  'unverified',
  'waived',
]);

export type ObligationStatus = z.infer<typeof ObligationStatusSchema>;

export const ObligationRecordSchema = z.object({
  id: z.string().min(1),
  kind: ObligationKindSchema,
  subject: z.string().min(1),
  ownerTaskId: z.string().min(1).optional(),
  unitId: z.string().min(1).optional(),
  status: ObligationStatusSchema,
  evidenceTreeOid: z.string().min(1).optional(),
  evidence: z.string().optional(),
  waiverReason: z.string().min(1).optional(),
}).strict();

export type ObligationRecord = z.infer<typeof ObligationRecordSchema>;

// ─── Verification Pyramid & Gates ────────────────────────────────────────────

export const GateFindingSeveritySchema = z.enum(['critical', 'major', 'minor']);

export type GateFindingSeverity = z.infer<typeof GateFindingSeveritySchema>;

export const GateFindingSchema = z.object({
  id: z.string().min(1),
  severity: GateFindingSeveritySchema,
  category: z.string().min(1),
  message: z.string().min(1),
  filePath: z.string().min(1).optional(),
  line: z.number().int().positive().optional(),
  suggestedFix: z.string().optional(),
  /** Concrete causal link (changed file/symbol in resolver diff) required for new findings on re-audit. */
  causedByChange: z.string().min(1).optional(),
}).strict();

export type GateFinding = z.infer<typeof GateFindingSchema>;

export const GateTierSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
]);

export type GateTier = z.infer<typeof GateTierSchema>;

export const GateResultSchema = z.object({
  gateName: z.string().min(1),
  tier: GateTierSchema,
  passed: z.boolean(),
  treeOid: z.string().min(1),
  durationMs: z.number().nonnegative(),
  findings: z.array(GateFindingSchema),
  evidence: z.record(z.string(), z.unknown()).optional(),
  deferred: z.boolean().optional(),
  deferralReason: z.string().optional(),
}).strict();

export type GateResult = z.infer<typeof GateResultSchema>;

export interface VerificationGate<TInput = unknown> {
  readonly name: string;
  readonly tier: GateTier;
  run(input: TInput): Promise<GateResult>;
}

// ─── Certificates, Safe Points & Promotion Receipts ──────────────────────────

export const UnitStatusSchema = z.enum([
  'pending',
  'running',
  'certified',
  'provisional',
  'blocked',
  'failed',
]);

export type UnitStatus = z.infer<typeof UnitStatusSchema>;

export const UnitCertStatusSchema = z.enum(['certified', 'provisional', 'blocked']);

export type UnitCertStatus = z.infer<typeof UnitCertStatusSchema>;

export const EvidenceClassSchema = z.enum([
  'differential-oracle',
  'unit-oracle',
  'unit-tests-only',
]);

export type EvidenceClass = z.infer<typeof EvidenceClassSchema>;

export const UnitCertificateSchema = z.object({
  unitId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  planHash: z.string().min(1),
  treeOid: z.string().min(1),
  commitOid: z.string().min(1),
  /** Three-state unit certification status (certified | provisional | blocked). */
  status: UnitCertStatusSchema.default('certified'),
  /** Monotonic version counter for this unit's authoritative ref (`U@v1`, `U@v2`, ...). */
  unitVersion: z.number().int().min(1).default(1),
  /** Explicit Dependency Version Vector: `{ [upstreamUnitId]: commitOid }`. */
  dependencyVersions: z.record(z.string().min(1), z.string().min(1)).default({}),
  /** Toolchain / build-profile fingerprint pinned at certification time. */
  profileFingerprint: z.string().min(1).optional(),
  /** Strongest executable evidence class achieved for this unit. */
  evidenceClass: EvidenceClassSchema.default('unit-tests-only'),
  /** Contested static audit findings retained when status is `provisional`. */
  openAuditDebt: z.array(GateFindingSchema).optional(),
  prerequisiteContracts: z.record(z.string().min(1), z.string().min(1)),
  checks: z.array(GateResultSchema),
  certifiedAt: z.string().min(1),
}).strict();

export type UnitCertificate = z.infer<typeof UnitCertificateSchema>;

export const SafePointKindSchema = z.enum(['stage', 'cut', 'adopted']);

export type SafePointKind = z.infer<typeof SafePointKindSchema>;

export const SafePointRecordSchema = z.object({
  name: z.string().min(1),
  generation: z.number().int().nonnegative(),
  kind: SafePointKindSchema,
  commitOid: z.string().min(1),
  treeOid: z.string().min(1),
  unitCerts: z.array(UnitCertificateSchema),
  createdAt: z.string().min(1),
}).strict();

export type SafePointRecord = z.infer<typeof SafePointRecordSchema>;

export const PromotionKindSchema = z.enum([
  'stage',
  'task',
  'repair',
  'unit-cert',
  'unit-publish',
  'api-evolution',
  'safe-cut',
  'rewind',
  'adopt',
]);

export type PromotionKind = z.infer<typeof PromotionKindSchema>;

export const AuthoredDeltaSchema = z.object({
  added: z.array(z.string().min(1)),
  modified: z.array(z.string().min(1)),
  deleted: z.array(z.string().min(1)),
}).strict();

export type AuthoredDelta = z.infer<typeof AuthoredDeltaSchema>;

export const ReceiptUpgradedDependentSchema = z.object({
  unitId: z.string().min(1),
  coEvolved: z.boolean(),
  unitVersion: z.number().int().min(1).optional(),
}).strict();

export type ReceiptUpgradedDependent = z.infer<typeof ReceiptUpgradedDependentSchema>;

export const ReceiptUnitMetadataSchema = z.object({
  status: UnitCertStatusSchema,
  unitVersion: z.number().int().min(1),
  dependencyVersions: z.record(z.string().min(1), z.string().min(1)).default({}),
  profileFingerprint: z.string().min(1).optional(),
  evidenceClass: EvidenceClassSchema.default('unit-tests-only'),
  openAuditDebt: z.array(GateFindingSchema).optional(),
  prerequisiteContracts: z.record(z.string().min(1), z.string().min(1)).default({}),
  upgradedDependents: z.array(ReceiptUpgradedDependentSchema).optional(),
}).strict();

export type ReceiptUnitMetadata = z.infer<typeof ReceiptUnitMetadataSchema>;

export const PromotionReceiptSchema = z.object({
  version: z.literal(1),
  opId: z.string().min(1),
  runId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  planHash: z.string().min(1),
  kind: PromotionKindSchema,
  taskId: z.string().min(1).optional(),
  unitId: z.string().min(1).optional(),
  expectedParentCommit: z.string().min(1),
  resultTreeOid: z.string().min(1),
  prerequisiteReceipts: z.array(z.string().min(1)),
  authoredDelta: AuthoredDeltaSchema,
  wiringPaths: z.array(z.string().min(1)),
  gateEvidence: z.array(GateResultSchema),
  /** Crash-recovery metadata embedded on `unit-publish` and `api-evolution` receipts. */
  unitMeta: ReceiptUnitMetadataSchema.optional(),
  timestamp: z.string().min(1),
}).strict();

export type PromotionReceipt = z.infer<typeof PromotionReceiptSchema>;

export const DeclarativeWiringDeltaSchema = z.object({
  exports: z.array(z.string().min(1)).optional(),
  modules: z.array(z.string().min(1)).optional(),
  manifestDeps: z.record(z.string().min(1), z.string().min(1)).optional(),
  manifestEntries: z.record(z.string().min(1), z.unknown()).optional(),
}).strict();

export type DeclarativeWiringDelta = z.infer<typeof DeclarativeWiringDeltaSchema>;

export const UnitWipWiringEntrySchema = z.object({
  taskId: z.string().min(1),
  delta: DeclarativeWiringDeltaSchema,
}).strict();

export type UnitWipWiringEntry = z.infer<typeof UnitWipWiringEntrySchema>;

export const UnitWipStateSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  planHash: z.string().min(1),
  unitId: z.string().min(1),
  mode: z.enum(['stateful-unit-branch', 'wide-unit']),
  forkCommit: z.string().min(1),
  forkTreeOid: z.string().min(1),
  completedTaskIds: z.array(z.string().min(1)),
  spineDone: z.boolean(),
  integrateDone: z.boolean(),
  wiringDeltas: z.array(UnitWipWiringEntrySchema),
  dischargedObligationIds: z.array(z.string().min(1)),
  updatedAt: z.string().min(1),
}).strict();

export type UnitWipState = z.infer<typeof UnitWipStateSchema>;

// ─── Invocation Accounting ───────────────────────────────────────────────────

export const InvocationStatusSchema = z.enum(['ok', 'failed', 'cancelled']);

export type InvocationStatus = z.infer<typeof InvocationStatusSchema>;

export const InvocationRecordSchema = z.object({
  id: z.string().min(1),
  generation: z.number().int().nonnegative(),
  stage: z.string().min(1),
  role: AgentRoleSchema,
  taskId: z.string().min(1).optional(),
  unitId: z.string().min(1).optional(),
  model: z.string().min(1),
  attempt: z.number().int().min(1),
  inputTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
  transportRetries: z.number().int().nonnegative(),
  status: InvocationStatusSchema,
  error: z.string().optional(),
  createdAt: z.string().min(1),
}).strict();

export type InvocationRecord = z.infer<typeof InvocationRecordSchema>;
