import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ConfigurationError, load, parseConfig, runIdentityDigest } from '../../src/config.ts';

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
    expect(spec.budgets.maxRepairAttempts).toBe(3);
    expect(spec.budgets.onExhausted).toBe('pause');
    expect(spec.agents.runtime).toBe('antigravity');
    expect(spec.agents.schemaRetries).toBe(2);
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

  it('rejects conflicting allowed and prohibited dependencies', () => {
    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['c'] },
      target: { path: './out', language: 'rust' },
      policy: { allowedDependencies: ['serde'], prohibitedDependencies: ['serde'] },
    }, '/workspace')).toThrow(ConfigurationError);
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
});
