import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

process.env.NODE_COMPILE_CACHE ??= resolve('.cache/node-compile-cache');
mkdirSync(process.env.NODE_COMPILE_CACHE, { recursive: true });
const minimum = { lines: 90, branches: 76, functions: 90, statements: 89 };

export default defineConfig({
  test: {
    globalSetup: ['tests/sql-bundle.setup.ts', 'tests/client-bundle.setup.ts'],
    fileParallelism: true,
    projects: [
      {
        test: {
          name: 'unit',
          pool: 'forks',
          isolate: true,
          include: ['tests/unit/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'fake-integration',
          pool: 'forks',
          isolate: true,
          include: ['tests/fake-integration/**/*.test.ts'],
          exclude: [
            'tests/fake-integration/scenarios/testbed/sample/**',
            ...(process.platform === 'win32' ? ['tests/fake-integration/scenarios/testbed/**'] : []),
          ],
          testTimeout: 120_000,
        },
      },
      {
        test: {
          name: 'system',
          pool: 'forks',
          isolate: true,
          include: ['tests/system/**/*.test.ts'],
          testTimeout: process.platform === 'win32' ? 60_000 : 15_000,
        },
      },
      {
        test: {
          name: 'scale',
          pool: 'forks',
          isolate: true,
          include: ['tests/scale/**/*.test.ts'],
          testTimeout: 30_000,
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
