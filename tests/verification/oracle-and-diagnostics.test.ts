import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GateResult, SandboxExecRequest, SandboxExecutor } from '../../src/spec/contracts.js';
import {
  buildDiagnosticPack,
  computeFindingId,
} from '../../src/verification/diagnostic-pack.js';
import type { ClosureReport } from '../../src/verification/obligation-ledger.js';
import {
  BASELINE_MANIFEST_FILENAME,
  computeAssuranceLevel,
  OracleRunner,
  validateSynthesizedOracle,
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
  const workDir = join(process.cwd(), 'tests', 'verification', `.tmp-oracle-${process.pid}`);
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
      synthesize: false,
    });

    // Reject capturing inside an agent writable root
    const badCapture = await runner.captureGoldenBaseline(sourceDir, join(targetDir, 'baseline'), {
      agentWritableRoots: [targetDir],
    });
    expect(badCapture.passed).toBe(false);
    expect(badCapture.error).toContain('isolated outside');

    // Capture in isolated directory
    const capture = await runner.captureGoldenBaseline(sourceDir, baselineDir, {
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
    });
    expect(verifyOk.passed).toBe(true);
    expect(verifyOk.tier).toBe(3);
    expect(seenProfiles.every((p) => p === 'offline-verify')).toBe(true);

    // Tamper with a golden baseline artifact -> must be detected before running verification
    await writeFile(join(baselineDir, 'vector-1.json'), '{"out":999}\n');
    const tampered = await runner.verifyTarget(targetDir, baselineDir, {
      treeOid: FINAL_TREE,
      sourceRoot: sourceDir,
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
    const runner = new OracleRunner(sandbox, { unitCommand: 'verify-unit --pkg {unit}', synthesize: false });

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

  it('validates synthesized oracles with source provenance, baseline isolation, and mutation-rejection checks', async () => {
    await mkdir(sourceDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });
    const mutatedDir = join(workDir, 'mutated-target');
    await mkdir(mutatedDir, { recursive: true });

    // Prepare a valid frozen baseline
    const captureSandbox: SandboxExecutor = {
      confined: true,
      async exec() {
        await writeFile(join(baselineDir, 'golden.txt'), 'expected-output\n');
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 5, timedOut: false };
      },
    };
    const runner = new OracleRunner(captureSandbox, { captureCommand: 'cap', synthesize: true });
    const cap = await runner.captureGoldenBaseline(sourceDir, baselineDir, { agentWritableRoots: [targetDir] });
    expect(cap.passed).toBe(true);
    expect(cap.manifestPath).toContain(BASELINE_MANIFEST_FILENAME);

    // Tautological oracle (exits 0 against broken mutated target) MUST be rejected
    const tautologicalSandbox: SandboxExecutor = {
      confined: true,
      async exec() {
        return { exitCode: 0, stdout: 'always passes!', stderr: '', durationMs: 5, timedOut: false };
      },
    };
    const rejected = await validateSynthesizedOracle({
      sandbox: tautologicalSandbox,
      sourceRoot: sourceDir,
      baselineDir,
      agentWritableRoots: [targetDir],
      verifyCommand: 'run-synth-oracle',
      mutatedTargetDir: mutatedDir,
      sourceCommitOid: 'src-commit-123',
      capturedFromCommitOid: 'src-commit-123',
    });
    expect(rejected.valid).toBe(false);
    expect(rejected.mutationRejected).toBe(false);
    expect(rejected.reasons.some((r) => r.includes('tautological'))).toBe(true);

    // Sound oracle (exits non-zero against broken mutated target) is ACCEPTED
    const soundSandbox: SandboxExecutor = {
      confined: true,
      async exec() {
        return { exitCode: 1, stdout: '', stderr: 'mismatch: expected 42 got 0', durationMs: 5, timedOut: false };
      },
    };
    const accepted = await validateSynthesizedOracle({
      sandbox: soundSandbox,
      sourceRoot: sourceDir,
      baselineDir,
      agentWritableRoots: [targetDir],
      verifyCommand: 'run-synth-oracle',
      mutatedTargetDir: mutatedDir,
      sourceCommitOid: 'src-commit-123',
      capturedFromCommitOid: 'src-commit-123',
    });
    expect(accepted.valid).toBe(true);
    expect(accepted.sourceProvenanceValid).toBe(true);
    expect(accepted.baselineFrozenAndIsolated).toBe(true);
    expect(accepted.mutationRejected).toBe(true);

    // Wrong source provenance commit is rejected
    const badProvenance = await validateSynthesizedOracle({
      sandbox: soundSandbox,
      sourceRoot: sourceDir,
      baselineDir,
      agentWritableRoots: [targetDir],
      verifyCommand: 'run-synth-oracle',
      mutatedTargetDir: mutatedDir,
      sourceCommitOid: 'src-commit-123',
      capturedFromCommitOid: 'target-commit-999',
    });
    expect(badProvenance.valid).toBe(false);
    expect(badProvenance.sourceProvenanceValid).toBe(false);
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
    evidence: { gateKind: 'test', testsDiscovered: 20, testsPassed: 20 },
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
    evidence: { gateKind: 'oracle', oracleSource: 'operator', mode: 'full', commandsRun: ['differential'] },
  };

  it('classifies differentially-verified, synthesized-oracle-verified, built-and-audited, and unverified accurately', () => {
    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE,
      gateResults: [testGate, auditGate, operatorOracleGate],
      obligationClosure: CLOSED_LEDGER,
    })).toBe('differentially-verified');

    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE,
      gateResults: [testGate, operatorOracleGate, auditGate, { ...auditGate, passed: false }],
      obligationClosure: CLOSED_LEDGER,
    })).toBe('unverified');

    for (const commandsRun of [['policy'], ['slice'], ['unit']]) {
      expect(computeAssuranceLevel({
        finalTreeOid: FINAL_TREE,
        gateResults: [testGate, auditGate, {
          ...operatorOracleGate,
          evidence: { ...operatorOracleGate.evidence, commandsRun },
        }],
        operatorOraclePassed: true,
        obligationClosure: CLOSED_LEDGER,
      })).toBe('built-and-audited');
    }

    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE,
      gateResults: [testGate, auditGate],
      obligationClosure: CLOSED_LEDGER,
      synthesizedOracleVerified: true,
    })).toBe('synthesized-oracle-verified');

    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE,
      gateResults: [testGate, auditGate],
      obligationClosure: CLOSED_LEDGER,
    })).toBe('built-and-audited');

    // Missing audit on exact finalTreeOid (stale tree) -> unverified
    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE,
      gateResults: [testGate, { ...auditGate, treeOid: STALE_TREE }],
      obligationClosure: CLOSED_LEDGER,
    })).toBe('unverified');

    // Unverified build profile in obligation ledger -> unverified
    expect(computeAssuranceLevel({
      finalTreeOid: FINAL_TREE,
      gateResults: [testGate, auditGate, operatorOracleGate],
      obligationClosure: { ...CLOSED_LEDGER, unverified: 1, unverifiedIds: ['ob-win'] },
    })).toBe('unverified');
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
    const id1 = computeFindingId('lint', 'clippy', 'crates/core/src/a.rs', '\u001b[31munused   var\u001b[0m');
    const id2 = computeFindingId('lint', 'clippy', 'crates/core/src/a.rs', 'unused var');
    expect(id1).toBe(id2);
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
            id: 'raw-2',
            severity: 'critical',
            category: 'clippy',
            message: 'unused var',
            filePath: 'crates/core/src/a.rs',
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
    expect(oracleFallback?.message).toContain('line 1 mismatch');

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
