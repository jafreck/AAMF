import { fixture, task, unit } from './units-fixture.ts';
import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { materialize } from '../../src/agents/roles.ts';
import { result } from '../../src/contracts.ts';
import { activePlan, checkpoint, listPlans } from '../../src/state/checkpoints.ts';

it('handles a Stage 3 replanRequest by invoking planner.replan on the live target, splitting a unit, and carrying forward done units', async () => {
  const f = await fixture([
    unit('lib'),
    { ...unit('app', ['lib']), tasks: [task('make-a', 'app/a'), task('make-b', 'app/b')] },
  ], 2);
  const retired = { path: 'jvm/Platform.java', reason: 'JVM-only helper' };
  f.files.push(retired.path);
  f.plan.retiredSources = [retired];
  let replanned = false;
  let plannerSawLib = false;

  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'planner' && a.job === 'replan') {
      plannerSawLib = existsSync(join(cwd, 'lib/module'));
      const info = JSON.parse(a.instructions);
      expect(info.replan.triggerUnit).toBe('app');
      expect(info.replan.reason).toContain('Split app');
      expect(info.replan.upstreamFiles).toContain('lib/module');
      expect(info.retiredSources).toEqual([retired]);
      replanned = true;
      return result.parse({
        status: 'pass',
        summary: 'split app into app-a and app-b',
        planPatch: {
          removeUnits: ['app'],
          units: [
            {
              id: 'app-a', root: 'app-a', dependsOn: ['lib'], contract: 'app-a API',
              tasks: [{ id: 'make-a', description: 'Port a', paths: ['app-a/a'], sources: ['make-a.ts'], dependsOn: [], obligations: [] }],
            },
            {
              id: 'app-b', root: 'app-b', dependsOn: ['lib', 'app-a'], contract: 'app-b API',
              tasks: [{ id: 'make-b', description: 'Port b', paths: ['app-b/b'], sources: ['make-b.ts'], dependsOn: [], obligations: [] }],
            },
          ],
        },
      });
    }
    if (a.role === 'implementer' && a.scope[0] === 'app/a' && !replanned) {
      return result.parse({ status: 'failed', summary: 'too coupled', replanRequest: { reason: 'Split app into app-a and app-b' } });
    }
    return undefined;
  };

  const head = await f.execute('run', 'oracle');
  expect(plannerSawLib).toBe(true);
  expect(f.show(head.commit, 'lib/module')).toBe('lib/module');
  expect(f.show(head.commit, 'app-a/a')).toBe('app-a/a');
  expect(f.show(head.commit, 'app-b/b')).toBe('app-b/b');
  expect(f.calls.filter(c => c.role === 'implementer' && c.scope[0] === 'lib/module')).toHaveLength(1);
  using db = f.read();
  expect(listPlans(db).length).toBeGreaterThanOrEqual(2);
  expect(activePlan(db)?.plan.units.map(u => u.id)).toEqual(['lib', 'app-a', 'app-b']);
  expect(checkpoint(db, 'unit:lib')).toBeDefined();
  expect(checkpoint(db, 'unit:app-a')).toBeDefined();
  expect(checkpoint(db, 'unit:app-b')).toBeDefined();
});

it('extracts a new shared dependency mid-migration via replanRequest and enforces maxReplansPerUnit', async () => {
  const f = await fixture([
    unit('lib'),
    {
      ...unit('consumer', ['lib']),
      tasks: [task('make-shared', 'consumer/shared'), task('make-consumer', 'consumer/module', ['make-shared'])],
    },
  ], 2);
  f.spec.verification.maxReplansPerUnit = 1;
  let extracted = false;
  let consumerSawShared = false;

  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'planner' && a.job === 'replan') {
      extracted = true;
      return result.parse({
        status: 'pass',
        summary: 'extract shared unit',
        planPatch: {
          units: [
            {
              id: 'shared', root: 'shared', dependsOn: ['lib'], contract: 'shared API',
              tasks: [{ id: 'make-shared', description: 'Port shared', paths: ['shared/module'], sources: ['make-shared.ts'], dependsOn: [], obligations: [] }],
            },
            {
              id: 'consumer', root: 'consumer', dependsOn: ['lib', 'shared'], contract: 'consumer API',
              tasks: [{ id: 'make-consumer', description: 'Port consumer', paths: ['consumer/module'], sources: ['make-consumer.ts'], dependsOn: [], obligations: [] }],
            },
          ],
        },
      });
    }
    if (a.role === 'implementer' && a.scope[0] === 'consumer/shared' && !extracted) {
      return result.parse({ status: 'failed', summary: 'cycle', replanRequest: { reason: 'Extract shared dependency unit' } });
    }
    if (a.role === 'implementer' && a.scope[0] === 'consumer/module') {
      consumerSawShared = existsSync(join(cwd, 'shared/module'));
    }
    return undefined;
  };

  const head = await f.execute('run', 'unit:consumer');
  expect(consumerSawShared).toBe(true);
  expect(f.show(head.commit, 'shared/module')).toBe('shared/module');
  expect(f.show(head.commit, 'consumer/module')).toBe('consumer/module');
  using db = f.read();
  expect(checkpoint(db, 'unit:shared')).toBeDefined();
  expect(checkpoint(db, 'unit:consumer')).toBeDefined();

  const exhausted = await fixture([unit('lib'), unit('app', ['lib'])], 1);
  exhausted.spec.verification.maxReplansPerUnit = 0;
  exhausted.intercept.writer = async a => a.role === 'implementer' && a.scope[0] === 'app/module'
    ? result.parse({ status: 'failed', summary: 'replan', replanRequest: { reason: 'Needs split' } }) : undefined;
  await expect(exhausted.execute('run', 'unit:app')).rejects.toThrow(/replan budget exhausted/i);
});

it('runs agent scaffolding with guidance and retries on verification failure', async () => {
  const f = await fixture([unit('lib')]);
  f.spec.guidance = ['Use strict ESM workspace layout'];
  let scaffoldAttempts = 0;
  f.intercept.verify = async ({ scope, cwd }) => {
    if (scope === 'scaffold') {
      const ok = existsSync(join(cwd, 'tsconfig.json'));
      return [{ name: 'scaffold-build', passed: ok, diagnostics: ok ? '' : 'Missing tsconfig.json', durationMs: 1 }];
    }
    return [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.job !== 'scaffold') return undefined;
    scaffoldAttempts++;
    const prompt = materialize(f.spec, a).prompt;
    expect(prompt).toContain('Use strict ESM workspace layout');
    await writeFile(join(cwd, 'package.json'), '{"name":"units","private":true,"type":"module"}\n');
    if (scaffoldAttempts === 1) {
      return result.parse({ status: 'pass', summary: 'partial scaffold', outputFiles: ['package.json'] });
    }
    expect(a.previous?.error).toContain('Missing tsconfig.json');
    await writeFile(join(cwd, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n');
    return result.parse({ status: 'pass', summary: 'fixed scaffold', outputFiles: ['tsconfig.json'] });
  };
  const head = await f.execute('run', 'skeleton');
  expect(scaffoldAttempts).toBe(2);
  expect(f.show(head.commit, 'tsconfig.json')).toContain('"strict":true');
});

it('syncs workspace manifests on replan and reverts plan on rewind to skeleton', async () => {
  const f = await fixture([
    unit('lib'),
    { ...unit('app', ['lib']), tasks: [task('make-a', 'app/a'), task('make-b', 'app/b')] },
  ], 2);
  let replanned = false;
  let sawSync = false;
  let splitSawSyncedManifest = false;

  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      const details = JSON.parse(a.instructions).scaffold;
      if (details.mode === 'replan') {
        sawSync = true;
        expect(details.addedUnits).toEqual(['app-a', 'app-b']);
        expect(details.removedUnits).toEqual(['app']);
        expect(details.preservedUnits).toEqual(['lib']);
        await writeFile(join(cwd, 'workspace-manifest.json'), JSON.stringify({ members: ['lib', 'app-a', 'app-b'] }));
        return result.parse({ status: 'pass', summary: 'synced workspace', outputFiles: ['workspace-manifest.json'] });
      }
      await writeFile(join(cwd, 'workspace-manifest.json'), JSON.stringify({ members: ['lib', 'app'] }));
      return result.parse({ status: 'pass', summary: 'initial scaffold', outputFiles: ['workspace-manifest.json'] });
    }
    if (a.role === 'planner' && a.job === 'replan') {
      replanned = true;
      return result.parse({
        status: 'pass', summary: 'split app',
        planPatch: {
          removeUnits: ['app'],
          units: [
            {
              id: 'app-a', root: 'app-a', dependsOn: ['lib'], contract: 'app-a API',
              tasks: [{ id: 'make-a', description: 'Port a', paths: ['app-a/a'], sources: ['make-a.ts'], dependsOn: [], obligations: [] }],
            },
            {
              id: 'app-b', root: 'app-b', dependsOn: ['lib', 'app-a'], contract: 'app-b API',
              tasks: [{ id: 'make-b', description: 'Port b', paths: ['app-b/b'], sources: ['make-b.ts'], dependsOn: [], obligations: [] }],
            },
          ],
        },
      });
    }
    if (a.scope[0] === 'app/a' && !replanned) {
      return result.parse({ status: 'failed', summary: 'split', replanRequest: { reason: 'Split app' } });
    }
    if (a.scope[0] === 'app-a/a') {
      splitSawSyncedManifest = existsSync(join(cwd, 'workspace-manifest.json'))
        && readFileSync(join(cwd, 'workspace-manifest.json'), 'utf8').includes('app-a');
    }
    return undefined;
  };

  await f.execute('run', 'oracle');
  expect(sawSync).toBe(true);
  expect(splitSawSyncedManifest).toBe(true);
  {
    using db = f.read();
    expect(activePlan(db)?.plan.units.map(u => u.id)).toEqual(['lib', 'app-a', 'app-b']);
  }

  await f.execute({ rewind: 'skeleton' }, 'skeleton');
  using dbAfterRewind = f.read();
  expect(checkpoint(dbAfterRewind, 'skeleton')).toBeDefined();
  expect(checkpoint(dbAfterRewind, 'unit:lib')).toBeUndefined();
});
