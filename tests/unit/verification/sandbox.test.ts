import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SandboxService } from '@cadre-dev/framework/runtime';
import { expect, it, vi } from 'vitest';
import { fixture } from '../../shared/verification.ts';
import { directCommand, disposable } from '../../../src/verification/sandbox.ts';

it('removes verification copies that contain read-only directories', async () => {
  const { spec, env } = await fixture();
  await disposable(spec, env, async job => {
    const directory = join(job.cwd, 'read-only');
    await mkdir(directory);
    await writeFile(join(directory, 'file.txt'), 'contents');
    await chmod(directory, 0o500);
  });

  expect(await readdir(join(spec.pipeline.stateDir, 'verification'))).toEqual([]);
});

it('parses only unambiguous direct commands without a shell', () => {
  expect(directCommand('node --check src/index.js')).toEqual({
    command: 'node',
    args: ['--check', 'src/index.js'],
  });
  expect(directCommand('node --input-type=module -e "if (a !== b) process.exit(1)"')).toEqual({
    command: 'node',
    args: ['--input-type=module', '-e', 'if (a !== b) process.exit(1)'],
  });
  expect(directCommand('node --test --test-reporter="%AAMF_NODE_REPORTER%"')).toBeUndefined();
  expect(directCommand('node --test --test-reporter="$AAMF_NODE_REPORTER"')).toBeUndefined();
  expect(directCommand('echo hi')).toBeUndefined();
  expect(directCommand('node -e "1" && node -e "2"')).toBeUndefined();
  expect(directCommand('node -e "1"; exit 1')).toBeUndefined();
  expect(directCommand('tool.cmd --flag')).toBeUndefined();
  expect(directCommand('node -e "a\\"b"')).toBeUndefined();
});

it('preserves stdout and stderr when a verification command times out or receives a signal', async () => {
  const { spec, env } = await fixture();
  const exec = vi.spyOn(SandboxService.prototype, 'exec');
  try {
    exec.mockResolvedValueOnce({
      exitCode: -1, stdout: 'partial out', stderr: 'partial err', timedOut: true, cancelled: false, durationMs: 10,
    });
    await disposable(spec, env, async job => {
      await expect(job.run('check')).rejects.toThrow('Timed out\npartial err\npartial out');
    });
    exec.mockResolvedValueOnce({
      exitCode: 137, signal: 'SIGKILL', stdout: 'last line', stderr: 'oom hint', timedOut: false, cancelled: false, durationMs: 10,
    });
    await disposable(spec, env, async job => {
      await expect(job.run('check')).rejects.toThrow('Signal SIGKILL\noom hint\nlast line');
    });
  } finally {
    exec.mockRestore();
  }
});
