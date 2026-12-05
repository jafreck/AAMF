import { describe, it, expect, afterEach } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FlowRunner, defineFlow, type FlowNode } from '@cadre-dev/framework/flow';
import {
  migrationFlow,
  createMigrationFlow,
  buildFlowUpToPhase,
  nodeIdToPhase,
  MigrationError,
  TerminalExhaustionError,
} from '../../src/flow/index.js';
import type { MigrationFlowContext } from '../../src/flow/context.js';
import { setupFlowTest, makeAgentResult, type FlowTestEnv } from '../helpers/flow-mocks.js';

// ─── migrationFlow definition ────────────────────────────────────────────────

describe('migrationFlow', () => {
  it('should have the correct flow id', () => {
    expect(migrationFlow.id).toBe('aamf-migration');
  });

  it('should contain the expected top-level node IDs', () => {
    const ids = migrationFlow.nodes.map((n) => n.id);
    expect(ids).toContain('kb-index');
    expect(ids).toContain('task-graph-construction');
    expect(ids).toContain('kb-construction');
    expect(ids).toContain('phase-3-strategy');
    expect(ids).toContain('phase-3-adjudication');
    expect(ids).toContain('phase-3-reproject');
    expect(ids).toContain('phase-3-scaffold');
    expect(ids).toContain('phase-3-contracts');
    expect(ids).toContain('phase-3-schedule-report');
    expect(ids).toContain('iterative-migration');
    expect(ids).toContain('final-parity-entry-gate');
    expect(ids).toContain('final-parity-loop');
    expect(ids).toContain('e2e-suite-batches');
    expect(ids).toContain('documentation-writer');
    expect(ids).toContain('idiomatic-refactor-gate');
    expect(ids).toContain('completion');
  });

  it('should not contain the removed impact-assessment node', () => {
    const ids = migrationFlow.nodes.map((n) => n.id);
    expect(ids).not.toContain('impact-assessment');
  });

  it('should have budget gates after phases 3-5', () => {
    const ids = migrationFlow.nodes.map((n) => n.id);
    expect(ids).toContain('budget-check-2');
    expect(ids).toContain('budget-check-3');
    expect(ids).toContain('budget-check-4');
  });

  it('should enforce declaration order (kb-index before task-graph before kb-construction)', () => {
    const ids = migrationFlow.nodes.map((n) => n.id);
    expect(ids.indexOf('kb-index')).toBeLessThan(ids.indexOf('task-graph-construction'));
    expect(ids.indexOf('task-graph-construction')).toBeLessThan(ids.indexOf('kb-construction'));
    expect(ids.indexOf('kb-construction')).toBeLessThan(ids.indexOf('phase-3-strategy'));
    expect(ids.indexOf('phase-3-strategy')).toBeLessThan(ids.indexOf('phase-3-scaffold'));
    expect(ids.indexOf('phase-3-scaffold')).toBeLessThan(ids.indexOf('phase-3-contracts'));
    expect(ids.indexOf('phase-3-contracts')).toBeLessThan(ids.indexOf('phase-3-schedule-report'));
    expect(ids.indexOf('phase-3-schedule-report')).toBeLessThan(ids.indexOf('budget-check-3'));
    expect(ids.indexOf('phase-3-contracts')).toBeLessThan(ids.indexOf('iterative-migration'));
    expect(ids.indexOf('iterative-migration')).toBeLessThan(ids.indexOf('final-parity-entry-gate'));
    expect(ids.indexOf('final-parity-entry-gate')).toBeLessThan(ids.indexOf('final-parity-loop'));
    expect(ids.indexOf('final-parity-loop')).toBeLessThan(ids.indexOf('e2e-suite-batches'));
    expect(ids.indexOf('e2e-suite-batches')).toBeLessThan(ids.indexOf('documentation-writer'));
  });

  it('should have explicit dependsOn on all non-root nodes', () => {
    for (const node of migrationFlow.nodes.slice(1)) {
      expect(node.dependsOn, `node ${node.id} missing dependsOn`).toBeDefined();
      expect(node.dependsOn!.length, `node ${node.id} has empty dependsOn`).toBeGreaterThan(0);
    }
  });

  it('should have budget gates depend on their corresponding step', () => {
    const nodeMap = new Map(migrationFlow.nodes.map(n => [n.id, n]));
    expect(nodeMap.get('budget-check-2')!.dependsOn).toContain('kb-construction');
    expect(nodeMap.get('phase-3-contracts')!.dependsOn).toContain('phase-3-scaffold');
    expect(nodeMap.get('phase-3-schedule-report')!.dependsOn).toContain('phase-3-contracts');
    expect(nodeMap.get('budget-check-3')!.dependsOn).toContain('phase-3-schedule-report');
    expect(nodeMap.get('budget-check-4')!.dependsOn).toContain('iterative-migration');
  });

  it('should configure final-parity-loop maxIterations as N + 1 fix rounds plus final verification pass (default 3 -> 4, custom, and 0 = unlimited)', () => {
    const getFinalParityMax = (opts?: { finalParityMaxIterations?: number }) => {
      const flow = createMigrationFlow(opts);
      const loopNode = flow.nodes.find(n => n.id === 'final-parity-loop') as { maxIterations?: number } | undefined;
      return loopNode?.maxIterations;
    };

    expect(getFinalParityMax()).toBe(4);
    expect(getFinalParityMax({ finalParityMaxIterations: 1 })).toBe(2);
    expect(getFinalParityMax({ finalParityMaxIterations: 7 })).toBe(8);
    expect(getFinalParityMax({ finalParityMaxIterations: 0 })).toBe(Infinity);
  });
});

// ─── nodeIdToPhase ───────────────────────────────────────────────────────────

describe('nodeIdToPhase', () => {
  it('should return 0 for kb-index', () => {
    expect(nodeIdToPhase('kb-index')).toBe(0);
  });

  it('should return 1 for task-graph-construction and oracle-capture', () => {
    expect(nodeIdToPhase('task-graph-construction')).toBe(1);
    expect(nodeIdToPhase('oracle-capture')).toBe(1);
    expect(nodeIdToPhase('oracle-capture-run')).toBe(1);
  });

  it('should return 2 for kb-construction and its budget-check', () => {
    expect(nodeIdToPhase('kb-construction')).toBe(2);
    expect(nodeIdToPhase('budget-check-2')).toBe(2);
  });

  it('should return 3 for Phase 3 nodes and budget-check', () => {
    expect(nodeIdToPhase('phase-3-strategy')).toBe(3);
    expect(nodeIdToPhase('phase-3-adjudication')).toBe(3);
    expect(nodeIdToPhase('phase-3-adjudicate')).toBe(3);
    expect(nodeIdToPhase('phase-3-reproject')).toBe(3);
    expect(nodeIdToPhase('phase-3-scaffold')).toBe(3);
    expect(nodeIdToPhase('phase-3-contracts')).toBe(3);
    expect(nodeIdToPhase('phase-3-contracts-run')).toBe(3);
    expect(nodeIdToPhase('phase-3-schedule-report')).toBe(3);
    expect(nodeIdToPhase('budget-check-3')).toBe(3);
  });

  it('should return 4 for iterative-migration and its budget-check', () => {
    expect(nodeIdToPhase('iterative-migration')).toBe(4);
    expect(nodeIdToPhase('budget-check-4')).toBe(4);
  });

  it('should return 5 for final-parity-entry-gate, final-parity-loop, final-parity-check, final-parity-fix-batches, and oracle-verify', () => {
    expect(nodeIdToPhase('final-parity-entry-gate')).toBe(5);
    expect(nodeIdToPhase('final-parity-loop')).toBe(5);
    expect(nodeIdToPhase('final-parity-check')).toBe(5);
    expect(nodeIdToPhase('final-parity-fix-batches')).toBe(5);
    expect(nodeIdToPhase('oracle-verify')).toBe(5);
    expect(nodeIdToPhase('oracle-verify-run')).toBe(5);
  });

  it('should return 6 for all phase-6 nodes', () => {
    expect(nodeIdToPhase('e2e-test-plan')).toBe(6);
    expect(nodeIdToPhase('e2e-suite-batches')).toBe(6);
    expect(nodeIdToPhase('documentation-writer')).toBe(6);
  });

  it('should return 7 for idiomatic-refactor and post-refactor oracle nodes', () => {
    expect(nodeIdToPhase('idiomatic-refactor-gate')).toBe(7);
    expect(nodeIdToPhase('idiomatic-refactor-loop')).toBe(7);
    expect(nodeIdToPhase('idiomatic-review')).toBe(7);
    expect(nodeIdToPhase('idiomatic-plan')).toBe(7);
    expect(nodeIdToPhase('idiomatic-batches')).toBe(7);
    expect(nodeIdToPhase('post-refactor-oracle-verify')).toBe(7);
    expect(nodeIdToPhase('post-refactor-oracle-verify-run')).toBe(7);
  });

  it('should return 8 for completion', () => {
    expect(nodeIdToPhase('completion')).toBe(8);
  });

  it('should return -1 for unknown node IDs', () => {
    expect(nodeIdToPhase('nonexistent')).toBe(-1);
    expect(nodeIdToPhase('')).toBe(-1);
  });
});

// ─── buildFlowUpToPhase ──────────────────────────────────────────────────────

describe('buildFlowUpToPhase', () => {
  it('should return a fresh full flow for maxPhase >= 9', () => {
    const flow = buildFlowUpToPhase(9);
    expect(flow).not.toBe(migrationFlow);
    expect(flow.nodes.map(node => node.id)).toEqual(migrationFlow.nodes.map(node => node.id));
  });

  it('should isolate independently constructed full flows', () => {
    const first = createMigrationFlow();
    const flow = buildFlowUpToPhase(10);
    expect(flow).not.toBe(first);
    expect(flow.nodes).not.toBe(first.nodes);
  });

  it('should truncate to phase 0 (kb-index only)', () => {
    const flow = buildFlowUpToPhase(0);
    const ids = flow.nodes.map((n) => n.id);
    expect(ids).toContain('kb-index');
    expect(ids).not.toContain('task-graph-construction');
  });

  it('should truncate to phase 1 (kb-index + task-graph + oracle-capture)', () => {
    const flow = buildFlowUpToPhase(1);
    const ids = flow.nodes.map((n) => n.id);
    expect(ids).toContain('kb-index');
    expect(ids).toContain('task-graph-construction');
    expect(ids).toContain('oracle-capture');
    expect(ids).not.toContain('kb-construction');
  });

  it('should truncate to phase 5 (up through oracle-verify)', () => {
    const flow = buildFlowUpToPhase(5);
    const ids = flow.nodes.map((n) => n.id);
    expect(ids).toContain('final-parity-entry-gate');
    expect(ids).toContain('final-parity-loop');
    expect(ids).toContain('final-parity-convergence-gate');
    expect(ids).toContain('oracle-verify');
    expect(ids).not.toContain('e2e-test-plan');
  });

  it('should truncate to phase 2 (up through budget-check-2)', () => {
    const flow = buildFlowUpToPhase(2);
    expect(flow).toBeDefined();
    expect(flow.id).toBe('aamf-migration');
    const ids = flow.nodes.map((n) => n.id);
    expect(ids).toContain('kb-construction');
    expect(ids).toContain('budget-check-2');
    expect(ids).not.toContain('migration-planning');
  });

  it('should truncate to phase 3 (up through budget-check-3)', () => {
    const flow = buildFlowUpToPhase(3);
    const ids = flow.nodes.map((n) => n.id);
    expect(ids).toContain('kb-index');
    expect(ids).toContain('kb-construction');
    expect(ids).toContain('budget-check-3');
    expect(ids).not.toContain('iterative-migration');
  });

  it('should truncate to phase 4 (up through budget-check-4)', () => {
    const flow = buildFlowUpToPhase(4);
    const ids = flow.nodes.map((n) => n.id);
    expect(ids).toContain('iterative-migration');
    expect(ids).toContain('budget-check-4');
    expect(ids).not.toContain('final-parity-loop');
  });

  it('should preserve the flow id in truncated flows', () => {
    const flow = buildFlowUpToPhase(3);
    expect(flow.id).toBe('aamf-migration');
  });
});

// ─── MigrationError ──────────────────────────────────────────────────────────

describe('MigrationError', () => {
  it('should construct with phase, name, and result', () => {
    const result = { phase: 2, name: 'KB Construction', success: false, duration: 100, error: 'test failure' };
    const err = new MigrationError(2, 'KB Construction', result);

    expect(err.phaseId).toBe(2);
    expect(err.phaseName).toBe('KB Construction');
    expect(err.result).toBe(result);
    expect(err.message).toContain('Phase 2');
    expect(err.message).toContain('KB Construction');
    expect(err.message).toContain('test failure');
  });

  it('should have name "MigrationError"', () => {
    const result = { phase: 2, name: 'KB', success: false, duration: 0 };
    const err = new MigrationError(2, 'KB', result);
    expect(err.name).toBe('MigrationError');
    expect(err).toBeInstanceOf(Error);
  });

  it('should fallback to "unknown error" when result has no error message', () => {
    const result = { phase: 4, name: 'Iterative Migration', success: false, duration: 0 };
    const err = new MigrationError(4, 'Iterative Migration', result);
    expect(err.message).toContain('unknown error');
  });
});

// ─── TerminalExhaustionError ─────────────────────────────────────────────────

describe('TerminalExhaustionError', () => {
  it('should construct with task details', () => {
    const details = {
      taskId: 'task-001',
      wave: 2,
      check: 'build',
      reasonCode: 'task-retries-exhausted' as const,
      summary: 'Build failed 3 times',
      lastError: 'compilation error',
      attempt: 3,
      maxAttempts: 3,
    };
    const err = new TerminalExhaustionError(details);

    expect(err.name).toBe('TerminalExhaustionError');
    expect(err.details).toBe(details);
    expect(err.message).toContain('task=task-001');
    expect(err.message).toContain('wave=2');
    expect(err.message).toContain('task-retries-exhausted');
  });

  it('should handle details without optional fields', () => {
    const details = {
      reasonCode: 'task-retries-exhausted' as const,
      summary: 'Failed',
      lastError: 'error',
      attempt: 1,
      maxAttempts: 1,
    };
    const err = new TerminalExhaustionError(details);
    expect(err.message).toContain('task-retries-exhausted');
    expect(err).toBeInstanceOf(Error);
  });
});

// ─── Post-Phase-7 Oracle Gate ────────────────────────────────────────────────

describe('post-refactor oracle verification gate in Phase 7', () => {
  let flowEnv: FlowTestEnv | undefined;

  afterEach(async () => {
    if (flowEnv) {
      await flowEnv.cleanup();
      flowEnv = undefined;
    }
  });

  it('runs post-refactor-oracle-verify after idiomatic-refactor-loop when idiomaticRefactor and oracle are enabled', async () => {
    const flow = createMigrationFlow({ idiomaticMaxIterations: 1 });
    const gateNode = flow.nodes.find(n => n.id === 'idiomatic-refactor-gate') as
      | (FlowNode<MigrationFlowContext> & { then?: FlowNode<MigrationFlowContext>[] })
      | undefined;
    expect(gateNode).toBeDefined();
    const postOracleNode = gateNode?.then?.find(n => n.id === 'post-refactor-oracle-verify');
    expect(postOracleNode).toBeDefined();
    expect(postOracleNode?.dependsOn).toContain('idiomatic-refactor-loop');

    let resolverCalled = false;
    flowEnv = await setupFlowTest(
      async (inv) => {
        if (inv.agent === 'idiomatic-reviewer') {
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            extensions: {
              outputParsed: true,
              structuredOutput: { status: 'completed', issues: [] },
            },
          });
        }
        if (inv.agent === 'parity-failure-resolver') {
          resolverCalled = true;
          await writeFile(join(flowEnv!.ctx.config.target.outputPath, 'post-refactor.ok'), 'ok\n', 'utf-8');
          return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
        }
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      {
        oracle: {
          policyCommand: 'test -f post-refactor.ok || (echo "refactor broke policy" >&2; exit 1)',
        },
        target: {
          git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' },
        },
        execution: { maxRetriesPerTask: 2 },
        pipeline: {
          idiomaticRefactor: { enabled: true, maxIterations: 1 },
        },
      },
    );
    await mkdir(flowEnv.ctx.config.target.outputPath, { recursive: true });

    // Run the exact Phase 7 gate node from createMigrationFlow (without dependsOn)
    const phase7Only = defineFlow<MigrationFlowContext>('phase-7-only', [
      { ...gateNode!, dependsOn: undefined } as FlowNode<MigrationFlowContext>,
    ]);
    const runner = new FlowRunner<MigrationFlowContext>();
    const result = await runner.run(phase7Only, flowEnv.ctx);

    expect(result.status).toBe('completed');
    expect(resolverCalled).toBe(true);
    const resolverInv = flowEnv.mockLauncher.invocations.find(i => i.agent === 'parity-failure-resolver');
    expect(resolverInv?.phase).toBe(7);
    expect(resolverInv?.workItemId).toBe('post-refactor-oracle-verify');
  });
});

// ─── Phase 5 final-parity-loop Convergence ──────────────────────────────────

describe('final-parity-loop convergence semantics', () => {
  let flowEnv: FlowTestEnv | undefined;

  afterEach(async () => {
    if (flowEnv) {
      await flowEnv.cleanup();
      flowEnv = undefined;
    }
  });

  function extractPhase5LoopFlow(finalParityMaxIterations: number) {
    const full = createMigrationFlow({ finalParityMaxIterations });
    const loopNode = full.nodes.find(n => n.id === 'final-parity-loop')!;
    const convergenceGate = full.nodes.find(n => n.id === 'final-parity-convergence-gate')!;
    return defineFlow<MigrationFlowContext>('phase-5-only', [
      { ...loopNode, dependsOn: undefined } as FlowNode<MigrationFlowContext>,
      convergenceGate,
    ]);
  }

  it('converges cleanly with finalParityMaxIterations=1 when iteration 1 fixes and iteration 2 verifies 0 fixes', async () => {
    let checkerCalls = 0;
    let fixEdits = 0;
    flowEnv = await setupFlowTest(
      async (inv) => {
        if (inv.agent === 'final-parity-checker') {
          checkerCalls++;
          const fixes = checkerCalls === 1
            ? [{
              severity: 'major',
              description: 'Fix missing bounds check',
              sourceFile: 'src/a.py',
              targetFile: 'src/a.ts',
              sourceLocation: 'src/a.py:10',
            }]
            : [];
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            extensions: {
              outputParsed: true,
              structuredOutput: {
                status: 'completed',
                fixes,
                coverage: [{
                  scopeId: inv.workItemId || 'whole-repo',
                  status: fixes.length > 0 ? 'failed' : 'passed',
                  evidence: `Checked scope on iteration ${checkerCalls}`,
                }],
              },
            },
          });
        }
        if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
          fixEdits++;
          await mkdir(join(flowEnv!.ctx.config.target.outputPath, 'src'), { recursive: true });
          await writeFile(join(flowEnv!.ctx.config.target.outputPath, 'src', 'a.ts'), `export const fix = ${fixEdits};\n`);
        }
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      {
        target: {
          git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' },
        },
        pipeline: {
          finalParity: { maxIterations: 1 },
        },
      },
    );

    const runner = new FlowRunner<MigrationFlowContext>();
    const result = await runner.run(extractPhase5LoopFlow(1), flowEnv.ctx);

    expect(result.status).toBe('completed');
    expect(checkerCalls).toBe(2);
    const fixInvocations = flowEnv.mockLauncher.invocations.filter(
      i => i.agent === 'parity-failure-resolver' && i.phase === 5,
    );
    expect(fixInvocations).toHaveLength(1);
  });

  it('skips fix batches on the final verification-only pass and fails convergence when iteration 2 still finds a blocking fix', async () => {
    let checkerCalls = 0;
    let fixEdits = 0;
    flowEnv = await setupFlowTest(
      async (inv) => {
        if (inv.agent === 'final-parity-checker') {
          checkerCalls++;
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            extensions: {
              outputParsed: true,
              structuredOutput: {
                status: 'completed',
                fixes: [{
                  severity: 'major',
                  description: `Remaining blocking issue #${checkerCalls}`,
                  sourceFile: 'src/a.py',
                  targetFile: 'src/a.ts',
                  sourceLocation: 'src/a.py:10',
                }],
                coverage: [{
                  scopeId: inv.workItemId || 'whole-repo',
                  status: 'failed',
                  evidence: `Checked scope on iteration ${checkerCalls}`,
                }],
              },
            },
          });
        }
        if (inv.agent === 'parity-failure-resolver' && inv.phase === 5) {
          fixEdits++;
          await mkdir(join(flowEnv!.ctx.config.target.outputPath, 'src'), { recursive: true });
          await writeFile(join(flowEnv!.ctx.config.target.outputPath, 'src', 'a.ts'), `export const fix = ${fixEdits};\n`);
        }
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      {
        target: {
          git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' },
        },
        pipeline: {
          finalParity: { maxIterations: 1 },
        },
      },
    );

    const runner = new FlowRunner<MigrationFlowContext>();
    await expect(runner.run(extractPhase5LoopFlow(1), flowEnv.ctx)).rejects.toThrow(/final-parity-loop/);

    expect(checkerCalls).toBe(2);
    // Fix agent MUST only be invoked in Iteration 1, never in verification-only Iteration 2
    const fixInvocations = flowEnv.mockLauncher.invocations.filter(
      i => i.agent === 'parity-failure-resolver' && i.phase === 5,
    );
    expect(fixInvocations).toHaveLength(1);
  });

  function extractPhase5FullWithOracle(finalParityMaxIterations = 1) {
    const full = createMigrationFlow({ finalParityMaxIterations });
    const entryGate = full.nodes.find(n => n.id === 'final-parity-entry-gate')!;
    const loopNode = full.nodes.find(n => n.id === 'final-parity-loop')!;
    const convergenceGate = full.nodes.find(n => n.id === 'final-parity-convergence-gate')!;
    const oracleNode = full.nodes.find(n => n.id === 'oracle-verify')!;
    return defineFlow<MigrationFlowContext>('phase-5-with-oracle', [
      { ...entryGate, dependsOn: undefined } as FlowNode<MigrationFlowContext>,
      loopNode,
      convergenceGate,
      oracleNode,
    ]);
  }

  it('keeps final parity audit and oracle independent: oracle-pass + audit-fail fails before oracle', async () => {
    flowEnv = await setupFlowTest(
      async (inv) => {
        if (inv.agent === 'final-parity-checker') {
          // Empty fixes with missing coverage MUST fail closed even though oracle passes
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            extensions: {
              outputParsed: true,
              structuredOutput: { status: 'completed', fixes: [], coverage: [] },
            },
          });
        }
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      {
        oracle: { policyCommand: 'exit 0' },
        target: {
          git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' },
        },
        pipeline: { finalParity: { maxIterations: 1 } },
      },
    );
    await mkdir(flowEnv.ctx.config.target.outputPath, { recursive: true });

    const runner = new FlowRunner<MigrationFlowContext>();
    await expect(runner.run(extractPhase5FullWithOracle(1), flowEnv.ctx)).rejects.toThrow(/failed closed/);
  });

  it('keeps final parity audit and oracle independent: audit-pass + oracle-fail fails Phase 5', async () => {
    flowEnv = await setupFlowTest(
      async (inv) => {
        if (inv.agent === 'final-parity-checker') {
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            extensions: {
              outputParsed: true,
              structuredOutput: {
                status: 'completed',
                fixes: [],
                coverage: [{ scopeId: 'whole-repo', status: 'passed', evidence: 'Verified whole repo' }],
              },
            },
          });
        }
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      {
        oracle: { policyCommand: 'echo "oracle mismatch" >&2; exit 1' },
        execution: { maxRetriesPerTask: 1 },
        target: {
          git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' },
        },
        pipeline: { finalParity: { maxIterations: 1 } },
      },
    );
    await mkdir(flowEnv.ctx.config.target.outputPath, { recursive: true });

    const runner = new FlowRunner<MigrationFlowContext>();
    await expect(runner.run(extractPhase5FullWithOracle(1), flowEnv.ctx)).rejects.toThrow(/oracle/i);
  });

  it('keeps final parity audit and oracle independent: both passing completes Phase 5', async () => {
    flowEnv = await setupFlowTest(
      async (inv) => {
        if (inv.agent === 'final-parity-checker') {
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            extensions: {
              outputParsed: true,
              structuredOutput: {
                status: 'completed',
                fixes: [],
                coverage: [{ scopeId: 'whole-repo', status: 'passed', evidence: 'Verified whole repo' }],
              },
            },
          });
        }
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      {
        oracle: { policyCommand: 'exit 0' },
        target: {
          git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' },
        },
        pipeline: { finalParity: { maxIterations: 1 } },
      },
    );
    await mkdir(flowEnv.ctx.config.target.outputPath, { recursive: true });

    const runner = new FlowRunner<MigrationFlowContext>();
    const result = await runner.run(extractPhase5FullWithOracle(1), flowEnv.ctx);
    expect(result.status).toBe('completed');
    expect(
      flowEnv.mockLauncher.invocations.filter(i => i.agent === 'final-parity-checker'),
    ).toHaveLength(1);
  });
});
