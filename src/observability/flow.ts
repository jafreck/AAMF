import { classifyStep } from '../policy/observations.ts';
import { usage, type UsageCall } from '../policy/usage.ts';
import type {
  CheckpointRecord,
  FindingRecord,
  InvocationRecord,
  OutOfScopeEditRecord,
  PlanRecord,
  StepRecord,
  TaskStateRecord,
  UnitStateRecord,
} from '../state/read-model.ts';
import type { Flow, FlowEdge, FlowGroup, FlowNode, Kind, Stage, StageSummary, State } from './model.ts';

export interface FlowFacts {
  generation: number;
  owner: string | null;
  activePlan: PlanRecord | null;
  checkpoints: readonly CheckpointRecord[];
  unitStates: readonly UnitStateRecord[];
  taskStates: readonly TaskStateRecord[];
  steps: readonly StepRecord[];
  invocations: readonly InvocationRecord[];
  findings: readonly FindingRecord[];
  outOfScopeEdits: readonly OutOfScopeEditRecord[];
}

export { usage } from '../policy/usage.ts';

const unsuccessful = new Set(['failed', 'cancelled']);
const pausedOrEscalated = new Set(['paused', 'escalated', 'interrupted']);
const stageNames = ['Source', 'Proposal', 'Scaffold', 'Units', 'Oracle', 'Parity'];
const setup = [['init', 'source'], ['plan', 'proposal'], ['skeleton', 'scaffold']] as const;

function rollup(states: readonly State[]): State {
  if (states.length && states.every(s => s === 'done')) return 'done';
  for (const s of ['running', 'failed', 'interrupted'] as const) if (states.includes(s)) return s;
  return states.includes('ready') ? 'ready' : 'waiting';
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const ids = (rows: readonly StepRecord[]) => rows.map(a => a.id);

function toUsageCall(call: InvocationRecord): UsageCall {
  return {
    input: call.inputTokens,
    output: call.outputTokens,
    cacheRead: call.cacheRead,
    cacheWrite: call.cacheWrite,
    cost: call.cost,
  };
}

export function flow(f: FlowFacts): Flow {
  const { generation, activePlan } = f;
  const plan = activePlan?.plan ?? null;
  const scoped = f.steps.filter(s => s.generation === generation);
  const byStage = Map.groupBy(scoped, s => s.stage);
  const calls = Map.groupBy(f.invocations, c => c.stepId);
  const found = Map.groupBy(f.findings.filter(x => x.generation === generation), x => x.originStepId);
  const spilloversByStep = Map.groupBy(f.outOfScopeEdits.filter(x => x.generation === generation), x => x.stepId);
  const checkpointByName = new Map(f.checkpoints.map(c => [c.name, c]));
  const unitStateById = new Map(f.unitStates.map(u => [u.unitId, u]));
  const taskStateByKey = new Map(f.taskStates.map(t => [`${t.unitId}:${t.taskId}`, t]));

  const nodes = new Map<string, FlowNode>();
  const rowsOf = new Map<string, StepRecord[]>();
  const members = new Map<string, FlowNode[]>();
  const links: FlowEdge[] = [];
  const deps: FlowEdge[] = [];
  const pending = new Set<string>();

  function measure(rows: readonly StepRecord[]) {
    let started: number | null = null;
    let ended: number | null = null;
    let open = false;
    let findings = 0;
    const seenAgentKey = new Set<string>();
    let retries = 0;
    for (const s of rows) {
      started = started === null ? s.startedAt : Math.min(started, s.startedAt);
      if (s.endedAt === null) open = true;
      else ended = ended === null ? s.endedAt : Math.max(ended, s.endedAt);
      findings += found.get(s.id)?.length ?? 0;
      const hasAgent = (calls.get(s.id)?.length ?? 0) > 0;
      if (classifyStep({ name: s.name, outcome: s.outcome, kind: s.kind }, hasAgent).kind === 'agent') {
        const key = `${s.kind}:${s.name}`;
        if (s.kind === 'task-repair' || s.kind === 'verify-repair' || s.kind === 'parity-repair') retries++;
        else if (seenAgentKey.has(key)) retries++;
        else seenAgentKey.add(key);
      }
    }
    return {
      usage: usage(rows.flatMap(s => (calls.get(s.id) ?? []).map(toUsageCall))),
      retries,
      findings,
      started,
      ended: open ? null : ended,
    };
  }

  function observe(rows: readonly StepRecord[]): State | null {
    const latest = rows.at(-1);
    if (!latest) return null;
    if (latest.outcome === null) return latest.session === f.owner ? 'running' : 'interrupted';
    if (pausedOrEscalated.has(latest.outcome)) return 'interrupted';
    return unsuccessful.has(latest.outcome) ? 'failed' : null;
  }

  interface Spec {
    id: string;
    kind: Kind;
    stage: Stage;
    group: string;
    label: string;
    caption?: string;
    steps?: readonly StepRecord[];
    acceptance?: number | null;
    state?: State | null;
    outcome?: string | null;
    findings?: number;
    fanout?: number;
  }

  function node(spec: Spec): FlowNode {
    const rows = [...spec.steps ?? []].sort((a, b) => a.id - b.id);
    const m = measure(rows);
    const acceptance = spec.acceptance ?? null;
    const state = spec.state === undefined ? (acceptance !== null ? 'done' : observe(rows)) : spec.state;
    const fanout = spec.fanout ?? rows.reduce((n, s) => n + (spilloversByStep.get(s.id)?.length ?? 0), 0);
    const out: FlowNode = {
      id: spec.id,
      kind: spec.kind,
      stage: spec.stage,
      group: spec.group,
      label: spec.label,
      caption: spec.caption ?? '',
      state: state ?? 'waiting',
      outcome: spec.outcome === undefined ? rows.at(-1)?.outcome ?? null : spec.outcome,
      attempts: ids(rows),
      retries: m.retries,
      fanout,
      findings: spec.findings ?? m.findings,
      usage: m.usage,
      started: m.started,
      ended: m.ended,
      acceptance,
    };
    nodes.set(out.id, out);
    rowsOf.set(out.id, rows);
    const own = members.get(out.group);
    if (own) own.push(out);
    else members.set(out.group, [out]);
    if (state === null) pending.add(out.id);
    return out;
  }

  const link = (from: string, to: string) => links.push({ from, to });

  function group(
    id: string,
    kind: FlowGroup['kind'],
    stage: Stage,
    label: string,
    caption: string,
    state: State,
    rows: readonly StepRecord[],
  ): FlowGroup {
    const own = members.get(id) ?? [];
    const m = measure(rows);
    return {
      id,
      kind,
      stage,
      label,
      caption,
      state,
      done: own.filter(n => n.state === 'done').length,
      total: own.length,
      attempts: ids(rows),
      retries: m.retries,
      findings: m.findings,
      usage: m.usage,
      started: m.started,
      ended: m.ended,
    };
  }

  const units = plan?.units ?? [];
  const taskCount = units.reduce((n, u) => n + u.tasks.length, 0);
  setup.forEach(([name, kind], stage) => {
    const cp = checkpointByName.get(name);
    node({
      id: name,
      kind,
      stage: stage as Stage,
      group: 'setup',
      label: kind,
      caption: name === 'skeleton' && plan ? `${name} · ${plural(units.length, 'unit')} · ${plural(taskCount, 'task')}` : name,
      steps: byStage.get(stage),
      acceptance: cp?.id ?? null,
    });
    if (stage) link(setup[stage - 1][0], name);
  });

  const unitDone = (unitId: string) => checkpointByName.has(`unit:${unitId}`) || unitStateById.get(unitId)?.phase === 'done';
  const stage3 = byStage.get(3) ?? [];

  for (const unit of units) {
    const groupId = `unit:${unit.id}`;
    const uState = unitStateById.get(unit.id);
    const unitSteps = stage3.filter(s => s.unitId === unit.id);
    const verifySteps = unitSteps.filter(s => s.taskId === null && (s.kind === 'implement' || s.kind === 'verify' || s.kind === 'verify-repair' || s.kind === 'reverify'));
    const paritySteps = unitSteps.filter(s => s.taskId === null && (s.kind === 'parity-audit' || s.kind === 'parity-repair' || s.kind === 'merge' || s.kind === 'replan'));
    const unitCp = checkpointByName.get(groupId);

    for (const task of unit.tasks) {
      const tState = taskStateByKey.get(`${unit.id}:${task.id}`);
      const taskSteps = unitSteps.filter(s => s.taskId === task.id);
      const where = task.paths[0] ?? '';
      const pathLabel = task.paths.length > 1 ? `${where} +${task.paths.length - 1}` : where;
      const spilloverCount = taskSteps.reduce((n, s) => n + (spilloversByStep.get(s.id)?.length ?? 0), 0);
      const caption = spilloverCount > 0 ? `${pathLabel} · ${plural(spilloverCount, 'spillover')}` : pathLabel;
      let taskNodeState: State | null = null;
      let taskOutcome: string | null | undefined = undefined;
      if (tState?.status === 'done') {
        taskNodeState = 'done';
        taskOutcome = 'completed';
      } else if (tState?.status === 'paused' || tState?.status === 'escalated') {
        taskNodeState = 'interrupted';
        taskOutcome = tState.status;
      } else if (tState?.status === 'running' || tState?.status === 'audited') {
        taskNodeState = observe(taskSteps) ?? 'running';
      } else {
        taskNodeState = observe(taskSteps);
      }
      node({
        id: `task:${task.id}`,
        kind: 'task',
        stage: 3,
        group: groupId,
        label: task.id,
        caption,
        steps: taskSteps,
        state: taskNodeState,
        outcome: taskOutcome,
        fanout: spilloverCount,
      });
    }

    const verifyId = `verify:${unit.id}`;
    const parityId = `parity:${unit.id}`;
    const verifyDone = uState?.phase === 'auditing' || uState?.phase === 'done' || unitCp !== undefined;
    const verifyFanout = verifySteps.filter(s => s.kind === 'verify-repair').length;
    node({
      id: verifyId,
      kind: 'integrate',
      stage: 3,
      group: groupId,
      label: 'verify',
      caption: uState?.needsReverify ? `${unit.root} · reverify` : unit.root,
      steps: verifySteps,
      state: verifyDone ? 'done' : uState?.phase === 'verifying' ? (observe(verifySteps) ?? 'running') : observe(verifySteps),
      outcome: verifyDone ? 'completed' : undefined,
      fanout: verifyFanout,
    });

    const parityFanout = paritySteps.filter(s => s.kind === 'parity-repair').length;
    const parityDone = unitCp !== undefined || uState?.phase === 'done';
    node({
      id: parityId,
      kind: 'publish',
      stage: 3,
      group: groupId,
      label: 'parity',
      caption: uState?.phase === 'paused' || uState?.phase === 'escalated' ? uState.phase : 'audit & merge',
      steps: paritySteps,
      acceptance: unitCp?.id ?? null,
      state: parityDone
        ? 'done'
        : uState?.phase === 'auditing'
          ? (observe(paritySteps) ?? 'running')
          : uState?.phase === 'paused' || uState?.phase === 'escalated'
            ? 'interrupted'
            : observe(paritySteps),
      outcome: parityDone ? 'completed' : uState?.phase === 'paused' || uState?.phase === 'escalated' ? uState.phase : undefined,
      fanout: parityFanout,
    });

    const local = new Set(unit.tasks.map(t => t.id));
    const hasDownstream = new Set(unit.tasks.flatMap(t => t.dependsOn.filter(d => local.has(d))));
    for (const task of unit.tasks) {
      for (const dep of task.dependsOn.filter(d => local.has(d))) link(`task:${dep}`, `task:${task.id}`);
      if (!hasDownstream.has(task.id)) link(`task:${task.id}`, verifyId);
    }
    link(verifyId, parityId);
    for (const dep of unit.dependsOn) deps.push({ from: `unit:${dep}`, to: groupId });
  }

  const stage4 = (byStage.get(4) ?? []).sort((a, b) => a.id - b.id);
  const oracleCp = checkpointByName.get('oracle');
  const stage4Nodes: FlowNode[] = [];
  if (stage4.length) {
    let verifyIndex = 0;
    let repairIndex = 0;
    let previousIds: string[] = [];
    for (let i = 0; i < stage4.length; i++) {
      const s = stage4[i];
      if (s.kind === 'verify-repair') {
        const batch: StepRecord[] = [s];
        while (i + 1 < stage4.length && stage4[i + 1].kind === 'verify-repair') batch.push(stage4[++i]);
        const batchIds: string[] = [];
        for (const item of batch) {
          repairIndex++;
          const n = node({
            id: `resolve:${item.id}`,
            kind: 'resolve',
            stage: 4,
            group: 'stage:4',
            label: `repair ${repairIndex}`,
            caption: item.name,
            steps: [item],
            state: item.outcome === 'completed' ? 'done' : observe([item]),
          });
          for (const prev of previousIds) link(prev, n.id);
          stage4Nodes.push(n);
          batchIds.push(n.id);
        }
        previousIds = batchIds;
      } else {
        verifyIndex++;
        const passed = s.outcome === 'completed';
        const n = node({
          id: `check:${s.id}`,
          kind: 'check',
          stage: 4,
          group: 'stage:4',
          label: `verify ${verifyIndex}`,
          caption: s.name,
          steps: [s],
          acceptance: passed && oracleCp?.stepId === s.id ? oracleCp.id : null,
          state: passed ? 'done' : observe([s]),
        });
        for (const prev of previousIds) link(prev, n.id);
        stage4Nodes.push(n);
        previousIds = [n.id];
      }
    }
  } else if (plan) {
    const n = node({
      id: 'oracle',
      kind: 'check',
      stage: 4,
      group: 'stage:4',
      label: 'oracle',
      acceptance: oracleCp?.id ?? null,
      state: oracleCp ? 'done' : null,
    });
    stage4Nodes.push(n);
  }

  const stage5 = (byStage.get(5) ?? []).sort((a, b) => a.id - b.id);
  const verifiedCp = checkpointByName.get('verified');
  const finalCp = checkpointByName.get('final');
  if (plan) {
    const paritySteps = stage5.filter(s => s.kind === 'parity-audit' || s.kind === 'parity-repair');
    const e2eSteps = stage5.filter(s => s.kind === 'finalize-test');
    const docsSteps = stage5.filter(s => s.kind === 'finalize-docs');
    const finalSteps = stage5.filter(s => s.kind === 'finalize-verify');

    node({
      id: 'verified',
      kind: 'verified',
      stage: 5,
      group: 'stage:5',
      label: 'parity',
      steps: paritySteps,
      acceptance: verifiedCp?.id ?? null,
      fanout: paritySteps.filter(s => s.kind === 'parity-repair').length,
    });
    node({
      id: 'final:test',
      kind: 'e2e',
      stage: 5,
      group: 'stage:5',
      label: 'end-to-end tests',
      steps: e2eSteps,
      state: e2eSteps.some(s => s.outcome === 'completed') || finalCp ? 'done' : observe(e2eSteps),
    });
    node({
      id: 'final:docs',
      kind: 'docs',
      stage: 5,
      group: 'stage:5',
      label: 'documentation',
      steps: docsSteps,
      state: docsSteps.some(s => s.outcome === 'completed') || finalCp ? 'done' : observe(docsSteps),
    });
    node({
      id: 'final',
      kind: 'final',
      stage: 5,
      group: 'stage:5',
      label: 'final',
      steps: finalSteps,
      acceptance: finalCp?.id ?? null,
    });
    link('verified', 'final:test');
    link('final:test', 'final:docs');
    link('final:docs', 'final');
  }

  const entry = new Map<string, boolean>(units.map(u => [`unit:${u.id}`, checkpointByName.has('skeleton') && u.dependsOn.every(unitDone)]));
  entry.set('setup', true);
  entry.set('stage:4', units.every(u => unitDone(u.id)));
  entry.set('stage:5', oracleCp !== undefined);
  const incoming = Map.groupBy(links, l => l.to);
  for (const id of pending) {
    const n = nodes.get(id)!;
    const before = incoming.get(id);
    const ready = before ? before.every(l => nodes.get(l.from)?.state === 'done') : (entry.get(n.group) ?? false);
    n.state = ready ? 'ready' : 'waiting';
  }

  const settle = (done: boolean, states: State[]): State => {
    if (done) return 'done';
    const state = rollup(states);
    return state === 'done' ? 'ready' : state;
  };

  const setupDone = checkpointByName.has('skeleton');
  const groups: FlowGroup[] = [group(
    'setup',
    'setup',
    0,
    'setup',
    'stages 0–2',
    settle(setupDone, members.get('setup')!.map(n => n.state)),
    setup.flatMap((_, stage) => byStage.get(stage) ?? []).sort((a, b) => a.id - b.id),
  )];

  if (plan) {
    for (const unit of units) {
      const own = members.get(`unit:${unit.id}`) ?? [];
      const uState = unitStateById.get(unit.id);
      const isDone = unitDone(unit.id);
      const phaseTag = uState && uState.phase !== 'pending' && uState.phase !== 'done' ? ` · ${uState.phase}` : '';
      const groupState = isDone
        ? 'done'
        : uState?.phase === 'paused' || uState?.phase === 'escalated'
          ? 'interrupted'
          : settle(false, own.map(n => n.state));
      groups.push(group(
        `unit:${unit.id}`,
        'unit',
        3,
        unit.id,
        `${plural(unit.tasks.length, 'task')}${phaseTag}`,
        groupState,
        own.flatMap(n => rowsOf.get(n.id)!).sort((a, b) => a.id - b.id),
      ));
    }
    const states4: State[] = stage4Nodes.length
      ? stage4Nodes.map(n => n.state)
      : [units.every(u => unitDone(u.id)) ? 'ready' : 'waiting'];
    groups.push(group('stage:4', 'stage', 4, 'oracle', '', settle(oracleCp !== undefined, states4), stage4));
    groups.push(group(
      'stage:5',
      'stage',
      5,
      'parity',
      '',
      settle(finalCp !== undefined, (members.get('stage:5') ?? []).map(n => n.state)),
      stage5,
    ));
    const upstream = new Set(units.flatMap(u => u.dependsOn));
    for (const unit of units) {
      if (!unit.dependsOn.length) deps.push({ from: 'setup', to: `unit:${unit.id}` });
      if (!upstream.has(unit.id)) deps.push({ from: `unit:${unit.id}`, to: 'stage:4' });
    }
    deps.push({ from: 'stage:4', to: 'stage:5' });
  }

  const targets = [...setup.map(([name]) => name), null, 'stage:4', 'stage:5'];
  const stages: StageSummary[] = stageNames.map((label, n) => {
    const stage = n as Stage;
    const rows = byStage.get(stage) ?? [];
    const m = measure(rows);
    const target = targets[stage];
    const state: State = target === null
      ? (plan ? rollup(groups.filter(g => g.kind === 'unit').map(g => g.state)) : 'waiting')
      : nodes.get(target)?.state ?? groups.find(g => g.id === target)?.state ?? 'waiting';
    return { stage, label, target, state, attempts: ids(rows), retries: m.retries, usage: m.usage, started: m.started, ended: m.ended };
  });

  return { groups, nodes: [...nodes.values()], links, deps, stages };
}
