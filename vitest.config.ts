import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['tests/helpers/memory-pipeline-sqlite.ts', 'tests/helpers/source-policy-bootstrap.ts'],
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text', 'lcov'],
      exclude: [],
      // Global and per-module coverage floors for AAMF.
      thresholds: {
        lines: 90,
        branches: 76,
        functions: 90,
        statements: 89,
        'src/index.ts': {
          lines: 95,
          branches: 80,
          functions: 85,
          statements: 94,
        },
        'src/spec/**/*.ts': {
          lines: 95,
          branches: 90,
          functions: 95,
          statements: 95,
        },
        'src/workspace/**/*.ts': {
          lines: 88,
          branches: 72,
          functions: 90,
          statements: 85,
        },
        'src/analysis/**/*.ts': {
          lines: 92,
          branches: 65,
          functions: 88,
          statements: 90,
        },
        'src/verification/**/*.ts': {
          lines: 94,
          branches: 80,
          functions: 94,
          statements: 90,
        },
        'src/agents/**/*.ts': {
          lines: 92,
          branches: 78,
          functions: 90,
          statements: 90,
        },
        'src/languages/**/*.ts': {
          lines: 85,
          branches: 70,
          functions: 90,
          statements: 83,
        },
        'src/observability/**/*.ts': {
          lines: 95,
          branches: 80,
          functions: 95,
          statements: 95,
        },
        'src/pipeline/**/*.ts': {
          lines: 88,
          branches: 68,
          functions: 82,
          statements: 86,
        },
        'src/policy/**/*.ts': {
          lines: 90,
          branches: 80,
          functions: 90,
          statements: 88,
        },
      },
    },
  },
});
