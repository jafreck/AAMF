/**
 * Ledger hydration and Markdown/summary rendering helpers for `ProgressReporter`.
 *
 * @module observability/progress-hydrate
 */

import type { TaskDifficulty } from '../spec/contracts.js';
import type { RunLedger, UsageCoverage } from '../workspace/run-ledger.js';
import {
  STAGE_LABELS,
  isSyntheticLifecycleTaskId,
  type ProgressSnapshot,
  type SafePointSummary,
  type TaskProgressStatus,
  type UnitProgressStatus,
} from './progress-types.js';
import { formatUsageCoverage } from './usage.js';
import { formatCostUsd } from './visualizer-ui/format.js';

export type ProgressLedgerSource = Pick<
  RunLedger,
  'getRunMeta' | 'getCostSummary' | 'listSafePoints' | 'listUnits' | 'listTasks'
>;

export interface InternalTaskState {
  readonly unitId: string;
  readonly name: string;
  readonly dependsOn: readonly string[];
  readonly difficulty?: TaskDifficulty;
  readonly estimatedLines?: number;
  readonly ownedPaths?: readonly string[];
  readonly status: TaskProgressStatus;
  readonly wipCompleted?: boolean;
  readonly lastError?: string;
}

export interface InternalUnitMeta {
  readonly name: string;
  readonly targetPath?: string;
  readonly dependsOn: readonly string[];
}

export interface ProgressHydrationTarget {
  generation: number;
  invocations: number;
  inputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  usageCoverage: UsageCoverage;
  outputTokens: number;
  costUsd: number;
  activeWorkers: number;
  readonly stageLabel: string;
  readonly safePoints: SafePointSummary[];
  readonly unitMeta: Map<string, InternalUnitMeta>;
  readonly unitStatuses: Map<string, UnitProgressStatus>;
  readonly taskStatuses: Map<string, InternalTaskState>;
  applyStartedAt(value: string | number): void;
}

export function hydrateProgressFromLedger(
  target: ProgressHydrationTarget,
  ledger: ProgressLedgerSource,
  options?: { readonly stage?: number },
): { readonly stage: number; readonly label: string } | undefined {
  const meta = ledger.getRunMeta();
  target.generation = meta?.generation ?? 0;
  if (meta?.createdAt) {
    target.applyStartedAt(meta.createdAt);
  }

  const cost = ledger.getCostSummary();
  target.invocations = cost.invocations;
  target.inputTokens = cost.inputTokens;
  target.cachedTokens = cost.cachedTokens;
  target.cacheWriteTokens = cost.cacheWriteTokens;
  target.usageCoverage = { ...cost.usageCoverage };
  target.outputTokens = cost.outputTokens;
  target.costUsd = cost.costUsd;

  const ledgerUnits = ledger.listUnits();
  const unitById = new Map<string, (typeof ledgerUnits)[number]>(ledgerUnits.map((u) => [u.unitId, u]));
  const safePoints = ledger.listSafePoints();
  target.safePoints.length = 0;
  for (const sp of safePoints) {
    let activeLine = false;
    if (sp.generation === target.generation) {
      activeLine = true;
    } else if (sp.generation < target.generation) {
      if (sp.name === 'final' || sp.name === 'verified' || sp.name === 'oracle') {
        activeLine = false;
      } else if (sp.kind === 'cut') {
        activeLine =
          sp.unitCerts.length > 0
          && sp.unitCerts.every((cert) => {
            const currentUnit = unitById.get(cert.unitId);
            if (!currentUnit) return false;
            return (
              (currentUnit.cert?.commitOid !== undefined
                && currentUnit.cert.commitOid === cert.commitOid)
              || (currentUnit.certTree !== undefined && currentUnit.certTree === cert.treeOid)
            );
          });
      } else {
        activeLine = true;
      }
    }
    target.safePoints.push({
      name: sp.name,
      kind: sp.kind,
      recordedAt: sp.createdAt,
      generation: sp.generation,
      commitOid: sp.commitOid,
      treeOid: sp.treeOid,
      activeLine,
    });
  }

  target.activeWorkers = 0;
  for (const unit of ledgerUnits) {
    if (!target.unitMeta.has(unit.unitId)) {
      target.unitMeta.set(unit.unitId, {
        name: unit.packageName ?? unit.unitId,
        targetPath: unit.targetPath,
        dependsOn: [],
      });
    }
    const status: UnitProgressStatus =
      unit.status === 'provisional' || unit.cert?.status === 'provisional'
        ? 'provisional'
        : unit.status === 'certified' || unit.cert?.status === 'certified'
          ? 'certified'
          : unit.status === 'blocked' || unit.status === 'failed'
            ? 'failed'
            : unit.status === 'in-progress' || unit.status === 'running'
              ? 'in-progress'
              : 'pending';
    target.unitStatuses.set(unit.unitId, status);
  }

  for (const task of ledger.listTasks()) {
    if (isSyntheticLifecycleTaskId(task.taskId)) continue;
    const prev = target.taskStatuses.get(task.taskId);
    const isWipDone = Boolean(task.wipCompleted) && task.status !== 'integrated';
    const status: TaskProgressStatus =
      task.status === 'integrated' || isWipDone
        ? 'integrated'
        : task.status === 'failed'
          ? 'failed'
          : 'pending';
    target.taskStatuses.set(task.taskId, {
      unitId: task.unitId,
      name: prev?.name ?? task.taskId,
      dependsOn: prev?.dependsOn ?? [...task.dependsOn],
      ...(prev?.difficulty !== undefined ? { difficulty: prev.difficulty } : {}),
      ...(prev?.estimatedLines !== undefined ? { estimatedLines: prev.estimatedLines } : {}),
      status,
      ...(isWipDone ? { wipCompleted: true } : {}),
      ...(prev?.lastError !== undefined && status === 'failed' ? { lastError: prev.lastError } : {}),
    });
    if (status === 'integrated' && target.unitStatuses.get(task.unitId) === 'pending') {
      target.unitStatuses.set(task.unitId, 'in-progress');
    }
  }

  if (options?.stage !== undefined) {
    return { stage: options.stage, label: STAGE_LABELS[options.stage] ?? target.stageLabel };
  }

  const activeSafePoints = target.safePoints.filter((sp) => sp.activeLine !== false);
  const spNames = new Set(activeSafePoints.map((sp) => sp.name));
  const hasCut = activeSafePoints.some((sp) => sp.kind === 'cut');
  const hasUnitProgress =
    [...target.unitStatuses.values()].some((s) => s !== 'pending')
    || [...target.taskStatuses.values()].some((t) => t.status !== 'pending');
  if (spNames.has('final') || spNames.has('verified')) {
    return { stage: 5, label: STAGE_LABELS[5]! };
  } else if (spNames.has('oracle')) {
    return { stage: 4, label: STAGE_LABELS[4]! };
  } else if (hasCut || hasUnitProgress) {
    return { stage: 3, label: STAGE_LABELS[3]! };
  } else if (spNames.has('skeleton')) {
    return { stage: 2, label: STAGE_LABELS[2]! };
  } else if (spNames.has('plan')) {
    return { stage: 1, label: STAGE_LABELS[1]! };
  } else if (spNames.has('init')) {
    return { stage: 0, label: STAGE_LABELS[0]! };
  }
  return undefined;
}

export function formatProgressSummary(s: ProgressSnapshot): string {
  const pct = s.tasksTotal > 0 ? Math.round((s.tasksCompleted / s.tasksTotal) * 100) : 0;
  const cachePct = (s.cacheHitRate * 100).toFixed(1);
  const lines = [
    `[${s.projectName}] ${s.stageLabel} | Units: ${s.unitsCertified}/${s.unitsTotal} | Tasks: ${s.tasksCompleted}/${s.tasksTotal} (${pct}%)`,
    `Active workers: ${s.activeWorkers} | Estimated cost: ${formatCostUsd(s.costUsd)} | Cache hit: ${cachePct}% (${s.cacheWriteTokens} cache writes) | Merge wait: ${s.mergeQueueWaitMs}ms (rebases: ${s.rebaseRetries})`,
    `Usage coverage: ${formatUsageCoverage(s.usageCoverage)}`,
  ];
  if (s.safePoints.length > 0) {
    lines.push(`Safe points: ${s.safePoints.map((sp) => sp.name).join(', ')}`);
  }
  return lines.join('\n');
}

export function renderProgressMarkdown(s: ProgressSnapshot): string {
  const cachePct = (s.cacheHitRate * 100).toFixed(1);
  const lines: string[] = [
    `# Migration Progress — ${s.projectName}`,
    '',
    `- **Run ID**: \`${s.runId}\``,
    ...(s.runStatus !== undefined
      ? [`- **Run Status**: ${s.runStatus}${s.runStatusReason ? ` — ${s.runStatusReason}` : ''}`]
      : []),
    `- **Stage**: ${s.currentStage} (${s.stageLabel})`,
    `- **Updated**: ${s.updatedAt}`,
    `- **Wall Time**: ${(s.wallTimeMs / 1000).toFixed(1)}s`,
    `- **Active Workers**: ${s.activeWorkers}`,
    `- **Units Certified**: ${s.unitsCertified} / ${s.unitsTotal}`,
    `- **Tasks Integrated**: ${s.tasksCompleted} / ${s.tasksTotal} (running: ${s.tasksRunning}, failed: ${s.tasksFailed})`,
    `- **Effective Parallel Width**: ${s.effectiveParallelWidth} (serialization ratio: ${s.serializationRatio})`,
    `- **Estimated Cost**: ${formatCostUsd(s.costUsd)} (${s.invocations} invocations)`,
    `- **Recorded Tokens**: ${s.inputTokens} input (${s.cachedTokens} cache reads, ${s.cacheWriteTokens} cache writes, ${cachePct}% cache hit), ${s.outputTokens} output`,
    `- **Usage Coverage**: ${formatUsageCoverage(s.usageCoverage)}`,
    `- **Merge Queue**: wait ${s.mergeQueueWaitMs}ms, rebases ${s.rebaseRetries}, discarded ${s.discardedCandidates}`,
    '',
  ];

  if (s.safePoints.length > 0) {
    lines.push('## Safe Points', '');
    for (const sp of s.safePoints) {
      lines.push(`- \`${sp.name}\` (${sp.kind}) — ${sp.recordedAt}`);
    }
    lines.push('');
  }

  if (s.units.length > 0) {
    lines.push('## Compilation Units', '', '| Unit | Status | Tasks |', '|------|--------|-------|');
    for (const u of s.units) {
      lines.push(`| \`${u.unitId}\` | ${u.status} | ${u.completedTasks}/${u.totalTasks} |`);
    }
    lines.push('');
  }

  if (s.tasks.length > 0) {
    lines.push(
      '## Tasks',
      '',
      '| Task | Unit | Status | Depends On |',
      '|------|------|--------|------------|',
    );
    for (const t of s.tasks) {
      const deps = t.dependsOn.length > 0 ? t.dependsOn.map((d) => `\`${d}\``).join(', ') : '—';
      lines.push(`| \`${t.taskId}\` | \`${t.unitId}\` | ${t.status} | ${deps} |`);
    }
    lines.push('');
  }

  lines.push('Interactive visualization: [`progress.html`](./progress.html)', '');
  return lines.join('\n');
}
