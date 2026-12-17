import { z } from 'zod';
import {
  ArchitectureProposalSchema,
  ProposalBoundaryReviewSchema,
  type ArchitectureProposal,
  type ProposalBoundaryReview,
} from '../../analysis/index.js';
import type { ObservabilityReport } from '../../observability/index.js';
import {
  AssuranceLevelSchema,
  FrozenPlanSchema,
  ObligationRecordSchema,
  SafePointRecordSchema,
  UnitCertificateSchema,
  type AssuranceLevel,
  type FrozenPlan,
  type UnitCertificate,
} from '../../spec/index.js';
import type { PreflightReport } from './preflight.js';

export type StopBoundary =
  | 'plan'
  | 'skeleton'
  | 'oracle'
  | 'verified'
  | 'final'
  | `unit:${string}`;

export type RuntimeRunStatus = 'completed' | 'stopped' | 'dry-run';

export interface RuntimeRunResult {
  readonly runId: string;
  readonly generation: number;
  readonly status: RuntimeRunStatus;
  readonly stoppedAt?: StopBoundary;
  readonly stopReason?: string;
  readonly preflight?: PreflightReport;
  readonly stage0?: Stage0Output;
  readonly stage1?: Stage1Output;
  readonly stage2?: Stage2Output;
  readonly stage3?: Stage3Output;
  readonly stage4?: Stage4Output;
  readonly stage5?: Stage5Output;
}

export interface ParsedStopBoundary {
  readonly kind: 'plan' | 'skeleton' | 'unit' | 'oracle' | 'verified' | 'final';
  readonly unitId?: string;
}

export function parseStopBoundary(raw?: StopBoundary): ParsedStopBoundary {
  if (!raw || raw === 'final') return { kind: 'final' };
  if (raw === 'plan' || raw === 'skeleton' || raw === 'oracle' || raw === 'verified') {
    return { kind: raw };
  }
  if (raw.startsWith('unit:')) {
    const unitId = raw.slice('unit:'.length).trim();
    if (!unitId) {
      throw new Error(`Invalid stop boundary "${raw}": unit ID must be non-empty`);
    }
    return { kind: 'unit', unitId };
  }
  throw new Error(`Unsupported stop boundary: "${String(raw)}"`);
}

export const Stage0OutputSchema = z.object({
  safePointCommit: z.string().min(1),
  safePointTree: z.string().min(1),
  fingerprint: z.string().min(1),
  obligationsSeeded: z.number().int().nonnegative(),
  oracleBaselineDir: z.string().min(1).optional(),
  oracleBaselineRef: z.string().min(1).optional(),
}).strict();

export interface Stage0Output {
  readonly safePointCommit: string;
  readonly safePointTree: string;
  readonly fingerprint: string;
  readonly obligationsSeeded: number;
  readonly oracleBaselineDir?: string;
  readonly oracleBaselineRef?: string;
}

export const Stage1OutputSchema = z.object({
  safePointCommit: z.string().min(1),
  safePointTree: z.string().min(1),
  proposal: ArchitectureProposalSchema,
  patternsMd: z.string(),
  charterMd: z.string(),
  boundaryReview: ProposalBoundaryReviewSchema.optional(),
  repairRounds: z.number().int().nonnegative(),
  unitCount: z.number().int().nonnegative(),
}).strict();

export interface Stage1Output {
  readonly safePointCommit: string;
  readonly safePointTree: string;
  readonly proposal: ArchitectureProposal;
  readonly patternsMd: string;
  readonly charterMd: string;
  readonly boundaryReview?: ProposalBoundaryReview;
  readonly repairRounds: number;
  readonly unitCount: number;
}

export const Stage2OutputSchema = z.object({
  safePointCommit: z.string().min(1),
  safePointTree: z.string().min(1),
  plan: FrozenPlanSchema,
  cacheKey: z.string().min(1).optional(),
  cacheSeedPromoted: z.boolean(),
}).strict();

export interface Stage2Output {
  readonly safePointCommit: string;
  readonly safePointTree: string;
  readonly plan: FrozenPlan;
  readonly cacheKey?: string;
  readonly cacheSeedPromoted: boolean;
}

export const Stage3OutputSchema = z.object({
  integratedTasks: z.array(z.string()),
  certifiedUnits: z.array(UnitCertificateSchema),
  safeCuts: z.array(z.string()),
  stoppedAtUnit: z.string().min(1).optional(),
}).strict();

export interface Stage3Output {
  readonly integratedTasks: readonly string[];
  readonly certifiedUnits: readonly UnitCertificate[];
  readonly safeCuts: readonly string[];
  readonly stoppedAtUnit?: string;
}

export const Stage4OutputSchema = z.object({
  oracleCommit: z.string().min(1),
  oracleTree: z.string().min(1),
  operatorOraclePassed: z.boolean(),
}).strict();

export interface Stage4Output {
  readonly oracleCommit: string;
  readonly oracleTree: string;
  readonly operatorOraclePassed: boolean;
}

const CostBreakdownSchema = z.object({
  costUsd: z.number(),
  inputTokens: z.number(),
  cachedTokens: z.number(),
  cacheWriteTokens: z.number(),
  outputTokens: z.number(),
  durationMs: z.number(),
  invocations: z.number(),
});

const UsageCoverageSchema = z.object({
  complete: z.number(),
  partial: z.number(),
  unavailable: z.number(),
  unknown: z.number(),
  pending: z.number().optional(),
});

const ClosureReportSchema = z.object({
  total: z.number(),
  discharged: z.number(),
  waived: z.number(),
  unverified: z.number(),
  open: z.number(),
  closed: z.boolean(),
  openIds: z.array(z.string()),
  unverifiedIds: z.array(z.string()),
  mismatchedTreeIds: z.array(z.string()),
});

export const ObservabilityReportSchema: z.ZodType<ObservabilityReport> = z.object({
  version: z.literal(2),
  revision: z.number().int().nonnegative().optional(),
  projectName: z.string(),
  runId: z.string(),
  generation: z.number().int().nonnegative(),
  planHash: z.string(),
  status: z.string(),
  generatedAt: z.string(),
  finalTreeOid: z.string(),
  assuranceLevel: AssuranceLevelSchema,
  assuranceReasons: z.array(z.string()),
  obligations: z.object({
    closure: ClosureReportSchema,
    unverifiedBuildProfiles: z.array(ObligationRecordSchema),
    unverifiedOther: z.array(ObligationRecordSchema),
    openObligations: z.array(ObligationRecordSchema),
    waivedObligations: z.array(ObligationRecordSchema),
  }),
  cost: z.object({
    costBasis: z.literal('estimated'),
    usageCoverage: UsageCoverageSchema,
    costUsd: z.number(),
    totalTokens: z.number(),
    inputTokens: z.number(),
    cachedTokens: z.number(),
    cacheWriteTokens: z.number(),
    outputTokens: z.number(),
    cacheHitRate: z.number(),
    totalInvocations: z.number(),
    byRole: z.record(z.string(), CostBreakdownSchema),
    byStage: z.record(z.string(), CostBreakdownSchema),
    byModel: z.record(z.string(), CostBreakdownSchema),
  }),
  execution: z.object({
    wallTimeMs: z.number(),
    mergeQueueWaitMs: z.number(),
    rebaseRetries: z.number(),
    discardedCandidates: z.number(),
    failedTaskAttempts: z.number().int().nonnegative(),
    effectiveParallelWidth: z.number(),
    serializationRatio: z.number(),
    totalUnits: z.number(),
    certifiedUnits: z.number(),
    provisionalUnits: z.number(),
    blockedUnits: z.number(),
    totalTasks: z.number(),
    integratedTasks: z.number(),
  }),
  safePoints: z.array(SafePointRecordSchema),
  unitCertificates: z.array(UnitCertificateSchema),
});

export const Stage5OutputSchema = z.object({
  verifiedCommit: z.string().min(1),
  verifiedTree: z.string().min(1),
  finalCommit: z.string().min(1),
  finalTree: z.string().min(1),
  assuranceLevel: AssuranceLevelSchema,
  assuranceReasons: z.array(z.string()),
  report: ObservabilityReportSchema,
  reportJsonPath: z.string().min(1),
  reportMarkdownPath: z.string().min(1),
  stoppedAtVerified: z.boolean(),
}).strict();

export interface Stage5Output {
  readonly verifiedCommit: string;
  readonly verifiedTree: string;
  readonly finalCommit: string;
  readonly finalTree: string;
  readonly assuranceLevel: AssuranceLevel;
  readonly assuranceReasons: readonly string[];
  readonly report: ObservabilityReport;
  readonly reportJsonPath: string;
  readonly reportMarkdownPath: string;
  readonly stoppedAtVerified: boolean;
}
