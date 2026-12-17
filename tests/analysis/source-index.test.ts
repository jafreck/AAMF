import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDb, openReadOnly, buildCodebaseSummary, type IndexHealthReport } from '@jafreck/lore';
import { parseMigrationSpec } from '../../src/spec/index.js';
import {
  AAMF_SOURCE_INDEX_FINGERPRINT_KEY,
  MIGRATION_GRADE_VALIDATION_POLICY,
  SourceIndexService,
  buildInitialObligations,
  buildScipIndexConfig,
  extractSourceGraphSnapshot,
  normalizeSourcePath,
  writeDeterministicModuleDocs,
} from '../../src/analysis/index.js';

function seedLoreDb(dbPath: string, rootDir: string, branch = 'main'): void {
  const db = openDb(dbPath);
  try {
    db.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run(branch, 0);

    const insertFile = db.prepare(
      'INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const fA = Number(insertFile.run(join(rootDir, 'src/core/a.c'), branch, 'c', 400, 'baseline', 0).lastInsertRowid);
    const fB = Number(insertFile.run(join(rootDir, 'src/core/b.c'), branch, 'c', 350, 'baseline', 0).lastInsertRowid);
    const fC = Number(insertFile.run(join(rootDir, 'src/app/main.c'), branch, 'c', 200, 'baseline', 0).lastInsertRowid);

    const insertSym = db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'baseline', 0)`,
    );
    // Note: Lore stores 0-based lines internally and converts to 1-based on presentation.
    const sA = Number(insertSym.run(fA, 'alpha', 'function', 0, 19, 'int alpha(void)', 1).lastInsertRowid);
    const sB = Number(insertSym.run(fB, 'beta', 'function', 0, 14, 'int beta(void)', 0).lastInsertRowid);
    const sType = Number(insertSym.run(fA, 'CoreConfig', 'struct', 21, 30, 'struct CoreConfig', 1).lastInsertRowid);
    const sMain = Number(insertSym.run(fC, 'main', 'function', 0, 9, 'int main(void)', 1).lastInsertRowid);

    const insertCall = db.prepare(
      `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
       VALUES (?, ?, ?, ?, ?, 'direct', 'scip_definition', 'baseline', 0)`,
    );
    // Mutual recursion cycle between a.c and b.c; main.c calls a.c
    insertCall.run(sA, fA, sB, 'beta', 5);
    insertCall.run(sB, fB, sA, 'alpha', 4);
    insertCall.run(sMain, fC, sA, 'alpha', 3);

    db.prepare(
      `INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_kind, ref_line, resolution_method, layer, generation)
       VALUES (?, ?, ?, 'CoreConfig', 'CoreConfig', 'param', 2, 'scip_definition', 'baseline', 0)`,
    ).run(fC, sMain, sType);

    db.prepare(
      `INSERT INTO symbol_relationships (file_id, source_symbol_id, target_symbol_id, target_symbol_name, relationship_type, line, resolution_method, layer, generation)
       VALUES (?, ?, ?, 'CoreConfig', 'uses', 2, 'scip_definition', 'baseline', 0)`,
    ).run(fC, sMain, sType);
  } finally {
    db.close();
  }
}

describe('analysis/source-index', () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = join(import.meta.dirname, `.tmp-source-index-${randomUUID()}`);
    await mkdir(workDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('enforces strictly SCIP-only config with LSP disabled and zero Tree-sitter fallback', () => {
    const spec = parseMigrationSpec({
      projectName: 'demo-c-to-rust',
      source: {
        path: join(workDir, 'src'),
        language: 'c',
        languages: ['C', 'cpp'],
        entryPoints: ['src/app/main.c'],
      },
      target: { outputPath: join(workDir, 'out'), language: 'rust' },
    });

    const bundle = buildScipIndexConfig(spec, join(workDir, 'src'));

    expect(bundle.builderOptions.scip).toBe(true);
    expect(bundle.builderOptions.lsp).toBe(false);
    expect(bundle.builderOptions.embeddings).toBe(false);
    expect(bundle.execution.allowCustomLspCommands).toBe(false);
    expect(bundle.validationPolicy.profile).toBe('migration-grade');
    expect(bundle.validationPolicy.requireStructuralIndex).toBe(true);
    expect(bundle.validationPolicy.requireExecutedCompilerDiagnostics).toBe(true);
    expect(bundle.validationPolicy.requiredGlobs).toEqual(['src/app/main.c']);
    expect(bundle.scipScope.languages).toEqual(['c', 'cpp']);
    expect(bundle.fingerprintConfiguration.treeSitterFallback).toBe(false);
    expect(bundle.fingerprintConfiguration.lsp).toBe(false);
    expect(MIGRATION_GRADE_VALIDATION_POLICY.profile).toBe('migration-grade');
    expect(AAMF_SOURCE_INDEX_FINGERPRINT_KEY).toBe('aamf_index_fingerprint_v3');
  });

  it('extracts complete non-truncated graph snapshot and exact file-level call SCCs from a real Lore DB', () => {
    const sourceRoot = join(workDir, 'repo');
    const dbPath = join(workDir, 'kb.db');
    seedLoreDb(dbPath, sourceRoot);

    const db = openReadOnly(dbPath, { consumer: 'source-index-test' });
    try {
      const snapshot = extractSourceGraphSnapshot(db, { branch: 'main', rootDir: sourceRoot });

      expect(snapshot.files.map((f) => f.path)).toEqual([
        'src/app/main.c',
        'src/core/a.c',
        'src/core/b.c',
      ]);
      expect(snapshot.symbols.map((s) => s.name)).toEqual(['main', 'alpha', 'CoreConfig', 'beta']);
      expect(snapshot.callEdges).toHaveLength(3);
      expect(snapshot.typeRefs).toHaveLength(1);
      expect(snapshot.relationships).toHaveLength(1);

      // File-level call SCC should contain exactly [a.c, b.c], excluding main.c.
      expect(snapshot.fileSccs).toEqual([['src/core/a.c', 'src/core/b.c']]);
      expect(snapshot.fileCallAdjacency.get('src/app/main.c')).toEqual(['src/core/a.c']);
      expect(snapshot.fileCallAdjacency.get('src/core/a.c')).toEqual(['src/core/b.c']);
      expect(snapshot.fileCallAdjacency.get('src/core/b.c')).toEqual(['src/core/a.c']);
      expect(snapshot.symbolMetricsById.size).toBe(0);
    } finally {
      db.close();
    }
  });

  it('excludes weak resolved-looking edges from source adjacency and SCCs without losing them from the snapshot', () => {
    const root = join(workDir, 'repo');
    const dbPath = join(workDir, 'weak.db');
    seedLoreDb(dbPath, root);
    const db = openDb(dbPath);
    try {
      const file = (db.prepare('SELECT id FROM files WHERE path = ?').get(join(root, 'src/core/a.c')) as { id: number }).id;
      const caller = (db.prepare('SELECT id FROM symbols WHERE file_id = ? AND name = ?').get(file, 'alpha') as { id: number }).id;
      const target = (db.prepare('SELECT id FROM files WHERE path = ?').get(join(root, 'src/app/main.c')) as { id: number }).id;
      const callee = (db.prepare('SELECT id FROM symbols WHERE file_id = ? AND name = ?').get(target, 'main') as { id: number }).id;
      db.prepare(`INSERT INTO symbol_refs (caller_id,file_id,callee_id,callee_name,call_line,call_kind,resolution_method,layer,generation)
        VALUES (?,?,?,?,?,'direct','heuristic','baseline',0)`).run(caller, file, callee, 'main', 8);
      const graph = extractSourceGraphSnapshot(db, { branch: 'main', rootDir: root });
      expect(graph.callEdges.some((edge) => edge.resolution_method === 'heuristic')).toBe(true);
      expect(graph.fileCallAdjacency.get('src/core/a.c')).toEqual(['src/core/b.c']);
      expect(graph.fileSccs).toEqual([['src/core/a.c', 'src/core/b.c']]);
    } finally { db.close(); }
  });

  it('extracts symbolMetricsById from effective_symbol_metrics and falls back gracefully when view is absent', () => {
    const sourceRoot = join(workDir, 'repo-metrics');
    const dbPath = join(workDir, 'kb-metrics.db');
    seedLoreDb(dbPath, sourceRoot);

    const wdb = openDb(dbPath);
    try {
      const alpha = wdb.prepare("SELECT id FROM symbols WHERE name = 'alpha'").get() as { id: number };
      wdb.prepare(
        `INSERT INTO symbol_metrics (symbol_id, line_count, param_count, cyclomatic, max_nesting, layer, generation)
         VALUES (?, 20, 2, 17, 4, 'baseline', 0)`,
      ).run(alpha.id);
    } finally {
      wdb.close();
    }

    const rdb = openReadOnly(dbPath, { consumer: 'metrics-test' });
    try {
      const snapshot = extractSourceGraphSnapshot(rdb, { branch: 'main', rootDir: sourceRoot });
      const alpha = snapshot.symbols.find((s) => s.name === 'alpha')!;
      expect(snapshot.symbolMetricsById.get(alpha.id)).toEqual({
        symbol_id: alpha.id,
        line_count: 20,
        param_count: 2,
        cyclomatic: 17,
        max_nesting: 4,
      });
    } finally {
      rdb.close();
    }

    // Drop effective_symbol_metrics view on an open DB handle to verify graceful empty-map fallback
    const wdb2 = openDb(dbPath);
    try {
      wdb2.exec('DROP VIEW IF EXISTS effective_symbol_metrics');
      const snapshot = extractSourceGraphSnapshot(wdb2, { branch: 'main', rootDir: sourceRoot });
      expect(snapshot.symbolMetricsById.size).toBe(0);
    } finally {
      wdb2.close();
    }
  });

  it('builds Stage 0 Obligation Inventory covering files, buildProfiles, assets, and entryPoints', () => {
    const sourceRoot = join(workDir, 'repo');
    const dbPath = join(workDir, 'kb.db');
    seedLoreDb(dbPath, sourceRoot);

    const spec = parseMigrationSpec({
      projectName: 'demo-obligations',
      source: {
        path: sourceRoot,
        language: 'c',
        entryPoints: ['src/app/main.c'],
        buildProfiles: [
          { name: 'simd-avx2', defines: ['USE_AVX2=1'] },
          { name: 'portable', defines: ['PORTABLE_ONLY'] },
        ],
        assets: [
          { path: 'fixtures/golden.bin', kind: 'fixture' },
          { path: 'schemas/wire.json', kind: 'schema' },
        ],
      },
      target: { outputPath: join(workDir, 'out'), language: 'rust' },
    });

    const db = openReadOnly(dbPath, { consumer: 'obligation-test' });
    try {
      const graph = extractSourceGraphSnapshot(db, { branch: 'main', rootDir: sourceRoot });
      const obligations = buildInitialObligations(spec, graph);

      expect(obligations.every((o) => o.status === 'open')).toBe(true);
      expect(obligations.filter((o) => o.kind === 'source-file').map((o) => o.subject)).toEqual([
        'src/app/main.c',
        'src/core/a.c',
        'src/core/b.c',
      ]);
      expect(obligations.filter((o) => o.kind === 'build-profile').map((o) => o.subject)).toEqual([
        'portable',
        'simd-avx2',
      ]);
      expect(obligations.filter((o) => o.kind === 'non-code-asset').map((o) => o.subject)).toEqual([
        'fixtures/golden.bin',
        'schemas/wire.json',
      ]);
      expect(obligations.filter((o) => o.kind === 'entry-point').map((o) => o.subject)).toEqual([
        'src/app/main.c',
      ]);
    } finally {
      db.close();
    }
  });

  it('writes deterministic module docs per directory', async () => {
    const sourceRoot = join(workDir, 'repo');
    const dbPath = join(workDir, 'kb.db');
    const docsDir = join(workDir, 'docs');
    seedLoreDb(dbPath, sourceRoot);

    const db = openReadOnly(dbPath, { consumer: 'docs-test' });
    try {
      const summary = buildCodebaseSummary(db, { branch: 'main' });
      const graph = extractSourceGraphSnapshot(db, { branch: 'main', rootDir: sourceRoot });

      const written = await writeDeterministicModuleDocs(docsDir, graph, summary);
      expect(written.length).toBe(3); // src/app, src/core, INDEX.md

      const indexMd = await readFile(join(docsDir, 'INDEX.md'), 'utf-8');
      expect(indexMd).toContain('# Source Module Index');
      expect(indexMd).toContain('`src/app`');
      expect(indexMd).toContain('`src/core`');

      const coreMd = await readFile(join(docsDir, 'src__core.md'), 'utf-8');
      expect(coreMd).toContain('`src/core/a.c`');
      expect(coreMd).toContain('SCC 1');
    } finally {
      db.close();
    }

    expect(normalizeSourcePath('./foo\\bar/baz.c')).toBe('foo/bar/baz.c');
  });

  it('SourceIndexService builds, serves LoreHttpServer, reuses cached v3 index, and rejects LSP or disabled SCIP', async () => {
    const sourceRoot = join(workDir, 'repo');
    const stateDir = join(workDir, '.aamf');
    await mkdir(join(sourceRoot, 'src/core'), { recursive: true });
    await mkdir(join(sourceRoot, 'src/app'), { recursive: true });
    await writeFile(join(sourceRoot, 'src/core/a.c'), 'int alpha(void) { return 1; }\n', 'utf-8');
    await writeFile(join(sourceRoot, 'src/core/b.c'), 'int beta(void) { return 2; }\n', 'utf-8');
    await writeFile(join(sourceRoot, 'src/app/main.c'), 'int main(void) { return 0; }\n', 'utf-8');

    const spec = parseMigrationSpec({
      projectName: 'svc-test',
      source: { path: sourceRoot, language: 'c', entryPoints: ['src/app/main.c'] },
      target: { outputPath: join(workDir, 'out'), language: 'rust' },
      pipeline: { stateDir },
    });

    const healthyReport = { ok: true, errors: [], warnings: [] } as unknown as IndexHealthReport;

    // 1. Rejects builder whose effective config enables LSP
    const badLspSvc = new SourceIndexService({
      stateDir,
      startMcpServer: false,
      createBuilder: () => ({
        resolveConfiguration: async () => ({ lsp: { enabled: true }, scip: { enabled: true } }),
        build: async () => {},
      }),
      validateIndexFn: () => healthyReport,
    });
    await expect(badLspSvc.index(spec)).rejects.toThrow(/LSP must remain disabled/);

    // 2. Rejects builder whose effective config disables SCIP (no Tree-sitter fallback)
    const noScipSvc = new SourceIndexService({
      stateDir,
      startMcpServer: false,
      createBuilder: () => ({
        resolveConfiguration: async () => ({ lsp: null, scip: { enabled: false } }),
        build: async () => {},
      }),
      validateIndexFn: () => healthyReport,
    });
    await expect(noScipSvc.index(spec)).rejects.toThrow(/no Tree-sitter fallback/);

    // 3. Full build + real LoreHttpServer + subsequent v3 fingerprint reuse
    let buildCount = 0;
    const svc = new SourceIndexService({
      stateDir,
      createBuilder: (candidateDbPath, cfg) => ({
        resolveConfiguration: async () => ({ lsp: null, scip: { enabled: true } }),
        build: async () => {
          buildCount += 1;
          seedLoreDb(candidateDbPath, cfg.sourceRoot, cfg.walkerConfig.branch);
        },
      }),
      validateIndexFn: () => healthyReport,
    });

    const res1 = await svc.index(spec);
    try {
      expect(buildCount).toBe(1);
      expect(res1.mcpUrl).toMatch(/^http:\/\/(?:localhost|127\.0\.0\.1):\d+\/mcp$/);
      expect(res1.fileSccs).toEqual([['src/core/a.c', 'src/core/b.c']]);
      expect(res1.obligations.length).toBe(4); // 3 files + 1 entry point
      expect(res1.fingerprint.length).toBeGreaterThan(10);
    } finally {
      await res1.close();
      await res1.close(); // idempotent close
    }

    // Second run with unchanged inputs reuses certified kb.db without rebuilding
    const res2 = await svc.index(spec);
    try {
      expect(buildCount).toBe(1);
      expect(res2.fingerprint).toBe(res1.fingerprint);
    } finally {
      await res2.close();
    }
  });
});
