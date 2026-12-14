/**
 * AAMF Observability Report Generator (`ReportGenerator`).
 *
 * Generates structured Markdown + JSON migration reports strictly from
 * authoritative SQLite `RunLedger`, `ObligationLedger`, and `GitWorkspaceRepo`
 * records — never from mutable narrative scratch files.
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
import type { GitWorkspaceRepo } from '../workspace/git-repo.js';
import type { MergeQueueMetrics } from '../workspace/merge-queue.js';
import type { CostBreakdown, RunLedger, UsageCoverage } from '../workspace/run-ledger.js';
import type { ClosureReport, ObligationLedger } from '../verification/obligation-ledger.js';
import { explainAssuranceLevel } from '../verification/oracle.js';
import { atomicWrite, ensureDir, writeJson } from '../util/fs.js';
import { formatUsageCoverage } from './usage.js';

export interface ReportGeneratorInput {
  readonly projectName: string;
  readonly ledger: RunLedger;
  readonly obligationLedger?: ObligationLedger;
  readonly gitRepo?: Pick<GitWorkspaceRepo, 'getTipCommit' | 'getCommitTree'>;
  readonly finalTreeOid?: string;
  readonly wallTimeMs?: number;
  readonly mergeQueueMetrics?: Partial<MergeQueueMetrics>;
  readonly effectiveParallelWidth?: number;
  readonly serializationRatio?: number;
  readonly operatorOraclePassed?: boolean;
  readonly synthesizedOracleVerified?: boolean;
  readonly generatedAt?: string;
}

export interface ObservabilityReport {
  readonly version: 2;
  readonly projectName: string;
  readonly runId: string;
  readonly generation: number;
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

function computeClosureFromRecords(
  records: readonly ObligationRecord[],
  expectedTreeOid?: string,
): ClosureReport {
  let discharged = 0;
  let waived = 0;
  let unverified = 0;
  let open = 0;
  const openIds: string[] = [];
  const unverifiedIds: string[] = [];
  const mismatchedTreeIds: string[] = [];

  for (const rec of records) {
    if (rec.status === 'discharged') {
      discharged += 1;
      if (!rec.evidenceTreeOid || (expectedTreeOid && rec.evidenceTreeOid !== expectedTreeOid)) {
        mismatchedTreeIds.push(rec.id);
      }
    } else if (rec.status === 'waived') {
      waived += 1;
    } else if (rec.status === 'unverified') {
      unverified += 1;
      unverifiedIds.push(rec.id);
    } else {
      open += 1;
      openIds.push(rec.id);
    }
  }

  return {
    total: records.length,
    discharged,
    waived,
    unverified,
    open,
    closed: open === 0 && mismatchedTreeIds.length === 0,
    openIds,
    unverifiedIds,
    mismatchedTreeIds,
  };
}

export class ReportGenerator {
  async generate(
    input: ReportGeneratorInput,
  ): Promise<{ readonly report: ObservabilityReport; readonly markdown: string }> {
    const meta = input.ledger.getRunMeta();
    const runId = meta?.runId ?? 'unknown';
    const generation = meta?.generation ?? 0;
    const planHash = meta?.planHash ?? '';
    const status = meta?.status ?? 'unknown';
    const generatedAt = input.generatedAt ?? new Date().toISOString();

    const safePoints = input.ledger.listSafePoints();
    const units = input.ledger.listUnits();
    const tasks = input.ledger.listTasks();
    const unitCertificates: UnitCertificate[] = units
      .map((u) => u.cert)
      .filter((c): c is UnitCertificate => c !== undefined);

    const finalSafePoint =
      safePoints.find((sp) => sp.name === 'final')
      ?? safePoints.find((sp) => sp.name === 'verified')
      ?? safePoints[safePoints.length - 1];

    let finalTreeOid = input.finalTreeOid ?? finalSafePoint?.treeOid ?? '';
    if (!finalTreeOid && input.gitRepo) {
      try {
        const tip = await input.gitRepo.getTipCommit();
        finalTreeOid = await input.gitRepo.getCommitTree(tip);
      } catch {
        finalTreeOid = '';
      }
    }

    const obligationRecords = input.obligationLedger
      ? input.obligationLedger.list()
      : input.ledger.listObligations();
    const closure = input.obligationLedger
      ? input.obligationLedger.assertClosed()
      : computeClosureFromRecords(obligationRecords);

    const gateRows = input.ledger.listGateResults({ generation });
    const gateResults: GateResult[] = gateRows.map((row) => ({
      gateName: row.gateName,
      tier: 3,
      passed: row.passed,
      treeOid: row.treeOid,
      durationMs: 0,
      findings: row.findings,
      ...(row.evidence !== undefined ? { evidence: row.evidence } : {}),
      ...(row.deferred ? { deferred: true } : {}),
      ...(row.deferralReason !== undefined ? { deferralReason: row.deferralReason } : {}),
    }));

    const auditDebtObs = obligationRecords.filter((r) => r.kind === 'audit-debt');
    const settledDebtUnits = new Set(
      unitCertificates
        .filter((c) => {
          const unitObs = auditDebtObs.filter((o) => o.unitId === c.unitId);
          return unitObs.length > 0 && unitObs.every((o) => o.status === 'waived' || o.status === 'discharged');
        })
        .map((c) => c.unitId),
    );
    const openAuditDebtUnits = [
      ...new Set([
        ...unitCertificates
          .filter(
            (c) =>
              c.status === 'provisional'
              && (c.openAuditDebt?.length ?? 0) > 0
              && !settledDebtUnits.has(c.unitId),
          )
          .map((c) => c.unitId),
        ...auditDebtObs
          .filter((r) => r.status === 'open' && r.unitId)
          .map((r) => r.unitId!),
      ]),
    ].sort();

    const assurance = explainAssuranceLevel({
      finalTreeOid,
      gateResults,
      obligationClosure: closure,
      operatorOraclePassed: input.operatorOraclePassed,
      synthesizedOracleVerified: input.synthesizedOracleVerified,
      openAuditDebtUnits,
    });

    const unverifiedBuildProfiles = obligationRecords.filter(
      (r) => r.status === 'unverified' && r.kind === 'build-profile',
    );
    const unverifiedOther = obligationRecords.filter(
      (r) => r.status === 'unverified' && r.kind !== 'build-profile',
    );
    const openObligations = obligationRecords.filter((r) => r.status === 'open');
    const waivedObligations = obligationRecords.filter((r) => r.status === 'waived');

    const costSummary = input.ledger.getCostSummary();
    const totalTokens = costSummary.inputTokens + costSummary.outputTokens;
    const cacheHitRate =
      costSummary.inputTokens > 0
        ? round(costSummary.cachedTokens / costSummary.inputTokens, 4)
        : 0;

    const wallTimeMs =
      input.wallTimeMs
      ?? (meta ? Math.max(0, Date.parse(generatedAt) - Date.parse(meta.createdAt)) : 0);
    const failedAttemptCandidates = input.ledger.getFailures(generation).failedAttempts.length;

    const report: ObservabilityReport = {
      version: 2,
      projectName: input.projectName,
      runId,
      generation,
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
        mergeQueueWaitMs: input.mergeQueueMetrics?.mergeQueueWaitMs ?? 0,
        rebaseRetries: input.mergeQueueMetrics?.rebaseRetries ?? 0,
        discardedCandidates: (input.mergeQueueMetrics?.discardedCandidates ?? 0) + failedAttemptCandidates,
        effectiveParallelWidth: input.effectiveParallelWidth ?? 0,
        serializationRatio: input.serializationRatio ?? 0,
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
      `- **Run ID**: \`${report.runId}\` (generation ${report.generation}, status: \`${report.status}\`)`,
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
