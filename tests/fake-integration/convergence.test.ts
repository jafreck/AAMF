import { fixture, finding } from './scenarios/scripted-migration.ts';
import { repository } from '../shared/migration.ts';
import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { result } from '../../src/contracts.ts';
import { VerificationBudgetPausedError } from '../../src/migration/services.ts';
import { jobContext } from '../../src/policy/context.ts';
import { checkpoint, latestCheckpoint } from '../../src/state/checkpoints.ts';
import { readFacts } from '../../src/state/read-model.ts';

it('repairs Stage 4 workspace failures in parallel cohesive clusters and reaches oracle', async () => {
  const f = await fixture(3, 3);
  const files = ['a', 'b'];
  f.hooks.workspace = async ({ cwd }) => {
    const missing = files.filter(file => !existsSync(join(cwd, file)));
    const findings = missing.map(file => ({ ...finding(file), sourceRef: `old.js::${file}`, filePath: 'diagnostic.js', line: 7 }));
    return [{ name: 'behavior', durationMs: 1, passed: !missing.length, findings, diagnostics: 'Missing a\nMissing b' }];
  };
  const resolved: string[] = [];
  f.hooks.resolver = async (a, { cwd }) => {
    for (const file of a.scope) {
      resolved.push(file);
      await writeFile(join(cwd, file), 'fixed');
    }
    return result.parse({ status: 'pass', summary: 'done', outputFiles: [...a.scope] });
  };
  const oracle = await f.run('oracle');
  expect(oracle.name).toBe('oracle');
  expect(resolved.sort()).toEqual(files);
});

it('falls back to non-regressing individual branches when a combined parallel batch regresses a passing gate', async () => {
  const f = await fixture(3, 3);
  let bFixedOnce = false;
  f.hooks.workspace = async ({ cwd }) => {
    const hasA = existsSync(join(cwd, 'a'));
    const hasB = existsSync(join(cwd, 'b'));
    const badB = hasB && readFileSync(join(cwd, 'b'), 'utf8') === 'regressive';
    return [
      { name: 'stable-gate', passed: !badB, durationMs: 1, diagnostics: badB ? 'regressed stable-gate' : '' },
      {
        name: 'missing-gate',
        passed: hasA && hasB && !badB,
        durationMs: 1,
        diagnostics: 'missing files',
        findings: [
          ...(!hasA ? [finding('a')] : []),
          ...(!hasB || badB ? [finding('b')] : []),
        ],
      },
    ];
  };
  f.hooks.resolver = async (a, { cwd }) => {
    for (const file of a.scope) {
      if (file === 'b' && !bFixedOnce) {
        bFixedOnce = true;
        await writeFile(join(cwd, 'b'), 'regressive');
      } else {
        await writeFile(join(cwd, file), 'good');
      }
    }
    return result.parse({ status: 'pass', summary: 'repaired', outputFiles: [...a.scope] });
  };

  const oracle = await f.run('oracle');
  expect(oracle.name).toBe('oracle');
  expect(bFixedOnce).toBe(true);
});

it('authorizes an opaque workspace failure with zero structured paths as a single workspace repair', async () => {
  const f = await fixture(3);
  f.options.workspace = true;
  f.options.opaque = true;
  const scopes: (readonly string[])[] = [];
  f.hooks.resolver = async (assignment, env) => {
    scopes.push(assignment.scope);
    for (const file of ['a', 'b']) await writeFile(join(env.cwd, file), 'repaired');
    return result.parse({ status: 'pass', summary: 'repaired opaque failure', outputFiles: ['a', 'b'] });
  };
  expect((await f.run('oracle')).name).toBe('oracle');
  expect(scopes).toEqual([['.']]);
});

it('pauses cleanly when Stage 4 verification budget exhausts and resumes once fixed', async () => {
  const f = await fixture(1);
  f.options.workspace = true;
  f.hooks.resolver = async () => result.parse({ status: 'pass', summary: 'no edit' });
  await expect(f.run('oracle')).rejects.toBeInstanceOf(VerificationBudgetPausedError);
  {
    using db = f.db();
    expect(checkpoint(db, 'oracle')).toBeUndefined();
    expect(readFacts(db).sessions.at(-1)?.outcome).toBe('paused');
  }
  f.options.workspace = false;
  const oracle = await f.run('oracle', 'resume');
  expect(oracle.name).toBe('oracle');
});

it('treats advisory gates as non-blocking while recording them in the ledger', async () => {
  const f = await fixture(2);
  f.hooks.workspace = async () => [
    { name: 'build', passed: true, severity: 'hard', diagnostics: '', durationMs: 1 },
    { name: 'lint', passed: false, severity: 'advisory', diagnostics: 'unused helper notice', durationMs: 1 },
  ];
  const oracle = await f.run('oracle');
  expect(oracle.name).toBe('oracle');
  using db = f.db();
  const facts = readFacts(db);
  expect(facts.gateRuns.some(g => g.gateName === 'lint' && g.severity === 'advisory' && !g.passed)).toBe(true);
});

it('separates configured test inputs from documentation evidence on the accepted workspace', async () => {
  const f = await fixture();
  f.spec.source.entryPoints.push('old.js');
  f.spec.source.assets.push({ path: 'cases.json', kind: 'fixture', role: 'fixture', notes: 'negative fractions' });
  f.spec.target.commands.test = 'node --test app.test.js';
  f.plan.finalization.tests.push('unused.test.js');
  await f.run('verified');
  const jobs: string[] = [];
  f.hooks.writer = async (a, env) => {
    jobs.push(`${a.role}:${a.job}`);
    const instructions = JSON.parse(a.instructions);
    expect(instructions.entryPoints).toEqual(['old.js']);
    expect(instructions.workspace).toEqual({ build: 'node --check src/index.js', test: 'node --test app.test.js', testRunner: 'node' });
    if (a.role === 'finalizer' && a.job === 'test') {
      expect(a.scope).toEqual(['app.test.js', 'unused.test.js']);
      expect(instructions.assets).toEqual(f.spec.source.assets);
      expect(instructions.owners).toEqual([{ paths: ['src/index.js'], obligations: ['behavior'] }]);
      expect(instructions.oracle).toBeNull();
      expect(instructions.workspaceChecks).toBeUndefined();
    } else {
      expect(a.scope).toEqual(['README.md']);
      expect(instructions.tests).toEqual(['app.test.js', 'unused.test.js']);
      expect(instructions.workspaceChecks).toEqual([{ name: 'checks', waiver: null }]);
      expect(a.instructions).not.toContain('cases.json');
      expect(a.instructions).not.toContain('diagnostic only');
    }
    for (const file of a.scope) await writeFile(join(env.cwd, file), a.role);
    return result.parse({ status: 'pass', summary: 'done', outputFiles: a.scope });
  };
  const final = await f.run('final', 'resume');
  expect(final.name).toBe('final');
  expect(jobs).toEqual(['finalizer:test', 'finalizer:docs']);
});

it('uses locked workspace commands and keeps oracle scenarios out of documentation claims', async () => {
  const { spec, plan } = await fixture();
  spec.target.language = 'rust';
  spec.oracle = { captureCommand: 'capture', verifyCommand: 'compare', differentialCommand: 'diff' };
  const finalization = {
    files: new Map([['Cargo.lock', true]]), scenarios: ['cases/negative'],
    checks: [{ name: 'workspace-test', waiver: 'no-runner' }],
  };
  const brief = { design: plan, finalization };
  const tester = jobContext('test', 'test-owners', brief, { scope: plan.finalization.tests, findings: [] }, spec);
  expect(JSON.parse(tester.instructions)).toMatchObject({
    workspace: { build: 'cargo build --locked --workspace', test: expect.stringContaining('test --locked') },
    oracle: { verify: 'compare', differential: 'diff', scenarios: ['cases/negative'] },
  });
  expect(tester.instructions).not.toContain('mutate');
  const docs = jobContext('docs', 'verified-examples', brief, { scope: plan.finalization.documentation, findings: [] }, spec);
  expect(JSON.parse(docs.instructions)).toMatchObject({ tests: [], workspaceChecks: finalization.checks });
  expect(docs.instructions).not.toContain('cases/negative');
});

it('repairs Stage 5 E2E reproducer failure while protecting the pinned test file', async () => {
  const f = await fixture();
  f.options.reproduce = true;
  let repaired = false;
  f.hooks.resolver = async (a, env) => {
    repaired = true;
    await writeFile(join(env.cwd, 'src/index.js'), 'resolver:fixed');
    return result.parse({ status: 'pass', summary: 'fixed production bug', outputFiles: ['src/index.js'] });
  };
  const final = await f.run('final');
  expect(final.name).toBe('final');
  expect(repaired).toBe(true);
  expect(repository(f.spec).show(final.commit, 'src/index.js')).toBe('resolver:fixed');
  expect(repository(f.spec).show(final.commit, 'app.test.js')).toBe('finalizer:app.test.js');
});

it('rejects a resolver modifying the pinned end-to-end reproducer test and leaves verified intact', async () => {
  const f = await fixture();
  f.spec.verification.maxWorkspaceVerifyRounds = 1;
  f.options.reproduce = true;
  f.hooks.resolver = async (_a, env) => {
    await writeFile(join(env.cwd, 'app.test.js'), 'removed assertion');
    return result.parse({ status: 'pass', summary: 'tampered with test', outputFiles: ['app.test.js'] });
  };
  await expect(f.run('final')).rejects.toThrow(/paused|protected|exhausted|reproducer/i);
  using db = f.db();
  expect(latestCheckpoint(db)?.name).toBe('verified');
  expect(checkpoint(db, 'final')).toBeUndefined();
});
