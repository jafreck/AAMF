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
]);

export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AgentCapabilitySchema = z.enum([
  'read',
  'search',
  'write',
  'execute',
  'source-kb',
]);

export type AgentCapability = z.infer<typeof AgentCapabilitySchema>;

export const ModelTierSchema = z.enum(['fast', 'balanced', 'frontier']);

export type ModelTier = z.infer<typeof ModelTierSchema>;

export const AssuranceLevelSchema = z.enum([
  'differentially-verified',
  'built-and-audited',
  'unverified',
]);

export type AssuranceLevel = z.infer<typeof AssuranceLevelSchema>;

// ─── Host-Owned Sandbox Execution Contract ───────────────────────────────────

export {
  SandboxProfileSchema,
  type SandboxProfile,
  type TimeoutAxis,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '@cadre-dev/framework/runtime';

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

const SourceRangeSchema = z.object({
  filePath: z.string().min(1),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
}).strict();

export const TaskSpecSchema = z.object({
  id: z.string().min(1),
  unitId: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  sourceFiles: z.array(z.string().min(1)),
  sourceRanges: z.array(SourceRangeSchema.refine((range) => range.endLine >= range.startLine, {
    message: 'Source range endLine must be at least startLine',
  })).optional(),
  symbolNames: z.array(z.string().min(1)),
  sourceSymbols: z.array(SourceRangeSchema.extend({
    name: z.string().min(1),
    kind: z.string().min(1),
    startCharacter: z.number().int().nullable(),
    endCharacter: z.number().int().nullable(),
    selectionLine: z.number().int().nullable(),
    selectionCharacter: z.number().int().nullable(),
  })).optional(),
  ownedPaths: z.array(z.string().min(1)),
  dependsOn: z.array(z.string().min(1)),
  difficulty: TaskDifficultySchema,
  estimatedLines: z.number().int().nonnegative(),
  acceptanceCriteria: z.array(z.string()),
  isFacadeOrShared: z.boolean().optional(),
  touchesPublicApi: z.boolean().optional(),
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
  'stage4-source-parity',
]);

export type ObligationKind = z.infer<typeof ObligationKindSchema>;

export const ObligationStatusSchema = z.enum([
  'open',
  'discharged',
  'unverified',
  'waived',
]);

export type ObligationStatus = z.infer<typeof ObligationStatusSchema>;

export const UnitCertStatusSchema = z.enum(['certified', 'provisional', 'blocked']);

export type UnitCertStatus = z.infer<typeof UnitCertStatusSchema>;

export const EvidenceClassSchema = z.enum([
  'differential-oracle',
  'unit-oracle',
  'unit-tests-only',
]);

export type EvidenceClass = z.infer<typeof EvidenceClassSchema>;

const ObligationWitnessBaseFields = {
  treeOid: z.string().min(1),
  summary: z.string().min(1),
  verificationProfileId: z.string().min(1).optional(),
  provenance: z.string().min(1).optional(),
};

export const CommandObligationWitnessSchema = z.object({
  ...ObligationWitnessBaseFields,
  kind: z.literal('command'),
  gateName: z.string().min(1),
  command: z.string().min(1).optional(),
  exitCode: z.number().int().optional(),
  passed: z.literal(true),
}).strict();

const ParityBlobIdentitySchema = z.object({
  oid: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  mode: z.enum(['100644', '100755']),
}).strict();
const Sha256DigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const ParityCitationsSchema = z.object({
  checkedPaths: z.array(z.string().min(1)).min(1),
  sourceRefs: z.array(z.string().min(1)).min(1),
  binaryDigests: z.record(z.string().min(1), Sha256DigestSchema).optional(),
}).strict();

const Stage4SourceParityEvidenceSchema = z.object({
  ...ParityCitationsSchema.shape,
  obligationId: z.string().min(1),
  reviewedTreeOid: z.string().min(1),
  binaryAssets: z.array(z.object({
    path: z.string().min(1),
    sourcePath: z.string().min(1),
    sourceSha256: Sha256DigestSchema,
    reviewed: ParityBlobIdentitySchema.extend({ sha256: Sha256DigestSchema }).nullable(),
    comparisons: z.array(z.object({
      beforeTreeOid: z.string().min(1),
      afterTreeOid: z.string().min(1),
      before: ParityBlobIdentitySchema.nullable(),
      after: ParityBlobIdentitySchema.nullable(),
    }).strict()).min(1),
  }).strict()).min(1).optional(),
}).strict();

export const AuditorVerdictObligationWitnessSchema = z.object({
  ...ObligationWitnessBaseFields,
  kind: z.literal('auditor-verdict'),
  shardId: z.string().min(1),
  verdict: z.enum(['confirmed-fixed', 'invalid', 'verified']),
  evidenceText: z.string().min(1),
  sourceParity: Stage4SourceParityEvidenceSchema.optional(),
}).strict();

export const VerifiedArtifactObligationWitnessSchema = z.object({
  ...ObligationWitnessBaseFields,
  kind: z.literal('verified-artifact'),
  paths: z.array(z.string().min(1)).min(1),
  blobOids: z.record(z.string().min(1), z.string().min(1)).optional(),
}).strict();

export const UnitCertificateObligationWitnessSchema = z.object({
  ...ObligationWitnessBaseFields,
  kind: z.literal('unit-certificate'),
  unitId: z.string().min(1),
  unitVersion: z.number().int().min(1),
  certCommitOid: z.string().min(1).optional(),
  evidenceClass: EvidenceClassSchema.optional(),
  status: UnitCertStatusSchema.optional(),
}).strict();

export const BehavioralOracleObligationWitnessSchema = z.object({
  ...ObligationWitnessBaseFields,
  kind: z.literal('behavioral-oracle'),
  gateName: z.string().min(1),
  commandsRun: z.array(z.string().min(1)).min(1),
}).strict();

export const TaskCompletionObligationWitnessSchema = z.object({
  ...ObligationWitnessBaseFields,
  kind: z.literal('task-completion'),
  taskId: z.string().min(1),
  unitId: z.string().min(1).optional(),
}).strict();

export const ObligationWitnessSchema = z.discriminatedUnion('kind', [
  CommandObligationWitnessSchema,
  AuditorVerdictObligationWitnessSchema,
  VerifiedArtifactObligationWitnessSchema,
  UnitCertificateObligationWitnessSchema,
  BehavioralOracleObligationWitnessSchema,
  TaskCompletionObligationWitnessSchema,
]);

export type ObligationWitness = z.infer<typeof ObligationWitnessSchema>;

export const ObligationRecordSchema = z.object({
  id: z.string().min(1),
  kind: ObligationKindSchema,
  subject: z.string().min(1),
  targetPath: z.string().min(1).optional(),
  ownerTaskId: z.string().min(1).optional(),
  unitId: z.string().min(1).optional(),
  status: ObligationStatusSchema,
  evidenceTreeOid: z.string().min(1).optional(),
  evidence: z.string().optional(),
  witness: ObligationWitnessSchema.optional(),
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
  /** Optional repo-relative file/directory paths expected to require edits when distinct from the `filePath` evidence location. */
  repairPaths: z.array(z.string().min(1)).optional(),
  /** Optional upstream source reference (`path`, `path::symbol`, or `path:start-end`) grounding parity findings. */
  sourceRef: z.string().min(1).optional(),
  suggestedFix: z.string().optional(),
  /** Exact target path and optional new-side line in the candidate diff. */
  causedByChange: z.object({ filePath: z.string().min(1), line: z.number().int().positive().optional() }).strict().optional(),
}).strict();

export type GateFinding = z.infer<typeof GateFindingSchema>;

const RemediationFindingSchema = GateFindingSchema.extend({
  verificationDiagnostic: z.object({
    gateName: z.string().min(1),
    commandLabel: z.string().min(1).optional(),
    effectiveCommand: z.string().optional(),
    commandOutput: z.string().optional(),
  }).strict().optional(),
});

export type RemediationFinding = z.infer<typeof RemediationFindingSchema>;

export const RemediationFindingAttemptOutcomeSchema = z.enum([
  'promoted',
  'gate-failed',
  'batch-rejected',
  'no-edits',
  'agent-failed',
]);

export type RemediationFindingAttemptOutcome = z.infer<typeof RemediationFindingAttemptOutcomeSchema>;

export const RemediationFindingAttemptSchema = z.object({
  round: z.number().int().positive(),
  workPackageId: z.string().min(1),
  outcome: RemediationFindingAttemptOutcomeSchema,
  summary: z.string(),
  modifiedFiles: z.array(z.string().min(1)),
  failureReason: z.string().min(1).optional(),
  requiredPaths: z.array(z.string().min(1)).optional(),
  retryVerification: z.array(RemediationFindingSchema).optional(),
}).strict();

export type RemediationFindingAttempt = z.infer<typeof RemediationFindingAttemptSchema>;

export const RemediationPackageStatusSchema = z.enum([
  'pending',
  'promoted',
  'failed',
]);

export type RemediationPackageStatus = z.infer<typeof RemediationPackageStatusSchema>;

const RemediationVerificationFailureSchema = z.object({
  treeOid: z.string().min(1),
  gateReceiptIds: z.array(z.string().min(1)).min(1),
  findings: z.array(RemediationFindingSchema).min(1),
}).strict();

export const CombinedRemediationVerificationFailureSchema = RemediationVerificationFailureSchema.extend({
  packageIds: z.array(z.string().min(1)).min(2),
});

export const RemediationPackageSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  findingIds: z.array(z.string().min(1)).min(1),
  targetUnits: z.array(z.string().min(1)),
  affectedPaths: z.array(z.string().min(1)).min(1),
  status: RemediationPackageStatusSchema,
  commitOid: z.string().min(1).optional(),
  modifiedFiles: z.array(z.string().min(1)).optional(),
  failureReason: z.string().min(1).optional(),
  verificationFailure: RemediationVerificationFailureSchema.optional(),
  scopeRequests: z.record(z.string().min(1), z.array(z.string().min(1))).optional(),
}).strict();

export type RemediationPackage = z.infer<typeof RemediationPackageSchema>;

export const RemediationBatchSchema = z.object({
  batchId: z.string().min(1),
  previousBatchId: z.string().min(1).optional(),
  verification: z.enum(['manifest-only', 'cold']).optional(),
  coldAttempt: z.number().int().positive().optional(),
  sourceRound: z.number().int().positive(),
  executionSpanId: z.string().optional(),
  preBatchCommit: z.string().min(1),
  preBatchTree: z.string().min(1),
  failingTest: z.object({
    commitOid: z.string().min(1),
    treeOid: z.string().min(1),
    paths: z.array(z.string().min(1)).nonempty(),
    notes: z.string().min(1),
  }).strict().optional(),
  lastPromotedCommit: z.string().min(1),
  lastPromotedTree: z.string().min(1),
  packages: z.array(RemediationPackageSchema),
  findings: z.array(RemediationFindingSchema),
  combinedVerificationFailure: CombinedRemediationVerificationFailureSchema.optional(),
}).strict();

export type RemediationBatch = z.infer<typeof RemediationBatchSchema>;

export const RemediationReferenceSchema = RemediationBatchSchema.pick({ batchId: true, executionSpanId: true });
export type RemediationReference = z.infer<typeof RemediationReferenceSchema>;

export const RemediationPlanSchema = RemediationBatchSchema.omit({
  executionSpanId: true, lastPromotedCommit: true, lastPromotedTree: true, combinedVerificationFailure: true,
}).extend({
  packages: z.array(RemediationPackageSchema.pick({
    id: true, title: true, findingIds: true, targetUnits: true, affectedPaths: true,
  })),
});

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
  verificationId: z.string().optional(),
  gateReceiptId: z.string().optional(),
}).strict();

export type GateResult = z.infer<typeof GateResultSchema>;

export interface VerificationGate<TInput = unknown> {
  readonly name: string;
  readonly tier: GateTier;
  run(input: TInput): Promise<GateResult>;
}

export const ConvergenceFailureSignatureSchema = z.object({
  failedGateCount: z.number().int().nonnegative(),
  totalUniqueFindings: z.number().int().nonnegative(),
  signature: z.string().min(1),
}).strict();

export type ConvergenceFailureSignature = z.infer<typeof ConvergenceFailureSignatureSchema>;

/** Explicit serializable Cadre checkpoint state for Stage 4 (`aamf-migration/stage4`). */
export const Stage4FlowStateSchema = z.object({
  lastBatchId: z.string().min(1).optional(),
  activeBatch: RemediationReferenceSchema.optional(),
  consecutiveZeroEditRounds: z.number().int().nonnegative().default(0),
  consecutiveSameFailureWithEdits: z.number().int().nonnegative().default(0),
  previousFailureSig: ConvergenceFailureSignatureSchema.optional(),
  lastVerifiedTree: z.string().min(1).optional(),
  lastColdCertifiedTree: z.string().min(1).optional(),
  operatorOraclePassed: z.boolean().default(false),
  converged: z.boolean().default(false),
}).strict();

export type Stage4FlowState = z.infer<typeof Stage4FlowStateSchema>;

export const Stage5ObligationVerdictEvidenceSchema = z.object({
  treeOid: z.string().min(1),
  status: z.enum(['confirmed-fixed', 'invalid']),
  evidence: z.string().min(1),
  sourceParity: Stage4SourceParityEvidenceSchema.optional(),
}).strict();

export type Stage5ObligationVerdictEvidence = z.infer<typeof Stage5ObligationVerdictEvidenceSchema>;

export const Stage5AuditShardSnapshotSchema = z.object({
  shardId: z.string().min(1),
  assignedFiles: z.array(z.string()).optional(),
  discoveryPassesRun: z.number().int().nonnegative().default(0),
  lastAuditedTree: z.string().min(1).optional(),
  lastPassed: z.boolean(),
  discoveryPassed: z.boolean().optional(),
  pendingConfirmation: z.boolean().optional(),
  obligationVerdicts: z.record(z.string(), Stage5ObligationVerdictEvidenceSchema).optional(),
  lastCheckedFiles: z.array(z.string()),
  lastCheckedSymbols: z.array(z.string()),
}).strict();

export type Stage5AuditShardSnapshot = z.infer<typeof Stage5AuditShardSnapshotSchema>;

/** Finding closed as invalid during Stage 5 confirmation, carried to Pass 2 discovery to prevent re-raising. */
export const Stage5InvalidFindingSchema = z.object({
  findingId: z.string().min(1),
  evidence: z.string().min(1),
}).strict();

export type Stage5InvalidFinding = z.infer<typeof Stage5InvalidFindingSchema>;

/** Lightweight resolver bailout rationale forwarded to Stage 5 diff-anchored confirmation. */
export const Stage5ResolverFeedbackSchema = z.object({
  findingIds: z.array(z.string().min(1)).min(1),
  summary: z.string().min(1),
  round: z.number().int().positive(),
}).strict();

export type Stage5ResolverFeedback = z.infer<typeof Stage5ResolverFeedbackSchema>;

export const RemediationDecisionSchema = RemediationFindingAttemptSchema.omit({
  requiredPaths: true, retryVerification: true,
}).extend({
  invocationId: z.string().min(1),
  findings: z.array(RemediationFindingAttemptSchema.pick({ requiredPaths: true, retryVerification: true })
    .extend({ id: z.string().min(1) })).min(1),
  feedback: Stage5ResolverFeedbackSchema.optional(),
  scopeRequests: RemediationPackageSchema.shape.scopeRequests,
  verificationFailure: RemediationVerificationFailureSchema.optional(),
});
export type RemediationDecision = z.infer<typeof RemediationDecisionSchema>;

/** Explicit serializable Cadre checkpoint state for Stage 5 (`aamf-migration/stage5/<scope>`). */
export const Stage5FlowStateSchema = z.object({
  checkpointTree: z.string().min(1).optional(),
  auditShards: z.array(Stage5AuditShardSnapshotSchema).default([]),
  openFindings: z.array(GateFindingSchema).default([]),
  invalidFindings: z.array(Stage5InvalidFindingSchema).default([]),
  discoveryPass: z.number().int().nonnegative().default(0),
  lastDiscoveryTree: z.string().min(1).optional(),
  preRoundTree: z.string().min(1).optional(),
  needsConfirmation: z.boolean().default(false),
  confirmationCheckedFiles: z.array(z.string()).default([]),
  confirmationCheckedSymbols: z.array(z.string()).default([]),
  lastBatchId: z.string().min(1).optional(),
  activeBatch: RemediationReferenceSchema.optional(),
  combinedFailureBatchId: z.string().min(1).optional(),
  lastAuditedTree: z.string().min(1).optional(),
  lastAuditResult: GateResultSchema.optional(),
  consecutiveZeroBurndownRounds: z.number().int().nonnegative().default(0),
  previousOpenBlockingCount: z.number().int().nonnegative().optional(),
  previousOpenCriticalCount: z.number().int().nonnegative().optional(),
  converged: z.boolean().default(false),
}).strict();

export type Stage5FlowState = z.infer<typeof Stage5FlowStateSchema>;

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
  apiRequestId: z.string().min(1).optional(),
  targetPath: z.string().min(1).optional(),
  packageName: z.string().min(1).optional(),
  taskAuthoredTreeOid: z.string().min(1).optional(),
  consumedUnitCommit: z.string().min(1).optional(),
  certificatePlanHash: z.string().min(1).optional(),
  certificationGateCount: z.number().int().nonnegative().optional(),
  obligationEffects: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('source-file'), id: z.string().min(1) }).strict(),
    z.object({ kind: z.literal('audit-debt'), id: z.string().min(1) }).strict(),
    z.object({ kind: z.literal('skeleton-placeholder'), id: z.string().min(1), originTask: z.string().min(1).optional() }).strict(),
  ])).optional(),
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
  candidateTreeOid: z.string().min(1).optional(),
  resultTreeOid: z.string().min(1),
  taskBinding: z.object({ ownedPaths: z.array(z.string()), dependsOn: z.array(z.string()) }).strict().optional(),
  prerequisiteReceipts: z.array(z.string().min(1)),
  authoredDelta: AuthoredDeltaSchema,
  wiringPaths: z.array(z.string().min(1)),
  gateEvidence: z.array(GateResultSchema),
  /** Exact decisions accepted with this publication, in frozen package order. */
  remediation: z.object({
    batchId: z.string().min(1),
    packages: z.array(RemediationDecisionSchema).min(1),
  }).strict().optional(),
  /** Crash-recovery metadata embedded on `unit-publish` and `api-evolution` receipts. */
  unitMeta: ReceiptUnitMetadataSchema.optional(),
  timestamp: z.string().min(1),
}).strict();

export type PromotionReceipt = z.infer<typeof PromotionReceiptSchema>;

export const DeclarativeWiringDeltaSchema = z.object({
  exports: z.array(z.string().min(1)).optional(),
  modules: z.array(z.string().min(1)).optional(),
  manifestDeps: z.record(z.string().min(1), z.string().min(1)).optional(),
  /** Pack-supported safe entries: Rust features; JavaScript/TypeScript scripts and engines. */
  manifestEntries: z.record(z.string().min(1), z.unknown()).optional(),
}).strict();

export type DeclarativeWiringDelta = z.infer<typeof DeclarativeWiringDeltaSchema>;

export const ApiChangeRequestSchema = z.object({
  targetUnit: z.string().min(1),
  kind: z.enum(['additive', 'breaking']),
  reason: z.string().min(1),
  proposedApi: z.string().min(1),
  referencedTargetPaths: z.array(z.string().min(1)).optional(),
}).strict();
export type ApiChangeRequest = z.infer<typeof ApiChangeRequestSchema>;

export const UnitAuditWipSchema = z.object({
  checkpointTree: z.string().min(1),
  round: z.number().int().nonnegative(),
  frozenFindings: z.array(GateFindingSchema),
  remainingFindings: z.array(GateFindingSchema),
  waveBaseTree: z.string().min(1),
  shardReceipts: z.array(GateResultSchema),
  pendingApiChangeRequests: z.array(ApiChangeRequestSchema).optional(),
  shardAssignments: z.array(z.object({
    shardIndex: z.number().int().nonnegative(),
    totalShards: z.number().int().positive(),
    label: z.string(),
    files: z.array(z.string()),
    estimatedLines: z.number().nonnegative(),
  }).strict()).optional(),
  groups: z.array(z.object({
    id: z.string().min(1),
    findingIds: z.array(z.string().min(1)),
    repairPaths: z.array(z.string().min(1)),
    status: z.enum(['pending', 'landed', 'failed']),
    candidateTree: z.string().min(1).optional(),
    failure: z.string().optional(),
  }).strict()),
}).strict();
export type UnitAuditWip = z.infer<typeof UnitAuditWipSchema>;

export const UnitWipStateSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  planHash: z.string().min(1),
  unitId: z.string().min(1),
  mode: z.enum(['stateful-unit-branch', 'wide-unit']),
  forkCommit: z.string().min(1),
  forkTreeOid: z.string().min(1),
  dependencyVersions: z.record(z.string().min(1), z.string().min(1)),
  zeroSpine: z.boolean(),
  auditWip: UnitAuditWipSchema.optional(),
  updatedAt: z.string().min(1),
}).strict();

export type UnitWipState = z.infer<typeof UnitWipStateSchema>;

export const UnitWorkSchema = z.object({
  kind: z.enum(['task', 'spine', 'integrate']),
  taskId: z.string().min(1),
  wiringDelta: DeclarativeWiringDeltaSchema.optional(),
  dischargedObligationIds: z.array(z.string().min(1)).optional(),
  auditedFileBlobs: z.record(z.string().min(1), z.string().min(1)).optional(),
  deferredParallelTestRaceNote: z.string().min(1).optional(),
}).strict();
export type UnitWork = z.infer<typeof UnitWorkSchema>;

export interface UnitRevision {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly state: UnitWipState;
  readonly work: readonly (UnitWork & { readonly commitOid: string })[];
}

// ─── Invocation Accounting ───────────────────────────────────────────────────

export const InvocationStatusSchema = z.enum(['ok', 'failed', 'cancelled']);

export type InvocationStatus = z.infer<typeof InvocationStatusSchema>;

export const InvocationUsageStatusSchema = z.enum(['complete', 'partial', 'unavailable']);

export type InvocationUsageStatus = z.infer<typeof InvocationUsageStatusSchema>;

export const InvocationUsageByModelEntrySchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cachedInput: z.number().int().nonnegative().optional(),
  cacheWriteInput: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative(),
}).strict();

export const InvocationUsageByModelSchema = z.record(
  z.string().min(1),
  InvocationUsageByModelEntrySchema,
);

const PromptSegmentSchema = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
}).strict();

export const InvocationDispatchSchema = z.object({
  backend: z.enum(['copilot', 'claude-code', 'replay']),
  job: z.string().min(1),
  scope: z.string().optional(),
  subjectTree: z.string().optional(),
  modelTier: ModelTierSchema,
  modelAttempt: z.number().int().positive(),
  effort: z.string().optional(),
  context: z.string().optional(),
  retryKind: z.enum(['localized-fix', 'full']).optional(),
  retryCause: z.enum(['transport', 'rate-limit', 'schema', 'semantic', 'evidence']).optional(),
  previousInvocationId: z.string().optional(),
  toolPolicySha256: z.string().regex(/^[a-f0-9]{64}$/),
  system: PromptSegmentSchema,
  unit: PromptSegmentSchema,
  prefix: PromptSegmentSchema,
  rendered: PromptSegmentSchema,
  queueWaitMs: z.number().nonnegative(),
  gateWaitMs: z.number().nonnegative(),
  backoffMs: z.number().nonnegative(),
}).strict();

export const InvocationMeasurementSchema = z.object({
  cliVersion: z.string().optional(),
  failureKind: z.enum(['semantic', 'schema', 'transport', 'rate-limit', 'safety-refusal',
    'malformed-request', 'timeout', 'cancelled', 'cli']).optional(),
  counters: z.object({
    input: z.boolean(), output: z.boolean(), read: z.boolean(), write: z.boolean(),
  }).strict(),
  cacheWriteCostUsd: z.number().nonnegative().optional(),
}).strict();

export const InvocationRecordSchema = z.object({
  id: z.string().min(1),
  generation: z.number().int().nonnegative(),
  stage: z.number().int().nonnegative(),
  role: AgentRoleSchema,
  taskId: z.string().min(1).optional(),
  unitId: z.string().min(1).optional(),
  model: z.string().min(1),
  requestedModel: z.string().min(1).optional(),
  attempt: z.number().int().min(1),
  inputTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative(),
  usageStatus: InvocationUsageStatusSchema.optional(),
  usageByModel: InvocationUsageByModelSchema.optional(),
  dispatch: InvocationDispatchSchema.optional(),
  measurement: InvocationMeasurementSchema.optional(),
  costUsd: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
  transportRetries: z.number().int().nonnegative(),
  status: InvocationStatusSchema,
  error: z.string().optional(),
  createdAt: z.string().min(1),
}).strict();

export type InvocationRecord = z.infer<typeof InvocationRecordSchema>;
