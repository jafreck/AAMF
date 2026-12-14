import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatAgentOutputText,
  formatCostUsd,
  loadNodeDetail,
  loadRecentMigrationLogs,
} from '../../src/observability/index.js';
import type { FrozenPlan } from '../../src/spec/contracts.js';
import { writeJson } from '../../src/util/fs.js';
import { RunLedger } from '../../src/workspace/index.js';

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'observability-tests', 'node-inspector');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('observability/node-inspector', () => {
  it('distinguishes a live pending receipt from an interrupted launch on resume', async () => {
    const dir = await makeTempDir('unsettled');
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.beginInvocation({
        id: 'pending', generation: 1, stage: 3, taskId: 't', role: 'implementer', model: 'auto', attempt: 1,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, transportRetries: 0,
        status: 'failed', error: 'Process interrupted before usage was settled', createdAt: '2026-01-03T00:00:00Z',
      });
    } finally {
      ledger.close();
    }

    await writeJson(join(dir, 'run.lock'), { pid: process.pid, acquiredAt: '2026-01-02T00:00:00Z' });
    const active = await loadNodeDetail(dir, 'tasks', 't');
    expect(active.invocations[0]).toMatchObject({ pending: true, status: 'running' });
    expect(active.invocations[0]?.error).toBeUndefined();
    await writeJson(join(dir, 'run.lock'), { pid: process.pid, acquiredAt: '2026-01-04T00:00:00Z' });
    const resumed = await loadNodeDetail(dir, 'tasks', 't');
    expect(resumed.invocations[0]).toMatchObject({
      pending: true, status: 'unsettled', error: 'Process interrupted before usage was settled', usageStatus: 'unavailable',
    });
    expect(resumed.invocations[0]?.completedAt).toBeUndefined();
  });

  it('truncates USD cost cleanly to 2 decimal places without rounding up', () => {
    expect(formatCostUsd(5.4299)).toBe('$5.42');
    expect(formatCostUsd(1.15)).toBe('$1.15');
    expect(formatCostUsd(0.019)).toBe('$0.01');
    expect(formatCostUsd(0.009)).toBe('$0.00');
    expect(formatCostUsd(0)).toBe('$0.00');
    expect(formatCostUsd(-3.5)).toBe('$0.00');
    expect(formatCostUsd(Number.NaN)).toBe('$0.00');
  });

  it('formats Copilot JSONL, Claude JSON envelopes, stderr, and plain text agent output', () => {
    expect(formatAgentOutputText('   ')).toBe('');

    const raw = [
      JSON.stringify({ type: 'tool.execution_start', data: { toolName: 'view', arguments: { path: 'src/lib.rs' } } }),
      JSON.stringify({ type: 'tool.execution_complete', data: { toolName: 'view', success: true } }),
      JSON.stringify({ type: 'tool.execution_complete', data: { toolName: 'bash', success: false, error: 'exit 1' } }),
      JSON.stringify({ type: 'assistant.message', data: { content: 'Porting decoder logic.' } }),
      JSON.stringify({ type: 'assistant.message_delta', data: { deltaContent: 'Adding tests.' } }),
      JSON.stringify({ type: 'session.error', data: { message: 'temporary timeout' } }),
      JSON.stringify({ type: 'result', result: 'Done with Claude envelope' }),
      '{"broken json line',
      '[stderr] warning: unused variable',
    ].join('\n');

    const formatted = formatAgentOutputText(raw);
    expect(formatted).toContain('[tool → view] src/lib.rs');
    expect(formatted).toContain('[tool ✓ view]');
    expect(formatted).toContain('[tool ✕ bash]: exit 1');
    expect(formatted).toContain('Porting decoder logic.');
    expect(formatted).toContain('Adding tests.');
    expect(formatted).toContain('[error] temporary timeout');
    expect(formatted).toContain('Done with Claude envelope');
    expect(formatted).toContain('{"broken json line');
    expect(formatted).toContain('[stderr] warning: unused variable');
  });

  it('loads live streaming and historical invocations, attempts, gates, plan metadata, and filtered logs', async () => {
    const stateDir = await makeTempDir('detail');
    const plan: FrozenPlan = {
      planHash: 'p'.repeat(64),
      units: [
        { id: 'core', name: 'Core Library', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      ],
      tasks: [
        {
          id: 'core-t1',
          unitId: 'core',
          name: 'Core Types',
          description: 'Port core data structures',
          sourceFiles: ['src/core.c'],
          symbolNames: ['core_t'],
          ownedPaths: ['crates/core/src/types.rs'],
          dependsOn: [],
          difficulty: 'medium',
          estimatedLines: 250,
          acceptanceCriteria: ['Compiles cleanly', 'Unit tests pass'],
        },
      ],
      effectiveParallelWidth: 1,
      serializationRatio: 0,
      createdAt: '2026-12-12T10:00:00.000Z',
    };
    await mkdir(join(stateDir, 'plan'), { recursive: true });
    await writeJson(join(stateDir, 'plan', 'frozen-plan.json'), plan);

    // Seed SQLite RunLedger with historical invocation, attempt, and gate result
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-detail-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.recordInvocation({
        id: 'inv-hist-1',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 'core-t1',
        unitId: 'core',
        model: 'gpt-6.2-sol',
        requestedModel: 'auto',
        usageStatus: 'partial',
        cacheWriteTokens: 125,
        attempt: 1,
        inputTokens: 1000,
        cachedTokens: 500,
        outputTokens: 300,
        costUsd: 0.049,
        durationMs: 4200,
        transportRetries: 0,
        status: 'failed',
        error: 'build failed',
        createdAt: '2026-12-12T10:01:00.000Z',
      });
      ledger.recordAttempt(0, {
        attemptId: 'core-t1:g0:a1',
        taskId: 'core-t1',
        baseCommit: 'a'.repeat(40),
        status: 'failed',
        diagnostic: {
          summary: 'task-build failed',
          commandOutput: 'error[E0425]: cannot find value `x`',
          findings: [{ id: 'b1', severity: 'critical', category: 'build', message: 'missing x' }],
        },
        createdAt: '2026-12-12T10:01:05.000Z',
      });
      ledger.recordGateResult(0, {
        id: 'gate-1',
        scopeKind: 'task',
        scopeId: 'core-t1',
        gateName: 'task-build:core-t1',
        treeOid: 'b'.repeat(40),
        passed: false,
        findings: [{ id: 'b1', severity: 'critical', category: 'build', message: 'missing x', filePath: 'crates/core/src/types.rs', line: 12 }],
        createdAt: '2026-12-12T10:01:05.000Z',
      });
    } finally {
      ledger.close();
    }

    // Seed live running agent log in logs/agents/
    const agentsDir = join(stateDir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeJson(join(agentsDir, 'inv-hist-1.meta.json'), {
      id: 'inv-hist-1', stage: 'stage3', role: 'implementer', taskId: 'core-t1', unitId: 'core',
      model: 'auto', attempt: 1, status: 'running', inputTokens: 0, cachedTokens: 0, outputTokens: 0,
      costUsd: 0, startedAt: '2026-12-12T10:00:55.800Z', logFile: 'inv-hist-1.log',
    });
    await writeJson(join(agentsDir, 'inv-live-2.meta.json'), {
      id: 'inv-live-2',
      stage: 'stage3',
      role: 'implementer',
      taskId: 'core-t1',
      unitId: 'core',
      model: 'gpt-6.2-sol',
      attempt: 2,
      status: 'running',
      startedAt: '2026-12-12T10:02:00.000Z',
      logFile: 'inv-live-2.log',
    });
    await writeFile(
      join(agentsDir, 'inv-live-2.log'),
      `${JSON.stringify({ type: 'assistant.message', data: { content: 'Fixing missing variable x...' } })}\n`,
      'utf-8',
    );

    // Seed migration.log with matching and non-matching entries
    await writeFile(
      join(stateDir, 'logs', 'migration.log'),
      [
        JSON.stringify({ timestamp: '2026-12-12T10:00:30.000Z', level: 'info', source: 'runtime', message: 'Stage 3 starting task "core-t1" in unit "core"' }),
        JSON.stringify({ timestamp: '2026-12-12T10:00:40.000Z', level: 'info', source: 'runtime', message: 'Unrelated task "other-t9"' }),
        JSON.stringify({ timestamp: '2026-12-12T10:01:05.000Z', level: 'warn', source: 'runtime', taskId: 'core-t1', message: 'Task "core-t1" attempt 1/3 failed gates' }),
      ].join('\n') + '\n',
      'utf-8',
    );

    const taskDetail = await loadNodeDetail(stateDir, 'tasks', 'core-t1');
    expect(taskDetail.plan?.description).toBe('Port core data structures');
    expect(taskDetail.plan?.ownedPaths).toEqual(['crates/core/src/types.rs']);
    expect(taskDetail.invocations).toHaveLength(2);
    // Invocations are ordered most recent first
    expect(taskDetail.invocations[0]?.id).toBe('inv-live-2');
    expect(taskDetail.invocations[1]).toMatchObject({
      id: 'inv-hist-1', startedAt: '2026-12-12T10:00:55.800Z', model: 'gpt-6.2-sol', requestedModel: 'auto',
      inputTokens: 1000, cachedTokens: 500, cacheWriteTokens: 125, outputTokens: 300, costUsd: 0.049,
      status: 'failed', error: 'build failed', usageStatus: 'partial',
    });
    expect(taskDetail.selectedInvocationId).toBe('inv-live-2');
    expect(taskDetail.outputFormatted).toContain('Fixing missing variable x...');
    expect(taskDetail.attempts).toHaveLength(1);
    expect(taskDetail.attempts[0]?.commandOutput).toContain('E0425');
    expect(taskDetail.gates).toHaveLength(1);
    expect(taskDetail.logs).toHaveLength(2);

    // Synthesized plan metadata for spine: and integrate: lifecycle nodes
    const spineDetail = await loadNodeDetail(stateDir, 'tasks', 'spine:core');
    expect(spineDetail.plan?.description).toContain('Step A (JIT Unit Spine)');
    expect(spineDetail.plan?.ownedPaths).toEqual(['crates/core']);
    const integrateDetail = await loadNodeDetail(stateDir, 'tasks', 'integrate:core');
    expect(integrateDetail.plan?.description).toContain('Step C (Final Unit Integration)');
    expect(integrateDetail.plan?.ownedPaths).toEqual(['crates/core']);

    // Multiple attempts and gates are returned most recent first
    const ledger2 = new RunLedger(join(stateDir, 'run.db'));
    try {
      ledger2.recordAttempt(0, {
        attemptId: 'core-t1:g0:a2',
        taskId: 'core-t1',
        baseCommit: 'a'.repeat(40),
        status: 'passed',
        createdAt: '2026-12-12T10:03:00.000Z',
      });
      ledger2.recordGateResult(0, {
        id: 'gate-2',
        scopeKind: 'task',
        scopeId: 'core-t1',
        gateName: 'task-test:core-t1',
        treeOid: 'c'.repeat(40),
        passed: true,
        findings: [],
        createdAt: '2026-12-12T10:03:00.000Z',
      });
    } finally {
      ledger2.close();
    }
    const updatedDetail = await loadNodeDetail(stateDir, 'tasks', 'core-t1');
    expect(updatedDetail.attempts.map((a) => a.attemptId)).toEqual(['core-t1:g0:a2', 'core-t1:g0:a1']);
    expect(updatedDetail.gates.map((g) => g.gateName)).toEqual(['task-test:core-t1', 'task-build:core-t1']);

    // Unit-level detail aggregates unit invocations, attempts, gates, and logs (most recent first)
    const unitDetail = await loadNodeDetail(stateDir, 'units', 'core', 'inv-live-2');
    expect(unitDetail.plan?.sourceFiles).toEqual(['src/core.c']);
    expect(unitDetail.invocations).toHaveLength(2);
    expect(unitDetail.attempts).toHaveLength(2);
    expect(unitDetail.gates).toHaveLength(2);
    expect(unitDetail.outputFormatted).toContain('Fixing missing variable x...');

    // Global log tail returns all 3 entries
    const allLogs = await loadRecentMigrationLogs(stateDir, 50);
    expect(allLogs).toHaveLength(3);

    // Proposal-only fallback for unit detail before Stage 2 runs
    const proposalDir = await makeTempDir('proposal-only');
    await mkdir(join(proposalDir, 'plan'), { recursive: true });
    await writeJson(join(proposalDir, 'plan', 'architecture-proposal.json'), {
      units: [{ id: 'u-prop', name: 'Proposed Unit', targetPath: 'crates/u-prop', sourceFiles: ['a.c'], dependsOn: [] }],
    });
    const propDetail = await loadNodeDetail(proposalDir, 'units', 'u-prop');
    expect(propDetail.plan?.sourceFiles).toEqual(['a.c']);
    expect(propDetail.invocations).toEqual([]);
  });
});
