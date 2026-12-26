import { classifyStep, type StepKind } from '../../policy/observations.ts';
import type { FlowGroup, FlowNode, State } from '../model.ts';
import type { Snapshot } from '../projection.ts';

type Item<K extends keyof Snapshot> = Snapshot[K] extends readonly (infer T)[] ? T : never;

export interface Ctx {
  run: Snapshot;
  live: boolean;
  latest: number;
  now: number;
  attempts: Map<number, Item<'attempts'>>;
  sessions: Map<string, Item<'sessions'>>;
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
  for (const s of run.sessions) latest = Math.max(latest, s.started, s.ended ?? 0);
  const active = live && (run.liveness === 'running' || run.flow.nodes.some(n => n.state === 'running'));
  return {
    run, live, latest, now: active ? Math.max(latest, Date.now()) : latest,
    attempts: new Map(run.attempts.map(a => [a.id, a])),
    sessions: new Map(run.sessions.map(s => [s.id, s])),
    nodes: new Map(run.flow.nodes.map(n => [n.id, n])),
    groups: new Map(run.flow.groups.map(g => [g.id, g])),
    invocations: Map.groupBy(run.invocations, i => i.attempt),
    assignments: Map.groupBy(run.assignments, a => a.attempt),
    gates: Map.groupBy(run.gates, g => g.attempt),
    findings: Map.groupBy(run.findings, f => f.attempt),
    manifest: Map.groupBy(run.manifest, m => m.attempt),
  };
}

export function running(c: Ctx, attempt: { ended: number | null; session: string }) {
  return attempt.ended === null && attempt.session === c.run.owner;
}

export function end(c: Ctx, attempt: { ended: number | null; session: string }): number | null {
  return attempt.ended ?? (running(c, attempt) ? c.now : null);
}

export function sessionState(c: Ctx, s: Item<'sessions'>): Extract<State, 'done' | 'running' | 'unknown' | 'failed' | 'interrupted'> {
  if (s.outcome === null) {
    if (s.id === c.run.owner && c.run.liveness === 'running') return 'running';
    if (s.id === c.run.owner && c.run.liveness === 'stopped') return 'interrupted';
    return 'unknown';
  }
  if (s.ended === null) return s.outcome === 'interrupted' ? 'interrupted' : 'unknown';
  if (s.outcome === 'failed' || s.outcome === 'blocked') return 'failed';
  return s.outcome === 'cancelled' ? 'interrupted' : 'done';
}

export interface StepOrdinal {
  kind: StepKind;
  label: string;
  note: string | null;
  retry: boolean;
}

export function gateStatus(g: { passed: number | boolean; skipped?: number | boolean }) {
  return g.skipped ? { label: 'skipped', tone: 'neutral' as const }
    : g.passed ? { label: 'pass', tone: 'ok' as const }
    : { label: 'fail', tone: 'bad' as const };
}

export function ordinals(c: Ctx, ids: readonly number[]): StepOrdinal[] {
  const seenAgentWork = new Set<string>();
  const seenDeterministicWork = new Set<string>();
  let agentIndex = 0;
  return ids.map(id => {
    const attempt = c.attempts.get(id);
    const hasAgent = (c.assignments.get(id)?.length ?? 0) > 0 || (c.invocations.get(id)?.length ?? 0) > 0;
    const step = attempt ? classifyStep(attempt, hasAgent) : { kind: 'agent' as const, label: 'Attempt', detail: null };
    const work = attempt?.work;
    if (step.kind === 'deterministic') {
      const retry = work !== undefined && seenDeterministicWork.has(work);
      if (work !== undefined) seenDeterministicWork.add(work);
      return { kind: 'deterministic', label: step.label, note: retry ? 'retry' : step.detail, retry };
    }
    agentIndex++;
    const retry = work !== undefined && seenAgentWork.has(work);
    const note = retry ? 'retry' : seenAgentWork.size > 0 ? 'new inputs' : step.detail;
    if (work !== undefined) seenAgentWork.add(work);
    return { kind: 'agent', label: `${step.label} ${agentIndex}`, note, retry };
  });
}

export function summarizeSteps(c: Ctx, ids: readonly number[]) {
  const steps = ordinals(c, ids);
  let attempts = 0;
  let deterministic = 0;
  let retries = 0;
  for (const step of steps) {
    if (step.kind === 'deterministic') deterministic++;
    else {
      attempts++;
      if (step.retry) retries++;
    }
  }
  return { steps, attempts, deterministic, retries };
}

export function wall(c: Ctx, n: { state: string; started: number | null; ended: number | null }): number | null {
  if (n.started === null) return null;
  if (n.ended !== null) return n.ended - n.started;
  return n.state === 'running' ? c.now - n.started : null;
}

export function active(c: Ctx, ids: readonly number[]): number {
  let total = 0;
  for (const id of ids) {
    const a = c.attempts.get(id);
    if (a && a.ended !== null) total += a.ended - a.started;
    else if (a && running(c, a)) total += c.now - a.started;
  }
  return total;
}
