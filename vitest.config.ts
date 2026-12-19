import { defineConfig } from 'vitest/config';

const minimum = { lines: 90, branches: 76, functions: 90, statements: 89 };
const slow = ['tests/**/*.slow.test.ts'];

export default defineConfig({
  test: {
    // Runs once for both projects: the page embeds the bundled browser client.
    globalSetup: ['tests/client-bundle.setup.ts'],
    fileParallelism: true,
    projects: [
      {
        // Independent native SQLite connections contend in worker threads.
        // Forks also keep per-file fs mocks and ledger handles isolated.
        test: {
          name: 'fast', pool: 'forks', isolate: true,
          include: ['tests/**/*.test.ts'], exclude: slow,
        },
      },
      {
        // OS signals, native indexers and process-level state need separate processes.
        test: { name: 'slow', pool: 'forks', isolate: true, include: slow, testTimeout: 15_000 },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // The browser client and its generated bundle run outside the Node coverage process.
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
