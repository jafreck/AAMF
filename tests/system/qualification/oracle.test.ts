import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { binary, implementation, mutation, unitTest } from '../../qualification/fixture.ts';
import { checkExport } from '../../qualification/oracle.ts';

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

const celeborn = resolve('examples/celeborn-worker');

function celebornCommand(args: string[], env: NodeJS.ProcessEnv = {}, input?: string, cwd?: string) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8', env: { ...process.env, ...env }, input, cwd,
  });
}

async function writeCargoWorkspace(target: string) {
  await mkdir(join(target, 'crates', 'worker', 'src'), { recursive: true });
  await writeFile(join(target, 'Cargo.toml'), '[workspace]\nmembers = ["crates/worker"]\nresolver = "2"\n');
  await writeFile(join(target, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "worker"\nversion = "0.1.0"\n');
  await writeFile(join(target, 'crates', 'worker', 'Cargo.toml'),
    '[package]\nname = "worker"\nversion = "0.1.0"\nedition = "2021"\n');
}

it('mutates a Rust binary entrypoint and reports a missing entrypoint as a setup failure', async () => {
  const root = await mkdtemp(resolve('.celeborn-mutate-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeCargoWorkspace(root);
  const entrypoint = join(root, 'crates', 'worker', 'src', 'main.rs');
  await writeFile(entrypoint, '#![deny(warnings)]\n\nfn main() {\n    println!("serving");\n}\n');
  const mutated = celebornCommand([join(celeborn, 'oracle', 'mutate.mjs')], { AAMF_TARGET_PATH: root });
  expect(mutated.status, mutated.stderr).toBe(0);
  expect(mutated.stdout).toContain('Mutated 1 Rust binary entrypoint');
  const source = await readFile(entrypoint, 'utf8');
  expect(source).toContain('#![allow(unreachable_code)]');
  expect(source.indexOf('std::process::exit(0);')).toBeGreaterThan(-1);
  expect(source.indexOf('std::process::exit(0);')).toBeLessThan(source.indexOf('println!("serving")'));

  const empty = await mkdtemp(resolve('.celeborn-mutate-'));
  onTestFinished(() => rm(empty, { recursive: true, force: true }));
  await writeFile(join(empty, 'Cargo.toml'), '[package]\nname = "worker"\nversion = "0.1.0"\nedition = "2021"\n');
  const failed = celebornCommand([join(celeborn, 'oracle', 'mutate.mjs')], { AAMF_TARGET_PATH: empty });
  expect(failed.status).toBe(2);
  expect(failed.stderr).toContain('no Rust binary entrypoint');
});
