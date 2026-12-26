import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDispatch } from '../../src/agents/index.ts';
import { parseConfig } from '../../src/config.ts';
import type { Plan } from '../../src/contracts.ts';
import { database, deliver, migrate } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import { createFakeCliAgent, type FakeCliScenario } from '../shared/fake-cli-agent.ts';
import {
  createLiveSession,
  createLiveWorkspace,
  LiveBudgetExceededError,
  liveMatches,
  liveModeBlocked,
  runLiveMigration,
} from './harness.ts';

function liveJsScenario(): FakeCliScenario {
  const plan: Plan = {
    architecture: 'Three modular JS units (math, format, app) with node:test suites.',
    skippedSources: [],
    units: [
      {
        id: 'math',
        root: 'src/math',
        contract: 'Exports add(a, b)',
        dependsOn: [],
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
        requireMcpConfig: true,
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
        result: { status: 'pass', summary: 'Ported app.ts', findings: [] },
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
      default: { result: { status: 'pass', summary: 'Parity verified', findings: [] } },
    },
  };
}

describe('live-agent migration harness', () => {
  it('enforces CI blocking and selector matching rules', () => {
    expect(liveModeBlocked({ CI: 'true' })).toBe(true);
    expect(liveModeBlocked({})).toBe(false);

    const assignment = {
      role: 'worker' as const,
      job: 'task' as const,
      unit: { id: 'math', root: 'src/math', contract: 'Exports add', dependsOn: [] },
      scope: ['src/math/math.js'],
    };
    expect(liveMatches(undefined, assignment)).toBe(true);
    expect(liveMatches({ role: 'worker', job: 'task', unitId: 'math', scope: 'src/math' }, assignment)).toBe(true);
    expect(liveMatches({ role: 'reviewer' }, assignment)).toBe(false);
    expect(liveMatches({ unitId: 'app' }, assignment)).toBe(false);
  });

  it('runs a full migration through the guarded live dispatcher, records replay fixtures, and supports selective live routing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-live-full-'));
    try {
      const workspace = await createLiveWorkspace(join(root, 'full'), 'javascript');
      const replayDir = join(root, 'recorded');
      const cliCommand = await createFakeCliAgent(join(root, 'fake-cli'), liveJsScenario());

      const fullSession = createLiveSession(workspace.spec, {
        runtime: 'claude-code',
        model: 'fake-live-model',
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

      const hybridWorkspace = await createLiveWorkspace(join(root, 'hybrid'), 'javascript');
      const replayFallbackSpec = parseConfig({
        ...structuredClone(hybridWorkspace.spec),
        agents: {
          runtime: 'replay',
          replayDir,
          concurrency: 1,
          models: { default: { model: 'fake-live-model' } },
        },
      }, hybridWorkspace.stateDir);

      const hybridSession = createLiveSession(hybridWorkspace.spec, {
        runtime: 'claude-code',
        model: 'fake-live-model',
        cliCommand,
        maxCalls: 1,
        selector: { role: 'worker', job: 'task', unitId: 'math' },
        fallback: createDispatch(replayFallbackSpec),
      });

      const hybridHead = await runLiveMigration(hybridSession, 'run', 'final', signal);
      expect(hybridHead.name).toBe('final');
      expect(hybridSession.stats.routed).toBe(1);
      expect(hybridSession.stats.physicalCalls).toBe(1);

      const pureReplayWorkspace = await createLiveWorkspace(join(root, 'pure-replay'), 'javascript');
      const pureReplaySpec = parseConfig({
        ...structuredClone(pureReplayWorkspace.spec),
        agents: {
          runtime: 'replay',
          replayDir,
          concurrency: 1,
          models: { default: { model: 'fake-live-model' } },
        },
      }, pureReplayWorkspace.stateDir);
      const replayedHead = await migrate(pureReplaySpec, 'run', 'final', signal);
      expect(replayedHead.name).toBe('final');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('aborts before spawning when the live call budget is exceeded', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-live-budget-'));
    try {
      const workspace = await createLiveWorkspace(root, 'javascript');
      const cliCommand = await createFakeCliAgent(join(root, 'fake-cli'), liveJsScenario());

      const session = createLiveSession(workspace.spec, {
        runtime: 'claude-code',
        model: 'fake-live-model',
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
});
