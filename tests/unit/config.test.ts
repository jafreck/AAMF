import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ConfigurationError,
  isAutoOracle,
  isManualOracle,
  load,
  parseConfig,
  resolveOracleDir,
  runIdentityDigest,
} from '../../src/config.ts';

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

  it('loads shipped example migration configs cleanly', () => {
    const weekday = load(resolve('examples/weekday/migration.config.json'));
    expect(weekday.name).toBe('weekday');
    const celeborn = load(resolve('examples/celeborn-worker/migration.config.json'));
    expect(celeborn.name).toBe('celeborn-worker-rs');
    expect(celeborn.target.language).toBe('rust');
  });

  it('supports relative parent oracle.assetsPath and parseConfig(spec) round-trips', () => {
    const first = parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: {
        path: './out',
        language: 'rust',
        oracle: {
          command: 'run-oracle',
          assetsPath: '../fixtures/oracle-data',
        },
      },
    }, '/workspace/project');

    expect(isManualOracle(first.target.oracle)).toBe(true);
    if (isManualOracle(first.target.oracle)) {
      expect(first.target.oracle.assetsPath).toBe('/workspace/fixtures/oracle-data');
    }
    expect(first.target.oracle?.confinement).toBe('confined');
    const roundTripped = parseConfig(first, '/workspace/project');
    expect(roundTripped).toEqual(first);
  });

  it('supports oracle network loopback and confinement modes while rejecting invalid combinations', () => {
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

    for (const invalid of [
      { network: 'loopback', loopbackListeners: [{ name: 'api' }] },
      { confinement: 'none', loopbackListeners: [{ name: 'api' }] },
    ]) {
      let caught: unknown;
      try {
        parseOracle(invalid);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigurationError);
      expect((caught as ConfigurationError).issues).toContainEqual(
        expect.objectContaining({ path: ['target', 'oracle', 'loopbackListeners'] }),
      );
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

  it('rejects removed source.branch key while supporting per-indexer cwd overrides', () => {
    expect(() => parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['typescript'], branch: 'main' },
      target: { path: './out', language: 'javascript' },
    }, '/workspace')).toThrow(ConfigurationError);

    const withCwd = parseConfig({
      name: 'demo',
      source: {
        path: './src',
        languages: ['typescript'],
        indexers: { typescript: { cwd: 'sub' } },
      },
      target: { path: './out', language: 'javascript' },
    }, '/workspace');
    expect(withCwd.source.indexers.typescript?.cwd).toBe('sub');
  });

  it('parses target.oracle mode auto with defaults, explicit dir, and budget bounds', () => {
    const minimal = parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: { path: './out', language: 'rust', oracle: { mode: 'auto' } },
    }, '/workspace');
    expect(isAutoOracle(minimal.target.oracle)).toBe(true);
    expect(resolveOracleDir(minimal)).toBe('/workspace/.raa/oracle');
    if (isAutoOracle(minimal.target.oracle)) {
      expect(minimal.target.oracle).toMatchObject({
        mode: 'auto',
        archetype: 'auto',
        confinement: 'confined',
        certification: 'required',
        guidance: [],
        review: true,
        certifyOnStale: true,
        maxSpineAttempts: 3,
        maxGroupAttempts: 2,
        maxReviewRounds: 2,
      });
    }

    const managed = parseConfig({
      name: 'demo',
      source: { path: './src', languages: ['python'] },
      target: {
        path: './out',
        language: 'rust',
        oracle: {
          mode: 'auto',
          dir: './oracle',
          archetype: 'service',
          confinement: 'none',
          certification: 'best-effort',
          guidance: 'Check error codes only',
          maxSpineAttempts: 4,
          maxGroupAttempts: 3,
          maxReviewRounds: 1,
        },
      },
    }, '/workspace');
    expect(resolveOracleDir(managed)).toBe('/workspace/oracle');
    expect(parseConfig(managed, '/workspace')).toEqual(managed);
  });
});
