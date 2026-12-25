import { fixture } from '../../shared/verification.ts';
import { chmod, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { SandboxService } from '@cadre-dev/framework/runtime';
import { expect, it, vi } from 'vitest';
import { preservesPosixMode } from '../../../src/platform.ts';

const node = (code: string) => `node -e "${code}"`;

it('clones candidates without Git metadata or nested run state and preserves modes', async () => {
  const { spec, env, put, verify } = await fixture();
  await put('.git/HEAD', 'ref: refs/heads/main');
  await put('nested/keep.js', 'export {};');
  await put('nested/bin/run', '#!/bin/sh');
  await chmod(join(env.cwd, 'nested/bin/run'), 0o755);
  spec.pipeline.stateDir = join(env.cwd, 'nested/state');
  await put('nested/state/leak', 'private');
  const checkMode = preservesPosixMode() ? 'if((fs.statSync(\'nested/bin/run\').mode&0o111)===0)process.exit(1);' : '';
  spec.target.commands.build = node(
    `const fs=require('fs');if(fs.existsSync('.git')||fs.existsSync('nested/state')||!fs.statSync('nested/keep.js').isFile())process.exit(1);${checkMode}`,
  );
  expect((await verify('scaffold')).at(-1)).toMatchObject({ name: 'scaffold-build', passed: true });
  expect(await readdir(join(env.cwd, 'nested/state/verification'))).toEqual([]);
});

it('rejects edits, timeouts, and cancellation and leaves the candidate intact', async () => {
  const { spec, env, verify, controller } = await fixture();
  const commands = [
    node("require('fs').writeFileSync('src/index.js','overwritten');"),
    node("require('fs').writeFileSync('src/injected.js','');"),
    ...(preservesPosixMode() ? [node("require('fs').chmodSync('src/index.js',0o755);")] : []),
    node("require('fs').unlinkSync('src/index.js');"),
  ];
  for (const command of commands) {
    spec.target.commands.build = command;
    expect((await verify('scaffold')).at(-1)).toMatchObject({ passed: false, diagnostics: expect.stringContaining('modified') });
  }
  expect(await readFile(join(env.cwd, 'src/index.js'), 'utf8')).toContain('42');
  spec.target.commands.build = node('setTimeout(()=>{},10000);');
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

it.skipIf(process.platform !== 'darwin')('allows PTY allocation inside macOS verification confinement', async () => {
  const { spec, verify } = await fixture();
  spec.target.commands.build = '/usr/bin/script -q /dev/null /bin/sh -c \'stty -a >/dev/null && echo pty-ok\' </dev/null';
  const gate = (await verify('scaffold')).at(-1);
  expect(gate).toMatchObject({ name: 'scaffold-build', passed: true });
});
