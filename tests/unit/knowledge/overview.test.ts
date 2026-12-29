import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { indexerConfiguration } from '../../../src/knowledge/indexers.ts';

describe('indexer configuration', () => {
  it('passes per-indexer env, cwd, and inferTsconfig and deduplicates identical multi-language overrides', () => {
    const envAndCwdSpec = parseConfig({
      name: 'idx-env',
      source: {
        path: 'source',
        languages: ['typescript'],
        indexers: {
          typescript: {
            cwd: 'packages/app',
            timeoutMs: 90_000,
            env: { NODE_OPTIONS: '--max-old-space-size=4096' },
          },
        },
      },
      target: { path: 'target', language: 'javascript' },
    }, '/tmp/idx-unit');
    const envAndCwd = indexerConfiguration(envAndCwdSpec);
    expect(envAndCwd.timeoutMs).toBe(90_000);
    expect(envAndCwd.overrides).toEqual([
      {
        id: 'raa:typescript',
        languages: ['typescript'],
        command: 'scip-typescript',
        args: ['index', '--output', '{output}'],
        inferTsconfig: true,
        cwd: 'packages/app',
        env: { NODE_OPTIONS: '--max-old-space-size=4096' },
      },
    ]);

    const sharedJvmSpec = parseConfig({
      name: 'idx-jvm',
      source: {
        path: 'source',
        languages: ['scala', 'java'],
        indexers: {
          scala: { command: '/bin/sh', args: ['-c', 'echo ok', 'sh', '{output}'] },
          java: { command: '/bin/sh', args: ['-c', 'echo ok', 'sh', '{output}'] },
        },
      },
      target: { path: 'target', language: 'rust' },
    }, '/tmp/idx-unit');
    const sharedJvm = indexerConfiguration(sharedJvmSpec);
    expect(sharedJvm.overrides).toEqual([
      {
        id: 'raa:java+scala',
        languages: ['java', 'scala'],
        command: '/bin/sh',
        args: ['-c', 'echo ok', 'sh', '{output}'] ,
      },
    ]);
  });
});
