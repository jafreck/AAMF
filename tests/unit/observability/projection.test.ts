import { describe, expect, it } from 'vitest';
import { invalidationKey } from '../../../src/observability/model.ts';
import { renderDashboardPage } from '../../../src/observability/page.ts';
import { projectFacts } from '../../../src/observability/projection.ts';
import { ReportGenerator } from '../../../src/reporting/index.ts';
import { readFacts } from '../../../src/state/read-model.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';
import {
  addGuidance,
  recordCheckpoint,
  recordEvent,
  savePlan,
  setOracleDigest,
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

  it('surfaces oracle summary from run.db events in JSON report, markdown report, and dashboard snapshot', () => {
    const spec = makeSpec('/tmp/obs-oracle');
    using db = open(':memory:');
    const writer = claim(db, spec);
    setOracleDigest(writer, 'sha256:abc123');
    recordEvent(db, {
      sessionId: writer.session,
      kind: 'oracle',
      target: '/tmp/oracle',
      detail: {
        action: 'generated',
        archetype: 'service',
        confinement: 'confined',
        network: 'loopback',
        status: 'certified',
        oracleDigest: 'sha256:abc123',
        scenarioCount: 6,
        passedScenarios: 6,
        traceability: {
          entryPointsMapped: 1,
          entryPointsTotal: 1,
          modulesMapped: 4,
          modulesTotal: 5,
          unmappedModules: ['src/debug'],
          runtimeCoverage: { tool: 'node-v8', linePercent: 82.4 },
        },
        stubProbe: {
          applicable: true,
          garbageStubFailedIds: ['s1', 's2'],
          garbageStubPassedIds: [],
          benignStubFailedIds: ['s1'],
          benignStubPassedIds: ['neg1'],
        },
        outOfScope: ['Load testing'],
        unbuiltGroups: [],
      },
    });
    finish(writer, 'completed');

    const facts = readFacts(db)!;
    const generator = new ReportGenerator();
    const json = generator.generate(facts, 'json');
    expect(json.oracleDigest).toBe('sha256:abc123');
    expect(json.oracle).toMatchObject({
      archetype: 'service',
      network: 'loopback',
      status: 'certified',
      passedScenarios: 6,
      scenarioCount: 6,
      outOfScope: ['Load testing'],
    });
    const md = generator.generate(facts, 'markdown');
    expect(md).toContain('## Oracle');
    expect(md).toContain('loopback');
    expect(md).toContain('82.4% line');
    expect(md).toContain('Load testing');

    const snapshot = projectFacts(facts, { active: false, status: null });
    expect(snapshot.run?.oracleDigest).toBe('sha256:abc123');
    expect(snapshot.oracle?.archetype).toBe('service');
  });
});
