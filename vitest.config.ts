import { defineConfig } from 'vitest/config';

const minimum = { lines: 90, branches: 76, functions: 90, statements: 89 };

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/client-bundle.setup.ts'],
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
