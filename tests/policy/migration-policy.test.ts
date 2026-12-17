import { describe, expect, it } from 'vitest';
import { migrationPolicy } from '../../src/policy/index.js';
import type { FrozenPlan, PromotionReceipt, TaskSpec } from '../../src/spec/contracts.js';

const task = (id: string, unitId: string, dependsOn: string[] = []): TaskSpec => ({
  id, unitId, name: id, description: '', sourceFiles: [], symbolNames: [], ownedPaths: [], dependsOn,
  difficulty: 'low', estimatedLines: 1, acceptanceCriteria: [],
});
const plan: FrozenPlan = {
  planHash: 'plan', createdAt: 'now', effectiveParallelWidth: 2, serializationRatio: 0,
  units: [
    { id: 'a', name: 'A', targetPath: 'crates/a', sourceFiles: ['a.c'], dependsOn: [] },
    { id: 'b', name: 'B', targetPath: 'crates/b', sourceFiles: ['b.c'], dependsOn: ['a'] },
    { id: 'c', name: 'C', targetPath: 'crates/c', sourceFiles: ['c.c'], dependsOn: [] },
  ],
  tasks: [task('a', 'a'), task('b', 'b', ['a']), task('c', 'c')],
};
const receipt = (id: string, overrides: Partial<PromotionReceipt> = {}): PromotionReceipt => ({
  version: 1, opId: id, runId: 'run', generation: 0, planHash: 'plan', kind: 'task',
  expectedParentCommit: 'base', resultTreeOid: 'tree', prerequisiteReceipts: [],
  authoredDelta: { added: [], modified: [], deleted: [] }, wiringPaths: [], gateEvidence: [], timestamp: 'now',
  ...overrides,
});

describe('migration policy', () => {
  it('selects workspace and audit repair without stage orchestration', () => {
    const base = { deterministicGatesPassing: true, forceSerial: false, ownershipHandoff: false, waveWidth: 3, clusterCount: 2, dominantGlobalBlocker: false };
    expect(migrationPolicy.repair.selectWorkspace({ ...base, deterministicGatesPassing: false })).toEqual({ strategy: 'serial', forceSerial: true });
    expect(migrationPolicy.repair.selectWorkspace(base)).toEqual({ strategy: 'wave', forceSerial: false });
    expect(migrationPolicy.repair.selectWorkspace({ ...base, ownershipHandoff: true })).toEqual({ strategy: 'batch', forceSerial: true });
    expect(migrationPolicy.repair.selectWorkspace({ ...base, clusterCount: 1 })).toEqual({ strategy: 'batch', forceSerial: false });
    expect(migrationPolicy.repair.selectAudit({ openBlockingFindings: true, needsConfirmation: true })).toBe('confirm');
    expect(migrationPolicy.repair.selectAudit({ openBlockingFindings: false, needsConfirmation: true })).toBe('skip');
    expect(migrationPolicy.repair.mergeHandoff([
      { id: 'oracle:x', severity: 'critical', category: 'oracle', message: 'x', repairPaths: ['a'] },
    ], [{ findingId: 'x', subject: 'x', requiredPaths: ['b', 'a'] }])[0]?.repairPaths).toEqual(['a', 'b']);
    expect(migrationPolicy.repair.disposition({ ok: false, errorKind: 'semantic', output: { apiChangeRequest: {} }, mode: 'audit', isolated: true })).toBe('defer-api');
    expect(migrationPolicy.repair.disposition({ ok: false, errorKind: 'semantic', output: {}, mode: 'bounded' })).toBe('candidate');
    expect(migrationPolicy.repair.auditBurndown({ openFindings: [{ id: 'x', severity: 'critical', category: 'audit', message: 'x' }], previousOpenBlockingCount: 1, previousOpenCriticalCount: 1, consecutiveZeroBurndownRounds: 2 }).stalled).toBe(true);
  });

  it('preserves workspace semantic edits without finding IDs, ignores workspace API requests, and honors injected preservation', () => {
    const semantic = { ok: false, errorKind: 'semantic', output: { resolvedFindingIds: [] } };
    expect(migrationPolicy.repair.preservePartial(semantic, 'workspace')).toBe(true);
    expect(migrationPolicy.repair.preservePartial(semantic, 'audit')).toBe(false);
    expect(migrationPolicy.repair.disposition({ ...semantic, mode: 'workspace' })).toBe('candidate');
    expect(migrationPolicy.repair.disposition({ ...semantic, output: { apiChangeRequest: {} }, mode: 'workspace' })).toBe('ignore-api');
    expect(migrationPolicy.repair.disposition({ ok: true, output: { apiChangeRequest: {} }, mode: 'workspace' })).toBe('ignore-api');
    expect(migrationPolicy.repair.disposition({ ...semantic, mode: 'audit' })).toBe('skip');
    expect(migrationPolicy.repair.disposition({ ...semantic, mode: 'bounded', output: { apiChangeRequest: {} } })).toBe('reject-api');
    expect(migrationPolicy.repair.disposition({ ...semantic, mode: 'workspace', cancelled: true })).toBe('cancelled');
    expect(migrationPolicy.repair.disposition({ ok: false, errorKind: 'transport', output: {}, mode: 'workspace' })).toBe('skip');
    const injected = {
      ...migrationPolicy.repair,
      preservePartial: () => false,
    };
    expect(injected.disposition({ ...semantic, mode: 'workspace' })).toBe('skip');
  });

  it('chooses unit transitions and resume work independently of the stage', () => {
    expect(migrationPolicy.unit.resolveMode('wide-unit', 'stateful-unit-branch')).toBe('stateful-unit-branch');
    expect(migrationPolicy.unit.transitions({ mode: 'wide-unit', tasks: plan.tasks, completedTasks: new Set(['a']), spineDone: false, integrateDone: false })).toEqual(['spine', 'leaves', 'integrate', 'certify']);
    expect(migrationPolicy.unit.transitions({ mode: 'stateful-unit-branch', tasks: [task('a', 'a')], completedTasks: new Set(['a']), spineDone: false, integrateDone: false })).toEqual(['certify']);
    expect(migrationPolicy.unit.resume({ liveTip: 'new', forkCommit: 'old', completedTaskCount: 0, spineDone: false, integrateDone: false })).toBe('rebase-and-health');
    expect(migrationPolicy.unit.resume({ liveTip: 'same', forkCommit: 'same', completedTaskCount: 1, spineDone: false, integrateDone: false })).toBe('health');
    expect(migrationPolicy.unit.skipWideIntegration({ zeroSpine: true, raceNotes: [], hasModuleSync: true, languageId: 'rust' })).toBe(true);
    expect(migrationPolicy.unit.skipWideIntegration({ zeroSpine: true, raceNotes: [], hasModuleSync: true, languageId: 'typescript' })).toBe(false);
  });

  it('invalidates semantic dependents and later writers but preserves unrelated units', () => {
    const receipts = [
      { commitOid: 'a', receipt: receipt('a', { taskId: 'a', unitId: 'a', authoredDelta: { added: [], modified: ['shared'], deleted: [] } }) },
      { commitOid: 'c', receipt: receipt('c', { taskId: 'c', unitId: 'c', authoredDelta: { added: [], modified: ['shared'], deleted: [] } }) },
    ];
    const result = migrationPolicy.retry.invalidation(plan, 'a', receipts);
    expect([...result.tasks].sort()).toEqual(['a', 'b', 'c']);
    expect([...result.units].sort()).toEqual(['a', 'b', 'c']);
    expect(result.firstBadIndex).toBe(0);
    expect(() => migrationPolicy.retry.invalidation(plan, 'missing', [])).toThrow('matches neither a task nor a unit');
  });

  it('checks retry preimages and reuses only replayable receipts', () => {
    const entries = new Map([['existing', { oid: 'old', mode: '100644' }]]);
    expect(migrationPolicy.retry.preimageConflict(entries, [{ path: 'existing', status: 'A', oldMode: '000000', newMode: '100644', oldOid: '', newOid: 'new' }])).toEqual({ path: 'existing', kind: 'conflict' });
    expect(migrationPolicy.retry.preimageConflict(entries, [{ path: 'existing', status: 'M', oldMode: '100644', newMode: '100644', oldOid: 'wrong', newOid: 'new' }])).toEqual({ path: 'existing', kind: 'mismatch' });
    migrationPolicy.retry.applyDiffs(entries, [{ path: 'existing', status: 'M', oldMode: '100644', newMode: '100644', oldOid: 'old', newOid: 'new' }]);
    expect(entries.get('existing')?.oid).toBe('new');
    expect(migrationPolicy.retry.replayableReceipt(receipt('x', { kind: 'repair' }))).toBe(true);
    expect(migrationPolicy.retry.replayableReceipt(receipt('x', { kind: 'stage' }))).toBe(false);
  });
});
