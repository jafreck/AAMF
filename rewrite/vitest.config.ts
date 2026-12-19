import { defineConfig } from 'vitest/config';

const minimum = { lines: 90, branches: 76, functions: 90, statements: 89 };

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // The embedded client runs in the browser, outside the Node coverage process.
      exclude: ['src/observability/dashboard.ts'],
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
