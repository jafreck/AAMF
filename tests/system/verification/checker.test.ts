import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { createChecker } from '../../../src/verification/index.ts';

describe('sandboxed invariant checks', () => {
  it('runs build, test, and oracle exit-code invariants without test-output parsing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-sys-check-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'src/index.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
      await writeFile(
        join(targetDir, 'index.test.js'),
        "import assert from 'node:assert/strict';\nimport { add } from './src/index.js';\nconsole.log('free-form stdout works');\nassert.equal(add(2, 3), 5);\n",
        'utf8',
      );
      await writeFile(
        join(sourceDir, 'oracle.mjs'),
        "import assert from 'node:assert/strict';\nconst { add } = await import(process.env.AAMF_TARGET_PATH + '/src/index.js');\nassert.equal(add(10, 20), 30);\n",
        'utf8',
      );

      const spec = parseConfig({
        name: 'check-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: {
            build: 'node --check src/index.js',
            test: 'node index.test.js',
            lint: 'node -e "process.exit(1)"',
          },
          oracle: {
            command: 'node "$AAMF_SOURCE_PATH/oracle.mjs"',
          },
        },
        checks: { lint: 'advisory' },
        policy: { allowExternalDependencies: false },
      }, root);

      const checker = createChecker(spec);
      const results = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeOracle: true,
      });

      expect(results.map(r => [r.name, r.passed, r.severity])).toEqual([
        ['dependencies', true, 'hard'],
        ['build', true, 'hard'],
        ['test', true, 'hard'],
        ['lint', false, 'advisory'],
        ['oracle', true, 'hard'],
      ]);

      await writeFile(join(targetDir, 'src/index.js'), 'export const add = (a, b) => a - b;\n', 'utf8');
      const failed = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeOracle: false,
      });
      const testCheck = failed.find(r => r.name === 'test');
      expect(testCheck?.passed).toBe(false);
      expect(testCheck?.exitCode).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
