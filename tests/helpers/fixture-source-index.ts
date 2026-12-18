import { join } from 'node:path';
import { buildCodebaseSummary, openDb } from '@jafreck/lore';
import { buildInitialObligations, extractSourceGraphSnapshot, type SourceIndexService } from '../../src/analysis/index.js';

export interface FixtureSourceFile {
  readonly path: string;
  readonly symbolName: string;
  readonly calls?: readonly string[];
  readonly estimatedLines?: number;
}

export function fixtureSourceIndex(
  files: readonly FixtureSourceFile[], mcpUrl = '',
): Pick<SourceIndexService, 'index'> {
  return {
    async index(spec) {
      const { branch, language, path: rootDir } = spec.source;
      const db = openDb(':memory:');
      try {
        db.prepare('INSERT INTO baseline_generations (branch, generation) VALUES (?, 0)').run(branch);
        const insertFile = db.prepare(`
          INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, ?, 'baseline', 0)`);
        const insertSymbol = db.prepare(`
          INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
          VALUES (?, ?, 'function', 1, ?, ?, 1, 'baseline', 0)`);
        const insertCall = db.prepare(`
          INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
          VALUES (?, ?, ?, ?, 2, 'direct', 'scip_definition', 'baseline', 0)`);
        const symbols = new Map<string, { fileId: number; symbolId: number }>();
        for (const file of files) {
          const lines = file.estimatedLines ?? 2;
          const fileId = Number(insertFile.run(file.path, branch, language, lines * 32).lastInsertRowid);
          const symbolId = Number(insertSymbol.run(fileId, file.symbolName, lines, `${file.symbolName}(x)`).lastInsertRowid);
          symbols.set(file.symbolName, { fileId, symbolId });
        }
        for (const file of files) {
          const caller = symbols.get(file.symbolName);
          if (!caller) throw new Error(`Unknown fixture caller ${file.symbolName}`);
          for (const name of file.calls ?? []) {
            const callee = symbols.get(name);
            if (!callee) throw new Error(`Unknown fixture callee ${name}`);
            insertCall.run(caller.symbolId, caller.fileId, callee.symbolId, name);
          }
        }
        const graph = extractSourceGraphSnapshot(db, { branch, rootDir });
        return {
          dbPath: ':memory:',
          fingerprint: 'fixture-scip',
          snapshotRoot: rootDir,
          summary: buildCodebaseSummary(db, { branch }),
          graph,
          fileSccs: graph.fileSccs,
          obligations: buildInitialObligations(spec, graph),
          moduleDocsDir: join(spec.pipeline.stateDir, 'analysis', 'module-docs'),
          mcpUrl,
          close: async () => {},
        };
      } finally {
        db.close();
      }
    },
  };
}
