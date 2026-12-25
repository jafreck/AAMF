import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { main } from '../../src/index.ts';
import { initialize } from '../qualification/fixture.ts';

function environment() {
  const root = mkdtempSync(resolve('.lifecycle-'));
  const script = join(root, 'fixture.ts');
  const isWin = process.platform === 'win32';
  const provider = isWin ? join(root, 'fixture.cmd') : script;
  const config = join(root, 'migration.config.json');
  const target = join(root, 'target');
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => {
    stdout.mockRestore();
    stderr.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });
  const settings = initialize(root, { runtime: 'claude-code', cliCommand: provider });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  copyFileSync(join(import.meta.dirname, '../qualification/fixture.ts'), script);
  chmodSync(script, 0o755);
  if (isWin) writeFileSync(provider, `@echo off\r\n"${process.execPath}" "%~dp0fixture.ts" %*\r\n`);
  async function cli(...args: string[]) {
    stdout.mockClear();
    stderr.mockClear();
    const code = await main(['-c', config, ...args]);
    return { code, output: stdout.mock.calls.map(([line]) => line).join('\n'),
      diagnostic: stderr.mock.calls.map(([line]) => line).join('\n') };
  }
  return { cli, config, root, settings, provider, target };
}

it('checks the provider and Git without changing an existing checkout or invoking a migration', async () => {
  const { cli, provider, root, target } = environment();
  execFileSync('git', ['init', '-q', target]);
  const before = readdirSync(target);
  const probe = await cli('preflight', '--json');
  expect(probe.code, probe.diagnostic).toBe(0);
  expect(JSON.parse(probe.output)).toMatchObject({
    git: { initializationRequired: false }, provider: { runtime: 'claude-code', version: '1.0.0 (fixture)' },
    indexerProbeSkipped: false, ok: true,
  });
  writeFileSync(provider, process.platform === 'win32' ? '@echo --output-format\r\n' : '#!/bin/sh\necho --output-format\n');
  const unsupported = await cli('preflight', '--skip-index');
  expect(unsupported.code).toBe(1);
  expect(JSON.parse(unsupported.output).ok).toBe(false);
  expect(unsupported.diagnostic).toContain('missing CLI capabilities');
  expect(readdirSync(target)).toEqual(before);
  expect(existsSync(join(root, 'state'))).toBe(false);
  expect(readdirSync(root).some(name => name.startsWith('.aamf-probe-'))).toBe(false);
});

it('distinguishes invalid settings from a missing executable and rejects unsafe output roots', async () => {
  const { cli, config, settings, root } = environment();
  writeFileSync(config, JSON.stringify({ ...settings, unexpected: true }));
  expect((await cli('run', '--dry-run')).diagnostic).toContain('INVALID_CONFIGURATION');
  writeFileSync(config, JSON.stringify({ ...settings, target: { ...settings.target,
    commands: { build: 'missing-aamf-compiler --build' } } }));
  expect((await cli('preflight')).diagnostic).toContain('Missing target build tool');
  writeFileSync(config, JSON.stringify({ ...settings, pipeline: { stateDir: 'target/state' } }));
  expect((await cli('run', '--dry-run')).diagnostic).toContain('non-overlapping');
  expect(existsSync(join(root, 'target'))).toBe(false);
});

it('keeps invocation settings, stop boundaries and export destinations isolated across CLI calls', async () => {
  const { cli, config, settings, root, target } = environment();
  const listeners = process.listenerCount('SIGINT');
  const initial = await cli('--log-level', 'debug', 'run', '--until', 'init');
  expect(initial.code, initial.diagnostic).toBe(0);
  expect(JSON.parse(initial.output).name).toBe('init');
  expect(initial.diagnostic).toContain('debug');
  const resume = await cli('resume', '--until', 'plan');
  expect(resume.code, resume.diagnostic).toBe(0);
  expect(JSON.parse(resume.output).name).toBe('plan');
  expect(resume.diagnostic).toBe('');
  const archive = join(root, 'backup');
  const backup = await cli('backup', archive);
  expect(backup.code, backup.diagnostic).toBe(0);
  expect((await cli('restore', archive)).code).not.toBe(0);
  const rewound = await cli('resume', '--from-safe-point', 'init', '--until', 'init');
  expect(rewound.code, rewound.diagnostic).toBe(0);
  const first = JSON.parse(initial.output);
  const delivered = await cli('export', 'safe:init', '--ref', 'refs/heads/checkpoint');
  expect(delivered.code, delivered.diagnostic).toBe(0);
  expect(execFileSync('git', ['rev-parse', 'refs/heads/checkpoint'], { cwd: target, encoding: 'utf8' }).trim()).toBe(first.commit);
  expect((await cli('export', 'safe:plan', '--ref', 'refs/heads/invalid')).code).toBe(1);
  expect((await cli('retry', 'task:unknown', '--guidance', 'extra tests', '--dry-run')).code).toBe(1);
  expect((await cli('adopt', 'nonexistent')).code).toBe(1);
  mkdirSync(join(root, 'replay'));
  writeFileSync(config, JSON.stringify({ ...settings, agents: { runtime: 'replay', replayDir: 'replay' } }));
  const replay = await cli('preflight', '--skip-index');
  expect(replay.code, replay.diagnostic).toBe(0);
  expect(JSON.parse(replay.output).provider).toEqual({ runtime: 'replay' });
  expect(process.listenerCount('SIGINT')).toBe(listeners);
}, 60000);

it('resumes planning after exhausted plan attempts without requiring rewind init', async () => {
  const { cli, config, root, settings } = environment();
  const isWin = process.platform === 'win32';
  const script = join(root, 'planner-fixture.mjs');
  const provider = isWin ? join(root, 'planner-fixture.cmd') : script;
  const writeReply = (payload: object) => {
    writeFileSync(script, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.0.0 (fixture)'); process.exit(0); }
if (args.includes('--help')) { console.log('--output-format --model --append-system-prompt --strict-mcp-config --tools --add-dir'); process.exit(0); }
console.log(JSON.stringify({ result: JSON.stringify(${JSON.stringify(payload)}), usage: { input_tokens: 1, output_tokens: 1 } }));
`);
    chmodSync(script, 0o755);
  };
  writeReply({ status: 'failed', summary: 'first session failed' });
  if (isWin) writeFileSync(provider, `@echo off\r\n"${process.execPath}" "%~dp0planner-fixture.mjs" %*\r\n`);
  writeFileSync(config, JSON.stringify({
    ...settings,
    verification: { ...settings.verification, maxUnitRetries: 0 },
    agents: { ...settings.agents, cliCommand: provider, schemaRetries: 0 },
  }));
  const init = await cli('run', '--until', 'init');
  expect(init.code, init.diagnostic).toBe(0);
  const first = await cli('resume', '--until', 'plan');
  expect(first.code).not.toBe(0);
  expect(first.diagnostic).toContain('No valid plan: first session failed');
  writeReply({
    status: 'pass', summary: 'recovered', plan: {
      architecture: 'ES modules', fileMappings: { 'twice.ts': 'src/index.js' },
      obligations: [{ id: 'signed', description: 'Double signed numbers' }],
      finalization: { tests: ['public.test.js'], documentation: ['README.md'] },
      units: [{ id: 'math', root: '.', contract: 'Export twice', mode: 'serial',
        tasks: [{ id: 'multiply', description: 'Port twice', sources: ['twice.ts'],
          paths: ['src/index.js'], obligations: ['signed'] }] }],
    },
  });
  const second = await cli('resume', '--until', 'plan');
  expect(second.code, second.diagnostic).toBe(0);
  expect(JSON.parse(second.output).name).toBe('plan');
});
