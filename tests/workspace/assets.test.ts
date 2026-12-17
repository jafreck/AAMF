import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '../../src/logging/logger.js';
import type { SourceAsset } from '../../src/spec/index.js';
import { materializeDeclaredAssets } from '../../src/workspace/assets.js';

const scratch = join(process.cwd(), 'tmp', 'asset-boundary-tests');
const directories: string[] = [];

async function fixture() {
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'case-'));
  directories.push(root);
  const source = join(root, 'source');
  const target = join(root, 'target');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(source), mkdir(target), mkdir(outside)]);
  const logger = new Logger({ logDir: join(root, 'logs'), level: 'warn', console: false });
  const warn = vi.spyOn(logger, 'warn');
  return { root, source, target, outside, logger, warn };
}

function asset(path: string, targetPath = path, overrides: Partial<SourceAsset> = {}): SourceAsset {
  return { path, targetPath, kind: 'asset', ...overrides };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('materializeDeclaredAssets', () => {
  it('copies only deliverables, normalizes paths, and preserves existing destination entries', async () => {
    const { source, target, logger } = await fixture();
    await mkdir(join(source, 'nested'));
    await writeFile(join(source, 'nested', 'file.txt'), 'fresh');
    await writeFile(join(source, ' spaced '), 'spaces');
    await writeFile(join(source, 'fixture.txt'), 'fixture');
    await writeFile(join(source, 'schema.txt'), 'schema');
    await writeFile(join(source, 'reference.txt'), 'reference');
    await mkdir(join(target, 'existing'));
    await writeFile(join(target, 'existing', 'file.txt'), 'operator');

    expect(await materializeDeclaredAssets(source, [
      asset('./nested\\file.txt', './output\\file.txt'),
      asset('nested/file.txt', 'existing/file.txt'),
      asset(' spaced ', ' spaced '),
      asset('fixture.txt', 'fixture.txt', { kind: 'fixture' }),
      asset('schema.txt', 'schema.txt', { kind: 'schema' }),
      asset('reference.txt', 'reference.txt', { role: 'reference' }),
      { path: 'reference.txt', kind: 'asset' },
    ], target, logger)).toEqual(['output/file.txt', ' spaced ']);
    expect(await readFile(join(target, 'output', 'file.txt'), 'utf8')).toBe('fresh');
    expect(await readFile(join(target, ' spaced '), 'utf8')).toBe('spaces');
    expect(await readFile(join(target, 'existing', 'file.txt'), 'utf8')).toBe('operator');
    expect(await materializeDeclaredAssets(source, [asset('nested/file.txt', 'output/file.txt')], target)).toEqual([]);
  });

  it('rejects lexical traversal, absolute and drive paths, while accepting names starting with two dots', async () => {
    const { source, target, outside, logger, warn } = await fixture();
    await writeFile(join(source, '..file'), 'safe');
    await writeFile(join(outside, 'outside'), 'outside');
    expect(await materializeDeclaredAssets(source, [
      asset('../outside/outside', 'escaped'),
      asset('..file', '../outside/escaped'),
      asset(join(outside, 'outside'), 'absolute'),
      asset('..file', 'C:\\outside\\escaped'),
      asset('..file', '\\outside'),
      asset('..file', 'bad\0path'),
      asset('..file', '..target'),
    ], target, logger)).toEqual(['..target']);
    expect(await readFile(join(target, '..target'), 'utf8')).toBe('safe');
    expect(await readFile(join(outside, 'outside'), 'utf8')).toBe('outside');
    expect(warn).toHaveBeenCalledTimes(6);
  });

  it('rejects escaping source parent and final symlinks, even when dangling', async () => {
    const { source, target, outside, logger, warn } = await fixture();
    await mkdir(join(outside, 'dir'));
    await writeFile(join(outside, 'dir', 'file'), 'external');
    await symlink(join(outside, 'dir'), join(source, 'parent'));
    await symlink(join(outside, 'absent'), join(source, 'dangling-parent'));
    await symlink(join(outside, 'dir', 'file'), join(source, 'final'));
    await symlink(join(outside, 'missing'), join(source, 'dangling-final'));
    expect(await materializeDeclaredAssets(source, [
      asset('parent/file', 'parent'),
      asset('dangling-parent/file', 'dangling-parent'),
      asset('final', 'final'),
      asset('dangling-final', 'dangling-final'),
    ], target, logger)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn.mock.calls.every(([message]) => message.includes('escapes asset root'))).toBe(true);
    expect(await readFile(join(outside, 'dir', 'file'), 'utf8')).toBe('external');
    await expect(lstat(join(target, 'parent'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects escaping destination parents and final symlinks without modifying outside entries', async () => {
    const { source, target, outside, logger, warn } = await fixture();
    await writeFile(join(source, 'file'), 'safe');
    await mkdir(join(outside, 'dir'));
    await writeFile(join(outside, 'dir', 'file'), 'operator');
    await symlink(join(outside, 'dir'), join(target, 'parent'));
    await symlink(join(outside, 'missing-dir'), join(target, 'dangling-parent'));
    await symlink(join(outside, 'dir', 'file'), join(target, 'final'));
    await symlink(join(outside, 'missing'), join(target, 'dangling-final'));
    expect(await materializeDeclaredAssets(source, [
      asset('file', 'parent/file'),
      asset('file', 'parent/new'),
      asset('file', 'dangling-parent/nested/file'),
      asset('file', 'final'),
      asset('file', 'dangling-final'),
    ], target, logger)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(5);
    expect(warn.mock.calls.every(([message]) => message.includes('escapes asset root'))).toBe(true);
    expect(await readFile(join(outside, 'dir', 'file'), 'utf8')).toBe('operator');
    await expect(lstat(join(outside, 'dir', 'new'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(join(outside, 'missing-dir'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await lstat(join(target, 'dangling-final'))).isSymbolicLink()).toBe(true);
  });

  it('supports internal parent and final source symlinks and preserves internal destination symlinks', async () => {
    const { source, target, logger, warn } = await fixture();
    await mkdir(join(source, 'actual'));
    await mkdir(join(target, 'actual'));
    await writeFile(join(source, 'actual', 'file'), 'source');
    await writeFile(join(target, 'actual', 'existing'), 'operator');
    await symlink('actual', join(source, 'parent'));
    await symlink('actual/file', join(source, 'final'));
    await symlink('actual', join(target, 'parent'));
    await symlink('actual/existing', join(target, 'existing'));
    await symlink('actual/dangling', join(target, 'dangling'));
    await symlink('not-yet-created', join(target, 'new-parent'));

    expect(await materializeDeclaredAssets(source, [
      asset('parent/file', 'parent/copied'),
      asset('final', 'copied-final'),
      asset('final', 'existing'),
      asset('final', 'dangling'),
      asset('final', 'new-parent/nested/file'),
    ], target, logger)).toEqual(['parent/copied', 'copied-final', 'new-parent/nested/file']);
    expect(warn).not.toHaveBeenCalled();
    expect(await readFile(join(target, 'actual', 'copied'), 'utf8')).toBe('source');
    expect(await readFile(join(target, 'copied-final'), 'utf8')).toBe('source');
    expect(await readFile(join(target, 'actual', 'existing'), 'utf8')).toBe('operator');
    expect((await lstat(join(target, 'dangling'))).isSymbolicLink()).toBe(true);
    await expect(lstat(join(target, 'actual', 'dangling'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(target, 'not-yet-created', 'nested', 'file'), 'utf8')).toBe('source');
  });

  it('allows configured root aliases but rejects escapes relative to their canonical roots', async () => {
    const { root, source, target, outside, logger, warn } = await fixture();
    const sourceAlias = join(root, 'source-alias');
    const targetAlias = join(root, 'target-alias');
    await symlink(source, sourceAlias);
    await symlink(target, targetAlias);
    await writeFile(join(source, 'file'), 'safe');
    await writeFile(join(outside, 'file'), 'external');
    await symlink('../outside/file', join(source, 'escape'));
    await symlink('../outside/file', join(target, 'escape'));
    expect(await materializeDeclaredAssets(sourceAlias, [
      asset('file', 'copied'),
      asset('escape', 'escape-source'),
      asset('file', 'escape'),
    ], targetAlias, logger)).toEqual(['copied']);
    expect(await readFile(join(target, 'copied'), 'utf8')).toBe('safe');
    expect(await readFile(join(outside, 'file'), 'utf8')).toBe('external');
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('rejects link cycles and reports missing sources without treating them as unsafe', async () => {
    const { source, target, logger, warn } = await fixture();
    await symlink('b', join(source, 'a'));
    await symlink('a', join(source, 'b'));
    expect(await materializeDeclaredAssets(source, [
      asset('a', 'cycle'),
      asset('missing', 'missing'),
    ], target, logger)).toEqual([]);
    expect(warn.mock.calls[0]?.[0]).toContain('Symlink cycle');
    expect(warn.mock.calls[1]?.[0]).toContain('not found');
  });
});
