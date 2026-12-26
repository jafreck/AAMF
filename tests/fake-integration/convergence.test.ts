import { fixture, finding } from './scenarios/scripted-migration.ts';
import { repairExclusionCount, repairProbes } from '../shared/ledger-probes.ts';
import { existsSync, readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { result } from '../../src/contracts.ts';
import * as knowledge from '../../src/knowledge/index.ts';
import { retiredSourceObligationId, symbolId, validate } from '../../src/knowledge/plan.ts';
import { jobContext } from '../../src/policy/context.ts';
import { accepted, required } from '../../src/state/identity.ts';
import { readDiagnostics, readFacts } from '../../src/state/read-facts.ts';
import { readSpillovers } from '../../src/state/spillovers.ts';
import * as roundsState from '../../src/state/rounds.ts';

it('bounds large parity shards without losing a deletion, splitting a patch, or repeating completed discovery', async () => {
  const f = await fixture();
  f.plan.units[0].publicBoundary = true;
  f.spec.target.commands.unitBoundaryCheck = 'check-api';
  const deleted = 'src/index.js';
  const changes = new Map(Array.from({ length: 4 }, (_, i) =>
    [`src/new-${i}.js`, `// ${'界'.repeat(15_000)} end ${i}\n`] as const));
  const checks: string[] = [];
  f.hooks.workspace = async subject => {
    expect(subject.units).toMatchObject([{ id: 'lib', publicBoundary: true }]);
    checks.push(subject.scope);
    const passed = !existsSync(join(subject.cwd, deleted));
    return [{ name: 'behavior', passed, diagnostics: '', durationMs: 1, findings: passed ? [] : [finding('src')] }];
  };
  f.hooks.resolver = async (a, env) => {
    expect(a.architecture).toContain('Preserve fractions');
    expect(a.context).toContain('answer');
    expect(a.scope).toEqual(['src']);
    expect(a.evidence).toContain('behavior');
    expect(JSON.parse(a.evidence!).patch).toContain('implementer:src/index.js');
    await rm(join(env.cwd, deleted));
    for (const [file, text] of changes) await writeFile(join(env.cwd, file), text);
    return result.parse({ status: 'pass', summary: 'replaced module', outputFiles: [deleted, ...changes.keys()] });
  };
  const paths: string[] = [];
  let interrupt = true;
  f.hooks.shard = async a => {
    const { shard, sourceParity } = JSON.parse(a.instructions) as { shard: string; sourceParity: Record<string, string> };
    expect(Buffer.byteLength(JSON.stringify(a))).toBeLessThan(120 * 1024);
    if (shard.startsWith('workspace') && a.job === 'discovery') {
      const [entries, ...patches] = a.evidence!.split('\n');
      expect(JSON.parse(entries).map(([file]: [string]) => file)).toEqual(a.scope);
      for (const item of patches) {
        const { key, patch, delta } = JSON.parse(item);
        expect(sourceParity[key]).toBe(delta.path);
        expect(a.scope).toContain(delta.path);
        if (delta.path === deleted) {
          expect(delta.after).toBeNull();
          expect(patch).toContain('-implementer:src/index.js');
        } else expect(patch).toContain(`+${changes.get(delta.path)}`);
        paths.push(delta.path);
      }
    }
    if (interrupt && a.job === 'verdict' && shard.startsWith('workspace') && a.scope.includes('src/new-3.js')) {
      return result.parse({ status: 'pass', summary: 'skipped file', checkedFiles: [] });
    }
    return result.parse({ status: 'pass', summary: 'checked', checkedFiles: a.scope, witnessed: a.obligations,
      citations: a.obligations.map(id => ({ id, path: sourceParity[id] ?? a.scope[0], reason: 'Reviewed patch' })) });
  };
  await expect(f.run('verified')).rejects.toThrow(/coverage/);
  interrupt = false;
  const verified = await f.run('verified', 'resume');
  expect(paths.sort()).toEqual([deleted, ...changes.keys()].sort());
  expect(checks).toContain('workspace');
  expect(checks).toContain('cold');
  using db = f.db();
  const owners = readFacts(db).settlements
    .filter(row => row.attempt === verified.attempt && row.kind === 'review');
  expect(new Set(owners.map(row => row.obligation)).size).toBe(paths.length);
  expect(new Set(owners.map(row => row.shard)).size).toBeGreaterThan(1);
});

it('preserves confirmed repairs but rejects wrong-shard claims and citations against a different deliverable', async () => {
  const f = await fixture();
  const { source } = f.spec;
  source.assets.push({ path: 'original.bin', targetPath: 'fixture.bin', kind: 'binary', role: 'deliverable' });
  vi.spyOn(knowledge, 'readBoundFile').mockImplementation(async (_, file) => {
    expect(file).toBe('original.bin');
    return { bytes: Buffer.from([0, 255, 17]), executable: false };
  });
  let wrongOwner = true;
  f.hooks.shard = async (a, env) => {
    const { shard, sourceParity } = JSON.parse(a.instructions) as { shard: string; sourceParity: Record<string, string> };
    const repaired = existsSync(join(env.cwd, 'left'));
    const answer = { status: 'pass', summary: 'inspected', checkedFiles: a.scope };
    if (!repaired && shard === 'unit:lib') {
      return result.parse({ ...answer, status: 'failed', findings: [{ ...finding('left'), obligations: ['behavior'] }] });
    }
    if (repaired && shard === 'workspace' && a.job === 'discovery' && wrongOwner) {
      return result.parse({ ...answer, witnessed: ['behavior'] });
    }
    const wrongPath = repaired && shard === 'workspace' && a.job === 'verdict' && !wrongOwner;
    return result.parse({ ...answer, witnessed: a.obligations, citations: a.obligations.map(id => ({
      id, path: wrongPath ? 'left' : sourceParity[id] ?? a.scope[0], reason: 'Inspected parity',
    })) });
  };
  await expect(f.run('verified')).rejects.toThrow(/outside assignment/);
  {
    using db = f.db();
    expect(required(db).name).toBe('parity:1');
    expect(accepted(db, 'verified')).toBeUndefined();
    expect(readFacts(db).reviews.filter(row => row.blockers > 0).map(({ shard, blockers }) => ({ shard, blockers })))
      .toEqual([{ shard: 'unit:lib', blockers: 1 }]);
  }
  wrongOwner = false;
  await expect(f.run('verified', 'resume')).rejects.toThrow(/Missing checked citation/);
  delete f.hooks.shard;
  const verified = await f.run('verified', 'resume');
  expect(f.logs.filter(line => line === 'repair:left')).toHaveLength(1);
  using db = f.db();
  expect(readFacts(db).settlements.filter(row => row.attempt === verified.attempt && row.shard === 'workspace'
    && row.kind === 'review' && row.status === 'satisfied')).toHaveLength(2);
});

it('keeps shared gate output out of sibling workspace repairs while preserving reported identities', async () => {
  const f = await fixture();
  const files = ['a', 'b'];
  f.hooks.workspace = async ({ cwd }) => {
    const missing = files.filter(file => !existsSync(join(cwd, file)));
    const findings = missing.map(file => ({ ...finding(file), sourceRef: `old.js::${file}`, filePath: 'diagnostic.js', line: 7 }));
    return [{ name: 'behavior', durationMs: 1, passed: !missing.length, findings, diagnostics: 'Missing a\nMissing b\nshared log' }];
  };
  const resolved: string[] = [];
  f.hooks.resolver = async (a, { cwd }) => {
    const [file] = a.scope;
    resolved.push(file);
    expect(a.findings).toMatchObject([{ rawId: file, sourceRef: `old.js::${file}`, filePath: 'diagnostic.js', line: 7, message: `Missing ${file}` }]);
    expect(a.findings).toHaveLength(1);
    expect(a.evidence).not.toContain('shared log');
    expect(JSON.parse(a.evidence!).gates).toMatchObject([{ gate: 'behavior', log: expect.any(String), subject: a.target }]);
    await writeFile(join(cwd, file), 'fixed');
    return result.parse({ status: 'pass', summary: 'done', outputFiles: [file] });
  };
  await f.run('oracle');
  expect(resolved.sort()).toEqual(files);
});

it('regroups only authorized scope requests, stops after two stalled rounds and resumes the pending group', async () => {
  const f = await fixture(8, 1);
  f.options.workspace = true;
  f.hooks.resolver = async a => {
    if (a.scope.length > 1) return result.parse({ status: 'failed', summary: 'incorrect output' });
    return result.parse({
      status: 'failed', summary: 'needs another file',
      scopeRequests: [{ id: a.findings[0].id, paths: [a.scope[0] === 'a' ? 'b' : 'outside'], reason: 'shared invariant' }],
    });
  };
  await expect(f.run('oracle')).rejects.toThrow(/two rounds without progress/);
  {
    using db = f.db();
    const facts = readFacts(db);
    expect(readDiagnostics(db).repairScopes.map(row => row.approved).sort((a, b) => a - b)).toEqual([0, 1]);
    expect([...facts.failures].sort((a, b) => a.round - b.round).map(row => row.conclusion))
      .toEqual(['expanded', 'stalled', 'stalled', null]);
    expect(required(db).name).toBe('publish:lib');
  }
  f.hooks.resolver = async (a, env) => {
    expect(a.scope).toEqual(['a', 'b']);
    expect(a.previous?.error).toContain('incorrect output');
    for (const file of a.scope) await writeFile(join(env.cwd, file), 'repaired');
    return result.parse({ status: 'pass', summary: 'paired repair', outputFiles: a.scope });
  };
  expect((await f.run('oracle', 'resume')).name).toBe('oracle');
});

it('stops after four edited comparisons despite changes in diagnostic text and gate order', async () => {
  const f = await fixture(8);
  let attempt = 0;
  f.hooks.workspace = async () => {
    const checks = ['behavior', 'compatibility'].map(name => ({
      name, passed: false, exitCode: 1, durationMs: attempt, diagnostics: `Failure at ${attempt}`,
      findings: [{ ...finding('a'), severity: 'major' as const, category: 'mismatch', message: `Mismatch ${attempt}` }],
    }));
    return attempt % 2 ? checks.reverse() : checks;
  };
  f.hooks.resolver = async (_, env) => {
    await writeFile(join(env.cwd, 'a'), `attempt ${++attempt}`);
    return result.parse({ status: 'pass', summary: 'changed', outputFiles: ['a'] });
  };
  await expect(f.run('oracle')).rejects.toThrow(/four unchanged failures after edits/);
  using db = f.db();
  expect(attempt).toBe(4);
  expect(db.prepare('SELECT count(DISTINCT signature) n FROM workspace_failures').get()?.n).toBe(1);
  expect(accepted(db, 'oracle')).toBeUndefined();
});

it('recovers a pinned resolver edit interrupted before its round link without repeating the writer', async () => {
  const f = await fixture(3, 1);
  f.options.workspace = true;
  const link = vi.spyOn(roundsState, 'recordResolution').mockImplementationOnce(() => {
    throw new Error('interrupted before round link');
  });
  try {
    await expect(f.run('oracle')).rejects.toThrow(/interrupted before round link/);
  } finally {
    link.mockRestore();
  }
  expect((await f.run('oracle', 'resume')).name).toBe('oracle');
  using db = f.db();
  expect(f.logs.filter(line => line === 'workspace:a')).toHaveLength(1);
  expect(readFacts(db).packages.filter(row => row.acceptance !== null)).toHaveLength(2);
});

it('retains admitted red-baseline progress without granting oracle after a later regression', async () => {
  const f = await fixture(2);
  f.options.workspace = f.options.regress = true;
  await expect(f.run('oracle')).rejects.toThrow(/exhausted/);
  {
    using db = f.db();
    expect(required(db).name).toMatch(/^progress:/);
    expect(accepted(db, 'oracle')).toBeUndefined();
    expect([...readFacts(db).admissions].sort((a, b) => a.attempt - b.attempt).map(row => row.admitted))
      .toEqual([1, 0]);
  }
  f.options.regress = false;
  expect((await f.run('oracle', 'resume')).name).toBe('oracle');
  expect(f.logs.filter(line => line === 'workspace:a')).toHaveLength(1);
  const verified = await f.run('verified', 'resume');
  using db = f.db();
  expect(readFacts(db).settlements.filter(row => row.attempt === verified.attempt && row.kind === 'review'
    && row.shard === 'workspace' && row.status === 'satisfied')).toHaveLength(2);
});

it('does not spend a nonexistent repair round when explicit findings reach the round limit', async () => {
  const f = await fixture(1);
  f.options.workspace = true;
  await expect(f.run('oracle')).rejects.toThrow(/limit of 1/);
  expect(f.logs.some(line => line.startsWith('workspace:'))).toBe(false);
});

it('authorizes an opaque workspace failure within the frozen workspace scope', async () => {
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

it('rejects combined-only failures without blaming either individual package', async () => {
  const f = await fixture(2);
  f.options.combined = true;
  await expect(f.run('verified')).rejects.toThrow(/exhausted/);
  using db = f.db();
  expect(required(db).name).toBe('oracle');
  expect(repairProbes(db).filter(row => row.kind.startsWith('isolated:'))).toHaveLength(2);
  expect(repairExclusionCount(db)).toBe(0);
});

it('does not let a passing oracle or broad review certify undeclared binary changes', async () => {
  const f = await fixture();
  f.options.workspace = f.options.binary = true;
  await expect(f.run('verified')).rejects.toThrow(/opaque deliverable provenance/);
  using db = f.db();
  expect(required(db).name).toBe('oracle');
  expect(accepted(db, 'verified')).toBeUndefined();
});

it('requires every shard and rejects finalization without the planned artifacts', async () => {
  const f = await fixture();
  f.options.failShard = f.options.noEdit = true;
  await expect(f.run('verified')).rejects.toThrow(/coverage/);
  f.options.failShard = false;
  const verified = await f.run('verified', 'resume');
  await expect(f.run('final', 'resume')).rejects.toThrow(/Finalization is missing planned files: README\.md, app\.test\.js/);
  using db = f.db();
  expect(required(db)).toEqual(verified);
  expect(accepted(db, 'final')).toBeUndefined();
});

it('does not settle cited witnesses on a failed shard with only advisory findings', async () => {
  const f = await fixture();
  f.hooks.shard = async a => {
    const failed = a.job === 'verdict' && a.obligations.includes('behavior');
    return result.parse({
      status: failed ? 'failed' : 'pass', summary: 'review', checkedFiles: a.scope, witnessed: a.obligations,
      citations: a.obligations.map(id => ({ id, path: a.scope[0], reason: 'checked' })),
      findings: failed ? [{ ...finding('note'), paths: ['src/index.js'], severity: 'minor' }] : [],
    });
  };
  await expect(f.run('verified')).rejects.toThrow(/incomplete review/);
  using db = f.db();
  expect(required(db).name).toBe('oracle');
  expect(readFacts(db).settlements.filter(row => row.status === 'satisfied')).toEqual([]);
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
  await f.run('final', 'resume');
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

it('rejects a test failure with an unrelated identity before granting repair authority', async () => {
  const f = await fixture();
  f.options.reproduce = f.options.wrongTest = true;
  await expect(f.run('final')).rejects.toThrow('Missing: "different" in "app.test.js"; unexpected: "fractional" in "app.test.js"');
  expect(f.logs.filter(line => line.startsWith('repair:'))).toEqual([]);
});

it.each(['app.test.js', 'package.json'])('denies end-to-end repair expansion to %s', async path => {
  const f = await fixture();
  f.options.reproduce = true;
  f.hooks.resolver = async a => result.parse({
    status: 'failed', summary: 'request', scopeRequests: [
      { id: a.findings[0].id, paths: [path], reason: 'change test environment' },
    ],
  });
  await expect(f.run('final')).rejects.toThrow(/round limit/);
  using db = f.db();
  expect(readDiagnostics(db).repairScopes.map(row => row.approved)).toEqual([0]);
  expect(required(db).name).toBe('verified');
});

it('reopens a recurring assertion on the retained candidate without duplicating its finding', async () => {
  const f = await fixture();
  f.spec.verification.maxFinalRetries = 2;
  f.options.reproduce = true;
  const attempts: number[] = [];
  f.hooks.resolver = async (assignment, env) => {
    const file = join(env.cwd, 'src/index.js');
    attempts.push(assignment.attempt);
    expect(assignment.findings).toMatchObject([{ test: { path: 'app.test.js', name: 'fractional' } }]);
    if (attempts.length === 2) expect(readFileSync(file, 'utf8')).toBe('still wrong');
    await writeFile(file, attempts.length === 1 ? 'still wrong' : 'resolver:fixed');
    return result.parse({ status: 'pass', summary: 'attempted repair', outputFiles: ['src/index.js'] });
  };
  expect((await f.run('final')).name).toBe('final');
  expect(attempts).toEqual([2, 3]);
  using db = f.db();
  expect(readFacts(db).confirmations).toHaveLength(1);
});

it('rejects a resolver replacing the independently reproduced test and leaves verified head intact', async () => {
  const f = await fixture();
  f.options.reproduce = true;
  f.hooks.resolver = async (a, env) => {
    expect(a.scope).toEqual(['src/index.js']);
    expect(a.evidence).toContain('fractional');
    await writeFile(join(env.cwd, 'app.test.js'), 'removed assertion');
    return result.parse({ status: 'pass', summary: 'changed', outputFiles: ['app.test.js'] });
  };
  await expect(f.run('final')).rejects.toThrow(/reproducer|protected|scope/i);
  using db = f.db();
  expect(required(db).name).toBe('verified');
  expect(repairProbes(db).filter(row => row.kind === 'reproduction' && row.ended !== null)).toHaveLength(1);
  expect(accepted(db, 'final')).toBeUndefined();
});

it('admits a repair that exposes a later gate and repairs the newly exposed failure next', async () => {
  const f = await fixture(4);
  f.options.workspace = true;
  f.hooks.workspace = async subject => {
    const body = readFileSync(join(subject.cwd, 'src/index.js'), 'utf8');
    const build = body.startsWith('resolver:')
      ? { name: 'build', passed: true, diagnostics: '', durationMs: 1 }
      : { name: 'build', passed: false, exitCode: 1, diagnostics: 'build failed', durationMs: 1, findings: [finding('src')] };
    if (!build.passed) return [build];
    if (body !== 'resolver:tests') {
      return [build, { name: 'tests', passed: false, exitCode: 1, diagnostics: 'tests failed', durationMs: 1, findings: [finding('src')] }];
    }
    return [build, { name: 'tests', passed: true, diagnostics: '', durationMs: 1 }];
  };
  const edits: string[] = [];
  f.hooks.resolver = async (assignment, env) => {
    const body = readFileSync(join(env.cwd, 'src/index.js'), 'utf8');
    const next = body.startsWith('resolver:') ? 'resolver:tests' : 'resolver:build';
    edits.push(next);
    await writeFile(join(env.cwd, 'src/index.js'), next);
    return result.parse({ status: 'pass', summary: 'fixed gate', outputFiles: ['src/index.js'] });
  };
  expect((await f.run('oracle')).name).toBe('oracle');
  expect(edits).toEqual(['resolver:build', 'resolver:tests']);
  using db = f.db();
  expect([...readFacts(db).admissions].sort((a, b) => a.attempt - b.attempt).map(row => row.admitted))
    .toEqual([1, 1]);
});

it('admits a same-id finding whose severity improved after repair', async () => {
  const f = await fixture(4);
  f.options.workspace = true;
  f.hooks.workspace = async subject => {
    const body = readFileSync(join(subject.cwd, 'src/index.js'), 'utf8');
    if (body === 'fixed') return [{ name: 'behavior', passed: true, diagnostics: '', durationMs: 1 }];
    return [{ name: 'behavior', passed: false, exitCode: 1, diagnostics: 'mismatch', durationMs: 1,
      findings: [{ ...finding('src'), severity: body.startsWith('resolver:') ? 'minor' : 'major', category: 'mismatch' }] }];
  };
  let calls = 0;
  f.hooks.resolver = async (assignment, env) => {
    calls++;
    await writeFile(join(env.cwd, 'src/index.js'), calls === 1 ? 'resolver:minor' : 'fixed');
    return result.parse({ status: 'pass', summary: 'improved mismatch', outputFiles: ['src/index.js'] });
  };
  expect((await f.run('oracle')).name).toBe('oracle');
  expect(calls).toBe(2);
  using db = f.db();
  expect([...readFacts(db).admissions].sort((a, b) => a.attempt - b.attempt).map(row => row.admitted))
    .toEqual([1, 1]);
});

it('stops with unchanged failures when edited and stalled rounds alternate', async () => {
  const f = await fixture(8);
  let calls = 0;
  f.hooks.workspace = async () => [{ name: 'behavior', passed: false, exitCode: 1, diagnostics: 'same', durationMs: 1,
    findings: [finding('src')] }];
  f.hooks.resolver = async (assignment, env) => {
    calls++;
    if (calls % 2 === 0) return result.parse({ status: 'failed', summary: 'made no edit' });
    await writeFile(join(env.cwd, 'src/index.js'), `no-progress-${calls}`);
    return result.parse({ status: 'pass', summary: 'edited', outputFiles: ['src/index.js'] });
  };
  await expect(f.run('oracle')).rejects.toThrow(/four unchanged failures after edits/);
  expect(calls).toBeLessThan(8);
});

it('accepts stage 4 resolver edits within scope when outputFiles is omitted and runs discovery once per pass', async () => {
  const f = await fixture();
  f.options.workspace = true;
  f.hooks.resolver = async (a, env) => {
    for (const file of a.scope) await writeFile(join(env.cwd, file), 'fixed');
    return result.parse({ status: 'pass', summary: 'fixed without outputFiles' });
  };
  await f.run('verified');
  const discoveries = f.logs.filter(entry => entry.startsWith('discovery:'));
  const verdicts = f.logs.filter(entry => entry.startsWith('verdict:'));
  expect(discoveries.length).toBeGreaterThan(0);
  expect(verdicts.length).toBeGreaterThan(0);
  expect(new Set(discoveries).size).toBe(discoveries.length);
});

it('audits unreferenced retiredSources only on the owning workspace parity shard and settles citations', async () => {
  const f = await fixture();
  const retired = { path: 'jvm/Platform.java', reason: 'JVM-only sun.misc.Unsafe helper' };
  const retiredId = retiredSourceObligationId(retired.path);
  f.sourceFiles.push(retired.path);
  f.plan.retiredSources = [retired];
  const seen: { shard: string; obligations: readonly string[]; retiredSources?: { path: string; reason: string }[] }[] = [];
  let dropCitation = true;
  f.hooks.shard = async a => {
    const parsed = JSON.parse(a.instructions) as {
      shard: string;
      sourceParity: Record<string, string>;
      retiredSources?: { path: string; reason: string }[];
    };
    seen.push({ shard: parsed.shard, obligations: a.obligations, retiredSources: parsed.retiredSources });
    const citations = a.obligations
      .filter(id => !(dropCitation && a.job === 'verdict' && id === retiredId))
      .map(id => ({ id, path: parsed.sourceParity[id] ?? a.scope[0], reason: 'Verified retirement' }));
    return result.parse({
      status: 'pass', summary: 'checked', checkedFiles: a.scope, witnessed: a.obligations, citations,
    });
  };
  await expect(f.run('verified')).rejects.toThrow(/Invalid or missing citation/);
  const workspaceSeen = seen.find(entry => entry.shard === 'workspace');
  expect(workspaceSeen?.obligations).toContain(retiredId);
  expect(workspaceSeen?.retiredSources).toEqual([retired]);
  expect(seen.filter(entry => entry.shard !== 'workspace').every(entry => entry.retiredSources === undefined)).toBe(true);
  dropCitation = false;
  const verified = await f.run('verified', 'resume');
  using db = f.db();
  expect(readFacts(db).settlements.find(row => row.attempt === verified.attempt && row.obligation === retiredId)?.status)
    .toBe('satisfied');
});

it('preserves retired-source obligation through repair when an auditor rejects a retirement', async () => {
  const f = await fixture();
  const retired = { path: 'jvm/Platform.java', reason: 'Incorrectly retired helper' };
  const retiredId = retiredSourceObligationId(retired.path);
  f.sourceFiles.push(retired.path);
  f.plan.retiredSources = [retired];
  let rejectedOnce = false;
  f.hooks.shard = async a => {
    const parsed = JSON.parse(a.instructions) as {
      shard: string;
      sourceParity: Record<string, string>;
    };
    if (!rejectedOnce && a.job === 'discovery' && a.obligations.includes(retiredId)) {
      rejectedOnce = true;
      return result.parse({
        status: 'failed', summary: 'retirement dropped required behavior', checkedFiles: a.scope,
        findings: [{
          id: 'bad-retirement', message: 'Platform helper behavior was dropped', paths: ['src/index.js'],
          severity: 'major', obligations: [retiredId],
        }],
      });
    }
    return result.parse({
      status: 'pass', summary: 'checked', checkedFiles: a.scope, witnessed: a.obligations,
      citations: a.obligations.map(id => ({ id, path: parsed.sourceParity[id] ?? a.scope[0], reason: 'Verified' })),
    });
  };
  await f.run('verified');
  using db = f.db();
  const row = readFacts(db).findings.find(item => item.code.startsWith('parity-'));
  expect(JSON.parse(String(row?.obligations))).toEqual([retiredId]);
});

it('audits symbol-level retiredSources on the owning unit parity shard and settles citations', async () => {
  const f = await fixture();
  const file = f.sourceFiles[0];
  const keep = { id: symbolId(file, { kind: 'function', name: 'keep', signature: null, startLine: 1 }), name: 'keep', kind: 'function', signature: null, startLine: 1, endLine: 5 };
  const drop = { id: symbolId(file, { kind: 'function', name: 'jvmHook', signature: null, startLine: 6 }), name: 'jvmHook', kind: 'function', signature: null, startLine: 6, endLine: 10 };
  const retired = { path: file, symbolId: drop.id, reason: 'JVM-only hook inside migrated file' };
  const retiredId = retiredSourceObligationId(retired.path, retired.symbolId);
  f.plan.retiredSources = [retired];
  const spy = vi.spyOn(knowledge, 'validatePlan').mockImplementation((spec, source, plan) => validate(spec, source, plan, {
    lines: new Map([[file, 10]]),
    declarations: new Map([[file, [keep, drop]]]),
    edges: [],
  }));
  const seen: { shard: string; obligations: readonly string[]; retiredSources?: { path: string; symbolId?: string; reason: string }[] }[] = [];
  f.hooks.shard = async a => {
    const parsed = JSON.parse(a.instructions) as {
      shard: string;
      sourceParity: Record<string, string>;
      retiredSources?: { path: string; symbolId?: string; reason: string }[];
    };
    seen.push({ shard: parsed.shard, obligations: a.obligations, retiredSources: parsed.retiredSources });
    return result.parse({
      status: 'pass', summary: 'checked', checkedFiles: a.scope, witnessed: a.obligations,
      citations: a.obligations.map(id => ({ id, path: parsed.sourceParity[id] ?? a.scope[0], reason: 'Verified retirement' })),
    });
  };
  try {
    const verified = await f.run('verified');
    const unitSeen = seen.find(entry => entry.shard === `unit:${f.plan.units[0].id}`);
    expect(unitSeen?.obligations).toContain(retiredId);
    expect(unitSeen?.retiredSources).toEqual([retired]);
    expect(seen.filter(entry => entry.shard === 'workspace').every(entry => entry.retiredSources === undefined)).toBe(true);
    using db = f.db();
    expect(db.prepare('SELECT status FROM shard_settlements WHERE attempt=? AND obligation=?')
      .get(verified.attempt, retiredId)).toEqual({ status: 'satisfied' });
  } finally {
    spy.mockRestore();
  }
});

it('records Stage 4 resolver spillover and affected units on admission', async () => {
  const f = await fixture();
  let fixed = false;
  f.hooks.workspace = async () => fixed
    ? [{ name: 'behavior', passed: true, diagnostics: '', durationMs: 1 }]
    : [{ name: 'behavior', passed: false, diagnostics: 'broken', durationMs: 1, findings: [{ ...finding('src'), paths: ['src/index.js'] }] }];
  f.hooks.resolver = async (a, env) => {
    fixed = true;
    await writeFile(join(env.cwd, 'src/index.js'), 'fixed');
    await writeFile(join(env.cwd, 'stage4-spillover.cfg'), 'ok');
    return result.parse({ status: 'pass', summary: 'fixed with spillover', outputFiles: ['src/index.js', 'stage4-spillover.cfg'] });
  };
  await f.run('oracle');
  using db = f.db();
  const progress = readFacts(db).attempts.find(row => row.name.startsWith('progress:') && row.outcome === 'accepted')!;
  expect(readSpillovers(db, progress.id)).toMatchObject({
    spillovers: [{ role: 'resolver', paths: ['stage4-spillover.cfg'] }],
  });
});
