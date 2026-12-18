import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { commandResult, createScriptedSandbox, fixedCommand } from './scripted-sandbox.js';
import { createTestResources, writeWorkspaceFile } from './test-resources.js';

it('retains a dispatch error and reports unused replies after an expected failure', async () => {
  const script = createScriptedSandbox('checking build evidence', {
    agents: [], commands: [fixedCommand('build')],
  });
  await expect(script.sandbox.exec({ cwd: '/target', profile: 'offline-verify', command: 'buidl' }))
    .rejects.toThrow(/checking build evidence: offline-verify: buidl .* in \/target: no reply/);
  expect(() => script.assertConsumed()).toThrow(/buidl.*unused replies: build/);
});

it('rejects ambiguous command matches instead of selecting the first reply', async () => {
  const script = createScriptedSandbox('checking compiler output', {
    agents: [],
    commands: [
      fixedCommand('build'),
      { label: 'other build', when: req => req.command === 'build', respond: () => commandResult('different output') },
    ],
  });
  await expect(script.sandbox.exec({ cwd: '/target', profile: 'offline-verify', command: 'build' }))
    .rejects.toThrow(/ambiguous replies: build, other build/);
});

it('cleans acquired resources in reverse order even when a teardown fails', async () => {
  const resources = createTestResources();
  const root = await resources.directory('memory', 'cleanup-on-failure');
  const artifact = join(root, 'report.json');
  const events: string[] = [];
  await writeWorkspaceFile(root, 'report.json', '{}');
  resources.defer(async () => { await access(artifact); events.push('older close'); });
  resources.defer(() => { events.push('newer close'); throw new Error('injected close failure'); });

  await expect(resources.cleanup()).rejects.toMatchObject({
    errors: [expect.objectContaining({ message: 'injected close failure' })],
  });
  expect(events).toEqual(['newer close', 'older close']);
  await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' });
});
