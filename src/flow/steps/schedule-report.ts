/**
 * Phase 3 post-contract scheduling report.
 *
 * Computes the effective Phase 4 schedule from the post-contract task graph
 * (`tasks-merged.json`) and compilation units (`compilation-units.json`) using
 * the exact same DAG layering, compilation-unit ordering, epoch grouping, and
 * target-file conflict batching rules that Phase 4 executes.
 *
 * Writes `schedule-report.json` and `schedule-report.md` under
 * `artifacts/planning/` so operators stopping after `--phase 3` can inspect
 * effective parallelism, singleton-stage concentration, unit DAG shape, and
 * target-file contention hotspots before committing to Phase 4.
 */

import { isAbsolute, join, relative, resolve } from 'node:path';
import type { FlowExecutionContext } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { CompilationUnit, MigrationTask } from '../../agents/types.js';
import {
  computeDagMetrics,
  computeTopologicalLayers,
  stripSccInternalDependencies,
  topologicalSort,
} from '../../execution/task-graph.js';
import { computeEpochs } from './phase4-sync-epoch.js';
import { splitTasksIntoSafeParallelBatches } from './phase4-substeps.js';
import { loadCompilationUnits } from './shared.js';
import { atomicWrite, ensureDir, fileExists, readJson, writeJson } from '../../util/fs.js';

export interface UnitLayerSummary {
  layer: number;
  unitIds: string[];
  taskCount: number;
}

export interface TargetFileHotspot {
  /** Target path relative to target.outputPath (POSIX separators). */
  targetFile: string;
  /** Number of tasks declaring this target file. */
  taskCount: number;
  /** Number of extra sequential tasks forced within the same topological level by contention on this file. */
  sameLevelConflicts: number;
  /** Compilation units of tasks claiming this file. */
  compilationUnits: string[];
  /** Task IDs claiming this file. */
  taskIds: string[];
}

export interface EpochScheduleSummary {
  index: number;
  levels: number[];
  units: string[];
  taskCount: number;
  levelWidths: number[];
  stageWidths: number[];
  singletonStageCount: number;
  maxStageWidth: number;
}

export interface Phase4ScheduleReport {
  generatedAt: string;
  executionMode: 'sync-epoch' | 'per-task';
  maxParallelAgents: number;
  epochControl: {
    levelsPerSync: number;
    testEveryNEpochs: number;
    preferCompilationUnitClosure: boolean;
    respectCompilationUnitOrder: boolean;
  };
  taskGraph: {
    taskCount: number;
    dependencyEdgeCount: number;
    dagCriticalPathDepth: number;
    dagMaxParallelism: number;
    unknownTargetFileTaskCount: number;
  };
  compilationUnits: {
    unitCount: number;
    layerDepth: number;
    maxSiblingUnitsPerLayer: number;
    layers: UnitLayerSummary[];
  };
  schedule: {
    epochCount: number;
    stageCount: number;
    singletonStageCount: number;
    singletonStagePct: number;
    tasksInSingletonStages: number;
    tasksInSingletonStagesPct: number;
    maxStageWidth: number;
    effectiveMaxStageWidth: number;
    avgStageWidth: number;
    epochs: EpochScheduleSummary[];
  };
  hotTargetFiles: TargetFileHotspot[];
}

export interface Phase3ScheduleReportOutput {
  scheduleReportJsonPath?: string;
  scheduleReportMarkdownPath?: string;
  epochCount: number;
  stageCount: number;
  singletonStageCount: number;
  maxStageWidth: number;
  hotTargetFileCount: number;
}

export interface BuildScheduleReportOptions {
  tasks: readonly MigrationTask[];
  sccs?: readonly (readonly string[])[];
  compilationUnits?: readonly CompilationUnit[];
  targetOutputPath: string;
  executionMode: 'sync-epoch' | 'per-task';
  maxParallelAgents: number;
  epochControl: {
    levelsPerSync: number;
    testEveryNEpochs: number;
    preferCompilationUnitClosure: boolean;
    respectCompilationUnitOrder: boolean;
  };
  generatedAt?: string;
}

function roundPct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 1000) / 10;
}

function normalizeDisplayTargetPath(targetFile: string, targetOutputPath: string): string {
  const normalizedOutput = resolve(targetOutputPath);
  const candidate = isAbsolute(targetFile) ? resolve(targetFile) : resolve(normalizedOutput, targetFile);
  const rel = relative(normalizedOutput, candidate).replace(/\\/g, '/');
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    return rel;
  }
  return targetFile.replace(/\\/g, '/');
}

function normalizeTasksForSchedule(
  tasks: readonly MigrationTask[],
  sccs: readonly (readonly string[])[],
): MigrationTask[] {
  const taskIds = new Set(tasks.map(t => t.id));
  const sanitized = tasks.map(task => {
    const validDeps = task.dependencies.filter(dep => taskIds.has(dep));
    return validDeps.length === task.dependencies.length ? task : { ...task, dependencies: validDeps };
  });
  return topologicalSort(stripSccInternalDependencies(sanitized, sccs));
}

function buildUnitLayerSummaries(
  compilationUnits: readonly CompilationUnit[],
  tasks: readonly MigrationTask[],
): Phase4ScheduleReport['compilationUnits'] {
  if (compilationUnits.length === 0) {
    return {
      unitCount: 0,
      layerDepth: 0,
      maxSiblingUnitsPerLayer: 0,
      layers: [],
    };
  }

  const taskCountByUnit = new Map<string, number>();
  for (const task of tasks) {
    if (!task.compilationUnit) continue;
    taskCountByUnit.set(task.compilationUnit, (taskCountByUnit.get(task.compilationUnit) ?? 0) + 1);
  }

  const unitLayers = computeTopologicalLayers(
    compilationUnits.map(unit => ({ id: unit.id, dependencies: unit.dependsOn })),
    { missingDependencyPolicy: 'ignore' },
  );

  const layers: UnitLayerSummary[] = unitLayers.map((layerUnits, layer) => {
    const unitIds = layerUnits.map(u => u.id);
    const taskCount = unitIds.reduce((sum, id) => sum + (taskCountByUnit.get(id) ?? 0), 0);
    return { layer, unitIds, taskCount };
  });

  const maxSiblingUnitsPerLayer = layers.reduce((max, l) => Math.max(max, l.unitIds.length), 0);
  return {
    unitCount: compilationUnits.length,
    layerDepth: layers.length,
    maxSiblingUnitsPerLayer,
    layers,
  };
}

/**
 * Compute the post-contract Phase 4 schedule and contention report from
 * the exact runtime scheduling algorithms.
 */
export function buildPhase4ScheduleReport(
  options: BuildScheduleReportOptions,
): Phase4ScheduleReport {
  const sccs = options.sccs ?? [];
  const compilationUnits = options.compilationUnits ?? [];
  const sortedTasks = normalizeTasksForSchedule(options.tasks, sccs);
  const dagMetrics = computeDagMetrics(sortedTasks);
  const unknownTargetFileTaskCount = sortedTasks.filter(t => t.targetFiles.length === 0).length;
  const unitSummary = buildUnitLayerSummaries(compilationUnits, sortedTasks);

  // Track global target-file claims and intra-level file-conflict counts.
  const hotspotMap = new Map<string, {
    taskIds: string[];
    units: Set<string>;
    sameLevelConflicts: number;
  }>();

  for (const task of sortedTasks) {
    const uniqueFiles = new Set(
      task.targetFiles.map(file => normalizeDisplayTargetPath(file, options.targetOutputPath)),
    );
    for (const file of uniqueFiles) {
      let entry = hotspotMap.get(file);
      if (!entry) {
        entry = { taskIds: [], units: new Set(), sameLevelConflicts: 0 };
        hotspotMap.set(file, entry);
      }
      entry.taskIds.push(task.id);
      if (task.compilationUnit) entry.units.add(task.compilationUnit);
    }
  }

  const recordLevelConflicts = (levels: readonly (readonly MigrationTask[])[]): void => {
    for (const level of levels) {
      const counts = new Map<string, number>();
      for (const task of level) {
        const uniqueFiles = new Set(
          task.targetFiles.map(file => normalizeDisplayTargetPath(file, options.targetOutputPath)),
        );
        for (const file of uniqueFiles) {
          counts.set(file, (counts.get(file) ?? 0) + 1);
        }
      }
      for (const [file, count] of counts) {
        if (count > 1) {
          const entry = hotspotMap.get(file);
          if (entry) entry.sameLevelConflicts += count - 1;
        }
      }
    }
  };

  let epochSummaries: EpochScheduleSummary[] = [];
  let allStageWidths: number[] = [];

  if (options.executionMode === 'sync-epoch' && sortedTasks.length > 0) {
    const epochs = computeEpochs(
      sortedTasks,
      options.epochControl.levelsPerSync,
      options.epochControl.preferCompilationUnitClosure,
      compilationUnits,
      options.epochControl.respectCompilationUnitOrder,
    );

    epochSummaries = epochs.map(epoch => {
      const subLevels = computeTopologicalLayers(epoch.tasks, { missingDependencyPolicy: 'ignore' });
      recordLevelConflicts(subLevels);
      const stages = subLevels.flatMap(level => splitTasksIntoSafeParallelBatches(level));
      const stageWidths = stages.map(stage => stage.length);
      allStageWidths.push(...stageWidths);

      const units = [...new Set(
        epoch.tasks.map(t => t.compilationUnit).filter((u): u is string => Boolean(u)),
      )];
      return {
        index: epoch.index,
        levels: [...epoch.levels],
        units,
        taskCount: epoch.tasks.length,
        levelWidths: subLevels.map(level => level.length),
        stageWidths,
        singletonStageCount: stageWidths.filter(w => w === 1).length,
        maxStageWidth: stageWidths.reduce((max, w) => Math.max(max, w), 0),
      };
    });
  } else if (sortedTasks.length > 0) {
    const globalLevels = computeTopologicalLayers(sortedTasks, { missingDependencyPolicy: 'ignore' });
    recordLevelConflicts(globalLevels);
    allStageWidths = sortedTasks.map(() => 1);
  }

  const stageCount = allStageWidths.length;
  const singletonStageCount = allStageWidths.filter(w => w === 1).length;
  const tasksInSingletonStages = singletonStageCount;
  const maxStageWidth = allStageWidths.reduce((max, w) => Math.max(max, w), 0);
  const effectiveMaxStageWidth = Math.min(maxStageWidth, Math.max(1, options.maxParallelAgents));
  const avgStageWidth = stageCount > 0
    ? Math.round((sortedTasks.length / stageCount) * 100) / 100
    : 0;

  const hotTargetFiles: TargetFileHotspot[] = [...hotspotMap.entries()]
    .filter(([, entry]) => entry.taskIds.length > 1)
    .map(([targetFile, entry]) => ({
      targetFile,
      taskCount: entry.taskIds.length,
      sameLevelConflicts: entry.sameLevelConflicts,
      compilationUnits: [...entry.units].sort(),
      taskIds: entry.taskIds,
    }))
    .sort((a, b) =>
      b.sameLevelConflicts - a.sameLevelConflicts
      || b.taskCount - a.taskCount
      || a.targetFile.localeCompare(b.targetFile),
    );

  return {
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    executionMode: options.executionMode,
    maxParallelAgents: options.maxParallelAgents,
    epochControl: { ...options.epochControl },
    taskGraph: {
      taskCount: dagMetrics.taskCount,
      dependencyEdgeCount: dagMetrics.dependencyEdgeCount,
      dagCriticalPathDepth: dagMetrics.criticalPathDepth,
      dagMaxParallelism: dagMetrics.maxParallelism,
      unknownTargetFileTaskCount,
    },
    compilationUnits: unitSummary,
    schedule: {
      epochCount: epochSummaries.length,
      stageCount,
      singletonStageCount,
      singletonStagePct: roundPct(singletonStageCount, stageCount),
      tasksInSingletonStages,
      tasksInSingletonStagesPct: roundPct(tasksInSingletonStages, sortedTasks.length),
      maxStageWidth,
      effectiveMaxStageWidth,
      avgStageWidth,
      epochs: epochSummaries,
    },
    hotTargetFiles,
  };
}

/** Render a human-readable Markdown report for post-Phase-3 review before Phase 4. */
export function renderPhase4ScheduleReportMarkdown(report: Phase4ScheduleReport): string {
  const lines: string[] = [
    '# Phase 4 Post-Contract Schedule Report',
    '',
    `Generated: ${report.generatedAt}`,
    '',
    '## Summary',
    '',
    '| Metric | Value |',
    '|--------|-------|',
    `| Execution mode | \`${report.executionMode}\` |`,
    `| Configured \`maxParallelAgents\` | ${report.maxParallelAgents} |`,
    `| Compilation units / DAG depth / max sibling units | ${report.compilationUnits.unitCount} / ${report.compilationUnits.layerDepth} / ${report.compilationUnits.maxSiblingUnitsPerLayer} |`,
    `| Tasks / dependency edges | ${report.taskGraph.taskCount} / ${report.taskGraph.dependencyEdgeCount} |`,
    `| Raw task-DAG depth / max width | ${report.taskGraph.dagCriticalPathDepth} / ${report.taskGraph.dagMaxParallelism} |`,
    `| Scheduled epochs | ${report.schedule.epochCount} |`,
    `| Generation stages (after target-file conflict batching) | ${report.schedule.stageCount} |`,
    `| Singleton stages | ${report.schedule.singletonStageCount}/${report.schedule.stageCount} (${report.schedule.singletonStagePct}% of stages; ${report.schedule.tasksInSingletonStagesPct}% of tasks) |`,
    `| Max / effective / avg stage width | ${report.schedule.maxStageWidth} / ${report.schedule.effectiveMaxStageWidth} / ${report.schedule.avgStageWidth} |`,
    `| Tasks with empty \`targetFiles\` (forced exclusive) | ${report.taskGraph.unknownTargetFileTaskCount} |`,
    `| \`epochControl\` | \`levelsPerSync=${report.epochControl.levelsPerSync}, testEveryNEpochs=${report.epochControl.testEveryNEpochs}, preferCompilationUnitClosure=${report.epochControl.preferCompilationUnitClosure}, respectCompilationUnitOrder=${report.epochControl.respectCompilationUnitOrder}\` |`,
    '',
  ];

  if (report.compilationUnits.layers.length > 0) {
    lines.push('## Compilation-Unit DAG Layers', '');
    lines.push('| Layer | Units | Tasks |');
    lines.push('|------:|-------|------:|');
    for (const layer of report.compilationUnits.layers) {
      lines.push(`| ${layer.layer} | ${layer.unitIds.join(', ')} | ${layer.taskCount} |`);
    }
    lines.push('');
  }

  lines.push('## Target-File Contention Hotspots', '');
  if (report.hotTargetFiles.length === 0) {
    lines.push('No target files are claimed by multiple tasks.', '');
  } else {
    lines.push('| Target File | Claiming Tasks | Same-Level Conflicts | Units |');
    lines.push('|-------------|---------------:|---------------------:|-------|');
    for (const hotspot of report.hotTargetFiles.slice(0, 20)) {
      const unitsLabel = hotspot.compilationUnits.length > 0 ? hotspot.compilationUnits.join(', ') : '-';
      lines.push(
        `| \`${hotspot.targetFile}\` | ${hotspot.taskCount} | ${hotspot.sameLevelConflicts} | ${unitsLabel} |`,
      );
    }
    if (report.hotTargetFiles.length > 20) {
      lines.push('', `_Showing top 20 of ${report.hotTargetFiles.length} shared target files; see \`schedule-report.json\` for the full list._`);
    }
    lines.push('');
  }

  if (report.schedule.epochs.length > 0) {
    lines.push('## Epoch Stage-Width Breakdown', '');
    lines.push('| Epoch | Units | Tasks | Level Widths | Stage Widths | Singleton Stages |');
    lines.push('|------:|-------|------:|--------------|--------------|-----------------:|');
    for (const ep of report.schedule.epochs) {
      const unitsLabel = ep.units.length > 0 ? ep.units.join(', ') : '-';
      lines.push(
        `| ${ep.index} | ${unitsLabel} | ${ep.taskCount} | [${ep.levelWidths.join(', ')}] | [${ep.stageWidths.join(', ')}] | ${ep.singletonStageCount}/${ep.stageWidths.length} |`,
      );
    }
    lines.push('');
  }

  lines.push(
    '## Pre-Phase-4 Review Checklist',
    '',
    '- Verify compilation-unit DAG depth and sibling-unit width reflect real source dependencies (no unnecessary linear crate chains).',
    '- Check **effective generation-stage widths** and singleton-stage share, not just raw task-DAG width or `maxParallelAgents`.',
    '- Inspect target-file hotspots with high `Same-Level Conflicts` or many claiming tasks; consider splitting responsibilities or refining guidance if avoidable.',
    '- Confirm Phase 3.5 interface contracts compile cleanly and foundational types have clear ownership.',
    '- Keep `respectCompilationUnitOrder`, `interfaceContracts`, and epoch validation enabled; adjust `epochControl` only after unit boundaries and ownership are sound.',
    '',
  );

  return lines.join('\n');
}

/**
 * Phase 3 finalization step: compute and persist the post-contract Phase 4
 * scheduling report under `artifacts/planning/schedule-report.{json,md}`.
 */
export async function runPhase3ScheduleReport(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<Phase3ScheduleReportOutput> {
  const ctx = flowCtx.context;
  const planningDir = ctx.paths.artifactsPlanningDir;
  const mergedTasksPath = join(planningDir, 'tasks-merged.json');

  if (!(await fileExists(mergedTasksPath))) {
    ctx.logger.info('No tasks-merged.json found — skipping Phase 3 schedule report');
    return {
      epochCount: 0,
      stageCount: 0,
      singletonStageCount: 0,
      maxStageWidth: 0,
      hotTargetFileCount: 0,
    };
  }

  const tasks = await readJson<MigrationTask[]>(mergedTasksPath);
  const sccsPath = join(planningDir, 'sccs.json');
  let sccs: string[][] = [];
  if (await fileExists(sccsPath)) {
    try {
      sccs = await readJson<string[][]>(sccsPath);
    } catch (err) {
      ctx.logger.warn(`Failed to parse sccs.json for schedule report: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const compilationUnits = await loadCompilationUnits(ctx);
  const epochCfg = ctx.config.pipeline.migration.epochs;

  const report = buildPhase4ScheduleReport({
    tasks,
    sccs,
    compilationUnits,
    targetOutputPath: ctx.config.target.outputPath,
    executionMode: ctx.config.pipeline.migration.mode ?? 'sync-epoch',
    maxParallelAgents: ctx.config.execution.maxParallelAgents,
    epochControl: {
      levelsPerSync: epochCfg?.levelsPerSync ?? 2,
      testEveryNEpochs: epochCfg?.testEveryNEpochs ?? 2,
      preferCompilationUnitClosure: epochCfg?.preferCompilationUnitClosure ?? true,
      respectCompilationUnitOrder: epochCfg?.respectCompilationUnitOrder ?? true,
    },
  });

  await ensureDir(planningDir);
  const scheduleReportJsonPath = join(planningDir, 'schedule-report.json');
  const scheduleReportMarkdownPath = join(planningDir, 'schedule-report.md');
  await writeJson(scheduleReportJsonPath, report);
  await atomicWrite(scheduleReportMarkdownPath, renderPhase4ScheduleReportMarkdown(report));

  const topHotspot = report.hotTargetFiles[0];
  const hotspotNote = topHotspot
    ? `; top hotspot ${topHotspot.targetFile} (${topHotspot.taskCount} tasks, ${topHotspot.sameLevelConflicts} same-level conflict(s))`
    : '; no shared target-file hotspots';

  ctx.logger.info(
    `Phase 3 schedule report: ${report.schedule.epochCount} epoch(s), ${report.schedule.stageCount} stage(s) ` +
    `(${report.schedule.singletonStageCount} singleton / ${report.schedule.singletonStagePct}%), ` +
    `max stage width ${report.schedule.maxStageWidth} (effective ${report.schedule.effectiveMaxStageWidth}/${report.maxParallelAgents}), ` +
    `unit DAG ${report.compilationUnits.unitCount} unit(s) across ${report.compilationUnits.layerDepth} layer(s)` +
    `${hotspotNote} → ${scheduleReportMarkdownPath}`,
  );
  await ctx.progress.appendEvent(
    `Phase 3 schedule report: ${report.schedule.epochCount} epoch(s), ${report.schedule.stageCount} stage(s), ` +
    `${report.schedule.singletonStageCount} singleton (${report.schedule.singletonStagePct}%), ` +
    `max stage width ${report.schedule.maxStageWidth} → schedule-report.md`,
  );

  return {
    scheduleReportJsonPath,
    scheduleReportMarkdownPath,
    epochCount: report.schedule.epochCount,
    stageCount: report.schedule.stageCount,
    singletonStageCount: report.schedule.singletonStageCount,
    maxStageWidth: report.schedule.maxStageWidth,
    hotTargetFileCount: report.hotTargetFiles.length,
  };
}
