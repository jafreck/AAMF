import { expect, it } from 'vitest';
import { parseMigrationSpec, type CompilationUnitSpec } from '../../../src/spec/index.js';
import { nativeCoverageFixture, node } from '../../helpers/coverage-fixtures-native.js';
import { writeFixture } from '../../helpers/migration-fixture.js';

const unit: CompilationUnitSpec = {
  id: 'core', name: 'Core', packageName: 'coverage-core',
  targetPath: 'packages/core', sourceFiles: ['increment.py'], dependsOn: [],
};
const index = [{ path: 'increment.py', symbols: [{ name: 'increment', start: 1, end: 2 }] }];
const implementation = 'packages/core/src/increment.js';
const entry = 'packages/core/src/index.js';
const source = 'def increment(x):\n    return x + 1\n';
const port = 'export function increment(x) { return x + 1; }\n';
const internalTest = `
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
test('white-box unit test bypasses the package API', async () => {
  const { increment } = await import(pathToFileURL(resolve('${implementation}')));
  assert.equal(increment(41), 42);
});
`;

it.each(['export present', 'export missing'] as const)('03 verifies the package entry point from an independent consumer (%s)', async mode => {
  const h = await nativeCoverageFixture(index);
  try {
    await writeFixture(h.sourcePath, 'increment.py', source);
    const build = `${node} --check ${entry}`;
    const test = await h.testCommand(internalTest);
    const boundary = await h.command('external-consumer.mjs', `
      import { mkdirSync, symlinkSync } from 'node:fs';
      import { join, resolve } from 'node:path';
      import { execFileSync } from 'node:child_process';
      const cwd = process.env.TMPDIR;
      mkdirSync(join(cwd, 'node_modules'));
      symlinkSync(resolve('packages/core'), join(cwd, 'node_modules', 'coverage-core'), 'junction');
      execFileSync(process.execPath, ['--input-type=module', '--eval',
        'import { increment } from "coverage-core"; if (increment(41) !== 42) throw Error("wrong public increment");'
      ], { cwd, stdio: 'inherit' });
    `);
    const spec = parseMigrationSpec({
      ...h.spec, target: { ...h.spec.target, commands: {
        build, unitBuild: build, lint: build, test, unitTest: test, testRunner: 'node', unitBoundaryCheck: boundary,
      } }, oracle: {},
    });
    h.propose([{ ...unit, isPublicBoundary: true, externalContract: 'increment(x) returns x + 1' }]);
    h.implement([
      { path: implementation, content: port },
      ...(mode === 'export present' ? [{ path: entry, content: 'export { increment } from "./increment.js";\n' }] : []),
    ]);
    h.audits([implementation, entry], 3, 1, { scope: 'task-audit' });
    if (mode === 'export present') {
      h.audits([implementation, entry], 3, 1, { scope: 'unit-audit:core' });
      h.audits([implementation, entry], 5);
      h.finalize();
    }
    const run = h.runtime(spec, command => [build, test, boundary].includes(command)).run();
    if (mode === 'export present') await expect(run).resolves.toMatchObject({ status: 'completed' });
    else await expect(run).rejects.toThrow(/boundary|certif|converg/i);
    const { gates, final } = h.read(ledger => ({ gates: ledger.listGateResults(), final: ledger.getSafePoint('final') }));
    const witness = gates.find(g => g.gateName === 'unit-boundary-check:core');
    if (!witness) throw new Error('Public consumer was not verified');
    expect(gates.some(g => g.treeOid === witness.treeOid && g.passed && g.evidence?.testRunner === 'node' && g.evidence.testsPassed === 1)).toBe(true);
    expect(witness).toMatchObject({
      passed: mode === 'export present',
      evidence: expect.objectContaining({ boundaryId: 'core', exitCode: mode === 'export present' ? 0 : 1 }),
      ...(mode === 'export missing' ? { findings: [expect.objectContaining({
        message: expect.stringContaining("does not provide an export named 'increment'"),
      })] } : {}),
    });
    expect(Boolean(final)).toBe(mode === 'export present');
    h.script.assertComplete();
  } finally { await h.close(); }
});

it('04 fails the applicable portable-tiny profile despite a successful default build', async () => {
  const h = await nativeCoverageFixture(index);
  try {
    await writeFixture(h.sourcePath, 'increment.py', source);
    const test = await h.testCommand(internalTest);
    const build = await h.command('profile-build.mjs', `
      import assert from 'node:assert/strict';
      import { spawnSync } from 'node:child_process';
      const profile = process.env.AAMF_BUILD_PROFILE ?? 'default';
      const tiny = profile === 'portable-tiny';
      if (tiny) assert.equal(process.env.AAMF_BUILD_PROFILE_DEFINES, 'TINY_PORTABLE');
      const file = tiny ? 'packages/core/src/tiny.js' : '${entry}';
      const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      if (result.status !== 0) {
        process.stderr.write('Build profile ' + profile + ' failed: ' + result.stderr);
        process.exit(1);
      }
    `);
    const spec = parseMigrationSpec({
      ...h.spec, source: { ...h.spec.source, buildProfiles: [
        { name: 'default' }, { name: 'portable-tiny', platform: process.platform, defines: ['TINY_PORTABLE'] },
      ] }, target: { ...h.spec.target, commands: { build, unitBuild: build, lint: build, test, unitTest: test, testRunner: 'node' } },
      verification: { ...h.spec.verification, maxConvergenceRounds: 1 },
      oracle: {},
    });
    h.propose([unit]);
    h.implement([{ path: implementation, content: port }]);
    h.audits([implementation], 3);
    await expect(h.runtime(spec, command => command === build || command === test).run()).rejects.toThrow(/portable-tiny/);
    const { gates, obligations, final } = h.read(ledger => ({
      gates: ledger.listGateResults(), obligations: ledger.listObligations().filter(o => o.kind === 'build-profile'), final: ledger.getSafePoint('final'),
    }));
    const tiny = gates.find(g => g.gateName.endsWith('-build:portable-tiny'));
    if (!tiny) throw new Error('Missing portable-tiny profile gate');
    expect(tiny).toMatchObject({ passed: false, evidence: { buildProfile: 'portable-tiny', exitCode: 1 } });
    expect(gates).toContainEqual(expect.objectContaining({
      treeOid: tiny.treeOid, passed: true, evidence: expect.objectContaining({ buildProfile: 'default' }),
    }));
    expect(h.observations).toContainEqual(expect.objectContaining({
      command: build, profile: 'portable-tiny', exitCode: 1, stderr: expect.stringContaining('packages/core/src/tiny.js'),
    }));
    expect(obligations).toContainEqual(expect.objectContaining({ subject: 'portable-tiny', status: 'open' }));
    expect(final).toBeUndefined();
    h.script.assertComplete();
  } finally { await h.close(); }
});

it('06 completes a native build and audit without claiming differential parity when no oracle is configured', async () => {
  const h = await nativeCoverageFixture(index);
  try {
    await writeFixture(h.sourcePath, 'increment.py', source);
    const build = `${node} --check ${entry}`;
    const test = await h.testCommand(internalTest);
    const spec = parseMigrationSpec({
      ...h.spec, target: { ...h.spec.target, commands: {
        build, unitBuild: build, lint: build, test, unitTest: test, testRunner: 'node',
      } }, oracle: {},
    });
    h.propose([unit]);
    h.implement([{ path: implementation, content: port }]);
    h.audits([implementation], 3);
    h.audits([implementation], 5);
    h.finalize();
    await expect(h.runtime(spec, command => command === build || command === test).run()).resolves.toMatchObject({
      status: 'completed', stage5: { assuranceLevel: 'built-and-audited' },
    });
    const { final, gates, invocations } = h.read(ledger => ({
      final: ledger.getSafePoint('final'), gates: ledger.listGateResults(), invocations: ledger.listInvocations(),
    }));
    if (!final) throw new Error('Missing built-and-audited tree');
    expect(gates.some(g => g.treeOid === final.treeOid && g.passed && g.evidence?.gateKind === 'build')).toBe(true);
    expect(gates.some(g => g.treeOid === final.treeOid && g.passed && g.evidence?.testRunner === 'node')).toBe(true);
    expect(gates.some(g => g.passed && g.evidence?.gateKind === 'oracle')).toBe(false);
    expect(invocations).toContainEqual(expect.objectContaining({ stage: 5, role: 'auditor', status: 'ok' }));
    h.script.assertComplete();
  } finally { await h.close(); }
});
