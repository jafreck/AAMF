import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { acquireAdvisoryLock } from '../advisory-lock.ts';
import type { Spec } from '../spec.ts';
import { repository } from './repository.ts';

export const workspaceDirectory = (spec: Spec) => resolve(spec.pipeline.stateDir, 'workspaces');

export async function lock(spec: Spec, options: { session?: boolean } = {}): Promise<() => Promise<void>> {
  const releases: (() => void)[] = [];
  const release = async () => {
    while (releases.length) releases.pop()!();
  };
  try {
    await mkdir(spec.pipeline.stateDir, { recursive: true });
    releases.push(acquireAdvisoryLock(join(spec.pipeline.stateDir, 'run.lock'), 'Workspace'));
    if (options.session) {
      releases.push(acquireAdvisoryLock(join(spec.pipeline.stateDir, 'session.lock'), 'Migration session'));
    }
    await mkdir(spec.target.outputPath, { recursive: true });
    const { common } = await repository(spec);
    const key = createHash('sha256').update(common).digest('hex');
    releases.push(acquireAdvisoryLock(
      join(basename(common) === '.git' ? dirname(dirname(common)) : dirname(common), `.aamf-${key}.lock`),
      'Workspace',
    ));
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}
