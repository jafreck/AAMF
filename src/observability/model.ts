import type { MigrationPhase, SessionLiveness, StageIndex } from '../policy/observations.ts';
import type { Usage } from '../reporting/usage.ts';
import type { StepDetail } from '../state/read-model.ts';

export type { Sum, Usage } from '../reporting/usage.ts';

export type State = 'done' | 'running' | 'failed' | 'interrupted' | 'ready' | 'waiting' | 'unknown';

export interface RunInvalidation {
  availability: string;
  runId: string | null;
  revision: number | null;
  liveness?: SessionLiveness;
  phase?: MigrationPhase | null;
  stage?: StageIndex | null;
}
export interface DetailMarker { runId: string; revision: number }
export const detailHeaders = { runId: 'X-Run-Id', revision: 'X-Run-Revision' } as const;

export type Stage = StageIndex;

export type Kind = 'source' | 'proposal' | 'scaffold' | 'task' | 'integrate' | 'publish' | 'check' | 'resolve' | 'accept'
  | 'round' | 'shard' | 'repair' | 'verified' | 'e2e' | 'docs' | 'final';

export interface FlowNode {
  id: string;
  kind: Kind;
  stage: Stage;
  group: string;
  label: string;
  caption: string;
  state: State;
  outcome: string | null;
  attempts: number[];
  retries: number;
  fanout: number;
  findings: number;
  usage: Usage;
  started: number | null;
  ended: number | null;
  acceptance: number | null;
}

export interface FlowGroup {
  id: string;
  kind: 'setup' | 'unit' | 'stage';
  stage: Stage;
  label: string;
  caption: string;
  state: State;
  done: number;
  total: number;
  attempts: number[];
  retries: number;
  findings: number;
  usage: Usage;
  started: number | null;
  ended: number | null;
}

export interface FlowEdge { from: string; to: string }

export interface StageSummary {
  stage: Stage;
  label: string;
  target: string | null;
  state: State;
  attempts: number[];
  retries: number;
  usage: Usage;
  started: number | null;
  ended: number | null;
}

export interface Flow {
  groups: FlowGroup[];
  nodes: FlowNode[];
  links: FlowEdge[];
  deps: FlowEdge[];
  stages: StageSummary[];
}

export { maxAttempts } from '../policy/observations.ts';
export type { StepDetail } from '../state/read-model.ts';
export interface BoundedStepDetail extends StepDetail {
  truncated?: boolean;
}
