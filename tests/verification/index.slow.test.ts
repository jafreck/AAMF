import { fixture } from '../helpers/verification.ts';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { unit } from '../../src/contracts.ts';
import { language } from '../../src/languages/index.ts';
import { verificationProfile } from '../../src/spec.ts';
import { assess, captureBaseline, settle, unitAssessment } from '../../src/verification/index.ts';
import { files, snapshot } from '../../src/verification/tree.ts';

it('runs real Node evidence, profiles and cold verification on disposable candidates', async () => {
  const { spec, env, verify } = await fixture();
  spec.source.buildProfiles = [{ name: 'debug', defines: ['A', 'B'] }];
  spec.target.commands.build = `test "$AAMF_BUILD_PROFILE" = debug && test "$AAMF_BUILD_PROFILE_DEFINES" = 'A
B' && test ! -e dist && mkdir dist && touch dist/cache`;
  for (const scope of ['workspace', 'cold'] as const) {
    const gates = await verify(scope);
    expect(gates).toMatchObject([
      { name: 'manifest-policy', passed: true }, { name: 'source-policy', passed: true },
      { name: `${scope}-build:debug`, passed: true },
      { name: `${scope}-test`, passed: true, diagnostics: 'node: 1 passed, 0 skipped' },
    ]);
  }
  expect(await readdir(env.cwd)).not.toContain('dist');
  expect(await readdir(join(spec.pipeline.stateDir, 'verification'))).toEqual([]);
});

it('binds test identities only to complete failing reports, not malformed reports or setup errors', async () => {
  const { spec, verify, put } = await fixture();
  await put('index.test.js', 'throw Error("setup failed");');
  const setup = (await verify()).at(-1);
  expect(setup?.passed).toBe(false);
  expect(setup?.attribution).toMatchObject({ kind: 'unattributable', reason: 'non-assertion' });
  const failedTests = [{ path: 'index.test.js', name: 'preserves fractions' }];
  await put('index.test.js', `import { describe, it } from 'node:test'; import { strictEqual } from 'node:assert';
    describe('arithmetic', () => it('preserves fractions', () => strictEqual(0, 0.5)));`);
  const attribution = { kind: 'attributed', tests: failedTests };
  expect((await verify()).at(-1)).toMatchObject({ passed: false, exitCode: 1, attribution });
  spec.target.commands.testRunner = 'json';
  const run = async (failed: number) => {
    const report = { total: 1, passed: 0, skipped: 0, failed, failedTests };
    spec.target.commands.test = `echo '${JSON.stringify(report)}'; exit 101`;
    return (await verify()).at(-1);
  };
  expect(await run(1)).toMatchObject({ passed: false, exitCode: 101, attribution });
  const invalid = await run(2);
  expect(invalid?.passed).toBe(false);
  expect(invalid?.attribution).toMatchObject({ kind: 'unattributable', reason: 'invalid-report' });
});

it('requires the protected assertion itself to pass, not just an unrelated test', async () => {
  const { verify, put, spec } = await fixture();
  const requiredTests = [{ path: 'index.test.js', name: 'fractions' }];
  const check = async (skip: boolean) => {
    await put('index.test.js', `import { test } from 'node:test';
      test('unrelated', () => {}); test('fractions', { skip: ${skip} }, () => {});`);
    return (await verify('cold', { requiredTests })).at(-1);
  };
  expect(await check(true)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('fractions') });
  expect(await check(false)).toMatchObject({ passed: true });
  spec.target.commands.testRunner = 'json';
  const counts = { total: 1, passed: 1, skipped: 0, failed: 0 };
  spec.target.commands.test = `echo '${JSON.stringify(counts)}'`;
  expect((await verify('workspace', { requiredTests })).at(-1)?.passed).toBe(false);
  spec.target.commands.test = `echo '${JSON.stringify({ ...counts, passedTests: requiredTests })}'`;
  expect((await verify('workspace', { requiredTests })).at(-1)?.passed).toBe(true);
});

it('uses custom packs, manifest package selectors, explicit unit boundaries and unit oracle slices', async () => {
  const { spec, put, verify, env } = await fixture();
  spec.languages.javascript = {
    aliases: ['es'], sourceExtension: 'js', sourceExtensions: ['.mjs'], promptHints: ['ESM'], defaultCommands: {
      unitBuild: 'test {unit} = @org/mod', unitBoundaryCheck: 'test "$AAMF_UNIT_PATH" = lib',
      unitTestRunner: 'json', unitTest: `echo '{"total":1,"passed":1,"failed":0,"skipped":0}'`,
    },
  };
  spec.target.language = 'ES';
  expect(language(spec, 'es')).toMatchObject({ hints: ['ESM'], extensions: ['.js', '.mjs'] });
  await put('lib/package.json', '{"name":"@org/mod"}');
  await put('lib/x.js', 'export const answer = 42');
  const member = unit.parse({ id: 'u', root: 'lib', packageName: 'declared', contract: 'api', mode: 'serial',
    publicBoundary: true, tasks: [{ id: 't', paths: ['lib/x.js'], sources: ['input'], description: 'port' }] });
  spec.oracle = {
    captureCommand: 'cp input "$AAMF_ORACLE_DIR/data"', verifyCommand: 'exit 3',
    unitCommand: 'test "$AAMF_UNIT_ID" = u', sliceCommands: { u: 'test -f "$AAMF_ORACLE_DIR/data"', other: 'exit 3' },
  };
  const baseline = await captureBaseline(spec, env);
  const gates = await verify('unit', { unit: member, baseline });
  expect(gates.filter(g => g.passed).map(g => g.name)).toEqual([
    'manifest-policy', 'source-policy', 'unit-build', 'unit-boundary', 'unit-test', 'oracle-unit', 'oracle-slice',
  ]);
  expect((await verify('task', { unit: member })).at(-1)).toMatchObject({ name: 'task-test', passed: true });
  delete spec.languages.javascript.defaultCommands.unitBoundaryCheck;
  expect((await verify('unit', { unit: member, baseline })).at(-1)).toMatchObject({ name: 'unit-boundary', passed: false });
  await put('lib/package.json', '{}');
  spec.target.commands.unitBuild = 'test {unit} = declared';
  expect((await verify('task', { unit: member })).at(-1)).toMatchObject({ name: 'task-test', passed: true });
}, 15_000);

it('rechecks public and external boundaries and scoped lint on workspace and cold heads', async () => {
  const { spec, env, put, verify } = await fixture();
  const member = (id: string, root: string) => unit.parse({
    id, root, mode: 'serial', contract: 'same answer', tasks: [
      { id: `port-${id}`, description: 'port', sources: ['input'], paths: [`${root}/index.js`] },
    ],
  });
  const units = [
    { ...member('core', 'src'), publicBoundary: true, packageName: 'overridden' },
    { ...member('api', 'facade'), externalContract: 'returns 42', packageName: 'external' },
    member('internal', 'private'),
  ];
  await put('src/package.json', '{"type":"module","name":"@org/core"}');
  await put('facade/index.js', 'export const value = 42;');
  await put('private/index.js', 'export const version = 1;');
  spec.target.commands.unitBoundaryCheck = `test "$AAMF_UNIT_ID" != internal && test "{unit}" = "$AAMF_UNIT_PACKAGE" &&
    grep -q 42 "$AAMF_UNIT_PATH/index.js"`;
  spec.target.commands.lint = `test "{unit}" = "$AAMF_UNIT_PACKAGE" &&
    case "$AAMF_UNIT_ID:$AAMF_UNIT_PATH:{unit}" in core:src:@org/core|api:facade:external|internal:private:internal) exit 0;; *) exit 1;; esac`;
  const head = async () => (await snapshot(env.cwd, await files(env.cwd), 'sha1')).tree;
  const tree = await head();
  const profile = verificationProfile(spec);
  for (const scope of ['workspace', 'cold'] as const) {
    const subject = { scope, units, profile, tree };
    const gates = await verify(scope, subject);
    expect(assess(spec, subject, gates)).toBe('tests-only');
    expect(gates.map(gate => gate.name)).toEqual([
      'manifest-policy', 'source-policy', `${scope}-build`, `${scope}-boundary:core`, `${scope}-boundary:api`,
      `${scope}-test`, `${scope}-lint:core`, `${scope}-lint:api`, `${scope}-lint:internal`,
    ]);
    expect(assess(spec, subject, gates.filter(g => g.name !== `${scope}-boundary:api`))).toBe('blocked');
    expect(assess(spec, subject, gates.map(g => g.name === `${scope}-boundary:api`
      ? { ...gates[3], name: g.name } : g))).toBe('blocked');
    expect(assess(spec, { ...subject, units: units.map(u => ({ ...u, contract: 'new' })) }, gates)).toBe('blocked');
  }
  await put('facade/index.js', 'export const value = -1;');
  const changed = await head();
  expect((await verify('cold', { units, tree: changed, profile })).at(-1))
    .toMatchObject({ name: 'cold-boundary:api', passed: false });
  expect((await verify('workspace')).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('Scoped lint') });
}, 20_000);

it('binds exact proof to the tree, profile, baseline, stage, unit and complete suite', async () => {
  const { spec, verify, env } = await fixture();
  spec.oracle = { captureCommand: 'cp input "$AAMF_ORACLE_DIR/data"', verifyCommand: 'grep -q 42 src/index.js' };
  const tree = (await snapshot(env.cwd, await files(env.cwd), 'sha1')).tree;
  const baseline = await captureBaseline(spec, env);
  const subject = { ...env, scope: 'cold' as const, tree, baseline, stage: 5, profile: verificationProfile(spec) };
  const gates = await verify('cold', subject);
  expect(assess(spec, subject, gates)).toBe('differential');
  expect(assess(spec, { ...subject, stage: 4 }, gates)).toBe('blocked');
  expect(assess(spec, { ...subject, baseline: 'other' }, gates)).toBe('blocked');
  expect(assess(spec, subject, [...gates, gates[0]])).toBe('blocked');
  expect(assess(spec, subject, gates.slice(0, -1))).toBe('blocked');
  for (const mismatch of [{ tree: '0'.repeat(40) }, { profile: 'other' }]) {
    expect(assess(spec, { ...subject, ...mismatch }, gates)).toBe('blocked');
    expect(await verify('cold', mismatch)).toMatchObject([{ name: 'verification', passed: false }]);
  }
  const member = unit.parse({ id: 'u', root: '.', contract: 'api', mode: 'serial',
    tasks: [{ id: 't', paths: ['src/index.js'], sources: ['input'], description: 'port' }] });
  const scoped = { ...subject, scope: 'unit' as const, unit: member, stage: 3 };
  const checks = await verify('unit', scoped);
  expect(unitAssessment(spec, scoped, checks)).toEqual({ status: 'provisional', evidence: 'tests-only' });
  expect(unitAssessment(spec, { ...scoped, unit: { ...member, id: 'other' } }, checks).status).toBe('blocked');
  const debt = [{ id: 'item', shard: 'u', kind: 'provisional' as const }];
  const verdict = { id: 'item', shard: 'u', tree, profile: subject.profile, passed: true };
  expect(settle(spec, subject, gates, debt, [verdict])[0].status).toBe('satisfied');
  expect(settle(spec, subject, checks, debt, [verdict])[0].status).toBe('open');
  expect(settle(spec, subject, gates, debt, [{ ...verdict, tree: 'stale' }])[0].status).toBe('open');
  expect(settle(spec, subject, gates, debt, [])[0].status).toBe('open');
  expect(() => settle(spec, subject, gates, debt, [verdict, verdict])).toThrow('Invalid verdict');
});
