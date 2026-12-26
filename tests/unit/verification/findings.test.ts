import { SandboxService } from '@cadre-dev/framework/runtime';
import { scriptCommands } from '../../shared/sandbox.ts';
import { fixture } from '../../shared/verification.ts';
import { createVerify } from '../../../src/verification/index.ts';
import { disposable } from '../../../src/verification/sandbox.ts';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.restoreAllMocks());

it('accepts repair scopes only from validated command envelopes, never file locations or text', async () => {
  const { verify } = await fixture();
  const finding = { id: 'wrong', severity: 'major', category: 'behavior', message: 'wrong sign', filePath: 'src/other.js', line: 7 };
  const commands = scriptCommands(async () => { throw new Error('Unexpected command'); });
  const run = async (findings: unknown[]) => {
    commands.mockResolvedValueOnce({
      stdout: `AAMF_GATE_FINDINGS_V1 ${JSON.stringify({ findings })}`, exitCode: 7,
      stderr: '', durationMs: 0, timedOut: false,
    });
    return (await verify('scaffold')).at(-1);
  };
  const scoped = { ...finding, repairPaths: ['src/index.js'], sourceRef: 'old.js::evaluate' };
  expect(await run([scoped])).toMatchObject({
    passed: false, exitCode: 7, findings: [{
      id: 'wrong', paths: ['src/index.js'], category: 'behavior', sourceRef: 'old.js::evaluate', filePath: 'src/other.js', line: 7,
    }],
    diagnostics: expect.stringContaining('wrong sign (src/other.js:7)'),
  });
  for (const cases of [[finding], [scoped, scoped], [{ ...scoped, repairPaths: ['../escape'] }], [{ ...scoped, severity: '' }]]) {
    expect((await run(cases))?.findings).toBeUndefined();
  }
});

it('applies pack diagnostic filtering to intermediate scopes only and preserves oracle output', async () => {
  const { spec, env, put } = await fixture();
  spec.target.language = 'rust';
  spec.policy.allowExternalDependencies = false;
  await put('Cargo.toml', '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2024"\n');
  await put('Cargo.lock', 'version = 4\n[[package]]\nname = "demo"\nversion = "0.1.0"\n');
  const warning = [
    'warning: unused dependency `dep_a`',
    ' --> Cargo.toml:6:1',
    '  |',
    '6 | dep_a = "1.0"',
    '  | ^^^^^^^^^^^^^',
    '  |',
    '  = note: `cargo::unused_dependencies` is set to `warn` by default',
    'help: consider removing the dependency on `dep_a`',
    'warning: `demo` (manifest) generated 1 warning',
  ].join('\n');
  const verify = (scope: 'scaffold' | 'unit' | 'workspace' | 'cold') => createVerify(spec)({
    ...env,
    scope,
    ...(scope === 'unit'
      ? { unit: { id: 'demo', root: '.', contract: 'demo', dependsOn: [], tasks: [], packageName: 'demo', wiring: {} } }
      : {}),
  });
  let fallback: (command: string) => { stdout?: string; stderr?: string; exitCode?: number } = () => ({ stderr: warning });
  scriptCommands(async ({ command, args, cwd }) => {
    const line = [command, ...(args ?? [])].join(' ');
    if (line.includes('metadata --locked --offline')) {
      return {
        stdout: JSON.stringify({ packages: [{ name: 'demo', version: '0.1.0', source: null, manifest_path: `${cwd}/Cargo.toml` }] }),
      };
    }
    if (line.includes('tree --workspace --all-features --locked --offline')) {
      return { stdout: `demo v0.1.0 (${cwd})\n` };
    }
    return fallback(line);
  });

  const scaffold = await verify('scaffold');
  expect(scaffold.find(gate => gate.name === 'scaffold-build')).toMatchObject({ passed: true, diagnostics: 'Exit 0' });

  fallback = () => ({ stderr: `${warning}\nerror[E0425]: cannot find value`, exitCode: 101 });
  const unitFailed = await verify('unit');
  const failedGate = unitFailed.find(gate => gate.name === 'unit-build');
  expect(failedGate).toMatchObject({ passed: false, exitCode: 101 });
  expect(failedGate?.diagnostics).not.toContain('unused dependency');
  expect(failedGate?.diagnostics).toContain('error[E0425]: cannot find value');

  fallback = () => ({ stderr: warning });
  const workspace = await verify('workspace');
  expect(workspace.find(gate => gate.name === 'workspace-build')?.diagnostics).toContain('cargo::unused_dependencies');
  const cold = await verify('cold');
  expect(cold.find(gate => gate.name === 'cold-build')?.diagnostics).toContain('cargo::unused_dependencies');

  fallback = () => ({ stderr: warning, exitCode: 1 });
  await disposable(spec, { ...env, scope: 'unit' }, async job => {
    await expect(job.run('check-oracle', {}, { oracle: true })).rejects.toThrow('cargo::unused_dependencies');
  });

  fallback = () => ({ stderr: `\n${warning}\n` });
  const unitPass = await verify('unit');
  expect(unitPass.find(gate => gate.name === 'unit-build')).toMatchObject({ passed: true, diagnostics: 'Exit 0' });

  const withEnvelope = JSON.stringify({
    findings: [{ id: 'real', severity: 'major', category: 'behavior', message: 'real failure', repairPaths: ['Cargo.toml'] }],
  });
  fallback = () => ({ stdout: `AAMF_GATE_FINDINGS_V1 ${withEnvelope}`, stderr: `\n${warning}\n`, exitCode: 0 });
  const envelopeFailed = await verify('unit');
  const envelopeGate = envelopeFailed.find(gate => gate.name === 'unit-build');
  expect(envelopeGate).toMatchObject({ passed: false, findings: [{ id: 'real', paths: ['Cargo.toml'] }] });
  expect(envelopeGate?.diagnostics).toBe('Error: Command reported findings\nreal: real failure');

  let receivedRawStderr = '';
  const exec = vi.spyOn(SandboxService.prototype, 'exec');
  exec.mockResolvedValueOnce({ stdout: '', stderr: warning, exitCode: 1, timedOut: false, durationMs: 0 });
  await disposable(spec, { ...env, scope: 'unit' }, async job => {
    await expect(job.run('check', {}, {
      failedTests: (_stdout, stderr = '') => {
        receivedRawStderr = stderr;
        return { kind: 'unattributable', reason: 'no-identities' };
      },
    })).rejects.toThrow('Exit 1');
  });
  expect(receivedRawStderr).toContain('cargo::unused_dependencies');

  exec.mockResolvedValueOnce({ stdout: '', stderr: warning, exitCode: -1, timedOut: true, cancelled: false, durationMs: 0 });
  await disposable(spec, { ...env, scope: 'unit' }, async job => {
    await expect(job.run('check')).rejects.toThrow(/^Timed out$/);
  });
  exec.mockResolvedValueOnce({ stdout: '', stderr: warning, exitCode: 137, signal: 'SIGKILL', timedOut: false, cancelled: false, durationMs: 0 });
  await disposable(spec, { ...env, scope: 'unit' }, async job => {
    await expect(job.run('check')).rejects.toThrow(/^Signal SIGKILL$/);
  });
  exec.mockResolvedValueOnce({ stdout: '', stderr: warning, exitCode: 1, timedOut: false, cancelled: false, durationMs: 0 });
  await disposable(spec, { ...env, scope: 'task' }, async job => {
    await expect(job.run('check')).rejects.toThrow('cargo::unused_dependencies');
  });
});
