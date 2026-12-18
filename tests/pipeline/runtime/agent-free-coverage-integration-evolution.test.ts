import { step } from '@cadre-dev/framework/flow';
import { expect, it } from 'vitest';
import { createDefaultMigrationFlow, DEFAULT_FLOW_ID, STAGE_NODE_IDS, type PipelineRecipe } from '../../../src/pipeline/flow.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { ApiEvolutionCoordinator } from '../../../src/pipeline/units/api-evolution.js';
import { processResult } from '../../helpers/scripted-migration-io.js';
import { audit, blob, cert, checks, complete, content, coverageHarness, implement, port, ports, source, text, type CoverageHarness } from './coverage-integration-fixture.js';

const upstream = port('up');
const addition = `${content('up')}export const added = 2;\n`;
const breaking = 'export const replacement = 2;\n';
const resolverDone = { ...complete, resolvedFindingIds: [], unresolvedFindingIds: [] };
const additiveRequest = { targetUnit: 'up', kind: 'additive', reason: 'Provide another constant', proposedApi: 'export const added: number' } as const;
const evolutionReceipts = (h: CoverageHarness) => h.read(ledger => ledger.getCommittedReceipts(0).filter(row => row.receipt.kind === 'api-evolution'));

function probe(
  location: 'before' | 'after',
  run: (context: PipelineContext) => Promise<void>,
): PipelineRecipe {
  const id = 'coverage-integration-evolution-probe';
  return {
    id: DEFAULT_FLOW_ID, description: 'Default pipeline with controlled API evolution at a stage boundary',
    buildFlow: ctx => {
      const flow = createDefaultMigrationFlow(ctx);
      const node = step<PipelineContext>({
        id, dependsOn: [location === 'before' ? STAGE_NODE_IDS.stage2 : STAGE_NODE_IDS.stage3],
        run: ({ context }) => run(context),
      });
      return {
        ...flow,
        nodes: location === 'after' ? [...flow.nodes, node] : [
          ...flow.nodes.map(value => value.id === STAGE_NODE_IDS.stage3 ? { ...value, dependsOn: [id] } : value), node,
        ],
      };
    },
  };
}

function editUpstream(h: CoverageHarness, replacement: string, attempt = 1) {
  h.script.agent('resolver', { stage: 3, unitId: 'up', attempt }, ({ request }) => {
    expect(request.prompt.combinedPrompt).toContain('Upstream API Evolution Request');
    return { output: resolverDone, edits: [{ path: upstream, content: replacement }] };
  });
}

function stableUnits(h: CoverageHarness, unitIds: readonly string[]) {
  for (const unitId of unitIds) {
    implement(h, { unitId }, { [port(unitId)]: content(unitId) });
    const unit = evolutionUnits.find(candidate => candidate.id === unitId);
    audit(h, { unitId }, unit?.dependsOn.length ? 3 : 2);
  }
}

const evolutionUnits = [
  ports('up', ['up']), ports('left', ['left'], ['up']), ports('right', ['right'], ['up']),
  ports('unrelated', ['unrelated']), ports('join', ['join'], ['left', 'right', 'unrelated']),
];
const evolutionSources = [source('up'), source('left', ['up']), source('right', ['up']), source('unrelated'), source('join', ['left', 'right', 'unrelated'])];

it.each([
  ['16: additive API change advances dependent vectors without co-evolution', false],
  ['17: breaking multi-consumer repair publishes only the complete set atomically', true],
] as const)('%s', async (_title, isBreaking) => {
  const h = await coverageHarness({ units: evolutionUnits, files: evolutionSources });
  try {
    const observed: { unit: string; repaired: boolean; passed: boolean }[] = [];
    checks(h, async req => {
      const name = ['left', 'right'].find(unit => req.command.includes(unit));
      if (!name || (await text(req.cwd, upstream)) !== breaking) return processResult('compatible build');
      const repaired = (await text(req.cwd, port(name))).includes('replacement');
      observed.push({ unit: name, repaired, passed: repaired });
      return repaired ? processResult('consumer repaired') : processResult('', 1, `${name} still calls removed API`);
    });
    stableUnits(h, evolutionUnits.map(unit => unit.id));
    editUpstream(h, isBreaking ? breaking : addition);
    if (isBreaking) {
      for (const attempt of [2, 3]) h.script.agent('resolver', { stage: 3, unitId: 'up', attempt }, ({ request }) => {
        expect(request.prompt.combinedPrompt).toContain('Breaking API Co-Evolution Scope');
        expect(request.prompt.combinedPrompt).toMatch(/broke 2 active dependent/);
        expect(evolutionReceipts(h)).toHaveLength(0);
        return { output: resolverDone, edits: [{ path: port('left'), content: content('replacement') }] };
      });
      editUpstream(h, breaking, 4);
      h.script.agent('resolver', { stage: 3, unitId: 'up', attempt: 5 }, ({ request }) => {
        expect(request.prompt.combinedPrompt).toContain('Breaking API Co-Evolution Scope');
        return {
          output: resolverDone,
          edits: ['left', 'right'].map(unit => ({ path: port(unit), content: content('replacement') })),
        };
      });
    }

    await expect(h.runtime({ recipe: probe('after', async ctx => {
      const plan = ctx.ledger.getActivePlan()!;
      const coordinator = new ApiEvolutionCoordinator(ctx, plan);
      const before = Object.fromEntries(evolutionUnits.map(unit => [unit.id, cert(h, unit.id)!]));
      const originalHead = ctx.ledger.getHead();
      const projectedTips: Record<string, string>[] = [];
      h.fault.git = {
        afterProjection: ({ kind }) => {
          if (kind === 'api-evolution') projectedTips.push(ctx.ledger.getUnitTips(['up', 'left', 'right']));
        },
      };
      const request = isBreaking
        ? { ...additiveRequest, kind: 'breaking', proposedApi: 'export const replacement: number' } as const
        : additiveRequest;

      if (isBreaking) {
        await expect(coordinator.evolve('join', request)).resolves.toMatchObject({
          merged: false, brokenDependents: expect.arrayContaining(['left', 'right']), error: expect.stringContaining('right'),
        });
        expect(observed).toContainEqual({ unit: 'left', repaired: true, passed: true });
        expect(observed).toContainEqual({ unit: 'right', repaired: false, passed: false });
        expect(ctx.ledger.getHead()).toBe(originalHead);
        expect(evolutionReceipts(h)).toHaveLength(0);
        for (const unit of evolutionUnits) expect(cert(h, unit.id)).toEqual(before[unit.id]);
      }

      await expect(coordinator.evolve('join', request, isBreaking ? 4 : 1)).resolves.toMatchObject({
        merged: true, path: isBreaking ? 'co-evolution' : 'fast',
      });
      const [publication] = evolutionReceipts(h);
      expect(evolutionReceipts(h)).toHaveLength(1);
      const newUpstream = cert(h, 'up')!;
      expect(newUpstream).toMatchObject({ commitOid: publication!.commitOid, unitVersion: 2 });
      expect(projectedTips).toEqual([{
        up: publication!.commitOid,
        left: isBreaking ? publication!.commitOid : before['left']!.commitOid,
        right: isBreaking ? publication!.commitOid : before['right']!.commitOid,
      }]);
      for (const unitId of ['left', 'right']) {
        const dependent = cert(h, unitId)!;
        expect(dependent.dependencyVersions).toEqual({ up: publication!.commitOid });
        expect(dependent.unitVersion).toBe(isBreaking ? 2 : 1);
        expect(dependent.commitOid).toBe(isBreaking ? publication!.commitOid : before[unitId]!.commitOid);
        expect(await blob(h, publication!.receipt.resultTreeOid, port(unitId))).toBe(content(isBreaking ? 'replacement' : unitId));
      }
      expect(cert(h, 'unrelated')).toEqual(before['unrelated']);
    }) }).run({ until: 'unit:join' })).resolves.toMatchObject({ status: 'stopped' });
    expect(h.script.agentCalls.filter(call => call.role === 'resolver')).toHaveLength(isBreaking ? 5 : 1);
    h.assertComplete();
  } finally { await h.close(); }
});

it('18: upstream publication after downstream checking forces verification against the recomposed tree', async () => {
  const h = await coverageHarness({
    units: [ports('up', ['up']), ports('app', ['app'], ['up'])],
    files: [source('up'), source('app', ['up'])],
  });
  let context: PipelineContext | undefined;
  try {
    checks(h);
    stableUnits(h, ['up']);
    implement(h, { unitId: 'app' }, { [port('app')]: content('app') });
    audit(h, { unitId: 'app', scope: 'task-audit' });
    audit(h, { scope: 'unit-audit:app:shard-1' });
    editUpstream(h, addition);
    let oldTree = '';
    h.script.agent('auditor', { stage: 3, scope: 'unit-audit:app:seam' }, async ({ exec }) => {
      expect(await text(exec.cwd, upstream)).toBe(content('up'));
      const firstCheck = h.read(ledger => ledger.listGateResults().find(gate => gate.gateName === 'unit-test:app' && gate.passed));
      expect(firstCheck).toBeDefined();
      oldTree = firstCheck!.treeOid;
      const coordinator = new ApiEvolutionCoordinator(context!, context!.ledger.getActivePlan()!);
      await expect(coordinator.evolve('app', additiveRequest)).resolves.toMatchObject({ merged: true, path: 'fast' });
      expect(cert(h, 'app')).toBeUndefined();
      return { output: { ...complete, coverage: { checkedFiles: [port('app'), port('app', 'index')], checkedSymbols: ['app'] }, findings: [] } };
    });
    const recipe: PipelineRecipe = {
      id: DEFAULT_FLOW_ID, description: 'Default flow observing a unit-audit interleaving',
      buildFlow: ctx => { context = ctx; return createDefaultMigrationFlow(ctx); },
    };
    await expect(h.runtime({ recipe }).run({ until: 'unit:app' })).resolves.toMatchObject({ status: 'stopped' });
    const app = cert(h, 'app')!;
    expect(oldTree).not.toBe(app.treeOid);
    expect(await blob(h, app.treeOid, upstream)).toBe(addition);
    expect(app.dependencyVersions).toEqual({ up: cert(h, 'up')!.commitOid });
    expect(app.checks).toContainEqual(expect.objectContaining({ gateName: 'unit-test:app', treeOid: app.treeOid, passed: true }));
    h.assertComplete();
  } finally { await h.close(); }
});

it('19: saved downstream WIP survives transitive upstream evolution but its old tree evidence cannot certify', async () => {
  const h = await coverageHarness({
    units: [ports('up', ['up']), ports('mid', ['mid'], ['up']), ports('app', ['alpha', 'zeta'], ['mid'])],
    files: [source('up'), source('mid', ['up']), source('alpha', ['mid'], 400), source('zeta', ['mid'], 400)],
  });
  const alpha = port('app', 'alpha');
  const zeta = port('app', 'zeta');
  try {
    checks(h);
    stableUnits(h, ['up']);
    implement(h, { unitId: 'mid' }, { [port('mid')]: content('mid') });
    audit(h, { unitId: 'mid' }, 3);
    await h.runtime().run({ until: 'skeleton' });
    const plan = h.read(ledger => ledger.getActivePlan())!;
    const first = plan.tasks.find(task => task.ownedPaths.includes(alpha))!;
    const last = plan.tasks.find(task => task.ownedPaths.includes(zeta))!;
    expect(last.id).not.toBe(first.id);
    implement(h, { taskId: first.id }, { [alpha]: content('alpha', 7) });
    audit(h, { scope: 'task-audit', taskId: first.id });
    h.fault.git = { afterUnitWip: ({ state, work }) => {
      if (state.unitId === 'app' && work.some(item => item.taskId === first.id)) throw new Error('coverage stop after saved predecessor');
    } };
    await expect(h.runtime().resume({ until: 'unit:app' })).rejects.toThrow(/coverage stop/);
    const saved = h.read(ledger => ledger.getUnitWip('app', 0))!;
    expect(saved.work).toMatchObject([{ kind: 'task', taskId: first.id }]);
    const stale = h.read(ledger => ledger.listGateResults().find(gate => gate.gateName === `task-test:${first.id}` && gate.passed))!;
    expect(await blob(h, stale.treeOid, upstream)).toBe(content('up'));
    h.fault.git = {};
    editUpstream(h, addition);
    implement(h, { taskId: last.id }, { [zeta]: content('zeta') }, async ({ exec }) => {
      expect(await text(exec.cwd, alpha)).toBe(content('alpha', 7));
      expect(await text(exec.cwd, upstream)).toBe(addition);
    });
    audit(h, { scope: 'task-audit', taskId: last.id });
    audit(h, { scope: 'unit-audit:app:shard-1' });
    audit(h, { scope: 'unit-audit:app:seam' });
    await expect(h.runtime({ recipe: probe('before', async ctx => {
      const coordinator = new ApiEvolutionCoordinator(ctx, ctx.ledger.getActivePlan()!);
      await expect(coordinator.evolve('app', additiveRequest)).resolves.toMatchObject({ merged: true, path: 'fast' });
    }) }).resume({ until: 'unit:app' })).resolves.toMatchObject({ status: 'stopped' });
    const app = cert(h, 'app')!;
    expect(app.status).toBe('certified');
    expect(app.treeOid).not.toBe(stale.treeOid);
    expect(await blob(h, app.treeOid, alpha)).toBe(content('alpha', 7));
    expect(await blob(h, app.treeOid, zeta)).toBe(content('zeta'));
    expect(app.checks).toContainEqual(expect.objectContaining({ gateName: 'unit-test:app', passed: true, treeOid: app.treeOid }));
    expect(app.checks).not.toContainEqual(expect.objectContaining({ treeOid: stale.treeOid }));
    expect(h.script.agentCalls.filter(call => call.role === 'implementer' && call.taskId === first.id)).toHaveLength(1);
    expect(cert(h, 'mid')?.dependencyVersions).toEqual({ up: cert(h, 'up')!.commitOid });
    h.assertComplete();
  } finally { await h.close(); }
});
