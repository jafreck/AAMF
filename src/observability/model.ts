import type { Usage } from '../reporting/usage.ts';

export type { Sum, Usage } from '../reporting/usage.ts';

export type State = 'done' | 'running' | 'failed' | 'interrupted' | 'ready' | 'waiting' | 'unknown';

export interface RunInvalidation { availability: string; runId: string | null; revision: number | null }
export interface DetailMarker { runId: string; revision: number }
export const detailHeaders = { runId: 'X-Run-Id', revision: 'X-Run-Revision' } as const;

export type Stage = 0 | 1 | 2 | 3 | 4 | 5;

export type Kind = 'source' | 'proposal' | 'scaffold' | 'task' | 'spine' | 'integrate' | 'publish' | 'check' | 'resolve' | 'accept'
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

export const maxAttempts = 64;

export interface AttemptDetail {
  id: number;
  feedback: string | null;
  assignments: {
    id: number;
    role: string;
    input: unknown;
    result: unknown;
    invocations: {
      id: string;
      model: string | null;
      started: number | null;
      ended: number | null;
      error: string | null;
      metadata: unknown;
      usage: unknown;
    }[];
  }[];
  gates: { verification: number; name: string; passed: boolean; exitCode: number | null; diagnostics: string | null }[];
  findings: { id: number; code: string; severity: string | null; category: string | null; message: string; paths: unknown }[];
}
