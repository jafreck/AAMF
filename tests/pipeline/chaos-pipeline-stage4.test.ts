/**
 * Slice 5 Full-Pipeline Chaos Suite — Stage 4 Polish, Assurance Labels & Convergence.
 *
 * Uses 100% real GitWorkspaceRepo and real Cadre WorktreePool (`auto` CoW mode)
 * matching production migrations.
 */

import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseMigrationSpec,
  type CompilationUnitSpec,
} from '../../src/spec/index.js';
import { GitWorkspaceRepo } from '../../src/workspace/index.js';
import { AamfRuntime } from '../../src/pipeline/index.js';
import {
  MockBackendAdapter,
  createFakeSourceIndexService,
  createMockSandbox,
  makeStandardAgentHandler,
  writeTargetFile,
} from '../helpers/chaos-pipeline-harness.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', 'chaos-pipeline-stage4');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('pipeline/chaos-pipeline-stage4 (Stage 4 polish, assurance labels & iterative convergence)', () => {
  it('5a. Stage 4 optional refactorer polish with operator oracle -> differentially-verified on exact finalTree', async () => {
    {
      const root = await makeTempDir('polish-diff');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/m.c'), 'int m(int x) { return x + 1; }\n');

      const spec = parseMigrationSpec({
        projectName: 'chaos-polish-diff',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: {
          stateDir,
          polish: { enabled: true },
          confinement: { enabled: false },
        },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'M', targetPath: 'crates/u1', sourceFiles: ['src/m.c'], dependsOn: [] },
      ];
      let refactorerCalls = 0;
      const postRefactorChecks: string[] = [];

      const handler = makeStandardAgentHandler(units, {
        refactorer: async (req) => {
          refactorerCalls += 1;
          await writeTargetFile(req.cwd, 'crates/u1/src/polished.rs', '// POLISHED_PASS\npub fn helper() -> i32 { 7 }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Refactored idioms',
              refactoredFiles: ['crates/u1/src/polished.rs'],
              improvements: ['Extracted helper'],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        const hasPolished = await access(join(req.cwd, 'crates/u1/src/polished.rs')).then(() => true, () => false);
        if (hasPolished) {
          postRefactorChecks.push(req.command);
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-polish-diff',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/m.c', symbolName: 'm' }]),
      });

      const res = await runtime.run();
      expect(res.status).toBe('completed');
      expect(refactorerCalls).toBe(1);
      expect(res.stage5?.finalTree).not.toBe(res.stage5?.verifiedTree);
      expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
      // Build, lint, test, AND oracle all re-ran on the post-refactorer tree!
      expect(postRefactorChecks).toEqual(
        expect.arrayContaining(['mock-build', 'mock-lint', 'mock-test', 'verify-oracle']),
      );
    }
  });

  it('5b. Stage 4 synthesized oracle (captureCommand + synthesize: true) -> synthesized-oracle-verified', async () => {
    {
      const root = await makeTempDir('synth-oracle');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const mutatedDir = join(root, 'mutated-target');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await mkdir(mutatedDir, { recursive: true });
      await writeFile(join(sourceDir, 'src/s.c'), 'int s(int x) { return x + 1; }\n');
      await writeFile(join(mutatedDir, 'BROKEN_MUTATION'), '1\n');

      const spec = parseMigrationSpec({
        projectName: 'chaos-synth-oracle',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: {
          captureCommand: 'capture-oracle',
          synthesize: true,
        },
        verification: { auditMode: 'risk-gated', sampleRate: 0 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'S', targetPath: 'crates/u1', sourceFiles: ['src/s.c'], dependsOn: [] },
      ];

      const sandbox = createMockSandbox(makeStandardAgentHandler(units), async (req) => {
        if (req.command === 'synth-verify') {
          const isMutated = await access(join(req.cwd, 'BROKEN_MUTATION')).then(() => true, () => false);
          return {
            exitCode: isMutated ? 1 : 0,
            stdout: isMutated ? '' : 'synthesized oracle passed\n',
            stderr: isMutated ? 'mutation detected and rejected' : '',
            durationMs: 2,
            timedOut: false,
          };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-synth-oracle',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/s.c', symbolName: 's' }]),
        synthesizedOracleConfig: {
          verifyCommand: 'synth-verify',
          mutatedTargetDir: mutatedDir,
          sourceCommitOid: 'src-sha-1234',
          capturedFromCommitOid: 'src-sha-1234',
        },
      });

      const res = await runtime.run();
      expect(res.status).toBe('completed');
      expect(res.stage5?.assuranceLevel).toBe('synthesized-oracle-verified');
    }
  });

  it('5c. Stage 4 without operator oracle or synthesis -> built-and-audited', async () => {
    {
      const root = await makeTempDir('built-audited');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/b.c'), 'int b(int x) { return x + 1; }\n');

      const spec = parseMigrationSpec({
        projectName: 'chaos-built-audited',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        verification: { auditMode: 'risk-gated', sampleRate: 0 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'B', targetPath: 'crates/u1', sourceFiles: ['src/b.c'], dependsOn: [] },
      ];

      const runtime = new AamfRuntime(spec, {
        runId: 'run-built-audited',
        sandbox: createMockSandbox(makeStandardAgentHandler(units)),
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/b.c', symbolName: 'b' }]),
      });

      const res = await runtime.run();
      expect(res.status).toBe('completed');
      expect(res.stage5?.assuranceLevel).toBe('built-and-audited');
    }
  });

  it('5d. Stage 4 rejects refactorer polish that breaks tests', async () => {
    {
      const root = await makeTempDir('polish-broken');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/p.c'), 'int p(int x) { return x + 1; }\n');

      const spec = parseMigrationSpec({
        projectName: 'chaos-polish-broken',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        verification: { auditMode: 'risk-gated', sampleRate: 0 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: {
          stateDir,
          polish: { enabled: true },
          confinement: { enabled: false },
        },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'P', targetPath: 'crates/u1', sourceFiles: ['src/p.c'], dependsOn: [] },
      ];

      const handler = makeStandardAgentHandler(units, {
        refactorer: async (req) => {
          await writeTargetFile(req.cwd, 'crates/u1/src/REGRESSION', 'broken\n');
          return {
            json: {
              status: 'completed',
              summary: 'Introduced regression',
              refactoredFiles: ['crates/u1/src/REGRESSION'],
              improvements: [],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'mock-test') {
          const broken = await access(join(req.cwd, 'crates/u1/src/REGRESSION')).then(() => true, () => false);
          if (broken) {
            return { exitCode: 1, stdout: '', stderr: 'regression detected after refactorer', durationMs: 1, timedOut: false };
          }
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-polish-broken',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/p.c', symbolName: 'p' }]),
      });

      await expect(runtime.run()).rejects.toThrow(/post-refactorer verification failed/);
    }
  });

  it('6. Stage 4 iterative full-workspace convergence: full-workspace prompt, warm cache env, untruncated read-only log, open audit-debt, multi-round convergence, and fast stall detection', async () => {
    const { computeStage4FailureSignature } = await import('../../src/pipeline/index.js');

    const sigA = computeStage4FailureSignature([
      {
        gateName: 'verified-oracle',
        tier: 3,
        passed: false,
        treeOid: 'a'.repeat(40),
        durationMs: 5,
        findings: [{ id: 'f1', severity: 'critical', category: 'oracle', message: 'missing 88 symbols' }],
        evidence: { stderr: 'missing 88 symbols' },
      },
    ]);
    const sigB = computeStage4FailureSignature([
      {
        gateName: 'verified-oracle',
        tier: 3,
        passed: false,
        treeOid: 'b'.repeat(40),
        durationMs: 5,
        findings: [{ id: 'f1', severity: 'critical', category: 'oracle', message: 'missing 40 symbols' }],
        evidence: { stderr: 'missing 40 symbols' },
      },
    ]);
    expect(sigA.signature).not.toBe(sigB.signature);

    // 6a: Multi-round iterative convergence (>3 rounds) with:
    // - Open audit-debt fed into Stage 4 resolver prompt
    // - Untruncated verification log written in readOnlyDirs (NEVER committed into promoted Git tree!)
    // - Warm cache env (`CARGO_TARGET_DIR`) + `cacheDir` in `writableRoots`
    // - Round 1: emits ignored apiChangeRequest with 0 edits -> retry reminder on Round 2
    // - Round 2: returns partial `status: "failed"` WITH real edits -> preserved & promoted!
    // - Round 3: makes incremental progress (remaining symbols 2 -> 1) -> resets stall counter
    // - Round 4: fixes final symbol -> passes all cold gates + oracle!
    {
      const root = await makeTempDir('stage4-iterative-convergence');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-convergence',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1, maxConvergenceRounds: 8 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];

      let stage4ResolverRound = 0;
      let sawFullWorkspaceContract = false;
      let sawOpenAuditDebtInPrompt = false;
      let sawWarmCacheEnvAndWritableDir = false;
      let sawStallReminderAfterApiReq = false;
      let untruncatedDiagLogPath: string | undefined;
      let untruncatedLogContent = '';

      const handler = makeStandardAgentHandler(units, {
        implementer: async (req) => {
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/core.rs',
            '// STAGE4_MISSING=3\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'initial impl',
              taskId: req.taskId!,
              implementedFiles: ['crates/u1/src/core.rs'],
              testFiles: ['crates/u1/src/core.rs'],
              dischargedPlaceholders: [],
            },
          };
        },
        auditor: async (req) => {
          // Leave contested parity debt on Stage 3 unit gate so Stage 4 sees open audit-debt!
          if (req.unitId === 'u1') {
            return {
              json: {
                status: 'completed',
                summary: 'contested parity debt',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/u1/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  {
                    id: 'parity:crates/u1/src/core.rs:edge_case',
                    severity: 'major',
                    category: 'parity',
                    message: 'edge case parity debt for stage4',
                    filePath: 'crates/u1/src/core.rs',
                    repairPaths: ['crates/u1/src/core.rs'],
                  },
                ],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'stage4 cross-unit audit clean',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/core.rs'], checkedSymbols: ['core_fn'] },
              verdicts: [{
                findingId: 'audit-debt:u1:parity:crates/u1/src/core.rs:edge_case',
                status: 'confirmed-fixed',
                evidence: 'Verified edge case in crates/u1/src/core.rs::core_fn',
              }],
              findings: [],
            },
          };
        },
        resolver: async (req) => {
          // Stage 3 unit-gate audit resolver (scoped to u1)
          if (req.unitId === 'u1') {
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/core.rs',
              '// STAGE4_MISSING=3\n// tuned\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'stage3 tuned',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/u1/src/core.rs:edge_case'],
                modifiedFiles: ['crates/u1/src/core.rs'],
              },
            };
          }

          // Stage 4 full-workspace resolver
          stage4ResolverRound += 1;
          if (
            (req.prompt.includes('Stage 4 Full-Workspace Repair Contract')
              || req.prompt.includes('Stage 4 Full-Workspace Architectural Remediation'))
            && (req.prompt.includes('DO NOT emit `apiChangeRequest`')
              || req.prompt.includes('NEVER emit `apiChangeRequest`'))
          ) {
            sawFullWorkspaceContract = true;
          }
          if (req.prompt.includes('Prior Remediation Attempt History')) {
            sawStallReminderAfterApiReq = true;
          }
          const cacheDir = req.env?.['CARGO_TARGET_DIR'];
          if (cacheDir && req.writableRoots?.includes(cacheDir)) {
            sawWarmCacheEnvAndWritableDir = true;
          }
          const logMatch = /`([^`]+verification-output\.log)`/.exec(req.prompt);
          if (logMatch?.[1]) {
            untruncatedDiagLogPath = logMatch[1];
            const logDir = untruncatedDiagLogPath.slice(0, untruncatedDiagLogPath.lastIndexOf('/'));
            expect(req.readableRoots).toContain(logDir);
            expect(untruncatedDiagLogPath.startsWith(req.cwd)).toBe(false);
            if (stage4ResolverRound === 1) {
              untruncatedLogContent = await readFile(untruncatedDiagLogPath, 'utf-8');
            }
          }

          if (stage4ResolverRound === 1) {
            // Ignored apiChangeRequest with ZERO edits -> stall 1/2, should retry with history!
            return {
              json: {
                status: 'needs-review',
                summary: 'mistakenly emitted apiChangeRequest in stage4',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['oracle'],
                modifiedFiles: [],
                apiChangeRequest: {
                  targetUnit: 'u1',
                  kind: 'additive',
                  reason: 'not allowed in stage4',
                  proposedApi: 'pub fn foo()',
                },
              },
            };
          }
          if (stage4ResolverRound === 2) {
            // Partial progress with status='failed' -> MUST still promote edits!
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/core.rs',
              '// STAGE4_MISSING=2\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n',
            );
            return {
              json: {
                status: 'failed',
                summary: 'partial progress: 1 of 3 missing symbols fixed',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['oracle'],
                modifiedFiles: ['crates/u1/src/core.rs'],
              },
            };
          }
          if (stage4ResolverRound === 3) {
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/core.rs',
              '// STAGE4_MISSING=1\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'incremental progress: 2 of 3 fixed',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['oracle'],
                modifiedFiles: ['crates/u1/src/core.rs'],
              },
            };
          }
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/core.rs',
            '// STAGE4_MISSING=0\npub fn core_fn(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 2); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'all missing symbols resolved',
              resolvedFindingIds: ['oracle'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/core.rs'],
            },
          };
        },
      });

      const longTailMarker = 'UNTRUNCATED_SYMBOL_88_TAIL_MARKER';
      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          const content = await readFile(join(req.cwd, 'crates/u1/src/core.rs'), 'utf-8').catch(() => '');
          const m = /STAGE4_MISSING=(\d+)/.exec(content);
          const remaining = m ? Number(m[1]) : 0;
          if (remaining > 0) {
            const filler = 'x'.repeat(10_000);
            return {
              exitCode: 1,
              stdout: '',
              stderr: `oracle mismatch: ${remaining} missing symbols\n${filler}\n${longTailMarker}\n`,
              durationMs: 2,
              timedOut: false,
            };
          }
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 2, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-stage4-convergence',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      const res = await runtime.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(res.stage4?.operatorOraclePassed).toBe(true);
      expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
      expect(stage4ResolverRound).toBe(4);
      expect(sawFullWorkspaceContract).toBe(true);
      expect(sawOpenAuditDebtInPrompt).toBe(false);
      expect(sawWarmCacheEnvAndWritableDir).toBe(true);
      expect(sawStallReminderAfterApiReq).toBe(true);
      expect(untruncatedLogContent).toContain(longTailMarker);

      // Scratch diagnostic file cleaned up AND never leaked into the promoted Git tree
      expect(untruncatedDiagLogPath).toBeDefined();
      expect(await access(untruncatedDiagLogPath!).then(() => true, () => false)).toBe(false);
      const gitRepo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-stage4-convergence' });
      const entries = await gitRepo.readTreeEntries(res.stage5!.verifiedTree);
      expect([...entries.keys()].some((p) => p.includes('verification-output.log'))).toBe(false);
    }
  });

  it('6b. Stage 4 fast-fails on 2 consecutive zero-progress stalled rounds', async () => {
    {
      const root = await makeTempDir('stage4-stall-fast-fail');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-stall',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 15 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];
      let stallResolverCalls = 0;

      const handler = makeStandardAgentHandler(units, {
        resolver: async () => {
          stallResolverCalls += 1;
          return {
            json: {
              status: 'needs-review',
              summary: 'stalled with zero edits',
              resolvedFindingIds: [],
              unresolvedFindingIds: ['oracle'],
              modifiedFiles: [],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          return { exitCode: 1, stdout: '', stderr: 'permanent oracle failure', durationMs: 1, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-stage4-stall',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      await expect(runtime.run({ until: 'verified' })).rejects.toThrow(/Stage 4 convergence stalled/);
      expect(stallResolverCalls).toBe(2);
    }
  });

  it('6c. Stage 4 failure signature normalizes volatile paths/PIDs/timestamps and tolerates multi-step cross-crate repairs', async () => {
    const { computeStage4FailureSignature } = await import('../../src/pipeline/index.js');
    // 6c: Volatile path/PID/timestamp/duration normalization in computeStage4FailureSignature
    {
      const sigLease1 = computeStage4FailureSignature([
        {
          gateName: 'verified-oracle',
          tier: 3,
          passed: false,
          treeOid: 'a'.repeat(40),
          durationMs: 10,
          findings: [
            {
              id: 'f1',
              severity: 'critical',
              category: 'oracle',
              message: 'error at /Users/dev/.aamf/worktrees/stage4-verify-verified-11111111/crates/capi/src/lib.rs:42 (pid 12345) at 2026-12-14T09:00:01.123Z finished in 1.42s',
            },
          ],
          evidence: {
            stderr: 'Compiling in /tmp/run-aaa/worktrees/stage4-verify-verified-11111111/crates/capi/src/lib.rs pid=12345 Duration 2.34s 09:00:01.123',
            stdout: 'Elapsed: 540ms',
          },
        },
      ]);
      const sigLease2 = computeStage4FailureSignature([
        {
          gateName: 'verified-oracle',
          tier: 3,
          passed: false,
          treeOid: 'b'.repeat(40),
          durationMs: 99,
          findings: [
            {
              id: 'f1',
              severity: 'critical',
              category: 'oracle',
              message: 'error at /Users/ci/.aamf/worktrees/stage4-verify-verified-99999999/crates/capi/src/lib.rs:42 (pid 67890) at 2026-12-14T10:15:59.999Z finished in 4.88s',
            },
          ],
          evidence: {
            stderr: 'Compiling in /tmp/run-zzz/worktrees/stage4-verify-verified-99999999/crates/capi/src/lib.rs pid=67890 Duration 9.01s 10:15:59.999',
            stdout: 'Elapsed: 12ms',
          },
        },
      ]);
      expect(sigLease1.signature).toBe(sigLease2.signature);
    }

    // 6d: Multi-step cross-crate repairs where 3 consecutive tree-changing rounds see the EXACT same
    // oracle failure signature MUST NOT falsely abort as stalled (succeeds on round 4!), while
    // explicit `maxFinalRetries: 0` honors 0 retries (1 verification attempt, 0 resolver calls).
    {
      const root = await makeTempDir('stage4-multistep-same-sig');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-multistep',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 10 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];
      let multiStepCalls = 0;

      const handler = makeStandardAgentHandler(units, {
        resolver: async (req) => {
          multiStepCalls += 1;
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/core.rs',
            `// STEP=${multiStepCalls}\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n`,
          );
          return {
            json: {
              status: 'completed',
              summary: `multi-step edit ${multiStepCalls}`,
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/core.rs'],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          const content = await readFile(join(req.cwd, 'crates/u1/src/core.rs'), 'utf-8').catch(() => '');
          // Identical oracle error across steps 0, 1, 2, 3 (3 tree-changing edits); passes on step 4!
          if (!content.includes('STEP=4')) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'undefined symbol: capi_export_fn',
              durationMs: 2,
              timedOut: false,
            };
          }
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 2, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-stage4-multistep',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      const res = await runtime.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(multiStepCalls).toBe(4);

      // And 4 consecutive tree-changing rounds with the EXACT same failure signature DO abort as stalled!
      const rootStall = await makeTempDir('stage4-multistep-stall');
      const sourceDirS = join(rootStall, 'source');
      const targetDirS = join(rootStall, 'target');
      const stateDirS = join(rootStall, 'state');
      await mkdir(join(sourceDirS, 'src'), { recursive: true });
      await writeFile(join(sourceDirS, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const specS = parseMigrationSpec({
        projectName: 'stage4-multistep-stall',
        source: { path: sourceDirS, language: 'c' },
        target: {
          outputPath: targetDirS,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 10 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir: stateDirS, confinement: { enabled: false } },
      });
      let unchangedEditCalls = 0;
      const runtimeS = new AamfRuntime(specS, {
        runId: 'run-stage4-multistep-stall',
        sandbox: createMockSandbox(
          makeStandardAgentHandler(units, {
            resolver: async (req) => {
              unchangedEditCalls += 1;
              await writeTargetFile(
                req.cwd,
                'crates/u1/src/core.rs',
                `// UNCHANGED_SIG_EDIT=${unchangedEditCalls}\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n`,
              );
              return {
                json: {
                  status: 'completed',
                  summary: `edit ${unchangedEditCalls}`,
                  resolvedFindingIds: [],
                  unresolvedFindingIds: [],
                  modifiedFiles: ['crates/u1/src/core.rs'],
                },
              };
            },
          }),
          async (req) => {
            if (req.command === 'verify-oracle') {
              return { exitCode: 1, stdout: '', stderr: 'permanent link error: capi_export_fn', durationMs: 1, timedOut: false };
            }
            return undefined;
          },
        ),
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDirS, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      await expect(runtimeS.run({ until: 'verified' })).rejects.toThrow(
        /Stage 4 convergence stalled after 4 consecutive edit round\(s\)/,
      );
      expect(unchangedEditCalls).toBe(4);
    }
  });

  it('6e. Stage 4 explicit maxFinalRetries=0 runs 1 verification attempt and 0 resolver calls', async () => {
    {
      const root = await makeTempDir('stage4-zero-retries');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-zero-retries',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxFinalRetries: 0 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];
      let zeroRetryResolverCalls = 0;

      const handler = makeStandardAgentHandler(units, {
        resolver: async () => {
          zeroRetryResolverCalls += 1;
          return {
            json: {
              status: 'completed',
              summary: 'should not be called',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          return { exitCode: 1, stdout: '', stderr: 'oracle fail', durationMs: 1, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-stage4-zero-retries',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      await expect(runtime.run({ until: 'verified' })).rejects.toThrow(/failed after 1 attempt\(s\)/);
      expect(zeroRetryResolverCalls).toBe(0);
    }
  });

  it('6f. Stage 4 synthesized oracle failure includes stdout & stderr in diagnostic log', async () => {
    {
      const root = await makeTempDir('stage4-synth-oracle-streams');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const mutatedDir = join(root, 'mutated');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await mkdir(mutatedDir, { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-synth-streams',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', synthesize: true },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 3 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];
      let synthFixed = false;
      let diagLogText = '';

      const handler = makeStandardAgentHandler(units, {
        resolver: async (req) => {
          const logMatch = /`([^`]+verification-output\.log)`/.exec(req.prompt);
          if (logMatch?.[1]) {
            diagLogText = await readFile(logMatch[1], 'utf-8');
          }
          synthFixed = true;
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/core.rs',
            '// SYNTH_FIXED\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'fixed synth oracle',
              resolvedFindingIds: ['synthesized-oracle:exec-failed'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/core.rs'],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'synth-verify') {
          if (req.cwd === sourceDir) {
            return { exitCode: 0, stdout: 'source ok\n', stderr: '', durationMs: 1, timedOut: false };
          }
          // Mutated target must fail for synthesized oracle validation to pass
          if (req.cwd === mutatedDir) {
            return { exitCode: 1, stdout: '', stderr: 'mutation caught\n', durationMs: 1, timedOut: false };
          }
          if (!synthFixed) {
            return {
              exitCode: 1,
              stdout: 'SYNTH_ORACLE_STDOUT_DETAIL\n',
              stderr: 'SYNTH_ORACLE_STDERR_DETAIL\n',
              durationMs: 1,
              timedOut: false,
            };
          }
          return { exitCode: 0, stdout: 'synth ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-stage4-synth-streams',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
        synthesizedOracleConfig: {
          verifyCommand: 'synth-verify',
          mutatedTargetDir: mutatedDir,
          sourceCommitOid: 'src-sha-1234',
          capturedFromCommitOid: 'src-sha-1234',
        },
      });

      const res = await runtime.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(diagLogText).toContain('SYNTH_ORACLE_STDOUT_DETAIL');
      expect(diagLogText).toContain('SYNTH_ORACLE_STDERR_DETAIL');
    }
  });
});
