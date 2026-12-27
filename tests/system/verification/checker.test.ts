import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { createChecker, createFormatter } from '../../../src/verification/index.ts';
import { formatInSandbox, reconcileInSandbox } from '../../../src/verification/sandbox.ts';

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
      const events: { readonly phase: string; readonly name: string; readonly count: number }[] = [];
      const results = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeOracle: true,
        onCheck: event => {
          events.push({ phase: event.phase, name: event.name, count: event.results.length });
        },
      });

      expect(results.map(r => [r.name, r.passed, r.severity])).toEqual([
        ['dependencies', true, 'hard'],
        ['build', true, 'hard'],
        ['test', true, 'hard'],
        ['lint', false, 'advisory'],
        ['oracle', true, 'hard'],
      ]);
      expect(events).toEqual([
        { phase: 'start', name: 'dependencies', count: 0 },
        { phase: 'finish', name: 'dependencies', count: 1 },
        { phase: 'start', name: 'build', count: 1 },
        { phase: 'finish', name: 'build', count: 2 },
        { phase: 'start', name: 'test', count: 2 },
        { phase: 'finish', name: 'test', count: 3 },
        { phase: 'start', name: 'lint', count: 3 },
        { phase: 'finish', name: 'lint', count: 4 },
        { phase: 'start', name: 'oracle', count: 4 },
        { phase: 'finish', name: 'oracle', count: 5 },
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

  it('reports malformed target manifests as a failed dependencies check and rejects unsafe package names and unit paths', async () => {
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
            build: { workspace: 'true', unit: 'echo {unit} {unitPath}' },
            test: 'true',
          },
        },
        checks: { lint: 'off', autoFormat: false },
        policy: { allowExternalDependencies: false },
      }, root);

      const checker = createChecker(spec);
      const depEvents: string[] = [];
      const results = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'unit',
        unit: { id: 'alpha', root: 'pkg' },
        onCheck: event => {
          depEvents.push(`${event.phase}:${event.name}`);
        },
      });
      const depCheck = results.find(r => r.name === 'dependencies');
      expect(depCheck).toBeDefined();
      expect(depCheck?.passed).toBe(false);
      expect(depCheck?.severity).toBe('hard');
      expect(depCheck?.output).toContain('package.json');
      expect(results.find(r => r.name === 'build')).toBeUndefined();
      expect(depEvents).toEqual(['start:dependencies', 'finish:dependencies']);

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

      await writeFile(join(targetDir, 'pkg/package.json'), '{"name":"pkg"}\n', 'utf8');
      await expect(
        checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'unit',
          unit: { id: 'alpha', root: 'pkg; echo injected' },
        }),
      ).rejects.toThrow(/Unsafe unit path/);

      await expect(
        checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'unit',
          unit: { id: 'alpha', root: 'pkg/$(whoami)' },
        }),
      ).rejects.toThrow(/Unsafe unit path/);

      await expect(
        checker({
          cwd: targetDir,
          sourceRoot: sourceDir,
          signal: new AbortController().signal,
          scope: 'unit',
          unit: { id: 'alpha', root: '--flag-injection' },
        }),
      ).rejects.toThrow(/Unsafe unit path/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('supports JS/TS node_modules/.bin symlinks, unit lint fallback, non-throwing format failure, and non-file reconcile rejection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-sys-hardening-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(join(targetDir, 'src'), { recursive: true });
      await mkdir(join(targetDir, 'node_modules/.bin'), { recursive: true });
      await mkdir(join(targetDir, 'node_modules/demo-tool'), { recursive: true });
      await writeFile(join(targetDir, 'package.json'), '{"name":"demo","type":"module"}\n', 'utf8');
      await writeFile(join(targetDir, 'node_modules/demo-tool/package.json'), '{"name":"demo-tool","dependencies":{"evil":"1.0.0"}}\n', 'utf8');
      await writeFile(join(targetDir, 'node_modules/demo-tool/cli.js'), 'console.log("ok");\n', 'utf8');
      await symlink('../demo-tool/cli.js', join(targetDir, 'node_modules/.bin/demo-tool'));
      await writeFile(join(targetDir, 'src/a.js'), 'export const a = 1;\n', 'utf8');

      const spec = parseConfig({
        name: 'hardening-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'javascript',
          commands: {
            build: 'node --check src/a.js',
            test: 'node --check src/a.js',
            lint: 'node -e "process.exit(0)"',
            format: { fix: 'node -e "require(\'node:fs\').writeFileSync(\'src/a.js\', \'corrupted\\n\'); process.exit(2)"' },
          },
        },
        checks: { lint: 'hard', autoFormat: true },
        policy: { allowExternalDependencies: false },
      }, root);

      const checker = createChecker(spec);
      const unitResults = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'unit',
        unit: { id: 'unit-a', root: 'src' },
      });
      expect(unitResults.map(r => [r.name, r.passed])).toEqual([
        ['dependencies', true],
        ['build', true],
        ['test', true],
        ['lint', true],
      ]);

      await expect(
        formatInSandbox(spec, targetDir, [], 'node -e "process.exit(99)"', new AbortController().signal),
      ).resolves.toBeUndefined();

      const formatter = createFormatter(spec);
      expect(formatter).toBeDefined();
      await expect(
        formatter!(targetDir, ['src/a.js'], new AbortController().signal),
      ).resolves.toBeUndefined();
      expect(await readFile(join(targetDir, 'src/a.js'), 'utf8')).toBe('export const a = 1;\n');

      await mkdir(join(targetDir, 'not-a-file.lock'), { recursive: true });
      await expect(
        reconcileInSandbox(
          spec,
          targetDir,
          new AbortController().signal,
          async cwd => {
            await rm(join(cwd, 'not-a-file.lock'), { recursive: true, force: true });
            await writeFile(join(cwd, 'not-a-file.lock'), 'data\n', 'utf8');
            return ['not-a-file.lock'];
          },
        ),
      ).rejects.toThrow(/non-file/i);
      expect(await readFile(join(targetDir, 'src/a.js'), 'utf8')).toBe('export const a = 1;\n');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
