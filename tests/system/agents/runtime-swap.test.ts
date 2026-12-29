import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDispatch } from '../../../src/agents/index.ts';
import { parseConfig } from '../../../src/config.ts';
import type { Accounting, Plan } from '../../../src/contracts.ts';
import { preservesPosixMode } from '../../../src/platform.ts';
import { database, deliver, migrate } from '../../../src/run.ts';
import { queryRun, readFacts } from '../../../src/state/read-model.ts';
import { createFakeCliAgent, type FakeCliRuntime, type FakeCliScenario } from '../../shared/fake-cli-agent.ts';
import { LiveBudgetExceededError } from '../../shared/live-policy.ts';
import { createLiveSession, createLiveWorkspace, runLiveMigration } from '../../shared/live-session.ts';

function jsScenario(): FakeCliScenario {
  const plan: Plan = {
    architecture: 'Three modular JS units (math, format, app) with node:test suites.',
    skippedSources: [],
    skippedScopes: [],
    skippedSymbols: [],
    dependencyBreaks: [],
    units: [
      {
        id: 'math',
        root: 'src/math',
        contract: 'Exports add(a, b)',
        dependsOn: [],
        sources: ['math.ts'],
        sourceLines: 3,
        planState: 'planned',
        tasks: [{
          id: 'math-impl',
          description: 'Port math.ts',
          sources: ['math.ts'],
          paths: ['src/math/math.js'],
          dependsOn: [],
        }],
      },
      {
        id: 'format',
        root: 'src/format',
        contract: 'Exports label(name, value)',
        dependsOn: [],
        sources: ['format.ts'],
        sourceLines: 3,
        planState: 'planned',
        tasks: [{
          id: 'format-impl',
          description: 'Port format.ts',
          sources: ['format.ts'],
          paths: ['src/format/format.js'],
          dependsOn: [],
        }],
      },
      {
        id: 'app',
        root: 'src/app',
        contract: 'Exports summary(a, b)',
        dependsOn: ['math', 'format'],
        sources: ['app.ts'],
        sourceLines: 6,
        planState: 'planned',
        tasks: [{
          id: 'app-impl',
          description: 'Port app.ts and tests',
          sources: ['app.ts'],
          paths: ['src/app/app.js', 'src/app/app.test.js'],
          dependsOn: [],
        }],
      },
    ],
  };

  return {
    plan,
    planStep: {
      requireMcpSymbol: 'add',
      requireReadOnlyHooks: true,
    },
    scaffold: {
      result: { status: 'pass', summary: 'Scaffolded workspace', findings: [] },
      files: {
        'package.json': '{"name":"live-demo","type":"module"}\n',
        'src/math/math.js': 'export function add() { return 0; }\n',
        'src/format/format.js': 'export function label() { return ""; }\n',
        'src/app/app.js': 'export function summary() { return ""; }\n',
      },
    },
    tasks: {
      'math-impl': {
        result: { status: 'pass', summary: 'Ported math.ts', findings: [] },
        requireSourceFile: 'math.ts',
        requireMcpSymbol: 'add',
        files: {
          'src/math/math.js': 'export function add(a, b) {\n  return a + b;\n}\n',
        },
      },
      'format-impl': {
        result: { status: 'pass', summary: 'Ported format.ts', findings: [] },
        files: {
          'src/format/format.js': 'export function label(name, value) {\n  return `${name}=${value}`;\n}\n',
        },
      },
      'app-impl': {
        result: { status: 'pass', summary: 'Ported app.ts and tests', findings: [] },
        files: {
          'src/app/app.js': [
            "import { add } from '../math/math.js';",
            "import { label } from '../format/format.js';",
            'export function summary(a, b) {',
            "  return label('sum', add(a, b));",
            '}',
          ].join('\n') + '\n',
          'src/app/app.test.js': [
            "import assert from 'node:assert/strict';",
            "import test from 'node:test';",
            "import { summary } from './app.js';",
            "test('summary combines label and add', () => {",
            "  assert.equal(summary(4, 6), 'sum=10');",
            '});',
          ].join('\n') + '\n',
        },
      },
    },
    reviews: {
      default: {
        result: { status: 'pass', summary: 'Parity verified', findings: [] },
        requireReadOnlyHooks: true,
      },
    },
  };
}

describe('runtime-swappable guarded dispatch and replay', () => {
  it.each<FakeCliRuntime>(['antigravity', 'claude-code'])(
    'runs full migration, real Lore MCP, record/replay, and selective routing on %s',
    async runtime => {
      const root = await mkdtemp(join(tmpdir(), `raa-sys-rt-${runtime}-`));
      try {
        const workspace = await createLiveWorkspace(join(root, 'full'), 'javascript', runtime);
        const replayDir = join(root, 'recorded');
        const cliCommand = await createFakeCliAgent(join(root, 'fake-cli'), jsScenario(), runtime);
        const model = `fake-${runtime}-model`;

        const fullSession = createLiveSession(workspace.spec, {
          runtime,
          model,
          cliCommand,
          maxCalls: 12,
          recordReplayDir: replayDir,
        });

        const signal = new AbortController().signal;
        const head = await runLiveMigration(fullSession, 'run', 'final', signal);
        expect(head.name).toBe('final');
        expect(fullSession.stats.routed).toBe(9);
        expect(fullSession.stats.physicalCalls).toBe(9);
        expect(fullSession.stats.inputTokens).toBe(9 * 120);
        expect(fullSession.stats.outputTokens).toBe(9 * 45);
        expect(fullSession.stats.cost).toBeCloseTo(9 * 0.002);

        const facts = queryRun(database(fullSession.spec), readFacts)!;
        expect(facts.run.status).toBe('completed');
        expect(facts.units.every(u => u.status === 'done')).toBe(true);

        await deliver(fullSession.spec, 'head', 'refs/heads/live-full', undefined, signal);
        const fixtures = await readdir(replayDir);
        expect(fixtures.length).toBeGreaterThanOrEqual(8);

        const hybridWorkspace = await createLiveWorkspace(join(root, 'hybrid'), 'javascript', runtime);
        const replayFallbackSpec = parseConfig({
          ...structuredClone(hybridWorkspace.spec),
          agents: {
            runtime: 'replay',
            replayDir,
            concurrency: 1,
            models: { default: { model } },
          },
        }, hybridWorkspace.stateDir);

        const hybridSession = createLiveSession(hybridWorkspace.spec, {
          runtime,
          model,
          cliCommand,
          maxCalls: 1,
          selector: { role: 'worker', job: 'task', unitId: 'math' },
          fallback: createDispatch(replayFallbackSpec),
        });

        const hybridHead = await runLiveMigration(hybridSession, 'run', 'final', signal);
        expect(hybridHead.name).toBe('final');
        expect(hybridSession.stats.routed).toBe(1);
        expect(hybridSession.stats.physicalCalls).toBe(1);

        const pureReplayWorkspace = await createLiveWorkspace(join(root, 'pure-replay'), 'javascript', runtime);
        const pureReplaySpec = parseConfig({
          ...structuredClone(pureReplayWorkspace.spec),
          agents: {
            runtime: 'replay',
            replayDir,
            concurrency: 1,
            models: { default: { model } },
          },
        }, pureReplayWorkspace.stateDir);
        const replayedHead = await migrate(pureReplaySpec, 'run', 'final', signal);
        expect(replayedHead.name).toBe('final');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('aborts before spawning when the call budget is exceeded', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-budget-'));
    try {
      const workspace = await createLiveWorkspace(root, 'javascript', 'antigravity');
      const cliCommand = await createFakeCliAgent(join(root, 'fake-cli'), jsScenario(), 'antigravity');

      const session = createLiveSession(workspace.spec, {
        runtime: 'antigravity',
        model: 'fake-antigravity-model',
        cliCommand,
        maxCalls: 2,
      });

      await expect(
        runLiveMigration(session, 'run', 'final', new AbortController().signal),
      ).rejects.toThrow(LiveBudgetExceededError);

      expect(session.stats.physicalCalls).toBe(2);
      expect(session.stats.routed).toBe(3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('denies sandboxed agent reads of unfiltered host source.path and uses read-only permissionMode for DeepSeek planner/reviewer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-confinement-'));
    try {
      const hostSource = join(root, 'host-source');
      const snapshotSource = join(root, 'snapshot-source');
      const targetDir = join(root, 'target');
      const workDir = join(root, 'work');
      const cliDir = join(root, 'cli');
      await Promise.all([
        mkdir(join(hostSource, '.git'), { recursive: true }),
        mkdir(snapshotSource, { recursive: true }),
        mkdir(targetDir, { recursive: true }),
        mkdir(workDir, { recursive: true }),
        mkdir(cliDir, { recursive: true }),
      ]);
      const hostSecret = join(hostSource, '.git', 'host-secret.txt');
      await writeFile(hostSecret, 'TOP_SECRET_HOST_ONLY', 'utf8');
      await writeFile(join(snapshotSource, 'allowed.ts'), 'export const x = 1;\n', 'utf8');

      const probeCli = join(cliDir, 'probe-dsh.mjs');
      const script = [
        `#!${process.execPath}`,
        "import { readFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        'const args = process.argv.slice(2);',
        "const permIndex = args.indexOf('--permission-mode');",
        'const permMode = permIndex >= 0 ? args[permIndex + 1] : null;',
        'const snapshotOk = readFileSync(join(process.env.RAA_SOURCE_PATH, "allowed.ts"), "utf8").includes("export const x");',
        'let leakedHost = false;',
        `try { leakedHost = readFileSync(${JSON.stringify(hostSecret)}, "utf8").includes("TOP_SECRET"); } catch { leakedHost = false; }`,
        'const payload = JSON.stringify({ status: "pass", summary: JSON.stringify({ permMode, snapshotOk, leakedHost }), findings: [] });',
        'process.stdout.write(JSON.stringify({ type: "final", text: payload, reason: { kind: "completed" } }) + "\\n");',
      ].join('\n') + '\n';
      await writeFile(probeCli, script, 'utf8');
      if (preservesPosixMode()) await chmod(probeCli, 0o755);

      const cliCommand = preservesPosixMode()
        ? probeCli
        : join(cliDir, 'probe-dsh.cmd');
      if (!preservesPosixMode()) {
        await writeFile(cliCommand, `@echo off\r\n"${process.execPath}" "${probeCli}" %*\r\n`, 'utf8');
      }

      const spec = parseConfig({
        name: 'dsh-confinement',
        stateDir: join(root, 'state'),
        source: { path: hostSource, languages: ['typescript'] },
        target: { path: targetDir, language: 'javascript' },
        agents: { runtime: 'deepseek', cliCommand },
      }, root);

      const accounting: Accounting = {
        start: () => 'inv-1',
        finish: () => {},
      };
      const dispatch = createDispatch(spec);
      const env = { cwd: workDir, sourceRoot: snapshotSource, signal: new AbortController().signal };

      const reviewerRes = await dispatch({
        role: 'reviewer',
        job: 'review',
        workId: 'rev-1',
        attempt: 1,
        architecture: 'arch',
        scope: ['.'],
        guidance: [],
      }, env, accounting);
      expect(JSON.parse(reviewerRes.summary)).toEqual({
        permMode: 'read-only',
        snapshotOk: true,
        leakedHost: false,
      });

      const workerRes = await dispatch({
        role: 'worker',
        job: 'task',
        workId: 'task-1',
        attempt: 1,
        architecture: 'arch',
        scope: ['.'],
        guidance: [],
      }, env, accounting);
      expect(JSON.parse(workerRes.summary)).toEqual({
        permMode: 'workspace-write',
        snapshotOk: true,
        leakedHost: false,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
