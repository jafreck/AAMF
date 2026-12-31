import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createBackend } from '../../src/backend.ts';
import { load } from '../../src/config.ts';
import { main } from '../../src/index.ts';
import { createProcessControlPlane, sanitizeSpecForDisplay } from '../../src/observability/control.ts';
import { database } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import { claim, finish, open } from '../../src/state/schema.ts';
import { recordCheckpoint, savePlan, setRunHead, updateTask, updateUnit } from '../../src/state/store.ts';
import { openGit } from '../../src/workspace/index.ts';
import { makeMultiUnitPlan } from '../shared/fixtures.ts';

describe('CLI guidance, inspect, and report commands', () => {
  it('manages persistent scoped guidance and inspects run state via CLI', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-cli-'));
    try {
      await mkdir(join(root, 'source'), { recursive: true });
      await mkdir(join(root, 'target'), { recursive: true });
      const cfgPath = join(root, 'migration.config.json');
      await writeFile(cfgPath, JSON.stringify({
        name: 'cli-test',
        stateDir: './state',
        source: { path: './source', languages: ['typescript'] },
        target: { path: './target', language: 'javascript' },
      }), 'utf8');

      const spec = load(cfgPath);
      await mkdir(spec.stateDir, { recursive: true });
      {
        using db = open(database(spec));
        const writer = claim(db, spec);
        savePlan(writer, makeMultiUnitPlan());
        finish(writer, 'paused');
      }

      const logs: string[] = [];
      const origLog = console.log;
      console.log = (msg?: unknown) => logs.push(typeof msg === 'string' ? msg : JSON.stringify(msg ?? ''));
      try {
        expect(await main(['-c', cfgPath, 'guidance', 'add', '--unit', 'alpha', 'Keep alpha zero-dep'])).toBe(0);
        expect(await main(['-c', cfgPath, 'guidance', 'list', '--active'])).toBe(0);
        expect(logs.at(-1)).toContain('Keep alpha zero-dep');

        expect(await main(['-c', cfgPath, 'guidance', 'disable', '1'])).toBe(0);
        expect(await main(['-c', cfgPath, 'guidance', 'list', '--active'])).toBe(0);
        expect(JSON.parse(logs.at(-1)!)).toEqual([]);

        expect(await main(['-c', cfgPath, 'inspect', 'units'])).toBe(0);
        expect(JSON.parse(logs.at(-1)!)).toHaveLength(3);

        expect(await main(['-c', cfgPath, 'report'])).toBe(0);
        expect(logs.at(-1)).toContain('# Migration Report: cli-test');

        expect(await main(['-c', cfgPath, 'report', '--json'])).toBe(0);
        expect(JSON.parse(logs.at(-1)!).name).toBe('cli-test');

        expect(await main(['--json', '-c', cfgPath, 'report'])).toBe(0);
        expect(JSON.parse(logs.at(-1)!).name).toBe('cli-test');

        const errors: string[] = [];
        const origError = console.error;
        console.error = (msg?: unknown) => errors.push(typeof msg === 'string' ? msg : JSON.stringify(msg ?? ''));
        try {
          expect(await main(['--json', '-c', cfgPath, 'inspect'])).toBe(0);
          expect(JSON.parse(logs.at(-1)!).run.name).toBe('cli-test');
          expect(await main(['-c', cfgPath, 'status', 'units'])).not.toBe(0);
          expect(await main(['-c', cfgPath, 'visualize'])).not.toBe(0);
          expect(await main(['-c', cfgPath, 'inspect', '--view', 'units'])).not.toBe(0);
          expect(await main(['-c', cfgPath, 'inspect', 'overview'])).toBe(1);
          expect(errors.at(-1)).toContain('Invalid inspection view: overview');
          expect(await main(['--unknown-flag', '-c', cfgPath, 'inspect'])).not.toBe(0);
          expect(await main(['-c', cfgPath, 'run'])).toBe(1);
          expect(errors.at(-1)).toContain('Run exists; use resume');
          expect(await main(['-c', cfgPath, 'export', 'safe:plan', '--ref', 'refs/heads/out'])).toBe(1);
          expect(errors.at(-1)).toContain('Unknown export source: safe:plan');
          expect(await main(['-c', cfgPath, 'export', 'head'])).toBe(1);
          expect(errors.at(-1)).toContain('Specify either --ref or --tag');
          expect(await main(['-c', cfgPath, 'export', 'head', '--ref', 'out', '--tag', 'v1'])).toBe(1);
          expect(errors.at(-1)).toContain('Specify either --ref or --tag, not both');
          expect(await main(['-c', cfgPath, 'export', 'head', '--tag', 'refs/heads/bad'])).toBe(1);
          expect(errors.at(-1)).toContain('Invalid tag name: refs/heads/bad');
        } finally {
          console.error = origError;
        }

        const emptyCfgPath = join(root, 'empty.config.json');
        await writeFile(emptyCfgPath, JSON.stringify({
          name: 'cli-empty-db',
          stateDir: './empty-state',
          source: { path: './source', languages: ['typescript'] },
          target: { path: './target', language: 'javascript' },
          agents: { runtime: 'antigravity', cliCommand: 'nonexistent-raa-cli-for-test' },
        }), 'utf8');
        await mkdir(join(root, 'empty-state'), { recursive: true });
        await writeFile(join(root, 'empty-state', 'run.db'), '');
        const emptyErrors: string[] = [];
        const origError2 = console.error;
        console.error = (msg?: unknown) => emptyErrors.push(typeof msg === 'string' ? msg : JSON.stringify(msg ?? ''));
        try {
          expect(await main(['-c', emptyCfgPath, 'run'])).toBe(1);
          expect(emptyErrors.at(-1)).not.toContain('Run exists; use resume');
        } finally {
          console.error = origError2;
        }
      } finally {
        console.log = origLog;
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('redacts environment values in viewable config documents', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-ui-config-'));
    try {
      await mkdir(join(root, 'source'), { recursive: true });
      await mkdir(join(root, 'target'), { recursive: true });
      const cfgPath = join(root, 'migration.config.json');
      await writeFile(cfgPath, JSON.stringify({
        name: 'ui-config-view',
        stateDir: './state',
        source: {
          path: './source',
          languages: ['typescript'],
          indexing: {
            indexers: {
              typescript: {
                env: { INDEX_SECRET: 'top-secret' },
              },
            },
          },
        },
        target: { path: './target', language: 'javascript' },
        agents: {
          env: { API_TOKEN: 'secret-token' },
        },
      }), 'utf8');

      const spec = load(cfgPath);
      const sanitized = sanitizeSpecForDisplay(spec);
      expect(sanitized.agents.env.API_TOKEN).toBe('[redacted]');
      expect(sanitized.source.indexing.indexers.typescript?.env.INDEX_SECRET).toBe('[redacted]');
      expect(sanitized.dependencies).toBe('allow-all');
      expect(sanitized.planning).toEqual({ maxUnitFiles: 100, maxUnitLines: 25_000 });

      const backend = createBackend();
      const processControl = createProcessControlPlane(cfgPath, spec, backend, resolve('src/index.ts'));
      expect(processControl.configDocument().path).toBe(cfgPath);
      expect(processControl.configDocument().config.agents.env.API_TOKEN).toBe('[redacted]');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('formats invalid configuration errors as JSON in --json mode and as a multi-line list in TTY mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-cli-invalid-cfg-'));
    try {
      const invalidCfgPath = join(root, 'migration.config.json');
      await writeFile(invalidCfgPath, JSON.stringify({
        name: 'bad-config',
        source: { path: './source', languages: ['typescript'] },
        target: { path: './target', language: 'rust', commands: { lint: false } },
        checks: { lint: 'hard' },
        policy: { allowExternalDependencies: false },
      }), 'utf8');

      const errors: string[] = [];
      const origError = console.error;
      const origTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
      console.error = (msg?: unknown) => errors.push(typeof msg === 'string' ? msg : JSON.stringify(msg ?? ''));
      try {
        expect(await main(['--json', '-c', invalidCfgPath, 'inspect'])).toBe(1);
        const parsed: unknown = JSON.parse(errors.at(-1)!);
        expect(parsed).toMatchObject({
          code: 'INVALID_CONFIGURATION',
          issues: expect.arrayContaining([
            expect.objectContaining({ path: expect.any(Array), message: expect.any(String) }),
          ]),
          error: expect.any(String),
        });

        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
        expect(await main(['-c', invalidCfgPath, 'inspect'])).toBe(1);
        const human = errors.at(-1)!;
        const lines = human.split('\n');
        expect(lines[0]).toBe('✗ Invalid configuration:');
        expect(lines.length).toBeGreaterThanOrEqual(2);
        for (const line of lines.slice(1)) {
          expect(line).toMatch(/^  - .+?: .+/);
        }
      } finally {
        console.error = origError;
        if (origTty) Object.defineProperty(process.stdout, 'isTTY', origTty);
        else Reflect.deleteProperty(process.stdout, 'isTTY');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('normalizes short branch names and --tag in raa export', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-cli-export-'));
    try {
      await mkdir(join(root, 'source'), { recursive: true });
      await mkdir(join(root, 'target'), { recursive: true });
      const cfgPath = join(root, 'migration.config.json');
      await writeFile(cfgPath, JSON.stringify({
        name: 'cli-export-test',
        stateDir: './state',
        source: { path: './source', languages: ['typescript'] },
        target: { path: './target', language: 'javascript' },
      }), 'utf8');

      const spec = load(cfgPath);
      await mkdir(spec.stateDir, { recursive: true });
      let expectedCommit: string;
      let runId: string;
      {
        using db = open(database(spec));
        const writer = claim(db, spec);
        runId = writer.runId;
        await using git = await openGit(spec, runId);
        const initRev = await git.initial();
        expectedCommit = initRev.commit;
        setRunHead(writer, initRev, 'paused');
        recordCheckpoint(writer, { name: 'init', stage: 0, revision: initRev });
        finish(writer, 'paused');
      }

      const logs: string[] = [];
      const errors: string[] = [];
      const origLog = console.log;
      const origError = console.error;
      console.log = (msg?: unknown) => logs.push(typeof msg === 'string' ? msg : JSON.stringify(msg ?? ''));
      console.error = (msg?: unknown) => errors.push(typeof msg === 'string' ? msg : JSON.stringify(msg ?? ''));
      try {
        expect(await main(['--json', '-c', cfgPath, 'export', 'head', '--ref', 'migrated'])).toBe(0);
        expect(JSON.parse(logs.at(-1)!).commit).toBe(expectedCommit);

        expect(await main(['--json', '-c', cfgPath, 'export', 'head', '--tag', 'v1.0.0'])).toBe(0);
        expect(JSON.parse(logs.at(-1)!).commit).toBe(expectedCommit);

        expect(await main(['--json', '-c', cfgPath, 'export', 'head', '--ref', 'refs/evil/foo'])).toBe(1);
        expect(await main(['--json', '-c', cfgPath, 'export', 'head', '--ref', 'refs/heads/'])).toBe(1);
        expect(await main(['--json', '-c', cfgPath, 'export', 'head', '--tag', 'refs/tags/'])).toBe(1);

        errors.length = 0;
        expect(await main(['--json', '-c', cfgPath, 'resume', '--ui', '--until', 'bogus'])).toBe(1);
        expect(await main(['--json', '-c', cfgPath, 'retry', 'unit:alpha', '--ui', '--until', 'bogus'])).toBe(1);
        expect(errors.join('\n')).not.toContain('Dashboard:');
      } finally {
        console.log = origLog;
        console.error = origError;
      }

      await using git = await openGit(spec, runId, { readOnly: true });
      expect(await git.observeRef('refs/heads/migrated')).toBe(expectedCommit);
      expect(await git.observeRef('refs/tags/v1.0.0')).toBe(expectedCommit);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('previews blast radius for retry --dry-run and undo --dry-run without modifying state', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-cli-dry-run-'));
    try {
      await mkdir(join(root, 'source', 'src'), { recursive: true });
      await writeFile(join(root, 'source', 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
      await mkdir(join(root, 'target'), { recursive: true });
      const cfgPath = join(root, 'migration.config.json');
      await writeFile(cfgPath, JSON.stringify({
        name: 'cli-dry-run-test',
        stateDir: './state',
        source: { path: './source', languages: ['typescript'] },
        target: { path: './target', language: 'javascript' },
      }), 'utf8');

      const spec = load(cfgPath);
      await mkdir(spec.stateDir, { recursive: true });
      {
        using db = open(database(spec));
        const writer = claim(db, spec);
        await using git = await openGit(spec, writer.runId);
        const initRev = await git.initial();
        setRunHead(writer, initRev, 'paused');
        await git.setRef(`${git.runPrefix}/head`, initRev);
        recordCheckpoint(writer, { name: 'init', stage: 0, revision: initRev });
        savePlan(writer, makeMultiUnitPlan());
        updateUnit(writer, 'alpha', { status: 'done' });
        updateUnit(writer, 'beta', { status: 'done' });
        updateUnit(writer, 'app', { status: 'done' });
        updateTask(writer, 'alpha-a', { status: 'done' });
        updateTask(writer, 'alpha-b', { status: 'done' });
        updateTask(writer, 'beta-c', { status: 'done' });
        updateTask(writer, 'app-main', { status: 'done' });
        finish(writer, 'paused');
      }

      const readRefs = () => execFileSync('git', ['for-each-ref', '--format=%(refname) %(objectname)'], {
        cwd: spec.target.path,
        encoding: 'utf8',
      });
      const factsBefore = queryRun(database(spec), readFacts);
      const refsBefore = readRefs();

      const logs: string[] = [];
      const origLog = console.log;
      const origTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
      console.log = (msg?: unknown) => logs.push(typeof msg === 'string' ? msg : JSON.stringify(msg ?? ''));
      try {
        expect(await main(['--json', '-c', cfgPath, 'retry', 'task:alpha-b', '--dry-run'])).toBe(0);
        const retryJson = JSON.parse(logs.at(-1)!);
        expect(retryJson.mode).toBe('Dry-run');
        expect(retryJson.executed).toBe(false);
        expect(retryJson.undoPreview).toEqual({
          targetKind: 'task',
          unitId: 'alpha',
          taskId: 'alpha-b',
          invalidatedUnits: ['alpha', 'app'],
          invalidatedTasks: ['alpha-b', 'app-main'],
          preservedUnits: ['beta'],
          preservedTasks: ['alpha-a', 'beta-c'],
        });

        expect(await main(['--json', '-c', cfgPath, 'undo', 'unit:alpha', '--dry-run'])).toBe(0);
        const undoJson = JSON.parse(logs.at(-1)!);
        expect(undoJson).toEqual({
          targetKind: 'unit',
          unitId: 'alpha',
          taskId: null,
          invalidatedUnits: ['alpha', 'app'],
          invalidatedTasks: ['alpha-a', 'alpha-b', 'app-main'],
          preservedUnits: ['beta'],
          preservedTasks: ['beta-c'],
        });

        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

        expect(await main(['-c', cfgPath, 'retry', 'task:alpha-b', '--dry-run'])).toBe(0);
        const retryHuman = logs.at(-1)!;
        expect(retryHuman).toContain('Dry-run preview (until: final)');
        expect(retryHuman).toContain('Undo preview (task:alpha-b)');
        expect(retryHuman).toContain('Invalidated units (2): alpha, app');
        expect(retryHuman).toContain('Invalidated tasks (2): alpha-b, app-main');
        expect(retryHuman).toContain('Preserved units   (1): beta');
        expect(retryHuman).toContain('Preserved tasks   (2): alpha-a, beta-c');

        expect(await main(['-c', cfgPath, 'undo', 'unit:alpha', '--dry-run'])).toBe(0);
        const undoHuman = logs.at(-1)!;
        expect(undoHuman).toContain('Undo preview (unit:alpha)');
        expect(undoHuman).toContain('Invalidated units (2): alpha, app');
        expect(undoHuman).toContain('Invalidated tasks (3): alpha-a, alpha-b, app-main');
        expect(undoHuman).toContain('Preserved units   (1): beta');
        expect(undoHuman).toContain('Preserved tasks   (1): beta-c');
      } finally {
        console.log = origLog;
        if (origTtyDescriptor) {
          Object.defineProperty(process.stdout, 'isTTY', origTtyDescriptor);
        } else {
          Object.defineProperty(process.stdout, 'isTTY', { value: undefined, configurable: true });
        }
      }

      const factsAfter = queryRun(database(spec), readFacts);
      const refsAfter = readRefs();
      expect(factsAfter).toEqual(factsBefore);
      expect(refsAfter).toBe(refsBefore);

      const errOrigLog = console.log;
      const errOrigErr = console.error;
      const errLogs: string[] = [];
      console.log = (msg?: unknown) => errLogs.push(typeof msg === 'string' ? msg : JSON.stringify(msg ?? ''));
      console.error = () => {};
      try {
        expect(await main(['--json', '-c', cfgPath, 'undo', 'unit:missing', '--dry-run'])).toBe(1);
        expect(await main(['--json', '-c', cfgPath, 'retry', 'unit:missing', '--dry-run'])).toBe(1);

        {
          using db = open(database(spec));
          const writer = claim(db, spec);
          updateUnit(writer, 'beta', { status: 'pending' });
          updateTask(writer, 'beta-c', { status: 'pending' });
          finish(writer, 'paused');
        }
        expect(await main(['--json', '-c', cfgPath, 'undo', 'task:app-main', '--dry-run'])).toBe(0);
        expect(JSON.parse(errLogs.at(-1)!)).toEqual({
          targetKind: 'task',
          unitId: 'app',
          taskId: 'app-main',
          invalidatedUnits: ['app'],
          invalidatedTasks: ['app-main'],
          preservedUnits: ['alpha'],
          preservedTasks: ['alpha-a', 'alpha-b'],
        });

        await rm(database(spec), { force: true });
        expect(await main(['--json', '-c', cfgPath, 'undo', 'unit:alpha', '--dry-run'])).toBe(1);
        expect(await main(['--json', '-c', cfgPath, 'retry', 'unit:alpha', '--dry-run'])).toBe(1);

        await writeFile(database(spec), 'not a sqlite database', 'utf8');
        expect(await main(['--json', '-c', cfgPath, 'undo', 'unit:alpha', '--dry-run'])).toBe(1);
        expect(await main(['--json', '-c', cfgPath, 'retry', 'unit:alpha', '--dry-run'])).toBe(1);
      } finally {
        console.log = errOrigLog;
        console.error = errOrigErr;
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
