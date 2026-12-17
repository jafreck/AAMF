import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLanguageMetadata } from '../../src/languages/metadata.js';
import type { GateResult, SandboxExecRequest, SandboxExecutor } from '../../src/spec/contracts.js';
import {
  bindGate,
  createCommandGate,
  createContractWitnessGate,
  enforcePositiveEvidence,
  GateRunner,
  parseTestCounts,
} from '../../src/verification/gate-runner.js';
import { ObligationLedger } from '../../src/verification/obligation-ledger.js';

const TREE_OID = 'c'.repeat(40);
const OTHER_TREE_OID = 'd'.repeat(40);

function makeMockSandbox(
  handler: (req: SandboxExecRequest) => { exitCode: number; stdout?: string; stderr?: string; timedOut?: boolean },
): { sandbox: SandboxExecutor; requests: SandboxExecRequest[] } {
  const requests: SandboxExecRequest[] = [];
  const sandbox: SandboxExecutor = {
    confined: true,
    async exec(req) {
      requests.push(req);
      const out = handler(req);
      return {
        exitCode: out.exitCode,
        stdout: out.stdout ?? '',
        stderr: out.stderr ?? '',
        durationMs: 12,
        timedOut: out.timedOut ?? false,
      };
    },
  };
  return { sandbox, requests };
}

describe('enforcePositiveEvidence', () => {
  it('rejects executable test gates with 0 tests discovered or 0 tests passed unless waived', () => {
    const zeroDiscovered: GateResult = {
      gateName: 'unit-tests',
      tier: 2,
      passed: true,
      treeOid: TREE_OID,
      durationMs: 50,
      findings: [],
      evidence: { gateKind: 'test', testsDiscovered: 0, testsPassed: 0 },
    };

    const rejected = enforcePositiveEvidence(zeroDiscovered, { expectedTreeOid: TREE_OID });
    expect(rejected.passed).toBe(false);
    expect(rejected.findings.map((f) => f.category)).toContain('zero-tests-discovered');
    expect(rejected.findings.map((f) => f.category)).toContain('zero-tests-passed');

    const waived = enforcePositiveEvidence(zeroDiscovered, {
      expectedTreeOid: TREE_OID,
      waivers: [{ id: 'W-ZERO', scope: 'zero-tests:unit-tests', reason: 'Header-only type crate' }],
    });
    expect(waived.passed).toBe(true);
  });

  it('rejects semantic audit gates with empty coverage or not-checked status', () => {
    const emptyAudit: GateResult = {
      gateName: 'auditor',
      tier: 1,
      passed: true,
      treeOid: TREE_OID,
      durationMs: 100,
      findings: [],
      evidence: { gateKind: 'semantic-audit', checkedFiles: [], checkedSymbols: [] },
    };
    const rejectedEmpty = enforcePositiveEvidence(emptyAudit, { expectedTreeOid: TREE_OID });
    expect(rejectedEmpty.passed).toBe(false);
    expect(rejectedEmpty.findings[0]?.category).toBe('semantic-audit-empty-coverage');

    const notCheckedAudit: GateResult = {
      gateName: 'auditor',
      tier: 1,
      passed: true,
      treeOid: TREE_OID,
      durationMs: 100,
      findings: [],
      evidence: { gateKind: 'semantic-audit', status: 'not-checked', checkedFiles: ['a.rs'] },
    };
    const rejectedNotChecked = enforcePositiveEvidence(notCheckedAudit, { expectedTreeOid: TREE_OID });
    expect(rejectedNotChecked.passed).toBe(false);
    expect(rejectedNotChecked.findings[0]?.category).toBe('semantic-audit-not-checked');
  });

  it('rejects gate results whose treeOid does not match expectedTreeOid', () => {
    const stale: GateResult = {
      gateName: 'build',
      tier: 1,
      passed: true,
      treeOid: OTHER_TREE_OID,
      durationMs: 20,
      findings: [],
      evidence: { gateKind: 'build' },
    };

    const rejected = enforcePositiveEvidence(stale, { expectedTreeOid: TREE_OID });
    expect(rejected.passed).toBe(false);
    expect(rejected.findings[0]?.category).toBe('tree-oid-mismatch');
  });
});

describe('parseTestCounts & createCommandGate', () => {
  it('parses test counts for cargo, vitest, jest, pytest, go test, and dotnet test', () => {
    const cargo = parseTestCounts(
      'test result: ok. 4 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out\n'
      + 'test result: ok. 7 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n',
      '',
    );
    expect(cargo).toEqual({
      runner: 'cargo',
      testsDiscovered: 12,
      testsPassed: 11,
      testsFailed: 0,
      testsSkipped: 1,
    });

    const vitest = parseTestCounts(
      '\u001b[32m Tests \u001b[0m 14 passed | 2 skipped (16)\n',
      '',
    );
    expect(vitest).toEqual({
      runner: 'vitest',
      testsDiscovered: 16,
      testsPassed: 14,
      testsFailed: 0,
      testsSkipped: 2,
    });

    const pytest = parseTestCounts('====== 9 passed, 1 skipped in 0.34s ======', '');
    expect(pytest).toEqual({
      runner: 'pytest',
      testsDiscovered: 10,
      testsPassed: 9,
      testsFailed: 0,
      testsSkipped: 1,
    });

    const goVerbose = parseTestCounts('--- PASS: TestA (0.00s)\n--- PASS: TestB (0.00s)\nPASS\n', '');
    expect(goVerbose).toEqual({
      runner: 'go',
      testsDiscovered: 2,
      testsPassed: 2,
      testsFailed: 0,
      testsSkipped: 0,
    });

    const goNoTests = parseTestCounts('?   example.com/pkg   [no test files]\n', '');
    expect(goNoTests.testsDiscovered).toBe(0);
    expect(parseTestCounts('ok  \texample.com/pkg\t0.001s\n', '')).toMatchObject({ runner: 'go', testsPassed: 1 });

    const dotnet = parseTestCounts('Passed!  - Failed:     0, Passed:    18, Skipped:     1, Total:    19', '');
    expect(dotnet).toEqual({
      runner: 'dotnet',
      testsDiscovered: 19,
      testsPassed: 18,
      testsFailed: 0,
      testsSkipped: 1,
    });

    const jest = parseTestCounts('Tests:       1 failed, 1 skipped, 5 passed, 7 total\n', '');
    expect(jest).toEqual({
      runner: 'jest',
      testsDiscovered: 7,
      testsPassed: 5,
      testsFailed: 1,
      testsSkipped: 1,
    });

    expect(parseTestCounts('no test output here', '').runner).toBe('unknown');
  });

  it.each([true, false])('does not count skipped TAP tests as Go passes (complete summary: %s)', async complete => {
    const stdout = [
      'TAP version 13', '# Subtest: not executed', 'ok 1 - not executed # SKIP', '1..1',
      ...(complete ? ['# tests 1', '# suites 0', '# pass 0', '# fail 0', '# cancelled 0', '# skipped 1', '# todo 0'] : []),
    ].join('\n');
    const { sandbox } = makeMockSandbox(() => ({ exitCode: 0, stdout }));
    const gate = createCommandGate({ name: 'test', tier: 1, kind: 'test', command: 'node --test', cwd: '/w', sandbox });
    const summary = await new GateRunner().runAll(TREE_OID, [bindGate(gate, { treeOid: TREE_OID }, { gateKind: 'test' })]);
    expect(summary).toMatchObject({
      passed: false,
      results: [{ evidence: { testRunner: 'node', testsPassed: 0 } }],
    });
  });

  it('uses the instrumented Node report before other test summaries from the selected pack', async () => {
    const { sandbox } = makeMockSandbox(() => ({
      exitCode: 0,
      stdout: 'TAP version 13\nAAMF_NODE_TESTS 4 3 0 0\nAAMF_NODE_TESTS 2 1 0 1\nTests: 8 passed, 8 total\n',
    }));
    const gate = createCommandGate({
      name: 'test', tier: 1, kind: 'test', command: 'run-workspace-tests', cwd: '/w', sandbox,
      languagePack: resolveLanguageMetadata('javascript'),
    });
    const result = await gate.run({ treeOid: TREE_OID });
    expect(result.evidence).toMatchObject({
      testRunner: 'node', testsDiscovered: 2, testsPassed: 1, testsFailed: 0, testsSkipped: 1,
    });
  });

  it('records failure findings when command exits non-zero or times out', async () => {
    const { sandbox } = makeMockSandbox((req) =>
      req.command.includes('hang')
        ? { exitCode: 124, stderr: 'timed out', timedOut: true }
        : { exitCode: 1, stderr: 'error[E0308]: mismatched types' },
    );

    const failGate = createCommandGate({ name: 'build', tier: 1, kind: 'build', command: 'cargo build', cwd: '/w', sandbox });
    const failRes = await failGate.run({ treeOid: TREE_OID });
    expect(failRes.passed).toBe(false);
    expect(failRes.findings[0]?.message).toContain('mismatched types');

    const hangGate = createCommandGate({ name: 'hang', tier: 1, kind: 'build', command: 'cargo hang', cwd: '/w', sandbox });
    const hangRes = await hangGate.run({ treeOid: TREE_OID });
    expect(hangRes.passed).toBe(false);
    expect(hangRes.findings[0]?.message).toContain('timed out');
  });

  it('records only unambiguous Cargo tests reported as passing', async () => {
    const { sandbox } = makeMockSandbox(() => ({
      exitCode: 0,
      stdout: [
        'test codec::tests::ran ... \x1b[32mok\x1b[0m',
        'test codec::tests::skipped ... ignored, needs fixtures',
        'test codec::tests::failed ... FAILED',
        'test codec::tests::ambiguous ... ok',
        'test codec::tests::ambiguous ... ignored',
        'test result: ok. 2 passed; 0 failed; 2 ignored; 0 measured; 0 filtered out',
      ].join('\n'),
    }));
    const gate = createCommandGate({ name: 'test', tier: 1, kind: 'test', command: 'cargo test', cwd: '/w', sandbox });
    expect((await gate.run({ treeOid: TREE_OID })).evidence?.['passedTestNames']).toEqual(['codec::tests::ran']);
  });

  it('uses a supplied test reporter and recognizes diagnostics in its source files', async () => {
    const { sandbox } = makeMockSandbox(() => ({
      exitCode: 1,
      stdout: 'FAIL compilation\nTOY OK alpha',
      stderr: ' --> src/example.toy:2:7',
    }));
    const gate = createCommandGate({
      name: 'test', tier: 1, kind: 'test', command: 'toy test', cwd: '/w', sandbox,
      languagePack: {
        testOutputs: [{
          id: 'toy',
          parseCounts: (out) => out.includes('TOY OK') ? {
            testsDiscovered: 1, testsPassed: 1, testsFailed: 0, testsSkipped: 0,
          } : undefined,
          passingNames: (stdout) => [...stdout.matchAll(/^TOY OK (\w+)$/gm)].map((match) => match[1]!),
        }],
      },
    });
    const result = await gate.run({ treeOid: TREE_OID });
    expect(result.passed).toBe(false);
    expect(result.findings[0]?.repairPaths).toEqual(['src/example.toy']);
    expect(result.evidence).toMatchObject({ testRunner: 'toy', testsDiscovered: 1, passedTestNames: ['alpha'] });
    expect(parseTestCounts('FAIL sample.test.js\nTests: 1 failed, 5 passed, 6 total\n', '').runner).toBe('jest');
  });

  it('does not credit loose package output over a secondary runner reporting zero passing tests', async () => {
    const { sandbox } = makeMockSandbox(() => ({
      exitCode: 0,
      stdout: 'ok  \texample.com/pkg\t0.001s\nTests: 1 skipped, 1 total\n',
    }));
    const gate = createCommandGate({
      name: 'test', tier: 1, kind: 'test', command: 'run-workspace-tests', cwd: '/w', sandbox,
      languagePack: resolveLanguageMetadata('go'),
    });
    const result = await gate.run({ treeOid: TREE_OID });
    expect(result.evidence).toMatchObject({ testRunner: 'jest', testsDiscovered: 1, testsPassed: 0, testsSkipped: 1 });
    expect(parseTestCounts('ok  \texample.com/pkg\t(cached)\n', '')).toMatchObject({ runner: 'go', testsPassed: 1 });
    expect(parseTestCounts('ok setup complete\n', '')).toMatchObject({ runner: 'unknown', testsPassed: 0 });
  });

  it('executes constructed commands verbatim via SandboxExecutor with profile=offline-verify', async () => {
    const { sandbox, requests } = makeMockSandbox(() => ({
      exitCode: 0,
      stdout: 'test result: ok. 6 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out',
    }));

    const lintGate = createCommandGate({
      name: 'unit-lint',
      tier: 2,
      kind: 'lint',
      command: 'cargo clippy -p core-crate --all-targets -- -D warnings -A dead_code',
      cwd: '/workspace/target',
      sandbox,
    });

    const testGate = createCommandGate({
      name: 'unit-test',
      tier: 2,
      kind: 'test',
      command: 'cargo test -p core-crate',
      cwd: '/workspace/target',
      sandbox,
    });

    const persisted: GateResult[] = [];
    const runner = new GateRunner({
      onGateResult: (r) => {
        persisted.push(r);
      },
    });

    const summary = await runner.runAll(TREE_OID, [
      bindGate(testGate, { treeOid: TREE_OID }, { gateKind: 'test' }),
      bindGate(lintGate, { treeOid: TREE_OID }, { gateKind: 'lint' }),
    ]);

    expect(summary.passed).toBe(true);
    expect(persisted).toHaveLength(2);
    expect(requests.every((r) => r.profile === 'offline-verify')).toBe(true);
    expect(requests[1]?.command).toBe('cargo clippy -p core-crate --all-targets -- -D warnings -A dead_code');
    expect(summary.results[0]?.evidence?.['testsPassed']).toBe(6);
    expect(summary.results[1]?.evidence?.['effectiveCommand']).toBe(requests[1]?.command);
  });

  it('runs gates ordered by tier and catches gate exceptions fail-closed', async () => {
    const executionOrder: string[] = [];
    const runner = new GateRunner({ failFast: false });

    const tier2Gate = {
      name: 't2',
      tier: 2 as const,
      async run(): Promise<GateResult> {
        executionOrder.push('t2');
        return { gateName: 't2', tier: 2, passed: true, treeOid: TREE_OID, durationMs: 1, findings: [] };
      },
    };
    const tier0ThrowingGate = {
      name: 't0-boom',
      tier: 0 as const,
      async run(): Promise<GateResult> {
        executionOrder.push('t0-boom');
        throw new Error('simulated crash');
      },
    };

    const summary = await runner.runAll(TREE_OID, [
      bindGate(tier2Gate, undefined),
      bindGate(tier0ThrowingGate, undefined),
    ]);

    expect(executionOrder).toEqual(['t0-boom', 't2']);
    expect(summary.passed).toBe(false);
    expect(summary.failedResults[0]?.findings[0]?.category).toBe('gate-exception');
  });

  it('rejects passing sharded semantic-audit results that omit assigned expectedCheckedFiles', () => {
    const incomplete = enforcePositiveEvidence(
      {
        gateName: 'unit-audit:abi:shard-1',
        tier: 2,
        passed: true,
        treeOid: TREE_OID,
        durationMs: 10,
        findings: [],
        evidence: {
          gateKind: 'semantic-audit',
          checkedFiles: ['crates/abi/src/a.rs'],
          checkedSymbols: ['foo'],
        },
      },
      {
        expectedTreeOid: TREE_OID,
        gateKind: 'semantic-audit',
        expectedCheckedFiles: ['crates/abi/src/a.rs', 'crates/abi/src/b.rs'],
      },
    );
    expect(incomplete.passed).toBe(false);
    expect(incomplete.findings.some((f) => f.category === 'semantic-audit-incomplete-coverage')).toBe(true);

    const complete = enforcePositiveEvidence(
      {
        gateName: 'unit-audit:abi:shard-1',
        tier: 2,
        passed: true,
        treeOid: TREE_OID,
        durationMs: 10,
        findings: [],
        evidence: {
          gateKind: 'semantic-audit',
          checkedFiles: ['crates/abi/src/a.rs', 'crates/abi/src/b.rs'],
          checkedSymbols: ['foo'],
        },
      },
      {
        expectedTreeOid: TREE_OID,
        gateKind: 'semantic-audit',
        expectedCheckedFiles: ['crates/abi/src/a.rs', 'crates/abi/src/b.rs'],
      },
    );
    expect(complete.passed).toBe(true);
  });
});

describe('createContractWitnessGate', () => {
  const scratchDir = join(tmpdir(), 'aamf-tests', 'verification', `witness-${process.pid}`);

  afterEach(async () => {
    await rm(scratchDir, { recursive: true, force: true });
  });

  it('fails closed when declared contract files are missing and passes when compiler witness succeeds', async () => {
    await mkdir(scratchDir, { recursive: true });
    const { sandbox, requests } = makeMockSandbox(() => ({ exitCode: 0, stdout: 'checked ok' }));

    const missingGate = createContractWitnessGate({
      boundaryId: 'public-api',
      cwd: scratchDir,
      witnessCommand: 'cargo check --tests',
      contractPaths: ['src/public_contract.rs'],
      sandbox,
    });
    const missingRes = await missingGate.run({ treeOid: TREE_OID });
    expect(missingRes.passed).toBe(false);
    expect(missingRes.findings[0]?.category).toBe('missing-boundary-contract');
    expect(requests).toHaveLength(0);

    await mkdir(join(scratchDir, 'src'), { recursive: true });
    await writeFile(join(scratchDir, 'src', 'public_contract.rs'), 'pub trait Api {}');

    const okRes = await missingGate.run({ treeOid: TREE_OID });
    expect(okRes.passed).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.profile).toBe('offline-verify');
  });
});

describe('ObligationLedger', () => {
  it('enforces concrete evidenceTreeOid on discharge, operator-only waivers, unverified tracking, and closure', () => {
    const ledger = new ObligationLedger({
      waivers: [
        {
          id: 'OP-W1',
          scope: 'non-code-asset:docs/legacy.pdf',
          reason: 'Out of scope per operator approval',
          approvedBy: 'lead-eng',
        },
      ],
    });

    ledger.seed([
      { id: 'ob-file-1', kind: 'source-file', subject: 'src/codec.c', unitId: 'core' },
      { id: 'ob-prof-win', kind: 'build-profile', subject: 'windows-msvc' },
      { id: 'ob-asset-1', kind: 'non-code-asset', subject: 'docs/legacy.pdf' },
    ]);
    ledger.seedPlaceholders([
      { id: 'ob-stub-1', subject: 'crates/core/src/codec.rs:decode', ownerTaskId: 'task-1', unitId: 'core' },
    ]);

    // Still open -> not closed
    expect(ledger.assertClosed().closed).toBe(false);
    expect(ledger.assertClosed().open).toBe(4);

    // Reject missing evidenceTreeOid
    expect(() => ledger.discharge('ob-file-1', '   ')).toThrow(/evidenceTreeOid/);

    // Discharge file and placeholder with concrete treeOid
    ledger.discharge('ob-file-1', TREE_OID, 'migrated and verified');
    ledger.discharge('ob-stub-1', TREE_OID, 'placeholder implemented');

    // Mark unavailable build profile explicitly unverified (never silently passed)
    expect(() => ledger.markUnverified('ob-prof-win', '')).toThrow(/reason/);
    const unverifiedRec = ledger.markUnverified('ob-prof-win', 'Windows MSVC toolchain unavailable on macOS host');
    expect(unverifiedRec.status).toBe('unverified');

    // Reject self-waiver / unapproved waiver not in spec.policy.waivers
    expect(() =>
      ledger.waive('ob-asset-1', {
        id: 'RESOLVER-SELF-WAIVER',
        scope: 'non-code-asset:docs/legacy.pdf',
        reason: 'agent tried to self-waive',
      }),
    ).toThrow(/unapproved waiver/);

    // Reject valid waiver applied to an out-of-scope obligation
    expect(() => ledger.waive('ob-file-1', 'OP-W1')).toThrow(/does not cover/);

    // Accept explicit operator waiver matching spec.policy.waivers
    const waivedRec = ledger.waive('ob-asset-1', 'OP-W1');
    expect(waivedRec.status).toBe('waived');
    expect(waivedRec.waiverReason).toContain('OP-W1');

    // Closure passes on matching treeOid, fails on mismatched treeOid
    const report = ledger.assertClosed(TREE_OID);
    expect(report).toMatchObject({
      total: 4,
      discharged: 2,
      waived: 1,
      unverified: 1,
      open: 0,
      closed: true,
      unverifiedIds: ['ob-prof-win'],
    });

    const staleReport = ledger.assertClosed(OTHER_TREE_OID);
    expect(staleReport.closed).toBe(false);
    expect(staleReport.mismatchedTreeIds).toEqual(['ob-file-1', 'ob-stub-1']);

    // Query helpers & duplicate/unknown guards
    expect(ledger.get('ob-file-1')?.status).toBe('discharged');
    expect(ledger.list({ status: 'unverified' })).toHaveLength(1);
    expect(ledger.list({ unitId: 'core' })).toHaveLength(2);
    expect(() => ledger.seed([{ id: 'ob-file-1', kind: 'source-file', subject: 'dup.c' }])).toThrow(/already exists/);
    expect(() => ledger.discharge('unknown-id', TREE_OID)).toThrow(/not found/);
    expect(typeof vi.fn).toBe('function');
  });

  it('enforces typed attributable ObligationWitness validation and rejects rubber-stamp or mismatched discharges', () => {
    const ledger = new ObligationLedger();
    ledger.seed([
      { id: 'ob-cmd', kind: 'build-profile', subject: 'default' },
      { id: 'ob-audit', kind: 'entry-point', subject: 'src/main.c' },
      { id: 'ob-art', kind: 'non-code-asset', subject: 'assets/schema.json' },
      { id: 'ob-cert', kind: 'source-file', subject: 'src/core.c', unitId: 'core' },
      { id: 'ob-oracle', kind: 'audit-debt', subject: 'parity debt', unitId: 'core' },
      { id: 'ob-task', kind: 'skeleton-placeholder', subject: 'stub', unitId: 'core', ownerTaskId: 't1' },
    ]);

    // Reject rubber-stamp and blank strings
    expect(() => ledger.discharge('ob-cmd', TREE_OID, 'Verified during Stage 5 certification')).toThrow(/rubber-stamp/);
    expect(() => ledger.discharge('ob-cmd', TREE_OID, '   ')).toThrow(/non-empty evidence/);

    // Reject witness whose treeOid disagrees with explicit evidenceTreeOid
    expect(() =>
      ledger.discharge('ob-cmd', TREE_OID, {
        kind: 'command',
        treeOid: OTHER_TREE_OID,
        gateName: 'verified-build',
        passed: true,
        summary: 'build passed',
      }),
    ).toThrow(/does not match/);

    // All 6 discriminated witness kinds succeed and store typed witnesses
    const cmdRec = ledger.discharge('ob-cmd', {
      kind: 'command',
      treeOid: TREE_OID,
      gateName: 'verified-build',
      command: 'cargo build',
      exitCode: 0,
      passed: true,
      verificationProfileId: 'prof-1',
      summary: 'Build passed on host',
    });
    expect(cmdRec.witness?.kind).toBe('command');
    expect(cmdRec.evidenceTreeOid).toBe(TREE_OID);

    const auditRec = ledger.discharge('ob-audit', {
      kind: 'auditor-verdict',
      treeOid: TREE_OID,
      shardId: 'workspace-seam',
      verdict: 'verified',
      evidenceText: 'Checked crates/app/src/main.rs',
      summary: 'Entry point verified by workspace-seam shard',
    });
    expect(auditRec.witness?.kind).toBe('auditor-verdict');

    const artRec = ledger.discharge('ob-art', {
      kind: 'verified-artifact',
      treeOid: TREE_OID,
      paths: ['assets/schema.json'],
      blobOids: { 'assets/schema.json': 'b'.repeat(40) },
      summary: 'Asset verified in Git tree',
    });
    expect(artRec.witness?.kind).toBe('verified-artifact');

    const certRec = ledger.discharge('ob-cert', {
      kind: 'unit-certificate',
      treeOid: TREE_OID,
      unitId: 'core',
      unitVersion: 1,
      certCommitOid: 'c'.repeat(40),
      evidenceClass: 'unit-tests-only',
      status: 'certified',
      summary: 'Certified in unit core@v1',
    });
    expect(certRec.witness?.kind).toBe('unit-certificate');

    const oracleRec = ledger.discharge('ob-oracle', {
      kind: 'behavioral-oracle',
      treeOid: TREE_OID,
      gateName: 'verified-oracle',
      commandsRun: ['verify', 'differential'],
      verificationProfileId: 'prof-1',
      summary: 'Confirmed by differential oracle',
    });
    expect(oracleRec.witness?.kind).toBe('behavioral-oracle');

    const taskRec = ledger.discharge('ob-task', {
      kind: 'task-completion',
      treeOid: TREE_OID,
      taskId: 't1',
      unitId: 'core',
      summary: 'Implemented by task t1',
    });
    expect(taskRec.witness?.kind).toBe('task-completion');

    expect(ledger.assertClosed(TREE_OID).closed).toBe(true);
  });
});
