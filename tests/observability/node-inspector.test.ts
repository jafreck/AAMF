import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  UnreadableLedgerError,
  clearAgentMetaCache,
  formatAgentOutputText,
  formatCostUsd,
  isAgentMetaLive,
  loadEntityInspection,
  loadNodeDetail,
  loadRecentMigrationLogs,
  readAgentMetaById,
  readCleanAgentOutputTail,
} from '../../src/observability/index.js';
import type { FrozenPlan, UnitCertificate } from '../../src/spec/contracts.js';
import { asTaskId, asTreeOid } from '../../src/spec/ids.js';
import { writeJson } from '../../src/util/fs.js';
import { RunLedger, RunLock, UnsupportedLedgerSchemaError } from '../../src/workspace/index.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'observability-tests', 'node-inspector');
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
  it('surfaces ledger failures for direct inspection without swallowing data errors or breaking empty-ledger fallback', async () => {
    const dir = await makeTempDir('ledger-errors');
    const dbPath = join(dir, 'run.db');
    const details = [
      () => loadNodeDetail(dir, 'tasks', 't'),
      () => loadEntityInspection(dir, 'unit', 'u'),
      () => loadEntityInspection(dir, 'task', 't'),
      () => loadEntityInspection(dir, 'stage', '3'),
      () => loadEntityInspection(dir, 'session', 's'),
      () => loadEntityInspection(dir, 'invocation', 'i'),
      () => loadEntityInspection(dir, 'safe-point', 'init'),
    ];
    for (const detail of details) await expect(detail()).resolves.toBeDefined();
    await writeFile(dbPath, '');
    for (const detail of details) await expect(detail()).resolves.toBeDefined();
    await writeFile(dbPath, 'not SQLite');
    for (const detail of details) await expect(detail()).rejects.toBeInstanceOf(UnreadableLedgerError);

    await rm(dbPath);
    const unsupported = new DatabaseSync(dbPath);
    unsupported.exec('CREATE TABLE unrelated (id TEXT)');
    unsupported.close();
    for (const detail of details) await expect(detail()).rejects.toBeInstanceOf(UnsupportedLedgerSchemaError);

    await rm(dbPath);
    const ledger = new RunLedger(dbPath);
    ledger.initRun({ runId: 'run', planHash: 'p'.repeat(64), activeCommit: 'a'.repeat(40) });
    ledger.close();
    const db = new DatabaseSync(dbPath);
    db.exec('DROP TABLE invocations');
    db.close();
    await expect(loadNodeDetail(dir, 'tasks', 't')).rejects.toThrow(/no such table: invocations/);
    await expect(loadEntityInspection(dir, 'stage', '3')).rejects.toThrow(/no such table: invocations/);
  });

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
        taskId: asTaskId('core-t1'),
        baseTreeOid: asTreeOid('a'.repeat(40)),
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
        taskId: asTaskId('core-t1'),
        baseTreeOid: asTreeOid('a'.repeat(40)),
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

  it('prevents orphaned .meta.json from hijacking completed invocation selection, filters logs accurately, and supports all 6 loadEntityInspection kinds', async () => {
    clearAgentMetaCache();
    const stateDir = await makeTempDir('entity-inspect');
    const plan: FrozenPlan = {
      planHash: 'p'.repeat(64),
      units: [
        { id: 'core', name: 'Core Library', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      ],
      tasks: [
        {
          id: 'core-t01',
          unitId: 'core',
          name: 'Core T01',
          description: 'Port core t01',
          sourceFiles: ['src/core.c'],
          symbolNames: ['core_t01'],
          ownedPaths: ['crates/core/src/t01.rs'],
          dependsOn: [],
          difficulty: 'low',
          estimatedLines: 100,
          acceptanceCriteria: [],
        },
        {
          id: 'core-t010',
          unitId: 'core',
          name: 'Core T010',
          description: 'Port core t010',
          sourceFiles: ['src/core10.c'],
          symbolNames: ['core_t010'],
          ownedPaths: ['crates/core/src/t010.rs'],
          dependsOn: ['core-t01'],
          difficulty: 'low',
          estimatedLines: 100,
          acceptanceCriteria: [],
        },
      ],
      effectiveParallelWidth: 1,
      serializationRatio: 0.5,
      createdAt: '2026-12-14T08:00:00.000Z',
    };

    await mkdir(join(stateDir, 'analysis'), { recursive: true });
    await mkdir(join(stateDir, 'plan'), { recursive: true });
    await mkdir(join(stateDir, 'reports'), { recursive: true });
    await writeJson(join(stateDir, 'analysis', 'source-summary.json'), { files: ['a.c', 'b.c'], totalLines: 500 });
    await writeJson(join(stateDir, 'analysis', 'file-sccs.json'), { sccs: [['a.c'], ['b.c']] });
    await writeJson(join(stateDir, 'plan', 'architecture-proposal.json'), { units: plan.units });
    await writeFile(join(stateDir, 'plan', 'architecture.md'), '# Architecture\n', 'utf-8');
    await writeFile(join(stateDir, 'plan', 'patterns.md'), '# Patterns\n', 'utf-8');
    await writeFile(join(stateDir, 'plan', 'charter.md'), '# Charter\n', 'utf-8');
    await writeJson(join(stateDir, 'plan', 'boundary-review.json'), { units: plan.units });
    await writeJson(join(stateDir, 'plan', 'frozen-plan.json'), plan);
    await writeJson(join(stateDir, 'plan', 'parallel-width.json'), { effectiveParallelWidth: 1 });
    await writeJson(join(stateDir, 'reports', 'report.json'), { assuranceLevel: 'verified' });
    await writeFile(join(stateDir, 'reports', 'report.md'), '# Migration Report\n', 'utf-8');

    const cert: UnitCertificate = {
      unitId: 'core',
      generation: 1,
      planHash: plan.planHash,
      treeOid: 'c'.repeat(40),
      commitOid: 'a'.repeat(40),
      status: 'certified',
      unitVersion: 1,
      dependencyVersions: {},
      evidenceClass: 'unit-tests-only',
      prerequisiteContracts: {},
      checks: [],
      certifiedAt: '2026-12-14T10:10:00.000Z',
    };

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-ent-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.startSession({
        sessionId: 'ses-ent-1',
        generation: 0,
        pid: 11111,
        hostname: 'ent-host',
        command: 'run',
        startedAt: '2026-12-14T09:00:00.000Z',
      });
      ledger.recordInvocation({
        id: 'inv-gen0-old',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 'core-t01',
        unitId: 'core',
        model: 'old-model',
        attempt: 1,
        inputTokens: 100,
        cachedTokens: 0,
        outputTokens: 50,
        costUsd: 0.02,
        durationMs: 5000,
        transportRetries: 0,
        status: 'failed',
        error: 'gen0 fail',
        sessionId: 'ses-ent-1',
        createdAt: '2026-12-14T09:05:00.000Z',
      });
      ledger.endSession('ses-ent-1', {
        status: 'stopped',
        endedAt: '2026-12-14T09:10:00.000Z',
        mergeMetrics: { mergeQueueWaitMs: 500, rebaseRetries: 1, discardedCandidates: 0 },
      });

      // Rewind to generation 1
      ledger.bumpGeneration('a'.repeat(40), 'retry');
      ledger.startSession({
        sessionId: 'ses-ent-2',
        generation: 1,
        pid: process.pid,
        hostname: 'ent-host',
        command: 'resume',
        startedAt: '2026-12-14T10:00:00.000Z',
      });

      ledger.upsertUnit(1, { unitId: 'core', targetPath: 'crates/core', status: 'certified', cert });
      ledger.upsertTask(1, { taskId: 'core-t01', unitId: 'core', ownedPaths: ['crates/core/src/t01.rs'], dependsOn: [], status: 'integrated', integratedCommit: 'a'.repeat(40) });
      ledger.upsertTask(1, { taskId: 'core-t010', unitId: 'core', ownedPaths: ['crates/core/src/t010.rs'], dependsOn: ['core-t01'], status: 'pending', wipCompleted: true });

      ledger.recordInvocation({
        id: 'inv-stage1-arch',
        generation: 1,
        stage: 1,
        role: 'architect',
        model: 'opus',
        attempt: 1,
        inputTokens: 2000,
        cachedTokens: 1000,
        outputTokens: 500,
        costUsd: 0.3,
        durationMs: 20_000,
        transportRetries: 0,
        status: 'ok',
        sessionId: 'ses-ent-2',
        createdAt: '2026-12-14T10:01:00.000Z',
      });
      ledger.recordInvocation({
        id: 'inv-gen1-ok',
        generation: 1,
        stage: 3,
        role: 'implementer',
        taskId: 'core-t01',
        unitId: 'core',
        model: 'sonnet',
        attempt: 1,
        inputTokens: 1500,
        cachedTokens: 1000,
        outputTokens: 400,
        costUsd: 0.1,
        durationMs: 10_000,
        transportRetries: 0,
        status: 'ok',
        sessionId: 'ses-ent-2',
        createdAt: '2026-12-14T10:05:00.000Z',
      });
      ledger.recordInvocation({
        id: 'inv-gen1-audit',
        generation: 1,
        stage: 3,
        role: 'auditor',
        unitId: 'core',
        model: 'sonnet',
        attempt: 1,
        inputTokens: 800,
        cachedTokens: 400,
        outputTokens: 200,
        costUsd: 0.05,
        durationMs: 4000,
        transportRetries: 0,
        status: 'ok',
        sessionId: 'ses-ent-2',
        createdAt: '2026-12-14T10:06:00.000Z',
      });
      ledger.recordGateResult(1, {
        id: 'gate-u-det',
        scopeKind: 'unit',
        scopeId: 'core',
        gateName: 'unit-build:core',
        treeOid: 'c'.repeat(40),
        passed: true,
        findings: [],
        durationMs: 2500,
        sessionId: 'ses-ent-2',
        createdAt: '2026-12-14T10:07:00.000Z',
      });
      const spanId = ledger.startSpan({
        sessionId: 'ses-ent-2',
        generation: 1,
        stage: 3,
        kind: 'unit-wip-health',
        unitId: 'core',
        label: 'WIP Health',
        startedAt: '2026-12-14T10:06:30.000Z',
      });
      ledger.endSpan(spanId, { status: 'ok', endedAt: '2026-12-14T10:06:45.000Z' });
      ledger.upsertObligation(1, { id: 'ob-u1', kind: 'audit-debt', subject: 'check edge', unitId: 'core', status: 'open' });
      ledger.recordSafePoint(1, {
        name: 'cut-1',
        generation: 1,
        kind: 'cut',
        commitOid: 'a'.repeat(40),
        treeOid: 'c'.repeat(40),
        unitCerts: [cert],
        createdAt: '2026-12-14T10:10:00.000Z',
      });
    } finally {
      ledger.close();
    }

    const agentsDir = join(stateDir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });
    // Completed invocation log for inv-gen1-ok
    await writeFile(
      join(agentsDir, 'inv-gen1-ok.log'),
      `${JSON.stringify({ type: 'assistant.message', data: { content: 'Completed core-t01 cleanly.' } })}\n`,
      'utf-8',
    );
    await writeFile(
      join(agentsDir, 'inv-stage1-arch.log'),
      `${JSON.stringify({ type: 'assistant.message', data: { content: 'Proposed 1 unit.' } })}\n`,
      'utf-8',
    );
    // Orphaned pre-resume running .meta.json from dead PID — must be reported 'cancelled' and NOT hijack selection!
    await writeJson(join(agentsDir, 'inv-orphan-dead.meta.json'), {
      id: 'inv-orphan-dead',
      stage: 'stage3',
      role: 'implementer',
      taskId: 'core-t01',
      unitId: 'core',
      model: 'dead-model',
      attempt: 1,
      status: 'running',
      pid: 999999,
      hostname: 'ent-host',
      sessionId: 'ses-ent-1',
      generation: 0,
      startedAt: '2026-12-14T09:04:00.000Z',
      logFile: 'inv-orphan-dead.log',
    });
    await writeFile(join(agentsDir, 'inv-orphan-dead.log'), 'orphaned stream\n', 'utf-8');

    // Structured migration.log with core-t01 vs core-t010 boundary test
    await writeFile(
      join(stateDir, 'logs', 'migration.log'),
      [
        JSON.stringify({ timestamp: '2026-12-14T10:00:10.000Z', level: 'info', source: 'runtime', stage: 1, message: 'Stage 1 architect started' }),
        JSON.stringify({ timestamp: '2026-12-14T10:04:50.000Z', level: 'warn', source: 'runtime', unitId: 'core', taskId: 'core-t01', message: 'Task "core-t01" warning' }),
        JSON.stringify({ timestamp: '2026-12-14T10:05:10.000Z', level: 'info', source: 'runtime', unitId: 'core', taskId: 'core-t010', message: 'Task "core-t010" info' }),
        JSON.stringify({ timestamp: '2026-12-14T10:05:20.000Z', level: 'info', source: 'runtime', message: 'Mentioning core-t010 without taskId field' }),
      ].join('\n') + '\n',
      'utf-8',
    );

    // Exact log filtering: core-t01 MUST NOT match core-t010!
    const exactT01Logs = await loadRecentMigrationLogs(stateDir, 50, { taskId: 'core-t01' });
    expect(exactT01Logs).toHaveLength(1);
    expect(exactT01Logs[0]?.taskId).toBe('core-t01');

    const warnLogs = await loadRecentMigrationLogs(stateDir, 50, { level: 'warn', unitId: 'core' });
    expect(warnLogs).toHaveLength(1);

    const stage1Logs = await loadRecentMigrationLogs(stateDir, 50, { stage: 1 });
    expect(stage1Logs).toHaveLength(1);

    // Active lock for session 2
    const lock = new RunLock({
      lockPath: join(stateDir, 'run.lock'),
      projectName: 'ent-proj',
      runId: 'run-ent-1',
      hostname: 'ent-host',
    });
    await lock.acquire();
    try {
      const inspectOpts = { hostname: 'ent-host', isPidAlive: (pid: number) => pid === process.pid };

      // 1. Task inspection: orphan is 'cancelled', inv-gen1-ok is selected, startedAt = createdAt - durationMs
      const taskInsp = await loadEntityInspection(stateDir, 'task', 'core-t01', inspectOpts);
      expect(taskInsp.kind).toBe('task');
      expect(taskInsp.selectedInvocationId).toBe('inv-gen1-ok');
      expect(taskInsp.outputFormatted).toContain('Completed core-t01 cleanly.');
      const orphanInv = taskInsp.invocations.find((i) => i.id === 'inv-orphan-dead');
      expect(orphanInv?.status).toBe('cancelled');
      const okInv = taskInsp.invocations.find((i) => i.id === 'inv-gen1-ok');
      expect(okInv?.startedAt).toBe('2026-12-14T10:04:50.000Z');
      expect(okInv?.generation).toBe(1);
      expect(okInv?.sessionId).toBe('ses-ent-2');
      expect(taskInsp.trace.length).toBeGreaterThanOrEqual(2);

      // includePriorGenerations: false filters out gen 0 invocations!
      const currentGenTask = await loadEntityInspection(stateDir, 'task', 'core-t01', {
        ...inspectOpts,
        includePriorGenerations: false,
      });
      expect(currentGenTask.invocations.map((i) => i.id)).toEqual(['inv-gen1-ok']);

      // 2. Unit inspection: breakdown + obligations + tasks + gates with durationMs
      const unitInsp = await loadEntityInspection(stateDir, 'unit', 'core', inspectOpts);
      expect(unitInsp.kind).toBe('unit');
      expect(unitInsp.breakdown?.length).toBeGreaterThanOrEqual(3);
      expect(unitInsp.obligations).toHaveLength(1);
      expect(unitInsp.tasks).toHaveLength(2);
      expect(unitInsp.gates[0]?.durationMs).toBe(2500);

      // 3. Stage inspection (Stages 0, 1, 2, 4)
      const stage1Insp = await loadEntityInspection(stateDir, 'stage', '1', inspectOpts);
      expect(stage1Insp.kind).toBe('stage');
      expect(stage1Insp.invocations.map((i) => i.id)).toEqual(['inv-stage1-arch']);
      expect(stage1Insp.outputFormatted).toContain('Proposed 1 unit.');
      expect(stage1Insp.artifacts?.find((a) => a.name === 'architecture-proposal.json')?.exists).toBe(true);
      expect(stage1Insp.logs).toHaveLength(1);

      const stage0Insp = await loadEntityInspection(stateDir, 'stage', '0', inspectOpts);
      expect(stage0Insp.artifacts?.find((a) => a.name === 'source-summary.json')?.summary).toMatchObject({ files: 2, totalLines: 500 });
      expect(stage0Insp.artifacts?.find((a) => a.name === 'file-sccs.json')?.summary).toMatchObject({ sccs: 2 });
      expect(stage1Insp.artifacts?.find((a) => a.name === 'architecture.md')?.exists).toBe(true);
      expect(stage1Insp.artifacts?.find((a) => a.name === 'patterns.md')?.exists).toBe(true);
      expect(stage1Insp.artifacts?.find((a) => a.name === 'charter.md')?.exists).toBe(true);
      expect(stage1Insp.artifacts?.find((a) => a.name === 'boundary-review.json')?.exists).toBe(true);
      const stage2Insp = await loadEntityInspection(stateDir, 'stage', '2', inspectOpts);
      expect(stage2Insp.artifacts?.find((a) => a.name === 'frozen-plan.json')?.summary).toMatchObject({ units: 1, tasks: 2 });
      expect(stage2Insp.artifacts?.find((a) => a.name === 'parallel-width.json')?.summary).toMatchObject({ effectiveParallelWidth: 1 });
      const stage5Insp = await loadEntityInspection(stateDir, 'stage', '5', inspectOpts);
      expect(stage5Insp.artifacts?.find((a) => a.name === 'report.json')?.summary).toMatchObject({ assuranceLevel: 'verified' });
      expect(stage5Insp.artifacts?.find((a) => a.name === 'report.md')?.exists).toBe(true);

      // Integrated task with legacy stale wip_completed=1 never reports wipCompleted: true in inspection
      const rwLedger = new RunLedger(join(stateDir, 'run.db'));
      try {
        rwLedger.markTaskWipCompleted(1, 'core-t01', 'core', true);
      } finally {
        rwLedger.close();
      }
      const taskAfterStaleWip = await loadEntityInspection(stateDir, 'task', 'core-t01', inspectOpts);
      expect(taskAfterStaleWip.summary?.['wipCompleted']).toBe(false);
      const unitAfterStaleWip = await loadEntityInspection(stateDir, 'unit', 'core', inspectOpts);
      expect(unitAfterStaleWip.tasks?.find((t) => t.taskId === 'core-t01')?.wipCompleted).toBeUndefined();

      // 4. Session inspection
      const sesInsp = await loadEntityInspection(stateDir, 'session', 'ses-ent-2', inspectOpts);
      expect(sesInsp.kind).toBe('session');
      expect(sesInsp.session?.sessionId).toBe('ses-ent-2');
      expect(sesInsp.invocations).toHaveLength(3);
      expect(sesInsp.summary?.['exitStatus']).toBe('running');

      // 5. Direct invocation inspection (O(1) lookup)
      const invInsp = await loadEntityInspection(stateDir, 'invocation', 'inv-stage1-arch', inspectOpts);
      expect(invInsp.kind).toBe('invocation');
      expect(invInsp.selectedInvocationId).toBe('inv-stage1-arch');
      expect(invInsp.outputFormatted).toContain('Proposed 1 unit.');
      expect(invInsp.summary?.['role']).toBe('architect');

      // 6. Safe-point inspection
      const spInsp = await loadEntityInspection(stateDir, 'safe-point', 'cut-1', inspectOpts);
      expect(spInsp.kind).toBe('safe-point');
      expect(spInsp.safePoint?.name).toBe('cut-1');
      expect(spInsp.summary).toMatchObject({ unitCertCount: 1, certifiedUnits: 1, provisionalUnits: 0 });
      expect(spInsp.gates).toHaveLength(1);

      // 7. Unit breakdown covers spine, integrate, task-audit, resolver, api-evolver, task-gate, and publish spans
      const ledgerExtra = new RunLedger(join(stateDir, 'run.db'));
      try {
        for (const [id, role, taskId, ts] of [
          ['inv-spine', 'implementer', 'spine:core', '2026-12-14T10:02:00.000Z'],
          ['inv-int', 'implementer', 'integrate:core', '2026-12-14T10:08:00.000Z'],
          ['inv-taud', 'auditor', 'core-t01', '2026-12-14T10:05:30.000Z'],
          ['inv-ures', 'resolver', undefined, '2026-12-14T10:06:10.000Z'],
          ['inv-aevo', 'api-evolver', undefined, '2026-12-14T10:06:20.000Z'],
          ['inv-legacy-no-ses', 'implementer', 'core-t01', '2026-12-14T09:03:00.000Z'],
        ] as const) {
          ledgerExtra.recordInvocation({
            id,
            generation: 1,
            stage: 3,
            role: role as 'implementer',
            ...(taskId !== undefined ? { taskId } : {}),
            unitId: 'core',
            model: 'sonnet',
            attempt: 1,
            inputTokens: 100,
            cachedTokens: 0,
            outputTokens: 50,
            costUsd: 0.01,
            durationMs: 1000,
            transportRetries: 0,
            status: 'ok',
            ...(id === 'inv-legacy-no-ses' ? {} : { sessionId: 'ses-ent-2' }),
            createdAt: ts,
          });
        }
        ledgerExtra.recordGateResult(1, {
          id: 'gate-t-det',
          scopeKind: 'task',
          scopeId: 'core-t01',
          gateName: 'task-build:core-t01',
          treeOid: 'c'.repeat(40),
          passed: true,
          findings: [],
          durationMs: 1200,
          createdAt: '2026-12-14T09:04:00.000Z',
        });
        const pubSpan = ledgerExtra.startSpan({
          sessionId: 'ses-ent-2',
          generation: 1,
          stage: 3,
          kind: 'unit-publish',
          unitId: 'core',
          startedAt: '2026-12-14T10:08:10.000Z',
        });
        ledgerExtra.endSpan(pubSpan, { status: 'ok', endedAt: '2026-12-14T10:08:12.000Z' });
      } finally {
        ledgerExtra.close();
      }

      const fullUnit = await loadEntityInspection(stateDir, 'unit', 'core', inspectOpts);
      const breakdownKinds = new Set(fullUnit.breakdown?.map((b) => b.kind));
      expect(breakdownKinds.has('spine')).toBe(true);
      expect(breakdownKinds.has('integrate')).toBe(true);
      expect(breakdownKinds.has('task-audit')).toBe(true);
      expect(breakdownKinds.has('resolver')).toBe(true);
      expect(breakdownKinds.has('api-evolution')).toBe(true);
      expect(breakdownKinds.has('unit-publish')).toBe(true);
      expect(breakdownKinds.has('task-gate')).toBe(true);

      // Ended session 1 matches legacy (no sessionId) invocation & gate by timestamp window
      const ses1Insp = await loadEntityInspection(stateDir, 'session', 'ses-ent-1', inspectOpts);
      expect(ses1Insp.invocations.some((i) => i.id === 'inv-legacy-no-ses')).toBe(true);
      expect(ses1Insp.gates.some((g) => g.gateName === 'task-build:core-t01')).toBe(true);

      // Direct isAgentMetaLive edge cases: remote host, mismatched lock PID, sessionId-only
      expect(
        isAgentMetaLive(
          { id: 'r1', status: 'running', pid: 42, hostname: 'remote-box', startedAt: '2026-12-14T10:00:00.000Z' },
          { lock: { state: 'active', metadata: { pid: 100 } }, localHostname: 'local-box', isPidAlive: () => false },
        ),
      ).toBe(true);
      expect(
        isAgentMetaLive(
          { id: 'r2', status: 'running', pid: 42, hostname: 'local-box', startedAt: '2026-12-14T10:00:00.000Z' },
          { lock: { state: 'active', metadata: { pid: 100 } }, localHostname: 'local-box', isPidAlive: () => true },
        ),
      ).toBe(false);
      expect(
        isAgentMetaLive(
          { id: 'r3', status: 'running', sessionId: 'ses-a', startedAt: '2026-12-14T10:00:00.000Z' },
          { lock: { state: 'active', metadata: {} }, activeSessionId: 'ses-a' },
        ),
      ).toBe(true);
    } finally {
      await lock.release();
    }
  });

  it('rejects path traversal invocation IDs and out-of-directory logFile paths without reading outside agentsDir', async () => {
    const stateDir = await makeTempDir('path-traversal-guard');
    const agentsDir = join(stateDir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });

    // Place decoy meta and log files outside agentsDir
    const outsideSecret = 'TOP_SECRET_OUTSIDE_AGENTS_DIR';
    await writeJson(join(stateDir, 'logs', 'secret.meta.json'), {
      id: 'secret',
      stage: 'stage1',
      role: 'architect',
      model: 'claude',
      attempt: 1,
      status: 'ok',
      startedAt: '2026-12-14T10:00:00.000Z',
    });
    await writeFile(join(stateDir, 'outside-secret.log'), `${outsideSecret}\n`, 'utf-8');

    // Place a valid meta file inside agentsDir with a traversal logFile pointing outside agentsDir
    await writeJson(join(agentsDir, 'inv-bad-log.meta.json'), {
      id: 'inv-bad-log',
      stage: 'stage1',
      role: 'architect',
      model: 'claude',
      attempt: 1,
      status: 'ok',
      startedAt: '2026-12-14T10:00:00.000Z',
      logFile: '../../outside-secret.log',
    });

    // Traversal invocation IDs must return undefined / safe empty detail
    expect(await readAgentMetaById(agentsDir, '../../etc/passwd')).toBeUndefined();
    expect(await readAgentMetaById(agentsDir, '../secret')).toBeUndefined();
    expect(await readAgentMetaById(agentsDir, '..\\secret')).toBeUndefined();
    expect(await readAgentMetaById(agentsDir, '/etc/passwd')).toBeUndefined();
    expect(await readAgentMetaById(agentsDir, '')).toBeUndefined();

    const traversalInsp = await loadEntityInspection(stateDir, 'invocation', '../../etc/passwd');
    expect(traversalInsp.kind).toBe('invocation');
    expect(traversalInsp.invocations).toHaveLength(0);
    expect(traversalInsp.outputFormatted).toBe('');
    expect(traversalInsp.outputRaw).toBe('');

    const decoyInsp = await loadEntityInspection(stateDir, 'invocation', '../secret');
    expect(decoyInsp.invocations).toHaveLength(0);
    expect(decoyInsp.outputFormatted).toBe('');
    expect(decoyInsp.outputRaw).toBe('');

    // Valid invocation with traversal logFile must NOT read outside agentsDir
    const parsedBadLog = await readAgentMetaById(agentsDir, 'inv-bad-log');
    expect(parsedBadLog).toBeDefined();
    expect(parsedBadLog?.meta.logFile).toBeUndefined();
    expect(parsedBadLog?.logPath.startsWith(agentsDir)).toBe(true);

    const badLogInsp = await loadEntityInspection(stateDir, 'invocation', 'inv-bad-log');
    expect(badLogInsp.invocations).toHaveLength(1);
    expect(badLogInsp.outputFormatted).toBe('');
    expect(badLogInsp.outputRaw).toBe('');
    expect(badLogInsp.outputRaw).not.toContain(outsideSecret);
  });

  it('reconciles legacy WIP-completed unit tasks with generation guard and disambiguates repeated task names (Bug #1)', async () => {
    const stateDir = await makeTempDir('unit-wip-disambig');
    const plan: FrozenPlan = {
      planHash: 'w'.repeat(64),
      units: [
        {
          id: 'ryujit',
          name: 'RyuJIT',
          targetPath: 'crates/ryujit',
          sourceFiles: ['src/ir.cpp', 'src/vn.cpp', 'src/ssa.cpp', 'src/opt.cpp'],
          dependsOn: [],
        },
      ],
      tasks: [
        {
          id: 'ryujit-t1',
          unitId: 'ryujit',
          name: 'RyuJIT Core IR, Compilation Pipeline & Morphing — BasicBlock IR',
          description: 'Port BasicBlock IR',
          sourceFiles: ['src/ir.cpp'],
          symbolNames: ['BasicBlock'],
          ownedPaths: ['crates/ryujit/src/basic_block.rs'],
          dependsOn: [],
          difficulty: 'medium',
          estimatedLines: 300,
          acceptanceCriteria: [],
        },
        {
          id: 'ryujit-t2',
          unitId: 'ryujit',
          name: 'RyuJIT Core IR, Compilation Pipeline & Morphing — Value Numbering',
          description: 'Port Value Numbering',
          sourceFiles: ['src/vn.cpp'],
          symbolNames: ['ValueNumStore'],
          ownedPaths: ['crates/ryujit/src/value_num.rs'],
          dependsOn: ['ryujit-t1'],
          difficulty: 'high',
          estimatedLines: 400,
          acceptanceCriteria: [],
        },
        {
          id: 'ryujit-t3',
          unitId: 'ryujit',
          name: 'RyuJIT Core IR, Compilation Pipeline & Morphing — SSA Builder',
          description: 'Port SSA Builder',
          sourceFiles: ['src/ssa.cpp'],
          symbolNames: ['SsaBuilder'],
          ownedPaths: ['crates/ryujit/src/ssa_builder.rs'],
          dependsOn: ['ryujit-t2'],
          difficulty: 'high',
          estimatedLines: 350,
          acceptanceCriteria: [],
        },
      ],
      effectiveParallelWidth: 1,
      serializationRatio: 0.8,
      createdAt: '2026-12-14T10:00:00.000Z',
    };
    await mkdir(join(stateDir, 'plan'), { recursive: true });
    await writeJson(join(stateDir, 'plan', 'frozen-plan.json'), plan);

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-wip-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.upsertUnit(0, { unitId: 'ryujit', targetPath: 'crates/ryujit', status: 'in-progress' });
      ledger.upsertTask(0, { taskId: 'ryujit-t1', unitId: 'ryujit', ownedPaths: ['crates/ryujit/src/basic_block.rs'], dependsOn: [], status: 'pending' });
      ledger.upsertTask(0, { taskId: 'ryujit-t2', unitId: 'ryujit', ownedPaths: ['crates/ryujit/src/value_num.rs'], dependsOn: ['ryujit-t1'], status: 'pending', wipCompleted: true });
      ledger.upsertTask(0, { taskId: 'ryujit-t3', unitId: 'ryujit', ownedPaths: ['crates/ryujit/src/ssa_builder.rs'], dependsOn: ['ryujit-t2'], status: 'pending' });
    } finally {
      ledger.close();
    }

    // Legacy Gen-0 progress.json marks ryujit-t1 integrated while run.db still shows pending
    await writeJson(join(stateDir, 'progress.json'), {
      runId: 'run-wip-1',
      projectName: 'ryujit-proj',
      runStatus: 'running',
      currentStage: 3,
      stageLabel: 'Stage 3',
      updatedAt: '2026-12-14T10:05:00.000Z',
      tasks: [
        { taskId: 'ryujit-t1', unitId: 'ryujit', name: 'BasicBlock', dependsOn: [], status: 'integrated' },
        { taskId: 'ryujit-t2', unitId: 'ryujit', name: 'ValueNum', dependsOn: ['ryujit-t1'], status: 'integrated' },
        { taskId: 'ryujit-t3', unitId: 'ryujit', name: 'SSA', dependsOn: ['ryujit-t2'], status: 'pending' },
      ],
    });

    const gen0Insp = await loadEntityInspection(stateDir, 'unit', 'ryujit');
    expect(gen0Insp.tasks).toHaveLength(3);
    const t1 = gen0Insp.tasks!.find((t) => t.taskId === 'ryujit-t1');
    const t2 = gen0Insp.tasks!.find((t) => t.taskId === 'ryujit-t2');
    const t3 = gen0Insp.tasks!.find((t) => t.taskId === 'ryujit-t3');

    // Legacy progress.json WIP + DB wipCompleted both project integrated + wipCompleted: true
    expect(t1).toMatchObject({ taskId: 'ryujit-t1', status: 'integrated', wipCompleted: true });
    expect(t2).toMatchObject({ taskId: 'ryujit-t2', status: 'integrated', wipCompleted: true });
    expect(t3).toMatchObject({ taskId: 'ryujit-t3', status: 'pending' });
    expect(t3?.wipCompleted).toBeUndefined();

    // Shared boilerplate prefix stripped via disambiguateUnitTaskLabels while keeping taskId intact
    expect(t1?.name).toBe('BasicBlock IR');
    expect(t2?.name).toBe('Value Numbering');
    expect(t3?.name).toBe('SSA Builder');

    // Rewind to Generation 1: un-versioned Gen-0 progress.json MUST NOT leak into Gen-1!
    const ledger2 = new RunLedger(join(stateDir, 'run.db'));
    try {
      ledger2.bumpGeneration('a'.repeat(40), 'rewind');
      ledger2.upsertUnit(1, { unitId: 'ryujit', targetPath: 'crates/ryujit', status: 'in-progress' });
      ledger2.upsertTask(1, { taskId: 'ryujit-t1', unitId: 'ryujit', ownedPaths: ['crates/ryujit/src/basic_block.rs'], dependsOn: [], status: 'pending' });
      ledger2.upsertTask(1, { taskId: 'ryujit-t2', unitId: 'ryujit', ownedPaths: ['crates/ryujit/src/value_num.rs'], dependsOn: ['ryujit-t1'], status: 'pending' });
      ledger2.upsertTask(1, { taskId: 'ryujit-t3', unitId: 'ryujit', ownedPaths: ['crates/ryujit/src/ssa_builder.rs'], dependsOn: ['ryujit-t2'], status: 'pending' });
    } finally {
      ledger2.close();
    }

    const gen1StaleJson = await loadEntityInspection(stateDir, 'unit', 'ryujit');
    expect(gen1StaleJson.tasks?.find((t) => t.taskId === 'ryujit-t1')?.status).toBe('pending');
    expect(gen1StaleJson.tasks?.find((t) => t.taskId === 'ryujit-t1')?.wipCompleted).toBeUndefined();

    // Matching Generation-1 progress.json DOES reconcile WIP-completed tasks
    await writeJson(join(stateDir, 'progress.json'), {
      runId: 'run-wip-1',
      generation: 1,
      projectName: 'ryujit-proj',
      runStatus: 'running',
      currentStage: 3,
      stageLabel: 'Stage 3',
      updatedAt: new Date(Date.now() + 60_000).toISOString(),
      tasks: [
        { taskId: 'ryujit-t1', unitId: 'ryujit', name: 'BasicBlock', dependsOn: [], status: 'integrated' },
      ],
    });
    const gen1FreshJson = await loadEntityInspection(stateDir, 'unit', 'ryujit');
    expect(gen1FreshJson.tasks?.find((t) => t.taskId === 'ryujit-t1')).toMatchObject({
      status: 'integrated',
      wipCompleted: true,
    });
  });

  it('populates taskId and unitId on chronological trace invocations, attempts, gates, and spans (Bug #2)', async () => {
    const stateDir = await makeTempDir('trace-taskid');
    const plan: FrozenPlan = {
      planHash: 't'.repeat(64),
      units: [{ id: 'vdbe', name: 'VDBE', targetPath: 'crates/vdbe', sourceFiles: ['vdbe.c'], dependsOn: [] }],
      tasks: [
        {
          id: 'vdbe-t1',
          unitId: 'vdbe',
          name: 'Opcode Table',
          description: 'Port opcodes',
          sourceFiles: ['vdbe.c'],
          symbolNames: ['op_table'],
          ownedPaths: ['crates/vdbe/src/opcodes.rs'],
          dependsOn: [],
          difficulty: 'medium',
          estimatedLines: 200,
          acceptanceCriteria: [],
        },
      ],
      effectiveParallelWidth: 1,
      serializationRatio: 0,
      createdAt: '2026-12-14T10:00:00.000Z',
    };
    await mkdir(join(stateDir, 'plan'), { recursive: true });
    await writeJson(join(stateDir, 'plan', 'frozen-plan.json'), plan);

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-trace-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.upsertUnit(0, { unitId: 'vdbe', targetPath: 'crates/vdbe', status: 'in-progress' });
      ledger.upsertTask(0, { taskId: 'vdbe-t1', unitId: 'vdbe', ownedPaths: ['crates/vdbe/src/opcodes.rs'], dependsOn: [], status: 'integrated', integratedCommit: 'a'.repeat(40) });
      ledger.recordInvocation({
        id: 'inv-vdbe-1',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 'vdbe-t1',
        unitId: 'vdbe',
        model: 'gpt-6.2-sol',
        attempt: 1,
        inputTokens: 500,
        cachedTokens: 0,
        outputTokens: 200,
        costUsd: 0.05,
        durationMs: 3000,
        transportRetries: 0,
        status: 'ok',
        createdAt: '2026-12-14T10:01:00.000Z',
      });
      ledger.recordAttempt(0, {
        attemptId: 'vdbe-t1:g0:a1',
        taskId: asTaskId('vdbe-t1'),
        baseTreeOid: asTreeOid('a'.repeat(40)),
        status: 'passed',
        diagnostic: { summary: 'all checks passed', findings: [] },
        createdAt: '2026-12-14T10:01:05.000Z',
      });
      ledger.recordGateResult(0, {
        id: 'gate-task-vdbe',
        scopeKind: 'task',
        scopeId: 'vdbe-t1',
        gateName: 'task-build:vdbe-t1',
        treeOid: 'b'.repeat(40),
        passed: true,
        findings: [],
        durationMs: 1200,
        createdAt: '2026-12-14T10:01:04.000Z',
      });
      ledger.recordGateResult(0, {
        id: 'gate-unit-vdbe',
        scopeKind: 'unit',
        scopeId: 'vdbe',
        gateName: 'unit-build:vdbe',
        treeOid: 'c'.repeat(40),
        passed: true,
        findings: [],
        durationMs: 2400,
        createdAt: '2026-12-14T10:02:00.000Z',
      });
      const taskSpan = ledger.startSpan({
        generation: 0,
        stage: 3,
        kind: 'task',
        unitId: 'vdbe',
        taskId: 'vdbe-t1',
        label: 'Task vdbe-t1',
        startedAt: '2026-12-14T10:00:50.000Z',
      });
      ledger.endSpan(taskSpan, { status: 'ok', endedAt: '2026-12-14T10:01:06.000Z' });
    } finally {
      ledger.close();
    }

    const unitInsp = await loadEntityInspection(stateDir, 'unit', 'vdbe');
    const invTrace = unitInsp.trace.find((i) => i.kind === 'invocation' && i.id === 'inv-vdbe-1');
    const attTrace = unitInsp.trace.find((i) => i.kind === 'attempt' && i.id === 'vdbe-t1:g0:a1');
    const taskGateTrace = unitInsp.trace.find((i) => i.kind === 'gate' && i.id === 'gate-task-vdbe');
    const unitGateTrace = unitInsp.trace.find((i) => i.kind === 'gate' && i.id === 'gate-unit-vdbe');
    const spanTrace = unitInsp.trace.find((i) => i.kind === 'span' && i.taskId === 'vdbe-t1');

    expect(invTrace?.taskId).toBe('vdbe-t1');
    expect(invTrace?.unitId).toBe('vdbe');
    expect(invTrace?.subtitle).toContain('vdbe-t1');
    expect(invTrace?.subtitle).toContain('gpt-6.2-sol');

    expect(attTrace?.taskId).toBe('vdbe-t1');
    expect(attTrace?.subtitle).toContain('vdbe-t1');

    expect(taskGateTrace?.taskId).toBe('vdbe-t1');
    expect(taskGateTrace?.unitId).toBeUndefined();

    expect(unitGateTrace?.unitId).toBe('vdbe');
    expect(unitGateTrace?.taskId).toBeUndefined();

    expect(spanTrace?.taskId).toBe('vdbe-t1');
    expect(spanTrace?.unitId).toBe('vdbe');
    expect(spanTrace?.subtitle).toContain('vdbe-t1');
  });

  it('cleanly skips >100KB encrypted reasoning JSONL lines and mid-line 512KB tail splits without dumping base64 garbage (Bug #3)', async () => {
    const dir = await makeTempDir('clean-agent-tail');
    const base64Blob120k = 'ERSzDVZlmuv9A8xK'.repeat(7_600); // ~121.6 KB of base64

    // 1. >100 KB encrypted reasoning JSONL line followed by tool & assistant events
    const logPath1 = join(dir, 'reasoning-120k.log');
    await writeFile(
      logPath1,
      [
        JSON.stringify({ type: 'reasoning', encrypted_content: base64Blob120k, timestamp: '2026-12-14T12:00:00.000Z' }),
        JSON.stringify({ type: 'tool.execution_start', data: { toolName: 'rg', arguments: { pattern: 'sqlite3Btree' } } }),
        JSON.stringify({ type: 'tool.execution_complete', data: { toolName: 'rg', success: true } }),
        JSON.stringify({ type: 'assistant.message', data: { content: 'Ported B-tree cursor step logic.' } }),
      ].join('\n') + '\n',
      'utf-8',
    );

    const tail1 = await readCleanAgentOutputTail(logPath1);
    expect(tail1.formatted).not.toContain('ERSzDVZlmuv');
    expect(tail1.formatted).not.toContain('"type":"reasoning"');
    expect(tail1.formatted).toContain('[tool → rg]');
    expect(tail1.formatted).toContain('[tool ✓ rg]');
    expect(tail1.formatted).toContain('Ported B-tree cursor step logic.');
    expect(tail1.raw.length).toBeLessThanOrEqual(64_000);
    expect(tail1.truncated).toBe(true);

    // 2. >600 KB log file where the 512 KB read window slices mid-way through an encrypted reasoning line
    const logPath2 = join(dir, 'reasoning-650k.log');
    const hugeLines = [
      JSON.stringify({ type: 'assistant.reasoning', data: { encryptedContent: base64Blob120k } }),
      JSON.stringify({ type: 'assistant.reasoning', data: { encryptedContent: base64Blob120k } }),
      JSON.stringify({ type: 'assistant.reasoning', data: { encryptedContent: base64Blob120k } }),
      JSON.stringify({ type: 'assistant.reasoning', data: { encryptedContent: base64Blob120k } }),
      JSON.stringify({ type: 'assistant.reasoning', data: { encryptedContent: base64Blob120k } }),
      JSON.stringify({ type: 'tool.execution_start', data: { toolName: 'rg', arguments: { path: 'crates/vdbe' } } }),
      JSON.stringify({ type: 'tool.execution_complete', data: { toolName: 'rg', success: true } }),
      JSON.stringify({ type: 'assistant.message', data: { content: 'Verified all VDBE opcodes.' } }),
    ];
    await writeFile(logPath2, `${hugeLines.join('\n')}\n`, 'utf-8');

    const tail2 = await readCleanAgentOutputTail(logPath2);
    expect(tail2.truncated).toBe(true);
    expect(tail2.formatted).not.toContain('ERSzDVZlmuv');
    expect(tail2.formatted).not.toContain('encryptedContent');
    expect(tail2.formatted).toContain('[tool → rg] crates/vdbe');
    expect(tail2.formatted).toContain('Verified all VDBE opcodes.');

    // 3. Standalone truncated/corrupted reasoning & JSONL tail fragments are filtered out cleanly
    const logPath3 = join(dir, 'corrupted-fragments.log');
    await writeFile(
      logPath3,
      [
        `${'ERSzDVZlmuv9A8xK'.repeat(30)}","type":"reasoning"}`,
        ',"timestamp":"2026-12-14T12:01:00.000Z"}',
        'A'.repeat(5000),
        JSON.stringify({ type: 'tool.execution_start', data: { toolName: 'bash', arguments: { command: 'cargo test' } } }),
        JSON.stringify({ type: 'assistant.message', data: { content: 'All unit tests pass.' } }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const tail3 = await readCleanAgentOutputTail(logPath3);
    expect(tail3.formatted).not.toContain('ERSzDVZlmuv');
    expect(tail3.formatted).not.toContain('timestamp');
    expect(tail3.formatted).not.toContain('AAAA');
    expect(tail3.formatted).toContain('[tool → bash] cargo test');
    expect(tail3.formatted).toContain('All unit tests pass.');

    // 4. Tail-capping preserves line boundaries + handles empty/zero/missing edge cases
    const logPath4 = join(dir, 'capped.log');
    const manyMessages = Array.from({ length: 20 }, (_, i) =>
      JSON.stringify({ type: 'assistant.message', data: { content: `Line number ${String(i + 1).padStart(2, '0')} message` } }),
    ).join('\n');
    await writeFile(logPath4, `${manyMessages}\n`, 'utf-8');
    const capped = await readCleanAgentOutputTail(logPath4, 80);
    expect(capped.truncated).toBe(true);
    expect(capped.formatted.length).toBeLessThanOrEqual(80);
    expect(capped.formatted.startsWith('Line number ')).toBe(true);
    expect(capped.formatted).toContain('Line number 20 message');

    const zeroCap = await readCleanAgentOutputTail(logPath4, 0);
    expect(zeroCap).toEqual({ raw: '', formatted: '', truncated: true });

    const emptyPath = join(dir, 'empty.log');
    await writeFile(emptyPath, '', 'utf-8');
    expect(await readCleanAgentOutputTail(emptyPath)).toEqual({ raw: '', formatted: '', truncated: false });
    expect(await readCleanAgentOutputTail(join(dir, 'does-not-exist.log'))).toEqual({
      raw: '',
      formatted: '',
      truncated: false,
    });
  });

  it('populates accurate status and unitId for synthetic spine:/integrate: lifecycle tasks and running/WIP tasks', async () => {
    const stateDir = await makeTempDir('lifecycle-task-status');
    await mkdir(join(stateDir, 'plan'), { recursive: true });
    await mkdir(join(stateDir, 'logs', 'agents'), { recursive: true });
    await writeJson(join(stateDir, 'plan', 'frozen-plan.json'), {
      planHash: 'f'.repeat(64),
      units: [
        { id: 'u-opt', name: 'Optimizer', targetPath: 'crates/u-opt', sourceFiles: ['opt.c'], dependsOn: [] },
        { id: 'u-jit', name: 'JIT Core', targetPath: 'crates/u-jit', sourceFiles: ['jit.c'], dependsOn: [] },
      ],
      tasks: [
        { id: 'u-opt-t1', unitId: 'u-opt', name: 'Opt T1', description: '', sourceFiles: ['opt.c'], symbolNames: [], ownedPaths: ['crates/u-opt/src/t1.rs'], dependsOn: [], difficulty: 'medium', estimatedLines: 200, acceptanceCriteria: [] },
        { id: 'u-jit-t1', unitId: 'u-jit', name: 'JIT T1', description: '', sourceFiles: ['jit.c'], symbolNames: [], ownedPaths: ['crates/u-jit/src/t1.rs'], dependsOn: [], difficulty: 'medium', estimatedLines: 200, acceptanceCriteria: [] },
      ],
      effectiveParallelWidth: 2,
      serializationRatio: 0,
      createdAt: '2026-12-14T10:00:00.000Z',
    });

    await writeJson(join(stateDir, 'run.lock'), {
      version: 1,
      projectName: 'test',
      runId: 'r-lc-insp',
      pid: process.pid,
      hostname: 'test-host',
      acquiredAt: '2026-12-14T10:00:00.000Z',
    });

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      ledger.initRun({ runId: 'r-lc-insp', planHash: 'f'.repeat(64), activeCommit: 'a'.repeat(40), status: 'running', generation: 0 });
      ledger.upsertUnit(0, { unitId: 'u-opt', targetPath: 'crates/u-opt', status: 'in-progress' });
      ledger.upsertUnit(0, { unitId: 'u-jit', targetPath: 'crates/u-jit', status: 'in-progress' });
      ledger.upsertTask(0, { taskId: 'u-opt-t1', unitId: 'u-opt', ownedPaths: [], dependsOn: [], status: 'pending' });
      ledger.upsertTask(0, { taskId: 'u-jit-t1', unitId: 'u-jit', ownedPaths: [], dependsOn: [], status: 'pending' });
      ledger.markTaskWipCompleted(0, 'u-jit-t1', 'u-jit', true);

      // integrate:u-jit completed and entered unit-level audit
      ledger.recordInvocation({
        id: 'inv-int-jit',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 'integrate:u-jit',
        unitId: 'u-jit',
        model: 'gpt-6.2-sol',
        attempt: 1,
        inputTokens: 100,
        cachedTokens: 0,
        outputTokens: 50,
        costUsd: 0.1,
        durationMs: 2000,
        transportRetries: 0,
        status: 'ok',
        createdAt: '2026-12-14T10:05:00.000Z',
      });
      ledger.recordInvocation({
        id: 'inv-aud-jit',
        generation: 0,
        stage: 3,
        role: 'auditor',
        unitId: 'u-jit',
        model: 'gpt-6.2-sol',
        attempt: 1,
        inputTokens: 100,
        cachedTokens: 0,
        outputTokens: 50,
        costUsd: 0.08,
        durationMs: 1500,
        transportRetries: 0,
        status: 'ok',
        createdAt: '2026-12-14T10:06:00.000Z',
      });
    } finally {
      ledger.close();
    }

    // Active running auditor for spine:u-opt
    await writeJson(join(stateDir, 'logs', 'agents', 'inv-opt-run.meta.json'), {
      id: 'inv-opt-run',
      role: 'auditor',
      stage: 'stage3',
      taskId: 'spine:u-opt',
      unitId: 'u-opt',
      model: 'gemini-4-neon',
      attempt: 2,
      status: 'running',
      startedAt: '2026-12-14T10:07:00.000Z',
      pid: process.pid,
      hostname: 'test-host',
      generation: 0,
    });
    await writeFile(join(stateDir, 'logs', 'agents', 'inv-opt-run.log'), 'auditing spine\n', 'utf-8');

    const spineRunning = await loadEntityInspection(stateDir, 'task', 'spine:u-opt', {
      hostname: 'test-host',
      isPidAlive: () => true,
    });
    expect(spineRunning.status).toBe('running');
    expect(spineRunning.summary?.['unitId']).toBe('u-opt');

    const spineDone = await loadEntityInspection(stateDir, 'task', 'spine:u-jit', {
      hostname: 'test-host',
      isPidAlive: () => true,
    });
    expect(spineDone.status).toBe('integrated');
    expect(spineDone.summary?.['unitId']).toBe('u-jit');

    const integrateDone = await loadEntityInspection(stateDir, 'task', 'integrate:u-jit', {
      hostname: 'test-host',
      isPidAlive: () => true,
    });
    expect(integrateDone.status).toBe('integrated');
    expect(integrateDone.summary?.['unitId']).toBe('u-jit');

    const wipTask = await loadEntityInspection(stateDir, 'task', 'u-jit-t1', {
      hostname: 'test-host',
      isPidAlive: () => true,
    });
    expect(wipTask.status).toBe('integrated');
    expect(wipTask.summary?.['wipCompleted']).toBe(true);

    const integratePending = await loadEntityInspection(stateDir, 'task', 'integrate:u-opt', {
      hostname: 'test-host',
      isPidAlive: () => true,
    });
    expect(integratePending.status).toBe('pending');
    expect(integratePending.summary?.['unitId']).toBe('u-opt');

    const pendingTask = await loadEntityInspection(stateDir, 'task', 'u-opt-t1', {
      hostname: 'test-host',
      isPidAlive: () => true,
    });
    expect(pendingTask.status).toBe('pending');
  });

  it('closes unit obligations discharged on final safe-point tree and historical recertified unit trees', async () => {
    const stateDir = await makeTempDir('unit-obligation-closure');
    const historicalTreeOid = '1'.repeat(40);
    const recertifiedTreeOid = '2'.repeat(40);
    const finalTreeOid = '3'.repeat(40);

    const historicalCert: UnitCertificate = {
      unitId: 'core',
      generation: 0,
      planHash: 'c'.repeat(64),
      treeOid: historicalTreeOid,
      commitOid: 'a'.repeat(40),
      unitVersion: 1,
      dependencyVersions: {},
      evidenceClass: 'unit-tests-only',
      prerequisiteContracts: {},
      checks: [],
      certifiedAt: '2026-12-14T10:00:00.000Z',
      status: 'provisional',
    };
    const recertifiedCert: UnitCertificate = {
      ...historicalCert,
      treeOid: recertifiedTreeOid,
      commitOid: 'b'.repeat(40),
      unitVersion: 2,
      certifiedAt: '2026-12-14T10:05:00.000Z',
      status: 'certified',
    };

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-closure-1',
        planHash: 'c'.repeat(64),
        activeCommit: 'f'.repeat(40),
        status: 'completed',
        generation: 0,
      });
      ledger.upsertUnit(0, {
        unitId: 'core',
        targetPath: 'crates/core',
        status: 'certified',
        unitVersion: 2,
        cert: recertifiedCert,
      });
      ledger.recordSafePoint(0, {
        name: 'cut-1',
        generation: 0,
        kind: 'cut',
        commitOid: 'a'.repeat(40),
        treeOid: historicalTreeOid,
        unitCerts: [historicalCert],
        createdAt: '2026-12-14T10:01:00.000Z',
      });
      ledger.recordSafePoint(0, {
        name: 'final',
        generation: 0,
        kind: 'stage',
        commitOid: 'f'.repeat(40),
        treeOid: finalTreeOid,
        unitCerts: [recertifiedCert],
        createdAt: '2026-12-14T10:10:00.000Z',
      });
      ledger.upsertObligation(0, {
        id: 'ob-source-hist',
        kind: 'source-file',
        unitId: 'core',
        subject: 'src/core.cpp',
        status: 'discharged',
        evidence: 'recertified after historical safe point',
        evidenceTreeOid: historicalTreeOid,
      });
      ledger.upsertObligation(0, {
        id: 'ob-audit-debt',
        kind: 'audit-debt',
        unitId: 'core',
        subject: 'core semantic debt',
        status: 'discharged',
        evidence: 'discharged during Stage 5 on final tree',
        evidenceTreeOid: finalTreeOid,
      });
    } finally {
      ledger.close();
    }

    const insp = await loadEntityInspection(stateDir, 'unit', 'core');
    expect(insp.summary?.['openObligations']).toBe(0);
    expect(insp.summary?.['mismatchedObligations']).toBe(0);
    expect(insp.summary?.['obligationClosed']).toBe(true);
  });
});
