import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../../src/config/loader.js';
import { CheckpointManager, type CheckpointState } from '../../src/core/checkpoint.js';
import { MigrationRuntime } from '../../src/core/runtime.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { fileExists } from '../../src/util/fs.js';
import { ScriptedAgentLauncher } from '../helpers/scripted-agent-launcher.js';
import { openReadOnly, listFiles } from '@jafreck/lore';
import { makeAgentResult } from '../helpers/mocks.js';
import type { AgentInvocation, MigrationTask } from '../../src/agents/types.js';
import { TargetChangeSetManager } from '../../src/core/target-change-set.js';
import { NativeGitRun } from '../../src/core/native-git-run.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function createFixture(options: { git?: boolean; executionMode?: 'per-task' | 'sync-epoch' } = {}): Promise<{ root: string; configPath: string; targetDir: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aamf-no-network-flow-')));
  temporaryRoots.push(root);
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  await mkdir(join(sourceDir, 'excluded'), { recursive: true });
  await writeFile(
    join(sourceDir, 'calculator.py'),
    'def add(left: int, right: int) -> int:\n    return left + right\n',
    'utf-8',
  );
  await writeFile(
    join(sourceDir, 'main.py'),
    [
      'from calculator import add',
      '',
      'def main() -> None:',
      '    print(add(2, 3))',
      '',
      'if __name__ == "__main__":',
      '    main()',
      '',
    ].join('\n'),
    'utf-8',
  );
  await writeFile(join(sourceDir, 'excluded', 'generated.py'), 'SECRET = "ignored"\n', 'utf-8');
  execFileSync('git', ['init', '--quiet'], { cwd: sourceDir });
  execFileSync('git', ['config', 'user.name', 'AAMF Test'], { cwd: sourceDir });
  execFileSync('git', ['config', 'user.email', 'aamf-test@local.invalid'], { cwd: sourceDir });
  execFileSync('git', ['add', '-A'], { cwd: sourceDir });
  execFileSync('git', ['commit', '--quiet', '-m', 'fixture'], { cwd: sourceDir });

  const configPath = join(root, 'migration.config.json');
  await writeFile(configPath, JSON.stringify({
    projectName: 'no-network-flow',
    source: {
      path: './source',
      language: 'python',
      entryPoints: ['main.py'],
      excludePatterns: ['excluded/**'],
    },
    target: {
      language: 'typescript',
      framework: 'none',
      outputPath: './target',
      git: {
        enabled: options.git ?? false,
        autoInit: true,
        commitPerTask: true,
        allowEmptyTaskCommits: false,
      },
    },
    agent: {
      runtime: 'copilot',
      cliCommand: 'must-not-run',
      model: 'scripted',
      timeout: 5_000,
      invocationDelayMs: 0,
    },
    kb: {
      reuse: false,
      logLevel: 'error',
      embeddings: { enabled: false },
      execution: { allowSubprocessExecution: true },
    },
    execution: {
      maxParallelAgents: 2,
      maxRetriesPerTask: 1,
      buildConcurrency: 1,
    },
    pipeline: {
      maxLinesPerTask: 500,
      migration: {
        mode: options.executionMode ?? 'per-task',
        qualityPolicy: 'strict',
      },
      idiomaticRefactor: { enabled: false },
    },
    environment: { inheritShellPath: false, extraPath: [] },
  }, null, 2), 'utf-8');

  return { root, configPath, targetDir };
}

function git(targetDir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: targetDir, encoding: 'utf-8' }).trim();
}

async function initializeTargetRepository(targetDir: string): Promise<string> {
  await mkdir(targetDir, { recursive: true });
  git(targetDir, 'init', '--quiet');
  git(targetDir, 'config', 'user.name', 'AAMF Test');
  git(targetDir, 'config', 'user.email', 'aamf-test@local.invalid');
  await writeFile(join(targetDir, '.gitignore'), 'node_modules/\n', 'utf-8');
  await writeFile(join(targetDir, 'baseline.ts'), 'export const baseline = 1;\n', 'utf-8');
  git(targetDir, 'add', '-A');
  git(targetDir, 'commit', '--quiet', '-m', 'baseline');
  return git(targetDir, 'rev-parse', 'HEAD');
}

describe('deterministic no-network full flow', () => {
  it('rejects native state inside the operator checkout before even creating logs or locks', async () => {
    const fixture = await createFixture({ git: true, executionMode: 'sync-epoch' });
    const base = await initializeTargetRepository(fixture.targetDir);
    const config = structuredClone(await loadConfig(fixture.configPath));
    config.pipeline.migration.epochs.scheduler = 'ready-dag';
    const file = join(fixture.targetDir, 'project.json');
    await writeFile(file, JSON.stringify(config));
    const runtime = new MigrationRuntime({ createAgentLauncher: () => new ScriptedAgentLauncher() });
    await expect(runtime.initialize({ configPath: file })).rejects.toThrow(/overlap|separate/);
    expect(await fileExists(join(fixture.targetDir, '.aamf'))).toBe(false);
    expect(git(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(base);
  });

  it('saves corrected output on the same integration base and seals per-unit tests for earlier work after quarantine', { timeout: 90_000 }, async () => {
    const fixture = await createFixture({ git: true, executionMode: 'sync-epoch' });
    await initializeTargetRepository(fixture.targetDir);
    const config = structuredClone(await loadConfig(fixture.configPath));
    config.execution.maxRetriesPerTask = 2;
    config.pipeline.migration.onTaskExhaustion = 'quarantine';
    config.pipeline.migration.testWriterScope = 'per-unit';
    Object.assign(config.pipeline.migration.epochs, { scheduler: 'ready-dag', levelsPerSync: 2, preferCompilationUnitClosure: false });
    await writeFile(fixture.configPath, JSON.stringify(config));
    const paths = buildRuntimePaths(fixture.root, config.projectName);
    const launcher = new ScriptedAgentLauncher({
      fail: inv => inv.workItemId === 'C' && ['code-migrator', 'parity-failure-resolver'].includes(inv.agent) ? 'fixture failure' : undefined,
    });
    const run = async (phase: number, resume = false) => {
      const runtime = new MigrationRuntime({ createAgentLauncher: () => launcher });
      await runtime.initialize({ configPath: fixture.configPath, phase, resume, silentConsole: true });
      return runtime.run();
    };
    expect((await run(3)).success).toBe(true);
    const tasks: MigrationTask[] = ['A', 'B', 'C'].map((id, i, all) => ({
      id, name: id, compilationUnit: 'core', sourceFiles: ['calculator.py'], targetFiles: [`${id}.ts`], dependencies: i ? [all[i - 1]!] : [],
      ...(id === 'A' ? { facadeFiles: ['B.ts'] } : {}),
      complexity: 'simple', description: id, knowledgeBaseRef: 'index.md', acceptanceCriteria: [], parityChecks: [],
    }));
    await writeFile(join(paths.artifactsPlanningDir, 'tasks-merged.json'), JSON.stringify(tasks));
    let bGenerated = 0, rejected = 0;
    const stop = vi.spyOn(NativeGitRun.prototype, 'publishVerified');
    const launch = launcher.launchAgent.bind(launcher);
    vi.spyOn(launcher, 'launchAgent').mockImplementation(async inv => {
      const result = await launch(inv);
      if (inv.agent === 'test-writer' && inv.workItemId === 'epoch-1-unit-core') {
        stop.mockRejectedValueOnce(new Error('test interruption: accepted final gate before public CAS'));
      }
      if (inv.agent === 'code-migrator' && inv.workItemId === 'B' && ++bGenerated === 1) {
        await writeFile(join(inv.extensions!.workingDirectory!, 'B.ts'), 'incorrect for A');
      }
      if (inv.agent === 'code-migrator' && inv.workItemId === 'A') {
        const modules = join(inv.extensions!.workingDirectory!, 'node_modules');
        await mkdir(modules);
        await writeFile(join(modules, 'worker-only'), 'not in the candidate');
      }
      if (inv.agent === 'parity-verifier' && inv.workItemId === 'A') {
        expect(await fileExists(join(inv.extensions!.workingDirectory!, 'node_modules', 'worker-only'))).toBe(false);
        const b = await readFile(join(inv.extensions!.workingDirectory!, 'B.ts'), 'utf8').catch(() => undefined);
        if (b === 'incorrect for A') {
          ++rejected;
          result.extensions.structuredOutput = { status: 'completed', parity: 'fail', issues: [] };
        }
      }
      return result;
    });
    try { expect((await run(4, true)).success).toBe(false); } finally { stop.mockRestore(); }
    const native = (await NativeGitRun.inspect({ targetRoot: fixture.targetDir, stateDir: paths.stateDir,
      projectName: config.projectName, ...config.target.git }))!;
    const previous = await native.verified();
    const graph = join(paths.artifactsPlanningDir, 'tasks-merged.json');
    await writeFile(graph, JSON.stringify(tasks.map(t => ({ ...t, targetFiles: ['changed.ts'] }))));
    await expect(run(4, true)).rejects.toThrow(/task graph differs/);
    expect(await native.verified()).toEqual(previous);
    await writeFile(graph, JSON.stringify(tasks));
    const migration = await run(4, true);
    const checkpoint = JSON.parse(await readFile(paths.checkpointFile, 'utf8')) as CheckpointState;
    expect(checkpoint.completedTasks, JSON.stringify(migration.phases)).toEqual(['A', 'B']);
    expect(checkpoint.quarantinedTasks?.map(q => q.taskId)).toEqual(['C']);
    expect(bGenerated).toBe(2);
    expect(rejected).toBe(1);
    const seals = (await native.verifiedHistory()).filter(r => r.epochSeal);
    expect(seals.map(r => r.taskIds)).toEqual([['A', 'B'], []]);
    expect(seals[1]!.changedPaths).toContain('tests/epoch-1-unit-core.test.ts');
    expect(await native.currentEpoch()).toBeUndefined();
    expect(git(fixture.targetDir, 'show', `${native.verifiedRef}:B.ts`)).toContain('export const B');
    expect(await fileExists(join(fixture.targetDir, 'B.ts'))).toBe(false);
  });

  it('releases a dependent from its Git integration while an unrelated worker is still generating', { timeout: 60_000 }, async () => {
    const fixture = await createFixture({ git: true, executionMode: 'sync-epoch' });
    const config = structuredClone(await loadConfig(fixture.configPath));
    config.pipeline.migration.epochs.scheduler = 'ready-dag';
    config.pipeline.migration.epochs.levelsPerSync = 4;
    await writeFile(fixture.configPath, JSON.stringify(config));
    const launcher = new ScriptedAgentLauncher();
    const run = async (phase: number, resume = false) => {
      const rt = new MigrationRuntime({ createAgentLauncher: () => launcher });
      await rt.initialize({ configPath: fixture.configPath, phase, resume, silentConsole: true });
      return rt.run();
    };
    const planning = await run(3);
    expect(planning.success, JSON.stringify(planning.phases)).toBe(true);
    const paths = buildRuntimePaths(fixture.root, config.projectName);
    const tasks: MigrationTask[] = ['slow', 'needed', 'child'].map(id => ({
      id, name: id, sourceFiles: ['calculator.py'], targetFiles: [`${id}.ts`], dependencies: id === 'child' ? ['needed'] : [],
      complexity: 'simple', description: id, knowledgeBaseRef: 'index.md', acceptanceCriteria: [], parityChecks: [],
    }));
    const graph = join(paths.artifactsPlanningDir, 'tasks-merged.json');
    await writeFile(graph, JSON.stringify(tasks));
    const bound = vi.spyOn(NativeGitRun.prototype, 'bindTaskGraph').mockImplementationOnce(async function (this: NativeGitRun, digest) {
      bound.mockRestore();
      await this.bindTaskGraph(digest);
      throw new Error('test interruption: graph bound before Cadre froze the plan');
    });
    try { expect((await run(4, true)).success).toBe(false); } finally { bound.mockRestore(); }
    await writeFile(graph, '[]');
    const empty = await run(4, true);
    expect(empty.success).toBe(false);
    expect(JSON.stringify(empty.phases)).toMatch(/task graph digest/);
    await writeFile(graph, JSON.stringify(tasks));
    const release = Promise.withResolvers<void>(), events: string[] = [];
    const launch = launcher.launchAgent.bind(launcher);
    vi.spyOn(launcher, 'launchAgent').mockImplementation(async inv => {
      if (inv.agent === 'code-migrator') {
        events.push(`start-${inv.workItemId}`);
        if (inv.workItemId === 'slow') await release.promise;
        if (inv.workItemId === 'child') {
          expect(git(inv.extensions!.workingDirectory!, 'show', 'HEAD:needed.ts')).toContain('export const needed');
          release.resolve();
        }
        events.push(`write-${inv.workItemId}`);
      }
      return launch(inv);
    });
    const timeout = setTimeout(() => release.resolve(), 20_000);
    try {
      const migration = await run(4, true);
      expect(migration.success, JSON.stringify(migration.phases)).toBe(true);
      expect(events.indexOf('start-slow')).toBeLessThan(events.indexOf('start-child'));
      expect(events.indexOf('start-child')).toBeLessThan(events.indexOf('write-slow'));
      const native = (await NativeGitRun.inspect({ targetRoot: fixture.targetDir, stateDir: paths.stateDir,
        projectName: config.projectName, ...config.target.git }))!;
      for (const { id } of tasks) expect(git(fixture.targetDir, 'show', `${native.verifiedRef}:${id}.ts`)).toContain(`export const ${id}`);
      expect((await native.verifiedHistory()).filter(r => r.epochSeal)).toHaveLength(1);
    } finally { clearTimeout(timeout); release.resolve(); }
  });

  it.each(['integrated', 'epoch'] as const)('uses Git worktrees and recovers saved/integrated/verified transitions (%s)', { timeout: 90_000 }, async resumeMode => {
    const fixture = await createFixture({ git: true, executionMode: 'sync-epoch' });
    const operatorHead = await initializeTargetRepository(fixture.targetDir);
    const config = structuredClone(await loadConfig(fixture.configPath));
    config.pipeline.migration.epochs.scheduler = 'ready-dag';
    await writeFile(fixture.configPath, JSON.stringify(config));
    const paths = buildRuntimePaths(fixture.root, config.projectName);
    const opts = { targetRoot: fixture.targetDir, stateDir: paths.stateDir, projectName: config.projectName, ...config.target.git };
    const run = async (phase: number | undefined, agent: ScriptedAgentLauncher, resume?: 'integrated' | 'epoch', stopAtEpochBoundary = false) => {
      const runtime = new MigrationRuntime({ createAgentLauncher: () => agent });
      await runtime.initialize({ configPath: fixture.configPath, silentConsole: true, phase, resume, stopAtEpochBoundary });
      return runtime.run();
    };
    const planning = await run(3, new ScriptedAgentLauncher());
    expect(planning.success, JSON.stringify(planning.phases)).toBe(true);
    const native = (await NativeGitRun.inspect(opts))!;
    const baseline = await native.verified();
    expect(baseline.commit).not.toBe(operatorHead);
    expect(git(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(operatorHead);
    expect(await fileExists(join(paths.stateDir, 'shadow-git'))).toBe(false);
    await writeFile(join(fixture.targetDir, 'operator.txt'), 'staged by operator\n');
    git(fixture.targetDir, 'add', '--', 'operator.txt');
    await writeFile(join(fixture.targetDir, 'baseline.ts'), 'unstaged by operator\n');
    const userStatus = git(fixture.targetDir, '--no-optional-locks', 'status', '--porcelain');
    const index = await readFile(join(fixture.targetDir, '.git/index'));
    const tasks: MigrationTask[] = ['A', 'B'].map(id => ({
      id, name: `Migrate ${id}`, sourceFiles: ['calculator.py'], targetFiles: [`${id}.ts`], dependencies: id === 'B' ? ['A'] : [],
      complexity: 'simple', description: id, knowledgeBaseRef: 'index.md', acceptanceCriteria: [], parityChecks: [],
    }));
    await writeFile(join(paths.artifactsPlanningDir, 'tasks-merged.json'), JSON.stringify(tasks));
    const migrated: string[] = [];
    const launcher = () => new ScriptedAgentLauncher({ fail: inv => {
      if (inv.agent === 'code-migrator') {
        migrated.push(inv.workItemId);
        const worker = inv.extensions!.workingDirectory!;
        expect(git(worker, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(native.gitDir);
        expect(worker).not.toBe(fixture.targetDir);
      }
      return undefined;
    } });
    const stopAfterIntegration = vi.spyOn(NativeGitRun.prototype, 'integrate').mockImplementationOnce(async function (this: NativeGitRun, ...args) {
      stopAfterIntegration.mockRestore();
      await this.integrate(...args);
      throw new Error('test interruption: I advanced before Cadre');
    });
    try { expect((await run(4, launcher(), 'integrated')).success).toBe(false); } finally { stopAfterIntegration.mockRestore(); }
    const first = (await native.currentEpoch())!;
    expect((await native.integrations(first)).map(r => r.entry.taskIds)).toEqual([['A']]);
    expect(await native.verified()).toEqual(baseline);
    expect(migrated).toEqual(['A']);
    if (resumeMode === 'integrated') {
      const stale = join(paths.stateDir, 'workspaces', 'interrupted-worker', 'target');
      await native.attachWorktree(stale, first.tree, first.commit);
      await writeFile(fixture.configPath, JSON.stringify({ ...config, target: { ...config.target, language: 'python' } }));
      try {
        await expect(run(4, launcher(), 'integrated')).rejects.toThrow(/targetLanguage/);
        expect(await native.assertWorktree(stale)).toBe(first.tree);
      } finally { await writeFile(fixture.configPath, JSON.stringify(config)); }
      const original = await readFile(paths.checkpointFile);
      const edited = JSON.parse(original.toString()) as CheckpointState;
      edited.completedTasks = ['B'];
      await writeFile(paths.checkpointFile, JSON.stringify(edited));
      await expect(run(4, launcher(), 'integrated')).rejects.toThrow(/completed task accounting disagree/);
      await writeFile(paths.checkpointFile, original);
      expect(migrated).toEqual(['A']);
      const taskFile = join(paths.artifactsPlanningDir, 'tasks-merged.json');
      await writeFile(taskFile, JSON.stringify([{ ...tasks[0], targetFiles: ['changed-owner.ts'] }, tasks[1]]));
      const foreign = await run(4, launcher(), 'integrated');
      expect(foreign.success).toBe(false);
      expect(JSON.stringify(foreign.phases)).toMatch(/graph/i);
      expect(migrated).toEqual(['A']);
      await writeFile(taskFile, JSON.stringify(tasks));
    }
    const stopAfterSave = vi.spyOn(NativeGitRun.prototype, 'saveTask').mockImplementationOnce(async function (this: NativeGitRun, ...args) {
      stopAfterSave.mockRestore();
      await this.saveTask(...args);
      throw new Error('test interruption: B saved before parity');
    });
    try { expect((await run(4, launcher(), 'integrated')).success).toBe(false); } finally { stopAfterSave.mockRestore(); }
    expect(migrated).toEqual(['A', 'B']);
    if (resumeMode === 'epoch') {
      expect((await run(undefined, launcher(), 'epoch', true)).status).toBe('paused-at-boundary');
      expect(await native.currentEpoch()).toBeUndefined();
      expect(await native.verified()).toEqual(baseline);
    }
    const stopAfterSeal = vi.spyOn(NativeGitRun.prototype, 'publishVerified').mockImplementationOnce(async function (this: NativeGitRun, entry) {
      stopAfterSeal.mockRestore();
      await this.publishVerified(entry);
      throw new Error('test interruption: V advanced before acknowledgement');
    });
    try { expect((await run(4, launcher(), 'integrated')).success).toBe(false); } finally { stopAfterSeal.mockRestore(); }
    const verified = await native.verified();
    expect(verified.commit).not.toBe(baseline.commit);
    expect((await run(4, launcher(), 'integrated')).success).toBe(true);
    expect(await native.verified()).toEqual(verified);
    expect(migrated).toEqual(resumeMode === 'integrated' ? ['A', 'B'] : ['A', 'B', 'A', 'B']);
    expect(git(fixture.targetDir, 'rev-list', '--count', `${baseline.commit}..${native.verifiedRef}`)).toBe('1');
    expect(git(fixture.targetDir, 'show', '-s', '--format=%B', native.verifiedRef)).not.toContain(fixture.root);
    expect(git(fixture.targetDir, 'show', `${native.verifiedRef}:A.ts`)).toContain('export const A');
    expect(git(fixture.targetDir, 'show', `${native.verifiedRef}:B.ts`)).toContain('export const B');
    expect(git(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(operatorHead);
    expect(await readFile(join(fixture.targetDir, '.git/index'))).toEqual(index);
    const locator = join(paths.stateDir, 'native-git-run.json');
    await rename(locator, `${locator}.test-backup`);
    try {
      await expect(run(4, launcher(), 'integrated')).rejects.toThrow(/missing Git run locator/i);
      expect(await fileExists(join(paths.stateDir, 'shadow-git'))).toBe(false);
    } finally { await rename(`${locator}.test-backup`, locator); }
    expect(git(fixture.targetDir, '--no-optional-locks', 'status', '--porcelain')).toBe(userStatus);
    expect(await fileExists(join(fixture.targetDir, 'A.ts'))).toBe(false);
    expect((JSON.parse(await readFile(paths.checkpointFile, 'utf8')) as CheckpointState).completedTasks.sort()).toEqual(['A', 'B']);
    if (resumeMode === 'integrated') {
      const graph = join(paths.artifactsPlanningDir, 'tasks-merged.json');
      await writeFile(graph, '[]');
      try { await expect(run(undefined, launcher(), 'integrated')).rejects.toThrow(/task graph differs/); }
      finally { await writeFile(graph, JSON.stringify(tasks)); }
      const final = await run(undefined, launcher(), 'integrated');
      expect(final.success, JSON.stringify(final.phases)).toBe(true);
      expect(git(fixture.targetDir, 'show', `${native.verifiedRef}:tests/e2e/calculator.test.ts`)).toContain('scripted migration');
      expect(git(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(operatorHead);
      expect(await readFile(join(fixture.targetDir, '.git/index'))).toEqual(index);
    }
  });

  it.each(['one-task', 'two-batch'])('attests a real legacy %s staged checkpoint without inventing scheduler history', { timeout: 60_000 }, async shape => {
    const fixture = await createFixture({ executionMode: 'sync-epoch' });
    const paths = buildRuntimePaths(fixture.root, 'no-network-flow');
    const config = structuredClone(await loadConfig(fixture.configPath));
    config.pipeline.migration.epochs.levelsPerSync = 3;
    config.pipeline.migration.epochs.preferCompilationUnitClosure = false;
    await writeFile(fixture.configPath, JSON.stringify(config));
    const run = async (phase: number, launcher: ScriptedAgentLauncher, confirmLegacySettings = false) => {
      const rt = new MigrationRuntime({ createAgentLauncher: () => launcher });
      await rt.initialize({ configPath: fixture.configPath, resume: phase === 4, phase, confirmLegacySettings, silentConsole: true });
      return rt.run();
    };
    expect((await run(3, new ScriptedAgentLauncher())).success).toBe(true);
    const task: MigrationTask = { id: 'only', name: 'One staged task', sourceFiles: ['calculator.py'], targetFiles: ['only.ts'],
      dependencies: [], complexity: 'simple', description: 'Implement only', knowledgeBaseRef: 'index.md', acceptanceCriteria: [], parityChecks: [] };
    const tasks = [task, ...(shape === 'two-batch' ? [{ ...task, id: 'next', targetFiles: ['next.ts'], dependencies: ['only'] }] : [])];
    const taskIds = tasks.map(t => t.id);
    await writeFile(join(paths.artifactsPlanningDir, 'tasks-merged.json'), JSON.stringify(tasks));
    const first = new ScriptedAgentLauncher();
    expect((await run(4, first)).success).toBe(true);
    expect(first.invocations.filter(i => i.agent === 'code-migrator').map(i => i.workItemId)).toEqual(taskIds);
    const original = JSON.parse(await readFile(paths.checkpointFile, 'utf8')) as CheckpointState;
    expect(original.frozenEpochPlan?.map(e => e.taskIds)).toEqual([taskIds]);
    const { flowId, completedExecutionIds: ids } = original.subflowCheckpoints!['phase-4']!.snapshot;
    if (shape === 'one-task') {
      expect(ids).toEqual(expect.arrayContaining([`${flowId}/epoch-0-migrate`, `${flowId}/epoch-0-module-sync`]));
      expect(ids.some(id => id.includes('tasks-batch-'))).toBe(false);
    } else {
      expect(ids).toEqual(expect.arrayContaining([`${flowId}/epoch-0-tasks-batch-0-accept`, `${flowId}/epoch-0-tasks-batch-1-accept`]));
      expect(ids).not.toContain(`${flowId}/epoch-0-module-sync`);
    }
    expect(original.verifiedEpochAnchor?.epochIndex).toBe(0);
    const legacy = structuredClone(original);
    delete legacy.frozenEpochPlanMetadata; // The actual old serialization did not record the scheduler.
    const checkpoint = (state: CheckpointState) => writeFile(paths.checkpointFile, JSON.stringify(state));
    const candidates: Array<[string, string[]]> = [
      ['unknown scheduler', []], ['unknown scheduler', [`${flowId}/epoch-0-start`, `${flowId}/epoch-0-commit`]],
      ['unknown scheduler', [`${flowId}/epoch-0-migrate/only`]],
      ['contradictory ready-DAG', [...ids, `${flowId}/epoch-0-task-only-integrate`]],
      ['outside the frozen epoch plan', [...ids, `${flowId}/epoch-2-module-sync`]],
      ['outside the owning subflow', [...ids, 'unrelated/epoch-0-module-sync']],
      ['outside a frozen epoch node', [...ids, `${flowId}/unrelated/epoch-0-module-sync`]],
      ['batch outside its frozen epoch', [`${flowId}/epoch-0-tasks-batch-${shape === 'one-task' ? 0 : 2}-accept`]],
    ];
    for (const [reason, evidence] of candidates) {
      const unproven = structuredClone(legacy);
      unproven.subflowCheckpoints!['phase-4']!.snapshot.completedExecutionIds = evidence;
      await checkpoint(unproven);
      const refused = new ScriptedAgentLauncher();
      await expect(run(4, refused, true)).rejects.toThrow(new RegExp(reason));
      expect(refused.invocations).toEqual([]);
      expect((JSON.parse(await readFile(paths.checkpointFile, 'utf8')) as CheckpointState).frozenEpochPlanMetadata).toBeUndefined();
    }
    const foreign = structuredClone(legacy);
    const snapshot = foreign.subflowCheckpoints!['phase-4']!.snapshot;
    snapshot.flowId = `another-migration/${flowId}`;
    snapshot.completedExecutionIds = ids.map(id => `another-migration/${id}`);
    await checkpoint(foreign);
    await expect(run(4, new ScriptedAgentLauncher(), true)).rejects.toThrow(/wrong Phase 4 subflow identity/);
    await checkpoint(legacy);
    const resumed = new ScriptedAgentLauncher();
    expect((await run(4, resumed, true)).success).toBe(true);
    expect(resumed.invocations).toEqual([]);
    const adopted = JSON.parse(await readFile(paths.checkpointFile, 'utf8')) as CheckpointState;
    expect(adopted.frozenEpochPlanMetadata?.semanticSettings).toEqual(original.frozenEpochPlanMetadata?.semanticSettings);
    expect(adopted.frozenEpochPlanMetadata?.stubVerifierRegistrationsV1).toEqual({});
    expect(adopted.subflowCheckpoints!['phase-4']!.snapshot.completedExecutionIds).toEqual(ids);
    expect(adopted.completedTasks).toEqual(taskIds);
    expect(adopted.verifiedEpochAnchor).toEqual(original.verifiedEpochAnchor);
    expect((await run(4, resumed)).success).toBe(true);
    expect(resumed.invocations).toEqual([]);
  });

  it('freezes stub witnesses before the first receipt and enforces them on ordinary resume', { timeout: 60_000 }, async () => {
    const fixture = await createFixture({ executionMode: 'sync-epoch' });
    const config = structuredClone(await loadConfig(fixture.configPath));
    config.pipeline.migration.epochs.scheduler = 'ready-dag';
    config.pipeline.migration.epochs.levelsPerSync = 3;
    const source = `
      import { resolve } from 'node:path';
      import { pathToFileURL } from 'node:url';
      const id = process.env.AAMF_STUB_TASK_ID, [file] = JSON.parse(process.env.AAMF_STUB_MODULES);
      if ((await import(pathToFileURL(resolve(file)).href))[id] !== true) throw Error('missing required export ' + id);
      console.log(JSON.stringify({version:1,taskId:id,modules:{[file]:{[id]:'true'}}}));
    `;
    const program = join(fixture.root, 'verify.mjs');
    await writeFile(program, source);
    const registration = { program, sha256: createHash('sha256').update(source).digest('hex') };
    config.oracle = { stubContractWitnesses: { A: registration, D: registration } };
    const configure = () => writeFile(fixture.configPath, JSON.stringify(config));
    const run = async (launcher: ScriptedAgentLauncher, phase: number, resume = true, confirmLegacySettings = false) => {
      const runtime = new MigrationRuntime({ createAgentLauncher: () => launcher });
      await runtime.initialize({ configPath: fixture.configPath, phase, resume, confirmLegacySettings, silentConsole: true });
      return runtime.run();
    };
    await configure();
    expect((await run(new ScriptedAgentLauncher(), 3, false)).success).toBe(true);
    const paths = buildRuntimePaths(fixture.root, config.projectName);
    const readCheckpoint = () => JSON.parse(readFileSync(paths.checkpointFile, 'utf8')) as CheckpointState;
    const tasks: MigrationTask[] = ['A', 'D'].map(id => ({ id, name: `[stubs] ${id}`, sourceFiles: ['calculator.py'],
      targetFiles: [`${id}.ts`], dependencies: id === 'D' ? ['A'] : [], complexity: 'simple',
      description: `Export ${id}`, knowledgeBaseRef: 'index.md', acceptanceCriteria: [], parityChecks: [] }));
    await writeFile(join(paths.artifactsPlanningDir, 'tasks-merged.json'), JSON.stringify(tasks));
    const stop = vi.spyOn(CheckpointManager.prototype, 'initializeOpenEpoch').mockRejectedValueOnce(new Error('stop at the durable plan before scheduling'));
    const first = new ScriptedAgentLauncher();
    try { expect((await run(first, 4)).success).toBe(false); } finally { stop.mockRestore(); }
    expect(first.invocations).toEqual([]);
    const frozen = readCheckpoint();
    expect(frozen.verifiedEpochAnchor?.epochIndex).toBe(-1);
    expect(frozen.frozenEpochPlanMetadata?.stubVerifierRegistrationsV1).toEqual({ A: registration.sha256, D: registration.sha256 });
    expect(frozen.openEpochRecovery).toBeUndefined();

    for (const replacement of [undefined, { ...registration, sha256: '1'.repeat(64) }]) {
      config.oracle.stubContractWitnesses = { D: registration, ...(replacement ? { A: replacement } : {}) };
      await configure();
      const refused = new ScriptedAgentLauncher();
      await expect(run(refused, 4)).rejects.toThrow(/stubVerifierFingerprintV1/);
      expect(refused.invocations).toEqual([]);
      expect(readCheckpoint().completedTasks).toEqual([]);
      expect(readCheckpoint().openEpochRecovery).toBeUndefined();
    }

    // A legacy frozen plan recorded command settings but not the witness map.
    // The operator's current registration cannot authenticate that missing history.
    const primary = await readFile(paths.checkpointFile);
    const legacy = readCheckpoint().frozenEpochPlanMetadata!;
    Reflect.deleteProperty(legacy, 'stubVerifierRegistrationsV1');
    Reflect.deleteProperty(legacy.semanticSettings, 'stubVerifierFingerprintV1');
    legacy.semanticSettings.validationFingerprint = createHash('sha256').update(JSON.stringify([null, null, null, null, null, null, []])).digest('hex');
    await writeFile(paths.checkpointFile, JSON.stringify({ ...frozen, frozenEpochPlanMetadata: legacy }));
    const unproven = new ScriptedAgentLauncher();
    await expect(run(unproven, 4)).rejects.toThrow(/lacks a proven stub verifier registration/);
    await expect(run(unproven, 4, true, true)).rejects.toThrow(/Cannot attest missing ready-DAG/);
    expect(unproven.invocations).toEqual([]);
    const legacyCutover = new MigrationRuntime();
    await legacyCutover.initialize({ configPath: fixture.configPath, stateOnly: true, silentConsole: true });
    expect(await legacyCutover.previewEpochCutover()).toMatchObject({ safe: true, cutoverFromEpoch: 0, preservedPrefix: [] });
    await writeFile(paths.checkpointFile, primary);

    const moved = join(fixture.root, 'same-verifier.mjs');
    await writeFile(moved, source);
    config.oracle.stubContractWitnesses = { D: registration, A: { ...registration, program: moved } };
    await configure();
    const dispatched: string[] = [];
    const resumed = new ScriptedAgentLauncher({ fail: inv => {
      if (inv.agent === 'code-migrator') {
        dispatched.push(inv.workItemId);
        if (inv.workItemId === 'D') {
          const receipt = readCheckpoint().openEpochRecovery?.receipts.find(r => r.taskIds.includes('A'));
          expect(receipt?.stubContract?.witness).toMatchObject({ sha256: registration.sha256, modules: { 'A.ts': { A: 'true' } } });
        }
      }
      return undefined;
    } });
    const result = await run(resumed, 4);
    expect(result.success, JSON.stringify(result.phases)).toBe(true);
    expect(dispatched).toEqual(['A', 'D']);
    expect(readCheckpoint().verifiedEpochAnchor?.stubContracts?.D?.witness?.sha256).toBe(registration.sha256);
  });

  it.each(['per-task', 'sync-epoch'] as const)(
    'runs the production runtime, Lore index, Cadre flow, checkpoint, and reports in %s mode without a live agent',
    async executionMode => {
    const fixture = await createFixture({ executionMode });
    const launcher = new ScriptedAgentLauncher();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new Error('External network access is forbidden in the scripted full-flow tier'),
    );
    const runtime = new MigrationRuntime({ createAgentLauncher: () => launcher });

    await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error' });
    const result = await runtime.run();

    expect(result.success).toBe(true);
    expect(result.phases.map(phase => phase.phase)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(launcher.invocations.length).toBeGreaterThan(0);
    expect(new Set(launcher.invocations.map(invocation => invocation.agent))).toEqual(expect.objectContaining({
      size: expect.any(Number),
    }));
    expect(launcher.invocations.some(invocation => invocation.agent === 'knowledge-builder')).toBe(true);
    expect(launcher.invocations.some(invocation => invocation.agent === 'migration-planner')).toBe(true);
    expect(launcher.invocations.some(invocation => invocation.agent === 'code-migrator')).toBe(true);
    expect(launcher.invocations.some(invocation => invocation.agent === 'parity-verifier')).toBe(true);
    expect(launcher.invocations.some(invocation => invocation.agent === 'final-parity-checker')).toBe(true);
    expect(launcher.invocations.some(invocation => invocation.agent === 'e2e-test-crafter')).toBe(true);
    expect(launcher.invocations.some(invocation => invocation.agent === 'documentation-writer')).toBe(true);

    const targetEntries = await readdir(fixture.targetDir, { recursive: true });
    expect(targetEntries.some(entry => entry.endsWith('.ts'))).toBe(true);
    expect(targetEntries).toContain(join('docs', 'migration-guide.md'));

    const paths = buildRuntimePaths(fixture.root, 'no-network-flow');
    expect(await fileExists(join(paths.artifactsPlanningDir, 'e2e-test-plan.json'))).toBe(true);
    expect(await fileExists(paths.kbDbFile)).toBe(true);
    expect(await fileExists(paths.kbTargetDbFile)).toBe(true);
    expect(await fileExists(paths.checkpointFile)).toBe(true);
    expect(await fileExists(paths.progressReportFile)).toBe(true);
    expect(await fileExists(paths.metricsSummaryFile)).toBe(true);
    expect(await fileExists(paths.reportsObservabilityDir)).toBe(true);

    const sourceDb = openReadOnly(paths.kbDbFile);
    try {
      const indexedPaths = listFiles(sourceDb).map(file => file.path);
      expect(indexedPaths.some(path => path.includes('excluded/generated.py'))).toBe(false);
    } finally {
      sourceDb.close();
    }

    const tasks = JSON.parse(await readFile(join(paths.artifactsPlanningDir, 'tasks-merged.json'), 'utf-8')) as Array<{
      sourceFiles: string[];
    }>;
    expect(tasks.flatMap(task => task.sourceFiles).some(path => path.includes('excluded/generated.py'))).toBe(false);

    const checkpoint = JSON.parse(await readFile(paths.checkpointFile, 'utf-8')) as {
      __flowCheckpoint?: { completedExecutionIds?: string[] };
    };
    expect(checkpoint.__flowCheckpoint?.completedExecutionIds).toEqual(expect.arrayContaining([
      'aamf-migration/kb-index',
      'aamf-migration/task-graph-construction',
      'aamf-migration/kb-construction',
      'aamf-migration/phase-3-strategy',
      'aamf-migration/phase-3-reproject',
      'aamf-migration/phase-3-scaffold',
      'aamf-migration/final-parity-entry-gate',
      'aamf-migration/final-parity-loop',
      'aamf-migration/final-parity-convergence-gate',
      'aamf-migration/e2e-suite-batches',
      'aamf-migration/documentation-writer',
      'aamf-migration/completion',
    ]));
    },
    60_000,
  );

  it('rolls back a rejected task and resumes from the owning Cadre phase without changing Git HEAD', async () => {
    const fixture = await createFixture({ git: true });
    await initializeTargetRepository(fixture.targetDir);
    const planningLauncher = new ScriptedAgentLauncher();
    const planningRuntime = new MigrationRuntime({ createAgentLauncher: () => planningLauncher });
    await planningRuntime.initialize({ configPath: fixture.configPath, phase: 3, logLevel: 'error' });
    const planned = await planningRuntime.run();
    expect(planned.success).toBe(true);
    const baselineHead = git(fixture.targetDir, 'rev-parse', 'HEAD');
    expect(git(fixture.targetDir, 'status', '--porcelain')).toBe('');

    const firstLauncher = new ScriptedAgentLauncher({
      fail: invocation => invocation.agent === 'test-writer' && invocation.phase === 4
        ? 'injected required test-writer failure'
        : undefined,
    });
    const firstRuntime = new MigrationRuntime({ createAgentLauncher: () => firstLauncher });

    await firstRuntime.initialize({ configPath: fixture.configPath, resume: true, logLevel: 'error' });
    const failed = await firstRuntime.run();

    expect(failed.success).toBe(false);
    expect(failed.phases).toContainEqual(expect.objectContaining({ phase: 4, success: false }));
    expect(git(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(baselineHead);
    expect(git(fixture.targetDir, 'status', '--porcelain')).toBe('');
    expect(await readFile(join(fixture.targetDir, 'baseline.ts'), 'utf-8')).toBe('export const baseline = 1;\n');
    const paths = buildRuntimePaths(fixture.root, 'no-network-flow');
    expect(await fileExists(paths.kbTargetDbFile)).toBe(false);

    const resumedLauncher = new ScriptedAgentLauncher();
    const resumedRuntime = new MigrationRuntime({ createAgentLauncher: () => resumedLauncher });
    await resumedRuntime.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
    });
    const resumed = await resumedRuntime.run();

    expect(resumed.success).toBe(true);
    expect(resumedLauncher.invocations.every(invocation => invocation.phase >= 4)).toBe(true);
    expect(git(fixture.targetDir, 'rev-parse', 'HEAD')).not.toBe(baselineHead);
    expect(git(fixture.targetDir, 'status', '--porcelain')).toBe('');
  }, 60_000);

  it('rejects resume when source changes after the cached KB was checkpointed', async () => {
    const fixture = await createFixture();
    const planningRuntime = new MigrationRuntime({
      createAgentLauncher: () => new ScriptedAgentLauncher(),
    });
    await planningRuntime.initialize({ configPath: fixture.configPath, phase: 3, logLevel: 'error' });
    await expect(planningRuntime.run()).resolves.toMatchObject({ success: true });

    await writeFile(
      join(fixture.root, 'source', 'calculator.py'),
      'def add(left: int, right: int) -> int:\n    return left + right + 1\n',
      'utf-8',
    );
    const resumeLauncher = new ScriptedAgentLauncher();
    const resumeRuntime = new MigrationRuntime({ createAgentLauncher: () => resumeLauncher });
    await resumeRuntime.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
    });

    await expect(resumeRuntime.run()).rejects.toThrow('Resume KB validation failed');
    expect(resumeLauncher.invocations).toEqual([]);
  }, 60_000);

  it.each([
    { name: 'fails after repeated non-convergence', fixesBeforeClean: Number.POSITIVE_INFINITY, success: false, expectedChecks: 4, expectedFixes: 3 },
    { name: 'converges on the final allowed iteration', fixesBeforeClean: 3, success: true, expectedChecks: 4, expectedFixes: 3 },
  ])('$name', async ({ fixesBeforeClean, success, expectedChecks, expectedFixes }) => {
    const fixture = await createFixture();
    let finalParityChecks = 0;
    const launcher = new ScriptedAgentLauncher({
      structuredOutput: (invocation, _context, _index, defaultOutput) => {
        if (invocation.agent !== 'final-parity-checker') return defaultOutput;
        finalParityChecks++;
        if (finalParityChecks > fixesBeforeClean) return defaultOutput;
        return {
          ...defaultOutput,
          fixes: [{
            description: `Injected blocking parity gap #${finalParityChecks}`,
            details: 'The deterministic harness rotates gaps across iterations for convergence testing.',
            sourceFile: join(fixture.root, 'source', 'calculator.py'),
            targetFile: join(fixture.targetDir, 'calculator.ts'),
            sourceLocation: 'calculator.py:1-2',
            targetLocation: 'calculator.ts:1',
          }],
        };
      },
    });
    const runtime = new MigrationRuntime({ createAgentLauncher: () => launcher });
    await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error' });

    const result = await runtime.run();

    expect(result.success).toBe(success);
    expect(finalParityChecks).toBe(expectedChecks);
    const phase5Fixes = launcher.invocations.filter(
      invocation => invocation.phase === 5 && invocation.agent === 'parity-failure-resolver',
    );
    expect(phase5Fixes).toHaveLength(expectedFixes);
    const phase6Invocations = launcher.invocations.filter(invocation => invocation.phase === 6);
    expect(phase6Invocations.length > 0).toBe(success);
  }, 60_000);

  it('cancels active agent work and prevents later Cadre nodes from starting', async () => {
    const fixture = await createFixture();
    const invocations: AgentInvocation[] = [];
    let markStarted!: () => void;
    let releaseAgent!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const released = new Promise<void>(resolve => { releaseAgent = resolve; });
    const launcher = {
      init: async () => undefined,
      getResolvedPath: () => undefined,
      launchAgent: async (invocation: AgentInvocation) => {
        invocations.push(invocation);
        markStarted();
        await released;
        return makeAgentResult({
          agent: invocation.agent,
          workItemId: invocation.workItemId,
          success: false,
          exitCode: 143,
          error: 'cancelled',
        });
      },
    };
    const terminateActiveProcesses = vi.fn(async () => { releaseAgent(); });
    const runtime = new MigrationRuntime({
      createAgentLauncher: () => launcher,
      terminateActiveProcesses,
    });
    await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error' });

    const running = runtime.run();
    await started;
    await runtime.cancel();
    const result = await running;

    expect(result.status).toBe('cancelled');
    expect(result.success).toBe(false);
    expect(terminateActiveProcesses).toHaveBeenCalled();
    expect(invocations.map(invocation => invocation.agent)).toEqual(['knowledge-builder']);
  }, 60_000);

  it('will not discard a pending target transaction or an unattributed edit to start fresh', async () => {
    const fixture = await createFixture();
    await mkdir(fixture.targetDir, { recursive: true });
    await writeFile(join(fixture.targetDir, 'baseline.ts'), 'baseline\n');
    const paths = buildRuntimePaths(fixture.root, 'no-network-flow');
    const changes = new TargetChangeSetManager(fixture.targetDir, paths.stateDir, {
      info: () => undefined,
      warn: () => undefined,
    });
    await changes.begin('phase-6-finalization');
    await writeFile(join(fixture.targetDir, 'crash-only.ts'), 'unvalidated\n');

    const launcher = new ScriptedAgentLauncher();
    const runtime = new MigrationRuntime({ createAgentLauncher: () => launcher });
    await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error' });
    await expect(runtime.run()).rejects.toThrow(/Pending transaction/);
    expect(await readFile(join(fixture.targetDir, 'crash-only.ts'), 'utf8')).toBe('unvalidated\n');
    expect((await changes.inspectPending())?.scopeId).toBe('phase-6-finalization');
    // The owner moves the unrecognized edit to safety and explicitly closes the abandoned transaction.
    const backup = join(fixture.root, 'saved-edit.ts');
    await writeFile(backup, await readFile(join(fixture.targetDir, 'crash-only.ts')));
    await changes.rollback('phase-6-finalization');
    expect((await runtime.run()).success).toBe(true);
    expect(await readFile(backup, 'utf8')).toBe('unvalidated\n');
    expect(await fileExists(join(fixture.targetDir, 'crash-only.ts'))).toBe(false);
  }, 60_000);
});
