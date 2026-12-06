import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CheckpointManager,
  computeEpochPlanFingerprint,
  type FrozenEpochPlanEntry,
} from '../../src/core/checkpoint.js';
import { TargetChangeSetManager } from '../../src/core/target-change-set.js';
import { IsolatedWorkspaceManager } from '../../src/core/isolated-workspace.js';
import { SingleWriterIntegrator } from '../../src/core/single-writer-integrator.js';
import {
  WorkspaceIsolationError,
  assertBackendIsolationEnforceable,
  buildMacOsSandboxProfile,
  isMacOsSandboxAvailable,
} from '../../src/core/workspace-isolation.js';
import { toFrameworkInvocation } from '../../src/core/agent-launcher.js';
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
  const progressDir = join(root, 'progress');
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
      executionRefs: [],
      mutate: async (dir) => {
        await writeFile(join(dir, 'src', 'a.rs'), 'pub fn a() -> i32 { 10 }\n', 'utf8');
        await writeFile(join(dir, 'src', 'lib.rs'), '// repaired barrel\npub mod a;\n', 'utf8');
      },
    });

    expect(repair.changedPaths).toEqual(['src/a.rs', 'src/lib.rs']);
    expect(repair.impactedReceiptIds).toContain('phase-4-epoch-0-task-task-a');
    expect(repair.impactedTaskIds).toEqual(['task-a']);
    expect(getGitHeadAndIndex(fx.targetDir).head).toBe(fx.initialHead);

    await wsA.cleanup();
  });
});
