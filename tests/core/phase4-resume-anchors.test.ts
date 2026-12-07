import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FlowRunner, type FlowRunResult } from '@cadre-dev/framework/flow';
import { MigrationRuntime, parseResumeOption } from '../../src/core/runtime.js';
import { TargetIndexer } from '../../src/core/target-indexer.js';
import fs from 'node:fs/promises';
import {
  CheckpointManager,
  computeEpochPlanFingerprint,
  type FrozenEpochPlanEntry,
} from '../../src/core/checkpoint.js';
import {
  RecoveryAnchorIntegrityError,
  TargetChangeSetManager,
  UnexpectedGitMutationError,
} from '../../src/core/target-change-set.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { Logger } from '../../src/logging/logger.js';
import { SYNC_EPOCH_FLOW_ID } from '../../src/flow/steps/phase4-sync-epoch.js';
import { fileExists } from '../../src/util/fs.js';

const tempDirs: string[] = [];

async function makeTempFixture(label: string): Promise<string> {
  const base = join(process.cwd(), '.vitest-fixtures');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, `${label}-`));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'AAMF Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@aamf.local'], { cwd: dir, stdio: 'pipe' });
}

function commitAll(dir: string, message: string): string {
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '--no-verify', '-m', message], { cwd: dir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function gitCommitCount(dir: string): number {
  return Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim());
}

function interruptPublication(configPath: string, point: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    const [point, configPath] = process.argv.slice(1);
    const link = fs.link.bind(fs), rename = fs.rename.bind(fs), unlink = fs.unlink.bind(fs);
    const native = p => String(p).endsWith('/index.lock');
    fs.link = async (a,b) => {
      if (point === 'before-lock' && native(b)) process.exit(79);
      await link(a,b); if (point === 'after-lock' && native(b)) process.exit(79);
    };
    fs.rename = async (a,b) => {
      const install = String(b).endsWith('/.git/index') && String(a).includes('/aamf-publication-');
      if (point === 'after-ref' && install) process.exit(79);
      if (point === 'retired-before-unlock' && install) throw Error('interrupted index installation');
      await rename(a,b);
      if (point === 'after-index' && install) process.exit(79);
    };
    fs.unlink = async p => {
      if (point === 'retired-before-unlock' && native(p)) process.exit(79);
      await unlink(p); if (point === 'after-unlock' && native(p)) process.exit(79);
    };
    const { TargetChangeSetManager } = await import('./src/core/target-change-set.ts');
    const accept = TargetChangeSetManager.prototype.accept;
    TargetChangeSetManager.prototype.accept = async function(...args) {
      const result = await accept.apply(this, args);
      if (point === 'armed-before-ref' && args[1]?.indexProjection?.lockGeneration) process.exit(79);
      return result;
    };
    const { MigrationRuntime } = await import('./src/core/runtime.ts');
    const rt = new MigrationRuntime({ createAgentLauncher: () => ({init:async()=>{},getResolvedPath:()=>process.env.PATH,launchAgent:async()=>{throw Error('no live agent')}}) });
    await rt.initialize({configPath,resume:true,silentConsole:true}); await rt.run();
  `, point, configPath], { encoding: 'utf8' });
}

function makeCompletedFlowResult(): FlowRunResult {
  return {
    flowId: 'aamf-migration',
    status: 'completed',
    outputs: {},
    executionOutputs: {},
    context: {},
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    completedExecutionIds: [],
  };
}

async function setupRuntimeFixture(options: {
  gitEnabled: boolean;
  initTargetGit?: boolean;
}) {
  const root = await makeTempFixture('resume-anchors');
  const sourceDir = join(root, 'src');
  const targetDir = join(root, 'target');
  await mkdir(sourceDir, { recursive: true });
  await mkdir(targetDir, { recursive: true });
  await writeFile(join(sourceDir, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
  await writeFile(join(targetDir, 'lib.rs'), '// verified epoch 0\n', 'utf8');

  let initialCommit: string | undefined;
  if (options.initTargetGit ?? options.gitEnabled) {
    initGitRepo(targetDir);
    initialCommit = commitAll(targetDir, 'initial verified commit');
  }

  const configPath = join(root, 'migration.config.json');
  const config = {
    projectName: 'dual-recovery-test',
    source: {
      path: sourceDir,
      language: 'c',
      entryPoints: ['main.c'],
    },
    target: {
      language: 'rust',
      outputPath: targetDir,
      git: {
        enabled: options.gitEnabled,
        autoInit: true,
        authorName: 'AAMF Test',
        authorEmail: 'test@aamf.local',
      },
    },
    pipeline: {
      migration: {
        mode: 'sync-epoch',
      },
    },
  };
  await writeFile(configPath, JSON.stringify(config, null, 2), 'utf8');

  const paths = buildRuntimePaths(root, 'dual-recovery-test');
  const logger = new Logger({ logDir: paths.logsRuntimeDir, level: 'error', console: false });
  const checkpoint = new CheckpointManager(paths.root, logger);
  const targetChanges = new TargetChangeSetManager(targetDir, paths.stateDir, logger);

  return { root, sourceDir, targetDir, configPath, paths, logger, checkpoint, targetChanges, initialCommit };
}

function createStubRuntime(): MigrationRuntime {
  return new MigrationRuntime({
    createAgentLauncher: () => ({
      init: async () => undefined,
      launchAgent: async () => {
        throw new Error('Unexpected agent launch in recovery test');
      },
      getResolvedPath: () => process.env.PATH,
    }),
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Phase 4 Shadow-Git dual recovery and CLI', () => {
  describe('parseResumeOption', () => {
    it('defaults to fresh run when omitted or false', () => {
      expect(parseResumeOption(undefined)).toEqual({ resume: false, resumeMode: 'integrated' });
      expect(parseResumeOption(false)).toEqual({ resume: false, resumeMode: 'integrated' });
    });

    it('defaults bare --resume to integrated mode', () => {
      expect(parseResumeOption(true)).toEqual({ resume: true, resumeMode: 'integrated' });
      expect(parseResumeOption('integrated')).toEqual({ resume: true, resumeMode: 'integrated' });
    });

    it('parses --resume=epoch explicitly', () => {
      expect(parseResumeOption('epoch')).toEqual({ resume: true, resumeMode: 'epoch' });
      expect(parseResumeOption(true, 'epoch')).toEqual({ resume: true, resumeMode: 'epoch' });
    });

    it('rejects invalid or conflicting resume modes', () => {
      expect(() => parseResumeOption('bogus')).toThrow(/Invalid --resume mode/);
      expect(() => parseResumeOption('integrated', 'epoch')).toThrow(/Conflicting resume modes/);
    });
  });

  it.each(['integrated', 'epoch'] as const)('retains proven non-prefix work, finishes interrupted rewind under --resume=%s', async (nextMode) => {
    const fx = await setupRuntimeFixture({ gitEnabled: true });
    const plan: FrozenEpochPlanEntry[] = [
      { index: 0, levels: [0], taskIds: ['task-001'] },
      { index: 1, levels: [1, 2], taskIds: ['task-108', 'task-223', 'task-087', 'task-219'] },
    ];
    const planFp = computeEpochPlanFingerprint(plan);

    // Capture verified anchor at end of epoch 0
    const verifiedTreeOid = await fx.targetChanges.captureSnapshotTree();
    const verifiedGitFp = await fx.targetChanges.captureGitMetadataFingerprint();

    // Simulate non-prefix integrated task work inside open epoch 1 (task-223 & task-219 integrated, task-108 not)
    await writeFile(join(fx.targetDir, 'mod_223.rs'), 'pub fn f223() {}\n', 'utf8');
    const integratedTree1 = await fx.targetChanges.captureSnapshotTree();
    await writeFile(join(fx.targetDir, 'mod_219.rs'), 'pub fn f219() {}\n', 'utf8');
    const integratedTree2 = await fx.targetChanges.captureSnapshotTree();
    await writeFile(fx.paths.kbTargetDbFile, 'dummy-target-db', 'utf8');

    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    const state = fx.checkpoint.getState();
    state.frozenEpochPlan = plan;
    state.completedTasks = ['task-001'];
    state.tokenUsage = { total: 4200, byPhase: { 0: 500, 1: 700, 4: 3000 }, byAgent: { 'code-migrator': 3000 } };
    state.cumulativeDurationMs = 99_000;
    state.parityResults = {
      'task-223': { parity: 'pass', issues: [] },
      'task-219': { parity: 'partial', issues: [] },
    };
    state.__flowCheckpoint = {
      flowId: 'aamf-migration',
      status: 'running',
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
      completedExecutionIds: [
        'aamf-migration/phase-0-kb-indexing',
        'aamf-migration/phase-1-task-graph',
        'aamf-migration/phase-2-kb-construction',
        'aamf-migration/phase-3-strategy',
      ],
      outputs: {},
      executionOutputs: {},
    };
    state.subflowCheckpoints = {
      'phase-4': {
        ownerPhase: 4,
        snapshot: {
          flowId: SYNC_EPOCH_FLOW_ID,
          status: 'running',
          startedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:01:00.000Z',
          completedExecutionIds: [
            `${SYNC_EPOCH_FLOW_ID}/epoch-0-start`,
            `${SYNC_EPOCH_FLOW_ID}/epoch-0-commit`,
            `${SYNC_EPOCH_FLOW_ID}/epoch-1-start`,
            `${SYNC_EPOCH_FLOW_ID}/epoch-1-tasks-batch-0-accept`,
          ],
          outputs: { 'epoch-0-commit': 'ok', 'epoch-1-tasks-batch-0-accept': 'ok' },
          executionOutputs: {
            [`${SYNC_EPOCH_FLOW_ID}/epoch-0-commit`]: 'ok',
            [`${SYNC_EPOCH_FLOW_ID}/epoch-1-tasks-batch-0-accept`]: 'ok',
          },
        },
      },
    };
    await fx.checkpoint.save(state);
    await fx.checkpoint.recordVerifiedEpochAnchor({
      epochIndex: 0,
      treeOid: verifiedTreeOid,
      gitFingerprint: verifiedGitFp,
      planFingerprint: planFp,
      publishedCommitSha: fx.initialCommit,
      recordedAt: '2026-01-01T00:00:30.000Z',
    });
    const record = (taskId: string, rootCauseTaskId: string) => ({
      taskId, rootCauseTaskId, reason: taskId === rootCauseTaskId ? 'exhausted' as const : 'upstream-quarantined' as const,
      summary: 'offline fixture', quarantinedAt: new Date().toISOString(),
    });
    await fx.checkpoint.quarantineTasks([record('historical', 'historical')]);
    await fx.checkpoint.initializeOpenEpoch({
      epochIndex: 1,
      planFingerprint: planFp,
      epochBaselineTreeOid: verifiedTreeOid,
      gitFingerprint: verifiedGitFp,
    });
    await fx.checkpoint.recordIntegratedReceipt({
      receiptId: 'phase-4-epoch-1-task-223',
      kind: 'task',
      epochIndex: 1,
      planFingerprint: planFp,
      baseTreeOid: verifiedTreeOid,
      integratedTreeOid: integratedTree1,
      changedPaths: ['mod_223.rs'],
      taskIds: ['task-223'],
      executionRefs: [{
        executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-1-tasks-batch-0-accept`,
        flowId: SYNC_EPOCH_FLOW_ID,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      }],
      recordedAt: '2026-01-01T00:00:40.000Z',
    });
    await fx.checkpoint.recordIntegratedReceipt({
      receiptId: 'phase-4-epoch-1-task-219',
      kind: 'task',
      epochIndex: 1,
      planFingerprint: planFp,
      baseTreeOid: integratedTree1,
      integratedTreeOid: integratedTree2,
      changedPaths: ['mod_219.rs'],
      taskIds: ['task-219'],
      executionRefs: [],
      recordedAt: '2026-01-01T00:00:50.000Z',
    });

    await fx.checkpoint.quarantineTasks([record('task-108', 'task-108'), record('future-child', 'task-108'), record('future-grandchild', 'task-108')]);
    // Verify integrating did NOT mark tasks completed
    expect(fx.checkpoint.getState().completedTasks).toEqual(['task-001']);
    expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['task-219', 'task-223']);

    // 1. Resume with default (--resume / integrated): retains integrated files and receipts
    const runSpy = vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());
    const rtIntegrated = createStubRuntime();
    await rtIntegrated.initialize({ configPath: fx.configPath, resume: true, silentConsole: true });
    await rtIntegrated.run();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(await fileExists(join(fx.targetDir, 'mod_223.rs'))).toBe(true);
    expect(await fileExists(join(fx.targetDir, 'mod_219.rs'))).toBe(true);
    expect(gitCommitCount(fx.targetDir)).toBe(1);

    const stateAfterIntegrated = (await fx.checkpoint.peek())!;
    expect(stateAfterIntegrated.openEpochRecovery?.receipts).toHaveLength(2);
    expect(stateAfterIntegrated.completedTasks).toEqual(['task-001']);

    // 2. Now resume with --resume=epoch: abandons ONLY open epoch 1, restores verified epoch 0 baseline
    const rtEpoch = createStubRuntime();
    await rtEpoch.initialize({ configPath: fx.configPath, resume: 'epoch', silentConsole: true });
    vi.spyOn(TargetIndexer.prototype, 'invalidate').mockRejectedValueOnce(new Error('power loss'));
    await expect(rtEpoch.run()).rejects.toThrow('power loss');
    expect((await fx.checkpoint.peek())?.openEpochRecovery?.rewindPending).toBe(true);
    const restarted = createStubRuntime();
    await restarted.initialize({ configPath: fx.configPath, resume: nextMode, silentConsole: true });
    await restarted.run();

    // Open epoch 1 files removed; epoch 0 file preserved; git history untouched
    expect(await fileExists(join(fx.targetDir, 'lib.rs'))).toBe(true);
    expect(await fileExists(join(fx.targetDir, 'mod_223.rs'))).toBe(false);
    expect(await fileExists(join(fx.targetDir, 'mod_219.rs'))).toBe(false);
    expect(gitCommitCount(fx.targetDir)).toBe(1);
    expect(await fileExists(fx.paths.kbTargetDbFile)).toBe(false);

    // Checkpoint preserved epoch 0, phases 0..3, and accounting, while stripping epoch 1 & parity results
    const stateAfterEpoch = (await fx.checkpoint.peek())!;
    expect(stateAfterEpoch.completedTasks).toEqual(['task-001']);
    expect(stateAfterEpoch.blockedTasks).toEqual(['historical']);
    expect(stateAfterEpoch.quarantinedTasks?.map(q => q.taskId)).toEqual(['historical']);
    expect(stateAfterEpoch.openEpochRecovery).toBeUndefined();
    expect(stateAfterEpoch.verifiedEpochAnchor?.epochIndex).toBe(0);
    expect(stateAfterEpoch.parityResults).toBeUndefined();
    expect(stateAfterEpoch.tokenUsage.total).toBe(4200);
    expect(stateAfterEpoch.cumulativeDurationMs).toBeGreaterThanOrEqual(99_000);
    const p4ExecIds = stateAfterEpoch.subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds ?? [];
    expect(p4ExecIds).toContain(`${SYNC_EPOCH_FLOW_ID}/epoch-0-commit`);
    expect(p4ExecIds.some(id => id.includes('epoch-1-'))).toBe(false);
    expect(stateAfterEpoch.__flowCheckpoint?.completedExecutionIds).toContain('aamf-migration/phase-3-strategy');
  });

  it('works identically with target.git.enabled=false (non-publication)', async () => {
    const fx = await setupRuntimeFixture({ gitEnabled: false, initTargetGit: false });
    const plan: FrozenEpochPlanEntry[] = [
      { index: 0, levels: [0, 1], taskIds: ['t1', 't2'] },
    ];
    const planFp = computeEpochPlanFingerprint(plan);
    const entryTreeOid = await fx.targetChanges.captureSnapshotTree();

    await writeFile(join(fx.targetDir, 't1.rs'), 'pub fn t1() {}\n', 'utf8');
    const integratedOid = await fx.targetChanges.captureSnapshotTree();

    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    const st = fx.checkpoint.getState();
    st.frozenEpochPlan = plan;
    await fx.checkpoint.save(st);
    await fx.checkpoint.recordVerifiedEpochAnchor({
      epochIndex: -1,
      treeOid: entryTreeOid,
      planFingerprint: planFp,
      recordedAt: new Date().toISOString(),
    });
    await fx.checkpoint.initializeOpenEpoch({
      epochIndex: 0,
      planFingerprint: planFp,
      epochBaselineTreeOid: entryTreeOid,
    });
    await fx.checkpoint.recordIntegratedReceipt({
      receiptId: 'phase-4-epoch-0-batch-0',
      kind: 'batch',
      epochIndex: 0,
      batchIndex: 0,
      planFingerprint: planFp,
      baseTreeOid: entryTreeOid,
      integratedTreeOid: integratedOid,
      changedPaths: ['t1.rs'],
      taskIds: ['t1'],
      executionRefs: [],
      recordedAt: new Date().toISOString(),
    });

    vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());
    const rt = createStubRuntime();
    await rt.initialize({ configPath: fx.configPath, resume: 'epoch', silentConsole: true });
    await rt.run();

    expect(await fileExists(join(fx.targetDir, 'lib.rs'))).toBe(true);
    expect(await fileExists(join(fx.targetDir, 't1.rs'))).toBe(false);
    expect((await fx.checkpoint.peek())?.verifiedEpochAnchor?.epochIndex).toBe(-1);
  });

  it.each([false, true])('recovers a post-batch WAL without discarding accepted batches (legacy=%s)', async (legacy) => {
    const fx = await setupRuntimeFixture({ gitEnabled: true });
    const plan: FrozenEpochPlanEntry[] = [
      { index: 0, levels: [0, 1], taskIds: ['t1', 't2'] },
    ];
    const planFp = computeEpochPlanFingerprint(plan);
    const entryTreeOid = await fx.targetChanges.captureSnapshotTree();
    const entryGitFp = await fx.targetChanges.captureGitMetadataFingerprint();

    // Batch 0 integrated
    await writeFile(join(fx.targetDir, 't1.rs'), 'pub fn t1() {}\n', 'utf8');
    const batch0Tree = await fx.targetChanges.captureSnapshotTree();

    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    const st = fx.checkpoint.getState();
    st.frozenEpochPlan = plan;
    st.subflowCheckpoints = {
      'phase-4': {
        ownerPhase: 4,
        snapshot: {
          flowId: SYNC_EPOCH_FLOW_ID,
          status: 'running',
          startedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          completedExecutionIds: [
            `${SYNC_EPOCH_FLOW_ID}/epoch-0-start`,
            `${SYNC_EPOCH_FLOW_ID}/epoch-0-tasks-batch-0-accept`,
            `${SYNC_EPOCH_FLOW_ID}/epoch-0-tasks`,
          ],
          outputs: {},
          executionOutputs: {},
        },
      },
    };
    await fx.checkpoint.save(st);
    await fx.checkpoint.recordVerifiedEpochAnchor({
      epochIndex: -1,
      treeOid: entryTreeOid,
      gitFingerprint: entryGitFp,
      planFingerprint: planFp,
      recordedAt: new Date().toISOString(),
    });
    await fx.checkpoint.initializeOpenEpoch({
      epochIndex: 0,
      planFingerprint: planFp,
      epochBaselineTreeOid: entryTreeOid,
      gitFingerprint: entryGitFp,
    });
    await fx.checkpoint.recordIntegratedReceipt({
      receiptId: 'phase-4-epoch-0-batch-0',
      kind: 'batch',
      epochIndex: 0,
      batchIndex: 0,
      planFingerprint: planFp,
      baseTreeOid: entryTreeOid,
      integratedTreeOid: batch0Tree,
      changedPaths: ['t1.rs'],
      taskIds: ['t1'],
      executionRefs: [{
        executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-0-tasks-batch-0-accept`,
        flowId: SYNC_EPOCH_FLOW_ID,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      }],
      recordedAt: new Date().toISOString(),
    });

    // Simulate active post-batch transaction (e.g. during convergence/repair) that mutated a file then crashed
    await fx.targetChanges.begin('phase-4-epoch-0', {
      taskIds: ['t1', 't2'],
      executionScopePrefix: `${SYNC_EPOCH_FLOW_ID}/epoch-0-`,
      executionScopePrefixes: legacy ? undefined : [
        `${SYNC_EPOCH_FLOW_ID}/epoch-0-tasks`,
        `${SYNC_EPOCH_FLOW_ID}/epoch-0-convergence`,
      ],
    });
    await writeFile(join(fx.targetDir, 'broken_repair.rs'), 'broken\n', 'utf8');
    if (legacy) {
      const saved = fx.checkpoint.getState();
      delete saved.openEpochRecovery;
      delete saved.verifiedEpochAnchor;
      saved.migrationIdentity = { sourcePath: fx.sourceDir, targetOutputPath: fx.targetDir, targetLanguage: 'rust', executionMode: 'sync-epoch' };
      await fx.checkpoint.save(saved);
      const dir = join(fx.paths.stateDir, 'transaction-journal');
      const file = join(dir, (await readdir(dir))[0]!);
      const oldWal = (await fx.targetChanges.inspectPending())!;
      delete oldWal.targetPath;
      await writeFile(file, JSON.stringify(oldWal));
    }

    vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());
    const rt = createStubRuntime();
    await rt.initialize({ configPath: fx.configPath, resume: 'integrated', silentConsole: true });
    await expect(rt.run()).rejects.toThrow(/Nothing was overwritten/);
    expect(await readFile(join(fx.targetDir, 'broken_repair.rs'), 'utf8')).toBe('broken\n');
    // An operator identified this as abandoned agent output, not an external edit.
    await rm(join(fx.targetDir, 'broken_repair.rs'));
    const retried = createStubRuntime();
    await retried.initialize({ configPath: fx.configPath, resume: true, silentConsole: true });
    await retried.run();

    // Post-batch dirty file rolled back, batch 0 integrated file retained!
    expect(await fileExists(join(fx.targetDir, 'broken_repair.rs'))).toBe(false);
    expect(await fileExists(join(fx.targetDir, 't1.rs'))).toBe(true);
    const afterState = (await fx.checkpoint.peek())!;
    expect(afterState.acceptedWorkingTreeOid).toBe(batch0Tree);
    const execIds = afterState.subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds ?? [];
    expect(execIds).toContain(`${SYNC_EPOCH_FLOW_ID}/epoch-0-tasks-batch-0-accept`);
    expect(execIds).not.toContain(`${SYNC_EPOCH_FLOW_ID}/epoch-0-tasks`);
  });

  it.each(['committed', 'partially-staged'])('finishes publication containing a deletion after a %s interruption before markPublished', async (point) => {
    const fx = await setupRuntimeFixture({ gitEnabled: true });
    const plan: FrozenEpochPlanEntry[] = [
      { index: 0, levels: [0], taskIds: ['t1'] },
    ];
    const planFp = computeEpochPlanFingerprint(plan);
    const entryTreeOid = await fx.targetChanges.captureSnapshotTree();
    const entryGitFp = await fx.targetChanges.captureGitMetadataFingerprint();

    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    const st = fx.checkpoint.getState();
    st.frozenEpochPlan = plan;
    await fx.checkpoint.save(st);
    await fx.checkpoint.recordVerifiedEpochAnchor({
      epochIndex: -1,
      treeOid: entryTreeOid,
      gitFingerprint: entryGitFp,
      planFingerprint: planFp,
      recordedAt: new Date().toISOString(),
    });
    await fx.checkpoint.initializeOpenEpoch({
      epochIndex: 0,
      planFingerprint: planFp,
      epochBaselineTreeOid: entryTreeOid,
      gitFingerprint: entryGitFp,
    });

    // A deletion already staged or committed is no longer a valid add pathspec.
    await fx.targetChanges.begin('phase-4-epoch-0', {
      taskIds: ['t1'],
      executionScopePrefix: `${SYNC_EPOCH_FLOW_ID}/epoch-0-`,
      completionRef: {
        executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-0-commit`,
        flowId: SYNC_EPOCH_FLOW_ID,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      },
    });
    await writeFile(join(fx.targetDir, 't1.rs'), 'pub fn t1() {}\n', 'utf8');
    await rm(join(fx.targetDir, 'lib.rs'));
    await fx.targetChanges.accept('phase-4-epoch-0', {
      publish: { commitMessage: 'aamf: epoch 0 — 1 task(s) [t1]', allowEmpty: false },
    });
    // The legacy shared-index publisher could stage/commit without a prepared
    // intent. A modern acceptance unambiguously precedes any public Git write.
    const wal = (await fx.targetChanges.inspectPending())!, journalDir = join(fx.paths.stateDir, 'transaction-journal');
    delete wal.publication!.acceptedIndexEntriesV1;
    await writeFile(join(journalDir, (await readdir(journalDir))[0]!), JSON.stringify(wal));
    if (point === 'committed') commitAll(fx.targetDir, 'aamf: epoch 0 — 1 task(s) [t1]');
    else execFileSync('git', ['add', '-u', '--', 'lib.rs'], { cwd: fx.targetDir });

    vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());
    const rt = createStubRuntime();
    await rt.initialize({ configPath: fx.configPath, resume: 'epoch', silentConsole: true });
    await rt.run();

    // Must NOT duplicate commit and must NOT roll back the just-published epoch 0!
    expect(gitCommitCount(fx.targetDir)).toBe(2);
    expect(execFileSync('git', ['ls-tree', '--name-only', 'HEAD'], { cwd: fx.targetDir, encoding: 'utf8' }).trim()).toBe('t1.rs');
    expect(await fileExists(join(fx.targetDir, 't1.rs'))).toBe(true);
    const afterState = (await fx.checkpoint.peek())!;
    expect(afterState.completedTasks).toEqual(['t1']);
    expect(afterState.verifiedEpochAnchor?.epochIndex).toBe(0);
    expect(afterState.openEpochRecovery).toBeUndefined();
  });

  it('fails closed on staged user changes, unexpected working-tree edits, stale plan fingerprints, and missing shadow trees', async () => {
    const fx = await setupRuntimeFixture({ gitEnabled: true });
    const plan: FrozenEpochPlanEntry[] = [
      { index: 0, levels: [0], taskIds: ['t1'] },
    ];
    const planFp = computeEpochPlanFingerprint(plan);
    const entryTreeOid = await fx.targetChanges.captureSnapshotTree();
    const entryGitFp = await fx.targetChanges.captureGitMetadataFingerprint();

    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    const st = fx.checkpoint.getState();
    st.frozenEpochPlan = plan;
    await fx.checkpoint.save(st);
    await fx.checkpoint.recordVerifiedEpochAnchor({
      epochIndex: -1,
      treeOid: entryTreeOid,
      gitFingerprint: entryGitFp,
      planFingerprint: planFp,
      recordedAt: new Date().toISOString(),
    });
    await fx.checkpoint.initializeOpenEpoch({
      epochIndex: 0,
      planFingerprint: planFp,
      epochBaselineTreeOid: entryTreeOid,
      gitFingerprint: entryGitFp,
    });

    vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());

    // 1. Unexpected user edit in working tree -> fails closed without clobbering
    await writeFile(join(fx.targetDir, 'user_edit.rs'), '// do not clobber\n', 'utf8');
    const rt1 = createStubRuntime();
    await rt1.initialize({ configPath: fx.configPath, resume: 'epoch', silentConsole: true });
    await expect(rt1.run()).rejects.toThrow(RecoveryAnchorIntegrityError);
    expect(await readFile(join(fx.targetDir, 'user_edit.rs'), 'utf8')).toBe('// do not clobber\n');

    // 2. Staged user change -> fails closed
    execFileSync('git', ['add', 'user_edit.rs'], { cwd: fx.targetDir, stdio: 'pipe' });
    const rt2 = createStubRuntime();
    await rt2.initialize({ configPath: fx.configPath, resume: 'integrated', silentConsole: true });
    await expect(rt2.run()).rejects.toThrow(RecoveryAnchorIntegrityError);

    // Clean up user_edit.rs & index
    execFileSync('git', ['reset', '--', 'user_edit.rs'], { cwd: fx.targetDir, stdio: 'pipe' });
    await rm(join(fx.targetDir, 'user_edit.rs'), { force: true });

    // 3. Stale plan fingerprint -> fails closed
    const s3 = (await fx.checkpoint.peek())!;
    s3.verifiedEpochAnchor!.planFingerprint = '0'.repeat(64);
    await fx.checkpoint.save(s3);
    const rt3 = createStubRuntime();
    await rt3.initialize({ configPath: fx.configPath, resume: 'integrated', silentConsole: true });
    await expect(rt3.run()).rejects.toThrow(RecoveryAnchorIntegrityError);

    // 4. Missing shadow-Git tree OID -> fails closed
    s3.verifiedEpochAnchor!.planFingerprint = planFp;
    s3.verifiedEpochAnchor!.treeOid = 'f'.repeat(40);
    await fx.checkpoint.save(s3);
    const rt4 = createStubRuntime();
    await rt4.initialize({ configPath: fx.configPath, resume: 'epoch', silentConsole: true });
    await expect(rt4.run()).rejects.toThrow(RecoveryAnchorIntegrityError);
  });

  it('handles legacy frozen runs without synthesizing task receipts and fails closed on --resume=epoch when baseline is unverifiable', async () => {
    const fx = await setupRuntimeFixture({ gitEnabled: true });
    const plan: FrozenEpochPlanEntry[] = [
      { index: 0, levels: [0, 1], taskIds: ['t1', 't2'] },
    ];
    await writeFile(join(fx.targetDir, 't1.rs'), 'pub fn t1() {}\n', 'utf8');
    const batch0Tree = await fx.targetChanges.captureSnapshotTree();

    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    const st = fx.checkpoint.getState();
    st.frozenEpochPlan = plan;
    st.acceptedWorkingTreeOid = batch0Tree;
    // Deliberately NO verifiedEpochAnchor, NO openEpochRecovery, NO epochBaselineTreeOid
    st.subflowCheckpoints = {
      'phase-4': {
        ownerPhase: 4,
        snapshot: {
          flowId: SYNC_EPOCH_FLOW_ID,
          status: 'running',
          startedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          completedExecutionIds: [
            `${SYNC_EPOCH_FLOW_ID}/epoch-0-start`,
            `${SYNC_EPOCH_FLOW_ID}/epoch-0-tasks-batch-0-accept`,
          ],
          outputs: {},
          executionOutputs: {},
        },
      },
    };
    await fx.checkpoint.save(st);

    vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());

    // 1. --resume=integrated continues cleanly without synthesizing per-task receipts
    const rt1 = createStubRuntime();
    await rt1.initialize({ configPath: fx.configPath, resume: 'integrated', silentConsole: true });
    await rt1.run();
    const afterInt = (await fx.checkpoint.peek())!;
    expect(afterInt.openEpochRecovery).toBeUndefined();
    expect(afterInt.completedTasks).toEqual([]);

    // 2. --resume=epoch fails closed because baseline is unverifiable
    const rt2 = createStubRuntime();
    await rt2.initialize({ configPath: fx.configPath, resume: 'epoch', silentConsole: true });
    await expect(rt2.run()).rejects.toThrow(RecoveryAnchorIntegrityError);
    // And never clobbered the file
    expect(await fileExists(join(fx.targetDir, 't1.rs'))).toBe(true);
  });

  it.each(['active', 'accepted', 'published'] as const)('protects managed operator edits and the %s WAL across resume, fresh and reset', async (status) => {
    const fx = await setupRuntimeFixture({ gitEnabled: false });
    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    await fx.targetChanges.begin('phase-4-epoch-0', { taskIds: ['A'] });
    if (status !== 'active') await fx.targetChanges.accept('phase-4-epoch-0');
    if (status === 'published') await fx.targetChanges.markPublished('phase-4-epoch-0');
    await writeFile(join(fx.targetDir, 'lib.rs'), 'operator edit');
    for (const resume of [true, false]) {
      const runtime = createStubRuntime();
      await runtime.initialize({ configPath: fx.configPath, resume, silentConsole: true });
      await expect(runtime.run()).rejects.toThrow(/pending/i);
      await expect(runtime.reset()).rejects.toThrow(/pending/i);
    }
    expect(await readFile(join(fx.targetDir, 'lib.rs'), 'utf8')).toBe('operator edit');
    expect((await fx.targetChanges.inspectPending())?.status).toBe(status);
  });

  it('does not certify an accepted epoch when journaled publication is disabled on resume', async () => {
    const fx = await setupRuntimeFixture({ gitEnabled: false, initTargetGit: true });
    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    await fx.targetChanges.begin('phase-4-epoch-0', { taskIds: ['A'] });
    await fx.targetChanges.accept('phase-4-epoch-0', { publish: { commitMessage: 'A' } });
    const runtime = createStubRuntime();
    await runtime.initialize({ configPath: fx.configPath, resume: true, silentConsole: true });
    await expect(runtime.run()).rejects.toThrow(/requires Git publication/);
    expect((await fx.targetChanges.inspectPending())?.status).toBe('accepted');
    expect((await fx.checkpoint.peek())?.completedTasks).toEqual([]);
  });

  it.each(['active', 'rewinding'])('fresh dry-run never mutates primary, backup, or a pending %s recovery', async (pending) => {
    const fx = await setupRuntimeFixture({ gitEnabled: false });
    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    const oid = await fx.targetChanges.captureSnapshotTree();
    await fx.checkpoint.initializeOpenEpoch({ epochIndex: 0, planFingerprint: 'fixture', epochBaselineTreeOid: oid });
    if (pending === 'active') await fx.targetChanges.begin('phase-4-epoch-0');
    else {
      const st = fx.checkpoint.getState();
      st.openEpochRecovery!.rewindPending = true;
      await fx.checkpoint.save(st);
    }
    const images = () => Promise.all([readFile(fx.paths.checkpointFile), readFile(fx.paths.checkpointBackupFile), fx.targetChanges.inspectPending()]);
    const before = await images();
    const runtime = createStubRuntime();
    await runtime.initialize({ configPath: fx.configPath, dryRun: true, silentConsole: true });
    expect((await runtime.run()).success).toBe(true);
    expect(await images()).toEqual(before);
  });

  it.each(['integrated', 'epoch'] as const)('finishes a real interrupted replacement using its displaced preimage under --resume=%s', async mode => {
    const fx = await setupRuntimeFixture({ gitEnabled: false });
    const file = join(fx.targetDir, 'lib.rs');
    const alias = join(fx.targetDir, 'alias.rs');
    await fs.symlink('lib.rs', alias);
    const baseline = await fx.targetChanges.captureSnapshotTree();
    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    await fx.checkpoint.initializeOpenEpoch({ epochIndex: 0, planFingerprint: 'fixture', epochBaselineTreeOid: baseline });
    await writeFile(file, 'integrated replacement');
    await rm(alias);
    await fx.checkpoint.recordIntegratedReceipt({ epochIndex: 0, kind: 'task', planFingerprint: 'fixture',
      baseTreeOid: baseline, integratedTreeOid: await fx.targetChanges.captureSnapshotTree(), taskIds: ['t'], executionRefs: [],
      changedPaths: ['lib.rs'], receiptId: 't', recordedAt: new Date().toISOString() });
    const rename = fs.rename.bind(fs);
    const interrupt = vi.spyOn(fs, 'rename').mockImplementation(async (source, dest) => {
      await rename(source, dest);
      if (source === file) throw new Error('hard stop after displacement');
    });
    vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());
    const run = async (resume: 'integrated' | 'epoch') => {
      const rt = createStubRuntime();
      await rt.initialize({ configPath: fx.configPath, resume, silentConsole: true });
      return rt.run();
    };
    await expect(run('epoch')).rejects.toThrow('hard stop after displacement');
    interrupt.mockRestore();
    expect(await fileExists(file)).toBe(false);
    await run(mode);
    expect(await fs.readlink(alias)).toBe('lib.rs');
    expect(await fx.targetChanges.matchesSnapshotTree(baseline)).toBe(true);
    expect((await fx.checkpoint.peek())?.openEpochRecovery).toBeUndefined();
  });

  it.each(['deleted', 'mode', 'blob'])('refuses a %s index-only mismatch for an accepted modified tracked file without touching index or HEAD', async drift => {
    const fx = await setupRuntimeFixture({ gitEnabled: true });
    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    await fx.targetChanges.begin('phase-4-epoch-0', { taskIds: ['t1'] });
    const file = join(fx.targetDir, 'lib.rs');
    await writeFile(file, 'validated modification\n');
    await fx.targetChanges.accept('phase-4-epoch-0', { publish: { commitMessage: 'epoch 0' } });
    if (drift === 'deleted') execFileSync('git', ['rm', '--cached', '--force', 'lib.rs'], { cwd: fx.targetDir });
    else if (drift === 'mode') execFileSync('git', ['add', '--chmod=+x', 'lib.rs'], { cwd: fx.targetDir });
    else {
      await writeFile(file, 'operator staged bytes');
      execFileSync('git', ['add', 'lib.rs'], { cwd: fx.targetDir });
      await writeFile(file, 'validated modification\n');
    }
    const before = await fx.targetChanges.captureGitMetadataFingerprint();
    const rt = createStubRuntime();
    await rt.initialize({ configPath: fx.configPath, resume: true, silentConsole: true });
    await expect(rt.run()).rejects.toThrow(/Staged\/index image/i);
    expect(await fx.targetChanges.captureGitMetadataFingerprint()).toEqual(before);
    expect(await readFile(file, 'utf8')).toBe('validated modification\n');
    expect((await fx.targetChanges.inspectPending())?.status).toBe('accepted');
  });

  it.each(['encoding', 'stat-cache', 'stage-accepted', 'assume-unchanged', 'matching-external-commit', 'legacy-no-manifest', 'active'] as const)(
    'classifies %s at actual startup between acceptance and immutable intent', async kind => {
      const fx = await setupRuntimeFixture({ gitEnabled: true });
      const git = (...args: string[]) => execFileSync('git', args, { cwd: fx.targetDir, encoding: 'utf8' }).trim();
      const target = join(fx.targetDir, 'lib.rs'), stable = join(fx.targetDir, 'stable'), index = join(fx.targetDir, '.git/index');
      await writeFile(stable, 'stable'); commitAll(fx.targetDir, 'independent stat cache entry');
      git('update-index', '--index-version', '2');
      git('update-index', '--cacheinfo', `100644,${git('rev-parse', ':stable')},stable`);
      const parent = git('rev-parse', 'HEAD');
      await fx.checkpoint.load('dual-recovery-test', { fresh: true });
      await fx.targetChanges.begin('phase-4-epoch-0', { taskIds: ['t'] });
      if (kind !== 'active') {
        await writeFile(target, 'accepted\n');
        await fx.targetChanges.accept('phase-4-epoch-0', { publish: { commitMessage: 'approved' } });
      }
      const wal = (await fx.targetChanges.inspectPending())!;
      expect(wal.publication?.prepared).toBeUndefined();
      if (kind !== 'active') expect(wal.publication!.acceptedIndexEntriesV1).toBe(await fx.targetChanges.logicalIndexIdentity());
      if (kind === 'legacy-no-manifest') {
        delete wal.publication!.acceptedIndexEntriesV1;
        const dir = join(fx.paths.stateDir, 'transaction-journal');
        await writeFile(join(dir, (await readdir(dir))[0]!), JSON.stringify(wal));
      }
      const original = await readFile(index);
      if (kind === 'stat-cache') {
        execFileSync('git', ['status', '--porcelain'], { cwd: fx.targetDir, env: { ...process.env, GIT_OPTIONAL_LOCKS: '1' } });
      } else if (kind === 'stage-accepted') git('add', 'lib.rs');
      else if (kind === 'assume-unchanged') git('update-index', '--assume-unchanged', 'stable');
      else if (kind === 'matching-external-commit') commitAll(fx.targetDir, 'approved');
      else git('update-index', '--index-version', '4');
      const before = await readFile(index), head = git('rev-parse', 'HEAD');
      expect(before).not.toEqual(original);
      vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());
      const runtime = createStubRuntime(); await runtime.initialize({ configPath: fx.configPath, resume: true, silentConsole: true });
      if (kind === 'encoding' || kind === 'stat-cache') {
        expect((await runtime.run()).success).toBe(true);
        expect(git('rev-parse', 'HEAD^')).toBe(parent);
        expect(git('show', 'HEAD:lib.rs')).toBe('accepted');
        expect(git('status', '--porcelain')).toBe('');
        expect(await fx.targetChanges.inspectPending()).toBeUndefined();
      } else {
        await expect(runtime.run()).rejects.toThrow(/index|staged|HEAD/i);
        expect(await readFile(index)).toEqual(before);
        expect(git('rev-parse', 'HEAD')).toBe(head);
        expect(await fx.targetChanges.inspectPending()).toEqual(wal);
      }
    });

  it.each(['original-index', 'reprojected-v4', 'retired-before-unlock', 'lost-native-lock', 'legacy-owned-lock'] as const)(
    'never inherits install authority after ref advance across repeated crashes: %s', { timeout: 30_000 }, async kind => {
      const fx = await setupRuntimeFixture({ gitEnabled: true });
      const git = (...args: string[]) => execFileSync('git', args, { cwd: fx.targetDir, encoding: 'utf8' }).trim();
      const index = join(fx.targetDir, '.git/index'), lock = `${index}.lock`;
      git('update-index', '--index-version', '2');
      await fx.checkpoint.load('dual-recovery-test', { fresh: true });
      await fx.targetChanges.begin('phase-4-epoch-0', { taskIds: ['t'] });
      await writeFile(join(fx.targetDir, 'lib.rs'), 'accepted\n');
      await fx.targetChanges.accept('phase-4-epoch-0', { publish: { commitMessage: 'approved' } });
      const stop = (at: string) => { const p = interruptPublication(fx.configPath, at); expect(p.status, p.stderr).toBe(79); };
      if (kind === 'reprojected-v4') {
        stop('before-lock'); git('update-index', '--index-version', '4');
      }
      const before = await readFile(index);
      stop(kind === 'retired-before-unlock' ? kind : kind === 'lost-native-lock' || kind === 'legacy-owned-lock' ? 'after-ref' : 'after-unlock');
      const wal = (await fx.targetChanges.inspectPending())!, plan = wal.publication!.prepared!;
      expect(git('rev-parse', 'HEAD')).toBe(plan.commit);
      if (kind === 'lost-native-lock' || kind === 'legacy-owned-lock') {
        expect(await readFile(lock, 'utf8')).toBe(`${plan.id}:${plan.installation!.lockGeneration}`);
        await rm(lock); // Simulate external release of an abandoned but originally authorized acquisition.
        if (kind === 'legacy-owned-lock') {
          const dir = join(fx.targetDir, `.git/aamf-publication-${plan.id}`), oldOwner = join(dir, 'owner');
          await writeFile(oldOwner, plan.id); await fs.link(oldOwner, lock);
          delete plan.installation!.lockGeneration;
          const journalDir = join(fx.paths.stateDir, 'transaction-journal');
          await writeFile(join(journalDir, (await readdir(journalDir))[0]!), JSON.stringify(wal));
        }
      } else {
        expect(plan.installation?.lockGeneration).toBeUndefined();
        if (kind !== 'retired-before-unlock') {
          expect(await fileExists(lock)).toBe(false);
          git('reset', '-q', 'HEAD^', '--', 'lib.rs');
          await writeFile(index, before); // A real editor may restore its exact staging snapshot.
        } else expect(await fileExists(lock)).toBe(true);
      }
      vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());
      const retry = async () => { const rt = createStubRuntime(); await rt.initialize({ configPath: fx.configPath, resume: true, silentConsole: true }); return rt.run(); };
      if (kind === 'original-index' || kind === 'reprojected-v4') await expect(retry()).rejects.toThrow(/Operator Git index changed/);
      if (kind !== 'retired-before-unlock') {
        stop('after-lock');
        const token = await readFile(lock, 'utf8');
        expect(token.split(':')[0]).toBe(plan.id);
        expect(token.split(':')[1]).not.toBe(plan.installation?.lockGeneration);
      }
      await expect(retry()).rejects.toThrow(/Operator Git index changed/);
      expect(await readFile(index)).toEqual(before);
      expect(git('rev-parse', 'HEAD')).toBe(plan.commit);
      expect((await fx.targetChanges.inspectPending())?.status).toBe('accepted');
      expect((await fx.checkpoint.peek())?.completedTasks).toEqual([]);
      expect(await fileExists(lock)).toBe(false);
      git('add', 'lib.rs'); // Explicitly restore the authorized result after preserving operator staging.
      expect((await retry()).success).toBe(true);
      expect(gitCommitCount(fx.targetDir)).toBe(2);
      expect(await fx.targetChanges.inspectPending()).toBeUndefined();
    });

  it.each(['complete', 'interrupted'])('rewinds a nested directory to its original file with %s directory cleanup', async fault => {
    const fx = await setupRuntimeFixture({ gitEnabled: false });
    const pkg = join(fx.targetDir, 'pkg'), nested = join(pkg, 'sub/deeper');
    await writeFile(pkg, 'verified file');
    const baseline = await fx.targetChanges.captureSnapshotTree();
    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    await fx.checkpoint.initializeOpenEpoch({ epochIndex: 0, planFingerprint: 'fixture', epochBaselineTreeOid: baseline });
    await rm(pkg); await mkdir(nested, { recursive: true }); await writeFile(join(nested, 'file'), 'integrated');
    await fx.checkpoint.recordIntegratedReceipt({ epochIndex: 0, kind: 'task', receiptId: 'r', planFingerprint: 'fixture',
      baseTreeOid: baseline, integratedTreeOid: await fx.targetChanges.captureSnapshotTree(), changedPaths: ['pkg', 'pkg/sub/deeper/file'], taskIds: ['t'], executionRefs: [], recordedAt: 'now' });
    vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());
    const run = async (resume: 'epoch' | 'integrated') => {
      const rt = createStubRuntime(); await rt.initialize({ configPath: fx.configPath, resume, silentConsole: true }); return rt.run();
    };
    if (fault === 'interrupted') {
      const rmdir = fs.rmdir.bind(fs);
      const stop = vi.spyOn(fs, 'rmdir').mockImplementation(async (...args) => {
        await rmdir(...args); if (args[0] === nested) throw new Error('stop after removing verified-obsolete directory');
      });
      await expect(run('epoch')).rejects.toThrow(/stop after removing/);
      stop.mockRestore();
      await writeFile(join(pkg, 'operator'), 'preserve');
      await expect(run('integrated')).rejects.toThrow(/Unexpected user edits/);
      expect(await readFile(join(pkg, 'operator'), 'utf8')).toBe('preserve');
      await rm(join(pkg, 'operator'));
      await run('integrated');
    } else await run('epoch');
    expect(await readFile(pkg, 'utf8')).toBe('verified file');
    expect((await fx.checkpoint.peek())?.openEpochRecovery).toBeUndefined();
  });

  it.each(['ordinary', 'relocated', 'late-device-change'])('refuses incompatible %s custody without wedging integrated resume', async layout => {
    const fx = await setupRuntimeFixture({ gitEnabled: false });
    const baseline = await fx.targetChanges.captureSnapshotTree();
    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    await fx.checkpoint.initializeOpenEpoch({ epochIndex: 0, planFingerprint: 'fixture', epochBaselineTreeOid: baseline });
    await writeFile(join(fx.targetDir, 'work'), 'integrated');
    await fx.checkpoint.recordIntegratedReceipt({ epochIndex: 0, kind: 'task', receiptId: 'r', planFingerprint: 'fixture',
      baseTreeOid: baseline, integratedTreeOid: await fx.targetChanges.captureSnapshotTree(), changedPaths: ['work'], taskIds: ['t'], executionRefs: [], recordedAt: 'now' });
    const before = await readFile(fx.paths.checkpointFile);
    const relocated = join(fx.root, 'relocated-state');
    if (layout === 'relocated') {
      await fs.rename(fx.paths.stateDir, relocated);
      await fs.symlink(relocated, fx.paths.stateDir, 'dir');
      expect(await fileExists(join(relocated, 'target-handoffs'))).toBe(false);
    }
    const stat = fs.stat.bind(fs);
    vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
      const info = await stat(...args);
      if ((layout === 'ordinary' && args[0] === fx.targetDir) || (layout === 'relocated' && args[0] === relocated) ||
          (layout === 'late-device-change' && String(args[0]).includes('/target-handoffs/'))) Object.defineProperty(info, 'dev', { value: -1 });
      return info;
    });
    vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());
    const rt = createStubRuntime();
    await rt.initialize({ configPath: fx.configPath, resume: 'epoch', silentConsole: true });
    await expect(rt.run()).rejects.toThrow(/same filesystem/);
    if (layout !== 'late-device-change') expect(await readFile(fx.paths.checkpointFile)).toEqual(before);
    expect((await fx.checkpoint.peek())?.openEpochRecovery?.rewindPending).toBeUndefined();
    expect(await fx.targetChanges.inspectPending()).toBeUndefined();
    await rt.initialize({ configPath: fx.configPath, resume: 'integrated', silentConsole: true });
    expect((await rt.run()).success).toBe(true);
    expect(await readFile(join(fx.targetDir, 'work'), 'utf8')).toBe('integrated');
  });

  it.each(['after-lock', 'armed-before-ref', 'after-ref', 'after-index', 'refresh-encoding', 'refresh-stat', 'refresh-then-after-ref', 'refresh-legacy'])('replays a hard stop %s exactly once without leaving a public Git lock', { timeout: 25_000 }, async point => {
    const fx = await setupRuntimeFixture({ gitEnabled: true });
    const original = fx.initialCommit!;
    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: fx.targetDir, encoding: 'utf8' }).trim();
    const refresh = point.startsWith('refresh-'), index = join(fx.targetDir, '.git/index');
    if (refresh) {
      await writeFile(join(fx.targetDir, 'new.rs'), 'accepted\n');
      git('add', 'new.rs'); // This staging now belongs to the original acceptance, not a later operator edit.
      await rm(join(fx.targetDir, 'new.rs'));
      git('update-index', '--index-version', '2');
      if (point === 'refresh-stat') git('update-index', '--cacheinfo', `100644,${git('rev-parse', ':new.rs')},new.rs`);
    }
    await fx.targetChanges.begin('phase-4-epoch-0', { taskIds: ['t1'] });
    await writeFile(join(fx.targetDir, 'new.rs'), 'accepted\n'); await rm(join(fx.targetDir, 'lib.rs'));
    await fx.targetChanges.accept('phase-4-epoch-0', { publish: { commitMessage: 'immutable recovered epoch' } });
    const crash = (at: string) => interruptPublication(fx.configPath, at);
    const child = crash(refresh ? 'before-lock' : point);
    expect(child.status, child.stderr).toBe(79);
    const intent = (await fx.targetChanges.inspectPending())!.publication!.prepared!;
    expect(gitCommitCount(fx.targetDir)).toBe(refresh || point === 'after-lock' || point === 'armed-before-ref' ? 1 : 2);
    expect(await fileExists(join(fx.targetDir, '.git/index.lock'))).toBe(!refresh);
    if (['armed-before-ref', 'after-ref', 'after-index'].includes(point)) {
      expect(await readFile(`${index}.lock`, 'utf8')).toBe(`${intent.id}:${intent.installation!.lockGeneration}`);
    }
    if (refresh) {
      const before = await readFile(index), staged = git('ls-files', '-v', '--stage');
      if (point === 'refresh-stat') {
        await fs.utimes(join(fx.targetDir, 'new.rs'), 1_600_000_000, 1_600_000_000);
        execFileSync('git', ['status', '--porcelain'], { cwd: fx.targetDir, env: { ...process.env, GIT_OPTIONAL_LOCKS: '1' } });
      } else git('update-index', '--index-version', '4');
      expect(await readFile(index)).not.toEqual(before);
      expect(git('ls-files', '-v', '--stage')).toBe(staged);
      expect(await fx.targetChanges.logicalIndexIdentity()).toBe(intent.indexBeforeLogicalV1);
      if (point === 'refresh-then-after-ref') {
        const second = crash('after-ref');
        expect(second.status, second.stderr).toBe(79);
        expect(git('rev-parse', 'HEAD')).toBe(intent.commit);
        expect((await fx.targetChanges.inspectPending())?.publication?.prepared?.installation).toBeDefined();
      } else if (point === 'refresh-legacy') {
        const dir = join(fx.paths.stateDir, 'transaction-journal'), path = join(dir, (await readdir(dir))[0]!);
        const wal = (await fx.targetChanges.inspectPending())!;
        delete wal.publication!.prepared!.indexBeforeLogicalV1;
        await writeFile(path, JSON.stringify(wal));
        const blocked = createStubRuntime();
        await blocked.initialize({ configPath: fx.configPath, resume: true, silentConsole: true });
        const saved = await readFile(index);
        await expect(blocked.run()).rejects.toThrow(/legacy pre-publication staging cannot be proven/);
        expect(await readFile(index)).toEqual(saved);
        expect(git('rev-parse', 'HEAD')).toBe(original);
        git('read-tree', intent.tree); // explicit operator reconciliation, not inferred from HEAD
        git('update-index', '--index-version', '4');
      }
    }
    vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());
    const resume = createStubRuntime(); await resume.initialize({ configPath: fx.configPath, resume: true, silentConsole: true });
    expect((await resume.run()).success).toBe(true);
    expect(git('rev-parse', 'HEAD')).toBe(intent.commit);
    expect(git('rev-parse', 'HEAD^')).toBe(original);
    expect(git('ls-tree', '-r', '--name-only', 'HEAD')).toBe('new.rs');
    expect(git('status', '--porcelain')).toBe('');
    if (refresh && point !== 'refresh-stat') expect((await readFile(index)).readUInt32BE(4)).toBe(4);
    expect(await fileExists(join(fx.targetDir, '.git/index.lock'))).toBe(false);
    expect(await fx.targetChanges.inspectPending()).toBeUndefined();
  });

  it.each(['staged', 'branch', 'identity'])('checks %s before accepting an otherwise matching pending working tree', async (drift) => {
    const fx = await setupRuntimeFixture({ gitEnabled: true });
    await fx.checkpoint.load('dual-recovery-test', { fresh: true, expectedIdentity: {
      sourcePath: drift === 'identity' ? fx.root : fx.sourceDir,
      targetOutputPath: fx.targetDir, targetLanguage: 'rust', executionMode: 'sync-epoch',
    } });
    await fx.targetChanges.begin('phase-4-epoch-0');
    await fx.targetChanges.accept('phase-4-epoch-0', { publish: { commitMessage: 'accepted' } });
    if (drift === 'staged') {
      await writeFile(join(fx.targetDir, 'index-only'), 'operator');
      execFileSync('git', ['add', 'index-only'], { cwd: fx.targetDir });
      await rm(join(fx.targetDir, 'index-only'));
    } else if (drift === 'branch') {
      execFileSync('git', ['switch', '-q', '-c', 'operator'], { cwd: fx.targetDir });
    }
    const before = await fx.targetChanges.captureGitMetadataFingerprint();
    const rt = createStubRuntime();
    await rt.initialize({ configPath: fx.configPath, resume: true, silentConsole: true });
    await expect(rt.run()).rejects.toThrow(/HEAD|staged|identity/i);
    expect((await fx.targetChanges.inspectPending())?.status).toBe('accepted');
    expect(await fx.targetChanges.captureGitMetadataFingerprint()).toEqual(before);
  });

  it('detects unexpected user Git HEAD mutation during open epoch without rewriting Git history', async () => {
    const fx = await setupRuntimeFixture({ gitEnabled: true });
    const plan: FrozenEpochPlanEntry[] = [
      { index: 0, levels: [0], taskIds: ['t1'] },
    ];
    const planFp = computeEpochPlanFingerprint(plan);
    const entryTreeOid = await fx.targetChanges.captureSnapshotTree();
    const entryGitFp = await fx.targetChanges.captureGitMetadataFingerprint();

    await fx.checkpoint.load('dual-recovery-test', { fresh: true });
    const st = fx.checkpoint.getState();
    st.frozenEpochPlan = plan;
    await fx.checkpoint.save(st);
    await fx.checkpoint.recordVerifiedEpochAnchor({
      epochIndex: -1,
      treeOid: entryTreeOid,
      gitFingerprint: entryGitFp,
      planFingerprint: planFp,
      recordedAt: new Date().toISOString(),
    });
    await fx.checkpoint.initializeOpenEpoch({
      epochIndex: 0,
      planFingerprint: planFp,
      epochBaselineTreeOid: entryTreeOid,
      gitFingerprint: entryGitFp,
    });

    // User makes a manual commit in target repo
    execFileSync('git', ['commit', '--allow-empty', '--no-verify', '-m', 'manual user commit'], {
      cwd: fx.targetDir,
      stdio: 'pipe',
    });
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.targetDir, encoding: 'utf8' }).trim();

    vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue(makeCompletedFlowResult());
    const rt = createStubRuntime();
    await rt.initialize({ configPath: fx.configPath, resume: 'epoch', silentConsole: true });
    await expect(rt.run()).rejects.toThrow(UnexpectedGitMutationError);

    // Git history was NOT rewritten
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.targetDir, encoding: 'utf8' }).trim();
    expect(headAfter).toBe(headBefore);
  });
});
