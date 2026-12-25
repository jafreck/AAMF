import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { load } from '../../src/spec.ts';

it.each(process.platform === 'win32' ? (['win32'] as const) : (['darwin', 'linux', 'win32'] as const))(
  'accepts oracle loopback listeners on %s',
  async target => {
  const root = await mkdtemp(resolve('.loopback-config-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'migration.config.json');
  await writeFile(file, JSON.stringify({
    version: 2, projectName: 'loopback',
    source: { path: 'source', language: 'typescript' }, target: { outputPath: 'target', language: 'javascript' },
    oracle: { captureCommand: 'capture', verifyCommand: 'verify', loopbackListeners: [{ name: 'worker-rpc' }] },
  }));
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue(target);
  if (target === 'win32') vi.stubEnv('PATH', 'C:\\Windows\\System32');
  try {
    expect(load(file).oracle?.loopbackListeners).toEqual([{ name: 'worker-rpc', host: '127.0.0.1' }]);
  } finally {
    vi.unstubAllEnvs();
    platform.mockRestore();
  }
});
