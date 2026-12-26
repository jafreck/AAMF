import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { resolveReporter, runTestsWithReporter } from '../../../src/languages/index.ts';

async function fixture() {
  const cwd = await mkdtemp(resolve('.reports-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  return { cwd };
}

it('executes native Node reporting without counting a loaded file as a test', async () => {
  const { cwd } = await fixture();
  const reporter = resolveReporter('node')!;
  const run = () => runTestsWithReporter({
    cwd,
    root: cwd,
    paths: [],
    async run(command, vars) {
      expect(command).toContain('--test-reporter=');
      const stdout = execFileSync(process.execPath, ['--test', `--test-reporter=${vars!.AAMF_NODE_REPORTER}`], {
        cwd,
        encoding: 'utf8',
      });
      return { stdout, exitCode: 0 };
    },
  }, 'node --test', reporter, {});
  await writeFile(join(cwd, 'empty.test.mjs'), 'void 0;');
  await expect(run()).rejects.toThrow(/No tests passed/);
  await writeFile(join(cwd, 'real.test.mjs'), `import { test } from 'node:test'; test('adds', () => {});`);
  await expect(run()).resolves.toContain('1 passed');
});
