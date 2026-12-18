import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GateResult, SandboxExecRequest, SandboxExecutor } from '../../src/spec/contracts.js';
import {
  buildDiagnosticPack,
  computeFindingId,
} from '../../src/verification/diagnostic-pack.js';
import type { ClosureReport } from '../../src/verification/obligation-ledger.js';
import {
  computeAssuranceLevel,
  explainAssuranceLevel,
  OracleRunner,
  verifyBaselineIntegrity,
} from '../../src/verification/oracle.js';

const FINAL_TREE = 'e'.repeat(40);
const STALE_TREE = 'f'.repeat(40);

const CLOSED_LEDGER: ClosureReport = {
  total: 3,
  discharged: 3,
  waived: 0,
  unverified: 0,
  open: 0,
  closed: true,
  openIds: [],
  unverifiedIds: [],
  mismatchedTreeIds: [],
};

describe('OracleRunner & golden baseline tamper detection', () => {
  const workDir = join(tmpdir(), 'aamf-tests', 'verification', `oracle-${process.pid}`);
  const sourceDir = join(workDir, 'source');
  const targetDir = join(workDir, 'target');
  const baselineDir = join(workDir, 'frozen-baseline');

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('captures golden baseline with SHA-256 manifest, verifies target, and detects tampering', async () => {
    await mkdir(sourceDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });

    const seenProfiles: string[] = [];
    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(req: SandboxExecRequest) {
        seenProfiles.push(req.profile);
        if (req.command === 'capture-golden') {
          await writeFile(join(baselineDir, 'vector-1.json'), '{"out":42}\n');
          return { exitCode: 0, stdout: 'captured', stderr: '', durationMs: 10, timedOut: false };
        }
        return { exitCode: 0, stdout: 'diff ok', stderr: '', durationMs: 15, timedOut: false };
      },
    };

    const runner = new OracleRunner(sandbox, {
      captureCommand: 'capture-golden',
      verifyCommand: 'verify-target',
      differentialCommand: 'diff-source-target',
    });

    // Reject capturing inside an agent writable root
    const badCapture = await runner.captureGoldenBaseline(sourceDir, join(targetDir, 'baseline'), {
      sourceFingerprint: 'source-1',
      agentWritableRoots: [targetDir],
    });
    expect(badCapture.passed).toBe(false);
    expect(badCapture.error).toContain('isolated outside');

    // Capture in isolated directory
    const capture = await runner.captureGoldenBaseline(sourceDir, baselineDir, {
      sourceFingerprint: 'source-1',
      agentWritableRoots: [targetDir],
    });
    expect(capture.passed).toBe(true);
    expect(capture.manifest?.files['vector-1.json']).toBeDefined();

    // Integrity passes and verifyTarget succeeds
    const integrityOk = await verifyBaselineIntegrity(baselineDir);
    expect(integrityOk.valid).toBe(true);

    const verifyOk = await runner.verifyTarget(targetDir, baselineDir, {
      treeOid: FINAL_TREE,
      sourceRoot: sourceDir,
      sourceFingerprint: 'source-1',
    });
    expect(verifyOk.passed).toBe(true);
    expect(verifyOk.tier).toBe(3);
    expect(seenProfiles.every((p) => p === 'offline-verify')).toBe(true);

    const stale = await runner.verifyTarget(targetDir, baselineDir, {
      treeOid: FINAL_TREE,
      sourceRoot: sourceDir,
      sourceFingerprint: 'source-2',
    });
    expect(stale.passed).toBe(false);
    expect(stale.findings[0]?.message).toContain('indexed source');

    // Tamper with a golden baseline artifact -> must be detected before running verification
    await writeFile(join(baselineDir, 'vector-1.json'), '{"out":999}\n');
    const tampered = await runner.verifyTarget(targetDir, baselineDir, {
      treeOid: FINAL_TREE,
      sourceRoot: sourceDir,
      sourceFingerprint: 'source-1',
    });
    expect(tampered.passed).toBe(false);
    expect(tampered.findings[0]?.category).toBe('baseline-tampered');
    expect(tampered.findings[0]?.message).toContain('vector-1.json');

    // Inject an unexpected file into frozen baseline -> also detected
    await writeFile(join(baselineDir, 'vector-1.json'), '{"out":42}\n');
    await writeFile(join(baselineDir, 'injected.txt'), 'sneaky');
    const injected = await verifyBaselineIntegrity(baselineDir);
    expect(injected.valid).toBe(false);
    expect(injected.reasons.some((r) => r.includes('injected.txt'))).toBe(true);
  });

  it.each([
    ['always passes', 'accepted the deliberately mutated target'],
    ['fails on second invocation', 'accepted the deliberately mutated target'],
    ['workspace error', 'Mutation workspace failed: checkout failed'],
    ['no change', 'made no change'],
    ['setup failed', 'Mutation command failed'],
    ['control failed', 'unmodified control'],
    ['timed out', 'could not evaluate'],
    ['cancelled', 'could not evaluate'],
    ['command missing', 'could not evaluate'],
  ])('fails closed and cleans up the mutation workspace when the verifier %s', async (scenario, message) => {
    await mkdir(targetDir, { recursive: true });
    const seen = new Set<string>();
    const runner = new OracleRunner({
      confined: true,
      async exec(req) {
        const ok = { stdout: '', stderr: '', durationMs: 1, timedOut: false, exitCode: 0 };
        if (req.cwd === targetDir) return ok;
        expect(req.writableRoots).toEqual([req.cwd]);
        expect(req.env?.['CARGO_TARGET_DIR']).toBeUndefined();
        const file = join(req.cwd, 'value');
        if (req.command === 'mutate') {
          if (scenario === 'workspace error') throw new Error('checkout failed');
          if (scenario !== 'no change') await writeFile(file, 'bad');
          return { ...ok, exitCode: scenario === 'setup failed' ? 1 : 0 };
        }
        if (scenario === 'fails on second invocation') {
          if (seen.has(req.cwd)) return { ...ok, exitCode: 1 };
          seen.add(req.cwd);
          return ok;
        }
        if (await readFile(file, 'utf8') === FINAL_TREE) {
          return { ...ok, exitCode: scenario === 'control failed' ? 1 : 0 };
        }
        return {
          ...ok,
          exitCode: scenario === 'command missing' ? 127 : scenario === 'always passes' ? 0 : 1,
          timedOut: scenario === 'timed out',
          cancelled: scenario === 'cancelled',
        };
      },
    }, { verifyCommand: 'verify', mutationCommand: 'mutate' });
    const result = await runner.verifyTarget(targetDir, baselineDir, {
      treeOid: FINAL_TREE,
      env: { CARGO_TARGET_DIR: join(workDir, 'cache') },
      requireBaselineManifest: false,
      mutationWorkspace: {
        leaseRoot: workDir,
        excludeMatcher: () => false,
        gitRepo: {
          materializeTreeToDir: (oid, dir) => writeFile(join(dir, 'value'), oid),
          writeTreeFromDir: (dir) => readFile(join(dir, 'value'), 'utf8'),
        },
      },
    });
    expect(result.passed).toBe(false);
    expect(result.findings[0]?.category).toBe('oracle-mutation-invalid');
    expect(result.findings[0]?.message).toContain(message);
    expect(await readdir(workDir)).toEqual(['target']);
  });

  it('supports unit-mode oracle verification and fails closed on unsafe unitId or failing oracle command', async () => {
    await mkdir(targetDir, { recursive: true });
    const seenCmds: string[] = [];
    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(req) {
        seenCmds.push(req.command);
        return req.command.includes('fail-unit')
          ? { exitCode: 1, stdout: '', stderr: 'unit mismatch', durationMs: 5, timedOut: false }
          : { exitCode: 0, stdout: 'unit ok', stderr: '', durationMs: 5, timedOut: false };
      },
    };
    const runner = new OracleRunner(sandbox, { unitCommand: 'verify-unit --pkg {unit}' });

    const unitOk = await runner.verifyTarget(targetDir, baselineDir, {
      treeOid: FINAL_TREE,
      mode: 'unit',
      unitId: 'core-pkg',
      requireBaselineManifest: false,
    });
    expect(unitOk.passed).toBe(true);
    expect(unitOk.tier).toBe(2);
    expect(seenCmds[0]).toBe('verify-unit --pkg core-pkg');

    const unsafeUnit = await runner.verifyTarget(targetDir, baselineDir, {
      treeOid: FINAL_TREE,
      mode: 'unit',
      unitId: 'bad;rm -rf /',
      requireBaselineManifest: false,
    });
    expect(unsafeUnit.passed).toBe(false);
    expect(unsafeUnit.findings[0]?.category).toBe('oracle-config-error');

    const unitFail = await runner.verifyTarget(targetDir, baselineDir, {
      treeOid: FINAL_TREE,
      mode: 'unit',
      unitId: 'fail-unit',
      requireBaselineManifest: false,
    });
    expect(unitFail.passed).toBe(false);
    expect(unitFail.findings[0]?.category).toBe('oracle-unit-failure');
  });

  it('stops after an oracle command changes the verified checkout', async () => {
    await mkdir(targetDir, { recursive: true });
    const seen: string[] = [];
    const runner = new OracleRunner({
      confined: true,
      async exec(req) {
        seen.push(req.command);
        if (req.command === 'policy') await writeFile(join(targetDir, 'deliverable.rs'), 'changed');
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
      },
    }, { policyCommand: 'policy', verifyCommand: 'verify', differentialCommand: 'diff' });
    const result = await runner.verifyTarget(targetDir, baselineDir, {
      treeOid: FINAL_TREE,
      requireBaselineManifest: false,
      onCommandComplete: async () => {
        if (await readFile(join(targetDir, 'deliverable.rs'), 'utf8').catch(() => '') !== '') {
          throw new Error('deliverable.rs');
        }
      },
    });
    expect(result.passed).toBe(false);
    expect(result.findings[0]).toMatchObject({
      category: 'oracle-workspace-mutated',
      message: expect.stringContaining('deliverable.rs'),
    });
    expect(seen).toEqual(['policy']);
  });

});

describe('computeAssuranceLevel', () => {
  const testGate: GateResult = {
    gateName: 'workspace-tests',
    tier: 3,
    passed: true,
    treeOid: FINAL_TREE,
    durationMs: 100,
    findings: [],
    evidence: { gateKind: 'test', testsDiscovered: 20, testsPassed: 20, verificationProfileId: 'v1' },
  };
  const auditGate: GateResult = {
    gateName: 'final-audit',
    tier: 3,
    passed: true,
    treeOid: FINAL_TREE,
    durationMs: 120,
    findings: [],
    evidence: { gateKind: 'semantic-audit', checkedFiles: ['src/lib.rs'] },
  };
  const operatorOracleGate: GateResult = {
    gateName: 'oracle-verify',
    tier: 3,
    passed: true,
    treeOid: FINAL_TREE,
    durationMs: 200,
    findings: [],
    evidence: { gateKind: 'oracle', mode: 'full', commandsRun: ['differential'], verificationProfileId: 'v1' },
  };

  it('supersedes only prior invalid controls for a matching successful verification profile', () => {
    const oracle = operatorOracleGate;
    const otherProfileOracle = { ...operatorOracleGate, evidence: { ...operatorOracleGate.evidence, verificationProfileId: 'v0' } };
    const invalid = { ...oracle, passed: false, findings: [
      { id: 'control', category: 'oracle-mutation-invalid', message: 'timeout', severity: 'critical' as const },
    ] };
    const check = (...results: GateResult[]) => computeAssuranceLevel({
      finalTreeOid: FINAL_TREE, obligationClosure: CLOSED_LEDGER, verificationProfileId: 'v1',
      gateResults: [testGate, auditGate, ...results],
    });
    expect(check(invalid, oracle)).toBe('differentially-verified');
    expect(check(oracle, invalid)).toBe('unverified');
    expect(check(invalid, otherProfileOracle)).toBe('unverified');
    expect(check(otherProfileOracle)).toBe('built-and-audited');
  });

  it('clears audit failures only by a later pass for the same shard and requires current-profile tests', () => {
    const shardGate = (shardId: string, passed: boolean): GateResult => ({
      ...auditGate, gateName: `final-audit:${shardId}`, passed,
      findings: passed ? [] : [{ id: `${shardId}-defect`, category: 'semantic', message: 'defect', severity: 'critical' }],
      evidence: { ...auditGate.evidence, shardId },
    });
    const aggregate = (shards: readonly { id: string; passed: boolean }[]): GateResult => ({
      ...auditGate, passed: shards.every((s) => s.passed),
      findings: shards.every((s) => s.passed) ? [] : [{ id: 'a-defect', category: 'semantic', message: 'defect', severity: 'critical' }],
      evidence: { ...auditGate.evidence, shards },
    });
    const level = (...results: GateResult[]) => computeAssuranceLevel({
      finalTreeOid: FINAL_TREE, obligationClosure: CLOSED_LEDGER, verificationProfileId: 'v1', gateResults: [testGate, ...results],
    });
    expect(level(shardGate('A', false), shardGate('B', true), auditGate)).toBe('unverified');
    expect(level(shardGate('A', false), shardGate('A', true))).toBe('built-and-audited');
    expect(level(aggregate([{ id: 'A', passed: false }, { id: 'B', passed: true }]), aggregate([{ id: 'B', passed: true }]))).toBe('unverified');
    expect(level(aggregate([{ id: 'A', passed: false }, { id: 'B', passed: true }]), aggregate([{ id: 'A', passed: true }, { id: 'B', passed: true }]))).toBe('built-and-audited');

    const taskAudit: GateResult = {
      ...auditGate, gateName: 'task-audit:core-t01', passed: false,
      findings: [{ id: 'f1', category: 'semantic', message: 'defect', severity: 'major' }],
    };
    const withDebt = (settledAuditDebtIds: string[]) => computeAssuranceLevel({
      finalTreeOid: FINAL_TREE, obligationClosure: CLOSED_LEDGER, verificationProfileId: 'v1',
      gateResults: [testGate, taskAudit, auditGate], settledAuditDebtIds,
    });
    expect(withDebt(['audit-debt:core:task:core-t01:f1'])).toBe('built-and-audited');
    expect(withDebt(['audit-debt:core:task:core-t02:f1'])).toBe('unverified');
    expect(withDebt([])).toBe('unverified');

    const oldProfileTest = { ...testGate, evidence: { ...testGate.evidence, verificationProfileId: 'v0' } };
    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE, obligationClosure: CLOSED_LEDGER, verificationProfileId: 'v1', gateResults: [oldProfileTest, auditGate],
    })).toBe('unverified');
  });

  it('classifies differentially-verified, built-and-audited, and unverified accurately', () => {
    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE, verificationProfileId: 'v1',
      gateResults: [testGate, auditGate, operatorOracleGate],
      obligationClosure: CLOSED_LEDGER,
    })).toBe('differentially-verified');

    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE, verificationProfileId: 'v1',
      gateResults: [testGate, operatorOracleGate, auditGate, { ...auditGate, passed: false }],
      obligationClosure: CLOSED_LEDGER,
    })).toBe('unverified');

    for (const commandsRun of [['policy'], ['slice'], ['unit']]) {
      expect(computeAssuranceLevel({
        finalTreeOid: FINAL_TREE, verificationProfileId: 'v1',
        gateResults: [testGate, auditGate, {
          ...operatorOracleGate,
          evidence: { ...operatorOracleGate.evidence, commandsRun },
        }],
        operatorOraclePassed: true,
        obligationClosure: CLOSED_LEDGER,
      })).toBe('built-and-audited');
    }

    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE, verificationProfileId: 'v1',
      gateResults: [testGate, auditGate],
      obligationClosure: CLOSED_LEDGER,
    })).toBe('built-and-audited');

    // Missing audit on exact finalTreeOid (stale tree) -> unverified
    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE, verificationProfileId: 'v1',
      gateResults: [testGate, { ...auditGate, treeOid: STALE_TREE }],
      obligationClosure: CLOSED_LEDGER,
    })).toBe('unverified');

    // Unverified build profile in obligation ledger -> unverified
    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE, verificationProfileId: 'v1',
      gateResults: [testGate, auditGate, operatorOracleGate],
      obligationClosure: { ...CLOSED_LEDGER, unverified: 1, unverifiedIds: ['ob-win'] },
    })).toBe('unverified');

    // Mismatched-tree closure failures accurately report stale/mismatched evidence IDs (not just "0 open")
    const mismatchExplanation = explainAssuranceLevel({
      finalTreeOid: FINAL_TREE, verificationProfileId: 'v1',
      gateResults: [testGate, auditGate, operatorOracleGate],
      obligationClosure: {
        ...CLOSED_LEDGER,
        closed: false,
        mismatchedTreeIds: ['entry-point:main', 'non-code-asset:LICENSE'],
      },
    });
    expect(mismatchExplanation.level).toBe('unverified');
    expect(mismatchExplanation.reasons[0]).toBe(
      'obligation ledger is not closed (0 open; 2 stale/mismatched tree evidence: entry-point:main, non-code-asset:LICENSE)',
    );

    // Truncates cleanly past 5 mismatched IDs
    const manyMismatch = explainAssuranceLevel({
      finalTreeOid: FINAL_TREE, verificationProfileId: 'v1',
      gateResults: [testGate, auditGate],
      obligationClosure: {
        ...CLOSED_LEDGER,
        closed: false,
        open: 1,
        openIds: ['entry-point:cli'],
        mismatchedTreeIds: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'],
      },
    });
    expect(manyMismatch.reasons[0]).toContain('1 open: entry-point:cli');
    expect(manyMismatch.reasons[0]).toContain('7 stale/mismatched tree evidence: m1, m2, m3, m4, m5, +2 more');
  });
});

describe('buildDiagnosticPack', () => {
  it('retains compiler details separately from compact messages and bounds command output without losing its tail', () => {
    const stderr = 'Compiling dependency\n'.repeat(80)
      + 'error[E0432]: unresolved import `crate::fts::Registry`\n';
    const gate: GateResult = {
      gateName: 'build', tier: 1, passed: false, treeOid: FINAL_TREE, durationMs: 1,
      findings: [{ id: 'build', severity: 'critical', category: 'build-failure', message: stderr }],
      evidence: { stderr },
    };
    const pack = buildDiagnosticPack([gate]);
    expect(pack.findings[0]!.message).not.toContain('Registry');
    expect(pack.commandOutput).toContain('error[E0432]: unresolved import `crate::fts::Registry`');

    const bounded = buildDiagnosticPack([gate], { maxCommandOutputChars: 600 });
    expect(bounded.commandOutput!.length).toBeLessThanOrEqual(600);
    expect(bounded.commandOutput).toContain('[build]');
    expect(bounded.commandOutput).toContain('command output truncated');
    expect(bounded.commandOutput).toContain('Registry');
    expect(buildDiagnosticPack([gate], { maxCommandOutputChars: 0 }).commandOutput).toBeUndefined();
  });

  it('deduplicates findings with stable deterministic 12-char IDs and attaches bounded diff excerpts', () => {
    const identity = { id: 'raw-1', category: 'clippy', filePath: 'crates/core/src/a.rs', line: 12 };
    const id1 = computeFindingId('lint', identity);
    expect(id1).not.toBe(computeFindingId('lint', { ...identity, id: 'raw-2' }));
    expect(id1).toMatch(/^[0-9a-f]{12}$/);

    const failedGates: GateResult[] = [
      {
        gateName: 'lint',
        tier: 2,
        passed: false,
        treeOid: FINAL_TREE,
        durationMs: 30,
        findings: [
          {
            id: 'raw-1',
            severity: 'major',
            category: 'clippy',
            message: '\u001b[31munused   var\u001b[0m',
            filePath: 'crates/core/src/a.rs',
            line: 12,
          },
          {
            id: 'raw-1',
            severity: 'critical',
            category: 'clippy',
            message: 'unused var',
            filePath: 'crates/core/src/a.rs',
            line: 12,
          },
        ],
      },
      {
        gateName: 'oracle-verify',
        tier: 3,
        passed: false,
        treeOid: FINAL_TREE,
        durationMs: 40,
        findings: [],
        evidence: { stderr: 'line 1 mismatch\nline 2 expected 42' },
      },
    ];

    const diff = [
      'diff --git a/crates/core/src/a.rs b/crates/core/src/a.rs',
      '--- a/crates/core/src/a.rs',
      '+++ b/crates/core/src/a.rs',
      '@@ -10,2 +10,3 @@',
      '+let unused = 1;',
    ].join('\n');

    const pack = buildDiagnosticPack(failedGates, { unifiedDiff: diff });
    expect(pack.failedGates).toEqual(['lint', 'oracle-verify']);
    expect(pack.totalRawFindings).toBe(3);
    expect(pack.deduplicatedCount).toBe(2);
    expect(pack.findings).toHaveLength(2);

    const lintFinding = pack.findings.find((f) => f.gateName === 'lint');
    expect(lintFinding?.id).toBe(id1);
    expect(lintFinding?.occurrences).toBe(2);
    expect(lintFinding?.severity).toBe('critical'); // upgraded from major + critical duplicate
    expect(lintFinding?.line).toBe(12);

    const oracleFallback = pack.findings.find((f) => f.gateName === 'oracle-verify');
    expect(oracleFallback?.message).toBe("Gate 'oracle-verify' failed without a structured finding");
    expect(pack.commandOutput).toContain('line 1 mismatch');

    expect(pack.diffExcerpts).toHaveLength(1);
    expect(pack.diffExcerpts[0]?.filePath).toBe('crates/core/src/a.rs');
    expect(pack.diffExcerpts[0]?.excerpt).toContain('let unused = 1;');

    // Empty / passing gates yield clean empty diagnostic pack; maxFindings bounds output
    const emptyPack = buildDiagnosticPack([{ ...failedGates[0]!, passed: true }]);
    expect(emptyPack.failedGates).toEqual([]);
    expect(emptyPack.summary).toBe('No failed gates.');

    const boundedPack = buildDiagnosticPack(failedGates, { maxFindings: 1, maxExcerptChars: 20, unifiedDiff: diff });
    expect(boundedPack.findings).toHaveLength(1);
    expect(boundedPack.truncatedFindings).toBe(1);
  });
});
