import { describe, expect, it } from 'vitest';
import {
  buildConflictComponents, effectiveRepairPaths, isPathInsidePrefix, isPathUnderPrefix, matchPathToCompilationUnit,
  normalizeRelPath, normalizeRepoRelativePath, normalizeUniqueRepoRelativePaths, normalizeUnitTargetPath,
  pathsOverlapHierarchy,
} from '../../src/workspace/paths.js';

describe('normalized workspace paths and finding footprints', () => {
  it('separates concrete repository files from explicit root and directory prefixes', () => {
    expect(normalizeRelPath('./src//a/../b.rs')).toBe('src/b.rs');
    expect(normalizeRelPath(' ./src\\a.rs/ ')).toBe('src/a.rs');
    expect(normalizeRepoRelativePath(' ./src\\a.rs/ ')).toBe('src/a.rs');
    for (const invalid of ['', '.', './', '/src/a.rs', 'C:\\src\\a.rs', 'src/../a.rs', 'src/\0a']) {
      expect(normalizeRepoRelativePath(invalid)).toBeUndefined();
    }
    expect(normalizeUniqueRepoRelativePaths(['./src/a.rs', 'src\\a.rs', '.', '../outside'])).toEqual(['src/a.rs']);
    expect(normalizeUnitTargetPath('./')).toBe('.');
    expect(normalizeUnitTargetPath('')).toBeUndefined();
    expect(normalizeUnitTargetPath('src\\mod/')).toBe('src/mod');
    expect(isPathInsidePrefix('src/a.rs', '.')).toBe(true);
    expect(isPathInsidePrefix('.', '.')).toBe(true);
    expect(isPathInsidePrefix('../outside', '.')).toBe(false);
    expect(isPathInsidePrefix('src-other/a.rs', 'src')).toBe(false);
    expect(isPathUnderPrefix('src/mod/a.rs', './src/mod/')).toBe(true);
    expect(pathsOverlapHierarchy('src/mod', 'src/mod/a.rs')).toBe(true);
    expect(pathsOverlapHierarchy('src/mod/a.rs', './src/mod/')).toBe(true);
    expect(pathsOverlapHierarchy('.', 'src/mod')).toBe(true);
    expect(pathsOverlapHierarchy('src/mod', 'src/mod-extra')).toBe(false);
    expect(pathsOverlapHierarchy('', 'src/mod')).toBe(false);
  });

  it('owns the most specific normalized prefix, with root as fallback, and unions only overlapping footprints', () => {
    const units = [
      { id: 'root', targetPath: '.' },
      { id: 'other', targetPath: 'src/other' },
      { id: 'parent', targetPath: './src/parent/' },
      { id: 'child', targetPath: 'src\\parent\\child' },
    ];
    expect(matchPathToCompilationUnit('src/parent/child/a.rs', units)?.id).toBe('child');
    expect(matchPathToCompilationUnit('src/parent/a.rs', units)?.id).toBe('parent');
    expect(matchPathToCompilationUnit('src/parentish/a.rs', units)?.id).toBe('root');
    expect(matchPathToCompilationUnit('.', units)?.id).toBe('root');
    expect(matchPathToCompilationUnit('../outside', units)).toBeUndefined();
    expect(effectiveRepairPaths({ filePath: './src/file.rs', repairPaths: ['../invalid'] })).toEqual(['src/file.rs']);
    expect(effectiveRepairPaths({ filePath: 'src/symptom.rs', repairPaths: ['./src/root/', 'src\\root', '.'] })).toEqual(['.', 'src/root']);
    expect(effectiveRepairPaths({ filePath: '.', repairPaths: [] })).toEqual([]);
    const items = [
      { id: 'a', paths: ['src/a'] },
      { id: 'b', paths: ['src/b'] },
      { id: 'c', paths: ['src/a/deep'] },
      { id: 'd', paths: [] },
      { id: 'e', paths: [] },
    ];
    expect(buildConflictComponents(items, { paths: (item) => item.paths }).map((group) => group.map((i) => i.id)))
      .toEqual([['a', 'c'], ['b'], ['d'], ['e']]);
    expect(buildConflictComponents(items, { paths: (item) => item.paths, unscoped: 'together' }).map((group) => group.map((i) => i.id)))
      .toEqual([['a', 'c'], ['b'], ['d', 'e']]);
  });

  it('does not normalize distinct Git filenames into an owned path', () => {
    const units = [{ id: 'root', targetPath: '.' }, { id: 'unit', targetPath: 'unit' }];
    expect(normalizeRepoRelativePath(' unit/source.rs ')).toBe('unit/source.rs');
    expect(isPathInsidePrefix(' unit/source.rs', 'unit')).toBe(false);
    expect(isPathInsidePrefix('unit/source.rs ', 'unit/source.rs')).toBe(false);
    expect(isPathInsidePrefix('unit\\source.rs', 'unit')).toBe(false);
    expect(isPathInsidePrefix('unit/source.rs ', 'unit/source.rs ')).toBe(true);
    expect(matchPathToCompilationUnit(' unit/source.rs', units)?.id).toBe('root');
    expect(pathsOverlapHierarchy(' unit', 'unit')).toBe(false);
    expect(pathsOverlapHierarchy(' unit/source.rs', ' unit')).toBe(true);
  });
});
