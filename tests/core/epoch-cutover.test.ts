import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MigrationRuntime } from '../../src/core/runtime.js';
import {
  CheckpointManager,
  computeEpochPlanFingerprint,
  type FrozenEpochPlanEntry,
} from '../../src/core/checkpoint.js';
import { TargetChangeSetManager } from '../../src/core/target-change-set.js';
import {
  UnsafeEpochCutoverError,
  formatEpochCutoverReport,
} from '../../src/core/epoch-cutover.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { Logger } from '../../src/logging/logger.js';
import { SYNC_EPOCH_FLOW_ID } from '../../src/flow/steps/phase4-sync-epoch.js';
import type { MigrationTask } from '../../src/agents/types.js';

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
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '--no-verify', '-m', 'initial'], { cwd: dir, stdio: 'pipe' });
}

function makeTask(id: string, targetFile: string, dependencies: string[] = []): MigrationTask {
  return {
    id,
    name: `Task ${id}`,
    sourceFiles: [`src/${id}.c`],
    targetFiles: [targetFile],
    knowledgeBaseRef: 'kb/ref.md',
    dependencies,
    complexity: 'simple',
    description: `Migrate ${id}`,
    acceptanceCriteria: [],
    parityChecks: [],
  };
}

async function setupCutoverFixture(options: {
  newScheduler?: 'staged' | 'ready-dag';
  newLevelsPerSync?: number;
  legacy?: boolean;
}) {
  const root = await makeTempFixture('cutover');
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  await mkdir(sourceDir, { recursive: true });
  await mkdir(join(targetDir, 'src'), { recursive: true });
  await writeFile(join(sourceDir, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
  await writeFile(join(targetDir, 'src', 't0.rs'), '// epoch 0 verified\n', 'utf8');
  initGitRepo(targetDir);

  const configPath = join(root, 'migration.config.json');
  const config = {
    projectName: 'cutover-test',
    source: {
      path: sourceDir,
      language: 'c',
      entryPoints: ['main.c'],
    },
    target: {
      language: 'rust',
      outputPath: targetDir,
      git: {
        enabled: true,
        autoInit: true,
        authorName: 'AAMF Test',
        authorEmail: 'test@aamf.local',
      },
    },
    pipeline: {
      migration: {
        mode: 'sync-epoch',
        epochs: {
          scheduler: options.newScheduler ?? 'ready-dag',
          levelsPerSync: options.newLevelsPerSync ?? 3,
          testEveryNEpochs: 2,
          preferCompilationUnitClosure: true,
          respectCompilationUnitOrder: true,
        },
      },
    },
  };
  await writeFile(configPath, JSON.stringify(config, null, 2), 'utf8');

  const paths = buildRuntimePaths(root, 'cutover-test');
  await mkdir(paths.artifactsPlanningDir, { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  await mkdir(paths.logsRuntimeDir, { recursive: true });

  // Tasks: epoch 0 = [t0]; untouched suffix = t1 (dep t0), t2 (dep t1), t3 (dep t2), t4 (dep t1)
  const tasks: MigrationTask[] = [
    makeTask('t0', 'src/t0.rs', []),
    makeTask('t1', 'src/t1.rs', ['t0']),
    makeTask('t2', 'src/t2.rs', ['t1']),
    makeTask('t3', 'src/t3.rs', ['t2']),
    makeTask('t4', 'src/t4.rs', ['t1']),
  ];
  await writeFile(join(paths.artifactsPlanningDir, 'tasks-merged.json'), JSON.stringify(tasks, null, 2), 'utf8');
  await writeFile(join(paths.artifactsPlanningDir, 'sccs.json'), JSON.stringify([]), 'utf8');

  const logger = new Logger({ logDir: paths.logsRuntimeDir, level: 'error', console: false });
  const checkpoint = new CheckpointManager(paths.root, logger);
  const targetChanges = new TargetChangeSetManager(targetDir, paths.stateDir, logger);
  const verifiedTreeOid = await targetChanges.captureSnapshotTree();
  const verifiedGitFp = await targetChanges.captureGitMetadataFingerprint();

  // Original frozen plan (levelsPerSync=1, staged): 4 epochs (0: [t0], 1: [t1], 2: [t2, t4], 3: [t3])
  const initialPlan: FrozenEpochPlanEntry[] = [
    { index: 0, levels: [0], taskIds: ['t0'] },
    { index: 1, levels: [1], taskIds: ['t1'] },
    { index: 2, levels: [2], taskIds: ['t2', 't4'] },
    { index: 3, levels: [3], taskIds: ['t3'] },
  ];
  const initialFp = computeEpochPlanFingerprint(initialPlan);

  await checkpoint.load('cutover-test', { fresh: true });
  const st = checkpoint.getState();
  st.frozenEpochPlan = initialPlan;
  st.completedTasks = ['t0'];
  st.subflowCheckpoints = {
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
        ],
        outputs: { 'epoch-0-commit': 'ok' },
        executionOutputs: { [`${SYNC_EPOCH_FLOW_ID}/epoch-0-commit`]: 'ok' },
      },
    },
  };
  if (!options.legacy) {
    st.frozenEpochPlanMetadata = {
      version: 1,
      planFingerprint: initialFp,
      semanticSettings: {
        scheduler: 'staged',
        levelsPerSync: 1,
        testEveryNEpochs: 1,
        preferCompilationUnitClosure: false,
        respectCompilationUnitOrder: true,
      },
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await checkpoint.save(st);
    await checkpoint.recordVerifiedEpochAnchor({
      epochIndex: 0,
      treeOid: verifiedTreeOid,
      gitFingerprint: verifiedGitFp,
      planFingerprint: initialFp,
      recordedAt: '2026-01-01T00:01:00.000Z',
    });
  } else {
    await checkpoint.save(st);
  }

  return { root, targetDir, configPath, paths, checkpoint, targetChanges, initialPlan, initialFp, verifiedTreeOid, verifiedGitFp };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Phase 4 explicit safe suffix epoch cutover', () => {
  it('preview is strictly read-only, compares same suffix data, and explicit apply atomically replaces ONLY untouched suffix', async () => {
    const fx = await setupCutoverFixture({ newScheduler: 'ready-dag', newLevelsPerSync: 3 });
    const rawCheckpointBefore = await readFile(join(fx.paths.stateDir, 'checkpoint.json'), 'utf8');

    const rt = new MigrationRuntime();
    await rt.initialize({ configPath: fx.configPath, stateOnly: true, silentConsole: true });

    // 1. Read-only preview
    const preview = await rt.previewEpochCutover();
    expect(preview.safe).toBe(true);
    expect(preview.applied).toBe(false);
    expect(preview.cutoverFromEpoch).toBe(1);
    expect(preview.preservedPrefix).toEqual([{ index: 0, levels: [0], taskIds: ['t0'] }]);
    expect(preview.before.suffixTasks).toBe(4);
    expect(preview.after.suffixTasks).toBe(4);
    expect(preview.before.suffixEpochs).toBe(3); // epochs 1, 2, 3
    expect(preview.after.suffixEpochs).toBe(1);  // merged into single epoch 1 with levelsPerSync=3!
    expect(preview.before.suffixStages).toBe(3);
    expect(preview.after.suffixStages).toBe(1);
    expect(formatEpochCutoverReport(preview)).toContain('PREVIEW (read-only)');

    // Checkpoint on disk MUST be completely untouched by preview!
    const rawCheckpointAfterPreview = await readFile(join(fx.paths.stateDir, 'checkpoint.json'), 'utf8');
    expect(rawCheckpointAfterPreview).toBe(rawCheckpointBefore);

    // 2. Explicit apply
    const applied = await rt.applyEpochCutover();
    expect(applied.applied).toBe(true);
    expect(applied.safe).toBe(true);
    expect(applied.nextVersion).toBe(2);

    const updated = (await fx.checkpoint.peek())!;
    expect(updated.frozenEpochPlan).toHaveLength(2);
    expect(updated.frozenEpochPlan![0]).toEqual({ index: 0, levels: [0], taskIds: ['t0'] });
    expect(updated.frozenEpochPlan![1]!.index).toBe(1);
    expect([...updated.frozenEpochPlan![1]!.taskIds].sort()).toEqual(['t1', 't2', 't3', 't4']);
    expect(updated.frozenEpochPlanMetadata?.version).toBe(2);
    expect(updated.frozenEpochPlanMetadata?.semanticSettings.scheduler).toBe('ready-dag');
    expect(updated.frozenEpochPlanMetadata?.cutoverFromEpoch).toBe(1);
    expect(updated.verifiedEpochAnchor?.planFingerprint).toBe(updated.frozenEpochPlanMetadata?.planFingerprint);
    expect(updated.subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds).toContain(
      `${SYNC_EPOCH_FLOW_ID}/epoch-0-commit`,
    );
  });

  it('refuses unsafe cutover mid-epoch, with pending journals, or with staged user edits and provides actionable remediation', async () => {
    const fx = await setupCutoverFixture({ newScheduler: 'ready-dag', newLevelsPerSync: 3 });

    // 1. Mid-epoch openEpochRecovery -> refused!
    await fx.checkpoint.initializeOpenEpoch({
      epochIndex: 1,
      planFingerprint: fx.initialFp,
      epochBaselineTreeOid: fx.verifiedTreeOid,
      gitFingerprint: fx.verifiedGitFp,
    });
    const rt = new MigrationRuntime();
    await rt.initialize({ configPath: fx.configPath, stateOnly: true, silentConsole: true });

    const midPreview = await rt.previewEpochCutover();
    expect(midPreview.safe).toBe(false);
    expect(midPreview.blockingReasons.some(r => r.includes('Mid-epoch'))).toBe(true);
    expect(midPreview.remediationSteps.some(r => r.includes('--resume=epoch'))).toBe(true);
    await expect(rt.applyEpochCutover()).rejects.toThrow(UnsafeEpochCutoverError);

    // Clear openEpochRecovery, then test pending transaction journal
    await fx.checkpoint.clearOpenEpochRecovery();
    await fx.targetChanges.begin('phase-4-epoch-1', { taskIds: ['t1'] });

    const journalPreview = await rt.previewEpochCutover();
    expect(journalPreview.safe).toBe(false);
    expect(journalPreview.blockingReasons.some(r => r.includes('Pending target transaction journal'))).toBe(true);
    await expect(rt.applyEpochCutover()).rejects.toThrow(UnsafeEpochCutoverError);

    await fx.targetChanges.rollback('phase-4-epoch-1');

    // Test staged user edit in target repo
    await writeFile(join(fx.targetDir, 'src', 'manual.rs'), '// user staged\n', 'utf8');
    execFileSync('git', ['add', 'src/manual.rs'], { cwd: fx.targetDir, stdio: 'pipe' });
    await expect(rt.applyEpochCutover()).rejects.toThrow(UnsafeEpochCutoverError);
  });

  it('handles legacy frozen checkpoints by preserving verified history and never inferring completion from files on disk', async () => {
    const fx = await setupCutoverFixture({ newScheduler: 'ready-dag', newLevelsPerSync: 3, legacy: true });
    // Put an untracked file on disk matching t1.rs — cutover MUST NOT infer t1 is completed!
    await writeFile(join(fx.targetDir, 'src', 't1.rs'), '// untracked file on disk\n', 'utf8');

    const rt = new MigrationRuntime();
    await rt.initialize({ configPath: fx.configPath, stateOnly: true, silentConsole: true });
    const preview = await rt.previewEpochCutover();
    expect(preview.legacyCheckpoint).toBe(true);
    expect(preview.safe).toBe(true);
    expect(preview.cutoverFromEpoch).toBe(1);
    expect(preview.preservedPrefix).toEqual([{ index: 0, levels: [0], taskIds: ['t0'] }]);
    expect(preview.after.suffixTasks).toBe(4); // t1 is STILL in suffix, NOT inferred completed!

    const applied = await rt.applyEpochCutover();
    expect(applied.applied).toBe(true);
    const updated = (await fx.checkpoint.peek())!;
    expect(updated.completedTasks).toEqual(['t0']);
    expect(updated.frozenEpochPlan![1]!.taskIds).toContain('t1');
  });
});
