import { describe, expect, it } from 'vitest';
import { lintChanges } from '../../../scripts/lint-changes.ts';

describe('change lint', () => {
  it('distinguishes new comments from existing comments, regexes and embedded text', () => {
    const original = '// existing\nconst url = "https://example.org";';
    const updated = `const pattern = /[//]/;\n${original}\n// existing\nfoo(/* new */);`;
    expect(lintChanges('src/example.ts', original, updated).map(item => item.line)).toEqual([4, 5]);
  });

  it('checks the combined size of SQL strings, not just physical lines', () => {
    const path = 'src/state/store.ts';
    const query = "db.prepare('SELECT id FROM tasks WHERE id = ?')";
    expect(lintChanges(path, '', query)).toEqual([]);
    const long = `db.prepare("SELECT id FROM tasks " + "WHERE id IN (${'?,'.repeat(120)}?)")`;
    expect(lintChanges(path, '', long)).toHaveLength(1);
    expect(lintChanges(path, long, `\n${long}`)).toEqual([]);
    expect(lintChanges(path, '', 'db.prepare(`SELECT id\nFROM tasks\nWHERE id = ?\nORDER BY id\nLIMIT 1`)')).toHaveLength(1);
  });

  it('requires separate SQL files even for exported long statements', () => {
    const source = 'export const tasks = `SELECT id\nFROM tasks\nWHERE id = ?\nORDER BY id\nLIMIT 1`;';
    expect(lintChanges('src/state/store.ts', '', source)[0].message).toContain('src/state/sql/');
    expect(lintChanges('tests/unit/observability/projection.test.ts', '', source)[0].message).toContain('src/state/sql/');
  });

  it('keeps visualizer and reporting SQL behind the state read-model API', () => {
    expect(lintChanges('src/observability/projection.ts', '', "db.prepare('SELECT id FROM runs')")).toHaveLength(1);
    expect(lintChanges('src/reporting/index.ts', '', "db.prepare('SELECT id FROM runs')")).toHaveLength(1);
    expect(lintChanges('src/state/read-model.ts', '', "db.prepare('SELECT id FROM runs')")).toHaveLength(1);
    expect(lintChanges('src/state/read-model.ts', '', "import * as sql from './sql.generated.ts'; db.prepare(sql.READ_RUN)")).toEqual([]);
  });

  it('rejects literal identity dispatch outside language packs, not ordinary capability checks', () => {
    const source = 'if ("sample" === spec.projectName) run(); switch (pack.id) {} if (pack.canBuild) build();';
    expect(lintChanges('src/migration/runner.ts', '', source)).toHaveLength(2);
    expect(lintChanges('src/languages/index.ts', '', source)).toHaveLength(2);
    expect(lintChanges('src/languages/packs/node.ts', '', source)).toEqual([]);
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

  it('redirects raw db.prepare on bare and member receivers, internal module spies, and dynamic node imports via AST', () => {
    const fakeIntegration = [
      'import * as state from "../../src/state/store.ts";',
      'const mod = await import("node:fs/promises");',
      'db.prepare("SELECT id FROM runs").all();',
      'this.db.prepare("SELECT id FROM runs").all();',
      'ctx.ledger.prepare("SELECT id FROM runs").all();',
      'vi.spyOn(state, "openRun");',
      'void mod;',
    ].join('\n');
    expect(lintChanges('tests/fake-integration/migration.test.ts', '', fakeIntegration).map(item => item.line))
      .toEqual([2, 3, 4, 5, 6]);
    expect(lintChanges('tests/unit/state/store.test.ts', '', 'this.db.prepare("SELECT id FROM runs").all();')).toEqual([]);
    expect(lintChanges('tests/shared/fakes.ts', '', 'db.prepare("SELECT id FROM runs").all();')).toEqual([]);
  });

  it('enforces fs, sqlite, and http module boundaries under src/ via AST', () => {
    expect(lintChanges('src/fs.ts', '', 'import { readFileSync } from "node:fs";\nimport { stat } from "node:fs/promises";')).toEqual([]);
    expect(lintChanges('src/sqlite.ts', '', 'import { DatabaseSync } from "node:sqlite";')).toEqual([]);
    expect(lintChanges('src/advisory-lock.ts', '', 'import { DatabaseSync } from "node:sqlite";')).toEqual([]);
    expect(lintChanges('src/state/schema.ts', '', 'import { DatabaseSync } from "node:sqlite";')).toEqual([]);
    expect(lintChanges('src/http.ts', '', 'import type { IncomingMessage } from "node:http";')).toEqual([]);
    expect(lintChanges('src/observability/server.ts', '', 'import { createServer } from "node:http";')).toEqual([]);
    expect(lintChanges('src/verification/mcp.ts', '', 'import { createServer } from "node:http";')).toEqual([]);

    const fsViolations = [
      'import { readFileSync } from "node:fs";',
      'import { stat } from "node:fs/promises";',
      'import type { Stats } from "fs";',
      'const mod = await import("fs/promises");',
      'type Direct = import("node:fs").Dirent;',
    ].join('\n');
    expect(lintChanges('src/config.ts', '', fsViolations).map(item => item.line)).toEqual([1, 2, 3, 4, 5]);
    expect(lintChanges('src/run.ts', '', 'import type { DatabaseSync } from "node:sqlite";')).toHaveLength(1);
    expect(lintChanges('src/knowledge/lore.ts', '', 'export { DatabaseSync } from "sqlite";')).toHaveLength(1);
    expect(lintChanges('src/index.ts', '', 'import type { Server } from "node:http";')).toHaveLength(1);
    expect(lintChanges('src/observability/sse.ts', '', 'import { createServer } from "http";')).toHaveLength(1);
  });

  it('keeps dashboard Lore and task-code DTO declarations out of src/contracts.ts via AST', () => {
    const cleanContracts = [
      'export interface Plan { readonly architecture: string; }',
      'export const note = "DashboardLoreGraph TaskCodePayload CodeFileContent";',
    ].join('\n');
    expect(lintChanges('src/contracts.ts', '', cleanContracts)).toEqual([]);

    const pollutedContracts = [
      'export interface DashboardLoreGraph { readonly nodes: readonly string[]; }',
      'export type TaskCodePayload = { readonly taskId: string };',
      'export interface CodeFileContent { readonly content: string; }',
      'interface LocalDto { readonly id: string; }',
      'export type { LocalDto as TaskCodeFile };',
    ].join('\n');
    expect(lintChanges('src/contracts.ts', '', pollutedContracts).map(item => item.line)).toEqual([1, 2, 3, 5]);
    expect(lintChanges('src/observability/model.ts', '', pollutedContracts)).toEqual([]);
  });
});
