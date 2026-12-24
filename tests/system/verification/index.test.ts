import { fixture } from '../../shared/verification.ts';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { unit } from '../../../src/contracts.ts';
import { language } from '../../../src/languages/index.ts';
import { verificationProfile } from '../../../src/spec.ts';
import { assess, captureBaseline, settle, unitAssessment } from '../../../src/verification/index.ts';
import { files, snapshot } from '../../../src/verification/tree.ts';

const node = (code: string) => `node -e "${code}"`;

it('runs real Node evidence, profiles and cold verification on disposable candidates', async () => {
  const { spec, env, verify } = await fixture();
  spec.source.buildProfiles = [{ name: 'debug', defines: ['A', 'B'] }];
  spec.target.commands.build = node(
    "const fs=require('fs');if(process.env.AAMF_BUILD_PROFILE!=='debug'||process.env.AAMF_BUILD_PROFILE_DEFINES!=='A\\nB'||fs.existsSync('dist'))process.exit(1);fs.mkdirSync('dist');fs.writeFileSync('dist/cache','');",
  );
  for (const scope of ['workspace', 'cold'] as const) {
    const gates = await verify(scope);
    expect(gates).toMatchObject([
      { name: 'manifest-policy', passed: true }, { name: 'source-checks', passed: true },
      { name: `${scope}-build:debug`, passed: true },
      { name: `${scope}-test`, passed: true, diagnostics: 'node: 1 passed, 0 skipped' },
      { name: `${scope}-lint`, passed: true },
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
    const encoded = Buffer.from(JSON.stringify(report)).toString('base64');
    spec.target.commands.test = node(
      `process.stdout.write(Buffer.from('${encoded}','base64'));process.exit(101);`,
    );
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
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
  spec.target.commands.test = node(`process.stdout.write(Buffer.from('${encode(counts)}','base64'));`);
  expect((await verify('workspace', { requiredTests })).at(-1)?.passed).toBe(false);
  spec.target.commands.test = node(
    `process.stdout.write(Buffer.from('${encode({ ...counts, passedTests: requiredTests })}','base64'));`,
  );
  expect((await verify('workspace', { requiredTests })).at(-1)?.passed).toBe(true);
});

it('uses custom packs, manifest package selectors and explicit unit boundaries', async () => {
  const { spec, put, verify } = await fixture();
  const passReport = Buffer.from('{"total":1,"passed":1,"failed":0,"skipped":0}').toString('base64');
  spec.languages.javascript = {
    aliases: ['es'], sourceExtension: 'js', sourceExtensions: ['.mjs'], defaultCommands: {
      unitBuild: node("if('{unit}'!=='@org/mod')process.exit(1);"),
      unitBoundaryCheck: node("if(process.env.AAMF_UNIT_PATH!=='lib')process.exit(1);"),
      unitTestRunner: 'json',
      unitTest: node(`process.stdout.write(Buffer.from('${passReport}','base64'));`),
    },
  };
  spec.target.language = 'ES';
  expect(language(spec, 'es')).toMatchObject({ extensions: ['.js', '.mjs'] });
  await put('lib/package.json', '{"name":"@org/mod"}');
  await put('lib/x.js', 'export const answer = 42');
  const member = unit.parse({ id: 'u', root: 'lib', packageName: 'declared', contract: 'api', mode: 'serial',
    publicBoundary: true, tasks: [{ id: 't', paths: ['lib/x.js'], sources: ['input'], description: 'port' }] });
  spec.oracle = {
    captureCommand: node("const fs=require('fs'),p=require('path');fs.copyFileSync('input',p.join(process.env.AAMF_ORACLE_DIR,'data'));"),
    verifyCommand: node('process.exit(3);'),
  };
  const gates = await verify('unit', { unit: member });
  expect(gates.filter(g => g.passed).map(g => g.name)).toEqual([
    'manifest-policy', 'source-checks', 'unit-build', 'unit-boundary', 'unit-test',
  ]);
  expect((await verify('task', { unit: member })).at(-1)).toMatchObject({ name: 'task-test', passed: true });
  delete spec.languages.javascript.defaultCommands.unitBoundaryCheck;
  expect((await verify('unit', { unit: member })).at(-1)).toMatchObject({ name: 'unit-boundary', passed: false });
  await put('lib/package.json', '{}');
  spec.target.commands.unitBuild = node("if('{unit}'!=='declared')process.exit(1);");
  expect((await verify('task', { unit: member })).at(-1)).toMatchObject({ name: 'task-test', passed: true });
});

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
  spec.target.commands.unitBoundaryCheck = node(
    "const fs=require('fs'),p=require('path');if(process.env.AAMF_UNIT_ID==='internal'||'{unit}'!==process.env.AAMF_UNIT_PACKAGE||!fs.readFileSync(p.join(process.env.AAMF_UNIT_PATH,'index.js'),'utf8').includes('42'))process.exit(1);",
  );
  spec.target.commands.lint = node(
    "const key=process.env.AAMF_UNIT_ID+':'+process.env.AAMF_UNIT_PATH+':{unit}';if('{unit}'!==process.env.AAMF_UNIT_PACKAGE||!['core:src:@org/core','api:facade:external','internal:private:internal'].includes(key))process.exit(1);",
  );
  const head = async () => (await snapshot(env.cwd, await files(env.cwd), 'sha1')).tree;
  const tree = await head();
  const profile = verificationProfile(spec);
  for (const scope of ['workspace', 'cold'] as const) {
    const subject = { scope, units, profile, tree };
    const gates = await verify(scope, subject);
    expect(assess(spec, subject, gates)).toBe('tests-only');
    expect(gates.map(gate => gate.name)).toEqual([
      'manifest-policy', 'source-checks', `${scope}-build`, `${scope}-boundary:core`, `${scope}-boundary:api`,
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
});

it('binds exact proof to the tree, profile, baseline, stage, unit and complete suite', async () => {
  const { spec, verify, env } = await fixture();
  spec.oracle = {
    captureCommand: node("const fs=require('fs'),p=require('path');fs.copyFileSync('input',p.join(process.env.AAMF_ORACLE_DIR,'data'));"),
    verifyCommand: node("if(!require('fs').readFileSync('src/index.js','utf8').includes('42'))process.exit(1);"),
    mutationCommand: node("require('fs').writeFileSync('src/index.js','broken');"),
  };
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
