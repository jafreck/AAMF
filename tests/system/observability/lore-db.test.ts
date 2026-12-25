import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { lorePathForRun, readLoreOverview } from '../../../src/knowledge/index.ts';
import { seedLoreDb } from '../../shared/lore.ts';

test('readLoreOverview reads retained lore.db files and returns null when absent', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'aamf-lore-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  expect(lorePathForRun(join(dir, 'run.db'))).toBe(join(dir, 'lore.db'));
  expect(readLoreOverview(join(dir, 'missing.db'))).toBeNull();

  const dbPath = join(dir, 'lore.db');
  seedLoreDb(dbPath, {
    rootDir: dir,
    files: [
      { path: 'src/a.ts', digest: 'h1', symbols: [{ name: 'alpha', kind: 'function', startLine: 0, endLine: 9 }] },
      { path: 'src/b.ts', digest: 'h2', symbols: [{ name: 'beta', kind: 'function', startLine: 0, endLine: 9 }] },
    ],
    calls: [{ fromFile: 'src/a.ts', caller: 'alpha', toFile: 'src/b.ts', callee: 'beta', line: 4 }],
    meta: {
      'aamf:entryPoints': JSON.stringify(['src/a.ts']),
      'aamf:lines': JSON.stringify({ 'src/a.ts': 10, 'src/b.ts': 10 }),
      'aamf:maxLinesPerModule': '500',
    },
  });

  const loaded = readLoreOverview(dbPath);
  expect(loaded).not.toBeNull();
  expect(loaded!.files).toEqual({ 'src/a.ts': 10, 'src/b.ts': 10 });
  expect(loaded!.entryPoints).toEqual(['src/a.ts']);
  expect(loaded!.declarations).toEqual({
    'src/a.ts': [expect.objectContaining({ id: expect.any(String), name: 'alpha', kind: 'function', startLine: 1, endLine: 10 })],
    'src/b.ts': [expect.objectContaining({ id: expect.any(String), name: 'beta', kind: 'function', startLine: 1, endLine: 10 })],
  });
  expect(loaded!.seams).toEqual([
    expect.objectContaining({ from: 'src/a.ts', to: 'src/b.ts', kind: 'call', name: 'beta', lines: [5] }),
  ]);
});
