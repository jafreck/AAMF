import { describe, expect, it } from 'vitest';
import {
  AUTO_EXPAND_TASK_LIMIT,
  buildGraphModel,
  createContainerExpansionState,
  defaultExpandedContainers,
  defaultExpandedUnits,
  expandableContainerIds,
  expandableUnitIds,
  FINALIZATION_NODE_ID,
  ORACLE_NODE_ID,
  oracleSuiteNodeId,
  reconcileContainerExpansion,
  SETUP_NODE_ID,
  stageStepNodeId,
  taskNodeId,
  unitNodeId,
} from '../../../src/observability/client/graph-model.ts';
import { layoutGraph, orthogonalPath } from '../../../src/observability/client/layout.ts';
import {
  buildArchitectureModel,
  buildCoverageModel,
  disambiguateCommunityLabels,
} from '../../../src/observability/client/lore-model.ts';
import type { DashboardLoreGraph } from '../../../src/contracts.ts';
import type {
  DashboardFinalization,
  DashboardOracleStage,
  DashboardSetup,
  DashboardStageStep,
  DashboardTask,
  DashboardUnit,
} from '../../../src/observability/model.ts';

function makeUnit(overrides: Partial<DashboardUnit> & { readonly id: string }): DashboardUnit {
  return {
    root: `crates/${overrides.id}`,
    packageName: overrides.id,
    contract: '',
    sources: [],
    sourceLines: 0,
    jitPending: false,
    status: 'done',
    dependsOn: [],
    baseCommit: null,
    branchCommit: null,
    mergedCommit: null,
    needsReverify: false,
    repairAttempts: 0,
    reviewRounds: 0,
    taskTotal: 0,
    taskDone: 0,
    attemptCount: 0,
    cost: 0,
    ...overrides,
  };
}

function makeTask(overrides: Partial<DashboardTask> & { readonly id: string; readonly unitId: string }): DashboardTask {
  return {
    description: `Implement ${overrides.id}`,
    sources: ['src/lib.rs'],
    paths: ['src/lib.rs'],
    status: 'done',
    dependsOn: [],
    baseCommit: null,
    commitSha: null,
    attempts: 1,
    ...overrides,
  };
}

function makeStep(overrides: Partial<DashboardStageStep> & { readonly id: string; readonly stage: 'setup' | 'oracle' | 'finalization' }): DashboardStageStep {
  return {
    kind: 'check',
    label: overrides.id,
    meta: '',
    status: 'done',
    attemptId: null,
    trigger: null,
    checks: [],
    findings: [],
    summary: null,
    diagnostics: null,
    commit: null,
    durationMs: null,
    cost: 0,
    ...overrides,
  };
}

function makeSetup(overrides: Partial<DashboardSetup> = {}): DashboardSetup {
  return {
    status: 'done',
    doneCount: 3,
    totalCount: 3,
    repairCount: 0,
    cost: 0,
    steps: [
      makeStep({ id: 'setup:init', stage: 'setup', kind: 'checkpoint', label: 'Init' }),
      makeStep({ id: 'setup:plan', stage: 'setup', kind: 'plan', label: 'Plan' }),
      makeStep({ id: 'setup:scaffold', stage: 'setup', kind: 'scaffold', label: 'Scaffold' }),
    ],
    attemptIds: [],
    ...overrides,
  };
}

function makeFinalization(overrides: Partial<DashboardFinalization> = {}): DashboardFinalization {
  return {
    status: 'verifying',
    oracleConfigured: true,
    reviewConfigured: true,
    oracleStatus: 'failed',
    latestChecks: [],
    repairCount: 1,
    reviewCount: 0,
    cost: 0,
    checkpointCommit: null,
    steps: [
      makeStep({ id: 'fin:check:1', stage: 'finalization', kind: 'check', label: 'Checks #1', status: 'done' }),
      makeStep({ id: 'fin:oracle:1', stage: 'finalization', kind: 'oracle', label: 'Oracle #1', status: 'failed' }),
      makeStep({ id: 'fin:repair:1', stage: 'finalization', kind: 'repair', label: 'Repair #1', status: 'running', trigger: 'oracle' }),
    ],
    attemptIds: [1, 2],
    ...overrides,
  };
}

describe('observability graph model', () => {
  it('auto-expands all units with tasks for small runs and only active units for large runs', () => {
    const smallUnits = [
      makeUnit({ id: 'money', status: 'done', taskTotal: 1 }),
      makeUnit({ id: 'empty', status: 'pending', taskTotal: 0 }),
    ];
    const smallTasks = [makeTask({ id: 'money-core', unitId: 'money' })];

    expect([...defaultExpandedUnits({ units: smallUnits, tasks: smallTasks })]).toEqual(['money']);
    expect(expandableUnitIds({ units: smallUnits, tasks: smallTasks })).toEqual(['money']);

    const largeUnits = [
      makeUnit({ id: 'done-unit', status: 'done', taskTotal: AUTO_EXPAND_TASK_LIMIT }),
      makeUnit({ id: 'active-unit', status: 'running', taskTotal: 2 }),
      makeUnit({ id: 'pending-unit', status: 'pending', taskTotal: 1 }),
    ];
    const largeTasks = [
      ...Array.from({ length: AUTO_EXPAND_TASK_LIMIT }, (_, i) => makeTask({ id: `d-${i}`, unitId: 'done-unit' })),
      makeTask({ id: 'a-1', unitId: 'active-unit', status: 'running' }),
      makeTask({ id: 'p-1', unitId: 'pending-unit', status: 'pending' }),
    ];

    expect([...defaultExpandedUnits({ units: largeUnits, tasks: largeTasks })]).toEqual(['active-unit']);
  });

  it('classifies unit, intra-unit task, and cross-unit task edges cleanly', () => {
    const units = [
      makeUnit({ id: 'money', taskTotal: 2 }),
      makeUnit({ id: 'invoice', dependsOn: ['money'], taskTotal: 2 }),
    ];
    const tasks = [
      makeTask({ id: 'money-types', unitId: 'money' }),
      makeTask({ id: 'money-ops', unitId: 'money', dependsOn: ['money-types'] }),
      makeTask({ id: 'invoice-core', unitId: 'invoice', dependsOn: ['money-ops'] }),
      makeTask({ id: 'invoice-cli', unitId: 'invoice', dependsOn: ['invoice-core'] }),
    ];

    const expanded = buildGraphModel({ units, tasks }, new Set(['money', 'invoice']), new Set(), '');
    expect(expanded.unitEdges).toEqual([
      { id: 'unit:money->invoice', source: unitNodeId('money'), target: unitNodeId('invoice') },
    ]);
    expect(expanded.entries.flatMap(entry => entry.intraTaskEdges)).toEqual([
      { id: 'task:money-types->money-ops', source: taskNodeId('money-types'), target: taskNodeId('money-ops') },
      { id: 'task:invoice-core->invoice-cli', source: taskNodeId('invoice-core'), target: taskNodeId('invoice-cli') },
    ]);
    expect(expanded.crossTaskEdges).toEqual([
      { id: 'task:money-ops->invoice-core', source: taskNodeId('money-ops'), target: taskNodeId('invoice-core') },
    ]);

    const collapsed = buildGraphModel({ units, tasks }, new Set(), new Set(), '');
    expect(collapsed.entries.every(entry => !entry.expanded && entry.toggleable)).toBe(true);
    expect(collapsed.entries.flatMap(entry => entry.intraTaskEdges)).toEqual([]);
    expect(collapsed.crossTaskEdges).toEqual([]);
  });

  it('filters by statusFilter while highlighting search matches without filtering out graph nodes', () => {
    const units = [
      makeUnit({ id: 'invoice', status: 'failed', taskTotal: 2 }),
      makeUnit({ id: 'money', status: 'done', taskTotal: 1 }),
    ];
    const tasks = [
      makeTask({ id: 'invoice-core', unitId: 'invoice', status: 'done' }),
      makeTask({ id: 'invoice-cli', unitId: 'invoice', status: 'failed' }),
      makeTask({ id: 'money-types', unitId: 'money', status: 'done' }),
    ];

    const failedOnly = buildGraphModel({ units, tasks }, new Set(['invoice', 'money']), new Set(['failed']), '');
    expect(failedOnly.entries).toHaveLength(1);
    expect(failedOnly.entries[0]?.unit.id).toBe('invoice');
    expect(failedOnly.entries[0]?.tasks.map(t => t.id)).toEqual(['invoice-cli']);
    expect(failedOnly.entries[0]?.toggleable).toBe(true);
    expect(failedOnly.searchActive).toBe(false);
    expect(failedOnly.matchCount).toBe(0);

    const baselineCollapsed = buildGraphModel({ units, tasks }, new Set(), new Set(), '');
    const searchTaskCollapsed = buildGraphModel({ units, tasks }, new Set(), new Set(), 'invoice-cli');
    expect(searchTaskCollapsed.entries.map(e => e.unit.id)).toEqual(['invoice', 'money']);
    expect(searchTaskCollapsed.entries[0]?.expanded).toBe(false);
    expect(searchTaskCollapsed.entries[0]?.toggleable).toBe(true);
    expect(searchTaskCollapsed.searchActive).toBe(true);
    expect([...searchTaskCollapsed.matchedNodeIds]).toEqual([taskNodeId('invoice-cli')]);
    expect(searchTaskCollapsed.ancestorMatchCounts.get(unitNodeId('invoice'))).toBe(1);
    expect(searchTaskCollapsed.ancestorMatchCounts.has(unitNodeId('money'))).toBe(false);
    expect(searchTaskCollapsed.matchCount).toBe(1);
    expect(searchTaskCollapsed.topologyKey).toBe(baselineCollapsed.topologyKey);
    expect(searchTaskCollapsed.fitKey).toBe(baselineCollapsed.fitKey);
  });

  it('collapses a matching unit with no status-matching tasks instead of rendering an empty container', () => {
    const units = [makeUnit({ id: 'invoice', status: 'failed', taskTotal: 1 })];
    const tasks = [makeTask({ id: 'invoice-core', unitId: 'invoice', status: 'done' })];

    const model = buildGraphModel({ units, tasks }, new Set(['invoice']), new Set(['failed']), '');
    expect(model.entries).toHaveLength(1);
    expect(model.entries[0]?.expanded).toBe(false);
    expect(model.entries[0]?.tasks).toEqual([]);
    expect(model.entries[0]?.toggleable).toBe(false);
  });

  it('connects Setup to root units and sink units to a growing Finalization container on one unified graph', () => {
    const units = [
      makeUnit({ id: 'money', status: 'done', taskTotal: 1 }),
      makeUnit({ id: 'tax', status: 'done', dependsOn: ['money'], taskTotal: 1 }),
      makeUnit({ id: 'invoice', status: 'done', dependsOn: ['money'], taskTotal: 1 }),
    ];
    const tasks = [
      makeTask({ id: 'money-a', unitId: 'money' }),
      makeTask({ id: 'tax-a', unitId: 'tax' }),
      makeTask({ id: 'invoice-a', unitId: 'invoice' }),
    ];
    const setup = makeSetup();
    const finalization = makeFinalization();
    const snapshot = { units, tasks, setup, finalization };

    expect(expandableContainerIds(snapshot)).toEqual([
      SETUP_NODE_ID,
      'money',
      'tax',
      'invoice',
      FINALIZATION_NODE_ID,
    ]);
    const defaults = defaultExpandedContainers(snapshot);
    expect(defaults.has(SETUP_NODE_ID)).toBe(false);
    expect(defaults.has(FINALIZATION_NODE_ID)).toBe(true);

    const model = buildGraphModel(snapshot, defaults, new Set(), '');
    expect(model.setupEntry?.expanded).toBe(false);
    expect(model.finalizationEntry?.expanded).toBe(true);
    expect(model.finalizationEntry?.intraStepEdges).toEqual([
      { id: 'finalization:fin:check:1->fin:oracle:1', source: stageStepNodeId('fin:check:1'), target: stageStepNodeId('fin:oracle:1') },
      { id: 'finalization:fin:oracle:1->fin:repair:1', source: stageStepNodeId('fin:oracle:1'), target: stageStepNodeId('fin:repair:1') },
    ]);
    expect(model.stageEdges).toEqual([
      { id: 'stage:setup->money', source: SETUP_NODE_ID, target: unitNodeId('money') },
      { id: 'stage:tax->finalization', source: unitNodeId('tax'), target: FINALIZATION_NODE_ID },
      { id: 'stage:invoice->finalization', source: unitNodeId('invoice'), target: FINALIZATION_NODE_ID },
    ]);

    const failedOnly = buildGraphModel(snapshot, new Set(), new Set(['failed']), '');
    expect(failedOnly.setupEntry).toBeNull();
    expect(failedOnly.entries).toEqual([]);
    expect(failedOnly.finalizationEntry?.expanded).toBe(true);
    expect(failedOnly.finalizationEntry?.toggleable).toBe(false);
    expect(failedOnly.finalizationEntry?.steps.map(s => s.label)).toEqual(['Oracle #1']);

    const oracleSearch = buildGraphModel(snapshot, new Set(), new Set(), 'oracle');
    expect(oracleSearch.setupEntry?.id).toBe(SETUP_NODE_ID);
    expect(oracleSearch.entries.map(e => e.unit.id)).toEqual(['money', 'tax', 'invoice']);
    expect(oracleSearch.finalizationEntry?.expanded).toBe(false);
    expect(oracleSearch.matchedNodeIds).toEqual(new Set([
      stageStepNodeId('fin:oracle:1'),
      stageStepNodeId('fin:repair:1'),
    ]));
    expect(oracleSearch.ancestorMatchCounts.get(FINALIZATION_NODE_ID)).toBe(2);
    expect(oracleSearch.matchCount).toBe(2);

    const multiRoundFin = makeFinalization({
      steps: [
        makeStep({ id: 'fin:check:1', stage: 'finalization', kind: 'check', label: 'Checks #1', status: 'done' }),
        makeStep({ id: 'fin:oracle:1', stage: 'finalization', kind: 'oracle', label: 'Oracle #1', status: 'failed' }),
        makeStep({ id: 'fin:repair:1', stage: 'finalization', kind: 'repair', label: 'Repair #1', status: 'failed', trigger: 'oracle' }),
        makeStep({ id: 'fin:check:2', stage: 'finalization', kind: 'check', label: 'Checks #2', status: 'done' }),
        makeStep({ id: 'fin:review:1', stage: 'finalization', kind: 'review', label: 'Review #1', status: 'failed' }),
      ],
    });
    const nonAdjacentFailed = buildGraphModel(
      { units, tasks, setup, finalization: multiRoundFin },
      new Set(),
      new Set(['failed']),
      '',
    );
    expect(nonAdjacentFailed.finalizationEntry?.steps.map(s => s.id)).toEqual([
      'fin:oracle:1',
      'fin:repair:1',
      'fin:review:1',
    ]);
    expect(nonAdjacentFailed.finalizationEntry?.intraStepEdges).toEqual([
      {
        id: 'finalization:fin:oracle:1->fin:repair:1',
        source: stageStepNodeId('fin:oracle:1'),
        target: stageStepNodeId('fin:repair:1'),
      },
    ]);

    const grownFin = makeFinalization({
      steps: [
        ...finalization.steps,
        makeStep({ id: 'fin:check:2', stage: 'finalization', kind: 'check', label: 'Checks #2', status: 'verifying' }),
      ],
    });
    const grownModel = buildGraphModel({ units, tasks, setup, finalization: grownFin }, defaults, new Set(), '');
    expect(grownModel.topologyKey).not.toBe(model.topologyKey);
    expect(grownModel.fitKey).toBe(model.fitKey);

    const enDashSearch = buildGraphModel(snapshot, new Set(), new Set(), 'Stages 0–2');
    expect(enDashSearch.setupEntry?.id).toBe(SETUP_NODE_ID);
    expect(enDashSearch.matchedNodeIds.has(SETUP_NODE_ID)).toBe(true);

    const failedSetup = makeSetup({
      status: 'failed',
      steps: [
        makeStep({ id: 'setup:init', stage: 'setup', kind: 'checkpoint', label: 'Init', status: 'done' }),
        makeStep({ id: 'setup:check:1', stage: 'setup', kind: 'check', label: 'Build Check', status: 'failed' }),
      ],
    });
    const combinedFilter = buildGraphModel(
      { units, tasks, setup: failedSetup, finalization },
      new Set([SETUP_NODE_ID]),
      new Set(['failed']),
      'setup',
    );
    expect(combinedFilter.setupEntry?.steps.map(s => s.id)).toEqual(['setup:check:1']);
    expect(combinedFilter.matchedNodeIds.has(SETUP_NODE_ID)).toBe(true);
  });

  it('reconciles container expansion transitions cleanly across plan, setup, finalization, and run switches', () => {
    const setupRunning = makeSetup({ status: 'running' });
    const setupDone = makeSetup({ status: 'done' });
    const finPending = makeFinalization({ status: 'pending', attemptIds: [] });
    const finVerifying = makeFinalization({ status: 'verifying', attemptIds: [1] });
    const runA = { id: 'run-a', name: 'a', status: 'running', headCommit: null, oracleHeadCommit: null, oracleDigest: null, sourceFingerprint: null, architecture: null, skippedSources: [], error: null, createdAt: 0, updatedAt: 0 };
    const runB = { ...runA, id: 'run-b' };

    const initial = createContainerExpansionState({
      run: runA,
      units: [],
      tasks: [],
      setup: setupRunning,
      finalization: finPending,
    });
    expect(initial.expanded.has(SETUP_NODE_ID)).toBe(true);
    expect(initial.expanded.has(FINALIZATION_NODE_ID)).toBe(false);

    const noop = reconcileContainerExpansion(initial, {
      run: runA,
      units: [],
      tasks: [],
      setup: setupRunning,
      finalization: finPending,
    });
    expect(noop).toBe(initial);

    const planned = reconcileContainerExpansion(initial, {
      run: runA,
      units: [makeUnit({ id: 'money', status: 'running', taskTotal: 1 })],
      tasks: [makeTask({ id: 'money-a', unitId: 'money', status: 'running' })],
      setup: setupDone,
      finalization: finPending,
    });
    expect(planned.expanded.has(SETUP_NODE_ID)).toBe(false);
    expect(planned.expanded.has('money')).toBe(true);
    expect(planned.expanded.has(FINALIZATION_NODE_ID)).toBe(false);

    const finalizing = reconcileContainerExpansion(planned, {
      run: runA,
      units: [makeUnit({ id: 'money', status: 'done', taskTotal: 1 })],
      tasks: [makeTask({ id: 'money-a', unitId: 'money', status: 'done' })],
      setup: setupDone,
      finalization: finVerifying,
    });
    expect(finalizing.expanded.has(FINALIZATION_NODE_ID)).toBe(true);

    const switched = reconcileContainerExpansion(finalizing, {
      run: runB,
      units: [],
      tasks: [],
      setup: setupRunning,
      finalization: finPending,
    });
    expect(switched.runId).toBe('run-b');
    expect(switched.expanded.has(SETUP_NODE_ID)).toBe(true);
    expect(switched.expanded.has(FINALIZATION_NODE_ID)).toBe(false);

    const setupDoneNoUnits = createContainerExpansionState({
      run: runA,
      units: [],
      tasks: [],
      setup: setupDone,
      finalization: finPending,
    });
    expect(setupDoneNoUnits.expanded.has(SETUP_NODE_ID)).toBe(true);
    const afterUnitsArrive = reconcileContainerExpansion(setupDoneNoUnits, {
      run: runA,
      units: [makeUnit({ id: 'money', status: 'running', taskTotal: 1 })],
      tasks: [makeTask({ id: 'money-a', unitId: 'money', status: 'running' })],
      setup: setupDone,
      finalization: finPending,
    });
    expect(afterUnitsArrive.expanded.has(SETUP_NODE_ID)).toBe(false);
  });

  it('disambiguates duplicate sibling community labels and builds architecture and coverage models', () => {
    const lore: DashboardLoreGraph = {
      parentId: null,
      level: 1,
      scope: [],
      nodes: [
        {
          id: 'c-111111111111',
          parentId: null,
          label: 'src',
          kind: 'community',
          level: 1,
          fileCount: 2,
          symbolCount: 5,
          totalLines: 40,
          hubSymbols: ['lex'],
          sampleFiles: ['src/parser/lexer.ts', 'src/parser/ast.ts'],
          canDrillDown: true,
          hasEntryPoint: true,
          hasSplitFile: false,
          skipped: false,
          unitIds: ['parser'],
        },
        {
          id: 'c-222222222222',
          parentId: null,
          label: 'src',
          kind: 'community',
          level: 1,
          fileCount: 2,
          symbolCount: 4,
          totalLines: 30,
          hubSymbols: ['shared'],
          sampleFiles: ['src/common/util.ts', 'src/legacy.ts'],
          canDrillDown: false,
          hasEntryPoint: false,
          hasSplitFile: true,
          skipped: false,
          unitIds: ['lexer', 'parser'],
        },
        {
          id: 'c-333333333333',
          parentId: null,
          label: 'src/unused.ts',
          kind: 'file',
          level: 1,
          fileCount: 1,
          symbolCount: 0,
          totalLines: 10,
          hubSymbols: [],
          sampleFiles: ['src/unused.ts'],
          canDrillDown: false,
          hasEntryPoint: false,
          hasSplitFile: false,
          skipped: true,
          unitIds: [],
        },
        {
          id: 'c-444444444444',
          parentId: null,
          label: 'src/orphan.ts',
          kind: 'file',
          level: 1,
          fileCount: 1,
          symbolCount: 1,
          totalLines: 8,
          hubSymbols: ['orphanFn'],
          sampleFiles: ['src/orphan.ts'],
          canDrillDown: false,
          hasEntryPoint: false,
          hasSplitFile: false,
          skipped: false,
          unitIds: [],
        },
      ],
      edges: [{ from: 'c-111111111111', to: 'c-222222222222', weight: 3 }],
      cycles: [],
      totals: { nodes: 4, edges: 1, files: 6, symbols: 10, lines: 88 },
      truncatedNodes: false,
      truncatedEdges: false,
    };
    const units = [
      makeUnit({ id: 'lexer', root: 'out/lexer', taskTotal: 1 }),
      makeUnit({ id: 'parser', root: 'out/parser', taskTotal: 1 }),
      makeUnit({ id: 'other', root: 'out/other', taskTotal: 1 }),
    ];

    const labels = disambiguateCommunityLabels(lore.nodes);
    expect(labels.get('c-111111111111')).toBe('src · parser');
    expect(labels.get('c-222222222222')).toBe('src · common');
    expect(labels.get('c-333333333333')).toBe('src/unused.ts');

    const archView = buildArchitectureModel(lore, 'lex');
    expect(archView.items.map(i => i.node.id)).toEqual(['c-111111111111', 'c-222222222222']);
    expect(archView.items[0]?.displayLabel).toBe('src · parser');
    expect(archView.items[0]?.node.hasEntryPoint).toBe(true);
    expect(archView.items[1]?.node.hasSplitFile).toBe(true);
    expect(archView.links).toEqual([
      { id: 'comm:c-111111111111->comm:c-222222222222', source: 'comm:c-111111111111', target: 'comm:c-222222222222', label: '3' },
    ]);

    const coverageAll = buildCoverageModel(lore, units, 'all', '');
    expect(coverageAll.summary).toEqual({ total: 4, mapped: 2, split: 1, skipped: 1, unmapped: 1 });
    expect(coverageAll.units.map(u => u.unit.id)).toEqual(['lexer', 'parser', 'other']);
    expect(coverageAll.units.find(u => u.unit.id === 'parser')?.communityIds).toEqual([
      'c-111111111111',
      'c-222222222222',
    ]);
    expect(coverageAll.units.find(u => u.unit.id === 'other')?.communityIds).toEqual([]);

    expect(buildCoverageModel(lore, units, 'split', '').communities.map(c => c.node.id)).toEqual(['c-222222222222']);
    expect(buildCoverageModel(lore, units, 'skipped', '').communities.map(c => c.node.id)).toEqual(['c-333333333333']);
    expect(buildCoverageModel(lore, units, 'unmapped', '').communities.map(c => c.node.id)).toEqual(['c-444444444444']);

    const coverageSearched = buildCoverageModel(lore, units, 'all', 'lexer.ts');
    expect(coverageSearched.communities.map(c => c.node.id)).toEqual(['c-111111111111']);
    expect(coverageSearched.units.map(u => u.unit.id)).toEqual(['parser']);

    const pkgUnit = makeUnit({ id: 'lexer', root: 'out/lexer', packageName: '@demo/lexer-pkg', taskTotal: 1 });
    const pkgTask = makeTask({ id: 't-pkg', unitId: 'lexer', sources: ['src/origin.ts'], paths: ['out/lexer/index.js'] });
    expect(buildGraphModel({ units: [pkgUnit], tasks: [pkgTask] }, new Set(['lexer']), new Set(), 'lexer-pkg').entries).toHaveLength(1);
    expect(buildGraphModel({ units: [pkgUnit], tasks: [pkgTask] }, new Set(['lexer']), new Set(), 'origin.ts').entries[0]?.tasks.map(t => t.id)).toEqual(['t-pkg']);
  });

  it('rounds orthogonal polyline bends while preserving 2-point and collinear paths', () => {
    expect(orthogonalPath([{ x: 0, y: 0 }, { x: 100, y: 0 }])).toBe('M 0 0 L 100 0');
    const bent = orthogonalPath([{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 40 }], 6);
    expect(bent).toBe('M 0 0 L 44 0 Q 50 0 50 6 L 50 40');
  });
});

describe('observability ELK layout', () => {
  it('lays out flat graphs with orthogonal edge routes and bounds', async () => {
    const layout = await layoutGraph(
      [
        { id: 'mod:0', width: 240, height: 74 },
        { id: 'mod:1', width: 240, height: 74 },
      ],
      [{ id: 'mod:0->mod:1', source: 'mod:0', target: 'mod:1' }],
    );
    const left = layout.nodes.get('mod:0')!;
    const right = layout.nodes.get('mod:1')!;
    expect(left.x).toBeLessThan(right.x);
    expect(layout.routes.get('mod:0->mod:1')!.length).toBeGreaterThanOrEqual(2);
    expect(layout.bounds).not.toBeNull();
  });

  it('lays out nested containers, translates intra-unit routes, and routes cross-unit edges', async () => {
    const layout = await layoutGraph(
      [
        {
          id: 'group:money',
          children: [
            { id: 'task:a', width: 216, height: 68 },
            { id: 'task:b', width: 216, height: 68 },
            { id: 'task:c', width: 216, height: 68 },
          ],
          edges: [
            { id: 'task:a->b', source: 'task:a', target: 'task:b' },
            { id: 'task:b->c', source: 'task:b', target: 'task:c' },
            { id: 'task:a->c', source: 'task:a', target: 'task:c' },
          ],
          padding: { top: 48, right: 20, bottom: 20, left: 20 },
          minWidth: 256,
          minHeight: 136,
        },
        { id: 'group:tax', width: 240, height: 84 },
        {
          id: 'group:invoice',
          children: [{ id: 'task:inv', width: 216, height: 68 }],
          edges: [],
          padding: { top: 48, right: 20, bottom: 20, left: 20 },
          minWidth: 256,
          minHeight: 136,
        },
      ],
      [
        { id: 'unit:money->tax', source: 'group:money', target: 'group:tax' },
        { id: 'unit:tax->invoice', source: 'group:tax', target: 'group:invoice' },
        { id: 'task:c->inv', source: 'task:c', target: 'task:inv' },
      ],
    );

    const money = layout.nodes.get('group:money')!;
    const tax = layout.nodes.get('group:tax')!;
    const invoice = layout.nodes.get('group:invoice')!;
    expect(money.x).toBeLessThan(tax.x);
    expect(tax.x).toBeLessThan(invoice.x);
    expect(invoice.width).toBeGreaterThanOrEqual(256);
    expect(invoice.height).toBeGreaterThanOrEqual(136);

    const taskA = money.children.get('task:a')!;
    const taskC = money.children.get('task:c')!;
    expect(taskA.x).toBeGreaterThanOrEqual(20);
    expect(taskA.y).toBeGreaterThanOrEqual(48);
    expect(taskA.x).toBeLessThan(taskC.x);

    const skipRoute = layout.routes.get('task:a->c')!;
    expect(skipRoute.length).toBeGreaterThanOrEqual(2);
    for (const pt of skipRoute) {
      expect(pt.x).toBeGreaterThanOrEqual(money.x);
      expect(pt.x).toBeLessThanOrEqual(money.x + money.width);
      expect(pt.y).toBeGreaterThanOrEqual(money.y + 48);
      expect(pt.y).toBeLessThanOrEqual(money.y + money.height);
    }

    const crossRoute = layout.routes.get('task:c->inv')!;
    expect(crossRoute.length).toBeGreaterThanOrEqual(2);
    expect(crossRoute[0]!.x).toBeCloseTo(money.x + taskC.x + 216, 1);
    expect(crossRoute.at(-1)!.x).toBeCloseTo(invoice.x + invoice.children.get('task:inv')!.x, 1);

    expect(layout.bounds).not.toBeNull();
    expect(layout.bounds!.width).toBeGreaterThan(0);
    expect(layout.bounds!.height).toBeGreaterThan(0);
  });

  it('places the collapsible Oracle stage ahead of Setup with parallel suite DAG edges inside', () => {
    const oracle: DashboardOracleStage = {
      active: true,
      status: 'done',
      action: 'built',
      digest: '1234567890abcdef',
      architecture: 'Node differential harness',
      checkpointCommit: 'a'.repeat(40),
      suiteTotal: 3,
      suiteDone: 3,
      negativeControlExitCode: 1,
      traceability: null,
      repairCount: 0,
      reviewCount: 1,
      cost: 0.02,
      steps: [
        makeStep({ id: 'oracle:plan', stage: 'oracle', kind: 'plan', label: 'Oracle Plan' }),
        makeStep({ id: 'oracle:spine', stage: 'oracle', kind: 'scaffold', label: 'Oracle Spine' }),
        makeStep({ id: 'oracle:certify', stage: 'oracle', kind: 'oracle', label: 'Full Certify' }),
        makeStep({ id: 'oracle:review', stage: 'oracle', kind: 'review', label: 'Oracle Review' }),
      ],
      suites: [
        makeUnit({ id: 'oracle-smoke', root: 'suites/smoke' }),
        makeUnit({ id: 'oracle-math', root: 'suites/math', dependsOn: ['oracle-smoke'] }),
        makeUnit({ id: 'oracle-io', root: 'suites/io', dependsOn: ['oracle-smoke'] }),
      ],
      tasks: [],
      attemptIds: [1, 2],
    };
    const snapshot = {
      oracle,
      setup: makeSetup(),
      finalization: makeFinalization(),
      units: [makeUnit({ id: 'alpha' })],
      tasks: [],
    };

    expect(expandableContainerIds(snapshot)).toContain(ORACLE_NODE_ID);
    const model = buildGraphModel(snapshot, new Set([ORACLE_NODE_ID]), new Set(), 'oracle-math');
    expect(model.oracleEntry).not.toBeNull();
    expect(model.oracleEntry?.expanded).toBe(true);
    expect(model.oracleEntry?.suites.map(s => s.id)).toEqual(['oracle-smoke', 'oracle-math', 'oracle-io']);
    expect(model.stageEdges).toContainEqual({
      id: 'stage:oracle->setup',
      source: ORACLE_NODE_ID,
      target: SETUP_NODE_ID,
    });
    expect(model.oracleEntry?.intraEdges).toEqual(expect.arrayContaining([
      { id: 'oracle:oracle:plan->oracle:spine', source: stageStepNodeId('oracle:plan'), target: stageStepNodeId('oracle:spine') },
      { id: 'oracle:pre->oracle-smoke', source: stageStepNodeId('oracle:spine'), target: oracleSuiteNodeId('oracle-smoke') },
      { id: 'oracle-suite:oracle-smoke->oracle-math', source: oracleSuiteNodeId('oracle-smoke'), target: oracleSuiteNodeId('oracle-math') },
      { id: 'oracle-suite:oracle-smoke->oracle-io', source: oracleSuiteNodeId('oracle-smoke'), target: oracleSuiteNodeId('oracle-io') },
      { id: 'oracle:oracle-math->post', source: oracleSuiteNodeId('oracle-math'), target: stageStepNodeId('oracle:certify') },
      { id: 'oracle:oracle-io->post', source: oracleSuiteNodeId('oracle-io'), target: stageStepNodeId('oracle:certify') },
      { id: 'oracle:oracle:certify->oracle:review', source: stageStepNodeId('oracle:certify'), target: stageStepNodeId('oracle:review') },
    ]));
    expect(model.matchedNodeIds.has(oracleSuiteNodeId('oracle-math'))).toBe(true);
    expect(model.ancestorMatchCounts.get(ORACLE_NODE_ID)).toBe(1);
  });
});
