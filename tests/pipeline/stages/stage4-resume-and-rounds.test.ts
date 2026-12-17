import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { formatStage4RoundPillLabel, loadConvergenceProgress } from '../../../src/observability/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { parseMigrationSpec, type CompilationUnitSpec } from '../../../src/spec/index.js';
import { MockBackendAdapter, createFakeSourceIndexService, createMockSandbox, createStage4WavesHarness, makeStandardAgentHandler, writeTargetFile } from '../../helpers/stage4-waves-harness.js';

const { DISK_ROOT, fakeWs, makeTempDir, cleanup } = createStage4WavesHarness('stage4-resume-and-rounds');

afterAll(async () => {
  await cleanup();
});

describe('Stage 4: Resume Hydration, Round Numbering & Finalization Rollback', () => {
  it('hydrates prior Stage 4 rounds on resume for monotonic global round numbering while preserving full per-invocation maxConvergenceRounds budget', async () => {
    const root = await makeTempDir('resume-monotonic-rounds');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-resume-monotonic',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { verifyCommand: 'verify-oracle' },
      pipeline: { stateDir },
      verification: {
        maxConvergenceRounds: 3,
        stage4ParallelWidth: 1,
        offlineVerify: true,
      },
      agents: { concurrency: 1 },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Unit 1', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
    ];

    const resolverAttemptsSeen: number[] = [];
    const resolverPromptsSeen: string[] = [];
    const resolverDiagDirsSeen: string[] = [];
    const verifyLeaseKinds: Array<{ readonly warm: boolean; readonly stage4VerifyCall: number }> = [];
    let oracleCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        resolverAttemptsSeen.push(req.attempt);
        resolverPromptsSeen.push(req.prompt);
        const diagDir = (req.readableRoots ?? []).find((p) => p.includes('stage4-diagnostics'));
        if (diagDir) resolverDiagDirsSeen.push(diagDir);
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          `// FIXED_ROUND_${req.attempt}\npub fn run_u1() -> i32 { ${req.attempt} }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), ${req.attempt}); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Applied fix for round ${req.attempt}`,
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-build' && req.cwd.includes('stage4-oracle-')) {
        verifyLeaseKinds.push({
          warm: req.cwd.includes('stage4-oracle-warm-'),
          stage4VerifyCall: verifyLeaseKinds.length + 1,
        });
      }
      if (req.command === 'verify-oracle') {
        oracleCalls += 1;
        // Session 1: fail rounds 1, 2, 3 (exhausts per-invocation budget of 3)
        // Session 2 (resumed): fail global rounds 4 & 5, pass global round 6 (session 3/3)!
        if (oracleCalls <= 5) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `  [TCL FAIL] alpha${oracleCalls}.test (errors=1/4): ! failure-${oracleCalls}\n`,
            durationMs: 1,
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const makeRuntime = () =>
      new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-resume-monotonic',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [
          { path: 'src/alpha.c', symbolName: 'alpha' },
        ]),
      });

    // Session 1 exhausts its 3-round budget (rounds 1, 2, 3)
    await expect(makeRuntime().run({ until: 'verified' })).rejects.toThrow(
      /Stage 4 functional\/oracle verification failed after 3 attempt\(s\)/i,
    );
    expect(resolverAttemptsSeen).toEqual([1, 2]);

    // Session 2 resumes and gets a FULL fresh 3-round per-invocation budget (global rounds 4, 5, 6)
    const resumed = await makeRuntime().resume({ until: 'verified' });
    expect(resumed.status).toBe('stopped');

    // Resolver attempts are strictly monotonic across sessions (never reset to 1, 2)
    expect(resolverAttemptsSeen).toEqual([1, 2, 4, 5]);
    expect(resolverDiagDirsSeen.map((d) => d.split('/').pop())).toEqual([
      'round-1',
      'round-2',
      'round-4',
      'round-5',
    ]);
    expect(resolverPromptsSeen[0]).toContain('round 1/3');
    expect(resolverPromptsSeen[2]).toContain('round 4 (session 1/3)');
    expect(resolverPromptsSeen[3]).toContain('round 5 (session 2/3)');

    // Session 2 round 1 (call #4, global round 4) starts COLD (`useWarmVerify = sessionAttempt > 1`),
    // while Session 2 round 2 (call #5, global round 5) runs WARM!
    expect(verifyLeaseKinds[0]?.warm).toBe(false); // S1 round 1: cold
    expect(verifyLeaseKinds[1]?.warm).toBe(true);  // S1 round 2: warm
    expect(verifyLeaseKinds[2]?.warm).toBe(true);  // S1 round 3: warm
    expect(verifyLeaseKinds[3]?.warm).toBe(false); // S2 round 1 (global 4): cold!
    expect(verifyLeaseKinds[4]?.warm).toBe(true);  // S2 round 2 (global 5): warm!

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const s4Resolvers = ledger
        .listInvocations()
        .filter((inv) => inv.stage === 4 && inv.role === 'resolver');
      expect(s4Resolvers.map((inv) => inv.attempt)).toEqual([1, 2, 4, 5]);

      const roundSpans = ledger
        .listSpans({ stage: 4 })
        .filter((sp) => sp.kind === 'stage4-round');
      expect(roundSpans).toHaveLength(6);
      expect(roundSpans.map((sp) => sp.label)).toEqual([
        'Stage 4 round 1/3',
        'Stage 4 round 2/3',
        'Stage 4 round 3/3',
        'Stage 4 round 4 (session 1/3)',
        'Stage 4 round 5 (session 2/3)',
        'Stage 4 round 6 (session 3/3)',
      ]);
      for (const [idx, expectedMeta] of [
        { round: 1, attempt: 1, sessionAttempt: 1, maxAttempts: 3 },
        { round: 2, attempt: 2, sessionAttempt: 2, maxAttempts: 3 },
        { round: 3, attempt: 3, sessionAttempt: 3, maxAttempts: 3 },
        { round: 4, attempt: 4, sessionAttempt: 1, maxAttempts: 3 },
        { round: 5, attempt: 5, sessionAttempt: 2, maxAttempts: 3 },
        { round: 6, attempt: 6, sessionAttempt: 3, maxAttempts: 3 },
      ].entries()) {
        expect(roundSpans[idx]?.meta).toMatchObject(expectedMeta);
      }
    } finally {
      ledger.close();
    }

    // Visualizer Stage 4 progress reflects multi-session round counts honestly (never `7 / 3` or `6 / 3`)
    const s4View = await loadConvergenceProgress({
      stage: 4,
      stateDir,
      dbPath: join(stateDir, 'run.db'),
      currentStage: 4,
      runStatus: 'completed',
      safePoints: [{ name: 'oracle', kind: 'stage', recordedAt: new Date().toISOString() }],
      maxConvergenceRounds: 3,
    });
    expect(s4View).toBeDefined();
    expect(s4View!.currentRound).toBe(6);
    expect(s4View!.currentSessionRound).toBe(3);
    expect(formatStage4RoundPillLabel(s4View!)).toBe('Round 6 · session 3/3');
  });

  it('hydrates prior zero-edit Stage 4 rounds on resume from stage4-round spans and resolver attempts without colliding on globalRound', async () => {
    const root = await makeTempDir('resume-zero-edit-watermark');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-resume-zero-edit',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { verifyCommand: 'verify-oracle' },
      pipeline: { stateDir },
      verification: {
        maxConvergenceRounds: 3,
        stage4ParallelWidth: 1,
        offlineVerify: true,
      },
      agents: { concurrency: 1 },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Unit 1', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
    ];

    const resolverAttemptsSeen: number[] = [];
    const resolverDiagDirsSeen: string[] = [];
    let oracleCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        resolverAttemptsSeen.push(req.attempt);
        const diagDir = (req.readableRoots ?? []).find((p) => p.includes('stage4-diagnostics'));
        if (diagDir) resolverDiagDirsSeen.push(diagDir);

        // Session 1 (attempts 1 & 2): make ZERO edits so Round 2 skips verification (only 1 verified gate round in run.db)
        if (req.attempt <= 2) {
          return {
            json: {
              status: 'completed',
              summary: `No edits on round ${req.attempt}`,
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        }

        // Session 2 (attempt 3): apply real fix so Round 4 passes warm + mandatory cold certification
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          `// FIXED_ROUND_${req.attempt}\npub fn run_u1() -> i32 { ${req.attempt} }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), ${req.attempt}); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Applied fix on round ${req.attempt}`,
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        oracleCalls += 1;
        // Call 1: Session 1 round 1 fails; Call 2: Session 2 round 3 (session 1/3) fails;
        // Call 3 (warm) & Call 4 (mandatory cold): Session 2 round 4 (session 2/3) pass!
        if (oracleCalls <= 2) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `  [TCL FAIL] alpha${oracleCalls}.test (errors=1/4): ! failure-${oracleCalls}\n`,
            durationMs: 1,
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const makeRuntime = () =>
      new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-resume-zero-edit',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [
          { path: 'src/alpha.c', symbolName: 'alpha' },
        ]),
      });

    // Session 1 stalls after 2 consecutive zero-edit rounds (rounds 1 & 2, only 1 verified gate round recorded)
    await expect(makeRuntime().run({ until: 'verified' })).rejects.toThrow(
      /Stage 4 convergence stalled after 2 consecutive zero-edit round\(s\)/i,
    );
    expect(resolverAttemptsSeen).toEqual([1, 2]);

    // Session 2 must hydrate watermark = 2 (NOT 1 from gate rounds alone) so resumed rounds are 3 & 4
    const resumed = await makeRuntime().resume({ until: 'verified' });
    expect(resumed.status).toBe('stopped');

    expect(resolverAttemptsSeen).toEqual([1, 2, 3]);
    expect(resolverDiagDirsSeen.map((d) => d.split('/').pop())).toEqual([
      'round-1',
      'round-2',
      'round-3',
    ]);

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const s4Resolvers = ledger
        .listInvocations()
        .filter((inv) => inv.stage === 4 && inv.role === 'resolver');
      expect(s4Resolvers.map((inv) => inv.attempt)).toEqual([1, 2, 3]);

      const roundSpans = ledger
        .listSpans({ stage: 4 })
        .filter((sp) => sp.kind === 'stage4-round');
      expect(roundSpans.map((sp) => sp.label)).toEqual([
        'Stage 4 round 1/3',
        'Stage 4 round 2/3',
        'Stage 4 round 3 (session 1/3)',
        'Stage 4 round 4 (session 2/3)',
      ]);
      expect(roundSpans.map((sp) => sp.meta?.['round'])).toEqual([1, 2, 3, 4]);
      expect(roundSpans.map((sp) => sp.meta?.['sessionAttempt'])).toEqual([1, 2, 1, 2]);
    } finally {
      ledger.close();
    }
  });

  it('rolls back integration to safe/verified when finalization fails and does not inflate priorVerifiedRounds on resume', async () => {
    const root = await makeTempDir('stage4-finalization-rollback');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-finalization-rollback',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxFinalRetries: 3, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let failE2e = true;
    let resolverAttemptCount = 0;

    const handler = makeStandardAgentHandler(units, {
      'e2e-tester': async (req) => {
        if (failE2e) {
          await writeTargetFile(req.cwd, 'tests/e2e.rs', '// UNFIXABLE_E2E\n#[test] fn bad() { panic!(); }\n');
        } else {
          await writeTargetFile(req.cwd, 'tests/e2e.rs', '// CLEAN_E2E\n#[test] fn good() { assert!(true); }\n');
        }
        return {
          json: {
            status: 'completed',
            summary: 'Wrote e2e test',
            suites: [{ name: 'e2e', filePath: 'tests/e2e.rs', coveredUnits: ['u1'], scenarios: ['smoke'] }],
          },
        };
      },
      'doc-writer': async (req) => {
        await writeTargetFile(req.cwd, 'MIGRATION.md', '# Migration Notes\n');
        return {
          json: {
            status: 'completed',
            summary: 'Wrote migration docs',
            documents: [{ path: 'MIGRATION.md', kind: 'migration-notes', title: 'Migration Notes' }],
          },
        };
      },
      resolver: async (req) => {
        resolverAttemptCount += 1;
        if (resolverAttemptCount === 1) {
          const seedLedger = new RunLedger(join(stateDir, 'run.db'));
          try {
            seedLedger.saveStage4PendingHandoff(0, {
              scopeLabel: 'final-e2e-tester',
              sourceRound: 1,
              baseTreeOid: 'a'.repeat(40),
              blockedFindings: [
                {
                  findingId: 'e2e-blocked',
                  clusterId: 'cluster-1',
                  clusterLabel: 'e2e',
                  requiredPaths: ['crates/u1/src/impl_u1.rs'],
                },
              ],
            });
          } finally {
            seedLedger.close();
          }
        }
        // Make a partial edit that does not fix UNFIXABLE_E2E on attempts 1..3 so resolver runs 3 times before exhausting maxFinalRetries
        await writeTargetFile(
          req.cwd,
          'tests/e2e.rs',
          `// UNFIXABLE_E2E attempt ${req.attempt}\n#[test] fn bad() { panic!(); }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Attempted e2e fix ${req.attempt}`,
            resolvedFindingIds: [],
            unresolvedFindingIds: ['e2e'],
            modifiedFiles: ['tests/e2e.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-test') {
        const e2e = await readFile(join(req.cwd, 'tests/e2e.rs'), 'utf-8').catch(() => '');
        if (e2e.includes('UNFIXABLE_E2E')) {
          return { exitCode: 1, stdout: 'test bad ... FAILED', stderr: `failed: ${e2e.split('\n')[0]}`, durationMs: 1, timedOut: false };
        }
      }
      return undefined;
    });

    const makeRuntime = () =>
      new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-finalization-rollback',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

    // Session 1: verified passes in 1 round (0 resolvers), then e2e-tester fails after 3 resolver attempts
    await expect(makeRuntime().run({ until: 'final' })).rejects.toThrow(
      /Stage 5 post-e2e-tester verification failed/i,
    );
    expect(resolverAttemptCount).toBe(3);

    // Integration tip MUST have been rolled back to the exact certified safe/verified tree!
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-finalization-rollback' });
    const ledgerCheck = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const verifiedSp = ledgerCheck.getSafePoint('verified');
      expect(verifiedSp).toBeDefined();
      const tipCommit = await gitRepo.getTipCommit();
      const tipTree = await gitRepo.getCommitTree(tipCommit);
      expect(tipTree).toBe(verifiedSp!.treeOid);
      const entries = await gitRepo.readTreeEntries(tipTree);
      expect(entries.has('tests/e2e.rs')).toBe(false);
      expect(ledgerCheck.getFlowSnapshot('aamf-migration/stage5/final')).toBeUndefined();
    } finally {
      ledgerCheck.close();
    }

    // Session 2: resume cleanly from already-certified safe/verified without inflating round counts!
    failE2e = false;
    const resumed = await makeRuntime().resume({ until: 'final' });
    expect(resumed.status).toBe('completed');

    const ledgerAfter = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const roundSpans = ledgerAfter
        .listSpans({ stage: 5 })
        .filter((sp) => sp.kind === 'stage5-round');
      expect(roundSpans.map((sp) => sp.meta?.['round'])).toEqual([1]);
    } finally {
      ledgerAfter.close();
    }
  });

  it('routes untruncated per-cluster findings to wave workers when DiagnosticPack truncates beyond 25 findings', async () => {
    const root = await makeTempDir('wave-truncated-pack', DISK_ROOT);
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-truncated-pack',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 4, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let u2SawOwnMajorFinding = false;
    let u2SawSiblingU1Finding = false;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        const assignmentSection =
          req.prompt.split('### Assigned Cluster ')[1]?.split('\n\n### ')[0] ?? '';
        if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/u2`')) {
          u2SawOwnMajorFinding = assignmentSection.includes('u2 major defect #1');
          u2SawSiblingU1Finding = assignmentSection.includes('u1 critical defect #1');
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// U2_ALL_FIXED\npub fn run_u2() -> i32 { 2 }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Fixed u2 major defects',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u2/src/impl_u2.rs'],
            },
          };
        }
        await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// U1_ALL_FIXED\npub fn run_u1() -> i32 { 1 }\n');
        return {
          json: {
            status: 'completed',
            summary: 'Fixed u1 critical defects',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-truncated-pack',
      sandbox: createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
          const lines: string[] = [];
          if (!u1.includes('U1_ALL_FIXED')) {
            for (let i = 1; i <= 26; i++) {
              lines.push(`  [ORACLE FAIL] crates/u1/src/impl_u1.rs:${i}: u1 critical defect #${i}`);
            }
          }
          if (!u2.includes('U2_ALL_FIXED')) {
            for (let i = 1; i <= 3; i++) {
              lines.push(`  [ORACLE FAIL] crates/u2/src/impl_u2.rs:${i}: u2 major defect #${i}`);
            }
          }
          if (lines.length > 0) {
            return { exitCode: 1, stdout: '', stderr: lines.join('\n'), durationMs: 1, timedOut: false };
          }
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      }),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(u2SawOwnMajorFinding).toBe(true);
    expect(u2SawSiblingU1Finding).toBe(false);
  });
});
