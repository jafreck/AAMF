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
  const { plan, head, usage } = run;
  const out = [
    `# AAMF run ${cell(run.id)}`,
    `Generation ${run.generation} · revision ${run.revision} · owner ${cell(run.owner)}`,
    `Liveness: ${cell(sessionLiveness(run.sessions.at(-1)) ?? 'not recorded')}`,
    head ? `Integration: acceptance ${cell(head.id)} · commit ${cell(head.oid)} · tree ${cell(head.tree)}` : 'No integration head.',
    `Current plan: ${cell(plan?.id ?? null)} · ${run.assurance.filter(a => a.atHead).length}/${run.assurance.length} obligations witnessed at the integration head.`,
    'All sessions are included. Times are Unix milliseconds. — means not recorded. Applicable decisions can be historical stream versions; see stream tips for the latest.',
  ];
  function table(title: string, rows: Record<string, unknown>[]) {
    if (!rows.length) return;
    const keys = Object.keys(rows[0]);
    const line = (values: unknown[]) => `| ${values.map(cell).join(' | ')} |`;
    out.push(`## ${title}`, [
      line(keys), line(keys.map(() => '---')), ...rows.map(r => line(keys.map(k => r[k]))),
    ].join('\n'));
  }
  table('Stream tips', run.tips);
  table('Plan graph', plan?.units.flatMap(u => u.tasks.map(t => ({
    unit: u.id, requiresUnits: u.dependsOn, published: u.published,
    task: t.id, requiresTasks: t.dependsOn, acceptance: t.acceptance, obligations: t.obligations,
  }))) ?? []);
  table('Sessions', run.sessions.map(s => ({ ...s, liveness: sessionLiveness(s) ?? 'unknown' })));
  table(`Usage across ${usage.calls} calls`, Object.entries(usage).flatMap(([metric, value]) =>
    typeof value === 'number' ? [] : [{ metric, ...value }]));
  table('Usage coverage', [{ ...run.coverage, simulatedCalls: run.simulatedCalls, unknownCostCount: run.unknownCostInvocations.length }]);
  table('Invocations with unknown cost', run.unknownCostInvocations);
  table('Usage by observed model', run.byObservedModel.map(({ key, ...totals }) => ({ model: key, ...totals })));
  table('Usage by session (reported totals)', run.bySession.map(({ key: session, input, output, calls, cacheRead, cacheWrite, cost }) =>
    ({ session, calls, input: input.total, output: output.total, cacheRead: cacheRead.total,
      cacheWrite: cacheWrite.total, cost: cost.total })));
  table('Attempts', run.attempts);
  table('Decisions', run.decisions);
  table('Verification trees', run.verifications);
  table('Gates', run.gates.map(g => ({ ...g, passed: Boolean(g.passed), skipped: Boolean(g.skipped) })));
  table('Assurance · current plan', run.assurance);
  table('Assurance settlements', run.settlements);
  table('Witnesses · all plans', run.witnesses);
  table('Convergence · oracle and verification attempts', run.convergence);
  table('Findings', run.findings);
  table('Finding disposition', run.repairs);
  table('Repair packages', run.packages);
  table('Independent confirmations', run.confirmations);
  table('Boundaries', run.boundaries);
  table('Invalidations', run.invalidations);
  table('Retained units', run.retained);
  table('Retained tasks', run.retainedTasks);
  table('Exports', run.exports);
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
