import { fixture, task, unit } from './units-fixture.ts';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { checked } from '../../src/agents/protocol.ts';
import { result } from '../../src/contracts.ts';
import { decide } from '../../src/migration/operations.ts';
import { accepted } from '../../src/state/identity.ts';
import { reconciledPaths } from '../../src/state/work.ts';
import { PreimageConflictError } from '../../src/workspace/index.ts';
import { planned } from '../shared/operations.ts';

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

it('lands concurrent Stage 3 units editing different manifests via the reconcile hook without Cargo.lock conflict', async () => {
  const f = await fixture([
    { ...unit('alpha'), tasks: [task('make-alpha', 'alpha')] },
    { ...unit('beta'), tasks: [task('make-beta', 'beta')] },
    unit('top', ['alpha', 'beta']),
  ], 1, 2, 'rust');
  const reconciledCalls: string[][] = [];
  const seenLocks: string[] = [];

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

  f.intercept.verify = async ({ scope, cwd }) => {
    if (scope === 'unit') {
      seenLocks.push(await readFile(join(cwd, 'Cargo.lock'), 'utf8'));
    }
    return [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }];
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
  expect(reconciledCalls).toEqual([
    ['alpha/Cargo.toml', 'alpha/lib.rs'],
    ['beta/Cargo.toml', 'beta/lib.rs'],
    ['top/module'],
  ]);
  expect(f.show(head.commit, 'Cargo.lock')).toBe('lock:\nname = "alpha"\n\nname = "beta"\n');
  expect(seenLocks.some(content => content.includes('name = "alpha"') && !content.includes('name = "beta"'))).toBe(true);
  expect(seenLocks.some(content => content.includes('name = "alpha"') && content.includes('name = "beta"'))).toBe(true);
  using db = f.read();
  expect(accepted(db, 'publish:alpha')).toBeDefined();
  expect(accepted(db, 'publish:beta')).toBeDefined();
  expect(accepted(db, 'publish:top')).toBeDefined();
  expect(reconciledPaths(db, accepted(db, 'publish:alpha')!.attempt)).toEqual(['Cargo.lock']);
  expect(reconciledPaths(db, accepted(db, 'publish:beta')!.attempt)).toEqual(['Cargo.lock']);
});

it('persists reconciledPaths across crash-resume after audit interruption', async () => {
  const f = await fixture([{ ...unit('alpha'), tasks: [task('make-alpha', 'alpha')] }], 1, 1, 'rust');
  const abort = new AbortController();
  let reconcileCount = 0;

  f.intercept.reconcile = async (cwd, changedPaths) => {
    reconcileCount++;
    if (!changedPaths.some(file => file.endsWith('Cargo.toml'))) return [];
    await writeFile(join(cwd, 'Cargo.lock'), 'lock:\nname = "alpha"\n');
    return ['Cargo.lock'];
  };
  f.intercept.auditor = async a => {
    if (a.scope.includes('alpha/Cargo.toml') && !abort.signal.aborted && reconcileCount > 0) {
      abort.abort();
      throw new Error('interrupted during audit');
    }
    return undefined;
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      await writeFile(join(cwd, 'Cargo.toml'), '[workspace]\nmembers = ["alpha"]\n');
      await writeFile(join(cwd, 'Cargo.lock'), 'lock:\ninitial\n');
      return result.parse({ status: 'pass', summary: 'scaffolded', outputFiles: ['Cargo.toml', 'Cargo.lock'] });
    }
    if (a.role === 'resolver') {
      return result.parse({ status: 'pass', summary: 'retry reconcile', outputFiles: [] });
    }
    if (a.job === 'task' && a.scope[0] === 'alpha') {
      await mkdir(join(cwd, 'alpha'), { recursive: true });
      await writeFile(join(cwd, 'alpha/Cargo.toml'), 'name = "alpha"\n');
      await writeFile(join(cwd, 'alpha/lib.rs'), 'pub fn alpha() {}\n');
      return result.parse({ status: 'pass', summary: 'ok', outputFiles: ['alpha/Cargo.toml', 'alpha/lib.rs'] });
    }
    return undefined;
  };

  await expect(f.execute('run', 'unit:alpha', abort.signal)).rejects.toThrow();
  const countBeforeResume = reconcileCount;
  const head = await f.execute('resume', 'unit:alpha');
  expect(reconcileCount).toBe(countBeforeResume);
  expect(f.show(head.commit, 'Cargo.lock')).toBe('lock:\nname = "alpha"\n');
  using db = f.read();
  expect(reconciledPaths(db, accepted(db, 'publish:alpha')!.attempt)).toEqual(['Cargo.lock']);
});

it('handles reconcile failures cleanly and succeeds on retry', async () => {
  const f = await fixture([{ ...unit('alpha'), tasks: [task('make-alpha', 'alpha')] }], 1, 1, 'rust');
  f.spec.verification.maxUnitRetries = 1;
  let attempts = 0;

  f.intercept.reconcile = async (cwd, changedPaths) => {
    if (!changedPaths.some(file => file.endsWith('Cargo.toml'))) return [];
    if (attempts++ === 0) throw new Error('offline cache missing crate');
    await writeFile(join(cwd, 'Cargo.lock'), 'lock:\nresolved\n');
    return ['Cargo.lock'];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      await writeFile(join(cwd, 'Cargo.toml'), '[workspace]\nmembers = ["alpha"]\n');
      await writeFile(join(cwd, 'Cargo.lock'), 'lock:\ninitial\n');
      return result.parse({ status: 'pass', summary: 'scaffolded', outputFiles: ['Cargo.toml', 'Cargo.lock'] });
    }
    if (a.role === 'resolver') {
      await writeFile(join(cwd, 'alpha/Cargo.toml'), 'name = "alpha"\n# fixed\n');
      return result.parse({ status: 'pass', summary: 'fixed manifest for reconcile', outputFiles: ['alpha/Cargo.toml'] });
    }
    if (a.job === 'task' && a.scope[0] === 'alpha') {
      await mkdir(join(cwd, 'alpha'), { recursive: true });
      await writeFile(join(cwd, 'alpha/Cargo.toml'), 'name = "alpha"\n');
      return result.parse({ status: 'pass', summary: 'ok', outputFiles: ['alpha/Cargo.toml'] });
    }
    return undefined;
  };

  const head = await f.execute('run', 'unit:alpha');
  expect(attempts).toBe(2);
  expect(f.show(head.commit, 'Cargo.lock')).toBe('lock:\nresolved\n');
});

async function seedMergeScenario(
  baseFiles: Record<string, string>,
  currentFiles: Record<string, string>,
  incomingFiles: Record<string, string>,
  incomingStream = 'private:incoming',
) {
  const { s, change, plan, signal } = await planned();
  const writeAll = async (cwd: string, map: Record<string, string>) => {
    for (const [file, content] of Object.entries(map)) {
      await mkdir(join(cwd, file, '..'), { recursive: true });
      await writeFile(join(cwd, file), content);
    }
  };
  const baseDecision = await decide({
    ...s,
    verify: async ({ scope }) => [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }],
  }, {
    ...change, name: 'seed', stream: 'head', policy: 'task', stage: 3, scope: Object.keys(baseFiles),
    role: undefined, job: undefined, findings: undefined, selection: { obligations: [] },
    author: cwd => writeAll(cwd, baseFiles),
    effects: { disposition: 'publish' },
  }, { maxAttempts: 1 }, signal);

  const incoming = await decide({
    ...s,
    verify: async ({ scope }) => [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }],
  }, {
    ...change, name: 'incoming', base: baseDecision, stream: incomingStream, policy: 'task', stage: 3,
    scope: Object.keys(incomingFiles),
    role: undefined, job: undefined, findings: undefined, selection: { obligations: [] },
    author: cwd => writeAll(cwd, incomingFiles),
    effects: { disposition: 'retain' },
  }, { maxAttempts: 1 }, signal);

  const ontoDecision = await decide({
    ...s,
    verify: async ({ scope }) => [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }],
  }, {
    ...change, name: 'onto', base: baseDecision, stream: 'head', policy: 'task', stage: 3,
    scope: Object.keys(currentFiles),
    role: undefined, job: undefined, findings: undefined, selection: { obligations: [] },
    author: cwd => writeAll(cwd, currentFiles),
    effects: { disposition: 'publish' },
  }, { maxAttempts: 1 }, signal);

  return { s, change, plan, signal, baseDecision, ontoDecision, incoming };
}

it('regenerates declared lockfile instead of throwing PreimageConflictError when both units edit it directly', async () => {
  const { s, change, plan, signal, baseDecision, ontoDecision, incoming } = await seedMergeScenario(
    { 'package-lock.json': '{"lock":"v0"}\n', 'api/package.json': '{"name":"api"}\n' },
    { 'package-lock.json': '{"lock":"onto"}\n', 'other/package.json': '{"name":"other"}\n' },
    { 'package-lock.json': '{"lock":"incoming"}\n', 'api/package.json': '{"name":"api","version":"2"}\n' },
    'private:unit:api',
  );

  const merged = await decide({
    ...s,
    verify: async ({ scope }) => [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }],
    reconcile: async cwd => {
      await writeFile(join(cwd, 'package-lock.json'), '{"lock":"regenerated"}\n');
      return ['package-lock.json'];
    },
    dispatch: checked(async a => result.parse({
      status: 'pass', summary: 'ok', checkedFiles: a.scope, witnessed: a.obligations,
      citations: a.obligations.map(id => ({ id, path: a.scope[0], reason: 'checked' })),
    })),
  }, {
    ...change, base: ontoDecision, stream: 'head', policy: 'unit', stage: 3, name: 'publish:api',
    role: undefined, job: undefined, unit: plan.units[0],
    dependencies: ['private:unit:api'],
    scope: ['api'], deltas: [{ from: baseDecision, to: incoming }],
    merge: true, reconcile: true, findings: undefined, selection: { obligations: [] },
    effects: { disposition: 'publish', boundary: 'cut:api', units: ['api'] },
  }, { maxAttempts: 1 }, signal);

  await s.git.checkout(merged, async cwd => {
    expect(await readFile(join(cwd, 'package-lock.json'), 'utf8')).toBe('{"lock":"regenerated"}\n');
  });
});

it('cleanly three-way merges non-overlapping edits on a shared file without invoking a resolver', async () => {
  const { s, change, signal, baseDecision, ontoDecision, incoming } = await seedMergeScenario(
    { 'shared.txt': 'line1\nline2\nline3\nline4\nline5\n' },
    { 'shared.txt': 'line1\nline2\nline3\nline4\nline5-current\n' },
    { 'shared.txt': 'line1-incoming\nline2\nline3\nline4\nline5\n' },
  );

  const roles: string[] = [];
  const merged = await decide({
    ...s,
    verify: async ({ scope }) => [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }],
    dispatch: checked(async a => {
      roles.push(a.role);
      return result.parse({
        status: 'pass', summary: 'ok', checkedFiles: a.scope, witnessed: a.obligations,
        citations: a.obligations.map(id => ({ id, path: a.scope[0], reason: 'checked' })),
      });
    }),
  }, {
    ...change, base: ontoDecision, stream: 'head', policy: 'task', stage: 3, name: 'merge:clean',
    role: undefined, job: undefined,
    scope: ['shared.txt'], deltas: [{ from: baseDecision, to: incoming }],
    merge: true, findings: undefined, selection: { obligations: [] },
    effects: { disposition: 'publish' },
  }, { maxAttempts: 1 }, signal);

  expect(roles).not.toContain('resolver');
  await s.git.checkout(merged, async cwd => {
    expect(await readFile(join(cwd, 'shared.txt'), 'utf8'))
      .toBe('line1-incoming\nline2\nline3\nline4\nline5-current\n');
  });
});

it('routes genuine hunk conflicts to a targeted resolver pass and verifies before advancing head', async () => {
  const { s, change, plan, signal, baseDecision, ontoDecision, incoming } = await seedMergeScenario(
    { 'shared.txt': 'alpha\nbeta\ngamma\n' },
    { 'shared.txt': 'alpha-current\nbeta\ngamma\n' },
    { 'shared.txt': 'alpha-incoming\nbeta\ngamma\n' },
    'private:unit:api',
  );

  const events: string[] = [];
  const resolverEvidence: string[] = [];
  const merged = await decide({
    ...s,
    verify: async ({ scope, cwd }) => {
      events.push(`verify:${(await readFile(join(cwd, 'shared.txt'), 'utf8')).trim().replaceAll('\n', ',')}`);
      return [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }];
    },
    dispatch: checked(async (a, { cwd }) => {
      events.push(`agent:${a.role}`);
      if (a.role === 'resolver') {
        expect(a.scope).toEqual(['shared.txt']);
        resolverEvidence.push(a.evidence ?? '');
        await writeFile(join(cwd, 'shared.txt'), 'alpha-resolved\nbeta\ngamma\n');
        return result.parse({ status: 'pass', summary: 'resolved conflict', outputFiles: ['shared.txt'] });
      }
      return result.parse({
        status: 'pass', summary: 'ok', checkedFiles: a.scope, witnessed: a.obligations,
        confirmed: a.findings.map(f => f.id),
        citations: a.findings.map(f => ({ id: f.id, path: f.paths[0], reason: 'resolved conflict' })),
      });
    }),
  }, {
    ...change, base: ontoDecision, stream: 'head', policy: 'unit', stage: 3, name: 'publish:api',
    role: undefined, job: undefined, unit: plan.units[0],
    dependencies: ['private:unit:api'],
    scope: ['shared.txt'], deltas: [{ from: baseDecision, to: incoming }],
    merge: true, findings: undefined, selection: { obligations: [] },
    effects: { disposition: 'publish', boundary: 'cut:api', units: ['api'] },
  }, { maxAttempts: 1 }, signal);

  expect(events[0]).toBe('agent:resolver');
  expect(events.some(event => event.startsWith('verify:alpha-resolved'))).toBe(true);
  expect(resolverEvidence[0]).toContain('<<<<<<< current');
  expect(resolverEvidence[0]).toContain('alpha-current');
  expect(resolverEvidence[0]).toContain('alpha-incoming');
  await s.git.checkout(merged, async cwd => {
    expect(await readFile(join(cwd, 'shared.txt'), 'utf8')).toBe('alpha-resolved\nbeta\ngamma\n');
  });
});

it('combines change.findings and merge conflicts in a single seedFindings call and allows keeping current', async () => {
  const { s, change, plan, signal, baseDecision, ontoDecision, incoming } = await seedMergeScenario(
    { 'shared.txt': 'alpha\nbeta\n', 'extra.txt': 'before\n' },
    { 'shared.txt': 'alpha-current\nbeta\n', 'extra.txt': 'before\n' },
    { 'shared.txt': 'alpha-incoming\nbeta\n', 'extra.txt': 'before\n' },
    'private:unit:api',
  );

  let resolverCount = 0;
  const merged = await decide({
    ...s,
    verify: async ({ scope }) => [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }],
    dispatch: checked(async (a, { cwd }) => {
      if (a.role === 'resolver') {
        resolverCount++;
        if (a.scope.includes('extra.txt')) {
          await writeFile(join(cwd, 'extra.txt'), 'fixed\n');
          return result.parse({ status: 'pass', summary: 'fixed extra', outputFiles: ['extra.txt'] });
        }
        return result.parse({ status: 'pass', summary: 'kept current', outputFiles: [] });
      }
      return result.parse({
        status: 'pass', summary: 'ok', checkedFiles: a.scope, witnessed: a.obligations,
        confirmed: a.findings.map(f => f.id),
        citations: a.findings.map(f => ({ id: f.id, path: f.paths[0], reason: 'verified resolution' })),
      });
    }),
  }, {
    ...change, base: ontoDecision, stream: 'head', policy: 'unit', stage: 3, name: 'publish:api',
    role: undefined, job: undefined, unit: plan.units[0],
    dependencies: ['private:unit:api'], parallelRepairs: false,
    scope: ['shared.txt', 'extra.txt'], deltas: [{ from: baseDecision, to: incoming }],
    merge: true,
    findings: [{ id: 'extra-bug', rawId: 'extra-bug', message: 'fix extra', paths: ['extra.txt'], obligations: [] }],
    selection: { obligations: [] },
    effects: { disposition: 'publish', boundary: 'cut:api', units: ['api'] },
  }, { maxAttempts: 1 }, signal);

  expect(resolverCount).toBe(1);
  await s.git.checkout(merged, async cwd => {
    expect(await readFile(join(cwd, 'shared.txt'), 'utf8')).toBe('alpha-current\nbeta\n');
    expect(await readFile(join(cwd, 'extra.txt'), 'utf8')).toBe('fixed\n');
  });
});

it('rejects merge conflicts on evolved upstream roots with PreimageConflictError', async () => {
  const { s, change, plan, signal, baseDecision, ontoDecision, incoming } = await seedMergeScenario(
    { 'lib/api.txt': 'v0\n' },
    { 'lib/api.txt': 'v-onto\n' },
    { 'lib/api.txt': 'v-incoming\n' },
    'private:unit:api',
  );

  const caught = await decide({
    ...s,
    verify: async ({ scope }) => [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }],
  }, {
    ...change, base: ontoDecision, stream: 'head', policy: 'unit', stage: 3, name: 'publish:api',
    role: undefined, job: undefined, unit: plan.units[0],
    dependencies: ['private:unit:api'],
    scope: ['lib'], deltas: [{ from: baseDecision, to: incoming }],
    merge: true, rejectMergeConflict: path => path.startsWith('lib/'),
    findings: undefined, selection: { obligations: [] },
    effects: { disposition: 'publish', boundary: 'cut:api', units: ['api'] },
  }, { maxAttempts: 1 }, signal).catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(Error);
  const cause = caught instanceof PreimageConflictError ? caught : (caught as Error).cause;
  expect(cause).toBeInstanceOf(PreimageConflictError);
});

it('allows a resolver to keep current as-is for a single merge conflict without failing No edit', async () => {
  const { s, change, plan, signal, baseDecision, ontoDecision, incoming } = await seedMergeScenario(
    { 'shared.txt': 'alpha\nbeta\n' },
    { 'shared.txt': 'alpha-current\nbeta\n' },
    { 'shared.txt': 'alpha-incoming\nbeta\n' },
    'private:unit:api',
  );

  const merged = await decide({
    ...s,
    verify: async ({ scope }) => [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }],
    dispatch: checked(async a => {
      if (a.role === 'resolver') {
        return result.parse({ status: 'pass', summary: 'keep current', outputFiles: [] });
      }
      return result.parse({
        status: 'pass', summary: 'confirmed', checkedFiles: a.scope, witnessed: a.obligations,
        confirmed: a.findings.map(f => f.id),
        citations: a.findings.map(f => ({ id: f.id, path: f.paths[0], reason: 'keeping current is correct' })),
      });
    }),
  }, {
    ...change, base: ontoDecision, stream: 'head', policy: 'unit', stage: 3, name: 'publish:api',
    role: undefined, job: undefined, unit: plan.units[0],
    dependencies: ['private:unit:api'],
    scope: ['shared.txt'], deltas: [{ from: baseDecision, to: incoming }],
    merge: true, findings: undefined, selection: { obligations: [] },
    effects: { disposition: 'publish', boundary: 'cut:api', units: ['api'] },
  }, { maxAttempts: 1 }, signal);

  await s.git.checkout(merged, async cwd => {
    expect(await readFile(join(cwd, 'shared.txt'), 'utf8')).toBe('alpha-current\nbeta\n');
  });
});
