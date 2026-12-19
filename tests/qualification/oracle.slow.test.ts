import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { binary, implementation, mutation, unitTest } from './fixture.ts';
import { checkExport } from './oracle.ts';

function checkout() {
  const cwd = mkdtempSync(resolve('.quality-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'src'));
  mkdirSync(join(cwd, 'data'));
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
  writeFileSync(join(cwd, 'src/index.js'), implementation);
  writeFileSync(join(cwd, 'twice.test.js'), unitTest);
  writeFileSync(join(cwd, 'data/fixture.bin'), binary);
  return cwd;
}

it('rejects a compiling mutation that passes generated tests and detects corrupted binary assets', () => {
  const cwd = checkout();
  checkExport(cwd);
  writeFileSync(join(cwd, 'data/fixture.bin'), 'corrupt');
  expect(() => checkExport(cwd)).toThrow(/Binary asset changed/);
  writeFileSync(join(cwd, 'data/fixture.bin'), binary);
  writeFileSync(join(cwd, 'src/index.js'), mutation);
  execFileSync(process.execPath, ['--check', 'src/index.js'], { cwd });
  execFileSync(process.execPath, ['--test'], { cwd });
  expect(() => checkExport(cwd)).toThrow(/External behavior mismatch/);
});

it('distinguishes a defective test from a missing public symbol', () => {
  const cwd = checkout();
  writeFileSync(join(cwd, 'twice.test.js'), unitTest.replace('18', '17'));
  const defective = spawnSync(process.execPath, ['--test'], { cwd, encoding: 'utf8' });
  expect(defective.status).toBe(1);
  expect(defective.stdout).toContain('18');
  checkExport(cwd);
  writeFileSync(join(cwd, 'src/index.js'), implementation.replace('twice', 'renamed'));
  execFileSync(process.execPath, ['--check', 'src/index.js'], { cwd });
  expect(() => checkExport(cwd)).toThrow(/does not provide an export named 'twice'/);
});
