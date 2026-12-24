import '../../shared/memory-workspace-fs.ts';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { schema } from '../../../src/spec.ts';
import { createKeyedFakeWorkspace } from '../../shared/fake-git-workspace.ts';
import { checkWorkspace } from '../../shared/git-workspace-conformance.ts';

it('honors the native workspace contract and isolates repositories with identical keys', async () => {
  const spec = schema.parse({
    projectName: 'contract', source: { language: 'ts', path: resolve('source') },
    target: { language: 'js', outputPath: resolve('target') }, pipeline: { stateDir: resolve('state') },
  });
  const { git } = createKeyedFakeWorkspace(spec);
  const { result } = await checkWorkspace(git, await git.initial());
  const other = createKeyedFakeWorkspace(spec);
  await expect(other.git.check(result)).rejects.toThrow();
  await git.sweep([]);
  await expect(git.check(result)).rejects.toThrow(/Unpinned/);
});
