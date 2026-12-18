import { expect, it } from 'vitest';
import { barrier, processResult } from '../../helpers/scripted-migration-io.js';
import { audit, blob, cert, checks, complete, content, coverageHarness, implement, port, ports, source, text } from './coverage-integration-fixture.js';

it('13: overlaps diamond siblings but waits for both publications before pinning the join vector', async () => {
  const h = await coverageHarness({
    units: [ports('base', ['base']), ports('left', ['left'], ['base']), ports('right', ['right'], ['base']), ports('join', ['join'], ['left', 'right'])],
    files: [source('base'), source('left', ['base']), source('right', ['base']), source('join', ['left', 'right'])],
  });
  const left = barrier();
  const right = barrier();
  const leftPublished = Promise.withResolvers<void>();
  const controller = new AbortController();
  let running: Promise<unknown> | undefined;
  try {
    checks(h);
    implement(h, { unitId: 'base' }, { [port('base')]: content('base') });
    implement(h, { unitId: 'left' }, { [port('left')]: content('left') }, ({ exec }) => left.pause(exec.signal));
    implement(h, { unitId: 'right' }, { [port('right')]: content('right') }, ({ exec }) => right.pause(exec.signal));
    implement(h, { unitId: 'join' }, { [port('join')]: content('join') }, async ({ exec }) => {
      expect(cert(h, 'left')?.status).toBe('certified');
      expect(cert(h, 'right')?.status).toBe('certified');
      expect(await text(exec.cwd, port('left'))).toBe(content('left'));
      expect(await text(exec.cwd, port('right'))).toBe(content('right'));
    });
    for (const unitId of ['base', 'left', 'right', 'join']) audit(h, { unitId }, unitId === 'left' || unitId === 'join' ? 3 : 2);
    h.fault.git = { afterSafePoint: () => { if (cert(h, 'left')) leftPublished.resolve(); } };
    const run = h.runtime().run({ until: 'unit:join', signal: controller.signal });
    running = run;
    const early = run.then(() => { throw new Error('Migration finished before both sibling barriers were released'); });
    await Promise.race([Promise.all([left.reached, right.reached]), early]);
    expect(cert(h, 'base')?.status).toBe('certified');
    expect(cert(h, 'left')).toBeUndefined();
    expect(cert(h, 'right')).toBeUndefined();
    expect(h.script.agentCalls.some(call => call.unitId === 'join')).toBe(false);
    left.release();
    await Promise.race([leftPublished.promise, early]);
    expect(cert(h, 'right')).toBeUndefined();
    expect(h.script.agentCalls.some(call => call.unitId === 'join')).toBe(false);
    right.release();
    await expect(run).resolves.toMatchObject({ status: 'stopped' });
    expect(cert(h, 'join')).toMatchObject({
      status: 'certified', dependencyVersions: { left: cert(h, 'left')!.commitOid, right: cert(h, 'right')!.commitOid },
      prerequisiteContracts: { left: cert(h, 'left')!.treeOid, right: cert(h, 'right')!.treeOid },
    });
    h.assertComplete();
  } finally {
    controller.abort();
    left.release();
    right.release();
    await running?.catch(() => undefined);
    await h.close();
  }
});

it('14: gives isolated wide leaves passing checks but does not publish a failing combined implementation', async () => {
  const names = ['alpha', 'beta', 'gamma'];
  const h = await coverageHarness({
    units: [ports('wide', names)], files: names.map(name => source(name, [], 400)),
    spec: base => ({ ...base, pipeline: { ...base.pipeline, wideUnit: { ...base.pipeline.wideUnit, minParallelWidth: 3, minEstimatedLines: 1000 } } }),
  });
  try {
    const counts: number[] = [];
    checks(h, async req => {
      const values = await Promise.all(names.map(name => text(req.cwd, port('wide', name))));
      const colliding = values.filter(value => value.includes('sharedKey'));
      counts.push(colliding.length);
      return colliding.length > 1 && (await text(req.cwd, port('wide', 'integrated'))).includes('sharedKey')
        ? processResult('', 1, 'duplicate global registration sharedKey') : processResult('no conflicting registration');
    });
    await h.runtime().run({ until: 'skeleton' });
    const plan = h.read(ledger => ledger.getActivePlan())!;
    expect(plan.tasks).toHaveLength(3);
    implement(h, { taskId: 'spine:wide' }, { [port('wide', 'spine')]: content('spine') });
    audit(h, { scope: 'task-audit', taskId: 'spine:wide' });
    for (const task of plan.tasks) {
      implement(h, { taskId: task.id }, { [task.ownedPaths[0]!]: content('sharedKey') });
      audit(h, { scope: 'task-audit', taskId: task.id });
    }
    implement(h, { taskId: 'integrate:wide' }, { [port('wide', 'integrated')]: 'export const entries = ["sharedKey"];\n' });
    await expect(h.runtime().resume({ until: 'unit:wide' })).rejects.toThrow(/integrate|duplicate/i);
    const gates = h.read(ledger => ledger.listGateResults());
    for (const task of plan.tasks) expect(gates).toContainEqual(expect.objectContaining({ gateName: `task-build:${task.id}`, passed: true }));
    expect(counts).toContain(1);
    expect(counts).toContain(3);
    expect(gates).toContainEqual(expect.objectContaining({ gateName: 'task-build:integrate:wide', passed: false }));
    expect(cert(h, 'wide')).toBeUndefined();
    expect(h.read(ledger => ledger.getUnitTip('wide'))).toBeUndefined();
    h.assertComplete();
  } finally { await h.close(); }
});

it('15: stateful retry preserves predecessor bytes and rolls back a scope-rejected task’s code and wiring', async () => {
  const h = await coverageHarness({
    units: [ports('base', ['base']), ports('app', ['alpha', 'zeta'], ['base'])],
    files: [source('base'), source('alpha', ['base'], 400), source('zeta', ['base'], 400)],
    spec: base => ({ ...base, verification: { ...base.verification, maxTaskRetries: 1 } }),
  });
  try {
    const manifest = 'packages/app/package.json';
    const prior = port('app', 'alpha');
    const next = port('app', 'zeta');
    const buildInputs: string[] = [];
    checks(h, async req => {
      buildInputs.push(await text(req.cwd, next), await text(req.cwd, manifest));
      return processResult('build passed');
    });
    await h.runtime().run({ until: 'skeleton' });
    const plan = h.read(ledger => ledger.getActivePlan())!;
    const first = plan.tasks.find(task => task.ownedPaths.includes(prior))!;
    const second = plan.tasks.find(task => task.ownedPaths.includes(next))!;
    expect(first.id).not.toBe(second.id);
    implement(h, { unitId: 'base' }, { [port('base')]: content('base') });
    audit(h, { unitId: 'base' }, 2);
    implement(h, { taskId: first.id }, { [prior]: content('prior', 17) });
    const originalManifest = Promise.withResolvers<string>();
    h.script.agent('implementer', { stage: 3, taskId: second.id, attempt: 1 }, async ({ exec }) => {
      expect(await text(exec.cwd, prior)).toBe(content('prior', 17));
      const before = await text(exec.cwd, manifest);
      originalManifest.resolve(before);
      const workspaceManifest = JSON.parse(await text(exec.cwd, 'package.json')) as Record<string, unknown>;
      return {
        output: { ...complete, taskId: second.id },
        edits: [
          { path: next, content: content('failedAttempt') },
          { path: manifest, content: JSON.stringify({ ...JSON.parse(before) as object, scripts: { failedWiring: 'node --version' } }) },
          { path: 'package.json', content: JSON.stringify({ ...workspaceManifest, name: 'scope-violation' }) },
        ],
      };
    });
    implement(h, { taskId: second.id, attempt: 2 }, { [next]: content('next', 23) }, async ({ exec }) => {
      expect(await text(exec.cwd, prior)).toBe(content('prior', 17));
      expect(await text(exec.cwd, next)).not.toContain('failedAttempt');
      expect(await text(exec.cwd, manifest)).toBe(await originalManifest.promise);
      expect(await text(exec.cwd, 'package.json')).not.toContain('scope-violation');
    });
    audit(h, { unitId: 'app' }, 4);
    await expect(h.runtime().resume({ until: 'unit:app' })).resolves.toMatchObject({ status: 'stopped' });
    const published = cert(h, 'app')!;
    expect(published.status).toBe('certified');
    expect(await blob(h, published.treeOid, prior)).toBe(content('prior', 17));
    expect(await blob(h, published.treeOid, next)).toBe(content('next', 23));
    expect(await blob(h, published.treeOid, manifest)).not.toContain('failedWiring');
    expect(h.script.trace.events).toContainEqual(expect.objectContaining({
      kind: 'agent.edit', detail: expect.objectContaining({ item: { path: manifest, content: expect.stringContaining('failedWiring') } }),
    }));
    expect(buildInputs.join('\n')).not.toMatch(/failedAttempt|failedWiring/);
    expect(h.script.agentCalls.filter(call => call.taskId === second.id && call.role === 'implementer').map(call => call.attempt)).toEqual([1, 2]);
    h.assertComplete();
  } finally { await h.close(); }
});

it('21: a passing temporarily wired leaf does not certify the composed deliverable with that wiring missing', async () => {
  const names = ['alpha', 'beta', 'gamma'];
  const h = await coverageHarness({
    units: [ports('wide', names)], files: names.map(name => source(name, [], 400)),
    spec: base => ({ ...base, pipeline: { ...base.pipeline, wideUnit: { ...base.pipeline.wideUnit, minParallelWidth: 3, minEstimatedLines: 1000 } } }),
  });
  const manifest = 'packages/wide/package.json';
  const alpha = port('wide', 'alpha');
  try {
    checks(h, async req => {
      const needsWiring = Boolean(await text(req.cwd, alpha));
      const wired = (await text(req.cwd, manifest)).includes('coverageWiring');
      return needsWiring && !wired ? processResult('', 1, 'alpha cannot resolve required package wiring') : processResult('package wiring available');
    });
    await h.runtime().run({ until: 'skeleton' });
    const plan = h.read(ledger => ledger.getActivePlan())!;
    const wiredTask = plan.tasks.find(task => task.ownedPaths.includes(alpha))!;
    implement(h, { taskId: 'spine:wide' }, { [port('wide', 'spine')]: content('spine') });
    audit(h, { scope: 'task-audit', taskId: 'spine:wide' });
    for (const task of plan.tasks) {
      audit(h, { scope: 'task-audit', taskId: task.id });
      if (task.id !== wiredTask.id) {
        implement(h, { taskId: task.id }, { [task.ownedPaths[0]!]: content('leaf') });
      }
    }
    h.script.agent('implementer', { stage: 3, taskId: wiredTask.id }, () => ({
      output: { ...complete, taskId: wiredTask.id, wiringDelta: { manifestEntries: { scripts: { coverageWiring: 'node --version' } } } },
      edits: [{ path: alpha, content: content('alpha') }],
    }));
    h.script.agent('implementer', { stage: 3, taskId: 'integrate:wide' }, async ({ exec }) => {
      const pkg = JSON.parse(await text(exec.cwd, manifest)) as { scripts: Record<string, string> };
      expect(pkg.scripts['coverageWiring']).toBe('node --version');
      delete pkg.scripts['coverageWiring'];
      return {
        output: { ...complete, taskId: 'integrate:wide' },
        edits: [{ path: manifest, content: JSON.stringify(pkg) + '\n' }],
      };
    });
    await expect(h.runtime().resume({ until: 'unit:wide' })).rejects.toThrow(/integrate:wide/);
    const gates = h.read(ledger => ledger.listGateResults());
    const scoped = gates.find(gate => gate.gateName === `task-build:${wiredTask.id}` && gate.passed)!;
    const failed = gates.find(gate => gate.gateName === 'task-build:integrate:wide' && !gate.passed)!;
    expect(scoped.verificationTreeOid).not.toBe(scoped.treeOid);
    expect(await blob(h, scoped.treeOid, manifest)).not.toContain('coverageWiring');
    expect(await blob(h, scoped.verificationTreeOid!, manifest)).toContain('coverageWiring');
    expect(await blob(h, failed.treeOid, manifest)).not.toContain('coverageWiring');
    expect(failed.findings).toHaveLength(1);
    expect(cert(h, 'wide')).toBeUndefined();
    h.assertComplete();
  } finally { await h.close(); }
});
