import { sessionLiveness } from '../policy/observations.ts';
import type { ReportFacts } from '../state/read-model.ts';

export type { ReportFacts } from '../state/read-model.ts';
export type ReportJson = ReportFacts & { marker: { runId: string; revision: number }; liveness: ReturnType<typeof sessionLiveness> };

export function reportJson(facts: ReportFacts): ReportJson {
  return { ...facts, marker: { runId: facts.id, revision: facts.revision }, liveness: sessionLiveness(facts.sessions.at(-1)) };
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return '—';
  const text = Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : JSON.stringify(value);
  return text.replace(/[\r\n]/g, ' ').replace(/[\\`*_[\]|<>~&]/g, '\\$&');
}

export function markdown(run: ReportFacts) {
  const { activePlan, head, usage } = run;
  const completedUnits = run.unitStates.filter(u => u.phase === 'done').length;
  const totalUnits = activePlan?.plan.units.length ?? run.unitStates.length;
  const openFindings = run.findings.filter(f => f.status === 'open').length;
  const deferredFindings = run.findings.filter(f => f.status === 'deferred').length;
  const out = [
    `# AAMF run ${cell(run.id)}`,
    `Generation ${run.generation} · revision ${run.revision} · owner ${cell(run.owner)}`,
    `Liveness: ${cell(sessionLiveness(run.sessions.at(-1)) ?? 'not recorded')}`,
    head ? `Head checkpoint: ${cell(head.name)} (stage ${head.stage}) · commit ${cell(head.commit)} · tree ${cell(head.tree)}` : 'No checkpoint head.',
    `Active plan: ${cell(activePlan?.planId ?? null)} (rev ${cell(activePlan?.revision ?? null)}) · ${completedUnits}/${totalUnits} units done · ${openFindings} open findings · ${deferredFindings} deferred findings.`,
    'All sessions are included. Times are Unix milliseconds. — means not recorded.',
  ];
  function table(title: string, rows: Record<string, unknown>[]) {
    if (!rows.length) return;
    const keys = Object.keys(rows[0]);
    const line = (values: unknown[]) => `| ${values.map(cell).join(' | ')} |`;
    out.push(`## ${title}`, [
      line(keys), line(keys.map(() => '---')), ...rows.map(r => line(keys.map(k => r[k]))),
    ].join('\n'));
  }
  table('Checkpoints', run.checkpoints.map(c => ({
    id: c.id, name: c.name, stage: c.stage, commit: c.commit, tree: c.tree, parent: c.parent, stepId: c.stepId, createdAt: c.createdAt,
  })));
  table('Unit states', run.unitStates.map(u => ({
    unit: u.unitId, phase: u.phase, needsReverify: u.needsReverify, verifyRepairs: u.verifyRepairs,
    parityRounds: u.parityRounds, currentOid: u.currentOid, mergedOid: u.mergedOid,
  })));
  table('Task states', run.taskStates.map(t => ({
    unit: t.unitId, task: t.taskId, status: t.status, auditFailures: t.auditFailures, resultOid: t.resultOid,
  })));
  table('Plan graph', activePlan?.plan.units.flatMap(u => u.tasks.map(t => ({
    unit: u.id, requiresUnits: u.dependsOn, task: t.id, requiresTasks: t.dependsOn,
    paths: t.paths, obligations: t.obligations,
  }))) ?? []);
  table('Sessions', run.sessions.map(s => ({
    id: s.id, started: s.started, ended: s.ended, outcome: s.outcome,
    interruptedAt: s.interruptedAt, profile: s.profile, planning: s.planning,
    retryTarget: s.retryTarget, retryModel: s.retryModel, liveness: sessionLiveness(s) ?? 'unknown',
  })));
  table(`Usage across ${usage.calls} calls`, Object.entries(usage).flatMap(([metric, value]) =>
    typeof value === 'number' ? [] : [{ metric, ...value }]));
  table('Usage coverage', [{ ...run.coverage, simulatedCalls: run.simulatedCalls }]);
  table('Usage by role', run.byRole.map(({ key: role, input, output, calls, cacheRead, cacheWrite, cost }) =>
    ({ role, calls, input: input.total, output: output.total, cacheRead: cacheRead.total, cacheWrite: cacheWrite.total, cost: cost.total })));
  table('Usage by model', run.byModel.map(({ key: model, input, output, calls, cacheRead, cacheWrite, cost }) =>
    ({ model, calls, input: input.total, output: output.total, cacheRead: cacheRead.total, cacheWrite: cacheWrite.total, cost: cost.total })));
  table('Usage by session', run.bySession.map(({ key: session, input, output, calls, cacheRead, cacheWrite, cost }) =>
    ({ session, calls, input: input.total, output: output.total, cacheRead: cacheRead.total, cacheWrite: cacheWrite.total, cost: cost.total })));
  table('Steps', run.steps.map(s => ({
    id: s.id, generation: s.generation, session: s.session, stage: s.stage, unit: s.unitId, task: s.taskId,
    kind: s.kind, name: s.name, attemptNo: s.attemptNo, outcome: s.outcome, startedAt: s.startedAt, endedAt: s.endedAt,
  })));
  table('Invocations', run.invocations.map(i => ({
    id: i.id, stepId: i.stepId, role: i.role, job: i.job, model: i.model,
    inputTokens: i.inputTokens, outputTokens: i.outputTokens, cacheRead: i.cacheRead, cacheWrite: i.cacheWrite,
    cost: i.cost, startedAt: i.startedAt, endedAt: i.endedAt, hasError: i.error !== null,
  })));
  table('Gate runs', run.gateRuns.map(g => ({
    id: g.id, stepId: g.stepId, scope: g.scope, unit: g.unitId, gate: g.gateName, severity: g.severity,
    passed: g.passed, skipped: g.skipped, exitCode: g.exitCode, durationMs: g.durationMs, waiver: g.waiver,
  })));
  table('Out-of-scope edits', run.outOfScopeEdits.map(e => ({
    id: e.id, stepId: e.stepId, unit: e.unitId, task: e.taskId, path: e.path,
    justification: e.justification, auditStatus: e.auditStatus, auditNote: e.auditNote,
  })));
  table('Findings', run.findings.map(f => ({
    id: f.id, unit: f.unitId, task: f.taskId, originStepId: f.originStepId, code: f.code, severity: f.severity,
    category: f.category, repairGroup: f.repairGroup, status: f.status, deferredToStage: f.deferredToStage,
    resolvedStepId: f.resolvedStepId, paths: f.paths,
  })));
  table('Exports and transitions', run.exports.map(e => ({
    id: e.id, kind: e.kind, generation: e.generation, session: e.session, source: e.source,
    ref: e.ref, oid: e.oid, boundary: e.boundary, startedAt: e.startedAt, endedAt: e.endedAt, error: e.error,
  })));
  return out.join('\n\n') + '\n';
}

export class ReportGenerator {
  generate(facts: ReportFacts): string;
  generate(facts: ReportFacts, format: 'markdown'): string;
  generate(facts: ReportFacts, format: 'json'): ReportJson;
  generate(facts: ReportFacts, format: 'markdown' | 'json'): string | ReportJson;
  generate(facts: ReportFacts, format: 'markdown' | 'json' = 'markdown'): string | ReportJson {
    return format === 'json' ? reportJson(facts) : markdown(facts);
  }
}
