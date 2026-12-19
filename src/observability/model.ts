// Wire types shared by the server projection and the browser client. Keep this
// file free of runtime imports so the client bundle can reference it.

// A measured total. `total` is null when no call reported the metric, and
// `samples` is how many calls contributed, so a missing measurement is never zero.
export interface Sum { total: number | null; samples: number }
export interface Usage { calls: number; input: Sum; output: Sum; cacheRead: Sum; cacheWrite: Sum; cost: Sum }

// done: an applicable acceptance exists. running: the live session owns an open
// attempt. interrupted: an open attempt belongs to a session that is not live.
// failed: the latest attempt closed without acceptance. ready and waiting: no
// attempt yet, with every prerequisite done or not.
export type State = 'done' | 'running' | 'failed' | 'interrupted' | 'ready' | 'waiting';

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
  // The latest attempt outcome, or a stage-specific result such as edited, no-edit, regressed or retained.
  outcome: string | null;
  // Attempts of the current generation, plus the earlier attempt behind an applicable acceptance.
  attempts: number[];
  // Attempts that ran work another attempt already ran. A new work id means new inputs, not a retry.
  retries: number;
  // Repair packages Cadre fanned out inside this node's retry attempts.
  fanout: number;
  findings: number;
  usage: Usage;
  started: number | null;
  ended: number | null;
  acceptance: number | null;
}

export interface FlowGroup {
  id: string;
  // setup holds stages 0 to 2, one node each.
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
  // The graph item that shows this stage: a setup node, or a stage group. Null for the units of stage 3.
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
  // Edges between nodes inside one group.
  links: FlowEdge[];
  // Edges between groups: setup to the units it releases, unit prerequisites, then the stage order.
  deps: FlowEdge[];
  stages: StageSummary[];
}

// Private per-attempt text. It is served only by the live loopback server, never
// embedded in the snapshot, the report or the static page. The ledger stores the
// brief, the structured result and the gate output, not a raw model transcript.
// One request may ask for at most this many attempts.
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
