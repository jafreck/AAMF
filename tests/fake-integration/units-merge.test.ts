import { fixture, task, unit } from './units-fixture.ts';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { checked } from '../../src/agents/protocol.ts';
import { result } from '../../src/contracts.ts';
import { decide } from '../../src/migration/operations.ts';
import { accepted } from '../../src/state/identity.ts';
import { planned } from '../shared/operations.ts';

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
      try {
        members.push(await readFile(join(cwd, name, 'Cargo.toml'), 'utf8'));
      } catch {
        continue;
      }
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
});

async function seedMergeScenario(baseContent: string, currentContent: string, incomingContent: string, incomingStream = 'private:incoming') {
  const { s, change, plan, signal } = await planned();
  const baseDecision = await decide({
    ...s,
    verify: async ({ scope }) => [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }],
  }, {
    ...change, name: 'seed', stream: 'head', policy: 'task', stage: 3, scope: ['shared.txt'],
    role: undefined, job: undefined, findings: undefined, selection: { obligations: [] },
    author: async cwd => {
      await writeFile(join(cwd, 'shared.txt'), baseContent);
    },
    effects: { disposition: 'publish' },
  }, { maxAttempts: 1 }, signal);

  const incoming = await decide({
    ...s,
    verify: async ({ scope }) => [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }],
  }, {
    ...change, name: 'incoming', base: baseDecision, stream: incomingStream, policy: 'task', stage: 3, scope: ['shared.txt'],
    role: undefined, job: undefined, findings: undefined, selection: { obligations: [] },
    author: async cwd => {
      await writeFile(join(cwd, 'shared.txt'), incomingContent);
    },
    effects: { disposition: 'retain' },
  }, { maxAttempts: 1 }, signal);

  const ontoDecision = await decide({
    ...s,
    verify: async ({ scope }) => [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }],
  }, {
    ...change, name: 'onto', base: baseDecision, stream: 'head', policy: 'task', stage: 3, scope: ['shared.txt'],
    role: undefined, job: undefined, findings: undefined, selection: { obligations: [] },
    author: async cwd => {
      await writeFile(join(cwd, 'shared.txt'), currentContent);
    },
    effects: { disposition: 'publish' },
  }, { maxAttempts: 1 }, signal);

  return { s, change, plan, signal, baseDecision, ontoDecision, incoming };
}

it('cleanly three-way merges non-overlapping edits on a shared file without invoking a resolver', async () => {
  const { s, change, signal, baseDecision, ontoDecision, incoming } = await seedMergeScenario(
    'line1\nline2\nline3\nline4\nline5\n',
    'line1\nline2\nline3\nline4\nline5-current\n',
    'line1-incoming\nline2\nline3\nline4\nline5\n',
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
    reconcile: true, findings: undefined, selection: { obligations: [] },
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
    'alpha\nbeta\ngamma\n',
    'alpha-current\nbeta\ngamma\n',
    'alpha-incoming\nbeta\ngamma\n',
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
    reconcile: true, findings: undefined, selection: { obligations: [] },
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
