import { execFile as execFileCb } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { Plan } from '../../../src/contracts.ts';
import { createFakeCliAgent, type FakeCliScenario } from '../../shared/fake-cli-agent.ts';

const execFile = promisify(execFileCb);

async function runCli(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  const entry = existsSync(resolve('dist/index.js')) ? resolve('dist/index.js') : resolve('src/index.ts');
  return execFile(process.execPath, [entry, ...args], { cwd: process.cwd() });
}

describe('compiled CLI full lifecycle', () => {
  it('executes preflight, dry-run, run, resume, undo, retry, export, and rewind via CLI subprocess', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-cli-subproc-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(sourceDir, { recursive: true });
      await writeFile(
        join(sourceDir, 'package.json'),
        JSON.stringify({ name: 'cli-subproc-src', private: true, type: 'module' }, null, 2) + '\n',
        'utf8',
      );
      await writeFile(
        join(sourceDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
          },
          include: ['calc.ts'],
        }, null, 2) + '\n',
        'utf8',
      );
      await writeFile(join(sourceDir, 'calc.ts'), 'export function twice(n: number): number {\n  return n * 2;\n}\n', 'utf8');

      const plan: Plan = {
        architecture: 'Single JS module for calc.',
        skippedSources: [],
        units: [{
          id: 'calc',
          root: 'src/calc',
          contract: 'Exports twice(n)',
          dependsOn: [],
          tasks: [{
            id: 'calc-impl',
            description: 'Port calc.ts',
            sources: ['calc.ts'],
            paths: ['src/calc/calc.js', 'src/calc/calc.test.js'],
            dependsOn: [],
          }],
        }],
      };

      const scenario: FakeCliScenario = {
        plan,
        scaffold: {
          result: { status: 'pass', summary: 'Scaffolded', findings: [] },
          files: {
            'package.json': '{"name":"cli-out","type":"module"}\n',
            'src/calc/calc.js': 'export function twice() { return 0; }\n',
          },
        },
        tasks: {
          'calc-impl': {
            result: { status: 'pass', summary: 'Ported calc.ts', findings: [] },
            files: {
              'src/calc/calc.js': 'export function twice(n) {\n  return n * 2;\n}\n',
              'src/calc/calc.test.js': [
                "import assert from 'node:assert/strict';",
                "import test from 'node:test';",
                "import { twice } from './calc.js';",
                "test('twice doubles input', () => {",
                '  assert.equal(twice(7), 14);',
                '});',
              ].join('\n') + '\n',
            },
          },
        },
        reviews: {
          default: { result: { status: 'pass', summary: 'Verified', findings: [] } },
        },
      };

      const cliCommand = await createFakeCliAgent(join(root, 'fake-agy'), scenario, 'antigravity');
      const cfgPath = join(root, 'migration.config.json');
      await writeFile(cfgPath, JSON.stringify({
        name: 'cli-e2e',
        stateDir: './state',
        source: {
          path: './source',
          languages: ['typescript'],
          entryPoints: ['calc.ts'],
          assets: [
            { path: 'package.json', role: 'reference' },
            { path: 'tsconfig.json', role: 'reference' },
          ],
        },
        target: {
          path: './target',
          language: 'javascript',
          commands: {
            build: 'node --check src/calc/calc.js',
            test: 'node --test',
          },
        },
        checks: { lint: 'off', review: 'unit', offline: true },
        agents: {
          runtime: 'antigravity',
          cliCommand,
          concurrency: 1,
        },
      }, null, 2), 'utf8');

      const preflightOut = JSON.parse((await runCli(['-c', cfgPath, 'preflight'])).stdout) as { ok: boolean; agent: { runtime: string } };
      expect(preflightOut.ok).toBe(true);
      expect(preflightOut.agent.runtime).toBe('antigravity');

      const dryRunOut = JSON.parse((await runCli(['-c', cfgPath, 'run', '--dry-run'])).stdout) as { executed: boolean; runtime: string };
      expect(dryRunOut.executed).toBe(false);
      expect(dryRunOut.runtime).toBe('antigravity');

      const planRun = await runCli(['-c', cfgPath, 'run', '--until', 'plan', '--ui']);
      const planOut = JSON.parse(planRun.stdout) as { name: string };
      expect(planOut.name).toBe('plan');
      expect(planRun.stderr).toMatch(/Dashboard: http:\/\/127\.0\.0\.1:\d+/);

      const finalOut = JSON.parse((await runCli(['-c', cfgPath, 'resume', '--until', 'final'])).stdout) as { name: string };
      expect(finalOut.name).toBe('final');

      const undoOut = JSON.parse((await runCli(['-c', cfgPath, 'undo', 'unit:calc'])).stdout) as { invalidatedUnits: string[] };
      expect(undoOut.invalidatedUnits).toEqual(['calc']);

      const retryOut = JSON.parse((await runCli(['-c', cfgPath, 'retry', 'unit:calc', '--guidance', 'Keep pure ESM'])).stdout) as { name: string };
      expect(retryOut.name).toBe('final');

      const exportOut = JSON.parse((await runCli(['-c', cfgPath, 'export', 'head', '--ref', 'cli-exported'])).stdout) as { commit: string };
      expect(exportOut.commit).toMatch(/^[a-f0-9]{40}$/);

      const tagOut = JSON.parse((await runCli(['-c', cfgPath, 'export', 'head', '--tag', 'v1-cli'])).stdout) as { commit: string };
      expect(tagOut.commit).toBe(exportOut.commit);

      const { stdout: exportedTree } = await execFile('git', ['ls-tree', '-r', '--name-only', 'refs/heads/cli-exported'], { cwd: targetDir });
      expect(exportedTree.trim().split('\n').sort()).toEqual([
        'package.json',
        'src/calc/calc.js',
        'src/calc/calc.test.js',
      ]);

      const { stdout: tagCommit } = await execFile('git', ['rev-parse', 'refs/tags/v1-cli'], { cwd: targetDir });
      expect(tagCommit.trim()).toBe(exportOut.commit);

      const rewindOut = JSON.parse((await runCli(['-c', cfgPath, 'rewind', 'skeleton'])).stdout) as { target: string };
      expect(rewindOut.target).toBe('skeleton');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
