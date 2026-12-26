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
        [
          "import assert from 'node:assert/strict';",
          "import { join } from 'node:path';",
          "import { pathToFileURL } from 'node:url';",
          "const { add } = await import(pathToFileURL(join(process.env.AAMF_TARGET_PATH, 'src', 'index.js')).href);",
          'assert.equal(add(10, 20), 30);',
        ].join('\n') + '\n',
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
            command: process.platform === 'win32'
              ? 'node "%AAMF_SOURCE_PATH%\\oracle.mjs"'
              : 'node "$AAMF_SOURCE_PATH/oracle.mjs"',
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

  it('reports malformed target manifests as a failed dependencies check and rejects unsafe package names', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-sys-manifest-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(join(targetDir, 'pkg'), { recursive: true });
      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{ malformed json', 'utf8');

      const spec = parseConfig({
        name: 'manifest-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: {
            build: { workspace: 'true', unit: 'echo {unit}' },
            test: 'true',
          },
        },
        checks: { lint: 'off', autoFormat: false },
        policy: { allowExternalDependencies: false },
      }, root);

      const checker = createChecker(spec);
      const results = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'unit',
        unit: { id: 'alpha', root: 'pkg' },
      });
      const depCheck = results.find(r => r.name === 'dependencies');
      expect(depCheck).toBeDefined();
      expect(depCheck?.passed).toBe(false);
      expect(depCheck?.severity).toBe('hard');
      expect(depCheck?.output).toContain('package.json');

      await writeFile(join(targetDir, 'package.json'), '{"name":"root"}\n', 'utf8');
      await writeFile(join(targetDir, 'pkg/package.json'), '{"name":"bad; rm -rf /"}\n', 'utf8');
      await expect(
        checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'unit',
          unit: { id: 'alpha', root: 'pkg' },
        }),
      ).rejects.toThrow(/Unsafe unit package name/);

      await expect(
        checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'unit',
          unit: { id: 'alpha', root: 'pkg', packageName: 'bad $(whoami)' },
        }),
      ).rejects.toThrow(/Unsafe unit package name/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
