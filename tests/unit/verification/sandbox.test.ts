import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { fixture } from '../../shared/verification.ts';
import { disposable } from '../../../src/verification/sandbox.ts';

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
