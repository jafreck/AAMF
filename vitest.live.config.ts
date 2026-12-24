import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

process.env.NODE_COMPILE_CACHE ??= resolve('.cache/node-compile-cache');
mkdirSync(process.env.NODE_COMPILE_CACHE, { recursive: true });

export default defineConfig({
  test: {
    name: 'live-agent',
    globalSetup: ['tests/sql-bundle.setup.ts', 'tests/client-bundle.setup.ts'],
    include: ['tests/live-agent/**/*.live.test.ts'],
    pool: 'forks',
    isolate: true,
    fileParallelism: false,
    testTimeout: 120_000,
  },
});
