import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { MigrationRuntime } from '../../src/core/runtime.js';
import { loadConfig } from '../../src/config/loader.js';
import { MigrationPolicySchema } from '../../src/config/schema.js';
import {
  assertFrozenExecutionSettings,
  confirmLegacyEpochSettings,
  epochPlanSettings,
} from '../../src/core/epoch-plan-settings.js';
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
import { buildPhase4Subflow, computePhase4RunnerOptions } from '../../src/flow/steps/migration.js';
import { createMockLauncher, setupFlowTest } from '../helpers/flow-mocks.js';
import type { MigrationTask } from '../../src/agents/types.js';

const tempDirs: string[] = [];

async function image(root: string): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  for (const rel of await readdir(root, { recursive: true })) {
    const path = join(root, rel);
    const stat = await lstat(path);
    entries[rel] = stat.isDirectory() ? `dir:${stat.mode}` :
      `${stat.mode}:${createHash('sha256').update(await readFile(path)).digest('hex')}`;
  }
  return entries;
}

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
  orderedSuffix?: boolean;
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
  const tasks: MigrationTask[] = options.orderedSuffix ? [
    makeTask('t0', 'src/t0.rs', []), makeTask('Z', 'src/Z.rs', ['t0']), makeTask('A', 'src/A.rs', ['Z']), makeTask('Q', 'src/Q.rs', ['Z']),
  ] : [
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
  const verifiedGitFp = await targetChanges.captureGitMetadataFingerprint({ logicalIndex: true });

  // Original frozen plan (levelsPerSync=1, staged): 4 epochs (0: [t0], 1: [t1], 2: [t2, t4], 3: [t3])
  const initialPlan: FrozenEpochPlanEntry[] = options.orderedSuffix ? [
    { index: 0, levels: [0], taskIds: ['t0'] }, { index: 1, levels: [1, 2], taskIds: ['Z', 'A', 'Q'] },
  ] : [
    { index: 0, levels: [0], taskIds: ['t0'] },
    { index: 1, levels: [1], taskIds: ['t1'] },
    { index: 2, levels: [2], taskIds: ['t2', 't4'] },
    { index: 3, levels: [3], taskIds: ['t3'] },
  ];
  const initialFp = computeEpochPlanFingerprint(initialPlan);

  await checkpoint.load('cutover-test', { fresh: true, expectedIdentity: {
    sourcePath: sourceDir, targetOutputPath: targetDir, targetLanguage: 'rust', executionMode: 'sync-epoch',
  } });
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
          `${SYNC_EPOCH_FLOW_ID}/epoch-0-migrate`,
          `${SYNC_EPOCH_FLOW_ID}/epoch-0-module-sync`,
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
        ...epochPlanSettings(await loadConfig(configPath)),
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
  it.each(['legacy', 'legacy-subset', 'old-nested', 'slot-open', 'slot-partial', 'slot-written', 'separate'])('recovers the authoritative WAL after actual %s writer interruption; preview writes nothing', { timeout: 20_000 }, async writer => {
    const fx = await setupCutoverFixture({ orderedSuffix: true });
    const scope = 'phase-4-epoch-1';
    const order = fx.initialPlan[1]!.taskIds;
    expect(order).toEqual(['Z', 'A', 'Q']);
    const active = await fx.targetChanges.begin(scope, { taskIds: order, executionScopePrefixes: [`${SYNC_EPOCH_FLOW_ID}/epoch-1-tasks`] });
    expect(active.taskIds).toEqual(['A', 'Q', 'Z']);
    const dir = join(fx.paths.stateDir, 'transaction-journal');
    const primary = join(dir, (await readdir(dir))[0]!);
    await writeFile(join(fx.targetDir, 'prepared.rs'), 'not accepted');
    const tree = await fx.targetChanges.captureSnapshotTree();
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const [writer, path, tree, target, state, scope, order] = process.argv.slice(1);
      const active = JSON.parse(await fs.readFile(path, 'utf8'));
      const ids = JSON.parse(order).filter(id => writer !== 'legacy-subset' || id !== 'Q');
      const { createHash } = await import('node:crypto');
      const key = createHash('sha256').update(JSON.stringify([active.scopeId, active.createdAt, active.baselineTree])).digest('hex');
      const oldInnerDest = state + '/transaction-journal-staging/' + key + '-accepted.prepared';
      const rename = fs.rename.bind(fs);
      fs.rename = async (a, b) => {
        if (!writer.startsWith('slot-') && b === (writer === 'old-nested' ? oldInnerDest : path)) process.exit(79);
        return rename(a, b);
      };
      const open = fs.open.bind(fs);
      fs.open = async (p, ...args) => {
        const fd = await open(p, ...args);
        if (!String(p).endsWith('.prepared') || !writer.startsWith('slot-')) return fd;
        if (writer === 'slot-open') process.exit(79);
        const write = fd.writeFile.bind(fd);
        fd.writeFile = async (data, ...rest) => {
          await write(writer === 'slot-partial' ? data.slice(0, 55) : data, ...rest);
          process.exit(79); // before fsync/close/rename of the real production file
        };
        return fd;
      };
      syncBuiltinESMExports();
      if (writer.startsWith('legacy') || writer === 'old-nested') {
        const { writeJson } = await import('./src/util/fs.ts');
        await writeJson(writer === 'old-nested' ? oldInnerDest : path, { ...active, taskIds: ids, status: 'accepted', candidateTree: tree, changedPaths: ['prepared.rs'],
          publication: { required: false, commitMessage: '', allowEmpty: false } });
      } else {
        const { TargetChangeSetManager } = await import('./src/core/target-change-set.ts');
        await new TargetChangeSetManager(target, state, console).accept(scope, { validatedTaskIds: ids });
      }
    `, writer, primary, tree, fx.targetDir, fx.paths.stateDir, scope, JSON.stringify(order)], { encoding: 'utf8' });
    expect(child.status, child.stderr).toBe(79);
    expect((await readdir(dir)).filter(name => name.startsWith('.tmp-'))).toHaveLength(writer.startsWith('legacy') ? 1 : 0);
    const stageDir = join(fx.paths.stateDir, 'transaction-journal-staging');
    if (writer === 'old-nested') expect(await readdir(stageDir)).toEqual([expect.stringMatching(/^\.tmp-/)]);
    if (writer.startsWith('slot-')) {
      const stages = await readdir(stageDir);
      expect(stages).toEqual([expect.stringMatching(/-accepted-.*\.prepared$/)]);
      const bytes = await readFile(join(stageDir, stages[0]!), 'utf8');
      if (writer === 'slot-open') expect(bytes).toBe('');
      if (writer === 'slot-partial') expect(() => JSON.parse(bytes)).toThrow();
      if (writer === 'slot-written') expect(JSON.parse(bytes)).toMatchObject({ status: 'accepted', taskIds: order });
    }
    const before = await image(fx.paths.stateDir);
    const rt = new MigrationRuntime();
    await rt.initialize({ configPath: fx.configPath, stateOnly: true, silentConsole: true });
    expect((await rt.previewEpochCutover()).blockingReasons.join()).toContain(`${scope} (active)`);
    expect(await image(fx.paths.stateDir)).toEqual(before);
    if (writer === 'legacy') {
      const staged = join(dir, (await readdir(dir)).find(name => name.startsWith('.tmp-'))!);
      const original = await readFile(staged, 'utf8');
      for (const mismatch of [{ scopeId: 'foreign-scope' }, { taskIds: ['Z', 'Z'] }, { taskIds: ['Z', 'foreign'] }, { gitFingerprint: { isGitRepo: false } }]) {
        await writeFile(staged, JSON.stringify({ ...JSON.parse(original), ...mismatch }));
        const foreign = await image(fx.paths.stateDir);
        expect((await rt.previewEpochCutover()).blockingReasons.join()).toContain('Unrecognized legacy journal staging image');
        await expect(rt.applyEpochCutover()).rejects.toThrow(UnsafeEpochCutoverError);
        expect(await image(fx.paths.stateDir)).toEqual(foreign);
      }
      await writeFile(staged, original);
    }
    await rt.initialize({ configPath: fx.configPath, resume: 'epoch', stopAtEpochBoundary: true, silentConsole: true });
    expect((await rt.run()).status).toBe('paused-at-boundary');
    expect(await fx.targetChanges.inspectPending()).toBeUndefined();
    expect(await fx.targetChanges.matchesSnapshotTree(fx.verifiedTreeOid)).toBe(true);
    expect((await fx.checkpoint.peek())?.completedTasks).toEqual(['t0']);
    expect((await rt.previewEpochCutover()).safe).toBe(true);
    expect((await rt.applyEpochCutover()).applied).toBe(true);
  });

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
    const env = await setupFlowTest(createMockLauncher());
    try {
      await fx.checkpoint.load('cutover-test', { readOnly: true });
      const context = { ...env.ctx, projectRoot: fx.root, paths: fx.paths, checkpoint: fx.checkpoint,
        targetChanges: fx.targetChanges, config: await loadConfig(fx.configPath) };
      const flow = await buildPhase4Subflow({ ...env.flowCtx, context });
      const ids = flow.nodes.map(n => n.id);
      expect(ids).toContain('epoch-0-test-convergence'); // old test cadence 1, new cadence 2
      expect(ids).not.toContain('epoch-0-task-t0-integrate'); // prior scheduler was staged
      expect(ids).toContain('epoch-1-task-t1-integrate');
      expect(computePhase4RunnerOptions(context).concurrentNodes).toBe(true);
    } finally { await env.cleanup(); }
  });

  it('does not write files, index or shadow objects on a blocked preview, or initialize a missing shadow store', async () => {
    const fx = await setupCutoverFixture({});
    await writeFile(join(fx.targetDir, 'operator-only'), 'not previously hashed');
    const rt = new MigrationRuntime();
    const before = await image(fx.paths.root);
    const targetBefore = await image(fx.targetDir);
    await rt.initialize({ configPath: fx.configPath, stateOnly: true, silentConsole: true });
    expect((await rt.previewEpochCutover()).safe).toBe(false);
    expect(await image(fx.paths.root)).toEqual(before);
    expect(await image(fx.targetDir)).toEqual(targetBefore);
    await rm(join(fx.paths.stateDir, 'shadow-git'), { recursive: true });
    const missing = await image(fx.paths.root);
    expect((await rt.previewEpochCutover()).blockingReasons.join()).toContain('missing or corrupt');
    expect(await image(fx.paths.root)).toEqual(missing);
  });

  it.each(['cache-only', 'index-only', 'intent-to-add', 'assume-unchanged', 'legacy-raw'] as const)(
    'uses read-only logical staging at a released boundary; handles %s', async kind => {
      const fx = await setupCutoverFixture({});
      const git = (...args: string[]) => execFileSync('git', args, { cwd: fx.targetDir });
      const reencode = async () => git('update-index', '--index-version', (await readFile(join(fx.targetDir, '.git/index'))).readUInt32BE(4) === 4 ? '2' : '4');
      if (kind === 'legacy-raw') {
        const state = fx.checkpoint.getState();
        delete state.verifiedEpochAnchor!.gitFingerprint!.indexEntriesV1;
        await fx.checkpoint.save(state);
      }
      if (kind === 'index-only') git('rm', '--cached', 'src/t0.rs');
      else if (kind === 'intent-to-add') {
        await writeFile(join(fx.targetDir, 'operator'), '');
        git('add', '-N', 'operator');
      } else if (kind === 'assume-unchanged') git('update-index', '--assume-unchanged', 'src/t0.rs');
      else await reencode();
      const now = await fx.targetChanges.captureGitMetadataFingerprint({ logicalIndex: true });
      expect(now.indexSha256).not.toBe(fx.verifiedGitFp.indexSha256);
      expect(now.indexEntriesV1 === fx.verifiedGitFp.indexEntriesV1).toBe(kind === 'cache-only' || kind === 'legacy-raw');
      const rt = new MigrationRuntime();
      await rt.initialize({ configPath: fx.configPath, stateOnly: true, silentConsole: true });
      const target = await image(fx.targetDir), state = await image(fx.paths.root);
      const preview = await rt.previewEpochCutover();
      expect(preview.safe).toBe(kind === 'cache-only');
      expect(await image(fx.targetDir)).toEqual(target);
      expect(await image(fx.paths.root)).toEqual(state);
      if (kind === 'cache-only') {
        expect((await rt.applyEpochCutover()).applied).toBe(true);
        await fx.targetChanges.begin('active-control');
        await reencode();
        await expect(fx.targetChanges.recoverPending()).rejects.toThrow(/Git index was modified/);
        expect((await fx.targetChanges.inspectPending())?.status).toBe('active');
      } else {
        if (kind === 'legacy-raw') expect(preview.blockingReasons.join()).toMatch(/Legacy raw Git index/);
        await expect(rt.applyEpochCutover()).rejects.toThrow(UnsafeEpochCutoverError);
        await rt.initialize({ configPath: fx.configPath, resume: 'epoch', stopAtEpochBoundary: true, silentConsole: true });
        await expect(rt.run()).rejects.toThrow(/Git index|released epoch boundary/);
        expect(await image(fx.targetDir)).toEqual(target);
      }
    });

  it('does not resume a frozen plan with a different waiver policy or managed file scope', async () => {
    const fx = await setupCutoverFixture({});
    const config = await loadConfig(fx.configPath);
    const state = fx.checkpoint.getState();
    state.frozenEpochPlanMetadata!.semanticSettings = epochPlanSettings(config);
    expect(() => assertFrozenExecutionSettings({ ...config, policy: MigrationPolicySchema.parse({}) }, state)).not.toThrow();
    expect(() => assertFrozenExecutionSettings({ ...config, policy: MigrationPolicySchema.parse({ waivers: 'disallow' }) }, state)).toThrow(/validationFingerprint/);
    expect(() => assertFrozenExecutionSettings({ ...config, languages: { rust: { excludedDirs: ['artifacts'] } } }, state)).toThrow(/validationFingerprint/);
  });

  it('tolerates legacy stubVerifierRegistrationsV1 and stubVerifierFingerprintV1 in already-persisted checkpoints', async () => {
    const fx = await setupCutoverFixture({});
    const config = structuredClone(await loadConfig(fx.configPath));
    const st = fx.checkpoint.getState();
    const meta = st.frozenEpochPlanMetadata!;
    const legacyStubDigest = createHash('sha256').update(JSON.stringify(['aamf-stub-verifiers-v1', []])).digest('hex');
    meta.semanticSettings = {
      ...epochPlanSettings(config),
      ...({ stubVerifierFingerprintV1: legacyStubDigest } as Record<string, unknown>),
    };
    meta.stubVerifierRegistrationsV1 = {};
    await fx.checkpoint.save(st);

    expect(() => assertFrozenExecutionSettings(config, st)).not.toThrow();

    const rt = new MigrationRuntime();
    await writeFile(fx.configPath, JSON.stringify(config));
    await rt.initialize({ configPath: fx.configPath, stateOnly: true, silentConsole: true });
    expect((await rt.previewEpochCutover()).safe).toBe(true);
    expect((await rt.applyEpochCutover()).applied).toBe(true);
    const joined = (await fx.checkpoint.inspectPrimary())!;
    expect(joined.frozenEpochPlanMetadata?.stubVerifierRegistrationsV1).toBeUndefined();
    expect(joined.frozenEpochPlanMetadata?.prefixSettings?.[0]).toEqual(meta.semanticSettings);
  });

  it.each(['anchor fingerprint', 'metadata fingerprint', 'target identity', 'branch', 'HEAD', 'missing commit proof'])(
    'cannot rebind an invalid %s even when target bytes have not changed', async kind => {
      const fx = await setupCutoverFixture({});
      const s = fx.checkpoint.getState();
      if (kind === 'anchor fingerprint') s.verifiedEpochAnchor!.planFingerprint = '0'.repeat(64);
      if (kind === 'metadata fingerprint') s.frozenEpochPlanMetadata!.planFingerprint = '1'.repeat(64);
      if (kind === 'target identity') s.migrationIdentity!.targetOutputPath = fx.root;
      if (kind === 'branch') execFileSync('git', ['switch', '-q', '-c', 'operator'], { cwd: fx.targetDir });
      if (kind === 'HEAD') execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'operator'], { cwd: fx.targetDir });
      if (kind === 'missing commit proof') s.subflowCheckpoints!['phase-4']!.snapshot.completedExecutionIds.pop();
      await fx.checkpoint.save(s);
      const before = await image(fx.paths.stateDir);
      const rt = new MigrationRuntime();
      await rt.initialize({ configPath: fx.configPath, stateOnly: true, silentConsole: true });
      expect((await rt.previewEpochCutover()).safe).toBe(false);
      await expect(rt.applyEpochCutover()).rejects.toThrow(UnsafeEpochCutoverError);
      expect(await image(fx.paths.stateDir)).toEqual(before);
    });

  it('blocks unknown journal state and refuses programmatic dry-run apply before lock or checkpoint writes', async () => {
    const fx = await setupCutoverFixture({});
    const rt = new MigrationRuntime();
    await rt.initialize({ configPath: fx.configPath, dryRun: true, stateOnly: true, silentConsole: true });
    const before = await image(fx.paths.stateDir);
    await expect(rt.applyEpochCutover()).rejects.toThrow(/dry-run/);
    expect(await image(fx.paths.stateDir)).toEqual(before);
    const dir = join(fx.paths.stateDir, 'transaction-journal');
    await writeFile(dir, 'not a directory');
    expect((await rt.previewEpochCutover()).blockingReasons.join()).toContain('Cannot inspect transaction journal');
    await rm(dir);
    await symlink(join(fx.root, 'missing-journal-target'), dir);
    expect((await rt.previewEpochCutover()).blockingReasons.join()).toContain('Invalid transaction journal directory');
    await rm(dir);
    await mkdir(dir);
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await chmod(dir, 0);
      try { expect((await rt.previewEpochCutover()).blockingReasons.join()).toContain('Cannot inspect transaction journal'); }
      finally { await chmod(dir, 0o700); }
    }
    await writeFile(join(dir, 'bad.json'), '{');
    const malformed = await image(fx.paths.stateDir);
    expect((await rt.previewEpochCutover()).safe).toBe(false);
    expect(await image(fx.paths.stateDir)).toEqual(malformed);
  });

  it('CLI recovers an active post-task WAL, rewinds and releases both locks without consuming the suffix', { timeout: 30_000 }, async () => {
    const fx = await setupCutoverFixture({});
    await fx.checkpoint.initializeOpenEpoch({ epochIndex: 1, planFingerprint: fx.initialFp,
      epochBaselineTreeOid: fx.verifiedTreeOid, gitFingerprint: fx.verifiedGitFp });
    await writeFile(join(fx.targetDir, 'src/t1.rs'), 'provisional');
    await fx.checkpoint.recordIntegratedReceipt({
      receiptId: 'phase-4-epoch-1-batch-0', epochIndex: 1, kind: 'batch', planFingerprint: fx.initialFp,
      baseTreeOid: fx.verifiedTreeOid, integratedTreeOid: await fx.targetChanges.captureSnapshotTree(), changedPaths: ['src/t1.rs'],
      taskIds: ['t1'], executionRefs: [], recordedAt: new Date().toISOString(),
    });
    await fx.targetChanges.begin('phase-4-epoch-1', { taskIds: ['t1'], executionScopePrefixes: [`${SYNC_EPOCH_FLOW_ID}/epoch-1-tasks`] });
    const cli = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args, '-c', fx.configPath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    cli('migrate', '--resume=epoch', '--stop-at-boundary');
    expect(await fx.targetChanges.matchesSnapshotTree(fx.verifiedTreeOid)).toBe(true);
    expect(await fx.targetChanges.inspectPending()).toBeUndefined();
    expect((await fx.checkpoint.peek())?.completedTasks).toEqual(['t0']);
    const report = JSON.parse(cli('cutover-epochs', '--json')) as { safe: boolean; cutoverFromEpoch: number };
    expect(report).toMatchObject({ safe: true, cutoverFromEpoch: 1 });
    expect(JSON.parse(cli('cutover-epochs', '--json', '--apply'))).toMatchObject({ applied: true });
  });

  it('upgrades v1 staged metadata validationFingerprint via confirmLegacyEpochSettings', async () => {
    const fx = await setupCutoverFixture({ newScheduler: 'staged', newLevelsPerSync: 1 });
    const config = structuredClone(await loadConfig(fx.configPath));
    const currentSettings = epochPlanSettings(config);
    const v1ValidationFingerprint = createHash('sha256')
      .update(JSON.stringify([
        config.target.formatCommand,
        config.target.buildCommand,
        config.target.lintCommand,
        config.target.testCommand,
        config.target.unitBuildCommand,
        config.target.unitTestCommand,
        [],
      ]))
      .digest('hex');
    expect(v1ValidationFingerprint).not.toBe(currentSettings.validationFingerprint);

    const state = fx.checkpoint.getState();
    state.frozenEpochPlanMetadata = {
      version: 1,
      planFingerprint: fx.initialFp,
      semanticSettings: { ...currentSettings, validationFingerprint: v1ValidationFingerprint },
      updatedAt: new Date().toISOString(),
    };

    expect(() => assertFrozenExecutionSettings(config, state)).toThrow(/validationFingerprint/);
    confirmLegacyEpochSettings(config, state);
    expect(state.frozenEpochPlanMetadata?.semanticSettings).toEqual(currentSettings);
    expect(() => assertFrozenExecutionSettings(config, state)).not.toThrow();
    expect(() => confirmLegacyEpochSettings(config, state)).toThrow(/No legacy epoch settings to confirm/);
  });

  it('requires explicit confirmation of missing legacy settings using the original configuration', async () => {
    const fx = await setupCutoverFixture({});
    const s = fx.checkpoint.getState();
    delete s.frozenEpochPlanMetadata;
    await fx.checkpoint.save(s);
    const rt = new MigrationRuntime();
    await rt.initialize({ configPath: fx.configPath, stateOnly: true, silentConsole: true });
    expect((await rt.previewEpochCutover()).blockingReasons.join()).toContain('--confirm-legacy-settings');
    const original = JSON.parse(await readFile(fx.configPath, 'utf8')) as { pipeline: { migration: { epochs: Record<string, unknown> } } };
    Object.assign(original.pipeline.migration.epochs, { scheduler: 'staged', levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false });
    const oldConfig = join(fx.root, 'original.json');
    await writeFile(oldConfig, JSON.stringify(original));
    const adoption = new MigrationRuntime();
    await adoption.initialize({ configPath: oldConfig, resume: 'epoch', stopAtEpochBoundary: true, confirmLegacySettings: true, silentConsole: true });
    expect((await adoption.run()).status).toBe('paused-at-boundary');
    expect((await fx.checkpoint.peek())?.frozenEpochPlanMetadata?.semanticSettings).toMatchObject({ scheduler: 'staged', testEveryNEpochs: 1 });
    expect((await rt.previewEpochCutover()).safe).toBe(true);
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

  it('preserves legacy history and refuses to synthesize a verified target boundary from files or Cadre IDs', async () => {
    const fx = await setupCutoverFixture({ newScheduler: 'ready-dag', newLevelsPerSync: 3, legacy: true });
    // Put an untracked file on disk matching t1.rs — cutover MUST NOT infer t1 is completed!
    await writeFile(join(fx.targetDir, 'src', 't1.rs'), '// untracked file on disk\n', 'utf8');

    const rt = new MigrationRuntime();
    await rt.initialize({ configPath: fx.configPath, stateOnly: true, silentConsole: true });
    const preview = await rt.previewEpochCutover();
    expect(preview.legacyCheckpoint).toBe(true);
    expect(preview.safe).toBe(false);
    expect(preview.cutoverFromEpoch).toBe(1);
    expect(preview.preservedPrefix).toEqual([{ index: 0, levels: [0], taskIds: ['t0'] }]);
    expect(preview.after.suffixTasks).toBe(4); // t1 is STILL in suffix, NOT inferred completed!

    await expect(rt.applyEpochCutover()).rejects.toThrow(/No verified target/);
    const updated = (await fx.checkpoint.peek())!;
    expect(updated.completedTasks).toEqual(['t0']);
    expect(updated.frozenEpochPlan![1]!.taskIds).toContain('t1');
  });

  it('preserves exact validationFingerprint when target.unitLintCommand is absent and updates it when set', async () => {
    const { createHash } = await import('node:crypto');
    const { MigrationConfigSchema } = await import('../../src/config/schema.js');
    const { epochPlanSettings } = await import('../../src/core/epoch-plan-settings.js');

    const baseConfig = MigrationConfigSchema.parse({
      projectName: 'fp-compat-test',
      source: { path: '/src', language: 'c' },
      target: {
        language: 'rust',
        outputPath: '/dst',
        buildCommand: 'cargo build --workspace',
        lintCommand: 'cargo clippy --workspace -- -D warnings',
        testCommand: 'cargo test --workspace',
        unitBuildCommand: 'cargo build -p {unit}',
        unitTestCommand: 'cargo test -p {unit}',
      },
    });
    const baseSettings = epochPlanSettings(baseConfig);
    const expectedLegacyCommandFp = createHash('sha256')
      .update(JSON.stringify([
        undefined,
        'cargo build --workspace',
        'cargo clippy --workspace -- -D warnings',
        'cargo test --workspace',
        'cargo build -p {unit}',
        'cargo test -p {unit}',
        [],
      ]))
      .digest('hex');
    const expectedEmptyStubDigest = createHash('sha256')
      .update(JSON.stringify(['aamf-stub-verifiers-v1', []]))
      .digest('hex');
    const expectedValidationFp = createHash('sha256')
      .update(JSON.stringify([
        'aamf-epoch-validation-v2',
        expectedLegacyCommandFp,
        expectedEmptyStubDigest,
      ]))
      .digest('hex');
    expect(baseSettings.validationFingerprint).toBe(expectedValidationFp);

    const withUnitLint = MigrationConfigSchema.parse({
      ...baseConfig,
      target: {
        ...baseConfig.target,
        unitLintCommand: 'cargo clippy -p {unit} -- -D warnings',
      },
    });
    expect(epochPlanSettings(withUnitLint).validationFingerprint).not.toBe(baseSettings.validationFingerprint);
  });
});
