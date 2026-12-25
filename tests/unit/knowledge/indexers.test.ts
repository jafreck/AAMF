import { expect, it } from 'vitest';
import { indexerConfiguration } from '../../../src/knowledge/indexers.ts';
import { schema } from '../../../src/spec.ts';

it('collects configured indexer arguments and environment', () => {
  const spec = schema.parse({
    projectName: 'indexed',
    source: {
      path: 'source',
      language: ['scala', 'java'],
      indexers: {
        scala: {
          command: 'scip-java-0.11.2',
          args: ['index', '--build-tool', 'sbt', '--output', '{output}'],
          cwd: 'worker',
          timeoutMs: 1_800_000,
          env: { SBT_MAVEN_PROFILES: 'aws,aliyun', A: '1' },
        },
        java: {
          args: ['index', '--build-tool', 'sbt', '--output', '{output}'],
          timeoutMs: 600_000,
        },
      },
    },
    target: { outputPath: 'target', language: 'rust' },
  });
  const configured = indexerConfiguration(spec);
  expect(configured.timeoutMs).toBe(1_800_000);
  expect(configured.effective.scala).toEqual({
    command: 'scip-java-0.11.2',
    args: ['index', '--build-tool', 'sbt', '--output', '{output}'],
    cwd: 'worker',
  });
  expect(configured.overrides.scala).toEqual({
    command: 'scip-java-0.11.2',
    args: ['index', '--build-tool', 'sbt', '--output', '{output}'],
    cwd: 'worker',
  });
  expect(configured.environment).toEqual({ SBT_MAVEN_PROFILES: 'aws,aliyun', A: '1' });
  expect(configured.overrides.java.command).toBe('scip-java');
  expect(configured.overrides.java.args).toEqual(['index', '--build-tool', 'sbt', '--output', '{output}']);
});

it('requires an output placeholder when indexer args are overridden', () => {
  const input = {
    projectName: 'indexed',
    source: {
      path: 'source',
      language: 'typescript',
      indexers: { typescript: { args: ['index'] } },
    },
    target: { outputPath: 'target', language: 'rust' },
  };
  expect(schema.safeParse(input).success).toBe(false);
});

it('rejects conflicting indexer environment values', () => {
  const spec = schema.parse({
    projectName: 'indexed',
    source: {
      path: 'source',
      language: ['typescript', 'javascript'],
      indexers: {
        typescript: { env: { SHARED: 'one' } },
        javascript: { env: { SHARED: 'two' } },
      },
    },
    target: { outputPath: 'target', language: 'rust' },
  });
  expect(() => indexerConfiguration(spec)).toThrow(/Conflicting indexer environment/);
});
