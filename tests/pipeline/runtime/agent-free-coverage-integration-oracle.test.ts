import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { expect, it } from 'vitest';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { DEFAULT_FLOW_ID } from '../../../src/pipeline/flow.js';
import { writeFixture } from '../../helpers/migration-fixture.js';
import { processResult } from '../../helpers/scripted-migration-io.js';
import { audit, blob, cert, checks, content, coverageHarness, implement, port, ports, source, text } from './coverage-integration-fixture.js';

const core = port('core');
const singleUnit = { units: [ports('core', ['core'])], files: [source('core')] };

it.each([
  ['mismatch', undefined],
  ['no-op', 'made no change'],
  ['crash', 'could not evaluate'],
  ['timeout', 'could not evaluate'],
] as const)('26: mutation control %s is judged against an unmodified passing copy', async (mode, invalid) => {
  const h = await coverageHarness({
    ...singleUnit,
    spec: base => ({
      ...base, oracle: { verifyCommand: 'coverage-oracle', mutationCommand: 'coverage-mutate' },
      verification: { ...base.verification, maxConvergenceRounds: 1 },
    }),
  });
  try {
    const calls: { mode: string; observed: string; exitCode: number }[] = [];
    checks(h);
    h.script.command('coverage-oracle', req => req.command === 'coverage-oracle', async req => {
      const observed = await text(req.cwd, core);
      const label = basename(req.cwd).startsWith('oracle-clean-') ? 'clean'
        : basename(req.cwd).startsWith('oracle-mutation-') ? 'mutant' : 'workspace';
      const isMutant = label === 'mutant';
      const exitCode = isMutant && mode === 'crash' ? 139 : observed === content('core', 42) ? 0 : 1;
      calls.push({ mode: label, observed, exitCode });
      return {
        ...processResult(exitCode === 1 ? 'known mismatch: got 41, expected 42' : '', exitCode),
        timedOut: isMutant && mode === 'timeout',
      };
    });
    h.script.command('coverage-mutate', req => req.command === 'coverage-mutate', async req => {
      expect(basename(req.cwd)).toMatch(/^oracle-mutation-/);
      expect(await text(req.cwd, core)).toBe(content('core', 42));
      if (mode !== 'no-op') await writeFile(join(req.cwd, core), content('core', 41));
      return processResult('mutation command completed');
    });
    implement(h, { unitId: 'core' }, { [core]: content('core', 42) });
    audit(h, { unitId: 'core' }, 2);
    const migration = h.runtime().run({ until: 'oracle' });
    if (invalid) {
      await expect(migration).rejects.toThrow(invalid);
      const recorded = h.read(ledger => ledger.listGateResults().find(gate => gate.findings.some(f => f.category === 'oracle-mutation-invalid')));
      expect(recorded).toMatchObject({ passed: false, findings: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining(invalid) })]) });
      expect(h.read(ledger => ledger.getSafePoint('oracle'))).toBeUndefined();
    } else {
      await expect(migration).resolves.toMatchObject({ status: 'stopped' });
      const safe = h.read(ledger => ledger.getSafePoint('oracle'))!;
      expect(await blob(h, safe.treeOid, core)).toBe(content('core', 42));
      expect(h.read(ledger => ledger.listGateResults())).toContainEqual(expect.objectContaining({
        treeOid: safe.treeOid, passed: true, stage: 4, evidence: expect.objectContaining({ mode: 'full', runPassed: true }),
      }));
    }
    expect(calls.slice(0, 2)).toEqual([
      { mode: 'workspace', observed: content('core', 42), exitCode: 0 },
      { mode: 'clean', observed: content('core', 42), exitCode: 0 },
    ]);
    expect(calls.filter(call => call.mode === 'mutant')).toEqual(mode === 'no-op' ? [] : [
      { mode: 'mutant', observed: content('core', 41), exitCode: mode === 'crash' ? 139 : 1 },
    ]);
    h.assertComplete();
  } finally { await h.close(); }
});

it('27: fresh resumes reuse a retry-only change but rerun material profile changes on the same tree', async () => {
  const h = await coverageHarness(singleUnit);
  try {
    checks(h);
    implement(h, { unitId: 'core' }, { [core]: content('core') });
    audit(h, { unitId: 'core' }, 2);
    const initial = await h.runtime().run({ until: 'oracle' });
    expect(initial.status).toBe('stopped');
    const point = h.read(ledger => ledger.getSafePoint('oracle'))!;
    const { commitOid, treeOid, generation } = point;
    const cold = () => h.read(ledger => ledger.listVerifications(generation, treeOid).filter(row => row.cold));
    const requests = () => h.script.trace.events.filter(event => event.kind === 'process.request')
      .map(event => event.detail as { command: string; profile: string; stdin?: string });
    const buildGate = (verificationId: string) => h.read(ledger => ledger.listGateResults()
      .find(gate => gate.verificationId === verificationId && gate.evidence?.['gateKind'] === 'build'));
    const before = cold();
    expect(before).toHaveLength(1);
    const original = before[0]!;
    expect(original).toMatchObject({ stage: 4, treeOid, verificationTreeOid: treeOid, profileId: expect.any(String), status: 'passed' });
    expect(buildGate(original.id)).toMatchObject({ passed: true, evidence: { effectiveCommand: 'coverage-build' } });
    const priorRequests = requests();

    const retry = parseMigrationSpec({ ...h.spec, verification: { ...h.spec.verification, maxTaskRetries: 5 } });
    const stop = { until: 'oracle' } as const;
    const sameRun = { status: 'stopped', generation, runId: initial.runId };
    await expect(h.runtime({}, retry).resume(stop)).resolves.toMatchObject(sameRun);
    expect(cold()).toEqual(before);
    expect(requests()).toEqual(priorRequests);
    expect(h.read(ledger => ledger.getSafePoint('oracle'))).toEqual(point);

    const material = parseMigrationSpec({
      ...retry, target: { ...retry.target, commands: { ...retry.target.commands, build: 'coverage-build revised' } },
    });
    h.discardCursor(DEFAULT_FLOW_ID);
    await expect(h.runtime({}, material).resume(stop)).resolves.toMatchObject(sameRun);
    const after = cold();
    expect(after).toHaveLength(2);
    expect(after).toContainEqual(original);
    const reverified = after.find(row => row.id !== original.id)!;
    expect(reverified).toMatchObject({ stage: 4, treeOid, verificationTreeOid: treeOid, profileId: expect.any(String), status: 'passed' });
    expect(reverified.profileId).not.toBe(original.profileId);
    expect(reverified.sessionId).not.toBe(original.sessionId);
    expect(buildGate(reverified.id)).toMatchObject({
      treeOid, passed: true, evidence: { effectiveCommand: 'coverage-build revised', verificationProfileId: reverified.profileId },
    });
    const revisedRequests = requests().slice(priorRequests.length);
    expect(revisedRequests.map(({ command, profile }) => [command, profile])).toEqual([
      [h.spec.policy.sourcePolicyCommand, 'offline-verify'],
      ['coverage-build revised', 'offline-verify'],
      ['fixture-lint', 'offline-verify'],
      ['coverage-test', 'offline-verify'],
    ]);
    expect(JSON.parse(revisedRequests[0]!.stdin!) as unknown).toMatchObject({
      treeOid, profileId: reverified.profileId, scope: { kind: 'workspace' },
      commands: ['coverage-build revised', 'fixture-lint', 'coverage-test'],
    });
    expect(h.read(ledger => ({ head: ledger.getHead(), point: ledger.getSafePoint('oracle') })))
      .toMatchObject({ head: commitOid, point: { commitOid, treeOid, generation } });
    const resumes = h.read(ledger => ledger.listSessions().filter(session => session.command === 'resume'));
    expect(resumes).toHaveLength(2);
    h.assertComplete();
  } finally { await h.close(); }
});

it('28: passing unit and slice oracles cannot certify a full cross-unit mismatch', async () => {
  const producer = port('producer');
  const consumer = port('consumer');
  const h = await coverageHarness({
    units: [ports('producer', ['producer']), ports('consumer', ['consumer'], ['producer'])],
    files: [source('producer'), source('consumer', ['producer'])],
    spec: base => ({
      ...base, oracle: {
        captureCommand: 'coverage-capture',
        unitCommand: 'coverage-unit-oracle {unit}', sliceCommands: { consumer: 'coverage-slice-oracle' },
        differentialCommand: 'coverage-full-oracle',
      },
      verification: { ...base.verification, maxConvergenceRounds: 1 },
    }),
  });
  const number = async (cwd: string, file: string) => Number(/= (\d+)/.exec(await text(cwd, file))?.[1]);
  try {
    checks(h);
    await writeFixture(h.sourcePath, 'cross-unit-expected.txt', '5\n');
    h.script.command('coverage-capture', req => req.command === 'coverage-capture', async req => {
      await writeFixture(req.env!['AAMF_ORACLE_DIR']!, 'cross-unit-expected.txt', await text(req.cwd, 'cross-unit-expected.txt'));
      return processResult('captured source workspace contract');
    }, 1);
    h.script.command('coverage-unit-oracle', req => req.command.startsWith('coverage-unit-oracle '), async req => {
      const isProducer = req.env?.['AAMF_UNIT_ID'] === 'producer';
      return await number(req.cwd, isProducer ? producer : consumer) === (isProducer ? 2 : 3)
        ? processResult('unit behavior matched') : processResult('unit mismatch', 1);
    });
    h.script.command('coverage-slice-oracle', req => req.command === 'coverage-slice-oracle', async req =>
      (await number(req.cwd, consumer)) * 1 === 3 ? processResult('consumer fixture input matched') : processResult('slice mismatch', 1));
    h.script.command('coverage-full-oracle', req => req.command === 'coverage-full-oracle', async req => {
      const observed = (await number(req.cwd, producer)) * (await number(req.cwd, consumer));
      const expected = (await text(req.env!['AAMF_ORACLE_DIR']!, 'cross-unit-expected.txt')).trim();
      return String(observed) === expected ? processResult('encoded value matched') : processResult(`cross-unit output ${observed}, expected ${expected}`, 1);
    });
    for (const [unitId, value] of [['producer', 2], ['consumer', 3]] as const) {
      implement(h, { unitId }, { [port(unitId)]: content(unitId, value) });
      audit(h, { unitId }, 2);
    }
    await expect(h.runtime().run({ until: 'oracle' })).rejects.toThrow(/Stage 4 functional\/oracle verification failed/);
    expect(cert(h, 'producer')?.status).toBe('certified');
    expect(cert(h, 'consumer')?.status).toBe('certified');
    const gates = h.read(ledger => ledger.listGateResults());
    for (const [mode, scopeId] of [['unit', 'producer'], ['unit', 'consumer'], ['slice', 'consumer']]) {
      expect(gates).toContainEqual(expect.objectContaining({ passed: true, scopeId, evidence: expect.objectContaining({ mode }) }));
    }
    expect(gates).toContainEqual(expect.objectContaining({
      passed: false, treeOid: cert(h, 'consumer')!.treeOid, stage: 4,
      findings: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining('cross-unit output 6, expected 5') })]),
    }));
    for (const name of ['oracle', 'verified', 'final']) expect(h.read(ledger => ledger.getSafePoint(name))).toBeUndefined();
    h.assertComplete();
  } finally { await h.close(); }
});
