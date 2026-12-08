import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      exclude: [],
      // Thresholds apply globally (not per-file)
      // Raised after comprehensive step-level unit tests for flow DSL:
      // wave-barrier mode, command recovery, runtime FlowRunner integration,
      // scaffold verification, error paths, and phase cursor helpers.
      thresholds: {
        lines: 90,
        branches: 76,
        functions: 90,
        statements: 89,
        'src/core/**/*.ts': {
          lines: 90,
          branches: 76,
          functions: 88,
          statements: 89,
        },
        'src/flow/**/*.ts': {
          lines: 88,
          branches: 72,
          functions: 90,
          statements: 86,
        },
        'src/core/agent-launcher.ts': {
          lines: 92,
          branches: 78,
          functions: 90,
          statements: 90,
        },
        'src/core/checkpoint.ts': {
          lines: 90,
          branches: 78,
          functions: 86,
          statements: 88,
        },
        'src/flow/steps/kb-{indexing,fingerprint}.ts': {
          lines: 88,
          branches: 71,
          functions: 82,
          statements: 86,
        },
        'src/flow/steps/migration.ts': {
          lines: 82,
          branches: 65,
          functions: 90,
          statements: 80,
        },
        'src/flow/steps/phase4-sync-epoch.ts': {
          lines: 92,
          branches: 78,
          functions: 92,
          statements: 90,
        },
        'src/core/oracle.ts': {
          lines: 95,
          branches: 77,
          functions: 96,
          statements: 95,
        },
        'src/core/output-artifact-tracker.ts': {
          lines: 94,
          branches: 80,
          functions: 93,
          statements: 92,
        },
        'src/core/task-projector.ts': {
          lines: 95,
          branches: 77,
          functions: 94,
          statements: 92,
        },
      },
    },
  },
});
