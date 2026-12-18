/**
 * Slice 5 Full-Pipeline Chaos Suite — Stages 0-3 & Stage 4 Resolver Recovery.
 *
 * Uses 100% real GitWorkspaceRepo and real Cadre WorktreePool (`auto` CoW mode)
 * matching production migrations.
 */

import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cargoTestReport } from '../helpers/test-reports.js';
import { TargetIndexService } from '../../src/analysis/index.js';
import {
  parseMigrationSpec,
  type CompilationUnitSpec,
  type SafePointRecord,
} from '../../src/spec/index.js';
import {
  GitWorkspaceRepo,
  RunLedger,
  StaleGenerationError,
  type CostSummary,
} from '../../src/workspace/index.js';
import { AamfRuntime } from '../../src/pipeline/index.js';
import {
  MockBackendAdapter,
  createFakeSourceIndexService,
  createMockSandbox,
  deferred,
  gitIn,
  makeStandardAgentHandler,
  writeTargetFile,
} from '../helpers/chaos-pipeline-harness.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', 'chaos-pipeline');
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

describe('pipeline/chaos-pipeline (Slice 5 full Stages 0-4 chaos suite)', () => {
  it('1. Stage 3 crash after pinning before the ledger commit -> resume() discards the orphan candidate without re-running completed tasks & preserves operator checkout', async () => {
    const root = await makeTempDir('cas-crash');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fn_a(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int fn_b(int x) { return fn_a(x) + 2; }\n');

    // Dirty + staged + untracked operator checkout MUST stay 100% untouched
    await gitIn(targetDir, ['init', '--initial-branch=main']);
    await writeFile(join(targetDir, 'op.txt'), 'v1\n');
    await writeFile(join(targetDir, 'staged.txt'), 's1\n');
    await gitIn(targetDir, ['add', 'op.txt', 'staged.txt']);
    await gitIn(targetDir, ['commit', '-m', 'operator base']);
    await writeFile(join(targetDir, 'op.txt'), 'dirty-edit\n');
    await writeFile(join(targetDir, 'staged.txt'), 'staged-edit\n');
    await gitIn(targetDir, ['add', 'staged.txt']);
    await writeFile(join(targetDir, 'untracked.txt'), 'precious\n');

    const opHeadBefore = await gitIn(targetDir, ['rev-parse', 'HEAD']);
    const opStatusBefore = await gitIn(targetDir, ['status', '--porcelain']);
    const opIndexBefore = await readFile(join(targetDir, '.git', 'index'));

    const spec = parseMigrationSpec({
      projectName: 'chaos-cas',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 0 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: 'src/a.c', symbolName: 'fn_a' },
      { path: 'src/b.c', symbolName: 'fn_b', calls: ['fn_a'] },
    ]);

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Unit A', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] },
      { id: 'u2', name: 'Unit B', targetPath: 'crates/u2', sourceFiles: ['src/b.c'], dependsOn: ['u1'] },
    ];

    const implCounts = new Map<string, number>();
    let crashedTaskId: string | undefined;
    let crashedPublication: { opId: string; commitOid: string } | undefined;

    const handler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        const taskId = req.taskId!;
        implCounts.set(taskId, (implCounts.get(taskId) ?? 0) + 1);
        const unitId = req.unitId!;
        const stem = req.prompt.includes('src/a.c') ? 'a' : 'b';
        const targetFile = `crates/${unitId}/src/${stem}.rs`;
        await writeTargetFile(
          req.cwd,
          targetFile,
          `pub fn fn_${stem}(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::fn_${stem}(1), 2); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Implemented ${stem}`,
            taskId,
          },
        };
      },
    });

    const crashingRuntime = new AamfRuntime(spec, {
      runId: 'run-chaos-cas',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService,
      faultInjector: {
        beforeCommit(ctx) {
          if (ctx.kind === 'unit-publish' && !crashedTaskId) {
            crashedTaskId = ctx.unitId;
            crashedPublication = { opId: ctx.opId, commitOid: ctx.commitOid };
            throw new Error(`CRASH_BEFORE_LEDGER_COMMIT:${ctx.unitId}`);
          }
        },
      },
    });

    await expect(crashingRuntime.run()).rejects.toThrow(/CRASH_BEFORE_LEDGER_COMMIT/);
    expect(crashedTaskId).toBeDefined();
    const crashedUnitTaskId = `${crashedTaskId!}-t01`;
    expect(implCounts.get(crashedUnitTaskId)).toBe(1);

    // The pinned candidate was never accepted: run.db head, intents and unit tips are unchanged.
    const ledgerMid = new RunLedger(join(stateDir, 'run.db'));
    try {
      expect(ledgerMid.getTask(crashedUnitTaskId)?.status).not.toBe('integrated');
      expect(ledgerMid.getHead()).not.toBe(crashedPublication!.commitOid);
      expect(ledgerMid.getIntent(crashedPublication!.opId)).toBeUndefined();
      expect(ledgerMid.getUnitTip(crashedTaskId!)).toBeUndefined();
    } finally {
      ledgerMid.close();
    }
    const repo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-chaos-cas' });
    expect((await repo.listPinRefs()).has(crashedPublication!.commitOid)).toBe(true);

    // Resume without fault injector: the orphan candidate is swept, the unit is republished from run.db state.
    const resumedRuntime = new AamfRuntime(spec, {
      runId: 'run-chaos-cas',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });

    const resumed = await resumedRuntime.resume();
    expect(resumed.status).toBe('completed');
    expect(resumed.stage5?.assuranceLevel).toBe('differentially-verified');
    // Completed task work survives in the unit WIP checkpoint, so the implementer is not re-run.
    expect(implCounts.get(crashedUnitTaskId)).toBe(1);
    const ledgerAfter = new RunLedger(join(stateDir, 'run.db'));
    try {
      expect(ledgerAfter.getTask(crashedUnitTaskId)?.status).toBe('integrated');
      expect(ledgerAfter.getUnitTip(crashedTaskId!)).toBeDefined();
      // The crashed operation was never accepted. (A same-second republish of the identical tree may reuse the OID.)
      expect(ledgerAfter.getIntent(crashedPublication!.opId)).toBeUndefined();
      expect(ledgerAfter.listActiveLineReceipts().receipts.map(r => r.receipt.opId)).not.toContain(crashedPublication!.opId);
      // Session-start integrity sweep leaves exactly the run.db-held objects pinned.
      await repo.verifyIntegrity(ledgerAfter);
      expect([...await repo.listPinRefs()].sort()).toEqual([...new Set(ledgerAfter.listObjectPins().map(pin => pin.oid))].sort());
    } finally {
      ledgerAfter.close();
    }

    // Operator checkout remained 100% untouched across crash + resume
    expect(await gitIn(targetDir, ['rev-parse', 'HEAD'])).toBe(opHeadBefore);
    expect(await gitIn(targetDir, ['status', '--porcelain'])).toBe(opStatusBefore);
    expect((await readFile(join(targetDir, '.git', 'index'))).equals(opIndexBefore)).toBe(true);
    expect(await readFile(join(targetDir, 'untracked.txt'), 'utf-8')).toBe('precious\n');
  });

  it('2. Stage 3 rewind from cut-1 fences delayed gen-0 worker & async TargetIndexService job, preserves spend history, converges to safe/final', async () => {
    const root = await makeTempDir('rewind-fence');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x) * 2; }\n');

    const spec = parseMigrationSpec({
      projectName: 'chaos-rewind',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: 'src/core.c', symbolName: 'core_fn' },
      { path: 'src/app.c', symbolName: 'app_fn', calls: ['core_fn'] },
    ]);

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      { id: 'u2', name: 'App', targetPath: 'crates/u2', sourceFiles: ['src/app.c'], dependsOn: ['u1'] },
    ];

    // Step 1: Complete generation 0 run so safe/cut-1 (u1) and safe/cut-2 (u1, u2) exist
    const baseHandler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        const stem = req.prompt.includes('src/core.c') ? 'core' : 'app';
        const targetFile = `crates/${req.unitId!}/src/${stem}.rs`;
        await writeTargetFile(
          req.cwd,
          targetFile,
          `pub fn ${stem}_fn(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::${stem}_fn(1), 2); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Impl ${stem}`,
            taskId: req.taskId!,
          },
        };
      },
    });

    const runtime0 = new AamfRuntime(spec, {
      runId: 'run-chaos-rewind',
      sandbox: createMockSandbox(baseHandler),
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });
    const res0 = await runtime0.run();
    expect(res0.status).toBe('completed');
    expect(res0.generation).toBe(0);

    const costGen0 = (await runtime0.inspect('cost')) as CostSummary;
    expect(costGen0.invocations).toBeGreaterThan(0);
    expect(costGen0.costUsd).toBeGreaterThan(0);

    // Step 2: Start an async gen-0 TargetIndexService job that pauses mid-flight before swap,
    //         and capture a gen-0 parent commit for a delayed gen-0 worker promotion attempt.
    const repoSnap = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-chaos-rewind' });
    const gen0Reader = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    const gen0Tip = gen0Reader.getHead();
    gen0Reader.close();
    const gen0Tree = await repoSnap.getCommitTree(gen0Tip);

    const idxBuildStarted = deferred();
    const idxBuildRelease = deferred();
    const kbTargetPath = join(stateDir, 'kb-target-stale-test.db');
    const staleTargetIndex = new TargetIndexService({
      dbPath: kbTargetPath,
      targetRoot: targetDir,
      targetLanguage: 'rust',
      startMcpServer: false,
      getCurrentGeneration: () => {
        const l = new RunLedger(join(stateDir, 'run.db'));
        try {
          return l.getRunMeta()?.generation ?? 0;
        } finally {
          l.close();
        }
      },
      builderFactory: async (stagingPath) => ({
        async build() {
          await writeFile(stagingPath, 'stale-gen-0-index', 'utf-8');
          idxBuildStarted.resolve();
          await idxBuildRelease.promise;
        },
        async update() {},
      }),
    });

    const staleIndexPromise = staleTargetIndex.scheduleUpdate({
      generation: 0,
      commitOid: gen0Tip,
      changedFiles: ['crates/u2/src/app.rs'],
    });
    await idxBuildStarted.promise;

    // Step 3: Rewind to cut-1 (bumps generation 0 -> 1); during u2's gen-1 implementer,
    //         release the stale gen-0 TargetIndexService job AND attempt a stale gen-0 promote!
    let staleWorkerError: unknown;
    let staleIndexResult: Awaited<typeof staleIndexPromise> | undefined;
    let u1Gen1Calls = 0;
    let u2Gen1Calls = 0;

    const resumeHandler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        if (req.unitId === 'u1') u1Gen1Calls += 1;
        if (req.unitId === 'u2') {
          u2Gen1Calls += 1;
          // 1. Release delayed gen-0 TargetIndexService job -> must silently discard as stale
          idxBuildRelease.resolve();
          staleIndexResult = await staleIndexPromise;

          // 2. Attempt delayed gen-0 worker promotion -> must fail with StaleGenerationError
          const staleLedger = new RunLedger(join(stateDir, 'run.db'));
          try {
            await repoSnap.promote(staleLedger, {
              generation: 0,
              planHash: 'stale-plan',
              kind: 'task',
              taskId: req.taskId,
              unitId: 'u2',
              expectedParentCommit: gen0Tip,
              resultTreeOid: gen0Tree,
              subject: 'stale gen-0 commit',
            });
          } catch (err) {
            staleWorkerError = err;
          } finally {
            staleLedger.close();
          }
        }
        const stem = req.prompt.includes('src/core.c') ? 'core' : 'app';
        const targetFile = `crates/${req.unitId!}/src/${stem}.rs`;
        await writeTargetFile(
          req.cwd,
          targetFile,
          `pub fn ${stem}_fn(x: i32) -> i32 { x + 2 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::${stem}_fn(1), 3); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Gen-1 impl ${stem}`,
            taskId: req.taskId!,
          },
        };
      },
    });

    const runtime1 = new AamfRuntime(spec, {
      runId: 'run-chaos-rewind',
      sandbox: createMockSandbox(resumeHandler),
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });
    const res1 = await runtime1.resume({ fromSafePoint: 'cut-1' });
    await staleTargetIndex.close();

    expect(res1.status).toBe('completed');
    expect(res1.generation).toBe(1);
    expect(res1.stage5?.assuranceLevel).toBe('differentially-verified');

    // u1 was already certified in cut-1 so it was NOT re-implemented; u2 re-ran in gen 1
    expect(u1Gen1Calls).toBe(0);
    expect(u2Gen1Calls).toBe(1);

    // Delayed gen-0 worker is fenced by generation before its stale head is considered
    expect(staleWorkerError).toBeInstanceOf(StaleGenerationError);
    const fenceReader = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      expect(fenceReader.getCommittedReceipts().some(({ receipt }) => receipt.planHash === 'stale-plan')).toBe(false);
    } finally {
      fenceReader.close();
    }

    // Delayed gen-0 TargetIndexService job was discarded as stale and never wrote live DB
    expect(staleIndexResult?.status).toBe('discarded-stale');
    expect(staleIndexResult?.advisoryOnly).toBe(true);
    expect(await access(kbTargetPath).then(() => true, () => false)).toBe(false);

    // Spend history in invocations is strictly preserved across rewind (gen-0 + gen-1)
    const costAfter = (await runtime1.inspect('cost')) as CostSummary;
    expect(costAfter.invocations).toBeGreaterThan(costGen0.invocations);
    expect(costAfter.costUsd).toBeGreaterThan(costGen0.costUsd);

    const safePoints = (await runtime1.inspect('safe-points')) as SafePointRecord[];
    expect(safePoints.some((sp) => sp.name === 'final' && sp.generation === 1)).toBe(true);
  });

  it('3. Stage 3 stateful unit-branch full ownership + unit-gate resolver recovery + concurrent unit safe cuts', async () => {
    const root = await makeTempDir('stage3-recovery');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a_fn(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int b_fn(int x) { return x + 2; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), 'int c_fn(int x) { return x + 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'chaos-stage3-recovery',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          lint: 'mock-lint',
          test: 'mock-test',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxTaskRetries: 2,
        maxUnitRetries: 2,
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: 'src/a.c', symbolName: 'a_fn' },
      { path: 'src/b.c', symbolName: 'b_fn' },
      { path: 'src/c.c', symbolName: 'c_fn' },
    ]);

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] },
      { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['src/b.c'], dependsOn: [] },
      { id: 'u3', name: 'U3', targetPath: 'crates/u3', sourceFiles: ['src/c.c'], dependsOn: [] },
    ];

    let unitResolverCalls = 0;
    let u1ImplAttempts = 0;
    let u2LintAttempts = 0;

    const handler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        const unitId = req.unitId!;
        const taskId = req.taskId!;
        if (unitId === 'u1') {
          u1ImplAttempts += 1;
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/a.rs',
            'pub fn a_fn(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::a_fn(1), 2); } }\n',
          );
          // Stateful unit branch grants full write ownership of crates/u1/** directly!
          await writeTargetFile(req.cwd, 'crates/u1/src/shared_facade.rs', 'pub const FACADE: i32 = 1;\n');
          return {
            json: {
              status: 'completed',
              summary: 'u1 impl with internal shared facade',
              taskId,
            },
          };
        }

        if (unitId === 'u2') {
          await writeTargetFile(
            req.cwd,
            'crates/u2/src/b.rs',
            'pub fn b_fn(x: i32) -> i32 { x + 2 }\n// NEEDS_UNIT_REPAIR\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::b_fn(1), 3); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'u2 impl',
              taskId,
            },
          };
        }

        await writeTargetFile(
          req.cwd,
          'crates/u3/src/c.rs',
          'pub fn c_fn(x: i32) -> i32 { x + 3 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::c_fn(1), 4); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'u3 impl',
            taskId,
          },
        };
      },
      resolver: async (req) => {
        unitResolverCalls += 1;
        await writeTargetFile(
          req.cwd,
          'crates/u2/src/b.rs',
          'pub fn b_fn(x: i32) -> i32 { x + 2 }\n// REPAIRED\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::b_fn(1), 3); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed unit lint issue in u2',
            resolvedFindingIds: ['unit-lint-1'],
            unresolvedFindingIds: [],
          },
        };
      },
      auditor: async (req) => ({
        json: {
          status: 'completed',
          summary: 'Audit passed',
          outputFiles: [],
          coverage: {
            checkedFiles: [req.unitId ? `crates/${req.unitId}/src/lib.rs` : 'Cargo.toml'],
            checkedSymbols: ['fn'],
          },
          findings: [],
        },
      }),
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command.includes('mock-lint')) {
        const bPath = join(req.cwd, 'crates/u2/src/b.rs');
        const content = await readFile(bPath, 'utf-8').catch(() => '');
        if (content.includes('NEEDS_UNIT_REPAIR')) {
          u2LintAttempts += 1;
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'error: strict dead-code lint failed on crates/u2/src/b.rs',
            durationMs: 2,
            timedOut: false,
          };
        }
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-chaos-stage3-recovery',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });

    const res = await runtime.run();
    expect(res.status).toBe('completed');
    // u1 authored shared_facade.rs on its stateful unit branch in 1 attempt with zero artificial ownership walls!
    expect(u1ImplAttempts).toBe(1);
    expect(u2LintAttempts).toBeGreaterThanOrEqual(1);
    expect(unitResolverCalls).toBe(1);
    expect(res.stage3?.certifiedUnits.map((c) => c.unitId).sort()).toEqual(['u1', 'u2', 'u3']);
    expect(res.stage3?.safeCuts).toHaveLength(3);
  });

  it('4. Stage 4 resolver recovery re-runs ALL build + lint + test + oracle gates and rejects a fix that breaks tests while passing oracle', async () => {
    const root = await makeTempDir('stage4-resolver');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/calc.c'), 'int calc(int x) { return x * 42; }\n');

    const spec = parseMigrationSpec({
      projectName: 'chaos-stage4-resolver',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 3 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: 'src/calc.c', symbolName: 'calc' },
    ]);
    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Calc', targetPath: 'crates/u1', sourceFiles: ['src/calc.c'], dependsOn: [] },
    ];

    let resolverAttempt = 0;
    const stage4GateLog: Array<{ cmd: string; state: string; passed: boolean }> = [];

    const handler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        // Passes unit tests (`TESTS_OK`) but fails whole-repo oracle (`ORACLE_BAD`)
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/calc.rs',
          '// TESTS_OK ORACLE_BAD\npub fn calc(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::calc(1), 1); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Implemented calc (initial)',
            taskId: req.taskId!,
          },
        };
      },
      resolver: async (req) => {
        resolverAttempt += 1;
        if (resolverAttempt === 1) {
          // BAD FIX: makes oracle pass (`ORACLE_OK`) but BREAKS unit tests (`TESTS_BROKEN`)!
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/calc.rs',
            '// TESTS_BROKEN ORACLE_OK\npub fn calc(x: i32) -> i32 { x * 42 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Resolver attempt 1 (breaks tests)',
              resolvedFindingIds: ['oracle-1'],
              unresolvedFindingIds: [],
            },
          };
        }
        // GOOD FIX: satisfies BOTH tests (`TESTS_OK`) AND oracle (`ORACLE_OK`)
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/calc.rs',
          '// TESTS_OK ORACLE_OK\npub fn calc(x: i32) -> i32 { x * 42 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::calc(1), 42); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Resolver attempt 2 (all gates green)',
            resolvedFindingIds: ['oracle-1', 'test-1'],
            unresolvedFindingIds: [],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      const calcPath = join(req.cwd, 'crates/u1/src/calc.rs');
      const content = await readFile(calcPath, 'utf-8').catch(() => '');
      const stateTag = content.includes('TESTS_BROKEN')
        ? 'TESTS_BROKEN+ORACLE_OK'
        : content.includes('ORACLE_OK')
          ? 'TESTS_OK+ORACLE_OK'
          : 'TESTS_OK+ORACLE_BAD';

      if (req.command === 'mock-build' || req.command === 'mock-lint') {
        stage4GateLog.push({ cmd: req.command, state: stateTag, passed: true });
        return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      if (req.command === 'mock-test') {
        const ok = !content.includes('TESTS_BROKEN');
        stage4GateLog.push({ cmd: 'mock-test', state: stateTag, passed: ok });
        return {
          exitCode: ok ? 0 : 1,
          stdout: ok
            ? cargoTestReport(2)
            : 'running 2 tests\ntest result: FAILED. 1 passed; 1 failed;\n',
          stderr: ok ? '' : 'test calc::tests::ok FAILED',
          durationMs: 1,
          timedOut: false,
        };
      }
      if (req.command === 'verify-oracle') {
        const ok = content.includes('ORACLE_OK');
        stage4GateLog.push({ cmd: 'verify-oracle', state: stateTag, passed: ok });
        return {
          exitCode: ok ? 0 : 1,
          stdout: ok ? 'oracle match\n' : '',
          stderr: ok ? '' : 'oracle mismatch: expected 42, got 1',
          durationMs: 1,
          timedOut: false,
        };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-chaos-stage4-resolver',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });

    const res = await runtime.run();
    expect(res.status).toBe('completed');
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    // Resolver had to run TWICE because attempt 1's fix (ORACLE_OK + TESTS_BROKEN) was REJECTED!
    expect(resolverAttempt).toBe(2);

    // Verify the broken-test tree was caught by pre-promote deterministic gates (build, lint, test)
    // and never promoted, while the repaired tree passed all 4 gates (build, lint, test, oracle)
    const brokenStateChecks = stage4GateLog.filter((g) => g.state === 'TESTS_BROKEN+ORACLE_OK');
    expect(brokenStateChecks.map((g) => g.cmd).sort()).toEqual([
      'mock-build',
      'mock-lint',
      'mock-test',
    ]);
    expect(brokenStateChecks.find((g) => g.cmd === 'mock-test')?.passed).toBe(false);
    const fixedStateChecks = stage4GateLog.filter((g) => g.state === 'TESTS_OK+ORACLE_OK');
    expect(new Set(fixedStateChecks.map((g) => g.cmd))).toEqual(
      new Set(['mock-build', 'mock-lint', 'mock-test', 'verify-oracle']),
    );
    expect(fixedStateChecks.every((g) => g.passed)).toBe(true);
  });
});
