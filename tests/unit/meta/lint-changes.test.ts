import { describe, expect, it } from 'vitest';
import { lintChanges } from '../../../scripts/lint-changes.js';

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

  it('requires separate SQL files even for exported long statements and fixtures', () => {
    const source = 'export const tasks = `SELECT id\nFROM tasks\nWHERE id = ?\nORDER BY id\nLIMIT 1`;';
    expect(lintChanges('src/state/queries.ts', '', source)[0].message).toContain('src/state/sql/');
    expect(lintChanges('tests/observability/ledgers.ts', '', source)[0].message).toContain('tests/sql/');
  });

  it('keeps visualizer SQL behind the state read-model API', () => {
    expect(lintChanges('src/observability/projection.ts', '', "db.prepare('SELECT id FROM run')")).toHaveLength(1);
    expect(lintChanges('src/state/read-model.ts', '', "db.prepare('SELECT id FROM run')")).toHaveLength(1);
    expect(lintChanges('src/state/read-model-queries.ts', '', "export const run = 'SELECT id FROM run';")).toHaveLength(1);
    expect(lintChanges('src/state/read-model.ts', '', "import * as sql from '../../meta/sql.generated.ts'; db.prepare(sql.READ_RUN)")).toEqual([]);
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

  it('redirects raw db.prepare, internal module spies, sandbox imports, and dynamic node imports via AST', () => {
    const fakeIntegration = [
      'import { scriptCommands } from "../shared/sandbox.ts";',
      'import * as state from "../../src/state/rounds.ts";',
      'const mod = await import("node:fs/promises");',
      'db.prepare("SELECT id FROM run").all();',
      'vi.spyOn(state, "recordResolution");',
      'void scriptCommands; void mod;',
    ].join('\n');
    expect(lintChanges('tests/fake-integration/example.test.ts', '', fakeIntegration).map(item => item.line))
      .toEqual([1, 3, 4, 5]);
    expect(lintChanges('tests/unit/state/example.test.ts', '', 'db.prepare("SELECT id FROM run").all();')).toEqual([]);
    expect(lintChanges('tests/shared/ledger-probes.ts', '', 'db.prepare("SELECT id FROM run").all();')).toEqual([]);
  });
});
