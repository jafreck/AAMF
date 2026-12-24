import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

process.env.NODE_COMPILE_CACHE ??= resolve('.cache/node-compile-cache');
mkdirSync(process.env.NODE_COMPILE_CACHE, { recursive: true });
const minimum = { lines: 90, branches: 76, functions: 90, statements: 89 };
const slow = ['tests/**/*.slow.test.ts'];

export default defineConfig({
  test: {
    globalSetup: ['tests/sql-bundle.setup.ts', 'tests/client-bundle.setup.ts'],
    fileParallelism: true,
    projects: [
      {
        // Independent native SQLite connections contend in worker threads.
        // Forks also keep per-file fs mocks and ledger handles isolated.
        test: {
          name: 'fast', pool: 'forks', isolate: true,
          include: ['tests/**/*.test.ts'], exclude: [...slow, 'tests/qualification/testbed/sample/**'],
        },
      },
      {
        // OS signals, native indexers and process-level state need separate processes.
        test: {
          name: 'slow', pool: 'forks', isolate: true, include: slow,
          fileParallelism: process.platform !== 'win32',
          testTimeout: process.platform === 'win32' ? 60_000 : 15_000,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/observability/client/**', 'src/observability/client.generated.ts'],
      thresholds: {
        ...minimum,
        'src/agents/**': minimum,
        'src/knowledge/**': minimum,
        'src/languages/**': minimum,
        'src/state/**': minimum,
        'src/migration/**': minimum,
        'src/workspace/**': minimum,
        'src/verification/**': minimum,
      },
    },
  },
});
