import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, lstat, mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { MigrationRuntime } from '../../src/core/runtime.js';
import { loadConfig } from '../../src/config/loader.js';
import { MigrationPolicySchema } from '../../src/config/schema.js';
import { assertFrozenExecutionSettings, epochPlanSettings, stubVerifierRegistrations } from '../../src/core/epoch-plan-settings.js';
import {
  CheckpointManager,
  computeEpochPlanFingerprint,
  type FrozenEpochPlanEntry,
} from '../../src/core/checkpoint.js';
import { NativeGitRun } from '../../src/core/native-git-run.js';
import { nativeTaskGraphDigest } from '../../src/core/git-task-candidate.js';
import { topologicalSort } from '../../src/execution/task-graph.js';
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
  const dir = await realpath(await mkdtemp(join(base, `${label}-`)));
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
  newLevelsPerSync?: number;
  orderedSuffix?: boolean;
} = {}) {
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
        autoInit: true,
        authorName: 'AAMF Test',
        authorEmail: 'test@aamf.local',
      },
    },
    pipeline: {
      migration: {
        epochs: {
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
  const nativeGit = await NativeGitRun.open({
    targetRoot: targetDir,
    stateDir: paths.stateDir,
    projectName: 'cutover-test',
    authorName: 'AAMF Test',
    authorEmail: 'test@aamf.local',
    autoInit: true,
  }, false);
  const targetChanges = new TargetChangeSetManager(nativeGit.controlDir, paths.stateDir, logger, undefined, nativeGit);
  const initialVerified = await nativeGit.verified();
  await targetChanges.materializeTreeToDirectory(initialVerified.tree, nativeGit.controlDir, initialVerified.commit);

  const initialPlan: FrozenEpochPlanEntry[] = options.orderedSuffix ? [
    { index: 0, levels: [0], taskIds: ['t0'] }, { index: 1, levels: [1, 2], taskIds: ['Z', 'A', 'Q'] },
  ] : [
    { index: 0, levels: [0], taskIds: ['t0'] },
    { index: 1, levels: [1], taskIds: ['t1'] },
    { index: 2, levels: [2], taskIds: ['t2', 't4'] },
    { index: 3, levels: [3], taskIds: ['t3'] },
  ];
  const initialFp = computeEpochPlanFingerprint(initialPlan);
  await nativeGit.bindTaskGraph(nativeTaskGraphDigest(undefined, topologicalSort(tasks), []));

  // Seal epoch 0 natively on verifiedRef so reconcileGitRun + cutover see real verified history.
  const epoch0Tip = await nativeGit.beginEpoch(0, initialFp);
  const task0Entry = {
    version: 2 as const,
    scopeId: 'phase-4-epoch-0-task-t0',
    createdAt: '2026-01-01T00:00:30.000Z',
    status: 'accepted' as const,
    baselineTree: epoch0Tip.tree,
    candidateTree: epoch0Tip.tree,
    changedPaths: [],
    taskIds: ['t0'],
    gitFingerprint: { isGitRepo: true as const, headFile: nativeGit.verifiedRef, headSha: epoch0Tip.verifiedCommit },
    provisional: {
      kind: 'task' as const,
      epochIndex: 0,
      planFingerprint: initialFp,
      intendedTree: epoch0Tip.tree,
      executionRefs: [{
        executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-0-task-t0-integrate`,
        flowId: SYNC_EPOCH_FLOW_ID,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      }],
    },
  };
  await nativeGit.integrate(epoch0Tip, task0Entry);
  const epoch0SealEntry = {
    version: 2 as const,
    scopeId: 'phase-4-epoch-0',
    createdAt: '2026-01-01T00:01:00.000Z',
    status: 'accepted' as const,
    baselineTree: epoch0Tip.tree,
    candidateTree: epoch0Tip.tree,
    changedPaths: [],
    taskIds: ['t0'],
    gitFingerprint: { isGitRepo: true as const, headFile: nativeGit.verifiedRef, headSha: epoch0Tip.verifiedCommit },
    publication: { required: true, commitMessage: 'aamf: epoch 0 — 1 task(s) [t0]', allowEmpty: false },
    epochSeal: {
      epochIndex: 0,
      planFingerprint: initialFp,
      integratedTreeOid: epoch0Tip.tree,
      candidateTreeOid: epoch0Tip.tree,
      receipts: [{ taskId: 't0', receiptId: 'phase-4-epoch-0-task-t0' }],
      reverifiedTaskIds: [],
    },
  };
  const epoch0Commit = await nativeGit.publishVerified(epoch0SealEntry);
  await nativeGit.attachWorktree(nativeGit.controlDir, epoch0Tip.tree, epoch0Commit);
  const verifiedTreeOid = epoch0Tip.tree;
  const verifiedGitFp = await targetChanges.captureGitMetadataFingerprint();

  await checkpoint.load('cutover-test', {
    fresh: true,
    expectedIdentity: {
      sourcePath: sourceDir,
      targetOutputPath: targetDir,
      targetLanguage: 'rust',
      executionMode: 'sync-epoch',
      gitRunId: nativeGit.runId,
    },
  });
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
          `${SYNC_EPOCH_FLOW_ID}/epoch-0-task-t0-integrate`,
          `${SYNC_EPOCH_FLOW_ID}/epoch-0-commit`,
        ],
        outputs: { 'epoch-0-commit': 'ok' },
        executionOutputs: { [`${SYNC_EPOCH_FLOW_ID}/epoch-0-commit`]: 'ok' },
      },
    },
  };
  st.frozenEpochPlanMetadata = {
    version: 1,
    planFingerprint: initialFp,
    stubVerifierRegistrationsV1: {},
    semanticSettings: {
      ...epochPlanSettings(await loadConfig(configPath)),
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
    publishedCommitSha: epoch0Commit,
    recordedAt: '2026-01-01T00:01:00.000Z',
  });

  return { root, targetDir, controlDir: nativeGit.controlDir, configPath, paths, checkpoint, nativeGit, targetChanges, initialPlan, initialFp, verifiedTreeOid, verifiedGitFp };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Phase 4 explicit safe suffix epoch cutover', () => {
  it.each(['slot-open', 'slot-partial', 'slot-written', 'separate'])('recovers the authoritative WAL after actual %s writer interruption; preview writes nothing', { timeout: 20_000 }, async writer => {
    const fx = await setupCutoverFixture({ orderedSuffix: true });
    const scope = 'phase-4-epoch-1';
    const order = fx.initialPlan[1]!.taskIds;
    expect(order).toEqual(['Z', 'A', 'Q']);
    const active = await fx.targetChanges.begin(scope, { taskIds: order, executionScopePrefixes: [`${SYNC_EPOCH_FLOW_ID}/epoch-1-tasks`] });
    expect(active.taskIds).toEqual(['A', 'Q', 'Z']);
    const dir = join(fx.paths.stateDir, 'transaction-journal');
    const primary = join(dir, (await readdir(dir))[0]!);
    await writeFile(join(fx.controlDir, 'prepared.rs'), 'not accepted');
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const [writer, path, targetRepo, state, scope, order] = process.argv.slice(1);
      const ids = JSON.parse(order);
      const rename = fs.rename.bind(fs);
      fs.rename = async (a, b) => {
        if (!writer.startsWith('slot-') && b === path) process.exit(79);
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
          process.exit(79);
        };
        return fd;
      };
      syncBuiltinESMExports();
      const { NativeGitRun } = await import('./src/core/native-git-run.ts');
      const { TargetChangeSetManager } = await import('./src/core/target-change-set.ts');
      const native = await NativeGitRun.inspect({ targetRoot: targetRepo, stateDir: state, projectName: 'cutover-test', authorName: 'AAMF Test', authorEmail: 'test@aamf.local', autoInit: true });
      await new TargetChangeSetManager(native.controlDir, state, console, undefined, native).accept(scope, { validatedTaskIds: ids });
    `, writer, primary, fx.targetDir, fx.paths.stateDir, scope, JSON.stringify(order)], { encoding: 'utf8' });
    expect(child.status, child.stderr).toBe(79);
    const stageDir = join(fx.paths.stateDir, 'transaction-journal-staging');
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

    await rt.initialize({ configPath: fx.configPath, resume: 'epoch', stopAtEpochBoundary: true, silentConsole: true });
    expect((await rt.run()).status).toBe('paused-at-boundary');
    expect(await fx.targetChanges.inspectPending()).toBeUndefined();
    expect(await fx.targetChanges.matchesSnapshotTree(fx.verifiedTreeOid)).toBe(true);
    expect((await fx.checkpoint.peek())?.completedTasks).toEqual(['t0']);
    expect((await rt.previewEpochCutover()).safe).toBe(true);
    expect((await rt.applyEpochCutover()).applied).toBe(true);
  });

  it('preview is strictly read-only, compares same suffix data, and explicit apply atomically replaces ONLY untouched suffix', async () => {
    const fx = await setupCutoverFixture({ newLevelsPerSync: 3 });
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
    expect(preview.before.suffixEpochs).toBe(3);
    expect(preview.after.suffixEpochs).toBe(1);
    expect(preview.before.suffixStages).toBe(3);
    expect(preview.after.suffixStages).toBe(1);
    expect(formatEpochCutoverReport(preview)).toContain('PREVIEW (read-only)');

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
      expect(ids).toContain('epoch-0-test-convergence');
      expect(ids).toContain('epoch-1-task-t1-integrate');
      expect(computePhase4RunnerOptions(context).concurrentNodes).toBe(true);
    } finally { await env.cleanup(); }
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

  it('changes verifier registrations only for untouched tasks, preserving historical contract evidence', async () => {
    const fx = await setupCutoverFixture({});
    const config = structuredClone(await loadConfig(fx.configPath));
    const prior = { program: 'prior.mjs', sha256: '1'.repeat(64) }, next = { program: 'next.mjs', sha256: '2'.repeat(64) };
    config.oracle = { stubContractWitnesses: { t0: prior, t1: prior } };
    const st = fx.checkpoint.getState(), meta = st.frozenEpochPlanMetadata!;
    meta.semanticSettings = epochPlanSettings(config);
    meta.stubVerifierRegistrationsV1 = stubVerifierRegistrations(config);
    const historical = { taskId: 't0', originTreeOid: fx.verifiedTreeOid, witness: { sha256: prior.sha256, modules: { 'src/t0.rs': { f: 'fn()' } } } };
    st.verifiedEpochAnchor!.stubContracts = { t0: historical };
    await fx.checkpoint.save(st);
    const rt = new MigrationRuntime();
    const preview = async () => {
      await writeFile(fx.configPath, JSON.stringify(config));
      await rt.initialize({ configPath: fx.configPath, stateOnly: true, silentConsole: true });
      return rt.previewEpochCutover();
    };
    for (const changedPrefix of [undefined, next]) {
      config.oracle.stubContractWitnesses = { ...(changedPrefix ? { t0: changedPrefix } : {}), t1: next };
      expect((await preview()).blockingReasons.join()).toMatch(/t0 outside the untouched suffix/);
      await expect(rt.applyEpochCutover()).rejects.toThrow(UnsafeEpochCutoverError);
    }
    config.oracle.stubContractWitnesses = { t1: next, t0: prior };
    expect((await preview()).safe).toBe(true);
    expect((await rt.applyEpochCutover()).applied).toBe(true);
    const joined = (await fx.checkpoint.inspectPrimary())!;
    expect(joined.frozenEpochPlanMetadata?.stubVerifierRegistrationsV1).toEqual({ t0: prior.sha256, t1: next.sha256 });
    expect(joined.frozenEpochPlanMetadata?.prefixSettings?.[0]).toEqual(meta.semanticSettings);
    expect(joined.verifiedEpochAnchor?.stubContracts?.t0).toEqual(historical);
    delete joined.verifiedEpochAnchor!.stubContracts!.t0!.witness;
    await fx.checkpoint.save(joined);
    expect((await rt.previewEpochCutover()).blockingReasons.join()).toMatch(/Recorded verifier for t0 differs from its historical contract/);
    await expect(rt.applyEpochCutover()).rejects.toThrow(UnsafeEpochCutoverError);
  });

  it.each(['anchor fingerprint', 'metadata fingerprint', 'target identity', 'missing commit proof'])(
    'cannot rebind an invalid %s even when target bytes have not changed', async kind => {
      const fx = await setupCutoverFixture({});
      const s = fx.checkpoint.getState();
      if (kind === 'anchor fingerprint') s.verifiedEpochAnchor!.planFingerprint = '0'.repeat(64);
      if (kind === 'metadata fingerprint') s.frozenEpochPlanMetadata!.planFingerprint = '1'.repeat(64);
      if (kind === 'target identity') s.migrationIdentity!.targetOutputPath = fx.root;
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
    const tip = await fx.nativeGit.beginEpoch(1, fx.initialFp);
    await fx.checkpoint.initializeOpenEpoch({
      epochIndex: 1,
      planFingerprint: fx.initialFp,
      epochBaselineTreeOid: fx.verifiedTreeOid,
      gitFingerprint: fx.verifiedGitFp,
      gitGeneration: tip.generation,
      gitIntegratedCommit: tip.commit,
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

  it('refuses unsafe cutover mid-epoch or with pending journals and provides actionable remediation', async () => {
    const fx = await setupCutoverFixture({ newLevelsPerSync: 3 });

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

    await fx.checkpoint.clearOpenEpochRecovery();
    await fx.targetChanges.begin('phase-4-epoch-1', { taskIds: ['t1'] });

    const journalPreview = await rt.previewEpochCutover();
    expect(journalPreview.safe).toBe(false);
    expect(journalPreview.blockingReasons.some(r => r.includes('Pending target transaction journal'))).toBe(true);
    await expect(rt.applyEpochCutover()).rejects.toThrow(UnsafeEpochCutoverError);

    await fx.targetChanges.rollback('phase-4-epoch-1');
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
    const expectedValidationFp = createHash('sha256')
      .update(JSON.stringify([
        'aamf-epoch-validation-v2',
        expectedLegacyCommandFp,
        baseSettings.stubVerifierFingerprintV1,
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
