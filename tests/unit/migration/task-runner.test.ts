import { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import { describe, expect, it } from 'vitest';
import { AgentContextService } from '../../../src/agents/context.ts';
import { checked } from '../../../src/agents/protocol.ts';
import { agentContext } from '../../../src/agents/role-context.ts';
import { proposal, type Assignment, type Dispatch, type Result, type Revision, type Source } from '../../../src/contracts.ts';
import { CommitQueue, FileLockManager } from '../../../src/migration/locks.ts';
import { TaskBudgetPausedError, type Services, type UnitBranch } from '../../../src/migration/services.ts';
import { runTask } from '../../../src/migration/task-runner.ts';
import { schema } from '../../../src/spec.ts';
import { activatePlan, recordProposal } from '../../../src/state/checkpoints.ts';
import {
  getTaskState,
  getUnitState,
  initUnitState,
  listFindings,
  listOutOfScopeEdits,
  listSteps,
  updateTaskState,
  initTaskState,
} from '../../../src/state/execution.ts';
import { claim, open } from '../../../src/state/schema.ts';
import type { CapturedEdits, Entry, Git } from '../../../src/workspace/index.ts';

const plan = proposal.parse({
  architecture: 'Clean modular architecture',
  units: [
    {
      id: 'core',
      root: 'src/core',
      contract: 'Core module contract',
      tasks: [
        {
          id: 'parse',
          description: 'Implement parser',
          sources: ['old/parse.ts'],
          paths: ['src/core/parse.ts'],
          obligations: ['ob-parse'],
        },
        {
          id: 'format',
          description: 'Implement formatter',
          sources: ['old/format.ts'],
          paths: ['src/core/format.ts'],
          obligations: [],
        },
      ],
    },
  ],
  obligations: [{ id: 'ob-parse', description: 'Parse valid and invalid inputs accurately' }],
  finalization: { tests: ['tests/e2e.test.js'] },
});

const singleTaskPlan = proposal.parse({
  ...plan,
  units: [{ ...plan.units[0], tasks: [plan.units[0].tasks[0]] }],
});

function createFakeGit(options: {
  nextCapture?: () => { changed: string[]; extra: string[] };
  modifyOnAudit?: boolean;
} = {}) {
  let seq = 1;
  const rev = (n: number): Revision => ({ commit: `c${String(n).padStart(39, '0')}`, tree: `t${String(n).padStart(39, '0')}` });
  const initialRev = rev(0);

  const git: Git = {
    format: 'sha1',
    async [Symbol.asyncDispose]() {},
    async initial() { return initialRev; },
    async pin() {},
    async check() {},
    async checkAll() {},
    async sweep() {},
    async checkout(_r, fn) { return fn('/virtual/worktree'); },
    async snapshot(_cwd, parent) {
      if (options.modifyOnAudit) return rev(++seq);
      return parent;
    },
    async captureEdits(_cwd, parent, declaredScope): Promise<CapturedEdits> {
      const next = options.nextCapture?.() ?? { changed: [...declaredScope], extra: [] };
      const revision = next.changed.length ? rev(++seq) : parent;
      return { revision, changed: next.changed, extra: next.extra };
    },
    async merge(_base, delta) { return { revision: delta, conflicts: [] }; },
    async changed() { return []; },
    async entries() { return new Map<string, Entry>(); },
    async readBlob() { return Buffer.alloc(0); },
    async diff(_base, _head, paths) { return `diff --git ${(paths ?? []).join(' ')}`; },
    async observeRef() { return ''; },
    async exportRef() {},
  };

  return { git, initialRev };
}

function createTestHarness(options: {
  maxTaskAuditFailures?: number;
  escalationPolicy?: 'pause' | 'escalate';
  dispatch: (assignment: Assignment) => Result;
  nextCapture?: () => { changed: string[]; extra: string[] };
  modifyOnAudit?: boolean;
}) {
  const spec = schema.parse({
    projectName: 'task-runner-test',
    source: { path: 'source', language: 'typescript' },
    target: { outputPath: 'target', language: 'javascript' },
    verification: {
      maxTaskAuditFailures: options.maxTaskAuditFailures ?? 3,
      escalationPolicy: options.escalationPolicy ?? 'pause',
    },
  });
  const db = open(':memory:');
  const writer = claim(db, spec);
  const { git, initialRev } = createFakeGit({
    nextCapture: options.nextCapture,
    modifyOnAudit: options.modifyOnAudit,
  });
  const proposed = recordProposal(writer, { plan, requirements: spec.requirements, guidance: spec.guidance });
  activatePlan(writer, proposed.revision);
  initUnitState(writer, 'core', initialRev);

  const source: Source = {
    fingerprint: 'f'.repeat(64),
    root: '/virtual/source',
    files: ['old/parse.ts'],
    overview: '{}',
    async context() { return 'export function parse(s: string) { return s.trim(); }'; },
  };

  const calls: Assignment[] = [];
  const rawDispatch: Dispatch = async (assignment, _env, accounting) => {
    calls.push(assignment);
    const id = accounting.start('prefix', 'test-model', 'prompt');
    const output = options.dispatch(assignment);
    accounting.finish(id, { input: 100, output: 50, cost: 0.001 });
    return output;
  };

  const locks = new FileLockManager();
  const services: Services = {
    spec,
    writer,
    git,
    source,
    verify: async () => [],
    contextService: new AgentContextService({ source, git, role: agentContext }),
    dispatch: checked(rawDispatch),
    pool: new PriorityWorkerPool(2),
    locks,
    mainQueue: new CommitQueue(),
  };

  let tip = initialRev;
  const commits: { base: Revision; delta: Revision }[] = [];
  const branch: UnitBranch = {
    current: () => tip,
    async commit(base, delta) {
      commits.push({ base, delta });
      tip = delta;
      return tip;
    },
  };

  return { db, services, branch, calls, commits, locks, initialRev };
}

describe('runTask', () => {
  it('runs edit-only implementer then read-only auditor, commits on pass, and releases locks', async () => {
    const harness = createTestHarness({
      dispatch(assignment) {
        if (assignment.role === 'implementer') {
          return { status: 'pass', summary: 'Implemented parser', findings: [] };
        }
        return { status: 'pass', summary: 'Semantic parity verified', findings: [] };
      },
    });
    using _db = harness.db;

    const result = await runTask(
      harness.services,
      plan.units[0],
      plan.units[0].tasks[0],
      plan,
      harness.branch,
      0,
      new AbortController().signal,
    );

    expect(result.status).toBe('done');
    expect(result.auditFailures).toBe(0);
    expect(harness.commits).toHaveLength(1);
    expect(harness.calls.map(c => `${c.role}.${c.job}`)).toEqual(['implementer.task', 'auditor.task']);
    expect(harness.locks.activeLocks().size).toBe(0);
    expect(getTaskState(harness.db, 'core', 'parse')?.status).toBe('done');
  });

  it('captures justified and unjustified outOfScopeEdits and records post-audit spilloverReview', async () => {
    const harness = createTestHarness({
      nextCapture: () => ({
        changed: ['src/core/parse.ts', 'src/core/index.ts', 'src/core/types.ts'],
        extra: ['src/core/index.ts', 'src/core/types.ts'],
      }),
      dispatch(assignment) {
        if (assignment.role === 'implementer') {
          return {
            status: 'pass',
            summary: 'Implemented parser and exported symbol',
            findings: [],
            outOfScopeEdits: [{ path: 'src/core/index.ts', reason: 'Re-export parse from barrel' }],
          };
        }
        return {
          status: 'pass',
          summary: 'Approved barrel export and shared type tweak',
          findings: [],
          spilloverReview: [
            { path: 'src/core/index.ts', approved: true, note: 'Needed for module export' },
            { path: 'src/core/types.ts', approved: true, note: 'Shared type alignment' },
          ],
        };
      },
    });
    using _db = harness.db;

    await runTask(
      harness.services,
      plan.units[0],
      plan.units[0].tasks[0],
      plan,
      harness.branch,
      0,
      new AbortController().signal,
    );

    const spillovers = listOutOfScopeEdits(harness.db, { unitId: 'core', taskId: 'parse' });
    expect(spillovers).toHaveLength(2);
    expect(spillovers[0]).toMatchObject({
      path: 'src/core/index.ts',
      justification: 'Re-export parse from barrel',
      auditStatus: 'confirmed',
      auditNote: 'Needed for module export',
    });
    expect(spillovers[1]).toMatchObject({
      path: 'src/core/types.ts',
      justification: null,
      auditStatus: 'confirmed',
      auditNote: 'Shared type alignment',
    });
  });

  it('runs bounded edit-only repair loop when auditor reports findings and commits once passing', async () => {
    let auditCall = 0;
    const harness = createTestHarness({
      dispatch(assignment) {
        if (assignment.role === 'implementer') {
          return { status: 'pass', summary: 'Applied edits', findings: [] };
        }
        auditCall++;
        if (auditCall <= 2) {
          return {
            status: 'failed',
            summary: `Missing edge case ${auditCall}`,
            findings: [{
              id: `gap-${auditCall}`,
              message: `Handle empty input (${auditCall})`,
              paths: ['src/core/parse.ts'],
              obligations: ['ob-parse'],
              severity: 'major',
            }],
          };
        }
        return { status: 'pass', summary: 'All edge cases handled', findings: [] };
      },
    });
    using _db = harness.db;

    const result = await runTask(
      harness.services,
      plan.units[0],
      plan.units[0].tasks[0],
      plan,
      harness.branch,
      0,
      new AbortController().signal,
    );

    expect(result.status).toBe('done');
    expect(result.auditFailures).toBe(2);
    expect(harness.calls.map(c => `${c.role}.${c.job}`)).toEqual([
      'implementer.task',
      'auditor.task',
      'implementer.task',
      'auditor.task',
      'implementer.task',
      'auditor.task',
    ]);
    expect(harness.calls[2].findings.map(f => f.id)).toEqual(['gap-1']);
    expect(harness.calls[4].findings.map(f => f.id)).toEqual(['gap-2']);
    expect(listFindings(harness.db, { unitId: 'core', taskId: 'parse' }).every(f => f.status === 'confirmed')).toBe(true);
    expect(listSteps(harness.db, { unitId: 'core', taskId: 'parse' }).map(s => s.kind)).toEqual([
      'implement',
      'task-audit',
      'task-repair',
      'task-audit',
      'task-repair',
      'task-audit',
    ]);
  });

  it('pauses cleanly with TaskBudgetPausedError and releases locks on pause policy exhaustion', async () => {
    const harness = createTestHarness({
      maxTaskAuditFailures: 3,
      escalationPolicy: 'pause',
      dispatch(assignment) {
        if (assignment.role === 'implementer') {
          return { status: 'pass', summary: 'Attempted fix', findings: [] };
        }
        return {
          status: 'failed',
          summary: 'Still broken',
          findings: [{
            id: 'persistent-bug',
            message: 'Throws on empty string',
            paths: ['src/core/parse.ts'],
            obligations: ['ob-parse'],
            severity: 'critical',
          }],
        };
      },
    });
    using _db = harness.db;

    await expect(runTask(
      harness.services,
      plan.units[0],
      plan.units[0].tasks[0],
      plan,
      harness.branch,
      0,
      new AbortController().signal,
    )).rejects.toThrow(TaskBudgetPausedError);

    expect(harness.commits).toHaveLength(0);
    expect(harness.locks.activeLocks().size).toBe(0);
    expect(getTaskState(harness.db, 'core', 'parse')).toMatchObject({ status: 'paused', auditFailures: 3 });
    expect(getUnitState(harness.db, 'core')?.phase).toBe('paused');
    expect(listFindings(harness.db, { unitId: 'core', taskId: 'parse', status: 'open' })).toHaveLength(3);
  });

  it('commits best tree and marks task escalated on escalate policy exhaustion', async () => {
    const harness = createTestHarness({
      maxTaskAuditFailures: 2,
      escalationPolicy: 'escalate',
      dispatch(assignment) {
        if (assignment.role === 'implementer') {
          return { status: 'pass', summary: 'Best effort', findings: [] };
        }
        return {
          status: 'failed',
          summary: 'Remaining discrepancy',
          findings: [{
            id: 'minor-gap',
            message: 'Subtle formatting mismatch',
            paths: ['src/core/parse.ts'],
            obligations: ['ob-parse'],
            severity: 'major',
          }],
        };
      },
    });
    using _db = harness.db;

    const result = await runTask(
      harness.services,
      plan.units[0],
      plan.units[0].tasks[0],
      plan,
      harness.branch,
      0,
      new AbortController().signal,
    );

    expect(result.status).toBe('escalated');
    expect(result.auditFailures).toBe(2);
    expect(result.openFindings).toHaveLength(1);
    expect(harness.commits).toHaveLength(1);
    expect(harness.locks.activeLocks().size).toBe(0);
    expect(getTaskState(harness.db, 'core', 'parse')).toMatchObject({ status: 'escalated', auditFailures: 2 });
    expect(listFindings(harness.db, { unitId: 'core', taskId: 'parse', status: 'open' })).toHaveLength(2);
  });

  it('skips already done tasks and releases locks if an agent throws unexpectedly', async () => {
    const harness = createTestHarness({
      dispatch() {
        throw new Error('Unexpected transport crash');
      },
    });
    using _db = harness.db;

    await expect(runTask(
      harness.services,
      plan.units[0],
      plan.units[0].tasks[0],
      plan,
      harness.branch,
      0,
      new AbortController().signal,
    )).rejects.toThrow('Unexpected transport crash');
    expect(harness.locks.activeLocks().size).toBe(0);

    initTaskState(harness.services.writer, 'core', 'parse', harness.initialRev);
    updateTaskState(harness.services.writer, 'core', 'parse', { status: 'done', result: harness.initialRev });
    const skipped = await runTask(
      harness.services,
      plan.units[0],
      plan.units[0].tasks[0],
      plan,
      harness.branch,
      0,
      new AbortController().signal,
    );
    expect(skipped.status).toBe('done');
    expect(harness.calls).toHaveLength(1);
  });

  it('skips task-audit for single-task units, records pending spillovers, and commits directly', async () => {
    const harness = createTestHarness({
      nextCapture: () => ({
        changed: ['src/core/parse.ts', 'src/core/index.ts'],
        extra: ['src/core/index.ts'],
      }),
      dispatch() {
        return {
          status: 'pass',
          summary: 'Implemented sole task',
          findings: [],
          outOfScopeEdits: [{ path: 'src/core/index.ts', reason: 'Re-export parse' }],
        };
      },
    });
    using _db = harness.db;

    const result = await runTask(
      harness.services,
      singleTaskPlan.units[0],
      singleTaskPlan.units[0].tasks[0],
      singleTaskPlan,
      harness.branch,
      0,
      new AbortController().signal,
    );

    expect(result.status).toBe('done');
    expect(result.auditFailures).toBe(0);
    expect(harness.commits).toHaveLength(1);
    expect(harness.calls.map(c => `${c.role}.${c.job}`)).toEqual(['implementer.task']);
    expect(listSteps(harness.db, { unitId: 'core', taskId: 'parse' }).map(s => s.kind)).toEqual(['implement']);
    expect(listOutOfScopeEdits(harness.db, { unitId: 'core', taskId: 'parse' })).toEqual([
      expect.objectContaining({
        path: 'src/core/index.ts',
        justification: 'Re-export parse',
        auditStatus: 'pending',
      }),
    ]);
    expect(getTaskState(harness.db, 'core', 'parse')?.status).toBe('done');
    expect(harness.locks.activeLocks().size).toBe(0);
  });
});
