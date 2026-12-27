import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

process.env.NODE_COMPILE_CACHE ??= resolve('.cache/node-compile-cache');
mkdirSync(process.env.NODE_COMPILE_CACHE, { recursive: true });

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
          testTimeout: 120_000,
        },
      },
      {
        test: {
          name: 'system',
          pool: 'forks',
          isolate: true,
          include: ['tests/system/**/*.test.ts'],
          testTimeout: process.platform === 'win32' ? 60_000 : 120_000,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts', 'src/observability/client.generated.ts', 'src/state/sql.generated.ts'],
      thresholds: {
        statements: 45,
        branches: 35,
        functions: 45,
        lines: 45,
      },
    },
  },
});
