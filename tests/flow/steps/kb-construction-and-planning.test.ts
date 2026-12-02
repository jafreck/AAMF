/**
 * Phase 2 — Knowledge Base Construction (step-level tests)
 * Phase 3 — Migration Strategy (step-level tests)
 *
 * Tests the individual step functions that replaced the orchestrator's
 * executePhase3() and executePhase4() methods.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { openDb, presentationLineToStorage } from '@jafreck/lore';
import { FlowRunner } from '@cadre-dev/framework/flow';
import { launchKnowledgeBuilder } from '../../../src/flow/steps/kb-construction.js';
import { launchMigrationPlanner } from '../../../src/flow/steps/planning.js';
import { buildPhase4Subflow, computePhase4Concurrency } from '../../../src/flow/steps/migration.js';
import { Phase4CheckpointAdapter } from '../../../src/flow/checkpoint-adapter.js';
import type { MigrationFlowContext } from '../../../src/flow/context.js';
import type { AgentContext, CompilationUnit, MigrationTask } from '../../../src/agents/types.js';
import { ScenarioPromptCatalog } from '../../../src/agents/prompt-catalog.js';
import { buildScenarioInvocationRequest, toFrameworkInvocation } from '../../../src/core/agent-launcher.js';
import { fileExists } from '../../../src/util/fs.js';
import { ScriptedAgentLauncher } from '../../helpers/scripted-agent-launcher.js';
import {
  setupFlowTest,
  createMockLauncher,
  createFailingLauncher,
} from '../../helpers/flow-mocks.js';
import type { FlowTestEnv } from '../../helpers/flow-mocks.js';

let env: FlowTestEnv;

afterEach(async () => {
  if (env) await env.cleanup();
});

// ─── Phase 2 — Knowledge Base Construction ──────────────────────────────────

describe('launchKnowledgeBuilder', () => {
  it('should return success when knowledge-builder agent succeeds', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const result = await launchKnowledgeBuilder(env.flowCtx);

    expect(result.phase).toBe(2);
    expect(result.name).toBe('Knowledge Base Construction');
    expect(result.success).toBe(true);
    expect(await fileExists(join(env.ctx.paths.knowledgeBaseDir, 'modules'))).toBe(true);
  });

  it('should throw MigrationError when knowledge-builder fails', async () => {
    const launcherFn = createFailingLauncher(['knowledge-builder']);
    env = await setupFlowTest(launcherFn);

    await expect(launchKnowledgeBuilder(env.flowCtx)).rejects.toThrow(/Phase 2.*failed/);
  });

  it('should skip when phase 2 is already completed (checkpoint resume)', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    // Mark phase 2 as complete in checkpoint
    await env.checkpoint.completePhase(2, env.ctx.paths.knowledgeBaseDir);

    const result = await launchKnowledgeBuilder(env.flowCtx);

    expect(result.phase).toBe(2);
    expect(result.success).toBe(true);
    // Agent should not have been invoked (skipped on resume)
    expect(env.mockLauncher.invocations).toHaveLength(0);
  });

  it('should record token usage from agent result', async () => {
    const launcherFn = createMockLauncher(() => ({
      tokenUsage: { input: 1000, output: 500 },
    }));
    env = await setupFlowTest(launcherFn);

    await launchKnowledgeBuilder(env.flowCtx);

    const total = env.ctx.tokenTracker.getTotal();
    expect(total).toBe(1500);
  });
});

// ─── Phase 3 — Migration Strategy ───────────────────────────────────────────

describe('launchMigrationPlanner', () => {
  it('should return success when migration-planner agent succeeds', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const result = await launchMigrationPlanner(env.flowCtx);

    expect(result.phase).toBe(3);
    expect(result.name).toBe('Migration Strategy');
    expect(result.success).toBe(true);
  });

  it('should throw MigrationError when migration-planner fails', async () => {
    const launcherFn = createFailingLauncher(['migration-planner']);
    env = await setupFlowTest(launcherFn);

    await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow(/Phase 3.*failed/);
  });

  it('should skip phase 4a when already completed in checkpoint', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    await env.checkpoint.completePhase3a();

    const result = await launchMigrationPlanner(env.flowCtx);

    expect(result.success).toBe(true);
    // migration-planner should be skipped, but scaffold step may still run
    const plannerInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'migration-planner');
    expect(plannerInvocations).toHaveLength(0);
  });

  it('persists a read-only adjudicator response before completing planning', async () => {
    const scripted = new ScriptedAgentLauncher();
    const catalog = await ScenarioPromptCatalog.load();
    env = await setupFlowTest(async invocation => {
      const result = await scripted.launchAgent(invocation);
      if (invocation.agent === 'adjudicator') {
        const context = JSON.parse(await readFile(invocation.contextPath, 'utf-8'));
        const prompt = catalog.get('adjudicator');
        const request = buildScenarioInvocationRequest(toFrameworkInvocation(invocation), env.tempDir);
        expect(context).not.toHaveProperty('outputPath');
        expect(prompt.capabilities).not.toContain('write');
        expect(prompt.capabilities).not.toContain('execute');
        expect(prompt.instructions).toContain('AAMF validates your decision and persists the report itself');
        expect(request).toContain('Do not create or modify files. Set outputFiles to []');
        expect(request).not.toContain(invocation.outputPath);
        expect(result.success).toBe(true);
        expect(result.outputExists).toBe(false);
        expect(result.extensions.outputFiles).toEqual([]);
        expect(await fileExists(invocation.outputPath)).toBe(false);
      }
      return result;
    });
    await writeFile(env.ctx.paths.competingStrategiesFile, '# Strategy A\n\n# Strategy B\n');

    const completePhase3a = env.checkpoint.completePhase3a.bind(env.checkpoint);
    vi.spyOn(env.checkpoint, 'completePhase3a').mockImplementation(async () => {
      const report = await readFile(join(env.ctx.paths.artifactsAdjudicationDir, 'adjudication-result.md'), 'utf-8');
      expect(report).toContain('## Selected Option\n\nStrategy A');
      expect(report).toContain('Dependency-led migration preserves shared-state contracts.');
      expect(report).toContain('Later complete CLI usability');
      expect(report).toContain('Integration defects');
      expect(report).toContain('Independent interoperability fixtures');
      await completePhase3a();
    });

    const result = await launchMigrationPlanner(env.flowCtx);

    const adjudicatorInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'adjudicator');
    expect(adjudicatorInvocations).toHaveLength(1);
    expect(result.success).toBe(true);
    expect(env.checkpoint.completePhase3a).toHaveBeenCalledOnce();
    expect(env.checkpoint.getState().phase3aComplete).toBe(true);
  });

  it.each([
    undefined,
    { status: 'completed', outputFiles: [] },
    { status: 'completed', outputFiles: [], decision: { selectedOption: 'Strategy A' } },
  ])('rejects missing or malformed adjudicator decisions: %j', async (structuredOutput) => {
    env = await setupFlowTest(createMockLauncher(invocation => invocation.agent === 'adjudicator'
      ? { extensions: { outputParsed: true, structuredOutput } }
      : {}));
    await writeFile(env.ctx.paths.competingStrategiesFile, '# Strategy A\n\n# Strategy B\n');
    const rollback = vi.spyOn(env.ctx.targetChanges, 'rollback');

    await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow('Invalid adjudicator decision');

    expect(rollback).toHaveBeenCalledWith('phase-3-scaffold');
    expect(env.checkpoint.getState().phase3aComplete).toBe(false);
    expect(await fileExists(join(env.ctx.paths.artifactsAdjudicationDir, 'adjudication-result.md'))).toBe(false);
  });

  it('does not treat a failed adjudication as completed when it includes a decision', async () => {
    const scripted = new ScriptedAgentLauncher();
    env = await setupFlowTest(async invocation => {
      const result = await scripted.launchAgent(invocation);
      if (invocation.agent === 'adjudicator') {
        result.success = false;
        result.error = 'Agent reported status "failed"';
        result.extensions.structuredOutput!.status = 'failed';
      }
      return result;
    });
    await writeFile(env.ctx.paths.competingStrategiesFile, '# Competing strategies\n');

    await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow('Agent reported status "failed"');

    expect(env.checkpoint.getState().phase3aComplete).toBe(false);
    expect(await fileExists(join(env.ctx.paths.artifactsAdjudicationDir, 'adjudication-result.md'))).toBe(false);
  });

  it('does not complete planning when the runtime cannot persist the decision', async () => {
    const scripted = new ScriptedAgentLauncher();
    env = await setupFlowTest(invocation => scripted.launchAgent(invocation));
    await writeFile(env.ctx.paths.competingStrategiesFile, '# Competing strategies\n');
    await mkdir(join(env.ctx.paths.artifactsAdjudicationDir, 'adjudication-result.md'), { recursive: true });
    const rollback = vi.spyOn(env.ctx.targetChanges, 'rollback');

    await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow();

    expect(rollback).toHaveBeenCalledWith('phase-3-scaffold');
    expect(env.checkpoint.getState().phase3aComplete).toBe(false);
  });

  it('should generate scaffold when compilation-units.json exists', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    // Write compilation-units.json to trigger scaffold generation
    const planningDir = env.ctx.paths.artifactsPlanningDir;
    await mkdir(planningDir, { recursive: true });
    const compilationUnitsFile = join(planningDir, 'compilation-units.json');
    await writeFile(compilationUnitsFile, JSON.stringify([
      {
        id: 'cu-1', name: 'Main', targetPath: 'src',
        sourceFiles: ['src/main.py'], dependsOn: [],
      },
    ]));

    const result = await launchMigrationPlanner(env.flowCtx);

    expect(result.success).toBe(true);
    // Scaffold should have been marked complete
    const state = env.checkpoint.getState();
    expect(state.scaffoldComplete).toBe(true);
  });

  it('re-projects tasks-merged.json and compilation-units.json and feeds re-projected tasks into Phase 4', async () => {
    const baseLauncher = createMockLauncher();
    const launcherFn = async (invocation: Parameters<typeof baseLauncher>[0]) => {
      if (invocation.agent === 'migration-planner') {
        const planningDir = env.ctx.paths.artifactsPlanningDir;
        await mkdir(planningDir, { recursive: true });
        await writeFile(env.ctx.paths.strategyFile, '# Strategy\n');
        await writeFile(join(planningDir, 'compilation-units.json'), JSON.stringify([
          {
            id: 'core', name: 'Core', targetPath: 'crates/core',
            sourceFiles: ['src/core.c'], dependsOn: [],
          },
          {
            id: 'app', name: 'App', targetPath: 'crates/app',
            sourceFiles: ['src/app.c'], dependsOn: [],
          },
        ] satisfies CompilationUnit[], null, 2));
      }
      return baseLauncher(invocation);
    };

    env = await setupFlowTest(launcherFn, {
      source: { path: '/repo', language: 'c' },
      target: { language: 'rust' },
    });

    // Populate a real Lore SQLite KB with cross-unit dependency app -> core
    const db = openDb(env.ctx.paths.kbDbFile);
    db.prepare(`INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('', 0)`).run();
    const coreFileId = Number(db.prepare('INSERT INTO files (path, language) VALUES (?, ?)').run('/repo/src/core.c', 'c').lastInsertRowid);
    const appFileId = Number(db.prepare('INSERT INTO files (path, language) VALUES (?, ?)').run('/repo/src/app.c', 'c').lastInsertRowid);
    const coreSymId = Number(db.prepare(
      'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
    ).run(coreFileId, 'core_fn', 'function', presentationLineToStorage(1), presentationLineToStorage(80)).lastInsertRowid);
    const appSymId = Number(db.prepare(
      'INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)',
    ).run(appFileId, 'app_fn', 'function', presentationLineToStorage(1), presentationLineToStorage(80)).lastInsertRowid);
    db.prepare(
      `INSERT INTO symbol_refs (caller_id, callee_id, callee_name, call_line, file_id, resolution_method)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(appSymId, coreSymId, 'core_fn', presentationLineToStorage(10), appFileId, 'name_unique');
    db.close();

    // Simulate stale Phase 1 output (before compilation units existed)
    const stalePhase1Output = {
      phase: 1,
      name: 'Task Graph Construction',
      success: true,
      duration: 10,
      tasks: [{
        id: 'stale-task-0',
        name: 'stale',
        sourceFiles: ['/repo/src/core.c'],
        targetFiles: [join(env.ctx.config.target.outputPath, 'src/core.rs')],
        knowledgeBaseRef: 'kb/core',
        dependencies: [],
        complexity: 'simple' as const,
        description: 'Stale Phase 1 task',
        acceptanceCriteria: [],
        parityChecks: [],
      }],
      sccs: [],
      compilationUnits: [],
    };

    const planResult = await launchMigrationPlanner(env.flowCtx);
    expect(planResult.success).toBe(true);
    expect(planResult.outputPath).toBe(env.ctx.paths.strategyFile);

    // Persisted tasks-merged.json and compilation-units.json reflect re-projection
    const persistedTasks = JSON.parse(
      await readFile(join(env.ctx.paths.artifactsPlanningDir, 'tasks-merged.json'), 'utf-8'),
    ) as MigrationTask[];
    const persistedUnits = JSON.parse(
      await readFile(join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), 'utf-8'),
    ) as CompilationUnit[];

    expect(persistedTasks).toHaveLength(2);
    const coreTask = persistedTasks.find(t => t.sourceFiles.includes('/repo/src/core.c'))!;
    const appTask = persistedTasks.find(t => t.sourceFiles.includes('/repo/src/app.c'))!;
    expect(coreTask.compilationUnit).toBe('core');
    expect(coreTask.targetFiles).toEqual([join(env.ctx.config.target.outputPath, 'crates/core/src/core.rs')]);
    expect(appTask.compilationUnit).toBe('app');
    expect(appTask.targetFiles).toEqual([join(env.ctx.config.target.outputPath, 'crates/app/src/app.rs')]);
    expect(persistedUnits.find(u => u.id === 'app')!.dependsOn).toContain('core');

    // Phase 4 receives re-projected tasks even when stale Phase 1 TaskGraphOutput is passed
    const subflow = await buildPhase4Subflow(env.flowCtx, stalePhase1Output);
    const runner = new FlowRunner<MigrationFlowContext>();
    const runResult = await runner.run(subflow, env.ctx, {
      checkpoint: new Phase4CheckpointAdapter(env.checkpoint),
      concurrency: computePhase4Concurrency(env.ctx),
    });
    expect(runResult.status).toBe('completed');

    const migratorInvs = env.mockLauncher.invocations.filter(i => i.agent === 'code-migrator');
    expect(migratorInvs).toHaveLength(2);
    const contexts = await Promise.all(
      migratorInvs.map(async inv => JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext),
    );
    const unitIds = contexts
      .map(c => String((c.payload?.taskScope as Record<string, unknown> | undefined)?.compilationUnit))
      .sort((a, b) => a.localeCompare(b));
    expect(unitIds).toEqual(['app', 'core']);
    expect(contexts.every(c => c.inputFiles.includes(env.ctx.paths.strategyFile))).toBe(true);

    // On resume (no in-memory phase1TaskGraphResult), Phase 4 still prefers re-projected tasks-merged.json over stale input
    env.ctx.phase1TaskGraphResult = undefined;
    const resumedSubflow = await buildPhase4Subflow(env.flowCtx, stalePhase1Output);
    const resumedTaskIds = [...new Set(resumedSubflow.nodes.map(n => n.id.split('/')[0]))].sort();
    expect(resumedTaskIds).toEqual(persistedTasks.map(t => t.id).sort());
  });
});
