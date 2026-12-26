import { classifyStep, type StepKind } from '../../policy/observations.ts';
import type { FlowGroup, FlowNode, State } from '../model.ts';
import type { Snapshot } from '../projection.ts';

type Item<K extends keyof Snapshot> = Snapshot[K] extends readonly (infer T)[] ? T : never;

export interface Ctx {
  run: Snapshot;
  live: boolean;
  latest: number;
  now: number;
  steps: Map<number, Item<'steps'>>;
  sessions: Map<string, Item<'sessions'>>;
  nodes: Map<string, FlowNode>;
  groups: Map<string, FlowGroup>;
  invocations: Map<number, Item<'invocations'>[]>;
  gateRuns: Map<number, Item<'gateRuns'>[]>;
  findings: Map<number, Item<'findings'>[]>;
  outOfScopeEdits: Map<number, Item<'outOfScopeEdits'>[]>;
}

export function context(run: Snapshot, live: boolean): Ctx {
  let latest = 0;
  for (const s of run.steps) latest = Math.max(latest, s.startedAt, s.endedAt ?? 0);
  for (const i of run.invocations) latest = Math.max(latest, i.startedAt, i.endedAt ?? 0);
  for (const s of run.sessions) latest = Math.max(latest, s.started, s.ended ?? 0);
  const active = live && (run.liveness === 'running' || run.flow.nodes.some(n => n.state === 'running'));
  return {
    run,
    live,
    latest,
    now: active ? Math.max(latest, Date.now()) : latest,
    steps: new Map(run.steps.map(s => [s.id, s])),
    sessions: new Map(run.sessions.map(s => [s.id, s])),
    nodes: new Map(run.flow.nodes.map(n => [n.id, n])),
    groups: new Map(run.flow.groups.map(g => [g.id, g])),
    invocations: Map.groupBy(run.invocations, i => i.stepId),
    gateRuns: Map.groupBy(run.gateRuns, g => g.stepId),
    findings: Map.groupBy(run.findings, f => f.originStepId),
    outOfScopeEdits: Map.groupBy(run.outOfScopeEdits, e => e.stepId),
  };
}

export function running(c: Ctx, step: { endedAt: number | null; session: string }) {
  return step.endedAt === null && step.session === c.run.owner;
}

export function end(c: Ctx, step: { endedAt: number | null; session: string }): number | null {
  return step.endedAt ?? (running(c, step) ? c.now : null);
}

export function sessionState(c: Ctx, s: Item<'sessions'>): Extract<State, 'done' | 'running' | 'unknown' | 'failed' | 'interrupted'> {
  if (s.outcome === null) {
    if (s.id === c.run.owner && c.run.liveness === 'running') return 'running';
    if (s.id === c.run.owner && c.run.liveness === 'stopped') return 'interrupted';
    return 'unknown';
  }
  if (s.ended === null) return s.outcome === 'interrupted' ? 'interrupted' : 'unknown';
  if (s.outcome === 'failed' || s.outcome === 'blocked') return 'failed';
  if (s.outcome === 'paused' || s.outcome === 'cancelled' || s.outcome === 'interrupted') return 'interrupted';
  return 'done';
}

export interface StepOrdinal {
  kind: StepKind;
  label: string;
  note: string | null;
  retry: boolean;
}

export function gateStatus(g: { passed: boolean; skipped?: boolean; severity?: 'hard' | 'advisory' }) {
  if (g.skipped) return { label: 'skipped', tone: 'neutral' as const };
  if (g.passed) return { label: 'pass', tone: 'ok' as const };
  if (g.severity === 'advisory') return { label: 'advisory', tone: 'warn' as const };
  return { label: 'fail', tone: 'bad' as const };
}

export function ordinals(c: Ctx, ids: readonly number[]): StepOrdinal[] {
  const seenAgentKey = new Set<string>();
  const seenDetKey = new Set<string>();
  let agentIndex = 0;
  return ids.map(id => {
    const step = c.steps.get(id);
    const hasAgent = (c.invocations.get(id)?.length ?? 0) > 0;
    const info = step
      ? classifyStep({ name: step.name, outcome: step.outcome, kind: step.kind }, hasAgent)
      : { kind: 'agent' as const, label: 'Attempt', detail: null };
    const workKey = step ? `${step.kind}:${step.name}` : undefined;
    if (info.kind === 'deterministic') {
      const retry = workKey !== undefined && seenDetKey.has(workKey);
      if (workKey !== undefined) seenDetKey.add(workKey);
      return { kind: 'deterministic', label: info.label, note: retry ? 'retry' : info.detail, retry };
    }
    agentIndex++;
    const isRepair = step?.kind === 'task-repair' || step?.kind === 'verify-repair' || step?.kind === 'parity-repair';
    const retry = isRepair || (workKey !== undefined && seenAgentKey.has(workKey));
    const note = isRepair ? step.kind : retry ? 'retry' : step?.kind ?? info.detail;
    if (workKey !== undefined) seenAgentKey.add(workKey);
    return { kind: 'agent', label: `${info.label} ${agentIndex}`, note, retry };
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
    const s = c.steps.get(id);
    if (s && s.endedAt !== null) total += s.endedAt - s.startedAt;
    else if (s && running(c, s)) total += c.now - s.startedAt;
  }
  return total;
}
