import { randomUUID } from 'node:crypto';
import { mkdir, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Script } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyUnitExecutionMode, projectUnitExecutionModes } from '../../src/analysis/dag-scheduler.js';
import { convergenceGatePredicate } from '../../src/observability/convergence/projection.js';
import { gateBelongsToStage, inferGateStage } from '../../src/observability/gate-attribution.js';
import { computeTaskGraphLayout, computeUnitGraphLayout } from '../../src/observability/graph-layout.js';
import { clearAgentMetaCache, loadEntityInspection, readAgentMetaById } from '../../src/observability/node-inspector.js';
import { ReportGenerator } from '../../src/observability/report.js';
import { projectRunState } from '../../src/observability/run-state-projector.js';
import { createWaitingSnapshot } from '../../src/observability/visualizer-server.js';
import { renderMigrationVisualizerHtml } from '../../src/observability/visualizer-html.js';
import { formatCostUsd } from '../../src/observability/node-inspector.js';
import { escapeHtml, formatCompactDuration, formatDuration, truncateText } from '../../src/observability/visualizer-ui/svg.js';
import { ProgressReporter, type Stage4ProgressView, type TaskProgressEntry } from '../../src/observability/progress.js';
import { computeObligationClosure, ObligationLedger, openAuditDebtUnits } from '../../src/verification/obligation-ledger.js';
import type { UnitCertificate } from '../../src/spec/contracts.js';
import { RunLedger } from '../../src/workspace/run-ledger.js';
import { readJson, writeJson } from '../../src/util/fs.js';
import { loadSnapshotFromPlanFile } from '../../src/observability/visualizer-server.js';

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

  it('persists and projects the public wideUnit option in reporter, plan and state snapshots', async () => {
    const dir = await temp();
    const wideUnit = { minParallelWidth: 4, minEstimatedLines: 8_000 };
    const reporter = new ProgressReporter({ projectName: 'p', runId: 'r', wideUnit });
    expect(reporter.getSnapshot().wideUnit).toEqual(wideUnit);
    expect(reporter.getSnapshot().wideUnitThresholds).toEqual(wideUnit);
    await reporter.writeJsonSnapshot(dir);
    expect((await readJson<{ wideUnit: typeof wideUnit }>(join(dir, 'progress.json'))).wideUnit).toEqual(wideUnit);
    expect((await projectRunState(dir))?.wideUnitThresholds).toEqual(wideUnit);
    expect((await projectRunState(dir))?.wideUnit).toEqual(wideUnit);
    expect((await projectRunState(dir, { wideUnit: { minParallelWidth: 5 } }))?.wideUnitThresholds).toEqual({ minParallelWidth: 5 });
    await writeJson(join(dir, 'plan.json'), { units: [], tasks: [] });
    expect((await loadSnapshotFromPlanFile(join(dir, 'plan.json'), 'p', { wideUnit }))?.wideUnitThresholds).toEqual(wideUnit);
    expect((await loadSnapshotFromPlanFile(join(dir, 'plan.json'), 'p', { wideUnit }))?.wideUnit).toEqual(wideUnit);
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

  it('invalidates parsed agent metadata when an atomic replacement keeps the same mtime', async () => {
    clearAgentMetaCache();
    const dir = await temp();
    const path = join(dir, 'audit.meta.json');
    const timestamp = new Date('2026-12-14T10:00:00.000Z');
    const meta = { id: 'audit', stage: 5, role: 'auditor', model: 'm', attempt: 1, status: 'running', startedAt: timestamp.toISOString() };
    await writeJson(path, meta);
    await utimes(path, timestamp, timestamp);
    expect((await readAgentMetaById(dir, 'audit'))?.meta.status).toBe('running');
    await writeJson(path, { ...meta, status: 'ok' });
    await utimes(path, timestamp, timestamp);
    expect((await readAgentMetaById(dir, 'audit'))?.meta.status).toBe('ok');
  });

  it('attributes legacy and prefixed gates identically in JS, SQL, projector and inspector', async () => {
    const dir = await temp();
    const ledger = new RunLedger(join(dir, 'run.db'));
    const gates = [
      { id: 'workspace:build', scopeKind: 'workspace', scopeId: 'workspace', gateName: 'build', stage: 4 },
      { id: 'stage5:historical', scopeKind: 'stage', scopeId: 'stage4', gateName: 'stage4-test', stage: 5 },
      { id: 'stage4:explicit', scopeKind: 'stage', scopeId: 'verified', gateName: 'verified-build', stage: 4 },
      { id: 'legacy', scopeKind: 'stage', scopeId: 'stage4', gateName: 'test', stage: 5 },
      { id: 'legacy-final', scopeKind: 'stage', scopeId: 'final-extra', gateName: 'audit', stage: 5 },
      { id: 'legacy-stage2', scopeKind: 'stage', scopeId: 'stage2', gateName: 'build', stage: 2 },
      { id: 'stage4:legacy', scopeKind: 'stage', scopeId: 'stage4:legacy', gateName: 'build', stage: 4 },
      { id: 'stage2:legacy', scopeKind: 'stage', scopeId: 'stage2:legacy', gateName: 'build', stage: 2 },
      { id: 'legacy-scope4', scopeKind: 'stage', scopeId: 'stage4:legacy', gateName: 'build', stage: 4 },
      { id: 'legacy-scope2', scopeKind: 'stage', scopeId: 'stage2:legacy', gateName: 'build', stage: 2 },
    ];
    try {
      ledger.initRun({ runId: 'attribution', planHash: 'p', activeCommit: 'c', status: 'running' });
      for (const gate of gates) ledger.recordGateResult(0, { ...gate, treeOid: 't', passed: false, findings: [], durationMs: 10 });
    } finally { ledger.close(); }
    const db = new DatabaseSync(join(dir, 'run.db'), { readOnly: true });
    try {
      for (const stage of [4, 5] as const) {
        const sql = db.prepare(`SELECT id FROM gate_results WHERE ${convergenceGatePredicate(stage)} ORDER BY id`).all() as { id: string }[];
        expect(sql.map((r) => r.id)).toEqual(gates.filter((g) => g.stage === stage).map((g) => g.id).sort((a, b) => a.localeCompare(b)));
      }
    } finally { db.close(); }
    for (const gate of gates) {
      expect(inferGateStage(gate)).toBe(gate.stage);
      expect(gateBelongsToStage(gate, gate.stage)).toBe(true);
    }
    const snapshot = await projectRunState(dir);
    expect(snapshot?.stages?.find((s) => s.stage === 2)?.gateMs).toBe(30);
    expect(snapshot?.stages?.find((s) => s.stage === 4)?.gateMs).toBe(40);
    expect(snapshot?.stages?.find((s) => s.stage === 5)?.gateMs).toBe(30);
    const stage4 = await loadEntityInspection(dir, 'stage', '4');
    const stage5 = await loadEntityInspection(dir, 'stage', '5');
    expect(stage4.gates.map((g) => g.id ?? '').sort((a, b) => a.localeCompare(b))).toEqual(gates.filter((g) => g.stage === 4).map((g) => g.id).sort((a, b) => a.localeCompare(b)));
    expect(stage5.gates.map((g) => g.id ?? '').sort((a, b) => a.localeCompare(b))).toEqual(gates.filter((g) => g.stage === 5).map((g) => g.id).sort((a, b) => a.localeCompare(b)));
  });

  it('does not close integration from unit gates when leaves are incomplete, and agrees with the inspector', async () => {
    const dir = await temp();
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), {
      units: [{ id: 'u', name: 'Unit', targetPath: 'u', dependsOn: [] }],
      tasks: ['a', 'b'].map((id) => ({ id, unitId: 'u', name: id, dependsOn: [], estimatedLines: 100 })),
    });
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({ runId: 'lc', planHash: 'p', activeCommit: 'c', status: 'running', generation: 1 });
      ledger.upsertUnit(1, { unitId: 'u', targetPath: 'u', status: 'in-progress' });
      ledger.upsertTask(1, { taskId: 'a', unitId: 'u', ownedPaths: [], dependsOn: [], status: 'pending', wipCompleted: true });
      ledger.upsertTask(1, { taskId: 'b', unitId: 'u', ownedPaths: [], dependsOn: [], status: 'pending' });
      ledger.recordGateResult(1, { id: 'unit-gate', scopeKind: 'unit', scopeId: 'u', gateName: 'unit-build', treeOid: 't', passed: true, findings: [] });
      ledger.startSpan({ generation: 0, stage: 3, kind: 'integrate', taskId: 'integrate:u', unitId: 'u' });
    } finally { ledger.close(); }
    expect((await projectRunState(dir))?.lifecycleTasks?.['integrate:u']).toBeUndefined();
    expect((await loadEntityInspection(dir, 'task', 'integrate:u')).status).toBe('pending');
    const second = new RunLedger(join(dir, 'run.db'));
    try { second.markTaskWipCompleted(1, 'b', 'u', true); } finally { second.close(); }
    expect((await projectRunState(dir))?.lifecycleTasks?.['integrate:u']).toBe('integrated');
    expect((await loadEntityInspection(dir, 'task', 'integrate:u')).status).toBe('integrated');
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
      for (const input of [{ obligationLedger: obligations }, {}]) {
        const report = await new ReportGenerator().generate({ projectName: 'p', ledger, finalTreeOid: 'final', ...input });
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
    expect(openAuditDebtUnits([cert], retired, 'final')).toEqual([]);
    expect(openAuditDebtUnits([cert], ledger.list(), 'final')).toEqual(['u']);
    expect(computeObligationClosure(retired, 'final', new Map([['u', 'wrong']])).closed).toBe(false);
  });

  it('renders the same escaped convergence panel in static HTML and the offline browser script', async () => {
    const view: Stage4ProgressView = {
      status: 'verifying', currentRound: 1, maxRounds: 5, totalCostUsd: 1, totalDurationMs: 1000, elapsedMs: 1000,
      updatedAt: '2026-12-14T10:00:00.000Z', latestGates: [{ gateName: '<gate>', scopeId: 'oracle', passed: false, findingCount: 1,
        findings: [{ id: 'f', severity: 'error', category: 'x', message: '<script>bad</script>' }], treeOid: '12345678', createdAt: '2026-12-14T10:00:00.000Z' }],
      rounds: [{ round: 1, scopeId: 'oracle', treeOid: '12345678', startedAt: '2026-12-14T10:00:00.000Z', passed: false, findingCount: 1, gates: [], verifyDurationMs: 1000 }],
      activeInvocations: [], openObligations: { total: 1, byUnit: [{ unitId: 'u', count: 1, byKind: { 'audit-debt': 1 } }],
        byKind: { 'audit-debt': 1 }, items: [{ id: 'x', kind: 'audit-debt', unitId: 'u', subject: '<subject>' }] },
    };
    const html = await renderMigrationVisualizerHtml({ ...createWaitingSnapshot(), currentStage: 4, stage4: view });
    const staticPanel = html.match(/id="stage4-panel"[^>]*>\s*([\s\S]*?)\s*<\/section>/)?.[1];
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
    const names = ['shortStage4GateLabel', 'getStage4StatusPresentation', 'renderStage4GateCardHtml', 'renderStage4FamilyChipsHtml',
      'renderStage4WavePillHtml', 'renderStage4WorkerDurationHtml', 'normalizeActiveInvocationsAsWave', 'renderStage4FanoutPanelHtml',
      'renderStage4ActiveBannerHtml', 'renderStage4WaveDetailsRowHtml', 'renderStage5WorkPackageRowHtml', 'renderStage4PanelContentHtml',
      'formatStage4RoundPillLabel'];
    const sources = names.map((name) => script.match(new RegExp(`function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}`))?.[0]).join('\n');
    const config = JSON.parse(html.match(/<script id="aamf-config" type="application\/json">([\s\S]*?)<\/script>/)?.[1] ?? '{}') as Record<string, unknown>;
    const browser = new Script(`${sources}\nrenderStage4PanelContentHtml(view, 4);`).runInNewContext({
      view, escapeHtml, formatDuration, formatCompactDuration, formatCostUsd, truncateText,
      STAGE4_STATUS_META: config['stage4StatusMeta'], STAGE4_WAVE_OUTCOME_META: config['stage4WaveOutcomeMeta'], STAGE4_GATE_LABELS: config['stage4GateLabels'],
    }) as string;
    expect(staticPanel).toBe(browser);
    expect(browser).toContain('&lt;script&gt;bad&lt;/script&gt;');
    expect(browser).toContain('data-details-key="s4-open-obligations"');
  });
});
