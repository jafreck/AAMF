import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyUnitExecutionMode, projectUnitExecutionModes } from '../../src/analysis/index.js';
import { computeTaskGraphLayout, computeUnitGraphLayout } from '../../src/observability/graph-layout.js';
import { ReportGenerator } from '../../src/observability/report.js';
import { createWaitingSnapshot } from '../../src/observability/visualizer-server.js';
import { renderMigrationVisualizerHtml } from '../../src/observability/visualizer-html.js';
import type { TaskProgressEntry } from '../../src/observability/progress-types.js';
import { computeObligationClosure, evaluateAuditDebt, ObligationLedger } from '../../src/verification/obligation-ledger.js';
import type { UnitCertificate } from '../../src/spec/contracts.js';
import { RunLedger } from '../../src/workspace/run-ledger.js';

const scratch = join(process.cwd(), 'tmp', 'observability-tests', 'audit-projections');
const dirs: string[] = [];
async function temp(): Promise<string> {
  const dir = join(scratch, randomUUID().slice(0, 8));
  await mkdir(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('audit observability projections', () => {
  it('shares configured mode, width and disjoint zero-spine ownership with the scheduler', async () => {
    const tasks = (owned: string[]): TaskProgressEntry[] => ['a', 'b', 'c'].map((id, i) => ({
      taskId: id, unitId: 'u', name: id, dependsOn: [], estimatedLines: 1000, ownedPaths: [owned[i]!], status: 'pending',
    }));
    const units = [{ unitId: 'u', name: 'Unit', dependsOn: [], status: 'pending' as const, totalTasks: 3, completedTasks: 0 }];
    const base = createWaitingSnapshot();
    const disjoint = tasks(['u/a.rs', 'u/b.rs', 'u/c.rs']);
    const toScheduler = (entries: readonly TaskProgressEntry[]) => entries.map((t) => ({ ...t, id: t.taskId }));
    const thresholds = { minParallelWidth: 3, minEstimatedLines: 10_000, zeroSpineMinEstimatedLines: 3_000 };
    expect(projectUnitExecutionModes(toScheduler(disjoint), ['u'], thresholds).get('u')).toEqual(classifyUnitExecutionMode(toScheduler(disjoint), thresholds));
    const layout = await computeUnitGraphLayout({ ...base, units, tasks: disjoint, wideUnitThresholds: thresholds });
    expect(layout.nodes[0]).toMatchObject({ executionMode: 'wide-unit', maxParallelWidth: 3, zeroSpine: true });
    const taskLayout = await computeTaskGraphLayout({ ...base, units, tasks: disjoint, wideUnitThresholds: thresholds });
    expect(taskLayout.nodes.find((n) => n.taskId === 'spine:u')).toMatchObject({ state: 'integrated', name: 'No LLM Spine' });
    expect(projectUnitExecutionModes(toScheduler(tasks(['u', 'u/b.rs', 'u/c.rs'])), ['u'], thresholds).get('u')?.mode).toBe('stateful-unit-branch');
    expect(projectUnitExecutionModes(toScheduler(disjoint), ['u'], { ...thresholds, minParallelWidth: 4 }).get('u')?.mode).toBe('stateful-unit-branch');
    expect(projectUnitExecutionModes(toScheduler(disjoint), ['u'], { ...thresholds, minEstimatedLines: 3_000 }).get('u')?.mode).toBe('wide-unit');
  });

  it('renders spine and integration only when the configured scheduler width and size qualify', async () => {
    const tasks = ['a', 'b', 'c'].map((id) => ({
      taskId: id, unitId: 'u', name: id, dependsOn: [], estimatedLines: 4000, ownedPaths: [`u/${id}.rs`], status: 'pending' as const,
    }));
    const units = [{ unitId: 'u', name: 'Unit', dependsOn: [], status: 'pending' as const, totalTasks: 3, completedTasks: 0 }];
    const base = { ...createWaitingSnapshot(), units, tasks };
    const defaultLayout = await computeTaskGraphLayout(base);
    expect(defaultLayout.nodes.map((n) => n.taskId)).toEqual(expect.arrayContaining(['spine:u', 'integrate:u']));
    const strict = await computeTaskGraphLayout({ ...base, wideUnitThresholds: { minParallelWidth: 5, minEstimatedLines: 15_000 } });
    expect(strict.nodes.map((n) => n.taskId).sort((a, b) => a.localeCompare(b))).toEqual(['a', 'b', 'c']);
    const html = await renderMigrationVisualizerHtml({ ...base, wideUnit: { minParallelWidth: 5, minEstimatedLines: 15_000 } });
    expect(html).not.toContain('data-node-id="spine:u"');
    expect(html).not.toContain('data-node-id="integrate:u"');
  });

  it('keeps wrong-tree discharged evidence open in reports and the shared ledger closure', async () => {
    const dir = await temp();
    const ledger = new RunLedger(join(dir, 'run.db'));
    const obligations = new ObligationLedger();
    obligations.seed([{ id: 'source', kind: 'source-file', subject: 'source.c' }]);
    obligations.discharge('source', 'wrong');
    try {
      ledger.initRun({ runId: 'ob', planHash: 'p', activeCommit: 'c', status: 'completed' });
      ledger.upsertObligation(0, obligations.get('source')!);
      {
        const report = await new ReportGenerator().generate({ projectName: 'p', ledger, finalTreeOid: 'final', verificationProfileId: 'v1' });
        expect(report.report.obligations.closure).toMatchObject({ closed: false, mismatchedTreeIds: ['source'] });
      }
      expect(computeObligationClosure(obligations.list())).toEqual(obligations.assertClosed());
      expect(obligations.assertClosed().closed).toBe(true);
      expect(obligations.assertClosed('final').closed).toBe(false);
      expect(computeObligationClosure(obligations.list(), 'final', new Map([['u', 'current']]), new Map([['wrong', 'u']])).closed).toBe(true);
      expect(computeObligationClosure(obligations.list(), 'final', new Map(), new Map([['wrong', 'u']])).closed).toBe(false);
    } finally { ledger.close(); }
  });

  it('retires task-deferred audit debt at its unit certificate without reopening it on a different final tree', () => {
    const cert: UnitCertificate = {
      unitId: 'u', generation: 1, planHash: 'p', treeOid: 'certificate', commitOid: 'commit', status: 'certified',
      unitVersion: 1, dependencyVersions: {}, evidenceClass: 'unit-tests-only', prerequisiteContracts: {}, checks: [], certifiedAt: 'now',
    };
    const ledger = new ObligationLedger();
    ledger.seed([
      { id: 'audit-debt:u:task:t:f', kind: 'audit-debt', subject: 'deferred', unitId: 'u', ownerTaskId: 't' },
      { id: 'audit-debt:u:genuine', kind: 'audit-debt', subject: 'genuine', unitId: 'u' },
    ]);
    ledger.discharge('audit-debt:u:task:t:f', 'certificate');
    ledger.discharge('audit-debt:u:genuine', 'certificate');
    const retired = ledger.list().filter((r) => r.id.includes(':task:'));
    expect(computeObligationClosure(retired, 'final', [cert]).closed).toBe(true);
    expect(ledger.assertClosed('final', [cert]).mismatchedTreeIds).toEqual(['audit-debt:u:genuine']);
    expect(evaluateAuditDebt([cert], retired, 'final').openAuditDebtUnits).toEqual([]);
    expect(evaluateAuditDebt([cert], ledger.list(), 'final')).toEqual({
      openAuditDebtUnits: ['u'], settledAuditDebtIds: ['audit-debt:u:task:t:f'],
    });
    expect(computeObligationClosure(retired, 'final', new Map([['u', 'wrong']])).closed).toBe(false);
  });
});
