import { describe, expect, it } from 'vitest';
import type { ClusterGraph } from '../../../src/contracts.ts';
import { formatAttemptKind } from '../../../src/observability/client/format.ts';
import { invalidationKey, isClusterGraph, matchClusterToUnits, type DashboardUnit } from '../../../src/observability/model.ts';
import { renderDashboardPage } from '../../../src/observability/page.ts';
import { projectFacts } from '../../../src/observability/projection.ts';
import { ReportGenerator } from '../../../src/reporting/index.ts';
import { readFacts } from '../../../src/state/read-model.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';
import {
  addGuidance,
  recordCheckpoint,
  savePlan,
  saveUnitPartition,
  setRunHead,
  updateTask,
  updateUnit,
} from '../../../src/state/store.ts';
import { makeMultiUnitPlan, makeSpec } from '../../shared/fixtures.ts';

describe('observability projection and reporting', () => {
  it('projects normalized DB facts into dashboard snapshot and reports', () => {
    const spec = makeSpec('/tmp/obs-unit');
    using db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, makeMultiUnitPlan());
    const rev = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
    setRunHead(writer, rev, 'running');
    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: rev });
    updateUnit(writer, 'alpha', { status: 'done', mergedCommit: rev.commit });
    updateUnit(writer, 'beta', { status: 'verifying' });
    updateTask(writer, 'alpha-a', { status: 'done', commitSha: rev.commit });
    updateTask(writer, 'beta-c', { status: 'running' });
    addGuidance(db, { scope: 'unit', targetId: 'beta', body: 'Keep beta non-blocking' });

    const activeFacts = readFacts(db)!;
    const generator = new ReportGenerator();
    const activeJson = generator.generate(activeFacts, 'json');
    expect(activeJson.units).toEqual({
      total: 3,
      done: 1,
      inProgress: 1,
      paused: 0,
      failed: 0,
      pending: 1,
    });
    expect(activeJson.tasks).toEqual({
      total: 4,
      done: 1,
      inProgress: 1,
      paused: 0,
      failed: 0,
      pending: 2,
    });
    expect(activeJson.error).toBeNull();

    const liveSnapshot = projectFacts(activeFacts, {
      active: true,
      status: {
        runId: activeFacts.run.id,
        session: writer.session,
        phase: 'executing',
        detail: 'verifying beta',
        started: 1,
        updated: 2,
        pid: 123,
      },
    });
    expect(liveSnapshot.live).toEqual({
      active: true,
      phase: 'executing',
      detail: 'verifying beta',
    });
    expect(invalidationKey({
      availability: 'ready',
      runId: activeFacts.run.id,
      revision: activeFacts.marker.revision,
      liveActive: true,
      livePhase: 'executing',
      liveDetail: 'verifying beta',
    })).not.toBe(
      invalidationKey({
        availability: 'ready',
        runId: activeFacts.run.id,
        revision: activeFacts.marker.revision,
        liveActive: true,
        livePhase: 'executing',
        liveDetail: 'verifying gamma',
      }),
    );

    finish(writer, 'failed', 'Verification failed on beta\n```ts\nexpect(1).toBe(2)\n```');
    const failedFacts = readFacts(db)!;
    const snapshot = projectFacts(failedFacts, { active: false, status: null });
    expect(snapshot.availability).toBe('ready');
    expect(snapshot.units.find(u => u.id === 'alpha')?.status).toBe('done');
    expect(snapshot.guidance).toHaveLength(1);
    expect(snapshot.checkpoints[0].name).toBe('skeleton');

    const json = generator.generate(failedFacts, 'json');
    expect(json.units.done).toBe(1);
    expect(json.units.failed).toBe(1);
    expect(json.units.inProgress).toBe(0);
    expect(json.error).toContain('Verification failed on beta');
    expect(json.activeGuidance).toHaveLength(1);

    const md = generator.generate(failedFacts, 'markdown');
    expect(md).toContain('# Migration Report: sample');
    expect(md).toContain('0 in progress');
    expect(md).toContain('## Error\n\n````\nVerification failed on beta\n```ts\nexpect(1).toBe(2)\n```\n````');
    expect(md).toContain('## Checkpoints');
    expect(md).toContain('Keep beta non-blocking');
    expect(md).toContain('## Recent Events');
  });

  it('omits empty checkpoints section from markdown report', () => {
    const spec = makeSpec('/tmp/obs-unit-empty-cp');
    using db = open(':memory:');
    const writer = claim(db, spec);
    finish(writer, 'paused');

    const facts = readFacts(db)!;
    const md = new ReportGenerator().generate(facts, 'markdown');
    expect(md).not.toContain('## Checkpoints');
    expect(md).not.toContain('## Error');
  });

  it('HTML-escapes run name in dashboard title and bundles dashboard CSS', () => {
    const spec = makeSpec('/tmp/obs-xss');
    using db = open(':memory:');
    const writer = claim(db, spec);
    finish(writer, 'paused');

    const base = projectFacts(readFacts(db)!, { active: false, status: null });
    const snapshot = {
      ...base,
      run: {
        ...base.run!,
        name: 'demo <script>alert("xss")</script> & co',
      },
    };
    const html = renderDashboardPage(snapshot, null, true);
    expect(html).toContain('<title>RAA · demo &lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; co</title>');
    expect(html).not.toContain('<title>RAA · demo <script>');
    expect(html).toContain('.pill-verifying');
  });

  it('projects planState, source counts, dependencyBreaks, ClusterGraph embedding, and hierarchical attempt labels', () => {
    const spec = makeSpec('/tmp/obs-cluster');
    using db = open(':memory:');
    const writer = claim(db, spec);
    saveUnitPartition(writer, {
      architecture: 'JIT architecture',
      skippedSources: [],
      skippedSymbols: [],
      dependencyBreaks: [{ fromUnit: 'core', toUnit: 'app', reason: 'Trait inversion' }],
      units: [
        {
          id: 'core',
          root: 'src/core',
          contract: 'Core',
          dependsOn: [],
          sources: ['src/core/a.ts', 'src/core/b.ts'],
          sourceLines: 120,
          planState: 'leaf',
          tasks: [],
        },
        {
          id: 'app',
          root: 'src/app',
          contract: 'App',
          dependsOn: ['core'],
          sources: ['src/app/main.ts'],
          sourceLines: 45,
          planState: 'leaf',
          tasks: [],
        },
      ],
    });
    finish(writer, 'planned');

    const snapshot = projectFacts(readFacts(db)!, { active: false, status: null });
    expect(snapshot.run?.dependencyBreaks).toEqual([
      { fromUnit: 'core', toUnit: 'app', reason: 'Trait inversion' },
    ]);
    const core = snapshot.units.find(u => u.id === 'core')!;
    expect(core.planState).toBe('leaf');
    expect(core.sourceCount).toBe(2);
    expect(core.sourceLines).toBe(120);
    expect(core.sourcePrefixes).toEqual(['src/core']);

    const clusterGraph: ClusterGraph = {
      prefix: '',
      totalFiles: 3,
      totalLines: 165,
      totalSymbols: 4,
      entryPoints: ['src/app/main.ts'],
      clusters: [{
        id: 'src/core',
        prefix: 'src/core',
        fileCount: 2,
        totalLines: 120,
        symbolCount: 3,
        hasEntryPoint: false,
        topSymbols: ['alpha'],
        canDrillDown: true,
      }],
      edges: [],
      cycles: [],
      cycleBreakHints: [],
      unresolvedCount: 0,
    };
    expect(isClusterGraph(clusterGraph)).toBe(true);
    expect(formatAttemptKind('split-unit')).toBe('Split Unit');
    expect(formatAttemptKind('plan-unit')).toBe('Plan Unit');
    const html = renderDashboardPage(snapshot, clusterGraph, true);
    expect(html).toContain('id="lore"');
    expect(html).toContain('"canDrillDown":true');
  });

  it('excludes drilled-in (other) overflow clusters from fanning out to all units under that prefix', () => {
    const unplanned: DashboardUnit[] = [{
      id: 'big-a',
      root: 'out/big-a',
      packageName: null,
      contract: 'Big A',
      planState: 'leaf',
      sourceCount: 3,
      sourceLines: 100,
      sourcePrefixes: ['src/big/a'],
      status: 'pending',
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
    }];
    const exactFileToUnits = new Map<string, ReadonlySet<string>>([
      ['src/big/b/one.ts', new Set(['big-b'])],
    ]);
    const prefixToPlannedUnits = new Map<string, ReadonlySet<string>>([
      ['src/big', new Set(['big-b'])],
      ['src/big/b', new Set(['big-b'])],
    ]);

    expect(
      matchClusterToUnits('src/big/(other)', 'src/big', 10, 4, unplanned, exactFileToUnits, prefixToPlannedUnits),
    ).toEqual([]);
    expect(
      matchClusterToUnits('src/big/b', 'src/big/b', 2, 4, unplanned, exactFileToUnits, prefixToPlannedUnits),
    ).toEqual(['big-b']);

    const flatExact = new Map<string, ReadonlySet<string>>([
      ['src/a_01.c', new Set(['unit-a'])],
      ['src/b_01.c', new Set(['unit-b'])],
    ]);
    const flatPrefix = new Map<string, ReadonlySet<string>>([
      ['src', new Set(['unit-a', 'unit-b'])],
    ]);
    expect(
      matchClusterToUnits('src#a_01', 'src', 50, 2, [], flatExact, flatPrefix, ['src/a_01.c', 'src/a_02.c']),
    ).toEqual(['unit-a']);
    expect(
      matchClusterToUnits('src#b_01', 'src', 50, 2, [], flatExact, flatPrefix, ['src/b_01.c', 'src/b_02.c']),
    ).toEqual(['unit-b']);
  });
});
