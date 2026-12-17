import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, vi } from 'vitest';
import { isMemoryPath, workspaceFs } from './memory-workspace-fs.js';

const stores = new Map<string, { uri: string; anchor: DatabaseSync }>();

vi.mock(import('node:sqlite'), async (importOriginal) => {
  const sqlite = await importOriginal();
  const RoutedDatabase = new Proxy(sqlite.DatabaseSync, {
    construct(NativeDatabase, args: ConstructorParameters<typeof DatabaseSync>) {
      const [path, options] = args;
      if (typeof path !== 'string' || basename(path) !== 'run.db' || !isMemoryPath(path)) {
        return new NativeDatabase(...args);
      }

      const key = resolve(path);
      if (!workspaceFs.existsSync(key)) {
        if (options?.readOnly) throw new Error(`Cannot open missing in-memory run ledger at ${key}`);
        stores.get(key)?.anchor.close();
        stores.delete(key);
        // Keep the database alive between runtime sessions without sharing their connections.
        const uri = `file:aamf-${randomUUID()}?mode=memory&cache=shared`;
        const anchor = new NativeDatabase(uri);
        try {
          // A zero-byte file is reserved for an uninitialized ledger by disk readers.
          workspaceFs.writeFileSync(key, 'virtual SQLite ledger\n', { flag: 'wx' });
          stores.set(key, { uri, anchor });
        } catch (error) {
          anchor.close();
          throw error;
        }
      }

      const store = stores.get(key);
      if (!store) throw new Error(`Missing SQLite store for virtual run ledger at ${key}`);
      const db = options ? new NativeDatabase(store.uri, options) : new NativeDatabase(store.uri);
      try {
        db.exec('PRAGMA temp_store = MEMORY');
        // SQLite's shared memory URI does not enforce the read-only open flag.
        if (options?.readOnly) db.exec('PRAGMA query_only = ON');
      } catch (error) {
        db.close();
        throw error;
      }
      return db;
    },
  });
  return { ...sqlite, DatabaseSync: RoutedDatabase };
});

afterAll(() => {
  for (const { anchor } of stores.values()) anchor.close();
  stores.clear();
});
