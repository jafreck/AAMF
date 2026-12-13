import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { loadConfig } from '../../src/config/loader.js';

describe('Config Loader', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-config-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const validConfig = {
    projectName: 'test-project',
    source: { path: './src', language: 'python' },
    target: { language: 'typescript', outputPath: './out' },
  };

  it('should load and parse a valid JSON config', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify(validConfig));

    const config = await loadConfig(configPath);
    expect(config.projectName).toBe('test-project');
    expect(config.source.language).toBe('python');
    expect(config.target.language).toBe('typescript');
    expect(config.pipeline.migration.qualityPolicy).toBe('strict');
    expect(typeof config.source.path).toBe('string');
    expect(typeof config.target.outputPath).toBe('string');
  });

  it('should throw for a missing config file with "not found"', async () => {
    const missing = join(tempDir, 'nonexistent.json');
    await expect(loadConfig(missing)).rejects.toThrow(/not found/i);
  });

  it('should throw for invalid JSON syntax with "invalid JSON"', async () => {
    const configPath = join(tempDir, 'bad.json');
    await writeFile(configPath, '{broken json');
    await expect(loadConfig(configPath)).rejects.toThrow(/invalid JSON/i);
  });

  it('should throw with descriptive error for Zod validation failure', async () => {
    const configPath = join(tempDir, 'invalid.json');
    // Missing projectName
    await writeFile(configPath, JSON.stringify({
      source: { path: './src', language: 'python' },
      target: { language: 'typescript', outputPath: './out' },
    }));
    await expect(loadConfig(configPath)).rejects.toThrow(/Invalid configuration/i);
  });

  it('should resolve relative paths relative to config file directory', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify(validConfig));

    const config = await loadConfig(configPath);
    expect(config.source.path).toBe(join(tempDir, 'src'));
    expect(config.target.outputPath).toBe(join(tempDir, 'out'));
  });

  it('should reject removed legacy top-level keys (options, models, agentBackend)', async () => {
    for (const legacyKey of ['options', 'models', 'agentBackend']) {
      const configPath = join(tempDir, `legacy-${legacyKey}.json`);
      await writeFile(configPath, JSON.stringify({
        ...validConfig,
        [legacyKey]: {},
      }));
      await expect(loadConfig(configPath)).rejects.toThrow(/Invalid configuration/i);
    }
  });

  it('should apply default values for a minimal config', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify(validConfig));

    const config = await loadConfig(configPath);
    expect(config.execution.maxParallelAgents).toBe(3);
    expect(config.execution.maxRetriesPerTask).toBe(3);
    expect(config.execution.commandInfraRetries).toBe(3);
    expect(config.execution.commandTimeout).toBe(300_000);
    expect(config.pipeline.migration.mode).toBe('sync-epoch');
    expect(config.pipeline.migration.epochs).toEqual({
      scheduler: 'staged',
      levelsPerSync: 2,
      testEveryNEpochs: 2,
      preferCompilationUnitClosure: true,
      respectCompilationUnitOrder: true,
      maxConvergenceIterations: 3,
    });
    expect(config.kb.constructionMode).toBe('architecture-only');
    expect(config.kb.indexTimeout).toBe(300_000);
    expect(config.pipeline.migration.minorRepass).toBe(false);
    expect(config.pipeline.migration.parityVerifierExecute).toBeUndefined();
    expect(config.pipeline.migration.testWriterScope).toBe('per-task');
    expect(config.pipeline.migration.qualityPolicy).toBe('strict');
    expect(config.agent.timeout).toBe(300_000);
    expect(config.agent.cliCommand).toBe('copilot');
  });

  it('should preserve epoch execution options while resolving paths', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify({
      ...validConfig,
      source: { path: './relative-src', language: 'python' },
      target: { language: 'typescript', outputPath: './relative-out' },
      pipeline: {
        migration: {
          mode: 'sync-epoch',
          epochs: {
            levelsPerSync: 1,
            testEveryNEpochs: 1,
            preferCompilationUnitClosure: false,
            maxConvergenceIterations: 6,
          },
        },
      },
    }));

    const config = await loadConfig(configPath);
    expect(config.source.path).toBe(join(tempDir, 'relative-src'));
    expect(config.target.outputPath).toBe(join(tempDir, 'relative-out'));
    expect(config.pipeline.migration.mode).toBe('sync-epoch');
    expect(config.pipeline.migration.epochs).toEqual({
      scheduler: 'staged',
      levelsPerSync: 1,
      testEveryNEpochs: 1,
      preferCompilationUnitClosure: false,
      respectCompilationUnitOrder: true,
      maxConvergenceIterations: 6,
    });
  });

  it('should parse an explicit qualityPolicy value', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify({
      ...validConfig,
      pipeline: { migration: { qualityPolicy: 'advisory' } },
    }));

    const config = await loadConfig(configPath);
    expect(config.pipeline.migration.qualityPolicy).toBe('advisory');
  });

  it('deeply freezes normalized configuration', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify(validConfig));
    const config = await loadConfig(configPath);

    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.source)).toBe(true);
    expect(Object.isFrozen(config.target)).toBe(true);
    expect(Object.isFrozen(config.target.git)).toBe(true);
    expect(Object.isFrozen(config.agent)).toBe(true);
    expect(Object.isFrozen(config.kb)).toBe(true);
    expect(Object.isFrozen(config.execution)).toBe(true);
    expect(Object.isFrozen(config.pipeline)).toBe(true);
  });

  it('loads and validates the checked-in tiny-python-project fixture config', async () => {
    const fixtureConfigPath = join(
      import.meta.dirname,
      '..',
      'fixtures',
      'tiny-python-project',
      'migration.config.json',
    );
    const config = await loadConfig(fixtureConfigPath);

    expect(config.projectName).toBe('tiny-calc-migration');
    expect(config.source.excludePatterns).toEqual(
      expect.arrayContaining(['.aamf/**', 'tmp/**', '__pycache__/**']),
    );
    expect(config.kb.execution.allowSubprocessExecution).toBe(true);
    expect(config.execution.tokenBudget).toBeGreaterThanOrEqual(2_000_000);
  });

  it('loads the CoreCLR fixture with checkout-relative scope and large epoch tasks', async () => {
    const fixtureDir = join(import.meta.dirname, '..', 'fixtures', 'coreclr-cpp-project');
    const config = await loadConfig(join(fixtureDir, 'migration.config.json'));

    expect(config.source.path).toBe(join(fixtureDir, 'runtime-src', 'runtime'));
    expect(config.source.language).toBe('cpp');
    expect(config.source.languages).toEqual(['cpp', 'c']);
    expect(config.source.includePatterns).toEqual(['src/coreclr/**/*.{c,cc,cpp,cxx,h,hh,hpp,hxx,inl}']);
    expect(config.source.entryPoints?.every(path => path.startsWith('src/coreclr/'))).toBe(true);
    expect(config.target.outputPath).toBe(join(fixtureDir, 'tmp', 'coreclr-rust-output'));
    expect(config.target.language).toBe('rust');
    expect(config.pipeline.maxLinesPerTask).toBe(5_000);
    expect(config.pipeline.migration.mode).toBe('sync-epoch');
    expect(config.pipeline.migration.epochs).toMatchObject({
      levelsPerSync: 2,
      testEveryNEpochs: 1,
      respectCompilationUnitOrder: true,
    });
    expect(config.pipeline.migration.testWriterScope).toBe('per-epoch-unit');
    expect(config.pipeline.interfaceContracts?.enabled).toBe(true);
    expect(config.kb.indexTimeout).toBe(14_400_000);
    expect(config.agent.byAgent?.['parity-verifier']).toEqual({ effort: 'max' });
    const joinedGuidance = (config.guidance ?? []).join('\n');
    expect(joinedGuidance).toContain('safe migration parallelism');
    expect(joinedGuidance).toContain('distinct target-file ownership');
    expect(joinedGuidance).toContain('serialization bottlenecks');
  });

  it('loads the SQLite-to-Rust fixture with 3k tasks, frontier planning, difficulty-scaled reasoning, 1M context, and C-ABI oracle', async () => {
    const fixtureDir = join(import.meta.dirname, '..', 'fixtures', 'sqlite-rust-project');
    const config = await loadConfig(join(fixtureDir, 'migration.config.json'));

    expect(config.projectName).toBe('sqlite-to-rust');
    expect(config.source.path).toBe(join(fixtureDir, 'sqlite-src', 'sqlite'));
    expect(config.source.language).toBe('c');
    expect(config.target.outputPath).toBe(join(fixtureDir, 'tmp', 'sqlite-rust-output'));
    expect(config.target.language).toBe('rust');
    expect(config.oracle?.captureCommand).toContain('verify-sqlite-rust.mjs --capture');
    expect(config.oracle?.policyCommand).toContain('verify-sqlite-rust.mjs --policy');
    expect(config.oracle?.differentialCommand).toContain('verify-sqlite-rust.mjs --differential');
    expect(config.pipeline.maxLinesPerTask).toBe(3_000);
    expect(config.pipeline.interfaceContracts?.enabled).toBe(true);
    expect(config.agent.model).toBe('gpt-6.2-sol');
    expect(config.agent.context).toBe('long_context');
    expect(config.agent.byAgent?.['migration-planner']).toEqual({ model: 'gpt-6.2-astra', effort: 'max' });
    expect(config.agent.byAgent?.['interface-contract-designer']).toEqual({ model: 'gpt-6.2-astra', effort: 'max' });
    expect(config.agent.routing).toMatchObject({
      enabled: true,
      normal: { effort: 'high' },
      heavy: { model: 'gpt-6.2-sol', effort: 'xhigh' },
      critical: { model: 'gpt-6.2-sol', effort: 'max' },
      heavyThreshold: 65,
      criticalThreshold: 85,
    });
    const joinedGuidance = (config.guidance ?? []).join('\n');
    expect(joinedGuidance).toContain('crates/sqlite-capi');
    expect(joinedGuidance).toContain('symbolTargetMappings');
  });

  it('loads the libarchive, Slang, and JTS Rust showcase fixtures with declarative policies, oracles, and ready-dag epochs', async () => {
    const cases = [
      {
        dir: 'libarchive-rust-project',
        projectName: 'libarchive-to-rust',
        sourceRel: join('libarchive-src', 'libarchive'),
        sourceLang: 'c',
        outputRel: join('tmp', 'libarchive-rust-output'),
        oracleScript: 'verify-libarchive-rust.mjs',
        apiCompat: 'contract-defined',
        requiredGuidance: 'crates/libarchive-capi',
      },
      {
        dir: 'slang-rust-project',
        projectName: 'slang-to-rust',
        sourceRel: join('slang-src', 'slang'),
        sourceLang: 'cpp',
        outputRel: join('tmp', 'slang-rust-output'),
        oracleScript: 'verify-slang-rust.mjs',
        apiCompat: 'idiomatic',
        requiredGuidance: 'wasm32-unknown-unknown',
      },
      {
        dir: 'jts-rust-project',
        projectName: 'jts-to-rust',
        sourceRel: join('jts-src', 'jts'),
        sourceLang: 'java',
        outputRel: join('tmp', 'jts-rust-output'),
        oracleScript: 'verify-jts-rust.mjs',
        apiCompat: 'idiomatic',
        requiredGuidance: 'geo-types',
      },
    ] as const;

    for (const tc of cases) {
      const fixtureDir = join(import.meta.dirname, '..', 'fixtures', tc.dir);
      const config = await loadConfig(join(fixtureDir, 'migration.config.json'));

      expect(config.projectName).toBe(tc.projectName);
      expect(config.source.path).toBe(join(fixtureDir, tc.sourceRel));
      expect(config.source.language).toBe(tc.sourceLang);
      expect(config.target.outputPath).toBe(join(fixtureDir, tc.outputRel));
      expect(config.target.language).toBe('rust');
      expect(config.policy?.style).toBe('native-rewrite');
      expect(config.policy?.ffi).toBe('forbid');
      expect(config.policy?.apiCompatibility).toBe(tc.apiCompat);
      expect(config.policy?.waivers).toBe('disallow');
      expect(config.oracle?.captureCommand).toContain(`${tc.oracleScript} --capture`);
      expect(config.oracle?.policyCommand).toContain(`${tc.oracleScript} --policy`);
      expect(config.oracle?.differentialCommand).toContain(`${tc.oracleScript} --differential`);
      expect(config.pipeline.maxLinesPerTask).toBe(3_000);
      expect(config.pipeline.interfaceContracts?.enabled).toBe(true);
      expect(config.pipeline.migration.epochs.scheduler).toBe('ready-dag');
      expect(config.agent.model).toBe('gpt-6.2-sol');
      expect(config.agent.context).toBe('long_context');
      expect(config.agent.byAgent?.['migration-planner']).toEqual({ model: 'gpt-6.2-astra', effort: 'max' });
      expect((config.guidance ?? []).join('\n')).toContain(tc.requiredGuidance);
    }
  });

  it('loads and validates all checked-in fixture configs', async () => {
    const fixturesDir = join(import.meta.dirname, '..', 'fixtures');
    const configs = [
      'coreclr-cpp-project/migration.config.json',
      'jq-c-project/migration.config.json',
      'jts-rust-project/migration.config.json',
      'libarchive-rust-project/migration.config.json',
      'lz4-c-project/migration-kb.config.json',
      'lz4-c-project/migration.config.json',
      'protobuf-upb-project/migration.config.json',
      'slang-rust-project/migration.config.json',
      'sqlite-c-project/migration.config.json',
      'sqlite-rust-project/migration.config.json',
      'tiny-python-project/migration.config.json',
      'tmux-c-project/migration.config.json',
      'zstd-c-project/migration.config.json',
      'zstd-c-project/migration.live.config.json',
    ];
    for (const rel of configs) {
      const cfg = await loadConfig(join(fixturesDir, rel));
      expect(cfg.projectName.length).toBeGreaterThan(0);
    }
  });
});
