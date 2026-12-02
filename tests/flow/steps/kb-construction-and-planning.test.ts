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
import { launchKnowledgeBuilder } from '../../../src/flow/steps/kb-construction.js';
import { launchMigrationPlanner } from '../../../src/flow/steps/planning.js';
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
    const state = env.checkpoint.getState();
    state.completedPhases.push(2);
    await env.checkpoint.save(state);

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

    const state = env.checkpoint.getState();
    state.phase3aComplete = true;
    await env.checkpoint.save(state);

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
});
