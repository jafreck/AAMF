import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createBackend } from '../../src/backend.ts';
import { load } from '../../src/config.ts';
import { createProcessControlPlane, main, sanitizeSpecForDisplay } from '../../src/index.ts';
import { database } from '../../src/run.ts';
import { claim, finish, open } from '../../src/state/schema.ts';
import { savePlan } from '../../src/state/store.ts';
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
      const processControl = createProcessControlPlane(cfgPath, spec, backend);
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
});
