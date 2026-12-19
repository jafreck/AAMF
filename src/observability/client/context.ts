import type { FlowGroup, FlowNode } from '../model.ts';
import type { Snapshot } from '../projection.ts';

type Item<K extends keyof Snapshot> = Snapshot[K] extends readonly (infer T)[] ? T : never;

// Indexes over one snapshot, rebuilt on every revision.
export interface Ctx {
  run: Snapshot;
  live: boolean;
  // The latest recorded timestamp. Open attempts that nothing owns end here.
  latest: number;
  // The right edge of a span the live session is still running.
  now: number;
  attempts: Map<number, Item<'attempts'>>;
  nodes: Map<string, FlowNode>;
  groups: Map<string, FlowGroup>;
  invocations: Map<number, Item<'invocations'>[]>;
  assignments: Map<number, Item<'assignments'>[]>;
  gates: Map<number, Item<'gates'>[]>;
  findings: Map<number, Item<'findings'>[]>;
  manifest: Map<number, Item<'manifest'>[]>;
}

export function context(run: Snapshot, live: boolean): Ctx {
  let latest = 0;
  for (const a of run.attempts) latest = Math.max(latest, a.started, a.ended ?? 0);
  for (const i of run.invocations) latest = Math.max(latest, i.started ?? 0, i.ended ?? 0);
  return {
    run, live, latest, now: live ? Math.max(latest, Date.now()) : latest,
    attempts: new Map(run.attempts.map(a => [a.id, a])),
    nodes: new Map(run.flow.nodes.map(n => [n.id, n])),
    groups: new Map(run.flow.groups.map(g => [g.id, g])),
    invocations: Map.groupBy(run.invocations, i => i.attempt),
    assignments: Map.groupBy(run.assignments, a => a.attempt),
    gates: Map.groupBy(run.gates, g => g.attempt),
    findings: Map.groupBy(run.findings, f => f.attempt),
    manifest: Map.groupBy(run.manifest, m => m.attempt),
  };
}

// An attempt is running while the live session that owns it has not closed it.
export function running(c: Ctx, attempt: { ended: number | null; session: string }) {
  return attempt.ended === null && attempt.session === c.run.owner;
}

export function end(c: Ctx, attempt: { ended: number | null; session: string }) {
  return attempt.ended ?? (running(c, attempt) ? c.now : c.latest);
}

// Wall time from the first start to the last end. A running node extends to now;
// an interrupted node has no known end.
export function wall(c: Ctx, n: { state: string; started: number | null; ended: number | null }): number | null {
  if (n.started === null) return null;
  if (n.ended !== null) return n.ended - n.started;
  return n.state === 'running' ? c.now - n.started : null;
}

// The time an attempt kept working: the sum of its closed attempt spans.
export function active(c: Ctx, ids: readonly number[]): number {
  let total = 0;
  for (const id of ids) {
    const a = c.attempts.get(id);
    if (a && a.ended !== null) total += a.ended - a.started;
    else if (a && running(c, a)) total += c.now - a.started;
  }
  return total;
}
