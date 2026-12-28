import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { preservesPosixMode } from '../../../src/platform.ts';
import { createChecker, createFormatter, createReconciler } from '../../../src/verification/index.ts';
import { reconcileInSandbox } from '../../../src/verification/sandbox.ts';

const pythonBin = preservesPosixMode() ? 'python3' : 'python';

describe('non-JS language packs under OS confinement', () => {
  it('verifies, formats, reconciles, and enforces dependency policy for the Rust language pack', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-sys-rust-pack-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(join(targetDir, 'crates/math/src'), { recursive: true });
      await mkdir(join(targetDir, 'crates/app/src'), { recursive: true });

      await writeFile(
        join(targetDir, 'Cargo.toml'),
        '[workspace]\nmembers = ["crates/math", "crates/app"]\nresolver = "2"\n',
        'utf8',
      );
      await writeFile(
        join(targetDir, 'crates/math/Cargo.toml'),
        '[package]\nname = "math"\nversion = "0.1.0"\nedition = "2021"\n',
        'utf8',
      );
      await writeFile(
        join(targetDir, 'crates/math/src/lib.rs'),
        [
          'pub fn add(a: i32, b: i32) -> i32 {',
          '    a + b',
          '}',
          '',
          '#[cfg(test)]',
          'mod tests {',
          '    use super::*;',
          '',
          '    #[test]',
          '    fn adds_numbers() {',
          '        assert_eq!(add(2, 3), 5);',
          '    }',
          '}',
        ].join('\n') + '\n',
        'utf8',
      );
      await writeFile(
        join(targetDir, 'crates/app/Cargo.toml'),
        [
          '[package]',
          'name = "app"',
          'version = "0.1.0"',
          'edition = "2021"',
          '',
          '[dependencies]',
          'math = { path = "../math" }',
        ].join('\n') + '\n',
        'utf8',
      );
      await writeFile(
        join(targetDir, 'crates/app/src/lib.rs'),
        [
          'pub fn sum_double(a: i32, b: i32) -> i32 {',
          '    math::add(a, b) * 2',
          '}',
          '',
          '#[cfg(test)]',
          'mod tests {',
          '    use super::*;',
          '',
          '    #[test]',
          '    fn doubles_sum() {',
          '        assert_eq!(sum_double(3, 4), 14);',
          '    }',
          '}',
        ].join('\n') + '\n',
        'utf8',
      );
      await writeFile(
        join(targetDir, 'Cargo.lock'),
        [
          'version = 3',
          '',
          '[[package]]',
          'name = "math"',
          'version = "0.1.0"',
        ].join('\n') + '\n',
        'utf8',
      );

      const spec = parseConfig({
        name: 'rust-pack-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: { path: targetDir, language: 'rust' },
        checks: { lint: 'hard', autoFormat: true, offline: true },
        policy: { allowExternalDependencies: false },
      }, root);

      const reconciler = createReconciler(spec);
      expect(reconciler).toBeDefined();
      const updatedLockfiles = await reconciler!(targetDir, new AbortController().signal);
      expect(updatedLockfiles).toEqual(['Cargo.lock']);
      expect(await readFile(join(targetDir, 'Cargo.lock'), 'utf8')).toContain('name = "app"');

      await writeFile(
        join(targetDir, 'Cargo.lock'),
        '<<<<<<< HEAD\nversion = 3\n=======\nversion = 4\n>>>>>>> branch\n',
        'utf8',
      );
      const recoveredLockfiles = await reconciler!(targetDir, new AbortController().signal);
      expect(recoveredLockfiles).toEqual(['Cargo.lock']);
      const recoveredLock = await readFile(join(targetDir, 'Cargo.lock'), 'utf8');
      expect(recoveredLock).not.toContain('<<<<<<<');
      expect(recoveredLock).toContain('name = "app"');

      const onlineConfigSpec = parseConfig({
        name: 'rust-pack-online-reconcile',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: { path: targetDir, language: 'rust' },
        checks: { lint: 'hard', autoFormat: true, offline: false },
      }, root);
      const onlineReconciler = createReconciler(onlineConfigSpec);
      await writeFile(
        join(targetDir, 'Cargo.lock'),
        '<<<<<<< HEAD\nversion = 3\n=======\nversion = 4\n>>>>>>> branch\n',
        'utf8',
      );
      expect(await onlineReconciler!(targetDir, new AbortController().signal)).toEqual(['Cargo.lock']);
      expect(await readFile(join(targetDir, 'Cargo.lock'), 'utf8')).toContain('name = "app"');

      let observedOffline = false;
      let observedCargoOffline = '';
      await reconcileInSandbox(
        onlineConfigSpec,
        targetDir,
        new AbortController().signal,
        async (_cwd, _files, run, offline) => {
          observedOffline = offline;
          const res = await run(`"${process.execPath}" -e "process.stdout.write(process.env.CARGO_NET_OFFLINE ?? '')"`);
          expect(res.exitCode).toBe(0);
          observedCargoOffline = res.stdout;
          return [];
        },
      );
      expect(observedOffline).toBe(true);
      expect(observedCargoOffline).toBe('true');

      const checker = createChecker(spec);
      const workspaceResults = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
        includeFormatCheck: true,
      });
      expect(workspaceResults.map(r => [r.name, r.passed, r.severity])).toEqual([
        ['dependencies', true, 'hard'],
        ['build', true, 'hard'],
        ['test', true, 'hard'],
        ['lint', true, 'hard'],
        ['format', true, 'advisory'],
      ]);

      const unitResults = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'unit',
        unit: { id: 'unit-math', root: 'crates/math' },
      });
      expect(unitResults.map(r => [r.name, r.passed])).toEqual([
        ['dependencies', true],
        ['build', true],
        ['test', true],
        ['lint', true],
      ]);

      const unformatted = 'pub fn add(a:i32,b:i32)->i32{a+b}\n';
      await writeFile(join(targetDir, 'crates/math/src/lib.rs'), unformatted, 'utf8');
      const formatter = createFormatter(spec);
      expect(formatter).toBeDefined();
      await formatter!(targetDir, ['crates/math/src/lib.rs'], new AbortController().signal);
      const formatted = await readFile(join(targetDir, 'crates/math/src/lib.rs'), 'utf8');
      expect(formatted).toContain('pub fn add(a: i32, b: i32) -> i32 {');

      await writeFile(
        join(targetDir, 'crates/app/Cargo.toml'),
        [
          '[package]',
          'name = "app"',
          'version = "0.1.0"',
          'edition = "2021"',
          '',
          '[dependencies]',
          'math = { path = "../math" }',
          'serde = "1.0"',
        ].join('\n') + '\n',
        'utf8',
      );
      const policyFailed = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
      });
      const depCheck = policyFailed.find(r => r.name === 'dependencies');
      expect(depCheck?.passed).toBe(false);
      expect(depCheck?.severity).toBe('hard');
      expect(depCheck?.output).toContain('serde');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('verifies workspace and unit compilation, tests, and dependency policy for the Python language pack', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-sys-python-pack-'));
    try {
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(join(targetDir, 'pkg_math'), { recursive: true });
      await mkdir(join(targetDir, 'pkg_app'), { recursive: true });

      await writeFile(
        join(targetDir, 'pyproject.toml'),
        '[project]\nname = "demo"\nversion = "0.1.0"\ndependencies = []\n',
        'utf8',
      );
      await writeFile(join(targetDir, 'pkg_math/__init__.py'), '', 'utf8');
      await writeFile(join(targetDir, 'pkg_math/calc.py'), 'def add(a: int, b: int) -> int:\n    return a + b\n', 'utf8');
      await writeFile(
        join(targetDir, 'pkg_math/test_calc.py'),
        [
          'import unittest',
          'from pkg_math.calc import add',
          '',
          'class TestCalc(unittest.TestCase):',
          '    def test_add(self):',
          '        self.assertEqual(add(2, 3), 5)',
        ].join('\n') + '\n',
        'utf8',
      );
      await writeFile(join(targetDir, 'pkg_app/__init__.py'), '', 'utf8');
      await writeFile(
        join(targetDir, 'pkg_app/main.py'),
        'from pkg_math.calc import add\n\ndef sum_double(a: int, b: int) -> int:\n    return add(a, b) * 2\n',
        'utf8',
      );
      await writeFile(
        join(targetDir, 'pkg_app/test_main.py'),
        [
          'import unittest',
          'from pkg_app.main import sum_double',
          '',
          'class TestMain(unittest.TestCase):',
          '    def test_sum_double(self):',
          '        self.assertEqual(sum_double(3, 4), 14)',
        ].join('\n') + '\n',
        'utf8',
      );

      const spec = parseConfig({
        name: 'python-pack-sys',
        stateDir: join(root, 'state'),
        source: { path: sourceDir, languages: ['typescript'] },
        target: {
          path: targetDir,
          language: 'python',
          commands: {
            test: {
              workspace: `${pythonBin} -m unittest discover`,
              unit: `${pythonBin} -m unittest discover -s {unitPath}`,
            },
          },
        },
        checks: { lint: 'off', offline: true },
        policy: { allowExternalDependencies: false },
      }, root);

      const checker = createChecker(spec);
      const workspaceResults = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
      });
      expect(workspaceResults.map(r => [r.name, r.passed, r.severity])).toEqual([
        ['dependencies', true, 'hard'],
        ['build', true, 'hard'],
        ['test', true, 'hard'],
      ]);

      const unitResults = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'unit',
        unit: { id: 'pkg-math', root: 'pkg_math' },
      });
      expect(unitResults.map(r => [r.name, r.passed])).toEqual([
        ['dependencies', true],
        ['build', true],
        ['test', true],
      ]);

      await writeFile(join(targetDir, 'pkg_math/calc.py'), 'def add(a: int, b: int) -> int:\n    return a - b\n', 'utf8');
      const testFailed = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
      });
      expect(testFailed.find(r => r.name === 'build')?.passed).toBe(true);
      expect(testFailed.find(r => r.name === 'test')?.passed).toBe(false);

      await writeFile(join(targetDir, 'pkg_math/calc.py'), 'def add(:\n', 'utf8');
      const buildFailed = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
      });
      expect(buildFailed.find(r => r.name === 'build')?.passed).toBe(false);
      expect(buildFailed.find(r => r.name === 'test')).toBeUndefined();

      await writeFile(join(targetDir, 'pkg_math/calc.py'), 'def add(a: int, b: int) -> int:\n    return a + b\n', 'utf8');
      await writeFile(join(targetDir, 'requirements.txt'), 'requests>=2.31.0\n', 'utf8');
      const depFailed = await checker({
        cwd: targetDir,
        sourceRoot: sourceDir,
        signal: new AbortController().signal,
        scope: 'workspace',
      });
      const depCheck = depFailed.find(r => r.name === 'dependencies');
      expect(depCheck?.passed).toBe(false);
      expect(depCheck?.output).toContain('requests');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
