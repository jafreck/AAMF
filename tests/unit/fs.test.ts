import { describe, expect, it } from 'vitest';
import { containsPath, fsPathsOverlap, toPosixPath } from '../../src/fs.ts';
import { normalizeComparablePath } from '../../src/platform.ts';

describe('fs path normalization and containment', () => {
  it('normalizes POSIX separators and evaluates containment and overlap across platforms', () => {
    expect(toPosixPath('a\\b\\c.ts')).toBe('a/b/c.ts');
    expect(normalizeComparablePath('/Users/Demo/Sub', 'darwin')).toBe('/users/demo/sub');
    expect(normalizeComparablePath('/Users/Demo/Sub', 'linux')).toBe('/Users/Demo/Sub');
    expect(normalizeComparablePath('C:\\Repo\\Src', 'win32')).toBe('c:\\repo\\src');

    expect(containsPath('/repo', '/repo', 'linux')).toBe(true);
    expect(containsPath('/repo', '/repo/src/index.ts', 'linux')).toBe(true);
    expect(containsPath('/repo', '/repo-other/index.ts', 'linux')).toBe(false);
    expect(containsPath('/', '/repo/a', 'linux')).toBe(true);
    expect(containsPath('/Repo', '/repo/a', 'linux')).toBe(false);
    expect(containsPath('/Repo', '/repo/a', 'darwin')).toBe(true);
    expect(containsPath('C:\\Repo', 'c:\\repo\\a', 'win32')).toBe(true);

    expect(fsPathsOverlap('/a/b', '/a/b/c', 'linux')).toBe(true);
    expect(fsPathsOverlap('/a/b/c', '/a/b', 'linux')).toBe(true);
    expect(fsPathsOverlap('/a/b', '/a/bc', 'linux')).toBe(false);
  });
});
