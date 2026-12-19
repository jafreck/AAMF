import { inspect, type Snapshot } from './projection.ts';

function cell(value: unknown): string {
  if (value === null) return '—';
  const text = Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : JSON.stringify(value);
  return text.replace(/[\r\n]/g, ' ').replace(/[\\`*_[\]|<>~&]/g, '\\$&');
}

export function markdown(run: Snapshot) {
  const { plan, head, usage } = run;
  const out = [
    `# AAMF run ${cell(run.id)}`,
    `Generation ${run.generation} · revision ${run.revision} · owner ${cell(run.owner)}`,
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
    unit: u.id, requiresUnits: u.dependsOn, published: u.published, mode: u.mode,
    task: t.id, requiresTasks: t.dependsOn, acceptance: t.acceptance, obligations: t.obligations,
  }))) ?? []);
  table('Sessions', run.sessions);
  table(`Usage across ${usage.calls} calls`, Object.entries(usage).flatMap(([metric, value]) =>
    typeof value === 'number' ? [] : [{ metric, ...value }]));
  table('Usage by session (reported totals)', run.bySession.map(({ key: session, input, output, calls, cacheRead, cacheWrite, cost }) =>
    ({ session, calls, input: input.total, output: output.total, cacheRead: cacheRead.total,
      cacheWrite: cacheWrite.total, cost: cost.total })));
  table('Attempts', run.attempts);
  table('Decisions', run.decisions);
  table('Verification trees', run.verifications);
  table('Gates', run.gates.map(g => ({ ...g, passed: Boolean(g.passed) })));
  table('Assurance · current plan', run.assurance);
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

export function report(file: string) {
  return markdown(inspect(file));
}
