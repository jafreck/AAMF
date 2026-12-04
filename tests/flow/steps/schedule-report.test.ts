import { describe, it, expect, afterEach } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CompilationUnit, MigrationTask } from '../../../src/agents/types.js';
import {
  buildPhase4ScheduleReport,
  renderPhase4ScheduleReportMarkdown,
  runPhase3ScheduleReport,
  type Phase4ScheduleReport,
} from '../../../src/flow/steps/schedule-report.js';
import { setupFlowTest, createMockLauncher, type FlowTestEnv } from '../../helpers/flow-mocks.js';

function makeTask(
  id: string,
  overrides: Partial<MigrationTask> = {},
): MigrationTask {
  return {
    id,
    name: `Task ${id}`,
    sourceFiles: [`src/${id}.cpp`],
    targetFiles: [`/out/crates/core/src/${id}.rs`],
    knowledgeBaseRef: `kb/${id}`,
    dependencies: [],
    complexity: 'moderate',
    description: `Migrate ${id}`,
    acceptanceCriteria: ['Compiles'],
    parityChecks: ['Matches behavior'],
    ...overrides,
  };
}

describe('buildPhase4ScheduleReport', () => {
  it('computes unit-layer width, effective stage width after target-file conflicts, and hotspots', () => {
    const units: CompilationUnit[] = [
      { id: 'pal', name: 'PAL', targetPath: 'crates/pal', sourceFiles: ['pal.cpp'], dependsOn: [] },
      { id: 'gc', name: 'GC', targetPath: 'crates/gc', sourceFiles: ['gc.cpp'], dependsOn: ['pal'] },
      { id: 'jit', name: 'JIT', targetPath: 'crates/jit', sourceFiles: ['jit.cpp'], dependsOn: ['pal'] },
      { id: 'vm', name: 'VM', targetPath: 'crates/vm', sourceFiles: ['vm.cpp'], dependsOn: ['gc', 'jit'] },
    ];

    const tasks: MigrationTask[] = [
      makeTask('pal-1', { compilationUnit: 'pal', targetFiles: ['/out/crates/pal/src/init.rs'] }),
      // Two independent GC tasks colliding on the same target file in the same topological level
      makeTask('gc-1', { compilationUnit: 'gc', dependencies: ['pal-1'], targetFiles: ['/out/crates/gc/src/heap.rs'] }),
      makeTask('gc-2', { compilationUnit: 'gc', dependencies: ['pal-1'], targetFiles: ['/out/crates/gc/src/heap.rs'] }),
      // Independent sibling unit (JIT) in the same unit layer with distinct target file
      makeTask('jit-1', { compilationUnit: 'jit', dependencies: ['pal-1'], targetFiles: ['/out/crates/jit/src/codegen.rs'] }),
      // Downstream VM task with empty targetFiles (forced exclusive singleton)
      makeTask('vm-1', { compilationUnit: 'vm', dependencies: ['gc-2', 'jit-1'], targetFiles: [] }),
    ];

    const report = buildPhase4ScheduleReport({
      tasks,
      compilationUnits: units,
      targetOutputPath: '/out',
      executionMode: 'sync-epoch',
      maxParallelAgents: 12,
      epochControl: {
        levelsPerSync: 2,
        testEveryNEpochs: 1,
        preferCompilationUnitClosure: false,
        respectCompilationUnitOrder: true,
      },
      generatedAt: '2026-12-04T00:00:00.000Z',
    });

    // Unit DAG: layer 0 = [pal], layer 1 = [gc, jit] (width 2), layer 2 = [vm]
    expect(report.compilationUnits.unitCount).toBe(4);
    expect(report.compilationUnits.layerDepth).toBe(3);
    expect(report.compilationUnits.maxSiblingUnitsPerLayer).toBe(2);
    expect(report.compilationUnits.layers).toEqual([
      { layer: 0, unitIds: ['pal'], taskCount: 1 },
      { layer: 1, unitIds: ['gc', 'jit'], taskCount: 3 },
      { layer: 2, unitIds: ['vm'], taskCount: 1 },
    ]);

    // Raw task DAG has max width 3 ([gc-1, gc-2, jit-1]), but file contention on gc/src/heap.rs
    // splits layer 1 into [gc-1, jit-1] (width 2) + [gc-2] (width 1)
    expect(report.taskGraph.dagMaxParallelism).toBe(3);
    expect(report.taskGraph.unknownTargetFileTaskCount).toBe(1);
    expect(report.schedule.epochCount).toBe(3);
    expect(report.schedule.stageCount).toBe(4);
    expect(report.schedule.maxStageWidth).toBe(2);
    expect(report.schedule.effectiveMaxStageWidth).toBe(2);
    expect(report.schedule.singletonStageCount).toBe(3);
    expect(report.schedule.epochs[1]).toMatchObject({
      index: 1,
      units: ['gc', 'jit'],
      taskCount: 3,
      levelWidths: [3],
      stageWidths: [2, 1],
      singletonStageCount: 1,
      maxStageWidth: 2,
    });

    expect(report.hotTargetFiles).toEqual([
      {
        targetFile: 'crates/gc/src/heap.rs',
        taskCount: 2,
        sameLevelConflicts: 1,
        compilationUnits: ['gc'],
        taskIds: ['gc-1', 'gc-2'],
      },
    ]);

    const markdown = renderPhase4ScheduleReportMarkdown(report);
    expect(markdown).toContain('# Phase 4 Post-Contract Schedule Report');
    expect(markdown).toContain('crates/gc/src/heap.rs');
    expect(markdown).toContain('Pre-Phase-4 Review Checklist');
  });

  it('reports serial singleton stages in per-task mode while still surfacing hotspots', () => {
    const tasks: MigrationTask[] = [
      makeTask('t1', { targetFiles: ['/out/src/shared.rs'] }),
      makeTask('t2', { targetFiles: ['/out/src/shared.rs'] }),
    ];

    const report = buildPhase4ScheduleReport({
      tasks,
      targetOutputPath: '/out',
      executionMode: 'per-task',
      maxParallelAgents: 4,
      epochControl: {
        levelsPerSync: 2,
        testEveryNEpochs: 2,
        preferCompilationUnitClosure: true,
        respectCompilationUnitOrder: true,
      },
    });

    expect(report.schedule.epochCount).toBe(0);
    expect(report.schedule.stageCount).toBe(2);
    expect(report.schedule.singletonStageCount).toBe(2);
    expect(report.schedule.maxStageWidth).toBe(1);
    expect(report.hotTargetFiles[0]).toMatchObject({
      targetFile: 'src/shared.rs',
      taskCount: 2,
      sameLevelConflicts: 1,
    });
  });
});

describe('runPhase3ScheduleReport', () => {
  let env: FlowTestEnv;

  afterEach(async () => {
    if (env) await env.cleanup();
  });

  it('skips cleanly when tasks-merged.json does not exist', async () => {
    env = await setupFlowTest(createMockLauncher());
    const out = await runPhase3ScheduleReport(env.flowCtx);
    expect(out.scheduleReportJsonPath).toBeUndefined();
    expect(out.epochCount).toBe(0);
    expect(out.stageCount).toBe(0);
  });

  it('writes schedule-report.json and schedule-report.md from post-contract artifacts', async () => {
    env = await setupFlowTest(createMockLauncher());
    const planningDir = env.ctx.paths.artifactsPlanningDir;
    await mkdir(planningDir, { recursive: true });

    const units: CompilationUnit[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['a.cpp'], dependsOn: [] },
      { id: 'jit', name: 'JIT', targetPath: 'crates/jit', sourceFiles: ['j.cpp'], dependsOn: ['core'] },
    ];
    const tasks: MigrationTask[] = [
      makeTask('t-core', {
        compilationUnit: 'core',
        targetFiles: [join(env.ctx.config.target.outputPath, 'crates/core/src/a.rs')],
      }),
      makeTask('t-jit-1', {
        compilationUnit: 'jit',
        dependencies: ['t-core'],
        targetFiles: [join(env.ctx.config.target.outputPath, 'crates/jit/src/emit.rs')],
      }),
      makeTask('t-jit-2', {
        compilationUnit: 'jit',
        dependencies: ['t-core'],
        targetFiles: [join(env.ctx.config.target.outputPath, 'crates/jit/src/emit.rs')],
      }),
    ];

    await writeFile(join(planningDir, 'compilation-units.json'), JSON.stringify(units, null, 2));
    await writeFile(join(planningDir, 'tasks-merged.json'), JSON.stringify(tasks, null, 2));
    await writeFile(join(planningDir, 'sccs.json'), '[]');

    const out = await runPhase3ScheduleReport(env.flowCtx);
    expect(out.scheduleReportJsonPath).toBe(join(planningDir, 'schedule-report.json'));
    expect(out.scheduleReportMarkdownPath).toBe(join(planningDir, 'schedule-report.md'));
    expect(out.epochCount).toBe(2);
    expect(out.stageCount).toBe(3);
    expect(out.singletonStageCount).toBe(3);
    expect(out.hotTargetFileCount).toBe(1);

    const parsed = JSON.parse(await readFile(out.scheduleReportJsonPath!, 'utf-8')) as Phase4ScheduleReport;
    expect(parsed.hotTargetFiles[0]?.targetFile).toBe('crates/jit/src/emit.rs');
    expect(parsed.hotTargetFiles[0]?.sameLevelConflicts).toBe(1);

    const markdown = await readFile(out.scheduleReportMarkdownPath!, 'utf-8');
    expect(markdown).toContain('crates/jit/src/emit.rs');
  });
});
