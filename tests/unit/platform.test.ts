import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, onTestFinished } from 'vitest';
import {
  containsPath,
  defaultShell,
  executableExtensions,
  makeWritableRecursive,
  normalizeComparablePath,
  nullDevice,
  preservesPosixMode,
  resolveExecutable,
  samePath,
  stripExecutableExtension,
  toPosixPath,
} from '../../src/platform.ts';

it('maps platform devices, modes, shells, and executable extensions', () => {
  expect(nullDevice('darwin')).toBe('/dev/null');
  expect(nullDevice('linux')).toBe('/dev/null');
  expect(nullDevice('win32')).toBe('NUL');
  expect(preservesPosixMode('darwin')).toBe(true);
  expect(preservesPosixMode('linux')).toBe(true);
  expect(preservesPosixMode('win32')).toBe(false);
  expect(defaultShell('linux', {})).toBe('/bin/sh');
  expect(defaultShell('win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' })).toBe('C:\\Windows\\System32\\cmd.exe');
  expect(defaultShell('win32', {})).toBe('cmd.exe');
  expect(executableExtensions({}, 'linux')).toEqual(['']);
  expect(executableExtensions({ PATHEXT: '.EXE;.CMD' }, 'win32')).toEqual(['.EXE', '.CMD', '']);
  expect(stripExecutableExtension('node.EXE', 'win32')).toBe('node');
  expect(stripExecutableExtension('npm.cmd', 'win32')).toBe('npm');
  expect(stripExecutableExtension('node.exe', 'linux')).toBe('node.exe');
});

it('normalizes separators and compares paths using host case rules', () => {
  expect(toPosixPath('a\\b\\c.ts')).toBe('a/b/c.ts');
  expect(normalizeComparablePath('/Tmp/Project', 'win32')).toBe(normalizeComparablePath('/tmp/project', 'win32'));
  expect(samePath('/Tmp/Project', '/tmp/project', 'win32')).toBe(true);
  expect(containsPath('/Tmp/Root', '/tmp/root/sub', 'win32')).toBe(true);
  expect(containsPath('/tmp/root', '/tmp/root-other', 'linux')).toBe(false);
});

it('resolves executables on PATH and honors PATHEXT on Windows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-platform-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const tool = join(dir, 'sample.CMD');
  await writeFile(tool, '@echo ok\r\n', { mode: 0o644 });
  expect(resolveExecutable('sample', { PATH: dir, PATHEXT: '.EXE;.CMD' }, 'win32')).toBe(tool);
  expect(resolveExecutable('missing-tool', { PATH: dir, PATHEXT: '.EXE;.CMD' }, 'win32')).toBeNull();
});

it('restores write permissions recursively on read-only files and directories', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-writable-'));
  onTestFinished(async () => {
    await makeWritableRecursive(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const nested = join(dir, 'nested');
  const file = join(nested, 'locked.txt');
  await mkdir(nested);
  await writeFile(file, 'data', { mode: 0o400 });
  await makeWritableRecursive(dir);
  await rm(dir, { recursive: true, force: true });
});
