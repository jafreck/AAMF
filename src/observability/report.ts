/**
 * AAMF Observability Report Generator (`ReportGenerator`).
 *
 * Generates structured Markdown + JSON migration reports strictly from
 * a consistent `RunLedger` snapshot, not mutable narrative scratch files.
 *
 * @module observability/report
 */

import { join } from 'node:path';
import type {
  AssuranceLevel,
  GateResult,
  ObligationRecord,
  SafePointRecord,
  UnitCertificate,
} from '../spec/contracts.js';
import type { CostBreakdown, RunLedger, UsageCoverage } from '../workspace/run-ledger.js';
import { evaluateRunAssurance, type ClosureReport } from '../verification/index.js';
import { atomicWrite, ensureDir, writeJson } from '../util/fs.js';
import { formatUsageCoverage } from './usage.js';

export interface ReportGeneratorInput {
  readonly verificationProfileId?: string;
  readonly projectName: string;
  readonly ledger: RunLedger;
  readonly finalTreeOid?: string;
  readonly generatedAt?: string;
}

export interface ObservabilityReport {
  readonly version: 2;
  readonly projectName: string;
  readonly runId: string;
  readonly generation: number;
  readonly revision?: number;
  readonly planHash: string;
  readonly status: string;
  readonly generatedAt: string;
  readonly finalTreeOid: string;
  readonly assuranceLevel: AssuranceLevel;
  readonly assuranceReasons: readonly string[];
  readonly obligations: {
    readonly closure: ClosureReport;
    readonly unverifiedBuildProfiles: readonly ObligationRecord[];
    readonly unverifiedOther: readonly ObligationRecord[];
    readonly openObligations: readonly ObligationRecord[];
    readonly waivedObligations: readonly ObligationRecord[];
  };
  readonly cost: {
    readonly costBasis: 'estimated';
    readonly usageCoverage: UsageCoverage;
    readonly costUsd: number;
    readonly totalTokens: number;
    readonly inputTokens: number;
    readonly cachedTokens: number;
    readonly cacheWriteTokens: number;
    readonly outputTokens: number;
    readonly cacheHitRate: number;
    readonly totalInvocations: number;
    readonly byRole: Readonly<Record<string, CostBreakdown>>;
    readonly byStage: Readonly<Record<number, CostBreakdown>>;
    readonly byModel: Readonly<Record<string, CostBreakdown>>;
  };
  readonly execution: {
    readonly wallTimeMs: number;
    readonly mergeQueueWaitMs: number;
    readonly rebaseRetries: number;
    readonly discardedCandidates: number;
    readonly failedTaskAttempts: number;
    readonly effectiveParallelWidth: number;
    readonly serializationRatio: number;
    readonly totalUnits: number;
    readonly certifiedUnits: number;
    readonly provisionalUnits: number;
    readonly blockedUnits: number;
    readonly totalTasks: number;
    readonly integratedTasks: number;
  };
  readonly safePoints: readonly SafePointRecord[];
  readonly unitCertificates: readonly UnitCertificate[];
}

function round(value: number, decimals = 6): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

export class ReportGenerator {
  async generate(
    input: ReportGeneratorInput,
  ): Promise<{ readonly report: ObservabilityReport; readonly markdown: string }> {
    const recorded = input.ledger.readSnapshot(() => {
      const meta = input.ledger.getRunMeta();
      const activeSafePoints = input.ledger.listSafePointHistory().filter(entry => entry.activeLine).map(entry => entry.point);
      const final = activeSafePoints.find(point => point.name === 'final') ?? activeSafePoints.find(point => point.name === 'verified');
      const finalTreeOid = input.finalTreeOid ?? final?.treeOid ?? '';
      return {
        meta,
        revision: input.ledger.getRevision()?.revision,
        safePoints: input.ledger.listSafePoints(),
        units: input.ledger.listUnits(),
        tasks: input.ledger.listTasks(),
        obligations: input.ledger.listObligations(),
        gateRows: meta && finalTreeOid ? input.ledger.listEffectiveGateResults(meta.generation, finalTreeOid) : [],
        finalTreeOid,
        cost: input.ledger.getCostSummary(),
        merge: input.ledger.getCumulativeMergeMetrics(),
        sessions: input.ledger.listSessions(),
        plan: input.ledger.getActivePlan(),
        failedTaskAttempts: input.ledger.listAttempts({ generation: meta?.generation }).filter(r => r.status === 'failed').length,
      };
    });
    const { meta, safePoints, units, tasks, obligations: obligationRecords, gateRows, finalTreeOid } = recorded;
    const runId = meta?.runId ?? 'unknown';
    const generation = meta?.generation ?? 0;
    const planHash = meta?.planHash ?? '';
    const status = !meta || meta.status === 'running' ? 'unknown' : meta.status;
    const generatedAt = input.generatedAt ?? new Date().toISOString();

    const unitCertificates: UnitCertificate[] = units
      .map((u) => u.cert)
      .filter((c): c is UnitCertificate => c !== undefined);

    const gateResults: GateResult[] = gateRows.map((row) => ({
      gateName: row.gateName,
      tier: 3,
      passed: row.passed,
      treeOid: row.treeOid,
      durationMs: row.durationMs,
      findings: row.findings,
      ...(row.evidence !== undefined ? { evidence: row.evidence } : {}),
      ...(row.deferred ? { deferred: true } : {}),
      ...(row.deferralReason !== undefined ? { deferralReason: row.deferralReason } : {}),
    }));

    const assurance = evaluateRunAssurance({
      ...(input.verificationProfileId !== undefined ? { verificationProfileId: input.verificationProfileId } : {}),
      finalTreeOid,
      gateResults,
      obligations: obligationRecords,
      unitCertificates,
      safePoints,
    });
    const closure = assurance.closure;

    const unverifiedBuildProfiles = obligationRecords.filter(
      (r) => r.status === 'unverified' && r.kind === 'build-profile',
    );
    const unverifiedOther = obligationRecords.filter(
      (r) => r.status === 'unverified' && r.kind !== 'build-profile',
    );
    const openObligations = obligationRecords.filter((r) => r.status === 'open');
    const waivedObligations = obligationRecords.filter((r) => r.status === 'waived');

    const costSummary = recorded.cost;
    const totalTokens = costSummary.inputTokens + costSummary.outputTokens;
    const cacheHitRate =
      costSummary.inputTokens > 0
        ? round(costSummary.cachedTokens / costSummary.inputTokens, 4)
        : 0;

    const wallTimeMs = recorded.sessions.reduce((ms, session) => session.endedAt
      ? ms + Math.max(0, Date.parse(session.endedAt) - Date.parse(session.startedAt))
      : ms, 0);

    const report: ObservabilityReport = {
      version: 2,
      projectName: input.projectName,
      runId,
      generation,
      revision: recorded.revision,
      planHash,
      status,
      generatedAt,
      finalTreeOid,
      assuranceLevel: assurance.level,
      assuranceReasons: assurance.reasons,
      obligations: {
        closure,
        unverifiedBuildProfiles,
        unverifiedOther,
        openObligations,
        waivedObligations,
      },
      cost: {
        costBasis: costSummary.costBasis,
        usageCoverage: costSummary.usageCoverage,
        costUsd: round(costSummary.costUsd, 6),
        totalTokens,
        inputTokens: costSummary.inputTokens,
        cachedTokens: costSummary.cachedTokens,
        cacheWriteTokens: costSummary.cacheWriteTokens,
        outputTokens: costSummary.outputTokens,
        cacheHitRate,
        totalInvocations: costSummary.invocations,
        byRole: costSummary.byRole,
        byStage: costSummary.byStage,
        byModel: costSummary.byModel,
      },
      execution: {
        wallTimeMs: Math.max(0, Math.round(wallTimeMs)),
        ...recorded.merge,
        failedTaskAttempts: recorded.failedTaskAttempts,
        effectiveParallelWidth: recorded.plan?.effectiveParallelWidth ?? 0,
        serializationRatio: recorded.plan?.serializationRatio ?? 0,
        totalUnits: units.length,
        certifiedUnits: unitCertificates.filter((c) => c.status === 'certified').length,
        provisionalUnits: unitCertificates.filter((c) => c.status === 'provisional').length,
        blockedUnits: units.filter((u) => u.status === 'blocked' || u.cert?.status === 'blocked').length,
        totalTasks: tasks.length,
        integratedTasks: tasks.filter((t) => t.status === 'integrated').length,
      },
      safePoints,
      unitCertificates,
    };

    return { report, markdown: this.renderMarkdown(report) };
  }

  renderMarkdown(report: ObservabilityReport): string {
    const cachePct = (report.cost.cacheHitRate * 100).toFixed(1);
    const lines: string[] = [
      `# AAMF Migration Report — ${report.projectName}`,
      '',
      '## Assurance & Summary',
      '',
      `- **Assurance Level**: \`${report.assuranceLevel}\``,
      `- **Run ID**: \`${report.runId}\` (generation ${report.generation}, revision ${report.revision ?? 'unavailable'}, status: \`${report.status}\`)`,
      `- **Final Tree OID**: \`${report.finalTreeOid || 'none'}\``,
      `- **Generated At**: ${report.generatedAt}`,
      '',
    ];

    if (report.assuranceReasons.length > 0) {
      lines.push('### Assurance Basis', '');
      for (const reason of report.assuranceReasons) {
        lines.push(`- ${reason}`);
      }
      lines.push('');
    }

    lines.push(
      '## Obligations & Verification Coverage',
      '',
      `- **Total**: ${report.obligations.closure.total}`,
      `- **Discharged**: ${report.obligations.closure.discharged}`,
      `- **Waived**: ${report.obligations.closure.waived}`,
      `- **Unverified**: ${report.obligations.closure.unverified}`,
      `- **Open**: ${report.obligations.closure.open}`,
      ...(report.obligations.closure.mismatchedTreeIds.length > 0
        ? [`- **Stale/Mismatched Tree Evidence**: ${report.obligations.closure.mismatchedTreeIds.length} (${report.obligations.closure.mismatchedTreeIds.join(', ')})`]
        : []),
      '',
    );

    if (report.obligations.unverifiedBuildProfiles.length > 0) {
      lines.push('### Unverified Build Profiles / Platforms', '');
      for (const ob of report.obligations.unverifiedBuildProfiles) {
        lines.push(`- \`${ob.subject}\` (\`${ob.id}\`): ${ob.evidence ?? 'marked unverified'}`);
      }
      lines.push('');
    }

    if (report.obligations.unverifiedOther.length > 0) {
      lines.push('### Other Unverified Obligations', '');
      for (const ob of report.obligations.unverifiedOther) {
        lines.push(`- [${ob.kind}] \`${ob.subject}\` (\`${ob.id}\`): ${ob.evidence ?? 'marked unverified'}`);
      }
      lines.push('');
    }

    if (report.obligations.openObligations.length > 0) {
      lines.push('### Open Obligations', '');
      for (const ob of report.obligations.openObligations) {
        lines.push(`- [${ob.kind}] \`${ob.subject}\` (\`${ob.id}\`)`);
      }
      lines.push('');
    }

    if (report.obligations.waivedObligations.length > 0) {
      lines.push('### Operator-Waived Obligations', '');
      for (const ob of report.obligations.waivedObligations) {
        lines.push(`- [${ob.kind}] \`${ob.subject}\` (\`${ob.id}\`): ${ob.waiverReason ?? 'waived'}`);
      }
      lines.push('');
    }

    lines.push(
      '## Cost & Token Usage',
      '',
      `- **Estimated Cost**: $${report.cost.costUsd.toFixed(4)}`,
      `- **Recorded Tokens**: ${report.cost.totalTokens} (${report.cost.inputTokens} input, ${report.cost.outputTokens} output)`,
      `- **Cache Reads / Writes**: ${report.cost.cachedTokens} / ${report.cost.cacheWriteTokens} (${cachePct}% prompt cache hit rate)`,
      `- **Usage Coverage**: ${report.cost.totalInvocations} invocations (${formatUsageCoverage(report.cost.usageCoverage)})`,
      '',
    );

    const breakdowns = [
      ['Role', Object.entries(report.cost.byRole).sort(([a], [b]) => a.localeCompare(b))],
      ['Stage', Object.entries(report.cost.byStage).sort(([a], [b]) => Number(a) - Number(b))],
      ['Model', Object.entries(report.cost.byModel).sort(([a], [b]) => a.localeCompare(b))],
    ] as const;
    for (const [label, entries] of breakdowns) {
      if (entries.length === 0) continue;
      lines.push(
        `### Invocations by ${label}`,
        '',
        `| ${label} | Invocations | Input | Cache Reads | Cache Writes | Output | Estimated USD |`,
        '|------|------------:|------:|------------:|-------------:|-------:|--------------:|',
      );
      for (const [key, b] of entries) {
        const name = label === 'Stage' ? `Stage ${key}` : `\`${key}\``;
        lines.push(`| ${name} | ${b.invocations} | ${b.inputTokens} | ${b.cachedTokens} | ${b.cacheWriteTokens} | ${b.outputTokens} | $${b.costUsd.toFixed(4)} |`);
      }
      lines.push('');
    }

    lines.push(
      '## Execution & Concurrency Metrics',
      '',
      `- **Wall Time**: ${(report.execution.wallTimeMs / 1000).toFixed(2)}s (${report.execution.wallTimeMs}ms)`,
      `- **Effective Parallel Width**: ${report.execution.effectiveParallelWidth} (serialization ratio: ${report.execution.serializationRatio})`,
      `- **Units Certified**: ${report.execution.certifiedUnits} / ${report.execution.totalUnits} (provisional: ${report.execution.provisionalUnits}, blocked: ${report.execution.blockedUnits})`,
      `- **Tasks Integrated**: ${report.execution.integratedTasks} / ${report.execution.totalTasks}`,
      `- **Merge-Queue Wait**: ${report.execution.mergeQueueWaitMs}ms`,
      `- **Rebase Retries**: ${report.execution.rebaseRetries}`,
      `- **Discarded Candidates**: ${report.execution.discardedCandidates}`,
      '',
    );

    lines.push('## Safe Points', '');
    if (report.safePoints.length === 0) {
      lines.push('- *(none)*', '');
    } else {
      lines.push('| Name | Kind | Generation | Commit | Tree | Created At |', '|------|------|-----------:|--------|------|------------|');
      for (const sp of report.safePoints) {
        lines.push(`| \`${sp.name}\` | ${sp.kind} | ${sp.generation} | \`${sp.commitOid.slice(0, 12)}\` | \`${sp.treeOid.slice(0, 12)}\` | ${sp.createdAt} |`);
      }
      lines.push('');
    }

    lines.push('## Unit Certificates', '');
    if (report.unitCertificates.length === 0) {
      lines.push('- *(none)*', '');
    } else {
      lines.push(
        '| Unit | Status | Ver | Evidence Class | Open Audit Debt | Commit | Tree | Checks | Certified At |',
        '|------|--------|----:|----------------|----------------:|--------|------|-------:|--------------|',
      );
      for (const cert of report.unitCertificates) {
        const passed = cert.checks.filter((c) => c.passed).length;
        const debtCount = cert.openAuditDebt?.length ?? 0;
        lines.push(
          `| \`${cert.unitId}\` | ${cert.status} | v${cert.unitVersion} | \`${cert.evidenceClass}\` | ${debtCount} | \`${cert.commitOid.slice(0, 12)}\` | \`${cert.treeOid.slice(0, 12)}\` | ${passed}/${cert.checks.length} | ${cert.certifiedAt} |`,
        );
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  async writeReports(
    outputDir: string,
    input: ReportGeneratorInput,
  ): Promise<{
    readonly report: ObservabilityReport;
    readonly markdown: string;
    readonly jsonPath: string;
    readonly markdownPath: string;
  }> {
    await ensureDir(outputDir);
    const { report, markdown } = await this.generate(input);
    const jsonPath = join(outputDir, 'report.json');
    const markdownPath = join(outputDir, 'report.md');
    await Promise.all([
      writeJson(jsonPath, report),
      atomicWrite(markdownPath, markdown),
    ]);
    return { report, markdown, jsonPath, markdownPath };
  }
}
