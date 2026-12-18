import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/observability/{visualizer-client,visualizer-browser}.test.ts'],
    env: { AAMF_BROWSER_COVERAGE: '1' },
    coverage: {
      provider: 'v8',
      include: ['visualizer/src/**/*.ts'],
      reportsDirectory: 'coverage/client/modules',
      reporter: ['text-summary', 'json', 'lcov'],
      reportOnFailure: true,
    },
  },
});
