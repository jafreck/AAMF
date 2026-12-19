import { describe, expect, it } from 'vitest';
import { lintChanges } from '../../scripts/lint-changes.js';

describe('change lint', () => {
  it('distinguishes new comments from existing comments, regexes and embedded text', () => {
    const original = '// existing\nconst url = "https://example.org";';
    const updated = `const pattern = /[//]/;\n${original}\n// existing\nfoo(/* new */);`;
    expect(lintChanges('src/example.ts', original, updated).map(item => item.line)).toEqual([4, 5]);
  });

  it('checks the combined size of SQL strings, not just physical lines', () => {
    const path = 'src/state/example.ts';
    const query = "db.prepare('SELECT id FROM tasks WHERE id = ?')";
    expect(lintChanges(path, '', query)).toEqual([]);
    const long = `db.prepare("SELECT id FROM tasks " + "WHERE id IN (${'?,'.repeat(120)}?)")`;
    expect(lintChanges(path, '', long)).toHaveLength(1);
    expect(lintChanges(path, long, `\n${long}`)).toEqual([]);
    expect(lintChanges(path, '', 'db.prepare(`SELECT id\nFROM tasks\nWHERE id = ?\nORDER BY id\nLIMIT 1`)')).toHaveLength(1);
  });

  it('allows long SQL only in modules that export nothing but SQL constants', () => {
    const long = `\`SELECT id FROM tasks WHERE id IN (${'?,'.repeat(120)}?)\``;
    const module = `export const tasks = ${long};\nexport const one = 'SELECT 1 FROM run';`;
    expect(lintChanges('src/state/queries.ts', '', module)).toEqual([]);
    expect(lintChanges('src/state/queries.ts', '', `${module}\nexport function read() {}`)).toHaveLength(1);
    expect(lintChanges('src/state/queries.ts', '', `const tasks = ${long};`)).toHaveLength(1);
  });

  it('keeps visualizer SQL behind the state read-model API', () => {
    expect(lintChanges('src/observability/projection.ts', '', "db.prepare('SELECT id FROM run')")).toHaveLength(1);
    expect(lintChanges('src/state/read-model.ts', '', "db.prepare('SELECT id FROM run')")).toHaveLength(1);
    expect(lintChanges('src/state/read-model-queries.ts', '', "export const run = 'SELECT id FROM run';")).toEqual([]);
    const mixed = "export const run = 'SELECT id FROM run';\nexport const label = 'run';\nconst read = () => run;";
    expect(lintChanges('src/state/read-model-queries.ts', '', mixed).map(item => item.line)).toEqual([2, 3]);
  });

  it('rejects literal identity dispatch, not ordinary capability checks', () => {
    const source = 'if ("sample" === spec.projectName) run(); switch (pack.id) {} if (pack.canBuild) build();';
    expect(lintChanges('src/migration/example.ts', '', source)).toHaveLength(2);
    expect(lintChanges('src/languages/example.ts', '', source)).toEqual([]);
  });

  it('rejects real waits, external tools, focused tests and timeout overrides', () => {
    const source = [
      'import { setTimeout as pause } from "node:timers/promises";',
      'import { spawn } from "node:child_process";',
      'it.only("focused", run);',
      'it("slow", run, 60_000);',
      'it("also slow", { timeout: 10000 }, run);',
      'await page.waitForTimeout(100);',
      'vi.advanceTimersByTime(100);',
    ].join('\n');
    expect(lintChanges('tests/example.test.ts', '', source).map(item => item.line)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
