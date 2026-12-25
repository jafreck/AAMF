import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { schema } from '../../../src/configuration.ts';
import { resolveReporter, runTestsWithReporter } from '../../../src/languages/index.ts';

async function fixture() {
  const spec = schema.parse({
    projectName: 'math',
    source: { language: 'ts', path: '.' },
    target: { language: 'js', outputPath: 'out' },
  });
  const cwd = await mkdtemp(resolve('.reports-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  return { cwd, spec };
}

it('executes native Node reporting without counting a loaded file as a test', async () => {
  const { cwd, spec } = await fixture();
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
  }, spec, 'node --test', reporter, {}, 'stage4');
  await writeFile(join(cwd, 'empty.test.mjs'), 'void 0;');
  await expect(run()).rejects.toThrow(/No tests passed/);
  await writeFile(join(cwd, 'real.test.mjs'), `import { test } from 'node:test'; test('adds', () => {});`);
  await expect(run()).resolves.toContain('1 passed');
});
