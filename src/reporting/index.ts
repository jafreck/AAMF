import type { RunFacts } from '../state/read-model.ts';

export interface ReportJson {
  readonly runId: string;
  readonly name: string;
  readonly status: string;
  readonly headCommit: string | null;
  readonly units: {
    readonly total: number;
    readonly done: number;
    readonly paused: number;
    readonly failed: number;
    readonly pending: number;
  };
  readonly tasks: {
    readonly total: number;
    readonly done: number;
    readonly paused: number;
    readonly failed: number;
    readonly pending: number;
  };
  readonly totals: RunFacts['totals'];
  readonly checkpoints: readonly { readonly name: string; readonly stage: number; readonly commit: string }[];
  readonly activeGuidance: readonly { readonly id: number; readonly scope: string; readonly targetId: string | null; readonly body: string }[];
  readonly recentEvents: readonly { readonly id: number; readonly kind: string; readonly target: string | null; readonly createdAt: number }[];
}

export class ReportGenerator {
  generate(facts: RunFacts, format: 'json'): ReportJson;
  generate(facts: RunFacts, format?: 'markdown'): string;
  generate(facts: RunFacts, format: 'json' | 'markdown' = 'markdown'): ReportJson | string {
    const unitCounts = {
      total: facts.units.length,
      done: facts.units.filter(u => u.status === 'done').length,
      paused: facts.units.filter(u => u.status === 'paused').length,
      failed: facts.units.filter(u => u.status === 'failed').length,
      pending: facts.units.filter(u => u.status === 'pending' || u.status === 'running' || u.status === 'verifying' || u.status === 'reviewing').length,
    };
    const taskCounts = {
      total: facts.tasks.length,
      done: facts.tasks.filter(t => t.status === 'done').length,
      paused: facts.tasks.filter(t => t.status === 'paused').length,
      failed: facts.tasks.filter(t => t.status === 'failed').length,
      pending: facts.tasks.filter(t => t.status === 'pending' || t.status === 'running').length,
    };
    const json: ReportJson = {
      runId: facts.run.id,
      name: facts.run.name,
      status: facts.run.status,
      headCommit: facts.run.headCommit,
      units: unitCounts,
      tasks: taskCounts,
      totals: facts.totals,
      checkpoints: facts.checkpoints.map(cp => ({ name: cp.name, stage: cp.stage, commit: cp.commit })),
      activeGuidance: facts.guidance
        .filter(g => g.active)
        .map(g => ({ id: g.id, scope: g.scope, targetId: g.targetId, body: g.body })),
      recentEvents: facts.events.slice(-20).map(e => ({
        id: e.id,
        kind: e.kind,
        target: e.target,
        createdAt: e.createdAt,
      })),
    };
    if (format === 'json') return json;

    const lines = [
      `# Migration Report: ${json.name}`,
      '',
      `- **Run ID:** \`${json.runId}\``,
      `- **Status:** \`${json.status}\``,
      `- **Head Commit:** \`${json.headCommit ?? 'none'}\``,
      `- **Units:** ${unitCounts.done}/${unitCounts.total} done (${unitCounts.paused} paused, ${unitCounts.failed} failed)`,
      `- **Tasks:** ${taskCounts.done}/${taskCounts.total} done (${taskCounts.paused} paused, ${taskCounts.failed} failed)`,
      `- **Agent Calls:** ${facts.totals.calls} (${facts.totals.inputTokens} in / ${facts.totals.outputTokens} out, $${facts.totals.cost.toFixed(4)})`,
      '',
      '## Checkpoints',
      ...json.checkpoints.map(cp => `- \`${cp.name}\` (stage ${cp.stage}): \`${cp.commit.slice(0, 12)}\``),
    ];
    if (json.activeGuidance.length) {
      lines.push('', '## Active Guidance');
      for (const item of json.activeGuidance) {
        const label = item.targetId ? `${item.scope}:${item.targetId}` : item.scope;
        lines.push(`- [#${item.id} ${label}] ${item.body}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}
