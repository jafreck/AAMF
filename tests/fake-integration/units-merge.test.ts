import { fixture, task, unit } from './units-fixture.ts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { materialize } from '../../src/agents/roles.ts';
import { result, type Assignment } from '../../src/contracts.ts';
import { checkpoint } from '../../src/state/checkpoints.ts';
import { readFacts } from '../../src/state/read-model.ts';
import { unitPhaseOf } from '../shared/ledger-probes.ts';

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

it('runs Unit Phase B verification + resolver.verify, then Phase C parity audit + cohesive <=3 parallel edit-only resolver.parity + single post-merge Phase B check', async () => {
  const f = await fixture([{
    ...unit('core'),
    tasks: [
      task('t-a', 'core/a.ts'),
      task('t-b', 'core/b.ts'),
      task('t-c', 'core/c.ts'),
      task('t-d', 'core/d.ts'),
    ],
  }], 4);
  f.spec.verification.maxParallelRepairs = 3;

  let phaseBChecks = 0;
  let parityAudits = 0;
  let verifyRepaired = false;
  const parityRepairs: Assignment[] = [];

  f.intercept.verify = async ({ scope, cwd }) => {
    if (scope !== 'unit') return [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }];
    phaseBChecks++;
    const contentA = existsSync(join(cwd, 'core/a.ts')) ? readFileSync(join(cwd, 'core/a.ts'), 'utf8') : '';
    if (!verifyRepaired && contentA === 'core/a.ts') {
      return [
        {
          name: 'unit-build',
          passed: false,
          severity: 'hard',
          diagnostics: 'type error in core/a.ts',
          durationMs: 1,
          findings: [{ id: 'compile-a', message: 'fix type in a.ts', paths: ['core/a.ts'], obligations: [] }],
        },
        {
          name: 'unit-lint',
          passed: false,
          severity: 'advisory',
          diagnostics: 'unused export warning (deferred)',
          durationMs: 1,
        },
      ];
    }
    return [
      { name: 'unit-build', passed: true, severity: 'hard', diagnostics: '', durationMs: 1 },
      { name: 'unit-lint', passed: false, severity: 'advisory', diagnostics: 'unused export warning', durationMs: 1 },
    ];
  };

  f.intercept.auditor = async a => {
    if (a.job === 'parity' && a.stage === 3) {
      parityAudits++;
      if (parityAudits === 1) {
        return result.parse({
          status: 'failed',
          summary: 'four parity gaps across two groups and two independent files',
          findings: [
            { id: 'p1', message: 'gap a', paths: ['core/a.ts'], obligations: ['behavior'], severity: 'major', repairGroup: 'framing' },
            { id: 'p2', message: 'gap b', paths: ['core/b.ts'], obligations: [], severity: 'major', repairGroup: 'framing' },
            { id: 'p3', message: 'gap c', paths: ['core/c.ts'], obligations: [], severity: 'major', repairGroup: 'codec' },
            { id: 'p4', message: 'gap d', paths: ['core/d.ts'], obligations: [], severity: 'major', repairGroup: 'errors' },
            { id: 'p5', message: 'minor unused', paths: ['core/d.ts'], obligations: [], severity: 'minor', deferredToStage: 4 },
          ],
        });
      }
    }
    return undefined;
  };

  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'resolver' && a.job === 'verify') {
      const req = materialize(f.spec, a);
      expect(req.grants.shell).toBe(true);
      verifyRepaired = true;
      await writeFile(join(cwd, 'core/a.ts'), 'compiled-a');
      return result.parse({ status: 'pass', summary: 'fixed build', outputFiles: ['core/a.ts'] });
    }
    if (a.role === 'resolver' && a.job === 'parity') {
      const req = materialize(f.spec, a);
      expect(req.grants).toEqual({ read: true, write: true, shell: false, delegate: false });
      parityRepairs.push(a);
      for (const file of a.scope) await writeFile(join(cwd, file), `parity-fixed:${file}`);
      return result.parse({ status: 'pass', summary: 'fixed parity cluster', outputFiles: [...a.scope] });
    }
    return undefined;
  };

  const head = await f.execute('run', 'unit:core');
  expect(head.name).toBe('unit:core');
  expect(verifyRepaired).toBe(true);
  expect(parityAudits).toBe(2);
  expect(parityRepairs.length).toBeGreaterThanOrEqual(2);
  expect(parityRepairs.length).toBeLessThanOrEqual(3);
  const framingCluster = parityRepairs.find(call => call.scope.includes('core/a.ts'));
  expect(framingCluster?.scope).toContain('core/b.ts');
  expect(phaseBChecks).toBe(3);
  for (const file of ['core/a.ts', 'core/b.ts', 'core/c.ts', 'core/d.ts']) {
    expect(f.show(head.commit, file)).toBe(`parity-fixed:${file}`);
  }
  using db = f.read();
  expect(unitPhaseOf(db, 'core')).toBe('done');
  const facts = readFacts(db);
  expect(facts.gateRuns.some(g => g.gateName === 'unit-lint' && g.severity === 'advisory' && !g.passed)).toBe(true);
  expect(facts.findings.some(item => item.status === 'deferred' && item.deferredToStage === 4)).toBe(true);
  expect(facts.steps.filter(s => s.kind === 'parity-repair')).toHaveLength(parityRepairs.length);
});

it('lands concurrent Stage 3 units editing different manifests via the reconcile hook without Cargo.lock conflict', async () => {
  const f = await fixture([
    { ...unit('alpha'), tasks: [task('make-alpha', 'alpha')] },
    { ...unit('beta'), tasks: [task('make-beta', 'beta')] },
    unit('top', ['alpha', 'beta']),
  ], 2, 'rust');
  const reconciledCalls: string[][] = [];

  f.intercept.reconcile = async (cwd, changedPaths) => {
    reconciledCalls.push([...changedPaths].sort());
    if (!changedPaths.some(file => file.endsWith('Cargo.toml'))) return [];
    const members: string[] = [];
    for (const name of ['alpha', 'beta']) {
      const content = await readIfExists(join(cwd, name, 'Cargo.toml'));
      if (content !== undefined) members.push(content);
    }
    await writeFile(join(cwd, 'Cargo.lock'), `lock:\n${members.sort().join('\n')}`);
    return ['Cargo.lock'];
  };

  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      await writeFile(join(cwd, 'Cargo.toml'), '[workspace]\nmembers = ["alpha", "beta", "top"]\n');
      await writeFile(join(cwd, 'Cargo.lock'), 'lock:\ninitial\n');
      return result.parse({ status: 'pass', summary: 'scaffolded', outputFiles: ['Cargo.toml', 'Cargo.lock'] });
    }
    if (a.job === 'task' && (a.scope[0] === 'alpha' || a.scope[0] === 'beta')) {
      const name = a.scope[0];
      await mkdir(join(cwd, name), { recursive: true });
      await writeFile(join(cwd, name, 'Cargo.toml'), `name = "${name}"\n`);
      await writeFile(join(cwd, name, 'lib.rs'), `pub fn ${name}() {}\n`);
      return result.parse({
        status: 'pass', summary: `implemented ${name}`,
        outputFiles: [`${name}/Cargo.toml`, `${name}/lib.rs`],
      });
    }
    return undefined;
  };

  const head = await f.execute('run', 'unit:top');
  expect(reconciledCalls.some(files => files.includes('alpha/Cargo.toml'))).toBe(true);
  expect(reconciledCalls.some(files => files.includes('beta/Cargo.toml'))).toBe(true);
  expect(f.show(head.commit, 'Cargo.lock')).toBe('lock:\nname = "alpha"\n\nname = "beta"\n');
  using db = f.read();
  expect(checkpoint(db, 'unit:alpha')).toBeDefined();
  expect(checkpoint(db, 'unit:beta')).toBeDefined();
  expect(checkpoint(db, 'unit:top')).toBeDefined();
});

it('recovers cleanly from a 3-way text conflict on a shared spillover file without crashing', async () => {
  const f = await fixture([
    { ...unit('a'), tasks: [task('make-a', 'a/mod.ts')] },
    { ...unit('b'), tasks: [task('make-b', 'b/mod.ts')] },
    unit('top', ['a', 'b']),
  ], 2);

  let conflictResolved = false;
  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      await writeFile(join(cwd, 'package.json'), '{"name":"units","private":true,"type":"module"}\n');
      await writeFile(join(cwd, 'registry.ts'), 'export const entries = [\n  "base",\n];\n');
      return result.parse({ status: 'pass', summary: 'scaffold', outputFiles: ['package.json', 'registry.ts'] });
    }
    if (a.job === 'task' && (a.scope[0] === 'a/mod.ts' || a.scope[0] === 'b/mod.ts')) {
      const tag = a.scope[0].startsWith('a/') ? 'a' : 'b';
      await mkdir(join(cwd, tag), { recursive: true });
      await writeFile(join(cwd, a.scope[0]), `export const ${tag} = 1;\n`);
      await writeFile(join(cwd, 'registry.ts'), `export const entries = [\n  "${tag}",\n];\n`);
      return result.parse({
        status: 'pass',
        summary: `added ${tag}`,
        outputFiles: [a.scope[0]],
        outOfScopeEdits: [{ path: 'registry.ts', reason: `register ${tag}` }],
      });
    }
    if (a.role === 'resolver' && a.scope.includes('registry.ts')) {
      conflictResolved = true;
      await writeFile(join(cwd, 'registry.ts'), 'export const entries = [\n  "a",\n  "b",\n];\n');
      return result.parse({ status: 'pass', summary: 'merged registry entries', outputFiles: ['registry.ts'] });
    }
    return undefined;
  };

  const head = await f.execute('run', 'unit:top');
  expect(f.show(head.commit, 'a/mod.ts')).toContain('export const a = 1;');
  expect(f.show(head.commit, 'b/mod.ts')).toContain('export const b = 1;');
  const registry = f.show(head.commit, 'registry.ts');
  if (conflictResolved) {
    expect(registry).toContain('"a"');
    expect(registry).toContain('"b"');
  }
  using db = f.read();
  expect(checkpoint(db, 'unit:top')).toBeDefined();
});
