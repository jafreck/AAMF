import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { SourcePolicyReport } from '../../../src/verification/source-policy.js';
import { replaySourcePolicy, replaySourcePolicyCommand } from '../../helpers/source-policy.js';
import { processResult } from '../../helpers/scripted-migration-io.js';
import { audit, cert, checks, content, coverageHarness, greenTest, implement, port, ports, source, text, type CoverageHarness } from './coverage-integration-fixture.js';

const core = port('core');
const singleUnit = { units: [ports('core', ['core'])], files: [source('core')] };

it.each(['missing', 'failed'] as const)('20: green ordinary checks cannot replace a %s public-boundary witness', async mode => {
  const h = await coverageHarness({
    ...singleUnit,
    units: [{ ...singleUnit.units[0]!, isPublicBoundary: true }],
    spec: base => ({ ...base, target: { ...base.target, commands: { ...base.target.commands, unitBoundaryCheck: 'coverage-boundary {unit}' } } }),
  });
  try {
    checks(h);
    const observed: unknown[] = [];
    h.script.command('coverage-boundary', req => req.command.startsWith('coverage-boundary '), async req => {
      observed.push({ env: req.env, source: await text(req.cwd, core) });
      return mode === 'missing' ? processResult('', 127, 'witness tool unavailable') : processResult('', 1, 'consumer ABI check failed');
    });
    implement(h, { unitId: 'core' }, { [core]: content('core') });
    audit(h, { scope: 'task-audit' });
    await expect(h.runtime().run({ until: 'unit:core' })).rejects.toThrow();
    const gates = h.read(ledger => ledger.listGateResults());
    const boundary = gates.find(gate => gate.gateName === 'unit-boundary-check:core')!;
    expect(boundary).toMatchObject({ passed: false, evidence: { exitCode: mode === 'missing' ? 127 : 1 } });
    expect(observed).toEqual([expect.objectContaining({
      env: expect.objectContaining({ AAMF_UNIT_ID: 'core', AAMF_UNIT_PATH: 'packages/core' }), source: content('core'),
    })]);
    expect(gates).toContainEqual(expect.objectContaining({ gateName: 'unit-build:core', passed: true, treeOid: boundary.treeOid }));
    expect(gates).toContainEqual(expect.objectContaining({ gateName: expect.stringMatching(/^task-test:/), passed: true, treeOid: boundary.treeOid }));
    expect(gates.some(gate => gate.gateName === 'contract-witness:core' && gate.passed)).toBe(false);
    expect(cert(h, 'core')).toBeUndefined();
    h.assertComplete();
  } finally { await h.close(); }
});

it.each([
  ['skipped', 'verified', 'zero-tests-passed'],
  ['truncated', 'invalid', 'test-report-unavailable'],
  ['plain', 'missing', 'test-report-unavailable'],
] as const)('22: zero exit with %s test output does not count as passing evidence', async (mode, status, finding) => {
  const h = await coverageHarness(singleUnit);
  try {
    checks(h, undefined, async req => {
      if (mode !== 'plain') {
        const report = mode === 'truncated' ? '{"numTotalTests":1,' : JSON.stringify({
          success: true, numTotalTests: 1, numPassedTests: 0, numFailedTests: 0, numPendingTests: 1, numTodoTests: 0,
          testResults: [{ name: 'fixture.test.ts', assertionResults: [{ fullName: 'not executed', status: 'pending' }] }],
        });
        await writeFile(join(req.env!['AAMF_TEST_REPORT_DIR']!, 'vitest.json'), report);
      }
      return processResult('Tests: 1 passed');
    });
    implement(h, { unitId: 'core' }, { [core]: content('core') });
    await expect(h.runtime().run({ until: 'unit:core' })).rejects.toThrow();
    expect(h.read(ledger => ledger.listGateResults())).toContainEqual(expect.objectContaining({
      gateName: expect.stringMatching(/^task-test:/), passed: false,
      evidence: expect.objectContaining({ exitCode: 0, testEvidenceStatus: status }),
      findings: expect.arrayContaining([expect.objectContaining({ category: finding })]),
    }));
    expect(cert(h, 'core')).toBeUndefined();
    h.assertComplete();
  } finally { await h.close(); }
});

const analyzer = 'coverage-source-policy';
function analyzerReport(h: CoverageHarness, alter: (report: SourcePolicyReport) => unknown) {
  h.script.command(analyzer, req => req.command === analyzer, req => {
    const replay = replaySourcePolicy({ ...req, command: replaySourcePolicyCommand })!;
    return processResult(JSON.stringify(alter(JSON.parse(replay.stdout) as SourcePolicyReport)));
  });
}

const stubAt = (report: SourcePolicyReport, paths: readonly string[]): SourcePolicyReport => ({
  ...report,
  checks: report.checks.map(check => check.rule !== 'stub' || check.status !== 'complete' ? check : ({
    ...check,
    findings: check.coveredPaths.filter(path => paths.includes(path)).map(path => ({
      id: `stub:${path}`, path, message: 'Port still returns a hard-coded stub',
    })),
  })),
});

it.each([
  ['incomplete', 'source-policy-unavailable', 'Incomplete path coverage'],
  ['wrong-tree', 'source-policy-unavailable', 'does not match'],
  ['proved', 'unowned-stub', 'hard-coded stub'],
] as const)('24: source-policy %s evidence blocks the unit and distinguishes unavailability from a proved violation', async (mode, category, message) => {
  const h = await coverageHarness({
    ...singleUnit,
    spec: base => ({
      ...base, policy: {
        ...base.policy, sourcePolicyCommand: analyzer,
        ...(mode === 'proved' ? { waivers: [{ id: 'tool-unavailable', scope: 'source-policy-unavailable:stub', reason: 'Only waives tool downtime' }] } : {}),
      },
    }),
  });
  try {
    checks(h);
    analyzerReport(h, report => mode === 'incomplete'
      ? { ...report, checks: report.checks.map(check => ({ ...check, coveredPaths: [] })) }
      : mode === 'wrong-tree' ? { ...report, treeOid: '0'.repeat(40) } : stubAt(report, [core]));
    implement(h, { unitId: 'core' }, { [core]: content('core') });
    audit(h, { scope: 'task-audit' });
    await expect(h.runtime().run({ until: 'unit:core' })).rejects.toThrow();
    const policy = h.read(ledger => ledger.listGateResults().find(gate => gate.gateName === 'source-policy'));
    expect(policy).toMatchObject({
      passed: false, findings: expect.arrayContaining([expect.objectContaining({ category, message: expect.stringContaining(message) })]),
    });
    expect(cert(h, 'core')).toBeUndefined();
    h.assertComplete();
  } finally { await h.close(); }
});

it('25: aborts a verifier that changes a tracked deliverable before any later check can consume it', async () => {
  const h = await coverageHarness(singleUnit);
  try {
    let candidate = '';
    const tested: string[] = [];
    checks(h, async req => {
      if (req.command.startsWith('coverage-build ') && (await text(req.cwd, core)).includes('export const core')) {
        candidate = await h.repo().writeTreeFromDir(req.cwd);
        await writeFile(join(req.cwd, core), content('mutated'));
      }
      return processResult('build tried to rewrite source but exited zero');
    }, async req => {
      tested.push(await text(req.cwd, core));
      return greenTest(req);
    });
    implement(h, { unitId: 'core' }, { [core]: content('core') });
    await expect(h.runtime().run({ until: 'unit:core' })).rejects.toThrow(/workspace differs from candidate.*task-build.*packages\/core\/src\/core\.ts/i);
    expect(candidate).toMatch(/^[a-f0-9]{40}$/);
    expect(tested).toEqual([]);
    expect(h.read(ledger => ledger.listGateResults().some(gate => gate.treeOid === candidate && gate.passed))).toBe(false);
    expect(cert(h, 'core')).toBeUndefined();
    h.assertComplete();
  } finally { await h.close(); }
});

it('29: records a path-specific waiver without authorizing the same proved defect in another unit', async () => {
  const h = await coverageHarness({
    units: [ports('allowed', ['allowed']), ports('blocked', ['blocked'], ['allowed'])],
    files: [source('allowed'), source('blocked', ['allowed'])],
    spec: base => ({
      ...base, policy: {
        ...base.policy, sourcePolicyCommand: analyzer,
        waivers: [{ id: 'approved-legacy-stub', reason: 'Known transitional behavior', approvedBy: 'fixture operator', scope: `stub:${port('allowed')}` }],
      },
    }),
  });
  try {
    checks(h);
    analyzerReport(h, report => stubAt(report, [port('allowed'), port('blocked')]));
    for (const unitId of ['allowed', 'blocked']) implement(h, { unitId }, { [port(unitId)]: content(unitId) });
    audit(h, { unitId: 'allowed' }, 2);
    audit(h, { unitId: 'blocked', scope: 'task-audit' });
    await expect(h.runtime().run({ until: 'unit:blocked' })).rejects.toThrow();
    expect(cert(h, 'allowed')?.status).toBe('certified');
    expect(cert(h, 'blocked')).toBeUndefined();
    const gates = h.read(ledger => ledger.listGateResults().filter(gate => gate.gateName === 'source-policy'));
    expect(gates).toContainEqual(expect.objectContaining({
      passed: true, evidence: expect.objectContaining({
        waived: [{ path: port('allowed'), rule: 'stub', waiverId: 'approved-legacy-stub' }],
      }),
    }));
    expect(gates).toContainEqual(expect.objectContaining({
      passed: false, findings: expect.arrayContaining([expect.objectContaining({ category: 'unowned-stub', filePath: port('blocked') })]),
    }));
    h.assertComplete();
  } finally { await h.close(); }
});
