import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildCodebaseSummary, openDb } from '@jafreck/lore';
import { buildInitialObligations, extractSourceGraphSnapshot, type SourceIndexService } from '../../src/analysis/index.js';

interface IndexedFixtureFile {
  readonly path: string;
  readonly symbols: readonly {
    readonly name: string;
    readonly start: number;
    readonly end: number;
    readonly calls?: readonly string[];
  }[];
}

export function coverageFixtureIndex(files: readonly IndexedFixtureFile[]): Pick<SourceIndexService, 'index'> {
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
          VALUES (?, ?, 'function', ?, ?, ?, 1, 'baseline', 0)`);
        const insertCall = db.prepare(`
          INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
          VALUES (?, ?, ?, ?, ?, 'direct', 'scip_definition', 'baseline', 0)`);
        const hash = createHash('sha256');
        const ids = new Map<string, { file: number; symbol: number }>();
        for (const file of files) {
          const bytes = await readFile(join(rootDir, file.path));
          hash.update(JSON.stringify([file.path, bytes.toString('base64')]));
          const fid = Number(insertFile.run(file.path, branch, language, bytes.length).lastInsertRowid);
          for (const entry of file.symbols) {
            const sid = Number(insertSymbol.run(fid, entry.name, entry.start - 1, entry.end - 1, `${entry.name}()`).lastInsertRowid);
            ids.set(entry.name, { file: fid, symbol: sid });
          }
        }
        for (const file of files) for (const entry of file.symbols) for (const name of entry.calls ?? []) {
          const caller = ids.get(entry.name);
          const callee = ids.get(name);
          if (!caller || !callee) throw new Error(`Unknown fixture edge ${entry.name} -> ${name}`);
          insertCall.run(caller.symbol, caller.file, callee.symbol, name, entry.start);
        }
        const graph = extractSourceGraphSnapshot(db, { branch, rootDir });
        return {
          dbPath: ':memory:',
          fingerprint: hash.digest('hex'),
          summary: buildCodebaseSummary(db, { branch }),
          graph,
          fileSccs: graph.fileSccs,
          obligations: buildInitialObligations(spec, graph),
          snapshotRoot: spec.source.path,
          moduleDocsDir: join(spec.pipeline.stateDir, 'analysis', 'module-docs'),
          mcpUrl: '',
          close: async () => {},
        };
      } finally {
        db.close();
      }
    },
  };
}
