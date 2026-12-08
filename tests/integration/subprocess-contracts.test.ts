import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listFiles, listSymbols, openReadOnly } from '@jafreck/lore';
import { MigrationRuntime } from '../../src/core/runtime.js';
import { deriveCompletedPhases } from '../../src/core/checkpoint.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { AgentLauncher } from '../../src/core/agent-launcher.js';
import { ScenarioPromptCatalog } from '../../src/agents/prompt-catalog.js';
import { loadConfig } from '../../src/config/loader.js';
import { fileExists } from '../../src/util/fs.js';
import { createSilentLogger } from '../helpers/mocks.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const fakeCliHelperPath = resolve(__dirname, '..', 'helpers', 'fake-copilot-cli.mjs');

interface FakeCliTraceEntry {
  agent: string;
  phase: number;
  taskId: string | null;
  outputPath: string | null;
  targetFiles: string[] | null;
  excludedTools: string;
  hasDenyWrite: boolean;
  hasDenyShell: boolean;
  verifiedParentDirs: string[];
  actions: string[];
  status?: string;
  failed?: boolean;
  failureReason?: string;
}

interface FakeCliScenario {
  traceFile?: string;
  stateFile?: string;
  failAgents?: Array<{ agent: string; phase?: number; message?: string }>;
  createStaleStub?: string;
  mutateBaselineFile?: string;
  deleteTargetFilesMatching?: string[];
  phase5NeedsReview?: {
    fixes: Array<{
      description: string;
      details: string;
      sourceFile: string;
      targetFile: string;
      sourceLocation: string;
      targetLocation?: string;
    }>;
    verifyDeletedFile?: string;
    verifyUpdatedFile?: string;
  };
}

const temporaryRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

async function writeFakeCliWrapper(
  root: string,
  scenario: FakeCliScenario,
  name = 'fake-copilot.mjs',
): Promise<{ cliCommand: string; scenarioPath: string; binDir: string }> {
  const binDir = join(root, 'fake-bin');
  await mkdir(binDir, { recursive: true });
  const scenarioPath = join(binDir, `${name}.scenario.json`);
  await writeFile(scenarioPath, JSON.stringify(scenario, null, 2), 'utf-8');
  const localHelperPath = join(binDir, 'fake-copilot-cli.mjs');
  await copyFile(fakeCliHelperPath, localHelperPath);

  const cliCommand = join(binDir, name);
  const script = [
    `#!${process.execPath}`,
    `import { runFakeCopilotCli } from './fake-copilot-cli.mjs';`,
    `runFakeCopilotCli(${JSON.stringify(scenarioPath)});`,
    '',
  ].join('\n');
  await writeFile(cliCommand, script, 'utf-8');
  await chmod(cliCommand, 0o755);
  return { cliCommand, scenarioPath, binDir };
}

async function collectEventLogs(dir: string): Promise<string[]> {
  if (!(await fileExists(dir))) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectEventLogs(full));
    } else if (entry.name.endsWith('.events.jsonl')) {
      files.push(full);
    }
  }
  return files.sort();
}

function extractEventLogTimestamp(filePath: string): string {
  const match = /(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.events\.jsonl$/.exec(filePath);
  return match?.[1] ?? '';
}

async function readTrace(logsAgentsDir: string): Promise<FakeCliTraceEntry[]> {
  const rawFiles = await collectEventLogs(logsAgentsDir);
  const dated = await Promise.all(rawFiles.map(async file => ({
    file,
    ts: extractEventLogTimestamp(file),
    mtimeNs: (await stat(file, { bigint: true })).mtimeNs,
  })));
  dated.sort((a, b) =>
    a.ts.localeCompare(b.ts)
    || (a.mtimeNs < b.mtimeNs ? -1 : a.mtimeNs > b.mtimeNs ? 1 : a.file.localeCompare(b.file)),
  );
  const entries: FakeCliTraceEntry[] = [];
  for (const { file } of dated) {
    const raw = await readFile(file, 'utf-8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { type?: string; data?: FakeCliTraceEntry };
        if (parsed.type === 'aamf.fake_trace' && parsed.data) {
          entries.push(parsed.data);
        }
      } catch {
        // Ignore non-JSON lines
      }
    }
  }
  return entries;
}

async function createSubprocessFixture(options: {
  symlinkSource?: boolean;
  git?: boolean;
  scenario?: Omit<FakeCliScenario, 'traceFile' | 'stateFile'>;
} = {}): Promise<{
  root: string;
  realSourceDir: string;
  configuredSourceDir: string;
  targetDir: string;
  configPath: string;
  traceFile: string;
  stateFile: string;
  scenarioPath: string;
  cliCommand: string;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aamf-subprocess-contract-')));
  temporaryRoots.push(root);

  const realSourceDir = join(root, options.symlinkSource ? 'real-source' : 'source');
  const configuredSourceDir = options.symlinkSource ? join(root, 'linked-source') : realSourceDir;
  const targetDir = join(root, 'target');
  const traceFile = join(root, 'fake-cli-trace.jsonl');
  const stateFile = join(root, 'fake-cli-state.json');

  await mkdir(join(realSourceDir, 'excluded'), { recursive: true });
  await writeFile(
    join(realSourceDir, 'calculator.py'),
    'def add(left: int, right: int) -> int:\n    return left + right\n',
    'utf-8',
  );
  await writeFile(
    join(realSourceDir, 'main.py'),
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
  await writeFile(join(realSourceDir, 'excluded', 'generated.py'), 'SECRET = "ignored"\n', 'utf-8');

  git(realSourceDir, 'init', '--quiet');
  git(realSourceDir, 'config', 'core.hooksPath', '/dev/null');
  git(realSourceDir, 'config', 'user.name', 'AAMF Test');
  git(realSourceDir, 'config', 'user.email', 'aamf-test@local.invalid');
  git(realSourceDir, 'add', '-A');
  git(realSourceDir, 'commit', '--no-verify', '--quiet', '-m', 'fixture');

  if (options.symlinkSource) {
    await symlink(realSourceDir, configuredSourceDir, 'dir');
  }

  const { cliCommand, scenarioPath, binDir } = await writeFakeCliWrapper(root, {
    traceFile,
    stateFile,
    ...options.scenario,
  });

  const configPath = join(root, 'migration.config.json');
  await writeFile(configPath, JSON.stringify({
    projectName: 'subprocess-contract',
    source: {
      path: options.symlinkSource ? './linked-source' : './source',
      language: 'python',
      entryPoints: ['main.py'],
      excludePatterns: ['excluded/**'],
    },
    target: {
      language: 'typescript',
      framework: 'none',
      outputPath: './target',
      git: {
        autoInit: true,
      },
    },
    agent: {
      runtime: 'copilot',
      cliCommand,
      model: 'claude-haiku-5.5',
      timeout: 30_000,
      invocationDelayMs: 0,
    },
    kb: {
      reuse: false,
      logLevel: 'error',
      embeddings: { enabled: false },
      execution: { allowSubprocessExecution: true },
    },
    execution: {
      maxParallelAgents: 1,
      maxRetriesPerTask: 1,
      buildConcurrency: 1,
    },
    pipeline: {
      maxLinesPerTask: 500,
      migration: {
        qualityPolicy: 'strict',
      },
      idiomaticRefactor: { enabled: false },
    },
    environment: { inheritShellPath: false, extraPath: [binDir] },
  }, null, 2), 'utf-8');

  return {
    root,
    realSourceDir,
    configuredSourceDir,
    targetDir,
    configPath,
    traceFile,
    stateFile,
    scenarioPath,
    cliCommand,
  };
}

describe('real-subprocess contract test tier (no network)', () => {
  it('canonicalizes symlinked source.path and pre-creates output parent dirs for no-execute write agents', async () => {
    const fixture = await createSubprocessFixture({ symlinkSource: true });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new Error('External network access is forbidden in the subprocess contract tier'),
    );

    const runtime = new MigrationRuntime();
    await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error' });
    const result = await runtime.run();

    expect(result.success).toBe(true);
    expect(result.phases.map(phase => phase.phase)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(fetchSpy).not.toHaveBeenCalled();

    const paths = buildRuntimePaths(fixture.root, 'subprocess-contract');
    const controlDir = join(paths.stateDir, 'native-worktrees', 'control');

    // Verify Lore KB indexed canonical paths with no duplicate symbol-less file rows
    const sourceDb = openReadOnly(paths.kbDbFile);
    try {
      const files = listFiles(sourceDb);
      const symbols = listSymbols(sourceDb, { limit: 1000 });
      const fileIdsWithSymbols = new Set(symbols.map(sym => sym.file_id));
      expect(files.map(file => file.path).sort()).toEqual([
        join(fixture.realSourceDir, 'calculator.py'),
        join(fixture.realSourceDir, 'main.py'),
      ]);
      for (const file of files) {
        expect(fileIdsWithSymbols.has(file.id)).toBe(true);
      }
    } finally {
      sourceDb.close();
    }

    // Verify Phase 1 target files do not leak the symlink or host path prefix
    const tasks = JSON.parse(await readFile(join(paths.artifactsPlanningDir, 'tasks-merged.json'), 'utf-8')) as Array<{
      sourceFiles: string[];
      targetFiles: string[];
    }>;
    expect(tasks.length).toBeGreaterThan(0);
    const relativeTargetFiles = tasks
      .flatMap(task => task.targetFiles)
      .map(targetFile => relative(controlDir, targetFile).replaceAll('\\', '/'))
      .sort();
    expect(relativeTargetFiles).toEqual(['calculator.ts', 'main.ts']);

    // Verify pre-existing output parent dirs were checked BEFORE write in real subprocesses
    const trace = await readTrace(paths.logsAgentsDir);
    const kbEntry = trace.find(entry => entry.agent === 'knowledge-builder');
    const crafterEntry = trace.find(entry => entry.agent === 'e2e-test-crafter');
    const docEntry = trace.find(entry => entry.agent === 'documentation-writer');

    expect(kbEntry).toBeDefined();
    expect(kbEntry!.verifiedParentDirs).toEqual(expect.arrayContaining([
      paths.knowledgeBaseDir,
    ]));
    expect(kbEntry!.hasDenyShell).toBe(true);

    expect(crafterEntry).toBeDefined();
    expect(crafterEntry!.verifiedParentDirs).toEqual([]);
    expect(crafterEntry!.hasDenyShell).toBe(true);
    expect(await fileExists(join(paths.artifactsPlanningDir, 'e2e-test-plan.json'))).toBe(true);

    expect(docEntry).toBeDefined();
    expect(docEntry!.verifiedParentDirs).toContain(join(controlDir, 'docs'));
    expect(docEntry!.hasDenyShell).toBe(true);

    // Verify AgentLauncher wrote real Copilot JSONL event logs
    const kbLogsDir = join(paths.logsAgentsDir, 'knowledge-builder', 'kb-synthesis');
    const kbLogFiles = await readdir(kbLogsDir);
    expect(kbLogFiles.some(file => file.endsWith('.events.jsonl'))).toBe(true);
  }, 60_000);

  it('fails the fake subprocess when an expected output parent directory is missing', async () => {
    const fixture = await createSubprocessFixture();
    const config = await loadConfig(fixture.configPath);
    const catalog = await ScenarioPromptCatalog.load({ vars: { loreEnabled: 'true' } });
    const logger = createSilentLogger(fixture.root);
    const launcher = new AgentLauncher(config, fixture.root, logger, catalog);
    await launcher.init();

    const missingOutputDir = join(fixture.root, 'never-created', 'docs');
    const contextPath = join(fixture.root, 'missing-parent-context.json');
    await writeFile(contextPath, JSON.stringify({
      agent: 'documentation-writer',
      projectName: 'subprocess-contract',
      phase: 6,
      config: {
        source: { path: fixture.realSourceDir, language: 'python' },
        target: { language: 'typescript', outputPath: fixture.targetDir },
      },
      inputFiles: [fixture.realSourceDir],
      outputPath: missingOutputDir,
    }), 'utf-8');

    const result = await launcher.launchAgent({
      agent: 'documentation-writer',
      contextPath,
      outputPath: missingOutputDir,
      phase: 6,
      workItemId: 'missing-parent',
    });

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Parent directory does not exist for documentation-writer');
  }, 30_000);

  it('handles Phase 5 needs-review with project-relative targetFiles and file deletion via real subprocesses', async () => {
    const fixture = await createSubprocessFixture({
      git: true,
      scenario: {
        deleteTargetFilesMatching: ['stale-stub.ts'],
        phase5NeedsReview: {
          fixes: [
            {
              description: 'Align calculator export with Python implementation',
              details: 'Update calculator.ts using a target-relative targetFile path.',
              sourceFile: 'calculator.py',
              targetFile: 'calculator.ts',
              sourceLocation: 'calculator.py:1-2',
              targetLocation: 'calculator.ts:1',
            },
            {
              description: 'Remove obsolete stale-stub.ts left from earlier migration step',
              details: 'Delete stale-stub.ts without creating a replacement file.',
              sourceFile: 'main.py',
              targetFile: 'stale-stub.ts',
              sourceLocation: 'main.py:1',
              targetLocation: 'stale-stub.ts:1',
            },
          ],
          verifyDeletedFile: 'stale-stub.ts',
          verifyUpdatedFile: 'calculator.ts',
        },
      },
    });
    // Seed stale-stub.ts in the baseline Git repo so Phase 5 deletes it cleanly
    await mkdir(fixture.targetDir, { recursive: true });
    git(fixture.targetDir, 'init', '--quiet');
    git(fixture.targetDir, 'config', 'core.hooksPath', '/dev/null');
    git(fixture.targetDir, 'config', 'user.name', 'AAMF Test');
    git(fixture.targetDir, 'config', 'user.email', 'aamf-test@local.invalid');
    await writeFile(join(fixture.targetDir, 'stale-stub.ts'), 'export const staleStub = true;\n', 'utf-8');
    git(fixture.targetDir, 'add', '-A');
    git(fixture.targetDir, 'commit', '--no-verify', '--quiet', '-m', 'seed stale stub');

    const runtime = new MigrationRuntime();
    await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error' });
    const result = await runtime.run();

    expect(result.success).toBe(true);
    expect(result.phases.map(phase => phase.phase)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);

    const paths = buildRuntimePaths(fixture.root, 'subprocess-contract');
    const controlDir = join(paths.stateDir, 'native-worktrees', 'control');

    // Stale stub was deleted, calculator.ts was remediated, and target/target was never created
    expect(await fileExists(join(controlDir, 'stale-stub.ts'))).toBe(false);
    expect(await fileExists(join(controlDir, 'target'))).toBe(false);
    const calcContent = await readFile(join(controlDir, 'calculator.ts'), 'utf-8');
    expect(calcContent).toContain('remediated-in-phase-5');

    // Verify Phase 5 trace: first final-parity-checker returned needs-review, fixes ran, second check completed
    const trace = await readTrace(paths.logsAgentsDir);
    const parityChecks = trace.filter(entry => entry.agent === 'final-parity-checker');
    expect(parityChecks).toHaveLength(2);
    expect(parityChecks[0]!.status).toBe('needs-review');
    expect(parityChecks[1]!.status).toBe('completed');

    const phase5Fixes = trace.filter(entry => entry.agent === 'parity-failure-resolver' && entry.phase === 5);
    expect(phase5Fixes).toHaveLength(2);
    expect(phase5Fixes[0]!.targetFiles).toEqual([join(controlDir, 'calculator.ts')]);
    expect(phase5Fixes[0]!.actions).toContain(`write:${join(controlDir, 'calculator.ts')}`);
    expect(phase5Fixes[1]!.targetFiles).toEqual([join(controlDir, 'stale-stub.ts')]);
    expect(phase5Fixes[1]!.actions).toContain(`delete:${join(controlDir, 'stale-stub.ts')}`);

    // Change-set was accepted and Git working tree is clean
    const changeSetDir = join(paths.stateDir, 'target-change-sets');
    const remainingChangeSets = (await fileExists(changeSetDir)) ? await readdir(changeSetDir) : [];
    expect(remainingChangeSets).toEqual([]);
    expect(git(controlDir, 'status', '--porcelain')).toBe('');
    expect(git(fixture.targetDir, 'status', '--porcelain')).toBe('');
  }, 60_000);

  it('resolves project-relative targetFiles and detects file deletion directly in AgentLauncher', async () => {
    const fixture = await createSubprocessFixture({
      scenario: {
        deleteTargetFilesMatching: ['stale-stub.ts'],
      },
    });
    await mkdir(fixture.targetDir, { recursive: true });
    const stubPath = join(fixture.targetDir, 'stale-stub.ts');
    await writeFile(stubPath, 'export const stale = true;\n', 'utf-8');

    const config = await loadConfig(fixture.configPath);
    const catalog = await ScenarioPromptCatalog.load({ vars: { loreEnabled: 'true' } });
    const logger = createSilentLogger(fixture.root);
    const launcher = new AgentLauncher(config, fixture.root, logger, catalog);
    await launcher.init();

    const contextPath = join(fixture.root, 'project-relative-delete-context.json');
    await writeFile(contextPath, JSON.stringify({
      agent: 'code-migrator',
      projectName: 'subprocess-contract',
      phase: 5,
      taskId: 'fix-delete-stub',
      config: {
        source: { path: fixture.realSourceDir, language: 'python' },
        target: { language: 'typescript', outputPath: fixture.targetDir },
      },
      inputFiles: [stubPath],
      outputPath: fixture.targetDir,
      payload: {
        taskId: 'fix-delete-stub',
        sourceFiles: [join(fixture.realSourceDir, 'main.py')],
        targetFiles: ['target/stale-stub.ts'],
      },
    }), 'utf-8');

    const result = await launcher.launchAgent({
      agent: 'code-migrator',
      contextPath,
      outputPath: fixture.targetDir,
      phase: 5,
      workItemId: 'fix-delete-stub',
    });

    expect(result.success).toBe(true);
    expect(await fileExists(stubPath)).toBe(false);
    expect(result.extensions.outputFiles).toEqual([stubPath]);
  }, 30_000);

  it('resumes from Phase 5 with cached Lore KB validation and completes remaining phases cleanly', async () => {
    const fixture = await createSubprocessFixture();

    // Run Phases 0–4 to establish a real Lore KB and checkpoint at the end of Phase 4
    const firstRuntime = new MigrationRuntime();
    await firstRuntime.initialize({ configPath: fixture.configPath, phase: 4, logLevel: 'error' });
    const phase4Result = await firstRuntime.run();

    expect(phase4Result.success).toBe(true);
    expect(phase4Result.phases.map(phase => phase.phase)).toEqual([0, 1, 2, 3, 4]);

    const paths = buildRuntimePaths(fixture.root, 'subprocess-contract');
    expect(await fileExists(paths.kbDbFile)).toBe(true);
    expect(await fileExists(paths.checkpointFile)).toBe(true);

    const checkpointAfterPhase4 = JSON.parse(await readFile(paths.checkpointFile, 'utf-8')) as {
      __flowCheckpoint?: Record<string, unknown>;
    };
    expect(deriveCompletedPhases(checkpointAfterPhase4.__flowCheckpoint)).toEqual(
      expect.arrayContaining([0, 1, 2, 3, 4]),
    );

    const traceBeforeResume = await readTrace(paths.logsAgentsDir);
    expect(traceBeforeResume.some(entry => entry.phase === 4)).toBe(true);

    // Clear agent event logs so we observe ONLY the resumed invocations
    await rm(paths.logsAgentsDir, { recursive: true, force: true });

    const resumeRuntime = new MigrationRuntime();
    await resumeRuntime.initialize({ configPath: fixture.configPath, resume: true, logLevel: 'error' });
    const resumedResult = await resumeRuntime.run();

    expect(resumedResult.success).toBe(true);
    expect(resumedResult.phases.map(phase => phase.phase)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);

    const resumedTrace = await readTrace(paths.logsAgentsDir);
    expect(resumedTrace.length).toBeGreaterThan(0);
    expect(resumedTrace.every(entry => entry.phase >= 5)).toBe(true);
    expect(resumedTrace.some(entry => entry.agent === 'final-parity-checker' && entry.phase === 5)).toBe(true);
    expect(resumedTrace.some(entry => entry.agent === 'e2e-test-crafter' && entry.phase === 6)).toBe(true);
    expect(resumedTrace.some(entry => entry.agent === 'documentation-writer' && entry.phase === 6)).toBe(true);

    const controlDir = join(paths.stateDir, 'native-worktrees', 'control');
    expect(await fileExists(join(paths.artifactsPlanningDir, 'e2e-test-plan.json'))).toBe(true);
    expect(await fileExists(join(controlDir, 'docs', 'migration-guide.md'))).toBe(true);
  }, 60_000);

  it('preserves seeded node_modules/ and Cargo target/ across a full Phase 4 rollback', async () => {
    const fixture = await createSubprocessFixture({ git: true });

    // Initialize target workspace with Git baseline, Cargo.toml, and seeded heavy cache directories
    await mkdir(fixture.targetDir, { recursive: true });
    git(fixture.targetDir, 'init', '--quiet');
    git(fixture.targetDir, 'config', 'core.hooksPath', '/dev/null');
    git(fixture.targetDir, 'config', 'user.name', 'AAMF Test');
    git(fixture.targetDir, 'config', 'user.email', 'aamf-test@local.invalid');
    await writeFile(join(fixture.targetDir, '.gitignore'), 'node_modules/\ntarget/\n', 'utf-8');
    await writeFile(join(fixture.targetDir, 'Cargo.toml'), '[package]\nname = "seeded"\nversion = "0.1.0"\n', 'utf-8');
    await writeFile(join(fixture.targetDir, 'baseline.ts'), 'export const baseline = 1;\n', 'utf-8');
    git(fixture.targetDir, 'add', '-A');
    git(fixture.targetDir, 'commit', '--no-verify', '--quiet', '-m', 'baseline');
    const baselineHead = git(fixture.targetDir, 'rev-parse', 'HEAD');

    // Seed node_modules/some-pkg/index.js and Cargo target/debug/build.o
    await mkdir(join(fixture.targetDir, 'node_modules', 'some-pkg'), { recursive: true });
    await writeFile(join(fixture.targetDir, 'node_modules', 'some-pkg', 'index.js'), 'module.exports = "seeded-pkg";\n', 'utf-8');
    await mkdir(join(fixture.targetDir, 'target', 'debug'), { recursive: true });
    await writeFile(join(fixture.targetDir, 'target', 'debug', 'build.o'), 'seeded-cargo-object\n', 'utf-8');

    // Run Phases 0–3 cleanly
    const planningRuntime = new MigrationRuntime();
    await planningRuntime.initialize({ configPath: fixture.configPath, phase: 3, logLevel: 'error' });
    const planned = await planningRuntime.run();
    expect(planned.success).toBe(true);
    expect(git(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(baselineHead);

    // Update fake CLI scenario: test-writer fails in Phase 4 to trigger full rollback
    await writeFile(fixture.scenarioPath, JSON.stringify({
      traceFile: fixture.traceFile,
      stateFile: fixture.stateFile,
      failAgents: [
        { agent: 'test-writer', phase: 4, message: 'Injected Phase 4 test-writer failure to trigger full rollback' },
      ],
    } satisfies FakeCliScenario, null, 2), 'utf-8');

    const failingRuntime = new MigrationRuntime();
    await failingRuntime.initialize({ configPath: fixture.configPath, resume: true, logLevel: 'error' });
    const failed = await failingRuntime.run();

    expect(failed.success).toBe(false);
    expect(failed.phases).toContainEqual(expect.objectContaining({ phase: 4, success: false }));

    // Tracked target changes were rolled back and Git HEAD is unchanged
    expect(git(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(baselineHead);
    expect(git(fixture.targetDir, 'status', '--porcelain')).toBe('');
    expect(await readFile(join(fixture.targetDir, 'baseline.ts'), 'utf-8')).toBe('export const baseline = 1;\n');
    expect(await fileExists(join(fixture.targetDir, 'calculator.ts'))).toBe(false);
    expect(await fileExists(join(fixture.targetDir, 'main.ts'))).toBe(false);

    // Seeded node_modules/ and Cargo target/ remain completely intact
    expect(await readFile(join(fixture.targetDir, 'node_modules', 'some-pkg', 'index.js'), 'utf-8'))
      .toBe('module.exports = "seeded-pkg";\n');
    expect(await readFile(join(fixture.targetDir, 'target', 'debug', 'build.o'), 'utf-8'))
      .toBe('seeded-cargo-object\n');
  }, 60_000);
});
