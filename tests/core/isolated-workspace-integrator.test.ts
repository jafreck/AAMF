import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CheckpointManager,
  computeEpochPlanFingerprint,
  type FrozenEpochPlanEntry,
} from '../../src/core/checkpoint.js';
import { TargetChangeSetManager } from '../../src/core/target-change-set.js';
import { NativeGitRun } from '../../src/core/native-git-run.js';
import { replayGitEpoch } from '../../src/core/native-epoch-recovery.js';
import { reusableCandidateTree } from '../../src/core/git-task-candidate.js';
import { IsolatedWorkspaceManager } from '../../src/core/isolated-workspace.js';
import { SingleWriterIntegrator, checkpointProvisionalAcceptance, type IntegrationCandidate } from '../../src/core/single-writer-integrator.js';
import { EpochContractScope } from '../../src/core/epoch-history.js';
import fs from 'node:fs/promises';
import {
  WorkspaceIsolationError,
  assertBackendIsolationEnforceable,
  buildMacOsSandboxProfile,
  isMacOsSandboxAvailable,
} from '../../src/core/workspace-isolation.js';
import { FlowRunner } from '@cadre-dev/framework/flow';
import { MigrationConfigSchema } from '../../src/config/schema.js';
import { ScenarioPromptCatalog } from '../../src/agents/prompt-catalog.js';
import { AgentLauncher, toFrameworkInvocation } from '../../src/core/agent-launcher.js';
import { MigrationRuntime } from '../../src/core/runtime.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { SYNC_EPOCH_FLOW_ID } from '../../src/flow/steps/phase4-sync-epoch.js';
import { Logger } from '../../src/logging/logger.js';
import { fileExists } from '../../src/util/fs.js';

const tempDirs: string[] = [];

async function makeTempFixture(label: string): Promise<string> {
  const base = join(process.cwd(), '.vitest-fixtures');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, `${label}-`));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): string {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'AAMF Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@aamf.local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '--no-verify', '-m', 'initial commit'], { cwd: dir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function getGitHeadAndIndex(dir: string): { head: string; staged: string } {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: dir, encoding: 'utf8' }).trim();
  return { head, staged };
}

async function setupFixture() {
  const root = await makeTempFixture('iso-ws');
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  const progressDir = buildRuntimePaths(root, 'iso-test').root;
  const stateDir = join(progressDir, 'state');
  const logDir = join(progressDir, 'logs');
  await mkdir(sourceDir, { recursive: true });
  await mkdir(join(targetDir, 'src'), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(logDir, { recursive: true });

  await writeFile(join(sourceDir, 'orig.c'), 'int orig(void) { return 42; }\n', 'utf8');
  await writeFile(join(targetDir, 'src', 'lib.rs'), '// base lib\n', 'utf8');
  const initialHead = initGitRepo(targetDir);

  const logger = new Logger({ logDir, level: 'error', console: false });
  const checkpoint = new CheckpointManager(progressDir, logger);
  await checkpoint.load('iso-test', { fresh: true });
  const plan: FrozenEpochPlanEntry[] = [
    { index: 0, levels: [0], taskIds: ['task-a', 'task-b', 'task-c'] },
  ];
  const planFp = computeEpochPlanFingerprint(plan);
  const st = checkpoint.getState();
  st.frozenEpochPlan = plan;
  await checkpoint.save(st);

  const targetChanges = new TargetChangeSetManager(targetDir, stateDir, logger);
  const baseTreeOid = await targetChanges.captureSnapshotTree();
  const baseGitFp = await targetChanges.captureGitMetadataFingerprint();
  await checkpoint.recordVerifiedEpochAnchor({
    epochIndex: -1,
    treeOid: baseTreeOid,
    gitFingerprint: baseGitFp,
    planFingerprint: planFp,
    recordedAt: new Date().toISOString(),
  });
  await checkpoint.initializeOpenEpoch({
    epochIndex: 0,
    planFingerprint: planFp,
    epochBaselineTreeOid: baseTreeOid,
    gitFingerprint: baseGitFp,
  });

  const workspaces = new IsolatedWorkspaceManager(targetChanges, stateDir, targetDir, sourceDir);
  const integrator = new SingleWriterIntegrator(targetDir, stateDir, targetChanges, checkpoint);

  return {
    root,
    sourceDir,
    targetDir,
    stateDir,
    checkpoint,
    targetChanges,
    workspaces,
    integrator,
    planFp,
    baseTreeOid,
    initialHead,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Isolated task workspaces & single-writer integration', () => {
  it('rejects a stale file/directory collision before composing a tree or releasing the task', async () => {
    const fx = await setupFixture();
    const early = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    const late = await fx.workspaces.createWorkspace('task-b', fx.baseTreeOid);
    await mkdir(join(early.targetDir, 'pkg'));
    await writeFile(join(early.targetDir, 'pkg/module'), 'first');
    await writeFile(join(late.targetDir, 'pkg'), 'second');
    const integrate = async (id: string, dir: typeof early, path: string) => fx.integrator.integrate({
      taskId: id, epochIndex: 0, planFingerprint: fx.planFp, baseTreeOid: fx.baseTreeOid, candidateTreeOid: await dir.captureTree(),
      executionRefs: [], ownership: { taskId: id, declaredTargetFiles: [path] }, revalidateCombinedTree: async () => ({ ok: true }),
    });
    expect((await integrate('task-a', early, 'pkg/module')).status).toBe('integrated');
    expect(await integrate('task-b', late, 'pkg')).toMatchObject({ status: 'conflict', conflictingPaths: ['pkg'] });
    expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['task-a']);
    expect(await readFile(join(fx.targetDir, 'pkg/module'), 'utf8')).toBe('first');
  });

  it('replays only a saved delta over disjoint work, never over a changed ownership preimage', async () => {
    const { targetDir, baseTreeOid, targetChanges } = await setupFixture();
    const task = { id: 'a', targetFiles: ['a.rs', 'src/lib.rs'] };
    await writeFile(join(targetDir, 'a.rs'), 'saved');
    const saved = { baseCommit: 'base', baseTree: baseTreeOid, tree: await targetChanges.captureSnapshotTree() };
    await rm(join(targetDir, 'a.rs'));
    await writeFile(join(targetDir, 'b.rs'), 'sibling');
    const other = await targetChanges.captureSnapshotTree();
    const composed = await reusableCandidateTree(targetChanges, targetDir, task, saved, other);
    expect((await targetChanges.diffTrees(other, composed!)).allChanged).toEqual(['a.rs']);
    expect((await targetChanges.diffTrees(saved.tree, composed!)).allChanged).toEqual(['b.rs']);
    await expect(reusableCandidateTree(targetChanges, targetDir, { ...task, targetFiles: ['other'] }, saved, other)).rejects.toThrow(/outside declared/);
    await writeFile(join(targetDir, 'src/lib.rs'), 'changed by sibling');
    expect(await reusableCandidateTree(targetChanges, targetDir, task, saved, await targetChanges.captureSnapshotTree())).toBeUndefined();
  });

  it('materializes private target from pinned shadow tree (no .git worktree) and rebases context + strips shared target KB', async () => {
    const fx = await setupFixture();
    const ws = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);

    // Private target has materialized files and NO .git directory
    expect(await readFile(join(ws.targetDir, 'src', 'lib.rs'), 'utf8')).toBe('// base lib\n');
    expect(await fileExists(join(ws.targetDir, '.git'))).toBe(false);

    // Rebase context JSON containing canonical target paths and read-only source paths
    const rawContextPath = join(fx.root, 'ctx-task-a.json');
    await writeFile(rawContextPath, JSON.stringify({
      agent: 'code-migrator',
      config: {
        source: { path: fx.sourceDir, language: 'c' },
        target: { language: 'rust', outputPath: fx.targetDir },
      },
      inputFiles: [
        join(fx.sourceDir, 'orig.c'),
        join(fx.targetDir, 'src', 'lib.rs'),
      ],
      outputPath: join(fx.targetDir, 'src', 'a.rs'),
      payload: {
        targetFiles: [join(fx.targetDir, 'src', 'a.rs')],
        nested: { hint: `Edit ${join(fx.targetDir, 'src', 'a.rs')} based on ${join(fx.sourceDir, 'orig.c')}` },
      },
    }), 'utf8');

    const { contextPath, outputPath } = await ws.rebaseContextFile(rawContextPath);
    expect(contextPath.startsWith(ws.artifactsDir)).toBe(true);
    expect(outputPath).toBe(join(ws.targetDir, 'src', 'a.rs'));

    const rebased = JSON.parse(await readFile(contextPath, 'utf8'));
    expect(rebased.config.target.outputPath).toBe(ws.targetDir);
    expect(rebased.config.source.path).toBe(fx.sourceDir);
    expect(rebased.inputFiles).toEqual([
      join(fx.sourceDir, 'orig.c'),
      join(ws.targetDir, 'src', 'lib.rs'),
    ]);
    expect(rebased.payload.targetFiles).toEqual([join(ws.targetDir, 'src', 'a.rs')]);
    expect(rebased.payload.nested.hint).toContain(join(ws.targetDir, 'src', 'a.rs'));
    expect(rebased.payload.nested.hint).toContain(join(fx.sourceDir, 'orig.c'));

    // Shared target MCP server is stripped while read-only source KB remains allowed
    const policy = ws.createIsolationPolicy({ requiresShellExecution: false, enforcementMode: 'tool-restricted-no-shell' });
    const fwInv = toFrameworkInvocation({
      agent: 'code-migrator',
      contextPath,
      outputPath,
      phase: 4,
      workItemId: 'task-a',
      extensions: {
        mcpConfig: { url: 'http://127.0.0.1:4001/mcp' },
        targetMcpConfig: { url: 'http://127.0.0.1:4002/mcp' },
        workingDirectory: ws.targetDir,
        isolation: policy,
      },
    });
    expect(fwInv.mcpServers).toEqual({ 'aamf-kb': { type: 'http', url: 'http://127.0.0.1:4001/mcp' } });

    await ws.cleanup();
    expect(await fileExists(ws.rootDir)).toBe(false);
  });

  it('fails closed on backends without enforceable isolation and enforces macOS sandbox-exec when available', async () => {
    const fx = await setupFixture();
    const ws = await fx.workspaces.createWorkspace('task-iso', fx.baseTreeOid);
    const policyShell = ws.createIsolationPolicy({ requiresShellExecution: true });

    // Claude backend without OS sandbox fails closed
    expect(() =>
      assertBackendIsolationEnforceable({
        backendName: 'claude',
        policy: policyShell,
        shellToolsEnabled: true,
      }),
    ).toThrow(WorkspaceIsolationError);

    // Copilot backend with shell tools and no OS sandbox fails closed
    expect(() =>
      assertBackendIsolationEnforceable({
        backendName: 'copilot',
        policy: policyShell,
        allowAllPathsEnabled: false,
        shellToolsEnabled: true,
      }),
    ).toThrow(WorkspaceIsolationError);

    // Copilot backend with allowAllPaths enabled fails closed
    expect(() =>
      assertBackendIsolationEnforceable({
        backendName: 'copilot',
        policy: ws.createIsolationPolicy({ requiresShellExecution: false, enforcementMode: 'tool-restricted-no-shell' }),
        allowAllPathsEnabled: true,
        shellToolsEnabled: false,
      }),
    ).toThrow(WorkspaceIsolationError);

    // Never trust enforcementMode='os-sandbox' as a label alone without actual sandboxWrapped=true!
    expect(() =>
      assertBackendIsolationEnforceable({
        backendName: 'copilot',
        policy: ws.createIsolationPolicy({ requiresShellExecution: true, enforcementMode: 'os-sandbox' }),
        allowAllPathsEnabled: false,
        shellToolsEnabled: true,
      }),
    ).toThrow(WorkspaceIsolationError);
    expect(() =>
      assertBackendIsolationEnforceable({
        backendName: 'claude',
        policy: ws.createIsolationPolicy({ requiresShellExecution: true, enforcementMode: 'os-sandbox' }),
        shellToolsEnabled: true,
      }),
    ).toThrow(WorkspaceIsolationError);

    // Copilot backend with allowAllPaths=false and shell disabled succeeds
    expect(() =>
      assertBackendIsolationEnforceable({
        backendName: 'copilot',
        policy: ws.createIsolationPolicy({ requiresShellExecution: false, enforcementMode: 'tool-restricted-no-shell' }),
        allowAllPathsEnabled: false,
        shellToolsEnabled: false,
      }),
    ).not.toThrow();

    // Real OS kernel write-denial check on macOS when sandbox-exec is present
    if (await isMacOsSandboxAvailable()) {
      const profile = buildMacOsSandboxProfile({
        workspaceRoot: ws.rootDir,
        canonicalTargetRoot: fx.targetDir,
        readOnlySourceRoot: fx.sourceDir,
      });
      // Attempt to write to canonical target -> kernel MUST deny
      const escapeAttempt = spawnSync(
        '/usr/bin/sandbox-exec',
        ['-p', profile, '/bin/sh', '-c', `echo escaped > "${join(fx.targetDir, 'escape.rs')}"`],
        { cwd: ws.targetDir, encoding: 'utf8' },
      );
      expect(escapeAttempt.status).not.toBe(0);
      expect(await fileExists(join(fx.targetDir, 'escape.rs'))).toBe(false);

      // Write inside private workspace & read from source -> MUST succeed
      const allowedAttempt = spawnSync(
        '/usr/bin/sandbox-exec',
        ['-p', profile, '/bin/sh', '-c', `cat "${join(fx.sourceDir, 'orig.c')}" > "${join(ws.targetDir, 'src', 'ok.rs')}"`],
        { cwd: ws.targetDir, encoding: 'utf8' },
      );
      expect(allowedAttempt.status).toBe(0);
      expect(await readFile(join(ws.targetDir, 'src', 'ok.rs'), 'utf8')).toContain('return 42');
    }

    await ws.cleanup();
  });

  it('integrates disjoint concurrent workers without overwriting siblings, journals receipts, and leaves Git HEAD/index unchanged', async () => {
    const fx = await setupFixture();
    const wsA = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    const wsB = await fx.workspaces.createWorkspace('task-b', fx.baseTreeOid);

    // Both workers start from the same pinned baseTreeOid and write disjoint files
    await writeFile(join(wsA.targetDir, 'src', 'a.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
    await writeFile(join(wsB.targetDir, 'src', 'b.rs'), 'pub fn b() -> i32 { 2 }\n', 'utf8');
    const candA = await wsA.captureTree();
    const candB = await wsB.captureTree();

    const resA = await fx.integrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: candA,
      verifiedReadPaths: ['src/lib.rs'],
      ownership: { taskId: 'task-a', declaredTargetFiles: ['src/a.rs'] },
      executionRefs: [],
      syncModuleWiring: async (dir) => {
        await writeFile(join(dir, 'src', 'lib.rs'), '// base lib\npub mod a;\n', 'utf8');
      },
    });
    expect(resA.status).toBe('integrated');

    // Worker B's baseTreeOid is now stale (T0 vs T1), and lib.rs changed in T1 -> triggers combined-tree revalidation
    let revalidatedCombined = false;
    const resB = await fx.integrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: candB,
      verifiedReadPaths: ['src/lib.rs'],
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/b.rs'] },
      revalidatePriorTask: async (r, _tree, dir) => r.taskIds.includes('task-a') &&
        (await readFile(join(dir, 'src/lib.rs'), 'utf8')).includes('pub mod a;') &&
        (await readFile(join(dir, 'src/a.rs'), 'utf8')).includes('pub fn a()'),
      executionRefs: [],
      revalidateCombinedTree: async (_oid, checkDir) => {
        revalidatedCombined = true;
        // Combined check dir has BOTH worker A's file AND worker B's file!
        expect(await fileExists(join(checkDir, 'src', 'a.rs'))).toBe(true);
        expect(await fileExists(join(checkDir, 'src', 'b.rs'))).toBe(true);
        return { ok: true };
      },
      syncModuleWiring: async (dir) => {
        await writeFile(join(dir, 'src', 'lib.rs'), '// base lib\npub mod a;\npub mod b;\n', 'utf8');
      },
    });
    expect(resB.status).toBe('integrated');
    expect(revalidatedCombined).toBe(true);

    // Canonical target has both files + module wiring; Git HEAD and index are UNCHANGED; completedTasks is still empty
    expect(await readFile(join(fx.targetDir, 'src', 'a.rs'), 'utf8')).toContain('pub fn a()');
    expect(await readFile(join(fx.targetDir, 'src', 'b.rs'), 'utf8')).toContain('pub fn b()');
    expect(await readFile(join(fx.targetDir, 'src', 'lib.rs'), 'utf8')).toContain('pub mod b;');
    const gitState = getGitHeadAndIndex(fx.targetDir);
    expect(gitState.head).toBe(fx.initialHead);
    expect(gitState.staged).toBe('');
    expect(fx.checkpoint.getState().completedTasks).toEqual([]);
    expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['task-a', 'task-b']);

    await wsA.cleanup();
    await wsB.cleanup();
  });

  it('promotes a sibling while private validation is held, then checks the slow candidate against the new head', { timeout: 20_000 }, async () => {
    const fx = await setupFixture();
    const make = async (id: string) => {
      const ws = await fx.workspaces.createWorkspace(id, fx.baseTreeOid);
      await writeFile(join(ws.targetDir, id), id);
      return { taskId: id, epochIndex: 0, planFingerprint: fx.planFp, baseTreeOid: fx.baseTreeOid,
        candidateTreeOid: await ws.captureTree(), ownership: { taskId: id, declaredTargetFiles: [id] }, executionRefs: [] };
    };
    const [seed, slow, fast] = await Promise.all(['seed', 'slow', 'fast'].map(make));
    expect((await fx.integrator.integrate({ ...seed!, verifiedReadPaths: ['seed'] })).status).toBe('integrated');
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const images: boolean[] = [];
    const slowResult = fx.integrator.integrate({ ...slow!, revalidateCombinedTree: async (_tree, dir) => {
      const hasFast = await fileExists(join(dir, 'fast'));
      images.push(hasFast); started.resolve();
      await finish.promise;
      return { ok: !hasFast, error: 'fast changed the validation result' };
    } });
    await started.promise;
    const fastResult = fx.integrator.integrate({ ...fast!, verifiedReadPaths: ['fast'] });
    try {
      await vi.waitFor(() => expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toContain('fast'), { timeout: 5000 });
    } finally { finish.resolve(); }
    expect((await fastResult).status).toBe('integrated');
    expect((await slowResult).status).toBe('stale-revalidation-failed');
    expect(images).toEqual([false, true]);
    expect(await fileExists(join(fx.targetDir, 'slow'))).toBe(false);
    expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['fast', 'seed']);
  });

  it.each(['src/lib.rs', 'src'])('carries a bounded proof across epochs but rechecks an unwritten verified input: %s', async verifiedInput => {
    const fx = await setupFixture();
    const epochs = [{ index: 0, levels: [0], taskIds: ['A'] }, { index: 1, levels: [1], taskIds: ['B','C'] }];
    const fp = computeEpochPlanFingerprint(epochs);
    fx.checkpoint.getState().frozenEpochPlan = epochs;
    await fx.checkpoint.initializeOpenEpoch({ epochIndex: 0, planFingerprint: fp, epochBaselineTreeOid: fx.baseTreeOid });
    const scope = new EpochContractScope(['A', 'B', 'C'].map((id, i) => ({ id, name: id, dependencies: [], targetFiles: [i === 2 ? 'src/lib.rs' : id] })), fx.targetDir);
    const integrator = new SingleWriterIntegrator(fx.targetDir, fx.stateDir, fx.targetChanges, fx.checkpoint, scope);
    const propose = async (id: string, file: string, epoch: number, check?: IntegrationCandidate['revalidateHistoricalTask']) => {
      const base = fx.checkpoint.getState().openEpochRecovery!.integratedTreeOid;
      const ws = await fx.workspaces.createWorkspace(id, base);
      await writeFile(join(ws.targetDir, file), id);
      return integrator.integrate({ taskId: id, epochIndex: epoch, planFingerprint: fp, executionRefs: [], baseTreeOid: base,
        candidateTreeOid: await ws.captureTree(), verifiedReadPaths: id === 'A' ? [verifiedInput] : [file],
        ownership: { taskId: id, declaredTargetFiles: [file] }, revalidateHistoricalTask: check });
    };
    expect((await propose('A', 'A', 0)).status).toBe('integrated');
    const anchor = fx.checkpoint.getState().openEpochRecovery!.integratedTreeOid;
    await fx.checkpoint.completeTasks([{ taskId: 'A' }]);
    await fx.checkpoint.recordVerifiedEpochAnchor({ epochIndex: 0, planFingerprint: fp, treeOid: anchor, recordedAt: new Date().toISOString() });
    await fx.checkpoint.load('iso-test', { readOnly: true });
    await fx.checkpoint.initializeOpenEpoch({ epochIndex: 1, planFingerprint: fp, epochBaselineTreeOid: anchor });
    const check = vi.fn(async () => false);
    expect((await propose('B', 'B', 1, check)).status).toBe('integrated');
    expect(check).not.toHaveBeenCalled();
    expect(fx.checkpoint.getState().openEpochRecovery?.historicalValidation?.taskIds).toEqual(['A']);
    expect((await propose('C', 'src/lib.rs', 1, check)).status).toBe('stale-revalidation-failed');
    expect(check).toHaveBeenCalledTimes(1);
    expect(await readFile(join(fx.targetDir, 'src/lib.rs'), 'utf8')).toBe('// base lib\n');
  });

  it('rejects conflicting concurrent writes (no last-writer-wins), out-of-scope writes, unknown ownership, and failed stale revalidation', async () => {
    const fx = await setupFixture();
    const ws1 = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    const ws2 = await fx.workspaces.createWorkspace('task-b', fx.baseTreeOid);

    // 1. Out-of-scope write
    await writeFile(join(ws1.targetDir, 'src', 'rogue.rs'), 'pub fn rogue() {}\n', 'utf8');
    const rogueTree = await ws1.captureTree();
    const outOfScope = await fx.integrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: rogueTree,
      ownership: { taskId: 'task-a', declaredTargetFiles: ['src/a.rs'] },
      executionRefs: [],
    });
    expect(outOfScope.status).toBe('out-of-scope');
    expect(await fileExists(join(fx.targetDir, 'src', 'rogue.rs'))).toBe(false);

    // 2. Unknown ownership rejected by default
    const unknownRejected = await fx.integrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: rogueTree,
      ownership: { taskId: 'task-a', declaredTargetFiles: [] },
      executionRefs: [],
    });
    expect(unknownRejected.status).toBe('out-of-scope');

    // 3. Conflicting writes on the same file: first succeeds, second returns 'conflict'
    await rm(join(ws1.targetDir, 'src', 'rogue.rs'), { force: true });
    await writeFile(join(ws1.targetDir, 'src', 'shared.rs'), 'pub const V: i32 = 1;\n', 'utf8');
    await writeFile(join(ws2.targetDir, 'src', 'shared.rs'), 'pub const V: i32 = 2;\n', 'utf8');
    const c1 = await ws1.captureTree();
    const c2 = await ws2.captureTree();

    const r1 = await fx.integrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: c1,
      ownership: { taskId: 'task-a', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
    });
    expect(r1.status).toBe('integrated');

    const r2 = await fx.integrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: c2,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
    });
    expect(r2.status).toBe('conflict');
    expect(r2.status === 'conflict' && r2.conflictingPaths).toEqual(['src/shared.rs']);
    const fresh = fx.checkpoint.getState().openEpochRecovery!.integratedTreeOid;
    const freshWorker = await fx.workspaces.createWorkspace('task-b', fresh);
    await writeFile(join(freshWorker.targetDir, 'src/shared.rs'), 'replacement\n');
    const retried = await fx.integrator.integrate({
      taskId: 'task-b', epochIndex: 0, planFingerprint: fx.planFp, baseTreeOid: fresh,
      candidateTreeOid: await freshWorker.captureTree(), ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] }, executionRefs: [],
    });
    expect(retried.status).toBe('conflict');
    expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['task-a']);
    // Worker 1's bytes are preserved untouched!
    expect(await readFile(join(fx.targetDir, 'src', 'shared.rs'), 'utf8')).toBe('pub const V: i32 = 1;\n');

    // 4. Stale base with unproven reads & failing combined-tree revalidation does NOT mutate canonical target
    const ws3 = await fx.workspaces.createWorkspace('task-c', fx.baseTreeOid);
    await writeFile(join(ws3.targetDir, 'src', 'c.rs'), 'pub fn c() {}\n', 'utf8');
    const c3 = await ws3.captureTree();
    const r3 = await fx.integrator.integrate({
      taskId: 'task-c',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: c3,
      // verifiedReadPaths omitted -> unproven reads -> requires combined-tree revalidation
      ownership: { taskId: 'task-c', declaredTargetFiles: ['src/c.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async () => ({ ok: false, error: 'type mismatch on combined tree' }),
    });
    expect(r3.status).toBe('stale-revalidation-failed');
    expect(await fileExists(join(fx.targetDir, 'src', 'c.rs'))).toBe(false);

    await ws1.cleanup();
    await ws2.cleanup();
    await ws3.cleanup();
  });

  it('preserves an operator edit and new file during combined revalidation, without accepting either as worker output', async () => {
    const fx = await setupFixture();
    const ws = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    await writeFile(join(ws.targetDir, 'owned'), 'worker');
    await expect(fx.integrator.integrate({
      taskId: 'task-a', epochIndex: 0, planFingerprint: fx.planFp, baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: await ws.captureTree(), ownership: { taskId: 'task-a', declaredTargetFiles: [], unknownWritePolicy: 'exclusive-revalidate' },
      executionRefs: [], revalidateCombinedTree: async () => {
        await writeFile(join(fx.targetDir, 'src/lib.rs'), 'operator');
        await writeFile(join(fx.targetDir, 'notes'), 'keep me');
        return { ok: true };
      },
    })).rejects.toThrow(/drift/);
    expect(await readFile(join(fx.targetDir, 'src/lib.rs'), 'utf8')).toBe('operator');
    expect(await readFile(join(fx.targetDir, 'notes'), 'utf8')).toBe('keep me');
    expect(await fileExists(join(fx.targetDir, 'owned'))).toBe(false);
    expect(await fx.targetChanges.inspectPending()).toBeUndefined();
  });

  it('refuses an external crate-root symlink in private materialization but restores the exact canonical link', async () => {
    const fx = await setupFixture();
    const sentinel = join(fx.root, 'sentinel');
    const crate = join(fx.targetDir, 'src/lib.rs');
    await writeFile(sentinel, 'untouched');
    await rm(crate);
    await symlink(sentinel, crate);
    await writeFile(join(fx.targetDir, 'Cargo.toml'), '[package]\nname="safe"\nversion="0.1.0"\n');
    const tree = await fx.targetChanges.captureSnapshotTree();
    await expect(fx.workspaces.createWorkspace('fixture', tree)).rejects.toThrow(/private file referent/);
    await rm(crate);
    await fx.targetChanges.restoreSnapshotTree(tree);
    expect(await readlink(crate)).toBe(sentinel);
    expect(await readFile(sentinel, 'utf8')).toBe('untouched');
  });

  it('retains the active WAL and unexpected file on rollback; recovers only the journaled worker delta', async () => {
    const fx = await setupFixture();
    const ws = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    await writeFile(join(ws.targetDir, 'owned'), 'worker');
    const accept = fx.targetChanges.accept.bind(fx.targetChanges);
    vi.spyOn(fx.targetChanges, 'accept').mockImplementationOnce(async (...args) => {
      await writeFile(join(fx.targetDir, 'operator'), 'preserve');
      return accept(...args);
    });
    await expect(fx.integrator.integrate({
      taskId: 'task-a', epochIndex: 0, planFingerprint: fx.planFp, baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: await ws.captureTree(), ownership: { taskId: 'task-a', declaredTargetFiles: ['owned'] }, executionRefs: [],
    })).rejects.toThrow(/drift/);
    await expect(fx.targetChanges.rollback('phase-4-epoch-0-task-task-a')).rejects.toThrow(/Unexpected user edits/);
    expect(await readFile(join(fx.targetDir, 'operator'), 'utf8')).toBe('preserve');
    expect((await fx.targetChanges.inspectPending())?.status).toBe('active');
    await rm(join(fx.targetDir, 'operator'));
    expect((await fx.targetChanges.recoverPending())?.outcome).toBe('rolled-back');
    expect(await fileExists(join(fx.targetDir, 'owned'))).toBe(false);
    expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual([]);
  });

    it.each(['save-before-displace', 'save-before-install', 'crash-before-displace'] as const)('never overwrites an editor save or misattributes private staging: %s', async fault => {
      const fx = await setupFixture();
      const ws = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
      const path = join(fx.targetDir, 'src/lib.rs');
      await writeFile(join(ws.targetDir, 'src/lib.rs'), 'worker');
      await chmod(join(ws.targetDir, 'src/lib.rs'), 0o755);
      const candidate = await ws.captureTree();
      const rename = fs.rename.bind(fs), link = fs.link.bind(fs);
      const renamer = vi.spyOn(fs, 'rename').mockImplementation(async (src, dst) => {
        if (src === path && fault === 'crash-before-displace') throw new Error('hard stop before displacement');
        if (src === path && fault === 'save-before-displace') await writeFile(path, 'operator');
        return rename(src, dst);
      });
      const installer = vi.spyOn(fs, 'link').mockImplementation(async (src, dst) => {
        if (dst === path && fault === 'save-before-install') await writeFile(path, 'operator');
        return link(src, dst);
      });
      try {
        await expect(fx.integrator.integrate({ taskId: 'task-a', epochIndex: 0, planFingerprint: fx.planFp, executionRefs: [],
          ownership: { taskId: 'task-a', declaredTargetFiles: ['src/lib.rs'] }, baseTreeOid: fx.baseTreeOid, candidateTreeOid: candidate,
        })).rejects.toThrow(/hard stop|Unexpected user edits/);
      } finally { renamer.mockRestore(); installer.mockRestore(); }
      const wal = (await fx.targetChanges.inspectPending())!;
      const handoff = join(fx.stateDir, 'target-handoffs', wal.provisional!.operationId!);
      expect(await readFile(join(handoff, 'prepared'), 'utf8')).toBe('worker');
      expect(await fs.readdir(join(fx.targetDir, 'src'))).toEqual(['lib.rs']);
      if (fault !== 'crash-before-displace') {
        expect(await readFile(path, 'utf8')).toBe('operator');
        await expect(fx.targetChanges.recoverPending()).rejects.toThrow(/Unexpected user edits/);
        // Follow the operator recovery path while retaining both displaced versions.
        await fs.rename(path, join(fx.root, 'operator-backup'));
        for (const name of await fs.readdir(handoff)) {
          if (name !== 'prepared') await fs.rename(join(handoff, name), join(fx.root, `backup-${name}`));
        }
        await writeFile(path, '// base lib\n');
        expect(await readFile(join(fx.root, 'operator-backup'), 'utf8')).toBe('operator');
      }
      expect((await fx.targetChanges.recoverPending())?.outcome).toBe('rolled-back');
      expect((await fx.targetChanges.recoverPending())?.outcome).toBe('rolled-back');
      expect(await fx.targetChanges.matchesSnapshotTree(fx.baseTreeOid)).toBe(true);
    });

    it('revalidates verified-but-unchanged inputs, not disjoint reads, on a fresh writer base', async () => {
      const fx = await setupFixture();
      const first = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
      await writeFile(join(first.targetDir, 'src/a.rs'), 'A');
      expect((await fx.integrator.integrate({ taskId: 'task-a', epochIndex: 0, planFingerprint: fx.planFp, executionRefs: [],
        ownership: { taskId: 'task-a', declaredTargetFiles: ['src/a.rs'] }, verifiedReadPaths: ['src/lib.rs'],
        baseTreeOid: fx.baseTreeOid, candidateTreeOid: await first.captureTree(),
      })).status).toBe('integrated');
      let rechecks = 0;
      for (const [id, file] of [['task-b', 'src/b.rs'], ['task-c', 'src/lib.rs']] as const) {
        const base = fx.checkpoint.getState().openEpochRecovery!.integratedTreeOid;
        const ws = await fx.workspaces.createWorkspace(id, base);
        await writeFile(join(ws.targetDir, file), id);
        const result = await fx.integrator.integrate({ taskId: id, epochIndex: 0, planFingerprint: fx.planFp, executionRefs: [],
          ownership: { taskId: id, declaredTargetFiles: [file] }, verifiedReadPaths: [file], baseTreeOid: base, candidateTreeOid: await ws.captureTree(),
          revalidatePriorTask: async (receipt, _oid, dir) => {
            rechecks++;
            expect(receipt.taskIds).toEqual(['task-a']);
            return await readFile(join(dir, 'src/lib.rs'), 'utf8') === '// base lib\n';
          },
        });
        expect(result.status).toBe(id === 'task-b' ? 'integrated' : 'stale-revalidation-failed');
        expect(rechecks).toBe(id === 'task-b' ? 0 : 1);
      }
      expect(await readFile(join(fx.targetDir, 'src/lib.rs'), 'utf8')).toBe('// base lib\n');
    });
  it('does not traverse a substituted private root before runtime wiring or materialization', async () => {
    const fx = await setupFixture();
    const ws = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    await rm(ws.targetDir, { recursive: true });
    await symlink(fx.sourceDir, ws.targetDir);
    await expect(ws.captureTree()).rejects.toThrow(/Unsafe private workspace/);
    await expect(fx.targetChanges.materializeTreeToDirectory(fx.baseTreeOid, ws.targetDir)).rejects.toThrow(/Unsafe private workspace/);
    expect(await readFile(join(fx.sourceDir, 'orig.c'), 'utf8')).toContain('return 42');
    expect(await fileExists(join(fx.sourceDir, 'src/lib.rs'))).toBe(false);
  });

  it.each(['ordinary', 'accepted-WAL-replay'])('forgets an obsolete selector footprint after %s revalidation, before releasing a third writer', async replay => {
    const fx = await setupFixture();
    for (const [name, value] of [['selector', 'left'], ['left', 'valid'], ['right', 'valid']] as const) await writeFile(join(fx.targetDir, name), value);
    await fx.checkpoint.initializeOpenEpoch({ epochIndex: 0, planFingerprint: fx.planFp, epochBaselineTreeOid: await fx.targetChanges.captureSnapshotTree() });
    const observed: string[] = [];
    const propose = async (taskId: string, path: string, content: string, reads: string[]) => {
      const base = fx.checkpoint.getState().openEpochRecovery!.integratedTreeOid;
      const ws = await fx.workspaces.createWorkspace(taskId, base);
      await writeFile(join(ws.targetDir, path), content);
      const candidate: IntegrationCandidate = { taskId, epochIndex: 0, planFingerprint: fx.planFp, baseTreeOid: base, candidateTreeOid: await ws.captureTree(),
        executionRefs: [], verifiedReadPaths: reads, ownership: { taskId, declaredTargetFiles: [path] },
        revalidatePriorTask: async (previous, _oid, dir) => {
          if (!previous.taskIds.includes('task-a')) return true;
          const selected = await readFile(join(dir, 'selector'), 'utf8');
          observed.push(selected);
          return await readFile(join(dir, selected), 'utf8') === 'valid';
        } };
      return fx.integrator.integrate(candidate);
    };
    expect((await propose('task-a', 'a', 'A', ['selector', 'left'])).status).toBe('integrated');
    if (replay === 'accepted-WAL-replay') {
      vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockRejectedValueOnce(new Error('stop before checkpoint'));
      await expect(propose('task-b', 'selector', 'right', ['selector'])).rejects.toThrow(/stop before checkpoint/);
      await fx.checkpoint.load('iso-test', { readOnly: true });
      expect(fx.checkpoint.getState().openEpochRecovery?.receipts[0]?.validationPaths).toContain('left');
      const wal = (await fx.targetChanges.inspectPending())!;
      expect(wal.status).toBe('accepted');
      await checkpointProvisionalAcceptance(fx.checkpoint, wal);
      await fx.targetChanges.release(wal.scopeId);
    } else expect((await propose('task-b', 'selector', 'right', ['selector'])).status).toBe('integrated');
    await fx.checkpoint.load('iso-test', { readOnly: true });
    expect((await propose('task-c', 'right', 'broken', ['right'])).status).toBe('stale-revalidation-failed');
    expect(observed).toEqual(['right', 'right']);
    expect(await readFile(join(fx.targetDir, 'right'), 'utf8')).toBe('valid');
    expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['task-a', 'task-b']);
  });

  it.each(['ordinary', 'relocated', 'late-device-change'])('preflights %s worker custody without wedging integrated resume', async layout => {
    const fx = await setupFixture();
    const ws = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    await writeFile(join(ws.targetDir, 'a'), 'new');
    const candidate: IntegrationCandidate = { taskId: 'task-a', epochIndex: 0, planFingerprint: fx.planFp, baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: await ws.captureTree(), executionRefs: [], ownership: { taskId: 'task-a', declaredTargetFiles: ['a'] } };
    const before = await readFile(join(fx.stateDir, 'checkpoint.json'));
    const relocated = join(fx.root, 'moved-state');
    if (layout === 'relocated') {
      await fs.rename(fx.stateDir, relocated);
      await fs.symlink(relocated, fx.stateDir, 'dir');
      expect(await fileExists(join(relocated, 'target-handoffs'))).toBe(false);
    }
    const stat = fs.stat.bind(fs);
    const device = vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
      const info = await stat(...args);
      if ((layout === 'ordinary' && args[0] === fx.targetDir) || (layout === 'relocated' && args[0] === relocated) ||
          (layout === 'late-device-change' && String(args[0]).includes('/target-handoffs/'))) Object.defineProperty(info, 'dev', { value: -1 });
      return info;
    });
    try {
      await expect(fx.integrator.integrate(candidate)).rejects.toThrow(/same filesystem/);
      expect(await fx.targetChanges.inspectPending()).toBeUndefined();
      expect(await readFile(join(fx.stateDir, 'checkpoint.json'))).toEqual(before);
      expect(await fx.targetChanges.matchesSnapshotTree(fx.baseTreeOid)).toBe(true);
      if (layout === 'relocated') {
        // Actual startup can also retire an older WAL written before a process
        // died, while the source tree & absent custody prove no move began.
        await fx.targetChanges.begin('phase-4-epoch-0-task-task-a', { expectedBaseline: fx.baseTreeOid, taskIds: ['task-a'],
          provisional: { kind: 'task', epochIndex: 0, planFingerprint: fx.planFp, intendedTree: candidate.candidateTreeOid, executionRefs: [] } });
        const configPath = join(fx.root, 'config.json');
        await writeFile(configPath, JSON.stringify({ projectName: 'iso-test', source: { path: fx.sourceDir, language: 'c' },
          target: { outputPath: fx.targetDir, language: 'rust' }, pipeline: { migration: { mode: 'sync-epoch' } } }));
        const rt = new MigrationRuntime({ createAgentLauncher: () => ({ init: async () => {}, getResolvedPath: () => process.env.PATH,
          launchAgent: async () => { throw new Error('No live worker'); } }) });
        const runner = vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue({ flowId: 'aamf-migration', status: 'completed', outputs: {}, executionOutputs: {},
          context: {}, startedAt: 'now', finishedAt: 'now', completedExecutionIds: [] });
        try {
          await rt.initialize({ configPath, resume: true, silentConsole: true });
          expect((await rt.run()).success).toBe(true);
        } finally { runner.mockRestore(); }
        expect(await fx.targetChanges.inspectPending()).toBeUndefined();
        expect(await fx.targetChanges.matchesSnapshotTree(fx.baseTreeOid)).toBe(true);
      }
    } finally { device.mockRestore(); }
    expect((await fx.integrator.integrate(candidate)).status).toBe('integrated');
  });

  it('recovers an interrupted deletion of a symlink without touching its referent or a lookalike staging file', async () => {
    const fx = await setupFixture();
    const linkPath = join(fx.targetDir, 'src/alias.rs');
    await symlink('lib.rs', linkPath);
    await writeFile(join(fx.targetDir, '.aamf-write-operator'), 'not runtime staging');
    const base = await fx.targetChanges.captureSnapshotTree();
    await fx.checkpoint.initializeOpenEpoch({ epochIndex: 0, planFingerprint: fx.planFp, epochBaselineTreeOid: base });
    const ws = await fx.workspaces.createWorkspace('task-a', base);
    await rm(join(ws.targetDir, 'src/alias.rs'));
    const rename = fs.rename.bind(fs);
    const interrupt = vi.spyOn(fs, 'rename').mockImplementation(async (src, dst) => {
      await rename(src, dst);
      if (src === linkPath) throw new Error('after removal');
    });
    try {
      await expect(fx.integrator.integrate({ taskId: 'task-a', epochIndex: 0, baseTreeOid: base, candidateTreeOid: await ws.captureTree(),
        ownership: { taskId: 'task-a', declaredTargetFiles: ['src/alias.rs'] }, planFingerprint: fx.planFp, executionRefs: [],
      })).rejects.toThrow('after removal');
    } finally { interrupt.mockRestore(); }
    await fx.targetChanges.recoverPending();
    expect(await readlink(linkPath)).toBe('lib.rs');
    expect(await readFile(join(fx.targetDir, '.aamf-write-operator'), 'utf8')).toBe('not runtime staging');
    expect(await fx.targetChanges.matchesSnapshotTree(base)).toBe(true);
  });

  it('supports exclusive broad repair touching shared barrels/siblings and flags impacted receipts for recheck', async () => {
    const fx = await setupFixture();
    const wsA = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    await writeFile(join(wsA.targetDir, 'src', 'a.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
    const candA = await wsA.captureTree();
    await fx.integrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: candA,
      ownership: { taskId: 'task-a', declaredTargetFiles: ['src/a.rs'] },
      executionRefs: [],
    });

    const repair = await fx.integrator.runExclusiveRepair({
      epochIndex: 0,
      planFingerprint: fx.planFp,
      repairId: 'r1',
      taskIds: ['task-a'],
      mutate: async (dir) => {
        await writeFile(join(dir, 'src', 'a.rs'), 'pub fn a() -> i32 { 10 }\n', 'utf8');
        await writeFile(join(dir, 'src', 'lib.rs'), '// repaired barrel\npub mod a;\n', 'utf8');
      },
    });

    expect(repair.changedPaths).toEqual(['src/a.rs', 'src/lib.rs']);
    expect(repair.impactedReceiptIds).toContain('phase-4-epoch-0-task-task-a');
    expect(repair.impactedTaskIds).toEqual(['task-a']);
    const priorReceipt = fx.checkpoint.getState().openEpochRecovery?.receipts.find(
      r => r.receiptId === 'phase-4-epoch-0-task-task-a',
    );
    expect(priorReceipt?.stale).toBe(true);
    expect(priorReceipt?.invalidatedByRepairId).toBe('r1');
    expect(repair.receipt).toMatchObject({ kind: 'repair', taskIds: [], executionRefs: [] });
    expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual([]);
    expect(getGitHeadAndIndex(fx.targetDir).head).toBe(fx.initialHead);

    await wsA.cleanup();
  });

  it('verifies production AgentLauncher + AamfCopilotBackend tool-restricted-no-shell flags and cwd against a local CLI harness', async () => {
    const fx = await setupFixture();
    const ws = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    const captureFile = join(fx.root, 'harness-capture.json');
    const harnessScript = join(fx.root, 'fake-copilot.mjs');
    const scriptBody = [
      '#!/usr/bin/env node',
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }), 'utf8');`,
      "writeFileSync('src/a.rs', 'pub fn from_harness() {}', 'utf8');",
      "const payload = JSON.stringify({ status: 'completed', filesModified: ['src/a.rs'], summary: 'ok' });",
      "const fenced = '```aamf-json\\n' + payload + '\\n```';",
      "console.log(JSON.stringify({ type: 'assistant.message', data: { content: fenced } }));",
      "console.log(JSON.stringify({ type: 'result', data: { exitCode: 0, tokenUsage: { input: 5, output: 5 } } }));",
    ].join('\n') + '\n';
    await writeFile(harnessScript, scriptBody, 'utf8');
    await chmod(harnessScript, 0o755);

    const config = MigrationConfigSchema.parse({
      projectName: 'harness-test',
      source: { path: fx.sourceDir, language: 'c', entryPoints: ['orig.c'] },
      target: { language: 'rust', outputPath: fx.targetDir },
      agent: { runtime: 'copilot', cliCommand: harnessScript },
    });
    const catalog = await ScenarioPromptCatalog.load({ vars: { loreEnabled: 'true', parityExecuteEnabled: '' } });
    const logger = new Logger({ logDir: join(fx.root, 'harness-logs'), level: 'error', console: false });
    const launcher = new AgentLauncher(config, fx.root, logger, catalog);
    await launcher.init();

    const ctxPath = join(ws.artifactsDir, 'ctx.json');
    await writeFile(ctxPath, JSON.stringify({
      agent: 'code-migrator',
      taskId: 'task-a',
      config: { target: { outputPath: ws.targetDir } },
      payload: { targetFiles: ['src/a.rs'] },
    }), 'utf8');

    const res = await launcher.launchAgent({
      agent: 'code-migrator',
      contextPath: ctxPath,
      outputPath: join(ws.targetDir, 'src', 'a.rs'),
      phase: 4,
      workItemId: 'task-a',
      extensions: {
        mcpConfig: { url: 'http://127.0.0.1:4101/mcp' },
        targetMcpConfig: { url: 'http://127.0.0.1:4102/mcp' },
        workingDirectory: ws.targetDir,
        isolation: ws.createIsolationPolicy({
          requiresShellExecution: false,
          enforcementMode: 'tool-restricted-no-shell',
        }),
      },
    });
    expect(res.success).toBe(true);

    const captured = JSON.parse(await readFile(captureFile, 'utf8')) as { cwd: string; argv: string[] };
    expect(captured.cwd).toBe(ws.targetDir);
    expect(captured.argv).not.toContain('--allow-all-paths');
    expect(captured.argv.some(a => a.startsWith('--excluded-tools=') && a.includes('bash'))).toBe(true);
    expect(captured.argv).toContain('--deny-tool=shell');
    const mcpArgs = captured.argv.filter((_, idx) => captured.argv[idx - 1] === '--additional-mcp-config');
    expect(mcpArgs.some(a => a.includes('aamf-kb'))).toBe(true);
    expect(mcpArgs.some(a => a.includes('aamf-kb-target'))).toBe(false);

    // Requesting enforcementMode='os-sandbox' through production launcher MUST fail closed!
    await expect(
      launcher.launchAgent({
        agent: 'code-migrator',
        contextPath: ctxPath,
        outputPath: join(ws.targetDir, 'src', 'a.rs'),
        phase: 4,
        workItemId: 'task-a',
        extensions: {
          workingDirectory: ws.targetDir,
          isolation: ws.createIsolationPolicy({
            requiresShellExecution: true,
            enforcementMode: 'os-sandbox',
          }),
        },
      }),
    ).rejects.toThrow(WorkspaceIsolationError);

    await ws.cleanup();
  });

  it('recovers WAL mid-restore failure and post-accept crash through MigrationRuntime startup recovery exactly once', async () => {
    const root = await makeTempFixture('wal-crash');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(join(targetDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'orig.c'), 'int orig(void) { return 42; }\n', 'utf8');
    await writeFile(join(targetDir, 'src', 'lib.rs'), '// base lib\n', 'utf8');
    const initialHead = initGitRepo(targetDir);

    const configPath = join(root, 'migration.config.json');
    await writeFile(configPath, JSON.stringify({
      projectName: 'wal-crash-test',
      source: { path: sourceDir, language: 'c', entryPoints: ['orig.c'] },
      target: {
        language: 'rust',
        outputPath: targetDir,
        git: { enabled: true, autoInit: true, authorName: 'AAMF Test', authorEmail: 'test@aamf.local' },
      },
      pipeline: { migration: { mode: 'sync-epoch' } },
    }), 'utf8');

    const paths = buildRuntimePaths(root, 'wal-crash-test');
    await mkdir(paths.stateDir, { recursive: true });
    await mkdir(paths.logsRuntimeDir, { recursive: true });
    const logger = new Logger({ logDir: paths.logsRuntimeDir, level: 'error', console: false });
    const checkpoint = new CheckpointManager(paths.root, logger);
    await checkpoint.load('wal-crash-test', { fresh: true });
    const plan: FrozenEpochPlanEntry[] = [{ index: 0, levels: [0], taskIds: ['task-a'] }];
    const planFp = computeEpochPlanFingerprint(plan);
    const st = checkpoint.getState();
    st.frozenEpochPlan = plan;
    await checkpoint.save(st);

    const targetChanges = new TargetChangeSetManager(targetDir, paths.stateDir, logger);
    const baseTreeOid = await targetChanges.captureSnapshotTree();
    const baseGitFp = await targetChanges.captureGitMetadataFingerprint();
    await checkpoint.recordVerifiedEpochAnchor({
      epochIndex: -1,
      treeOid: baseTreeOid,
      gitFingerprint: baseGitFp,
      planFingerprint: planFp,
      recordedAt: new Date().toISOString(),
    });
    await checkpoint.initializeOpenEpoch({
      epochIndex: 0,
      planFingerprint: planFp,
      epochBaselineTreeOid: baseTreeOid,
      gitFingerprint: baseGitFp,
    });

    const workspaces = new IsolatedWorkspaceManager(targetChanges, paths.stateDir, targetDir, sourceDir);
    const integrator = new SingleWriterIntegrator(targetDir, paths.stateDir, targetChanges, checkpoint);
    const wsA = await workspaces.createWorkspace('task-a', baseTreeOid);
    await writeFile(join(wsA.targetDir, 'src', 'a.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
    const candA = await wsA.captureTree();

    // 1. Mid-restore failure during syncModuleWiring (before WAL accept): rolls back cleanly!
    await expect(
      integrator.integrate({
        taskId: 'task-a',
        epochIndex: 0,
        planFingerprint: planFp,
        baseTreeOid,
        candidateTreeOid: candA,
        ownership: { taskId: 'task-a', declaredTargetFiles: ['src/a.rs'] },
        executionRefs: [],
        syncModuleWiring: async () => {
          throw new Error('Simulated crash mid-restore');
        },
      }),
    ).rejects.toThrow('Simulated crash mid-restore');
    expect(await fileExists(join(targetDir, 'src', 'a.rs'))).toBe(false);
    expect(await targetChanges.getJournalEntry('phase-4-epoch-0-task-task-a')).toBeUndefined();

    // 2. Crash AFTER WAL accept() and BEFORE recordIntegratedReceipt() / release()
    const execRef = {
      executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-0-task-task-a-integrate`,
      flowId: SYNC_EPOCH_FLOW_ID,
      ownerPhase: 4,
      subflowKey: 'phase-4',
    };
    const spy = vi.spyOn(checkpoint, 'recordIntegratedReceipt').mockRejectedValueOnce(
      new Error('Simulated crash before receipt persisted'),
    );
    await expect(
      integrator.integrate({
        taskId: 'task-a',
        epochIndex: 0,
        planFingerprint: planFp,
        baseTreeOid,
        candidateTreeOid: candA,
        ownership: { taskId: 'task-a', declaredTargetFiles: ['src/a.rs'] },
        executionRefs: [execRef],
      }),
    ).rejects.toThrow('Simulated crash before receipt persisted');
    spy.mockRestore();

    // WAL journal MUST still be 'accepted' on disk while receipt is not yet in checkpoint!
    expect((await targetChanges.getJournalEntry('phase-4-epoch-0-task-task-a'))?.status).toBe('accepted');
    expect(checkpoint.getState().openEpochRecovery?.receipts).toHaveLength(0);

    // 3. Run ACTUAL MigrationRuntime startup recovery with --resume=integrated -> recovers EXACTLY ONCE!
    vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue({
      flowId: 'aamf-migration',
      status: 'completed',
      outputs: {},
      executionOutputs: {},
      context: {},
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z',
      completedExecutionIds: [],
    });
    const rt = new MigrationRuntime({
      createAgentLauncher: () => ({
        init: async () => undefined,
        launchAgent: async () => {
          throw new Error('Unexpected agent launch');
        },
        getResolvedPath: () => process.env.PATH,
      }),
    });
    await rt.initialize({ configPath, resume: 'integrated', silentConsole: true });
    await rt.run();

    const recoveredState = (await checkpoint.peek())!;
    expect(recoveredState.openEpochRecovery?.receipts).toHaveLength(1);
    expect(recoveredState.openEpochRecovery?.integratedTaskIds).toEqual(['task-a']);
    expect(recoveredState.subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds).toContain(
      execRef.executionId,
    );
    expect(await targetChanges.getJournalEntry('phase-4-epoch-0-task-task-a')).toBeUndefined();
    expect(await readFile(join(targetDir, 'src', 'a.rs'), 'utf8')).toContain('pub fn a()');
    expect(getGitHeadAndIndex(targetDir).head).toBe(initialHead);

    await checkpoint.load('wal-crash-test', { readOnly: true });
    vi.spyOn(checkpoint, 'invalidateIntegratedReceipts').mockRejectedValueOnce(new Error('power loss after repair acceptance'));
    await expect(integrator.runExclusiveRepair({
      epochIndex: 0, planFingerprint: planFp, repairId: 'barrel', taskIds: ['task-a'],
      mutate: dir => writeFile(join(dir, 'src/a.rs'), 'repair, not a validation'),
    })).rejects.toThrow(/power loss/);
    expect((await targetChanges.inspectPending())?.provisional?.kind).toBe('repair');
    for (let attempt = 0; attempt < 2; attempt++) {
      await rt.initialize({ configPath, resume: 'integrated', silentConsole: true });
      await rt.run();
      const saved = (await checkpoint.peek())!;
      expect(saved.openEpochRecovery?.receipts.filter(r => r.kind === 'repair')).toHaveLength(1);
      expect(saved.openEpochRecovery?.integratedTaskIds).toEqual([]);
      expect(saved.completedTasks).toEqual([]);
      expect(saved.subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds).not.toContain(execRef.executionId);
      expect(await targetChanges.inspectPending()).toBeUndefined();
    }
    await wsA.cleanup();
  });

  it('scopes in-epoch prior-receipt revalidation via EpochContractScope and passes drift context to revalidateCombinedTree', async () => {
    const fx = await setupFixture();
    const scope = new EpochContractScope(
      [
        { id: 'task-a', name: 'A', dependencies: [], targetFiles: ['src/a.rs'], facadeFiles: ['src/facade.rs'] },
        { id: 'task-b', name: 'B', dependencies: [], targetFiles: ['src/b.rs'] },
        { id: 'task-c', name: 'C', dependencies: [], targetFiles: ['src/facade.rs'] },
      ],
      fx.targetDir,
    );
    const scopedIntegrator = new SingleWriterIntegrator(fx.targetDir, fx.stateDir, fx.targetChanges, fx.checkpoint, scope);

    // 1. Integrate task-a on baseTreeOid
    const wsA = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    await writeFile(join(wsA.targetDir, 'src/a.rs'), 'pub fn a() {}\n');
    const candA = await wsA.captureTree();
    const resA = await scopedIntegrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: candA,
      verifiedWorkerTreeOid: candA,
      ownership: { taskId: 'task-a', declaredTargetFiles: ['src/a.rs'] },
      executionRefs: [],
    });
    expect(resA.status).toBe('integrated');
    if (resA.status !== 'integrated') throw new Error('expected integrated');
    const treeA = resA.newIntegratedTreeOid;

    // 2. Integrate disjoint task-b from stale baseTreeOid:
    //    - revalidateCombinedTree receives drift context
    //    - revalidatePriorTask is NOT called on unaffected task-a
    //    - task-a's receipt preserves its original validatedTreeOid (treeA)
    const wsB = await fx.workspaces.createWorkspace('task-b', fx.baseTreeOid);
    await writeFile(join(wsB.targetDir, 'src/b.rs'), 'pub fn b() {}\n');
    const candB = await wsB.captureTree();
    let observedCtx: {
      driftedPaths: readonly string[];
      wiringOnlyPaths: readonly string[];
      hasUnsafeConcurrentDrift: boolean;
      rebasedGeneration: boolean;
      hasUnknownOwnership: boolean;
    } | undefined;
    const priorCheckedOnB: string[] = [];
    const resB = await scopedIntegrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: candB,
      verifiedWorkerTreeOid: candB,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/b.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async (_tree, _dir, ctx) => {
        observedCtx = ctx;
        return { ok: true };
      },
      revalidatePriorTask: async receipt => {
        priorCheckedOnB.push(...receipt.taskIds);
        return true;
      },
    });
    expect(resB.status).toBe('integrated');
    if (resB.status !== 'integrated') throw new Error('expected integrated');
    expect(observedCtx).toEqual({
      driftedPaths: ['src/a.rs'],
      wiringOnlyPaths: [],
      hasUnsafeConcurrentDrift: false,
      rebasedGeneration: false,
      hasUnknownOwnership: false,
    });
    expect(priorCheckedOnB).toEqual([]);
    const receiptAAfterB = fx.checkpoint.getState().openEpochRecovery?.receipts.find(r => r.taskIds.includes('task-a'));
    expect(receiptAAfterB?.validatedTreeOid).toBe(treeA);

    // 3. Integrate task-c modifying task-a's facadeFile ('src/facade.rs'):
    //    - revalidatePriorTask IS called for affected task-a, NOT for unaffected task-b
    //    - task-a's receipt validatedTreeOid advances to treeC while task-b's stays at treeB
    const treeB = resB.newIntegratedTreeOid;
    const wsC = await fx.workspaces.createWorkspace('task-c', treeB);
    await writeFile(join(wsC.targetDir, 'src/facade.rs'), 'pub struct Facade;\n');
    const candC = await wsC.captureTree();
    const priorCheckedOnC: string[] = [];
    const resC = await scopedIntegrator.integrate({
      taskId: 'task-c',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: treeB,
      candidateTreeOid: candC,
      verifiedWorkerTreeOid: candC,
      ownership: { taskId: 'task-c', declaredTargetFiles: ['src/facade.rs'] },
      executionRefs: [],
      revalidatePriorTask: async receipt => {
        priorCheckedOnC.push(...receipt.taskIds);
        return true;
      },
    });
    expect(resC.status).toBe('integrated');
    if (resC.status !== 'integrated') throw new Error('expected integrated');
    expect(priorCheckedOnC).toEqual(['task-a']);
    const receiptAAfterC = fx.checkpoint.getState().openEpochRecovery?.receipts.find(r => r.taskIds.includes('task-a'));
    const receiptBAfterC = fx.checkpoint.getState().openEpochRecovery?.receipts.find(r => r.taskIds.includes('task-b'));
    expect(receiptAAfterC?.validatedTreeOid).toBe(resC.newIntegratedTreeOid);
    expect(receiptBAfterC?.validatedTreeOid).toBe(treeB);

    await wsA.cleanup();
    await wsB.cleanup();
    await wsC.cleanup();
  });

  it('fails closed on unknown-ownership prior receipts and flags unsafe concurrent drift in revalidateCombinedTree', async () => {
    const fx = await setupFixture();
    const scope = new EpochContractScope(
      [
        { id: 'task-a', name: 'Unknown owner', dependencies: [], targetFiles: [] },
        { id: 'task-b', name: 'Owned B', dependencies: [], targetFiles: ['src/b.rs'] },
        { id: 'task-c', name: 'Owned C', dependencies: [], targetFiles: ['src/c.rs'] },
      ],
      fx.targetDir,
    );
    expect(scope.hasUnknownOwnership('task-a')).toBe(true);
    expect(scope.hasUnknownOwnership('unregistered')).toBe(true);
    expect(scope.hasUnknownOwnership('task-b')).toBe(false);
    expect(scope.hasUnownedPath(['src/b.rs'])).toBe(false);
    expect(scope.hasUnownedPath(['src/unowned.rs'])).toBe(true);

    const scopedIntegrator = new SingleWriterIntegrator(fx.targetDir, fx.stateDir, fx.targetChanges, fx.checkpoint, scope);

    // 1. Unknown-ownership task-a integrates exclusively on baseTreeOid
    const wsA = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    await writeFile(join(wsA.targetDir, 'src/extra.rs'), 'pub fn extra() {}\n');
    const candA = await wsA.captureTree();
    const resA = await scopedIntegrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: candA,
      verifiedWorkerTreeOid: candA,
      ownership: { taskId: 'task-a', declaredTargetFiles: [], unknownWritePolicy: 'exclusive-revalidate' },
      executionRefs: [],
      revalidateCombinedTree: async () => ({ ok: true }),
    });
    expect(resA.status).toBe('integrated');

    // 2. Disjoint task-b started from baseTreeOid before task-a integrated:
    //    - revalidateCombinedTree MUST see hasUnsafeConcurrentDrift = true
    //    - revalidatePriorTask MUST still be called for unknown-ownership task-a (validationPaths === undefined)
    const wsB = await fx.workspaces.createWorkspace('task-b', fx.baseTreeOid);
    await writeFile(join(wsB.targetDir, 'src/b.rs'), 'pub fn b() {}\n');
    const candB = await wsB.captureTree();
    let seenCtx: { driftedPaths: readonly string[]; wiringOnlyPaths: readonly string[]; hasUnsafeConcurrentDrift: boolean } | undefined;
    const priorChecked: string[] = [];
    const resB = await scopedIntegrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: candB,
      verifiedWorkerTreeOid: candB,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/b.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async (_tree, _dir, ctx) => {
        seenCtx = ctx;
        return { ok: true };
      },
      revalidatePriorTask: async receipt => {
        priorChecked.push(...receipt.taskIds);
        return true;
      },
    });
    expect(resB.status).toBe('integrated');
    expect(seenCtx?.hasUnsafeConcurrentDrift).toBe(true);
    expect(seenCtx?.driftedPaths).toEqual(['src/extra.rs']);
    expect(priorChecked).toEqual(['task-a']);

    // 3. Broad exclusive repair between task-c's base and head MUST also set hasUnsafeConcurrentDrift = true
    const baseForC = fx.checkpoint.getState().openEpochRecovery!.integratedTreeOid;
    const wsC = await fx.workspaces.createWorkspace('task-c', baseForC);
    await writeFile(join(wsC.targetDir, 'src/c.rs'), 'pub fn c() {}\n');
    const candC = await wsC.captureTree();
    await scopedIntegrator.runExclusiveRepair({
      epochIndex: 0,
      planFingerprint: fx.planFp,
      repairId: 'broad-1',
      taskIds: ['task-b'],
      mutate: async dir => {
        await writeFile(join(dir, 'src/b.rs'), 'pub fn b() -> i32 { 2 }\n');
      },
    });
    let seenRepairCtx: { hasUnsafeConcurrentDrift: boolean; driftedPaths: readonly string[] } | undefined;
    const resC = await scopedIntegrator.integrate({
      taskId: 'task-c',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: baseForC,
      candidateTreeOid: candC,
      verifiedWorkerTreeOid: candC,
      ownership: { taskId: 'task-c', declaredTargetFiles: ['src/c.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async (_tree, _dir, ctx) => {
        seenRepairCtx = ctx;
        return { ok: true };
      },
    });
    expect(resC.status).toBe('integrated');
    expect(seenRepairCtx?.hasUnsafeConcurrentDrift).toBe(true);
    expect(seenRepairCtx?.driftedPaths).toEqual(['src/b.rs']);

    await wsA.cleanup();
    await wsB.cleanup();
    await wsC.cleanup();
  });

  it('permits ordered shared-file extension on fresh or disjoint-drifted base with revalidatePriorTask, replays WAL, and fails closed when revalidation fails', { timeout: 20_000 }, async () => {
    const fx = await setupFixture();

    // 1. task-a creates src/shared.rs on baseTreeOid (T0 -> T1)
    const wsA = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    await writeFile(join(wsA.targetDir, 'src/shared.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
    const resA = await fx.integrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: await wsA.captureTree(),
      verifiedReadPaths: ['src/lib.rs'],
      ownership: { taskId: 'task-a', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
    });
    expect(resA.status).toBe('integrated');
    if (resA.status !== 'integrated') throw new Error('expected integrated');
    const treeT1 = resA.newIntegratedTreeOid;

    // Even if a synthetic validationPaths omits src/shared.rs without contractScope,
    // Step 5 fallback must still revalidate task-a when src/shared.rs changes.
    const receiptA0 = fx.checkpoint.getState().openEpochRecovery!.receipts[0]!;
    receiptA0.validationPaths = ['src/lib.rs'];

    // 2. task-b starts from T1 and extends src/shared.rs
    const wsB = await fx.workspaces.createWorkspace('task-b', treeT1);
    await writeFile(join(wsB.targetDir, 'src/shared.rs'), 'pub fn a() -> i32 { 1 }\npub fn b() -> i32 { 2 }\n', 'utf8');
    const candB = await wsB.captureTree();

    // 2a. When revalidatePriorTask returns false, fail closed with stale-revalidation-failed and preserve task-a's bytes
    let checkedPriorIds: string[] = [];
    const failedB = await fx.integrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: treeT1,
      candidateTreeOid: candB,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidatePriorTask: async (receipt, _oid, dir) => {
        checkedPriorIds.push(...receipt.taskIds);
        expect(await readFile(join(dir, 'src/shared.rs'), 'utf8')).toContain('pub fn b()');
        return false;
      },
    });
    expect(failedB.status).toBe('stale-revalidation-failed');
    expect(checkedPriorIds).toEqual(['task-a']);
    expect(await readFile(join(fx.targetDir, 'src/shared.rs'), 'utf8')).toBe('pub fn a() -> i32 { 1 }\n');
    expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['task-a']);

    // 2b. Disjoint sibling task-c integrates src/other.rs (T1 -> T2) while task-b still holds base T1
    const wsC = await fx.workspaces.createWorkspace('task-c', treeT1);
    await writeFile(join(wsC.targetDir, 'src/other.rs'), 'pub fn other() -> i32 { 3 }\n', 'utf8');
    const resC = await fx.integrator.integrate({
      taskId: 'task-c',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: treeT1,
      candidateTreeOid: await wsC.captureTree(),
      verifiedReadPaths: ['src/other.rs'],
      ownership: { taskId: 'task-c', declaredTargetFiles: ['src/other.rs'] },
      executionRefs: [],
    });
    expect(resC.status).toBe('integrated');

    // 2c. task-b (base T1, with disjoint drift on src/other.rs) integrates with WAL crash + replay
    checkedPriorIds = [];
    const crashSpy = vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockRejectedValueOnce(new Error('crash after wal accept'));
    await expect(fx.integrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: treeT1,
      candidateTreeOid: candB,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async () => ({ ok: true }),
      revalidatePriorTask: async receipt => {
        checkedPriorIds.push(...receipt.taskIds);
        return true;
      },
    })).rejects.toThrow(/crash after wal accept/);
    crashSpy.mockRestore();
    expect(checkedPriorIds).toContain('task-a');

    await fx.checkpoint.load('iso-test', { readOnly: true });
    const wal = (await fx.targetChanges.inspectPending())!;
    expect(wal.status).toBe('accepted');
    expect(wal.provisional?.revalidatedReceiptIds).toContain(receiptA0.receiptId);
    const replayed = await checkpointProvisionalAcceptance(fx.checkpoint, wal);
    await fx.targetChanges.release(wal.scopeId);

    const open = fx.checkpoint.getState().openEpochRecovery!;
    const updatedA = open.receipts.find(r => r.taskIds.includes('task-a'))!;
    expect(updatedA.validatedTreeOid).toBe(replayed.integratedTreeOid);
    expect(updatedA.validationPaths).toBeUndefined();
    expect(open.integratedTaskIds).toEqual(['task-a', 'task-b', 'task-c']);
    expect(await readFile(join(fx.targetDir, 'src/shared.rs'), 'utf8')).toBe('pub fn a() -> i32 { 1 }\npub fn b() -> i32 { 2 }\n');
    expect(await readFile(join(fx.targetDir, 'src/other.rs'), 'utf8')).toBe('pub fn other() -> i32 { 3 }\n');

    await wsA.cleanup();
    await wsB.cleanup();
    await wsC.cleanup();
  });

  it('fails closed on concurrent stale-base writes, ABA reverts, unknown-ownership prior writes, and native-Git baseGitCommit lineage', { timeout: 20_000 }, async () => {
    const fx = await setupFixture();

    // 1. Concurrent stale-base write MUST still return conflict even with revalidatePriorTask
    const wsA = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    const wsStale = await fx.workspaces.createWorkspace('task-b', fx.baseTreeOid);
    await writeFile(join(wsA.targetDir, 'src/shared.rs'), 'v1\n', 'utf8');
    await writeFile(join(wsStale.targetDir, 'src/shared.rs'), 'v2\n', 'utf8');
    const resA = await fx.integrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: await wsA.captureTree(),
      ownership: { taskId: 'task-a', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
    });
    expect(resA.status).toBe('integrated');
    if (resA.status !== 'integrated') throw new Error('expected integrated');
    const treeT1 = resA.newIntegratedTreeOid;

    const staleOutcome = await fx.integrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: await wsStale.captureTree(),
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async () => ({ ok: true }),
      revalidatePriorTask: async () => true,
    });
    expect(staleOutcome).toMatchObject({ status: 'conflict', conflictingPaths: ['src/shared.rs'] });

    // 2. Unknown-ownership task on fresh base T1 touching task-a's authored file MUST still return conflict
    const wsUnknown = await fx.workspaces.createWorkspace('task-u', treeT1);
    await writeFile(join(wsUnknown.targetDir, 'src/shared.rs'), 'unknown overwrite\n', 'utf8');
    const unknownOutcome = await fx.integrator.integrate({
      taskId: 'task-u',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: treeT1,
      candidateTreeOid: await wsUnknown.captureTree(),
      ownership: { taskId: 'task-u', declaredTargetFiles: [], unknownWritePolicy: 'exclusive-revalidate' },
      executionRefs: [],
      revalidateCombinedTree: async () => ({ ok: true }),
      revalidatePriorTask: async () => true,
    });
    expect(unknownOutcome).toMatchObject({ status: 'conflict', conflictingPaths: ['src/shared.rs'] });

    // 3. ABA revert (T0 -> T1 -> T0): worker from T0 MUST fail closed with conflict
    const wsRevert = await fx.workspaces.createWorkspace('task-c', treeT1);
    await rm(join(wsRevert.targetDir, 'src/shared.rs'));
    const resRevert = await fx.integrator.integrate({
      taskId: 'task-c',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: treeT1,
      candidateTreeOid: await wsRevert.captureTree(),
      ownership: { taskId: 'task-c', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidatePriorTask: async () => true,
    });
    expect(resRevert.status).toBe('integrated');
    if (resRevert.status !== 'integrated') throw new Error('expected integrated');
    expect(resRevert.newIntegratedTreeOid).toBe(fx.baseTreeOid);

    const abaOutcome = await fx.integrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: await wsStale.captureTree(),
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidatePriorTask: async () => true,
    });
    expect(abaOutcome).toMatchObject({ status: 'conflict', conflictingPaths: ['src/shared.rs'] });

    await wsA.cleanup();
    await wsStale.cleanup();
    await wsUnknown.cleanup();
    await wsRevert.cleanup();

    // 4. Native-Git baseGitCommit lineage check (allows post-owner commit, rejects pre-owner/missing/mismatched)
    const fxGit = await setupFixture();
    const native = await NativeGitRun.open({
      targetRoot: fxGit.targetDir,
      stateDir: fxGit.stateDir,
      projectName: 'iso-test',
      autoInit: true,
      authorName: 'AAMF Test',
      authorEmail: 'test@aamf.local',
    }, false);
    const gitChanges = new TargetChangeSetManager(native.controlDir, fxGit.stateDir, new Logger({ logDir: join(fxGit.root, 'git-logs'), level: 'error', console: false }), undefined, native);
    const verified = await native.verified();
    await gitChanges.materializeTreeToDirectory(verified.tree, native.controlDir, verified.commit);
    await fxGit.checkpoint.recordVerifiedEpochAnchor({
      epochIndex: -1,
      treeOid: verified.tree,
      gitFingerprint: await gitChanges.captureGitMetadataFingerprint(),
      planFingerprint: fxGit.planFp,
      recordedAt: new Date().toISOString(),
    });
    const tip0 = await native.beginEpoch(0, fxGit.planFp);
    await replayGitEpoch(fxGit.checkpoint, gitChanges, tip0);
    const gitWs = new IsolatedWorkspaceManager(gitChanges, fxGit.stateDir, native.controlDir, fxGit.sourceDir);
    const gitIntegrator = new SingleWriterIntegrator(native.controlDir, fxGit.stateDir, gitChanges, fxGit.checkpoint);

    const gWsA = await gitWs.createWorkspace('task-a', tip0.tree, tip0.commit);
    await writeFile(join(gWsA.targetDir, 'src/shared.rs'), 'pub fn a() {}\n', 'utf8');
    const gResA = await gitIntegrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip0.tree,
      baseGitCommit: tip0.commit,
      candidateTreeOid: await gWsA.captureTree(),
      verifiedReadPaths: ['src/shared.rs'],
      ownership: { taskId: 'task-a', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
    });
    expect(gResA.status).toBe('integrated');
    const tip1 = (await native.currentEpoch())!;

    const gWsC = await gitWs.createWorkspace('task-c', tip1.tree, tip1.commit);
    await writeFile(join(gWsC.targetDir, 'src/other.rs'), 'pub fn other() {}\n', 'utf8');
    const gResC = await gitIntegrator.integrate({
      taskId: 'task-c',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip1.tree,
      baseGitCommit: tip1.commit,
      candidateTreeOid: await gWsC.captureTree(),
      ownership: { taskId: 'task-c', declaredTargetFiles: ['src/other.rs'] },
      executionRefs: [],
    });
    expect(gResC.status).toBe('integrated');
    const tip2 = (await native.currentEpoch())!;

    const gWsB = await gitWs.createWorkspace('task-b', tip1.tree, tip1.commit);
    await writeFile(join(gWsB.targetDir, 'src/shared.rs'), 'pub fn a() {}\npub fn b() {}\n', 'utf8');
    const gCandB = await gWsB.captureTree();

    // Missing baseGitCommit -> conflict
    expect(await gitIntegrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip1.tree,
      candidateTreeOid: gCandB,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async () => ({ ok: true }),
      revalidatePriorTask: async () => true,
    })).toMatchObject({ status: 'conflict', conflictingPaths: ['src/shared.rs'] });

    // Pre-owner baseGitCommit -> conflict
    const gWsPre = await gitWs.createWorkspace('task-b', tip0.tree, tip0.commit);
    await writeFile(join(gWsPre.targetDir, 'src/shared.rs'), 'pre-owner\n', 'utf8');
    expect(await gitIntegrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip0.tree,
      baseGitCommit: tip0.commit,
      candidateTreeOid: await gWsPre.captureTree(),
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async () => ({ ok: true }),
      revalidatePriorTask: async () => true,
    })).toMatchObject({ status: 'conflict', conflictingPaths: ['src/shared.rs'] });

    // Mismatched tip commit vs older tree -> conflict
    expect(await gitIntegrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip1.tree,
      baseGitCommit: tip2.commit,
      candidateTreeOid: gCandB,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async () => ({ ok: true }),
      revalidatePriorTask: async () => true,
    })).toMatchObject({ status: 'conflict', conflictingPaths: ['src/shared.rs'] });

    // Valid post-owner baseGitCommit (tip1, with disjoint drift to tip2) -> integrated!
    const gResB = await gitIntegrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip1.tree,
      baseGitCommit: tip1.commit,
      candidateTreeOid: gCandB,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async () => ({ ok: true }),
      revalidatePriorTask: async () => true,
    });
    expect(gResB.status).toBe('integrated');

    // Valid extension directly on latest tip (baseGitCommit === open.gitIntegratedCommit) -> integrated!
    const tip3 = (await native.currentEpoch())!;
    const gWsD = await gitWs.createWorkspace('task-d', tip3.tree, tip3.commit);
    await writeFile(join(gWsD.targetDir, 'src/shared.rs'), 'pub fn a() {}\npub fn b() {}\npub fn d() {}\n', 'utf8');
    const gResD = await gitIntegrator.integrate({
      taskId: 'task-d',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip3.tree,
      baseGitCommit: tip3.commit,
      candidateTreeOid: await gWsD.captureTree(),
      ownership: { taskId: 'task-d', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidatePriorTask: async () => true,
    });
    expect(gResD.status).toBe('integrated');

    await gWsA.cleanup();
    await gWsC.cleanup();
    await gWsB.cleanup();
    await gWsPre.cleanup();
    await gWsD.cleanup();
  });

  it('rejects fresh-base shared-file extension in Step 3 when revalidatePriorTask is omitted and fails closed in Native Git after runExclusiveRepair + re-integration', { timeout: 20_000 }, async () => {
    // 1. Step 3 rejects with 'conflict' when revalidatePriorTask is omitted even on a fresh base
    const fx = await setupFixture();
    const wsA = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    await writeFile(join(wsA.targetDir, 'src/shared.rs'), 'pub fn a() {}\n', 'utf8');
    const resA = await fx.integrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: await wsA.captureTree(),
      ownership: { taskId: 'task-a', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
    });
    expect(resA.status).toBe('integrated');
    if (resA.status !== 'integrated') throw new Error('expected integrated');
    const wsB = await fx.workspaces.createWorkspace('task-b', resA.newIntegratedTreeOid);
    await writeFile(join(wsB.targetDir, 'src/shared.rs'), 'pub fn a() {}\npub fn b() {}\n', 'utf8');
    const noRevalOutcome = await fx.integrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: resA.newIntegratedTreeOid,
      candidateTreeOid: await wsB.captureTree(),
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
    });
    expect(noRevalOutcome).toMatchObject({ status: 'conflict', conflictingPaths: ['src/shared.rs'] });
    await wsA.cleanup();
    await wsB.cleanup();

    // 2. Native Git: runExclusiveRepair -> task-a re-integration overwrites slot 0 in place;
    //    both stale-base and fresh-base shared-file extensions must fail closed when chronological
    //    chain / repair-after-live-task / tip-commit invariants are broken.
    const fxGit = await setupFixture();
    const native = await NativeGitRun.open({
      targetRoot: fxGit.targetDir,
      stateDir: fxGit.stateDir,
      projectName: 'iso-test',
      autoInit: true,
      authorName: 'AAMF Test',
      authorEmail: 'test@aamf.local',
    }, false);
    const gitChanges = new TargetChangeSetManager(
      native.controlDir,
      fxGit.stateDir,
      new Logger({ logDir: join(fxGit.root, 'git-repair-logs'), level: 'error', console: false }),
      undefined,
      native,
    );
    const verified = await native.verified();
    await gitChanges.materializeTreeToDirectory(verified.tree, native.controlDir, verified.commit);
    await fxGit.checkpoint.recordVerifiedEpochAnchor({
      epochIndex: -1,
      treeOid: verified.tree,
      gitFingerprint: await gitChanges.captureGitMetadataFingerprint(),
      planFingerprint: fxGit.planFp,
      recordedAt: new Date().toISOString(),
    });
    const tip0 = await native.beginEpoch(0, fxGit.planFp);
    await replayGitEpoch(fxGit.checkpoint, gitChanges, tip0);
    const gitWs = new IsolatedWorkspaceManager(gitChanges, fxGit.stateDir, native.controlDir, fxGit.sourceDir);
    const gitIntegrator = new SingleWriterIntegrator(native.controlDir, fxGit.stateDir, gitChanges, fxGit.checkpoint);

    // 2a. task-a integrates src/shared.rs (T0 -> T1)
    const gWsA1 = await gitWs.createWorkspace('task-a', tip0.tree, tip0.commit);
    await writeFile(join(gWsA1.targetDir, 'src/shared.rs'), 'v1\n', 'utf8');
    expect((await gitIntegrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip0.tree,
      baseGitCommit: tip0.commit,
      candidateTreeOid: await gWsA1.captureTree(),
      ownership: { taskId: 'task-a', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
    })).status).toBe('integrated');

    // 2b. runExclusiveRepair invalidates task-a and advances (T1 -> T2)
    await gitIntegrator.runExclusiveRepair({
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      repairId: 'repair-1',
      taskIds: ['task-a'],
      mutate: async dir => {
        await writeFile(join(dir, 'src/shared.rs'), 'v2\n', 'utf8');
      },
    });
    const tip2 = (await native.currentEpoch())!;

    // 2c. Stale worker task-b starts from tip2 (before task-a re-integrates)
    const gWsStaleB = await gitWs.createWorkspace('task-b', tip2.tree, tip2.commit);
    await writeFile(join(gWsStaleB.targetDir, 'src/shared.rs'), 'stale-b\n', 'utf8');
    const staleCandB = await gWsStaleB.captureTree();

    // 2d. task-a re-integrates from tip2 (T2 -> T3), overwriting receipt slot 0 before repair at slot 1
    const gWsA2 = await gitWs.createWorkspace('task-a', tip2.tree, tip2.commit);
    await writeFile(join(gWsA2.targetDir, 'src/shared.rs'), 'v3\n', 'utf8');
    expect((await gitIntegrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip2.tree,
      baseGitCommit: tip2.commit,
      candidateTreeOid: await gWsA2.captureTree(),
      ownership: { taskId: 'task-a', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
    })).status).toBe('integrated');
    const tip3 = (await native.currentEpoch())!;

    const openAfterReint = fxGit.checkpoint.getState().openEpochRecovery!;
    expect(openAfterReint.receipts[0]?.kind).toBe('task');
    expect(openAfterReint.receipts[1]?.kind).toBe('repair');
    expect(openAfterReint.receipts[1]?.gitCommit).not.toBe(openAfterReint.gitIntegratedCommit);

    // 2e. Stale worker from tip2 fails closed with conflict
    expect(await gitIntegrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip2.tree,
      baseGitCommit: tip2.commit,
      candidateTreeOid: staleCandB,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async () => ({ ok: true }),
      revalidatePriorTask: async () => true,
    })).toMatchObject({ status: 'conflict', conflictingPaths: ['src/shared.rs'] });

    // 2f. Fresh-base worker from tip3 also fails closed because receipts are out of chronological order
    const gWsFreshB = await gitWs.createWorkspace('task-b', tip3.tree, tip3.commit);
    await writeFile(join(gWsFreshB.targetDir, 'src/shared.rs'), 'v3\nfresh-b\n', 'utf8');
    expect(await gitIntegrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip3.tree,
      baseGitCommit: tip3.commit,
      candidateTreeOid: await gWsFreshB.captureTree(),
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidatePriorTask: async () => true,
    })).toMatchObject({ status: 'conflict', conflictingPaths: ['src/shared.rs'] });

    // 2g. Even if task-b reverts src/shared.rs back to tip2 bytes via allowedSharedPaths (so concurrentDrift
    //     is false and last receipt commit matches gitIntegratedCommit), stale worker from tip2 MUST still
    //     fail closed because the receipt chain is non-contiguous and repair follows a live task receipt.
    const gWsRevertB = await gitWs.createWorkspace('task-b', tip3.tree, tip3.commit);
    await writeFile(join(gWsRevertB.targetDir, 'src/shared.rs'), 'v2\n', 'utf8');
    const revertCandB = await gWsRevertB.captureTree();
    expect((await gitIntegrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip3.tree,
      baseGitCommit: tip3.commit,
      candidateTreeOid: revertCandB,
      verifiedWorkerTreeOid: revertCandB,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/b.rs'], allowedSharedPaths: ['src/shared.rs'] },
      executionRefs: [],
      revalidatePriorTask: async () => true,
    })).status).toBe('integrated');

    expect(await gitIntegrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fxGit.planFp,
      baseTreeOid: tip2.tree,
      baseGitCommit: tip2.commit,
      candidateTreeOid: staleCandB,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidateCombinedTree: async () => ({ ok: true }),
      revalidatePriorTask: async () => true,
    })).toMatchObject({ status: 'conflict', conflictingPaths: ['src/shared.rs'] });

    await gWsA1.cleanup();
    await gWsA2.cleanup();
    await gWsStaleB.cleanup();
    await gWsFreshB.cleanup();
    await gWsRevertB.cleanup();
  });

  it('revalidates transitive dependent C when A modified shared file F via allowedSharedPaths and B later extends F', async () => {
    const fx = await setupFixture();
    const scope = new EpochContractScope(
      [
        { id: 'task-a', name: 'A', dependencies: [], targetFiles: ['src/a.rs'] },
        { id: 'task-c', name: 'C', dependencies: ['task-a'], targetFiles: ['src/c.rs'] },
        { id: 'task-b', name: 'B', dependencies: [], targetFiles: ['src/shared.rs'] },
        { id: 'task-d', name: 'D', dependencies: [], targetFiles: ['src/d.rs'] },
      ],
      fx.targetDir,
    );
    const scopedIntegrator = new SingleWriterIntegrator(
      fx.targetDir,
      fx.stateDir,
      fx.targetChanges,
      fx.checkpoint,
      scope,
    );

    // 1. task-a modifies src/a.rs and shared file src/shared.rs via allowedSharedPaths (no verifiedReadPaths)
    const wsA = await fx.workspaces.createWorkspace('task-a', fx.baseTreeOid);
    await writeFile(join(wsA.targetDir, 'src/a.rs'), 'pub fn a() {}\n', 'utf8');
    await writeFile(join(wsA.targetDir, 'src/shared.rs'), 'pub fn from_a() {}\n', 'utf8');
    const candA = await wsA.captureTree();
    const resA = await scopedIntegrator.integrate({
      taskId: 'task-a',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: fx.baseTreeOid,
      candidateTreeOid: candA,
      verifiedWorkerTreeOid: candA,
      ownership: {
        taskId: 'task-a',
        declaredTargetFiles: ['src/a.rs'],
        allowedSharedPaths: ['src/shared.rs'],
      },
      executionRefs: [],
    });
    expect(resA.status).toBe('integrated');
    if (resA.status !== 'integrated') throw new Error('expected integrated');
    const treeA = resA.newIntegratedTreeOid;
    expect(resA.receipt.validationPaths).toBeUndefined();

    // 2. task-c (dependent of task-a) integrates on treeA
    const wsC = await fx.workspaces.createWorkspace('task-c', treeA);
    await writeFile(join(wsC.targetDir, 'src/c.rs'), 'pub fn c() { crate::a::a(); }\n', 'utf8');
    const candC = await wsC.captureTree();
    const resC = await scopedIntegrator.integrate({
      taskId: 'task-c',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: treeA,
      candidateTreeOid: candC,
      verifiedWorkerTreeOid: candC,
      ownership: { taskId: 'task-c', declaredTargetFiles: ['src/c.rs'] },
      executionRefs: [],
    });
    expect(resC.status).toBe('integrated');
    if (resC.status !== 'integrated') throw new Error('expected integrated');
    const treeC = resC.newIntegratedTreeOid;

    // 3. Disjoint task-d integrates on treeC
    const wsD = await fx.workspaces.createWorkspace('task-d', treeC);
    await writeFile(join(wsD.targetDir, 'src/d.rs'), 'pub fn d() {}\n', 'utf8');
    const candD = await wsD.captureTree();
    const resD = await scopedIntegrator.integrate({
      taskId: 'task-d',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: treeC,
      candidateTreeOid: candD,
      verifiedWorkerTreeOid: candD,
      ownership: { taskId: 'task-d', declaredTargetFiles: ['src/d.rs'] },
      executionRefs: [],
    });
    expect(resD.status).toBe('integrated');
    if (resD.status !== 'integrated') throw new Error('expected integrated');
    const treeD = resD.newIntegratedTreeOid;

    // 4. task-b extends src/shared.rs on treeD -> MUST revalidate BOTH task-a and transitive dependent task-c (not task-d)
    const wsB = await fx.workspaces.createWorkspace('task-b', treeD);
    await writeFile(join(wsB.targetDir, 'src/shared.rs'), 'pub fn from_a() {}\npub fn from_b() {}\n', 'utf8');
    const candB = await wsB.captureTree();
    const checkedPriorIds: string[] = [];
    const resB = await scopedIntegrator.integrate({
      taskId: 'task-b',
      epochIndex: 0,
      planFingerprint: fx.planFp,
      baseTreeOid: treeD,
      candidateTreeOid: candB,
      verifiedWorkerTreeOid: candB,
      ownership: { taskId: 'task-b', declaredTargetFiles: ['src/shared.rs'] },
      executionRefs: [],
      revalidatePriorTask: async receipt => {
        checkedPriorIds.push(...receipt.taskIds);
        return true;
      },
    });
    expect(resB.status).toBe('integrated');
    if (resB.status !== 'integrated') throw new Error('expected integrated');
    expect(checkedPriorIds.sort()).toEqual(['task-a', 'task-c']);

    const open = fx.checkpoint.getState().openEpochRecovery!;
    expect(open.receipts.find(r => r.taskIds.includes('task-a'))?.validatedTreeOid).toBe(resB.newIntegratedTreeOid);
    expect(open.receipts.find(r => r.taskIds.includes('task-c'))?.validatedTreeOid).toBe(resB.newIntegratedTreeOid);
    expect(open.receipts.find(r => r.taskIds.includes('task-d'))?.validatedTreeOid).toBe(treeD);

    await wsA.cleanup();
    await wsC.cleanup();
    await wsD.cleanup();
    await wsB.cleanup();
  });
});
