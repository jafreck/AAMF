import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { openDb, setLoreMeta } from '@jafreck/lore';

export interface SeedLoreFile {
  readonly path: string;
  readonly content?: string;
  readonly digest?: string;
  readonly sizeBytes?: number;
  readonly language?: string;
  readonly symbols?: readonly {
    readonly name: string;
    readonly kind: string;
    readonly startLine: number;
    readonly endLine: number;
  }[];
}

export interface SeedLoreCall {
  readonly fromFile: string;
  readonly caller: string;
  readonly toFile: string;
  readonly callee: string;
  readonly line: number;
}

export interface SeedLoreOptions {
  readonly rootDir: string;
  readonly branch?: string;
  readonly files: readonly SeedLoreFile[];
  readonly calls?: readonly SeedLoreCall[];
  readonly meta?: Readonly<Record<string, string>>;
  readonly checkpoint?: boolean;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export function seedLoreDb(dbPath: string, options: SeedLoreOptions): void {
  const branch = options.branch ?? 'main';
  const loreDb = openDb(dbPath);
  try {
    loreDb.prepare("INSERT INTO baseline_generations(branch, generation) VALUES(?, 1)").run(branch);
    loreDb.prepare(`INSERT INTO index_runs(mode, root_dir, branch, layer, generation, started_at, status, config_json)
      VALUES('full', ?, ?, 'baseline', 1, 1, 'completed', '{}')`).run(options.rootDir, branch);

    const fileIds = new Map<string, number>();
    const symbolIds = new Map<string, number>();
    for (const file of options.files) {
      const digest = file.digest ?? sha256(file.content ?? file.path);
      const sizeBytes = file.sizeBytes ?? (file.content?.length ?? 20);
      const fileId = Number(loreDb.prepare(`INSERT INTO files(path, branch, layer, generation, language, size_bytes, last_hash, source, indexed_at)
        VALUES(?, ?, 'baseline', 1, ?, ?, ?, 'scip', 1)`)
        .run(join(options.rootDir, file.path), branch, file.language ?? 'typescript', sizeBytes, digest).lastInsertRowid);
      fileIds.set(file.path, fileId);
      for (const symbol of file.symbols ?? []) {
        const symbolId = Number(loreDb.prepare(`INSERT INTO symbols(file_id, name, kind, start_line, end_line, layer, generation)
          VALUES(?, ?, ?, ?, ?, 'baseline', 1)`)
          .run(fileId, symbol.name, symbol.kind, symbol.startLine, symbol.endLine).lastInsertRowid);
        symbolIds.set(`${file.path}::${symbol.name}`, symbolId);
      }
    }
    for (const call of options.calls ?? []) {
      const fileId = fileIds.get(call.fromFile);
      const callerId = symbolIds.get(`${call.fromFile}::${call.caller}`);
      const calleeId = symbolIds.get(`${call.toFile}::${call.callee}`);
      if (fileId === undefined || callerId === undefined || calleeId === undefined) {
        throw new Error(`Invalid Lore seed call: ${call.fromFile}::${call.caller} -> ${call.toFile}::${call.callee}`);
      }
      loreDb.prepare(`INSERT INTO symbol_refs(file_id, caller_id, callee_name, callee_id, call_line, resolution_method, layer, generation)
        VALUES(?, ?, ?, ?, ?, 'scip_definition', 'baseline', 1)`).run(fileId, callerId, call.callee, calleeId, call.line);
    }
    for (const [key, value] of Object.entries(options.meta ?? {})) {
      setLoreMeta(loreDb, key, value);
    }
    if (options.checkpoint) {
      loreDb.pragma('wal_checkpoint(TRUNCATE)');
      loreDb.pragma('journal_mode = DELETE');
    }
  } finally {
    loreDb.close();
  }
}
