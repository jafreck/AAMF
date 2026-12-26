import { fixture, task, unit } from './units-fixture.ts';
import { pendingConfirmations } from '../shared/ledger-probes.ts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { materialize } from '../../src/agents/roles.ts';
import { result, type Assignment } from '../../src/contracts.ts';
import { accepted, frozen } from '../../src/state/identity.ts';
import { latestPlanRevision } from '../../src/state/plan-revisions.ts';
import { readFacts } from '../../src/state/read-facts.ts';

it('repairs a failing wide join preimage manifest-policy check without auditor confirmation', async () => {
  const f = await fixture([{ ...unit('a'), tasks: [
    { ...task('seed', 'a/seed'), paths: ['a/package.json', 'a/seed'] },
    task('left', 'a/left', ['seed']), task('right', 'a/right', ['seed']), task('join', 'a/join', ['right', 'left']),
  ] }]);
  f.intercept.verify = async ({ scope, cwd }) => {
    const combined = existsSync(join(cwd, 'a/left')) && existsSync(join(cwd, 'a/right'));
    const passed = scope !== 'task' || !combined || readFileSync(join(cwd, 'a/package.json'), 'utf8') === 'fixed';
    return [{ name: scope === 'task' ? 'manifest-policy' : scope, passed, diagnostics: 'combined preimage fails manifest-policy', durationMs: 1 }];
  };
  const scopes: string[][] = [];
  f.intercept.writer = async (a, cwd) => {
    if (a.role !== 'resolver') return undefined;
    scopes.push([...a.scope]);
    await writeFile(join(cwd, 'a/package.json'), 'fixed');
    return result.parse({ status: 'pass', summary: 'fixed the preimage', outputFiles: ['a/package.json'] });
  };
  const head = await f.execute('run', 'unit:a');
  expect(scopes).toEqual([['a/package.json', 'a/seed', 'a/left', 'a/right']]);
  expect(f.show(head.commit, 'a/package.json')).toBe('fixed');
  expect(f.show(head.commit, 'a/join')).toBe('a/join');
  expect(f.calls.some(a => a.role === 'implementer' && a.scope.includes('a/join'))).toBe(true);
  expect(f.calls.filter(a => a.job === 'confirmation')).toHaveLength(0);
  expect((await f.execute('resume', 'unit:a')).name).toBe('publish:a');
});

it('handles a Stage 3 replanRequest by invoking planner.replan on the live target, splitting a unit, and carrying forward done units', async () => {
  const f = await fixture([
    unit('lib'),
    { ...unit('app', ['lib']), tasks: [
      task('make-a', 'app/a'),
      task('make-b', 'app/b'),
    ] },
  ], 1, 2);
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
            { id: 'app-a', root: 'app-a', dependsOn: ['lib'], contract: 'app-a API',
              tasks: [{ id: 'make-a', description: 'Port a', paths: ['app-a/a'], sources: ['make-a.ts'], dependsOn: [], obligations: [] }] },
            { id: 'app-b', root: 'app-b', dependsOn: ['lib', 'app-a'], contract: 'app-b API',
              tasks: [{ id: 'make-b', description: 'Port b', paths: ['app-b/b'], sources: ['make-b.ts'], dependsOn: [], obligations: [] }] },
          ],
        },
      });
    }
    if (a.role === 'implementer' && a.scope[0] === 'app/a' && !replanned) {
      return result.parse({ status: 'failed', summary: 'too coupled', replanRequest: { reason: 'Split app into app-a and app-b' } });
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:app');
  expect(plannerSawLib).toBe(true);
  expect(f.show(head.commit, 'lib/module')).toBe('lib/module');
  expect(f.show(head.commit, 'app-a/a')).toBe('app-a/a');
  expect(f.show(head.commit, 'app-b/b')).toBe('app-b/b');
  expect(f.calls.filter(c => c.role === 'implementer' && c.scope[0] === 'lib/module')).toHaveLength(1);
  using db = f.read();
  expect(latestPlanRevision(db)?.revision).toBe(2);
  expect(frozen(db).plan.units.map(u => u.id)).toEqual(['lib', 'app-a', 'app-b']);
  expect(accepted(db, 'publish:lib')).toBeDefined();
  expect(accepted(db, 'publish:app-a')).toBeDefined();
  expect(accepted(db, 'publish:app-b')).toBeDefined();
  const oracleHead = await f.execute('resume', 'oracle');
  expect(oracleHead.name).toBe('oracle');
  expect(f.calls.filter(c => c.role === 'implementer' && c.scope[0] === 'lib/module')).toHaveLength(1);
  expect(f.calls.filter(c => c.role === 'implementer' && c.scope[0] === 'app-a/a')).toHaveLength(1);
  expect(f.calls.filter(c => c.role === 'implementer' && c.scope[0] === 'app-b/b')).toHaveLength(1);
});

it('extracts a new shared dependency mid-migration via replanRequest and enforces maxReplansPerUnit', async () => {
  const f = await fixture([
    unit('lib'),
    { ...unit('consumer', ['lib']), tasks: [
      task('make-shared', 'consumer/shared'),
      task('make-consumer', 'consumer/module', ['make-shared']),
    ] },
  ], 1, 2);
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
            { id: 'shared', root: 'shared', dependsOn: ['lib'], contract: 'shared API',
              tasks: [{ id: 'make-shared', description: 'Port shared', paths: ['shared/module'], sources: ['make-shared.ts'], dependsOn: [], obligations: [] }] },
            { id: 'consumer', root: 'consumer', dependsOn: ['lib', 'shared'], contract: 'consumer API',
              tasks: [{ id: 'make-consumer', description: 'Port consumer', paths: ['consumer/module'], sources: ['make-consumer.ts'], dependsOn: [], obligations: [] }] },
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
  expect(latestPlanRevision(db)?.revision).toBe(2);
  expect(accepted(db, 'publish:shared')).toBeDefined();
  expect(accepted(db, 'publish:consumer')).toBeDefined();

  const exhausted = await fixture([unit('lib'), unit('app', ['lib'])], 1, 1);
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

it('syncs workspace manifests on replan, allows replanned units to request API changes, and reverts plan on rewind', async () => {
  const f = await fixture([
    unit('lib'),
    { ...unit('app', ['lib']), tasks: [task('make-a', 'app/a'), task('make-b', 'app/b')] },
  ], 2, 2);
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
            { id: 'app-a', root: 'app-a', dependsOn: ['lib'], contract: 'app-a API',
              tasks: [{ id: 'make-a', description: 'Port a', paths: ['app-a/a'], sources: ['make-a.ts'], dependsOn: [], obligations: [] }] },
            { id: 'app-b', root: 'app-b', dependsOn: ['lib', 'app-a'], contract: 'app-b API',
              tasks: [{ id: 'make-b', description: 'Port b', paths: ['app-b/b'], sources: ['make-b.ts'], dependsOn: [], obligations: [] }] },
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
      if (!existsSync(join(cwd, 'lib/api'))) {
        return result.parse({ status: 'failed', summary: 'need helper', apiChangeRequest: { unit: 'lib', reason: 'Add helper for app-a' } });
      }
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:app');
  expect(sawSync).toBe(true);
  expect(splitSawSyncedManifest).toBe(true);
  expect(f.show(head.commit, 'lib/api')).toBe('lib/api');
  {
    using db = f.read();
    expect(accepted(db, 'sync:r2')).toBeDefined();
    const facts = readFacts(db);
    const active = JSON.parse(facts.plan!.definition) as { units: { id: string }[] };
    expect(active.units.map(u => u.id)).toEqual(['lib', 'app-a', 'app-b']);
  }

  await f.execute({ rewind: 'skeleton' }, 'skeleton');
  using dbAfterRewind = f.read();
  expect(frozen(dbAfterRewind).plan.units.map(u => u.id)).toEqual(['lib', 'app']);
});

it('invalidates completed tasks in a rebuilt unit on replan', async () => {
  const f = await fixture([
    unit('lib'),
    { ...unit('app', ['lib']), tasks: [
      task('make-a', 'app/a'),
      task('make-b', 'app/b', ['make-a']),
    ] },
  ], 1, 1);
  let replanned = false;
  let aRuns = 0;
  f.intercept.writer = async a => {
    if (a.job === 'scaffold') return undefined;
    if (a.role === 'planner' && a.job === 'replan') {
      replanned = true;
      return result.parse({
        status: 'pass', summary: 'revise app contract',
        planPatch: {
          units: [{
            id: 'app', root: 'app', dependsOn: ['lib'], contract: 'app v2 API',
            tasks: [
              { id: 'make-a', description: 'Port a v2', paths: ['app/a'], sources: ['make-a.ts'], dependsOn: [], obligations: [] },
              { id: 'make-b', description: 'Port b v2', paths: ['app/b'], sources: ['make-b.ts'], dependsOn: ['make-a'], obligations: [] },
            ],
          }],
        },
      });
    }
    if (a.scope[0] === 'app/a') {
      aRuns++;
      return replanned ? 'a-v2' : 'a-v1';
    }
    if (a.scope[0] === 'app/b' && !replanned) {
      return result.parse({ status: 'failed', summary: 'need v2', replanRequest: { reason: 'Revise app contract' } });
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:app');
  expect(aRuns).toBe(2);
  expect(f.show(head.commit, 'app/a')).toBe('a-v2');
});

it.each(['sequential', 'parallel'] as const)('grants unowned shared module entries to integrate for %s Rust units', async shape => {
  const f = await fixture([{
    id: 'cfg', root: 'crates/cfg', dependsOn: [],
    contract: 'cfg API',
    tasks: [
      task('enums', 'crates/cfg/src/enums.rs'),
      task('service', 'crates/cfg/src/service.rs', shape === 'sequential' ? ['enums'] : []),
    ],
  }], 1, 2, 'rust');
  let integrateScope: readonly string[] = [];
  f.intercept.verify = async ({ scope, cwd }) => {
    if (scope === 'unit') {
      const lib = readFileSync(join(cwd, 'crates/cfg/src/lib.rs'), 'utf8');
      const passed = lib.includes('pub mod enums;') && lib.includes('pub mod service;');
      return [{ name: scope, passed, diagnostics: passed ? '' : 'missing mod declarations', durationMs: 1 }];
    }
    return [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      await mkdir(join(cwd, 'crates/cfg/src'), { recursive: true });
      await writeFile(join(cwd, 'crates/cfg/src/lib.rs'), '#![forbid(unsafe_code)]\n');
      return result.parse({ status: 'pass', summary: 'scaffold', outputFiles: ['crates/cfg/src/lib.rs'] });
    }
    if (a.job === 'integrate') {
      integrateScope = a.scope;
      await writeFile(join(cwd, 'crates/cfg/src/lib.rs'), '#![forbid(unsafe_code)]\npub mod enums;\npub mod service;\n');
      return result.parse({ status: 'pass', summary: 'integrate', outputFiles: ['crates/cfg/src/lib.rs'] });
    }
    return `pub fn ${a.scope[0].split('/').at(-1)!.replace('.rs', '')}() {}\n`;
  };
  const head = await f.execute('run', 'unit:cfg');
  expect(integrateScope).toEqual(['crates/cfg/src/lib.rs']);
  expect(f.show(head.commit, 'crates/cfg/src/lib.rs')).toBe('#![forbid(unsafe_code)]\npub mod enums;\npub mod service;\n');
});

it('repairs path-disjoint Stage 3 single-task and unit integration findings in one resolver', async () => {
  const f = await fixture([{ ...unit('core'), tasks: [
    { ...task('make-core', 'core/a'), paths: ['core/package.json', 'core/b'] },
  ] }]);
  let taskFailed = false;
  let unitFailed = false;
  f.intercept.verify = async ({ scope, cwd }) => {
    if (scope === 'task' && !taskFailed && readFileSync(join(cwd, 'core/package.json'), 'utf8') === 'initial') {
      taskFailed = true;
      return [{
        name: 'manifest-policy', passed: false, durationMs: 1, diagnostics: 'two task defects',
        findings: [
          { id: 'task-a', message: 'fix a', paths: ['core/package.json'], obligations: [] },
          { id: 'task-b', message: 'fix b', paths: ['core/b'], obligations: [] },
        ],
      }];
    }
    if (scope === 'unit' && !unitFailed) {
      unitFailed = true;
      return [{
        name: 'unit-check', passed: false, durationMs: 1, diagnostics: 'two unit defects',
        findings: [
          { id: 'unit-a', message: 'fix unit a', paths: ['core/package.json'], obligations: [] },
          { id: 'unit-b', message: 'fix unit b', paths: ['core/b'], obligations: [] },
        ],
      }];
    }
    return [{ name: scope === 'task' ? 'manifest-policy' : 'unit-check', passed: true, diagnostics: '', durationMs: 1 }];
  };
  const taskResolvers: Assignment[] = [];
  const unitResolvers: Assignment[] = [];
  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'implementer' && a.job === 'task') {
      for (const file of a.scope) {
        await mkdir(dirname(join(cwd, file)), { recursive: true });
        await writeFile(join(cwd, file), 'initial');
      }
      return result.parse({ status: 'pass', summary: 'initial', outputFiles: a.scope });
    }
    if (a.role === 'resolver') {
      const isTask = a.findings.some(finding => finding.rawId?.startsWith('task-'));
      (isTask ? taskResolvers : unitResolvers).push(a);
      for (const file of a.scope) await writeFile(join(cwd, file), `${isTask ? 'task' : 'unit'}-fixed-${file}`);
      return result.parse({ status: 'pass', summary: 'fixed', outputFiles: a.scope });
    }
    return undefined;
  };
  await f.execute('run', 'unit:core');
  expect(taskResolvers).toHaveLength(1);
  expect(taskResolvers[0].scope).toEqual(['core/package.json', 'core/b']);
  expect(taskResolvers[0].findings.map(finding => finding.rawId)).toEqual(['task-a', 'task-b']);
  expect(unitResolvers).toHaveLength(1);
  expect(unitResolvers[0].scope).toEqual(['core/package.json', 'core/b']);
  expect(unitResolvers[0].findings.map(finding => finding.rawId)).toEqual(['unit-a', 'unit-b']);
});

it('skips task manifest-policy verification when no manifest or lockfile changed and passes gate outcomes to auditor', async () => {
  const f = await fixture([unit('lib')]);
  const verifyScopes: string[] = [];
  f.intercept.verify = async ({ scope }) => {
    verifyScopes.push(scope);
    return [{ name: scope === 'task' ? 'manifest-policy' : scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  await f.execute('run', 'unit:lib');
  expect(verifyScopes).not.toContain('task');
  expect(verifyScopes).toContain('unit');
  const auditor = f.calls.find(call => call.role === 'auditor' && call.job === 'audit')!;
  expect(JSON.parse(auditor.evidence!)).toMatchObject({
    gates: [{ gate: 'unit', passed: true }],
  });
  using db = f.read();
  const facts = readFacts(db);
  const taskAttempt = accepted(db, 'task:make-lib')!.attempt;
  expect(facts.gates.filter(row => row.attempt === taskAttempt)).toMatchObject([
    { name: 'manifest-policy', passed: 1, skipped: 1 },
  ]);
});

it('closes task manifest-policy findings with passing gate evidence without calling auditor or witnessing obligations', async () => {
  const f = await fixture([{ ...unit('lib'), tasks: [
    { ...task('make-lib', 'lib/module'), paths: ['lib/package.json', 'lib/module'] },
  ] }]);
  let failed = false;
  f.intercept.verify = async ({ scope, cwd }) => {
    if (scope === 'task' && !failed && existsSync(join(cwd, 'lib/package.json'))) {
      failed = true;
      return [{ name: 'manifest-policy', passed: false, diagnostics: 'Disallowed dependency: bad', durationMs: 1, exitCode: 1 }];
    }
    return [{ name: scope === 'task' ? 'manifest-policy' : scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'resolver') {
      await writeFile(join(cwd, 'lib/package.json'), '{"name":"lib"}');
      return result.parse({ status: 'pass', summary: 'removed bad dep', outputFiles: ['lib/package.json'] });
    }
    return undefined;
  };
  await f.execute('run', 'unit:lib');
  const taskAudits = f.calls.filter(call => call.role === 'auditor' && call.scope.includes('lib/package.json') && call.job === 'confirmation');
  expect(taskAudits).toHaveLength(0);
  using db = f.read();
  const facts = readFacts(db);
  const taskAttempt = accepted(db, 'task:make-lib')!.attempt;
  expect(facts.assignments.filter(row => row.attempt === taskAttempt && row.role === 'auditor')).toHaveLength(0);
  expect(pendingConfirmations(db)).toHaveLength(0);
  const verifications = new Map(facts.verifications.map(row => [row.id, row]));
  const taskAttempts = new Set(facts.attempts.filter(row => row.name === 'task:make-lib').map(row => row.id));
  expect(facts.confirmations
    .map(row => verifications.get(row.verification))
    .filter(row => row && taskAttempts.has(row.attempt))
    .map(row => row!.kind)).toEqual(['task']);
});

it('skips task audit when verification is manifest-only and audits at integrate', async () => {
  const f = await fixture([{ ...unit('lib'), tasks: [
    { ...task('make-lib', 'lib/module'), paths: ['lib/package.json', 'lib/module'] },
  ] }]);
  const verifyScopes: string[] = [];
  const auditedScopes: string[] = [];
  f.intercept.verify = async ({ scope }) => {
    verifyScopes.push(scope);
    return [{ name: scope === 'task' ? 'manifest-policy' : scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  await f.execute('run', 'unit:lib');
  for (const call of f.calls) {
    if (call.role === 'auditor') auditedScopes.push(`${call.job}:${call.scope.join(',')}`);
  }
  using db = f.read();
  const facts = readFacts(db);
  expect(verifyScopes).toContain('task');
  expect(facts.work.find(row => row.name === 'task:make-lib')?.policy).toBe('task');
  const taskAttempts = new Set(facts.attempts.filter(row => row.name === 'task:make-lib').map(row => row.id));
  expect(facts.verifications.filter(row => row.kind === 'audit' && taskAttempts.has(row.attempt))).toHaveLength(0);
  expect(auditedScopes).toEqual(['audit:lib/package.json']);
});
