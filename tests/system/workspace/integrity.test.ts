import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { schema } from '../../../src/spec.ts';
import { preservesPosixMode } from '../../../src/platform.ts';
import { openGit } from '../../../src/workspace/index.ts';

function directory() {
  const root = mkdtempSync(resolve('.qualification-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

it('recreates binary and executable content after Git GC and loss of disposable checkouts', async () => {
  const root = directory();
  const target = join(root, 'target');
  const spec = schema.parse({
    projectName: 'native', source: { language: 'ts', path: join(root, 'source') },
    target: { language: 'js', outputPath: target }, pipeline: { stateDir: join(root, 'state') },
  });
  await using git = await openGit(spec, 'retention');
  const base = await git.initial();
  const bytes = Buffer.from([0, 1, 13, 10, 255]);
  const revision = await git.checkout(base, async cwd => {
    writeFileSync(join(cwd, 'asset'), bytes, { mode: 0o755 });
    return git.snapshot(cwd, base, ['asset'], 'binary');
  });
  await git.pin(revision);
  rmSync(join(root, 'state', 'workspaces'), { recursive: true, force: true });
  execFileSync('git', ['-C', target, 'gc', '--prune=now', '--quiet']);
  await using recovered = await openGit(spec, 'retention');
  await recovered.check(revision);
  await recovered.exportRef(revision, 'refs/heads/qualified');
  expect(execFileSync('git', ['-C', target, 'show', 'qualified:asset'])).toEqual(bytes);
  if (preservesPosixMode()) {
    expect(execFileSync('git', ['-C', target, 'ls-tree', 'qualified', 'asset'], { encoding: 'utf8' })).toMatch(/^100755 /);
  }
});
