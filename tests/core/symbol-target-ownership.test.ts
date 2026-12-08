import { describe, it, expect, afterEach } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentContext, CompilationUnit, MigrationTask } from '../../src/agents/types.js';
import { remapTasksFromInterfaceContracts } from '../../src/core/task-projector.js';
import { buildUnitTaskOwnershipSummaries, runPhase3Contracts } from '../../src/flow/steps/planning.js';
import { buildPhase4ScheduleReport, runPhase3ScheduleReport } from '../../src/flow/steps/schedule-report.js';
import { buildPhase4Subflow, computePhase4Concurrency } from '../../src/flow/steps/migration.js';
import { Phase4CheckpointAdapter } from '../../src/flow/checkpoint-adapter.js';
import { FlowRunner } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../../src/flow/context.js';
import { createMockLauncher, setupFlowTest, type FlowTestEnv } from '../helpers/flow-mocks.js';

function makeTask(id: string, overrides: Partial<MigrationTask> = {}): MigrationTask {
  return {
    id,
    name: `Task ${id}`,
    sourceFiles: ['/src/src/coreclr/gc/gc.cpp'],
    targetFiles: ['/out/crates/coreclr-gc/src/gc.rs'],
    knowledgeBaseRef: `kb/${id}`,
    dependencies: [],
    complexity: 'moderate',
    description: `Migrate ${id}`,
    acceptanceCriteria: ['Compiles'],
    parityChecks: ['Matches'],
    compilationUnit: 'coreclr-gc',
    ...overrides,
  };
}

describe('Symbol-scope target-module ownership', () => {
  it('remaps same-file tasks to disjoint submodules via taskId and symbol selectors while enforcing barrel/facade safety guards', () => {
    const units: CompilationUnit[] = [
      {
        id: 'coreclr-gc',
        name: 'CoreCLR GC',
        targetPath: 'crates/coreclr-gc',
        sourceFiles: ['src/coreclr/gc/gc.cpp', 'src/coreclr/gc/gcee.cpp'],
        dependsOn: [],
      },
    ];

    const tasks: MigrationTask[] = [
      makeTask('task-alloc', {
        symbols: [
          { name: 'gc_alloc_soh', kind: 'function', file: '/src/src/coreclr/gc/gc.cpp', startLine: 1, endLine: 200 },
        ],
      }),
      makeTask('task-mark', {
        symbols: [
          { name: 'gc_mark_phase', kind: 'function', file: '/src/src/coreclr/gc/gc.cpp', startLine: 201, endLine: 400 },
          { name: 'gc_sweep_phase', kind: 'function', file: '/src/src/coreclr/gc/gc.cpp', startLine: 401, endLine: 600 },
        ],
      }),
      // Partial symbol coverage should fall back cleanly to sourceFileMappings
      makeTask('task-partial', {
        symbols: [
          { name: 'gc_mark_phase', kind: 'function', file: '/src/src/coreclr/gc/gc.cpp', startLine: 201, endLine: 250 },
          { name: 'gc_unmapped_helper', kind: 'function', file: '/src/src/coreclr/gc/gc.cpp', startLine: 601, endLine: 650 },
        ],
      }),
      // Attempted unsafe mappings targeting root barrel or shared facade must be rejected
      makeTask('task-barrel-attempt'),
      makeTask('task-facade-attempt'),
    ];

    const result = remapTasksFromInterfaceContracts({
      tasks,
      units,
      targetLanguage: 'rust',
      sourceRoot: '/src',
      outputPath: '/out',
      contracts: [
        {
          unitId: 'coreclr-gc',
          targetPath: 'crates/coreclr-gc',
          sourceFileMappings: {
            'src/coreclr/gc/gc.cpp': 'crates/coreclr-gc/src/gc/misc.rs',
          },
          symbolTargetMappings: [
            {
              taskId: 'task-alloc',
              sourceFile: 'src/coreclr/gc/gc.cpp',
              targetFile: 'crates/coreclr-gc/src/gc/alloc.rs',
              facadeFile: 'crates/coreclr-gc/src/gc/mod.rs',
            },
            {
              sourceFile: 'src/coreclr/gc/gc.cpp',
              symbols: ['gc_mark_phase', 'gc_sweep_phase'],
              targetFile: 'src/gc/mark_sweep.rs', // relative to unit targetPath
              facadeFile: 'src/gc/mod.rs',
            },
            {
              taskId: 'task-barrel-attempt',
              sourceFile: 'src/coreclr/gc/gc.cpp',
              targetFile: 'crates/coreclr-gc/src/lib.rs', // rejected: unit root barrel
            },
            {
              taskId: 'task-facade-attempt',
              sourceFile: 'src/coreclr/gc/gc.cpp',
              targetFile: 'crates/coreclr-gc/src/gc/mod.rs', // rejected: declared shared facade
            },
          ],
        },
      ],
    });

    expect(result.symbolTargetMappingCount).toBe(2);
    expect(result.symbolMappedTaskCount).toBe(2);

    const byId = new Map(result.tasks.map(t => [t.id, t]));
    expect(byId.get('task-alloc')?.targetFiles).toEqual(['/out/crates/coreclr-gc/src/gc/alloc.rs']);
    expect(byId.get('task-alloc')?.facadeFiles).toEqual(['/out/crates/coreclr-gc/src/gc/mod.rs']);

    expect(byId.get('task-mark')?.targetFiles).toEqual(['/out/crates/coreclr-gc/src/gc/mark_sweep.rs']);
    expect(byId.get('task-mark')?.facadeFiles).toEqual(['/out/crates/coreclr-gc/src/gc/mod.rs']);

    // Partial coverage and rejected unsafe entries fall back safely to sourceFileMappings
    expect(byId.get('task-partial')?.targetFiles).toEqual(['/out/crates/coreclr-gc/src/gc/misc.rs']);
    expect(byId.get('task-partial')?.facadeFiles).toBeUndefined();
    expect(byId.get('task-barrel-attempt')?.targetFiles).toEqual(['/out/crates/coreclr-gc/src/gc/misc.rs']);
    expect(byId.get('task-facade-attempt')?.targetFiles).toEqual(['/out/crates/coreclr-gc/src/gc/misc.rs']);
  });

  it('builds compact unitTasks ownership summaries highlighting same-level peers on monolithic files', () => {
    const tasks: MigrationTask[] = [
      makeTask('gc-base', {
        dependencies: [],
        symbols: [{ name: 'GCHeap', kind: 'struct', file: '/src/src/coreclr/gc/gc.cpp', startLine: 1, endLine: 100 }],
        totalLines: 100,
      }),
      makeTask('gc-alloc', {
        dependencies: ['gc-base'],
        symbols: [{ name: 'alloc_soh', kind: 'function', file: '/src/src/coreclr/gc/gc.cpp', startLine: 101, endLine: 500 }],
        totalLines: 400,
      }),
      makeTask('gc-mark', {
        dependencies: ['gc-base'],
        symbols: [{ name: 'mark_phase', kind: 'function', file: '/src/src/coreclr/gc/gc.cpp', startLine: 501, endLine: 900 }],
        totalLines: 400,
      }),
      // Single-task file should be omitted to avoid context bloat
      makeTask('gc-unique', {
        sourceFiles: ['/src/src/coreclr/gc/handletable.cpp'],
        targetFiles: ['/out/crates/coreclr-gc/src/handletable.rs'],
        dependencies: [],
        symbols: [{ name: 'create_handle', kind: 'function', file: '/src/src/coreclr/gc/handletable.cpp', startLine: 1, endLine: 50 }],
      }),
    ];

    const summaries = buildUnitTaskOwnershipSummaries(tasks, 'coreclr-gc', '/src');
    expect(summaries.map(s => s.taskId)).toEqual(['gc-base', 'gc-alloc', 'gc-mark']);
    expect(summaries.find(s => s.taskId === 'gc-base')?.sameLevelPeers).toEqual([]);
    expect(summaries.find(s => s.taskId === 'gc-alloc')?.sameLevelPeers).toEqual(['gc-mark']);
    expect(summaries.find(s => s.taskId === 'gc-mark')?.sameLevelPeers).toEqual(['gc-alloc']);
  });
});

describe('Phase 3.5 -> Schedule Report -> Phase 4 symbol-scope ownership flow', () => {
  let env: FlowTestEnv;

  afterEach(async () => {
    if (env) await env.cleanup();
  });

  it('passes unitTasks to contract designer, eliminates same-level conflicts in schedule report, and forwards readOnlyContextFiles in Phase 4', async () => {
    const units: CompilationUnit[] = [
      {
        id: 'coreclr-gc',
        name: 'CoreCLR GC',
        targetPath: 'crates/coreclr-gc',
        sourceFiles: ['src/coreclr/gc/gc.cpp'],
        dependsOn: [],
      },
    ];

    let capturedUnitTasks: unknown;
    const capturedContexts = new Map<string, AgentContext>();
    env = await setupFlowTest(async (inv) => {
      if (inv.agent === 'code-migrator' || inv.agent === 'parity-verifier') {
        capturedContexts.set(`${inv.agent}:${inv.workItemId}`, JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext);
      }
      if (inv.agent === 'interface-contract-designer') {
        const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext;
        capturedUnitTasks = ctxJson.payload?.unitTasks;
        const gcDir = join(env.ctx.config.target.outputPath, 'crates', 'coreclr-gc', 'src', 'gc');
        await mkdir(gcDir, { recursive: true });
        await writeFile(join(gcDir, 'mod.rs'), 'pub mod alloc;\npub mod mark;\npub mod bgc;\npub struct GcHeap;\n', 'utf-8');
        await writeFile(join(gcDir, 'alloc.rs'), 'use super::GcHeap;\nimpl GcHeap { pub fn alloc(&mut self) { todo!() } }\n', 'utf-8');
        await writeFile(join(gcDir, 'mark.rs'), 'use super::GcHeap;\nimpl GcHeap { pub fn mark(&mut self) { todo!() } }\n', 'utf-8');
        await writeFile(join(gcDir, 'bgc.rs'), 'use super::GcHeap;\nimpl GcHeap { pub fn bgc(&mut self) { todo!() } }\n', 'utf-8');
        return {
          ...(await createMockLauncher()(inv)),
          extensions: {
            outputParsed: true,
            outputFiles: [
              'crates/coreclr-gc/src/gc/mod.rs',
              'crates/coreclr-gc/src/gc/alloc.rs',
              'crates/coreclr-gc/src/gc/mark.rs',
              'crates/coreclr-gc/src/gc/bgc.rs',
            ],
            structuredOutput: {
              status: 'completed',
              outputFiles: [
                'crates/coreclr-gc/src/gc/mod.rs',
                'crates/coreclr-gc/src/gc/alloc.rs',
                'crates/coreclr-gc/src/gc/mark.rs',
                'crates/coreclr-gc/src/gc/bgc.rs',
              ],
              contracts: [
                { name: 'GcHeap', kind: 'struct', modulePath: 'coreclr_gc::gc', signature: 'pub struct GcHeap' },
              ],
              errorTypes: [],
              sourceFileMappings: {
                'src/coreclr/gc/gc.cpp': 'crates/coreclr-gc/src/gc/misc.rs',
              },
              symbolTargetMappings: [
                {
                  taskId: 'gc-alloc',
                  sourceFile: 'src/coreclr/gc/gc.cpp',
                  targetFile: 'crates/coreclr-gc/src/gc/alloc.rs',
                  facadeFile: 'crates/coreclr-gc/src/gc/mod.rs',
                },
                {
                  taskId: 'gc-mark',
                  sourceFile: 'src/coreclr/gc/gc.cpp',
                  targetFile: 'crates/coreclr-gc/src/gc/mark.rs',
                  facadeFile: 'crates/coreclr-gc/src/gc/mod.rs',
                },
                {
                  taskId: 'gc-bgc',
                  sourceFile: 'src/coreclr/gc/gc.cpp',
                  targetFile: 'crates/coreclr-gc/src/gc/bgc.rs',
                  facadeFile: 'crates/coreclr-gc/src/gc/mod.rs',
                },
              ],
            },
          },
        };
      }
      return createMockLauncher()(inv);
    }, {
      target: { language: 'rust', buildCommand: undefined, testCommand: undefined },
      execution: { maxParallelAgents: 4 },
      pipeline: {
        interfaceContracts: { enabled: true },
        migration: {
          epochs: {
            levelsPerSync: 2,
            testEveryNEpochs: 1,
            preferCompilationUnitClosure: false,
            respectCompilationUnitOrder: true,
            maxConvergenceIterations: 1,
          },
        },
      },
    });

    const planningDir = env.ctx.paths.artifactsPlanningDir;
    await mkdir(planningDir, { recursive: true });
    await writeFile(join(planningDir, 'compilation-units.json'), JSON.stringify(units));

    const gcSrc = join(env.ctx.config.source.path, 'src/coreclr/gc/gc.cpp');
    const sharedTarget = join(env.ctx.config.target.outputPath, 'crates/coreclr-gc/src/gc.rs');
    const initialTasks: MigrationTask[] = [
      makeTask('gc-alloc', { sourceFiles: [gcSrc], targetFiles: [sharedTarget] }),
      makeTask('gc-mark', { sourceFiles: [gcSrc], targetFiles: [sharedTarget] }),
      makeTask('gc-bgc', { sourceFiles: [gcSrc], targetFiles: [sharedTarget] }),
    ];

    // Baseline schedule before symbol-scope remapping: 3 singleton stages, 2 same-level conflicts
    const beforeReport = buildPhase4ScheduleReport({
      tasks: initialTasks,
      compilationUnits: units,
      targetOutputPath: env.ctx.config.target.outputPath,
      maxParallelAgents: 4,
      epochControl: {
        levelsPerSync: 2,
        testEveryNEpochs: 1,
        preferCompilationUnitClosure: false,
        respectCompilationUnitOrder: true,
      },
    });
    expect(beforeReport.schedule.stageCount).toBe(3);
    expect(beforeReport.schedule.maxStageWidth).toBe(1);
    expect(beforeReport.hotTargetFiles[0]?.sameLevelConflicts).toBe(2);

    await writeFile(join(planningDir, 'tasks-merged.json'), JSON.stringify(initialTasks, null, 2));

    await runPhase3Contracts(env.flowCtx);
    expect(Array.isArray(capturedUnitTasks)).toBe(true);
    expect((capturedUnitTasks as Array<{ taskId: string; sameLevelPeers: string[] }>).find(t => t.taskId === 'gc-alloc')?.sameLevelPeers)
      .toEqual(['gc-bgc', 'gc-mark']);

    const contractsMd = await readFile(join(planningDir, 'interface-contracts.md'), 'utf-8');
    expect(contractsMd).toContain('### Symbol-Scope Target Module Mappings');
    expect(contractsMd).toContain('crates/coreclr-gc/src/gc/alloc.rs');

    // Post-contract schedule report: all 3 tasks run in a single width-3 parallel stage with 0 conflicts
    const scheduleOut = await runPhase3ScheduleReport(env.flowCtx);
    expect(scheduleOut.stageCount).toBe(1);
    expect(scheduleOut.singletonStageCount).toBe(0);
    expect(scheduleOut.maxStageWidth).toBe(3);
    expect(scheduleOut.hotTargetFileCount).toBe(0);

    // Phase 4 passes facadeFile in readOnlyContextFiles & inputFiles, never in targetFiles
    const phase4Flow = await buildPhase4Subflow(env.flowCtx);
    const runner = new FlowRunner<MigrationFlowContext>();
    const runResult = await runner.run(phase4Flow, env.ctx, {
      checkpoint: new Phase4CheckpointAdapter(env.checkpoint),
      concurrency: computePhase4Concurrency(env.ctx),
    });
    expect(runResult.status).toBe('completed');

    for (const agentType of ['code-migrator', 'parity-verifier'] as const) {
      const ctxJson = capturedContexts.get(`${agentType}:gc-alloc`)!;
      const workerTargetRoot = ctxJson.config.target.outputPath;
      const expectedFacade = join(workerTargetRoot, 'crates/coreclr-gc/src/gc/mod.rs');
      expect(ctxJson.payload?.targetFiles).toEqual([
        join(workerTargetRoot, 'crates/coreclr-gc/src/gc/alloc.rs'),
      ]);
      expect(ctxJson.payload?.readOnlyContextFiles).toEqual([expectedFacade]);
      expect(ctxJson.inputFiles).toContain(expectedFacade);
    }
  }, 15_000);
});
