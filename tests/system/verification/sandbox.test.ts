import { fixture } from '../../shared/verification.ts';
import { chmod, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { SandboxService } from '@cadre-dev/framework/runtime';
import { expect, it, vi } from 'vitest';

it('clones candidates without Git metadata or nested run state and preserves modes', async () => {
  const { spec, env, put, verify } = await fixture();
  await put('.git/HEAD', 'ref: refs/heads/main');
  await put('nested/keep.js', 'export {};');
  await put('nested/bin/run', '#!/bin/sh');
  await chmod(join(env.cwd, 'nested/bin/run'), 0o755);
  spec.pipeline.stateDir = join(env.cwd, 'nested/state');
  await put('nested/state/leak', 'private');
  spec.target.commands.build = 'test ! -e .git && test ! -e nested/state && test -f nested/keep.js && test -x nested/bin/run';
  expect((await verify('scaffold')).at(-1)).toMatchObject({ name: 'scaffold-build', passed: true });
  expect(await readdir(join(env.cwd, 'nested/state/verification'))).toEqual([]);
});

it('rejects edits, timeouts, and cancellation and leaves the candidate intact', async () => {
  const { spec, env, verify, controller } = await fixture();
  for (const command of ['echo overwritten > src/index.js', 'touch src/injected.js', 'chmod +x src/index.js', 'rm src/index.js']) {
    spec.target.commands.build = command;
    expect((await verify('scaffold')).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('modified') });
  }
  expect(await readFile(join(env.cwd, 'src/index.js'), 'utf8')).toContain('42');
  spec.target.commands.build = 'sleep 10';
  spec.verification.commandTimeoutMs = 50;
  expect((await verify('scaffold')).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('Timed out') });
  spec.verification.commandTimeoutMs = 3000;
  const launch = vi.spyOn(SandboxService.prototype, 'exec').mockImplementationOnce(function (this: SandboxService, request) {
    launch.mockRestore();
    const pending = this.exec(request);
    controller.abort(new Error('stop'));
    return pending;
  });
  try {
    await expect(verify('scaffold')).rejects.toThrow('stop');
  } finally {
    launch.mockRestore();
  }
});
