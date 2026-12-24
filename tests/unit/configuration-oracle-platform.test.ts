import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { load } from '../../src/spec.ts';

it('rejects oracle loopback listeners on non-macOS hosts before a run starts', async () => {
  const root = await mkdtemp(resolve('.loopback-config-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'migration.config.json');
  await writeFile(file, JSON.stringify({
    version: 2, projectName: 'loopback',
    source: { path: 'source', language: 'typescript' }, target: { outputPath: 'target', language: 'javascript' },
    oracle: { captureCommand: 'capture', verifyCommand: 'verify', loopbackListeners: [{ name: 'worker-rpc' }] },
  }));
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  try {
    expect(() => load(file)).toThrow(/Loopback listener handoff requires macOS/);
  } finally {
    platform.mockRestore();
  }
});
