import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ConfigurationError, generateConfigJsonSchema, load, parseConfig, runIdentityDigest } from '../../src/config.ts';

describe('config schema', () => {
  it('parses minimal config with clean defaults', () => {
    const spec = parseConfig({
      name: 'demo',
      source: { path: './src', languages: 'python' },
      target: { path: './out', language: 'typescript' },
    }, '/workspace');

    expect(spec.source.languages).toEqual(['python']);
    expect(spec.target.language).toBe('typescript');
    expect(spec.checks.review).toBe('unit');
    expect(spec.checks.lint).toBe('advisory');
    expect(spec.checks.autoFormat).toBe(true);
    expect(spec.dependencies).toBe('allow-all');
    expect(spec.planning).toEqual({ maxUnitFiles: 100, maxUnitLines: 25_000 });
    expect(spec.budgets.maxRepairAttempts).toBe(3);
    expect(spec.budgets.onExhausted).toBe('pause');
    expect(spec.agents.runtime).toBe('antigravity');
    expect(spec.agents.schemaRetries).toBe(2);
  });

  it('accepts and strips optional top-level $schema', () => {
    const spec = parseConfig({
      $schema: 'https://example.invalid/raa/migration.config.schema.json',
      name: 'demo',
      source: { path: './src', languages: 'python' },
      target: { path: './out', language: 'typescript' },
    }, '/workspace');

    expect('$schema' in spec).toBe(false);
    expect(spec.name).toBe('demo');
  });

  it('accepts string, scoped object, or false opt-out for commands', () => {
    const spec = parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['c'] },
      target: {
        path: './out',
        language: 'rust',
        commands: {
          build: { workspace: 'cargo build --workspace', unit: 'cargo build -p {unit}' },
          test: 'cargo test',
          lint: false,
          format: { fix: 'cargo fmt --all', check: 'cargo fmt --all --check' },
        },
      },
    }, '/workspace');

    expect(spec.target.commands.build).toEqual({ workspace: 'cargo build --workspace', unit: 'cargo build -p {unit}' });
    expect(spec.target.commands.test).toEqual({ workspace: 'cargo test', unit: undefined });
    expect(spec.target.commands.lint).toBe(false);
    expect(spec.target.commands.format).toEqual({ fix: 'cargo fmt --all', check: 'cargo fmt --all --check' });
  });

  it('keeps run identity stable when guidance, commands, budgets, or models change', () => {
    const first = parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['c'] },
      target: { path: './out', language: 'rust' },
      guidance: ['First guidance'],
      budgets: { maxRepairAttempts: 2 },
    }, '/workspace');

    const second = parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['c'] },
      target: { path: './out', language: 'rust', commands: { lint: false } },
      guidance: ['Updated guidance', 'Extra note'],
      budgets: { maxRepairAttempts: 5, onExhausted: 'continue' },
      agents: { concurrency: 8, models: { worker: { model: 'custom-model' } } },
    }, '/workspace');

    expect(runIdentityDigest(first)).toBe(runIdentityDigest(second));
  });

  it('validates all four dependencies policy forms and rejects ambiguous or legacy policy blocks', () => {
    const base = {
      name: 'demo',
      source: { path: './src', languages: ['c'] },
      target: { path: './out', language: 'rust' },
    };

    expect(parseConfig({ ...base }, '/workspace').dependencies).toBe('allow-all');
    expect(parseConfig({ ...base, dependencies: 'allow-all' }, '/workspace').dependencies).toBe('allow-all');
    expect(parseConfig({ ...base, dependencies: 'none' }, '/workspace').dependencies).toBe('none');
    expect(parseConfig({ ...base, dependencies: { allow: ['tokio', 'serde', 'tokio'] } }, '/workspace').dependencies).toEqual({
      allow: ['serde', 'tokio'],
    });
    expect(parseConfig({ ...base, dependencies: { deny: ['openssl', 'openssl', 'curl'] } }, '/workspace').dependencies).toEqual({
      deny: ['curl', 'openssl'],
    });

    const invalidCases: Record<string, unknown>[] = [
      { ...base, dependencies: { allow: ['serde'], deny: ['openssl'] } },
      { ...base, dependencies: { allow: [] } },
      { ...base, dependencies: { deny: [] } },
      { ...base, dependencies: {} },
      { ...base, policy: { allowExternalDependencies: false } },
    ];
    for (const input of invalidCases) {
      expect(() => parseConfig(input, '/workspace')).toThrow(ConfigurationError);
    }
  });

  it('supports shorthand string model routes alongside object routes and Copilot long_context', () => {
    const spec = parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: { path: './out', language: 'rust' },
      agents: {
        runtime: 'copilot',
        models: {
          default: 'claude-sonnet-4-6',
          planner: { model: 'gpt-5', effort: 'high', context: 'long_context' },
          worker: 'claude-sonnet-4-6',
          reviewer: { context: null },
          escalate: { model: 'gpt-5', effort: 'max', context: 'long_context', onAttempt: 2 },
        },
      },
    }, '/workspace');

    expect(spec.agents.models.default).toEqual({ model: 'claude-sonnet-4-6' });
    expect(spec.agents.models.planner).toEqual({ model: 'gpt-5', effort: 'high', context: 'long_context' });
    expect(spec.agents.models.worker).toEqual({ model: 'claude-sonnet-4-6' });
    expect(spec.agents.models.reviewer).toEqual({ context: null });
    expect(spec.agents.models.escalate).toEqual({ model: 'gpt-5', effort: 'max', context: 'long_context', onAttempt: 2 });
    expect(parseConfig(spec, '/workspace')).toEqual(spec);

    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: { path: './out', language: 'rust' },
      agents: { models: { default: '   ' } },
    }, '/workspace')).toThrow(ConfigurationError);
  });

  it('configures unit sizing under planning and rejects maxUnitFiles/maxUnitLines under budgets', () => {
    const spec = parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: { path: './out', language: 'rust' },
      planning: { maxUnitFiles: 40, maxUnitLines: 12_000 },
    }, '/workspace');
    expect(spec.planning).toEqual({ maxUnitFiles: 40, maxUnitLines: 12_000 });

    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: { path: './out', language: 'rust' },
      budgets: { maxUnitFiles: 40 },
    }, '/workspace')).toThrow(ConfigurationError);

    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: { path: './out', language: 'rust' },
      budgets: { maxUnitLines: 12_000 },
    }, '/workspace')).toThrow(ConfigurationError);
  });

  it('rejects checks.lint hard when target.commands.lint is false', () => {
    let caught: unknown;
    try {
      parseConfig({
        name: 'demo',
        source: { path: './src', languages: ['c'] },
        target: { path: './out', language: 'rust', commands: { lint: false } },
        checks: { lint: 'hard' },
      }, '/workspace');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigurationError);
    expect((caught as ConfigurationError).issues).toEqual([
      expect.objectContaining({ path: ['checks', 'lint'] }),
    ]);

    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['c'] },
      target: { path: './out', language: 'rust', commands: { lint: false } },
      checks: { lint: 'off' },
    }, '/workspace')).not.toThrow();
  });

  it('loads a migration config file from disk and resolves relative paths against its directory', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'raa-config-load-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const configPath = join(dir, 'migration.config.json');
    writeFileSync(configPath, JSON.stringify({
      name: 'sample',
      stateDir: './state',
      source: { path: './source', languages: ['typescript'] },
      target: { path: './target', language: 'rust' },
    }), 'utf8');
    const loaded = load(configPath);
    expect(loaded.name).toBe('sample');
    expect(loaded.source.path).toBe(join(dir, 'source'));
    expect(loaded.target.path).toBe(join(dir, 'target'));
    expect(loaded.stateDir).toBe(join(dir, 'state'));
  });

  it('supports relative parent oracle.readablePaths and parseConfig(spec) round-trips', () => {
    const first = parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: {
        path: './out',
        language: 'rust',
        oracle: {
          command: 'run-oracle',
          readablePaths: ['../fixtures/oracle-data'],
        },
      },
    }, '/workspace/project');

    expect(first.target.oracle?.readablePaths).toEqual(['/workspace/fixtures/oracle-data']);
    expect(first.target.oracle?.confinement).toBe('confined');
    expect(first.target.git).toEqual({ autoInit: true });
    const roundTripped = parseConfig(first, '/workspace/project');
    expect(roundTripped).toEqual(first);
  });

  it('supports oracle network loopback and confinement modes and Copilot long_context model routing', () => {
    const parseOracle = (oracle: Record<string, unknown>) => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: { path: './out', language: 'rust', oracle: { command: 'run-oracle', ...oracle } },
    }, '/workspace');

    expect(parseOracle({ network: 'loopback' }).target.oracle).toMatchObject({
      network: 'loopback',
      confinement: 'confined',
    });
    expect(parseOracle({ confinement: 'none' }).target.oracle?.confinement).toBe('none');

    const withLongContext = parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: { path: './out', language: 'rust' },
      agents: {
        runtime: 'copilot',
        models: {
          default: { model: 'gpt-5', context: 'long_context' },
          reviewer: { context: null },
        },
      },
    }, '/workspace');
    expect(withLongContext.agents.models.default?.context).toBe('long_context');
    expect(withLongContext.agents.models.reviewer?.context).toBeNull();
  });

  it('rejects removed config knobs', () => {
    const invalidConfigs: Record<string, unknown>[] = [
      {
        name: 'demo',
        source: { path: './src', languages: ['python'] },
        target: { path: './out', language: 'rust', oracle: { command: 'run-oracle', assetsPath: './oracle' } },
      },
      {
        name: 'demo',
        source: { path: './src', languages: ['python'] },
        target: {
          path: './out',
          language: 'rust',
          oracle: { command: 'run-oracle', loopbackListeners: [{ name: 'api' }] },
        },
      },
      {
        name: 'demo',
        source: { path: './src', languages: ['python'] },
        target: { path: './out', language: 'rust', git: { authorName: 'Custom Bot' } },
      },
      {
        name: 'demo',
        source: { path: './src', languages: ['python'] },
        target: { path: './out', language: 'rust', git: { authorEmail: 'bot@example.invalid' } },
      },
      {
        name: 'demo',
        source: { path: './src', languages: ['python'] },
        target: { path: './out', language: 'rust' },
        agents: { costOverrides: { sonnet: { input: 3, output: 15 } } },
      },
      {
        name: 'demo',
        source: { path: './src', languages: ['python'] },
        target: { path: './out', language: 'rust' },
        languages: { ocaml: { extensions: ['.ml'], scipCommand: 'scip-ocaml' } },
      },
    ];
    for (const input of invalidConfigs) {
      expect(() => parseConfig(input, '/workspace')).toThrow(ConfigurationError);
    }
  });

  it('rejects removed target.oracle.differentialCommand', () => {
    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: {
        path: './out',
        language: 'rust',
        oracle: {
          command: 'run-oracle',
          differentialCommand: 'run-diff',
        },
      },
    }, '/workspace/project')).toThrow();
  });

  it('rejects removed source.branch and source.indexers keys while supporting source.indexing settings', () => {
    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['typescript'], branch: 'main' },
      target: { path: './out', language: 'javascript' },
    }, '/workspace')).toThrow(ConfigurationError);

    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['typescript'], indexers: { typescript: { cwd: 'sub' } } },
      target: { path: './out', language: 'javascript' },
    }, '/workspace')).toThrow(ConfigurationError);

    const withIndexing = parseConfig({
      name: 'demo',
      source: {
        path: './src',
        languages: ['typescript'],
        indexing: {
          exclude: ['build', 'out/tmp'],
          indexers: { typescript: { cwd: 'sub' } },
        },
      },
      target: { path: './out', language: 'javascript' },
    }, '/workspace');
    expect(withIndexing.source.indexing.exclude).toEqual(['**/build', '**/build/**', 'out/tmp', 'out/tmp/**']);
    expect(withIndexing.source.indexing.indexers.typescript?.cwd).toBe('sub');
  });

  it('validates target.oracle.services and requires loopback networking when confined', () => {
    const spec = parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['scala'] },
      target: {
        path: './out',
        language: 'rust',
        oracle: {
          command: 'run-oracle',
          network: 'loopback',
          services: [
            { name: 'hdfs', command: 'node services.ts hdfs', readyTimeoutMs: 60000, matchFilters: ['hdfs', 'hdfs-*'] },
            { name: 's3', command: 'node services.ts s3' },
          ],
        },
      },
    }, '/workspace');
    expect(spec.target.oracle?.services).toEqual([
      { name: 'hdfs', command: 'node services.ts hdfs', readyTimeoutMs: 60000, matchFilters: ['hdfs', 'hdfs-*'] },
      { name: 's3', command: 'node services.ts s3' },
    ]);

    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['scala'] },
      target: {
        path: './out',
        language: 'rust',
        oracle: {
          command: 'run-oracle',
          services: [{ name: 'hdfs', command: 'node services.ts hdfs' }],
        },
      },
    }, '/workspace')).toThrow(ConfigurationError);

    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['scala'] },
      target: {
        path: './out',
        language: 'rust',
        oracle: {
          command: 'run-oracle',
          network: 'loopback',
          services: [
            { name: 'hdfs', command: 'node services.ts hdfs' },
            { name: 'hdfs', command: 'node services.ts s3' },
          ],
        },
      },
    }, '/workspace')).toThrow(ConfigurationError);
  });

  it('resolves and deduplicates target.oracle.readablePaths while rejecting overlap with stateDir', () => {
    const spec = parseConfig({
      name: 'demo',
      stateDir: './state',
      source: { path: './src', languages: ['scala'] },
      target: {
        path: './out',
        language: 'rust',
        oracle: {
          command: 'run-oracle',
          readablePaths: ['../shared-deps', '../shared-deps', './fixtures'],
        },
      },
    }, '/workspace/project');
    expect(spec.target.oracle?.readablePaths).toEqual([
      '/workspace/shared-deps',
      '/workspace/project/fixtures',
    ]);

    for (const overlapping of ['./state', './state/nested', '.']) {
      expect(() => parseConfig({
        name: 'demo',
        stateDir: './state',
        source: { path: './src', languages: ['scala'] },
        target: {
          path: './out',
          language: 'rust',
          oracle: {
            command: 'run-oracle',
            readablePaths: [overlapping],
          },
        },
      }, '/workspace/project')).toThrow(ConfigurationError);
    }
  });

  it('supports globs in reference and deliverable source.assets while requiring unique targetPath', () => {
    const spec = parseConfig({
      name: 'demo',
      source: {
        path: './src',
        languages: ['c'],
        assets: [
          { path: 'catalog/pg_*.dat', role: 'reference' },
          { path: 'stopwords/**/*.stop' },
          { path: 'schema.sql', targetPath: 'db/schema.sql', role: 'deliverable' },
          { path: 'conf/postgresql.conf.sample', targetPath: 'assets/conf/postgresql.conf.sample' },
          { path: 'conf/pg_*.conf.sample', targetPath: 'assets/conf' },
        ],
      },
      target: { path: './out', language: 'rust' },
    }, '/workspace');

    expect(spec.source.assets).toEqual([
      { path: 'catalog/pg_*.dat', role: 'reference' },
      { path: 'stopwords/**/*.stop', role: 'reference' },
      { path: 'schema.sql', targetPath: 'db/schema.sql', role: 'deliverable' },
      { path: 'conf/postgresql.conf.sample', targetPath: 'assets/conf/postgresql.conf.sample', role: 'deliverable' },
      { path: 'conf/pg_*.conf.sample', targetPath: 'assets/conf', role: 'deliverable' },
    ]);

    expect(() => parseConfig({
      name: 'demo',
      source: {
        path: './src',
        languages: ['c'],
        assets: [{ path: 'schemas/*.sql', role: 'deliverable' }],
      },
      target: { path: './out', language: 'rust' },
    }, '/workspace')).toThrow(ConfigurationError);

    expect(() => parseConfig({
      name: 'demo',
      source: {
        path: './src',
        languages: ['c'],
        assets: [
          { path: 'a.sql', targetPath: 'assets/conf', role: 'deliverable' },
          { path: 'conf/*.sql', targetPath: 'assets/conf', role: 'deliverable' },
        ],
      },
      target: { path: './out', language: 'rust' },
    }, '/workspace')).toThrow(ConfigurationError);
  });

  it('rejects removed replay runtime and replayDir fields', () => {
    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['typescript'] },
      target: { path: './out', language: 'javascript' },
      agents: { runtime: 'replay' },
    }, '/workspace')).toThrow(ConfigurationError);

    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['typescript'] },
      target: { path: './out', language: 'javascript' },
      agents: { runtime: 'antigravity', replayDir: './replay' },
    }, '/workspace')).toThrow(ConfigurationError);
  });

  it('generates a documented JSON Schema without removed keys', () => {
    type SchemaObject = ReturnType<typeof generateConfigJsonSchema>;
    const asSchema = (value: SchemaObject | boolean | undefined): SchemaObject => {
      if (typeof value !== 'object' || value === null) {
        throw new Error('Expected JSON Schema object');
      }
      return value;
    };

    const jsonSchema = generateConfigJsonSchema();
    expect(jsonSchema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(jsonSchema.title).toBe('RAA Migration Configuration');
    expect(typeof jsonSchema.description).toBe('string');
    expect(jsonSchema.type).toBe('object');
    expect(jsonSchema.additionalProperties).toBe(false);
    expect(jsonSchema.required).toEqual(['name', 'source', 'target']);

    const properties = jsonSchema.properties ?? {};
    const expectedTopLevel = [
      '$schema',
      'name',
      'stateDir',
      'source',
      'target',
      'guidance',
      'dependencies',
      'checks',
      'planning',
      'budgets',
      'agents',
      'languages',
    ];
    expect(Object.keys(properties)).toEqual(expectedTopLevel);
    for (const key of expectedTopLevel) {
      const description = asSchema(properties[key]).description;
      expect(typeof description).toBe('string');
      expect(String(description).length).toBeGreaterThan(0);
    }

    const agentsProps = asSchema(properties.agents).properties ?? {};
    const modelsProps = asSchema(agentsProps.models).properties ?? {};
    const defaultVariants = asSchema(modelsProps.default).anyOf ?? [];
    expect(defaultVariants).toHaveLength(2);
    const routeProps = asSchema(defaultVariants[1]).properties ?? {};
    const contextDesc = asSchema(routeProps.context).description;
    expect(contextDesc).toEqual(expect.stringContaining('Copilot'));
    expect(contextDesc).toEqual(expect.stringContaining('long_context'));

    const envPattern = asSchema(asSchema(agentsProps.env).propertyNames).pattern;
    expect(typeof envPattern).toBe('string');
    expect(new RegExp(String(envPattern)).test('http_proxy')).toBe(true);
    expect(new RegExp(String(envPattern)).test('API_KEY')).toBe(true);

    const languageSchema = asSchema(asSchema(properties.languages).additionalProperties);
    const cacheEnvPattern = asSchema(asSchema(languageSchema.properties?.cacheEnv).propertyNames).pattern;
    expect(typeof cacheEnvPattern).toBe('string');
    expect(new RegExp(String(cacheEnvPattern)).test('http_proxy')).toBe(true);

    expect(asSchema(properties.dependencies).anyOf ?? []).toHaveLength(3);

    const sourceProps = asSchema(properties.source).properties ?? {};
    expect(asSchema(sourceProps.languages).anyOf ?? []).toHaveLength(2);

    const serialized = JSON.stringify(jsonSchema);
    for (const removed of ['policy', 'replayDir', 'costOverrides', 'scipCommand', 'assetsPath', 'loopbackListeners']) {
      expect(serialized).not.toContain(`"${removed}"`);
    }
  });

  it('supports managed auto-oracle config with default language and rejects dir overlap with stateDir, source.path, or target.path', () => {
    const spec = parseConfig({
      name: 'demo',
      stateDir: './state',
      source: { path: './src', languages: ['c'] },
      target: {
        path: './out',
        language: 'rust',
        oracle: {
          dir: './oracle',
          auto: true,
          sourceBuild: 'make -j2',
        },
      },
    }, '/workspace/project');

    expect(spec.target.oracle).toEqual({
      dir: '/workspace/project/oracle',
      auto: true,
      language: 'typescript',
      sourceBuild: 'make -j2',
      confinement: 'confined',
    });
    expect(parseConfig(spec, '/workspace/project')).toEqual(spec);

    const certifyOnly = parseConfig({
      name: 'demo',
      stateDir: './state',
      source: { path: './src', languages: ['python'] },
      target: {
        path: './out',
        language: 'go',
        oracle: {
          dir: './oracle',
          auto: 'certify-only',
          language: 'python',
        },
      },
    }, '/workspace/project');
    expect(certifyOnly.target.oracle).toMatchObject({
      auto: 'certify-only',
      language: 'python',
    });

    for (const badDir of ['./state', './state/oracle', './src', './src/oracle', './out', './out/oracle', '.']) {
      expect(() => parseConfig({
        name: 'demo',
        stateDir: './state',
        source: { path: './src', languages: ['python'] },
        target: {
          path: './out',
          language: 'rust',
          oracle: { dir: badDir, auto: true },
        },
      }, '/workspace/project')).toThrow(ConfigurationError);
    }
  });

  it('keeps checked-in config.schema.json in sync with generateConfigJsonSchema()', () => {
    const onDisk = readFileSync(new URL('../../config.schema.json', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    expect(onDisk).toBe(`${JSON.stringify(generateConfigJsonSchema(), null, 2)}\n`);
  });
});
