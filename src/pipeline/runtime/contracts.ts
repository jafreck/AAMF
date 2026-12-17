import type { ArchitectureProposal, ProposalBoundaryReview } from '../../analysis/index.js';
import type { ObservabilityReport } from '../../observability/index.js';
import type { AssuranceLevel, FrozenPlan, UnitCertificate } from '../../spec/index.js';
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

export interface Stage0Output {
  readonly safePointCommit: string;
  readonly safePointTree: string;
  readonly fingerprint: string;
  readonly obligationsSeeded: number;
  readonly oracleBaselineDir?: string;
  readonly oracleBaselineRef?: string;
}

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

export interface Stage2Output {
  readonly safePointCommit: string;
  readonly safePointTree: string;
  readonly plan: FrozenPlan;
  readonly cacheKey?: string;
  readonly cacheSeedPromoted: boolean;
}

export interface Stage3Output {
  readonly integratedTasks: readonly string[];
  readonly certifiedUnits: readonly UnitCertificate[];
  readonly safeCuts: readonly string[];
  readonly stoppedAtUnit?: string;
}

export interface Stage4Output {
  readonly oracleCommit: string;
  readonly oracleTree: string;
  readonly operatorOraclePassed: boolean;
}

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
