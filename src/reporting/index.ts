import { z } from 'zod';
import type { RunFacts } from '../state/read-model.ts';

export interface StatusCounts {
  readonly total: number;
  readonly done: number;
  readonly inProgress: number;
  readonly paused: number;
  readonly failed: number;
  readonly pending: number;
}

const oracleEventDetailSchema = z.object({
  action: z.string().optional(),
  archetype: z.string(),
  summary: z.string().optional(),
  confinement: z.string(),
  network: z.string(),
  status: z.string(),
  oracleDigest: z.string().nullable().optional(),
  scenarioCount: z.number(),
  passedScenarios: z.number(),
  traceability: z.object({
    entryPointsMapped: z.number(),
    entryPointsTotal: z.number(),
    modulesMapped: z.number(),
    modulesTotal: z.number(),
    unmappedModules: z.array(z.string()).default([]),
    runtimeCoverage: z.object({
      tool: z.string(),
      linePercent: z.number(),
      branchPercent: z.number().optional(),
    }).nullable().optional(),
  }).nullable().optional(),
  stubProbe: z.object({
    applicable: z.boolean(),
    garbageStubFailedIds: z.array(z.string()).default([]),
    garbageStubPassedIds: z.array(z.string()).default([]),
    benignStubFailedIds: z.array(z.string()).default([]),
    benignStubPassedIds: z.array(z.string()).default([]),
  }).nullable().optional(),
  outOfScope: z.array(z.string()).default([]),
  unbuiltGroups: z.array(z.object({ id: z.string(), reason: z.string() })).default([]),
});

export interface ReportOracleSummary {
  readonly digest: string | null;
  readonly target: string | null;
  readonly archetype: string;
  readonly confinement: string;
  readonly network: string;
  readonly status: string;
  readonly scenarioCount: number;
  readonly passedScenarios: number;
  readonly traceability: z.infer<typeof oracleEventDetailSchema>['traceability'];
  readonly stubProbe: z.infer<typeof oracleEventDetailSchema>['stubProbe'];
  readonly outOfScope: readonly string[];
  readonly unbuiltGroups: readonly { readonly id: string; readonly reason: string }[];
}

export function extractOracleSummary(facts: RunFacts): ReportOracleSummary | null {
  for (let i = facts.events.length - 1; i >= 0; i--) {
    const event = facts.events[i]!;
    if (event.kind !== 'oracle') continue;
    const parsed = oracleEventDetailSchema.safeParse(event.detail);
    if (!parsed.success) continue;
    const data = parsed.data;
    return {
      digest: facts.run.oracleDigest ?? data.oracleDigest ?? null,
      target: event.target,
      archetype: data.archetype,
      confinement: data.confinement,
      network: data.network,
      status: data.status,
      scenarioCount: data.scenarioCount,
      passedScenarios: data.passedScenarios,
      traceability: data.traceability ?? null,
      stubProbe: data.stubProbe ?? null,
      outOfScope: data.outOfScope,
      unbuiltGroups: data.unbuiltGroups,
    };
  }
  return null;
}

export interface ReportJson {
  readonly runId: string;
  readonly name: string;
  readonly status: string;
  readonly headCommit: string | null;
  readonly oracleDigest: string | null;
  readonly oracle: ReportOracleSummary | null;
  readonly error: string | null;
  readonly units: StatusCounts;
  readonly tasks: StatusCounts;
  readonly totals: RunFacts['totals'];
  readonly checkpoints: readonly { readonly name: string; readonly stage: number; readonly commit: string }[];
  readonly activeGuidance: readonly { readonly id: number; readonly scope: string; readonly targetId: string | null; readonly body: string }[];
  readonly recentEvents: readonly { readonly id: number; readonly kind: string; readonly target: string | null; readonly createdAt: number }[];
}

function countStatuses(items: readonly { readonly status: string }[]): StatusCounts {
  let done = 0;
  let inProgress = 0;
  let paused = 0;
  let failed = 0;
  let pending = 0;
  for (const item of items) {
    switch (item.status) {
      case 'done':
        done++;
        break;
      case 'running':
      case 'verifying':
      case 'reviewing':
        inProgress++;
        break;
      case 'paused':
        paused++;
        break;
      case 'failed':
        failed++;
        break;
      default:
        pending++;
        break;
    }
  }
  return { total: items.length, done, inProgress, paused, failed, pending };
}

function markdownFence(content: string): string {
  let maxRun = 0;
  let current = 0;
  for (const ch of content) {
    if (ch === '`') {
      current++;
      if (current > maxRun) maxRun = current;
    } else {
      current = 0;
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1));
}

export class ReportGenerator {
  generate(facts: RunFacts, format: 'json'): ReportJson;
  generate(facts: RunFacts, format?: 'markdown'): string;
  generate(facts: RunFacts, format: 'json' | 'markdown' = 'markdown'): ReportJson | string {
    const unitCounts = countStatuses(facts.units);
    const taskCounts = countStatuses(facts.tasks);
    const oracle = extractOracleSummary(facts);
    const json: ReportJson = {
      runId: facts.run.id,
      name: facts.run.name,
      status: facts.run.status,
      headCommit: facts.run.headCommit,
      oracleDigest: facts.run.oracleDigest,
      oracle,
      error: facts.run.error,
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
      `- **Units:** ${unitCounts.done}/${unitCounts.total} done (${unitCounts.inProgress} in progress, ${unitCounts.paused} paused, ${unitCounts.failed} failed, ${unitCounts.pending} pending)`,
      `- **Tasks:** ${taskCounts.done}/${taskCounts.total} done (${taskCounts.inProgress} in progress, ${taskCounts.paused} paused, ${taskCounts.failed} failed, ${taskCounts.pending} pending)`,
      `- **Agent Calls:** ${facts.totals.calls} (${facts.totals.inputTokens} in / ${facts.totals.outputTokens} out, $${facts.totals.cost.toFixed(4)})`,
    ];
    if (json.oracle) {
      lines.push('', '## Oracle');
      lines.push(`- **Archetype:** \`${json.oracle.archetype}\` (\`${json.oracle.confinement}\` / network \`${json.oracle.network}\`)`);
      lines.push(`- **Certification:** \`${json.oracle.status}\` (${json.oracle.passedScenarios}/${json.oracle.scenarioCount} scenarios)`);
      if (json.oracle.digest) lines.push(`- **Digest:** \`${json.oracle.digest}\``);
      if (json.oracle.traceability) {
        const tr = json.oracle.traceability;
        const cov = tr.runtimeCoverage
          ? `; runtime coverage (${tr.runtimeCoverage.tool}): ${tr.runtimeCoverage.linePercent}% line`
          : '';
        lines.push(`- **Traceability:** ${tr.entryPointsMapped}/${tr.entryPointsTotal} entry points, ${tr.modulesMapped}/${tr.modulesTotal} modules${cov}`);
      }
      if (json.oracle.stubProbe?.applicable) {
        lines.push(`- **Stub Probe:** garbage failed ${json.oracle.stubProbe.garbageStubFailedIds.length}, benign failed ${json.oracle.stubProbe.benignStubFailedIds.length}, benign passed ${json.oracle.stubProbe.benignStubPassedIds.length}`);
      }
      if (json.oracle.unbuiltGroups.length) {
        lines.push(`- **Unbuilt Groups:** ${json.oracle.unbuiltGroups.map(g => `${g.id} (${g.reason})`).join('; ')}`);
      }
      if (json.oracle.outOfScope.length) {
        lines.push(`- **Out of Scope:** ${json.oracle.outOfScope.join('; ')}`);
      }
    }
    if (json.error) {
      const fence = markdownFence(json.error);
      lines.push('', '## Error', '', fence, json.error, fence);
    }
    if (json.checkpoints.length) {
      lines.push('', '## Checkpoints');
      for (const cp of json.checkpoints) {
        lines.push(`- \`${cp.name}\` (stage ${cp.stage}): \`${cp.commit.slice(0, 12)}\``);
      }
    }
    if (json.activeGuidance.length) {
      lines.push('', '## Active Guidance');
      for (const item of json.activeGuidance) {
        const label = item.targetId ? `${item.scope}:${item.targetId}` : item.scope;
        lines.push(`- [#${item.id} ${label}] ${item.body}`);
      }
    }
    if (json.recentEvents.length) {
      lines.push('', '## Recent Events');
      for (const event of json.recentEvents) {
        const target = event.target ? ` (${event.target})` : '';
        lines.push(`- [#${event.id}] \`${event.kind}\`${target} at ${new Date(event.createdAt).toISOString()}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}
