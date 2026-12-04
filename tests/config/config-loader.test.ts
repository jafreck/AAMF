import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { loadConfig, applyOverrides } from '../../src/config/loader.js';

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
    expect(config.options.qualityPolicy).toBe('strict');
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

  it('should reject the removed agentBackend.agentDir key', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify({
      ...validConfig,
      agentBackend: { agentDir: './custom-agents' },
    }));

    await expect(loadConfig(configPath)).rejects.toThrow(/agentDir/);
  });

  it('should merge overrides correctly with applyOverrides', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify(validConfig));
    const config = await loadConfig(configPath);

    const original = { ...config.options };
    const merged = applyOverrides(config, { dryRun: true });

    expect(merged.options.dryRun).toBe(true);
    // Original config should not be mutated
    expect(config.options.dryRun).toBe(original.dryRun);
  });

  it('should preserve original dryRun when override is undefined', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify({
      ...validConfig,
      options: { dryRun: true },
    }));
    const config = await loadConfig(configPath);

    const merged = applyOverrides(config, { dryRun: undefined });
    expect(merged.options.dryRun).toBe(true);
  });

  it('should apply default values for a minimal config', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify(validConfig));

    const config = await loadConfig(configPath);
    expect(config.options.maxParallelAgents).toBe(3);
    expect(config.options.maxRetriesPerTask).toBe(3);
    expect(config.options.executionMode).toBe('sync-epoch');
    expect(config.options.epochControl).toEqual({
      levelsPerSync: 2,
      testEveryNEpochs: 2,
      preferCompilationUnitClosure: true,
      respectCompilationUnitOrder: true,
      maxConvergenceIterations: 3,
    });
    expect(config.options.kbConstructionMode).toBe('architecture-only');
    expect(config.options.minorRepass).toBe(false);
    expect(config.options.parityVerifierExecute).toBeUndefined();
    expect(config.options.testWriterScope).toBe('per-task');
    expect(config.options.qualityPolicy).toBe('strict');
    expect(config.agentBackend.timeout).toBe(300_000);
    expect(config.agentBackend.cliCommand).toBe('copilot');
  });

  it('should preserve epoch execution options while resolving paths', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify({
      ...validConfig,
      source: { path: './relative-src', language: 'python' },
      target: { language: 'typescript', outputPath: './relative-out' },
      options: {
        executionMode: 'sync-epoch',
        epochControl: {
          levelsPerSync: 1,
          testEveryNEpochs: 1,
          preferCompilationUnitClosure: false,
          maxConvergenceIterations: 6,
        },
      },
    }));

    const config = await loadConfig(configPath);
    expect(config.source.path).toBe(join(tempDir, 'relative-src'));
    expect(config.target.outputPath).toBe(join(tempDir, 'relative-out'));
    expect(config.options.executionMode).toBe('sync-epoch');
    expect(config.options.epochControl).toEqual({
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
      options: { qualityPolicy: 'advisory' },
    }));

    const config = await loadConfig(configPath);
    expect(config.options.qualityPolicy).toBe('advisory');
  });

  it('deeply freezes normalized configuration and CLI overrides', async () => {
    const configPath = join(tempDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify(validConfig));
    const config = await loadConfig(configPath);
    const overridden = applyOverrides(config, { dryRun: true });

    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.source)).toBe(true);
    expect(Object.isFrozen(config.options)).toBe(true);
    expect(Object.isFrozen(config.options.git)).toBe(true);
    expect(Object.isFrozen(overridden)).toBe(true);
    expect(Object.isFrozen(overridden.options)).toBe(true);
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
    expect(config.options.kbIndex?.execution.allowSubprocessExecution).toBe(true);
    expect(config.options.tokenBudget).toBeGreaterThanOrEqual(2_000_000);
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
    expect(config.options.maxLinesPerTask).toBe(5_000);
    expect(config.options.executionMode).toBe('sync-epoch');
    expect(config.options.epochControl).toMatchObject({
      levelsPerSync: 2,
      testEveryNEpochs: 1,
      respectCompilationUnitOrder: true,
    });
    expect(config.options.testWriterScope).toBe('per-epoch-unit');
    expect(config.options.interfaceContracts?.enabled).toBe(true);
    const joinedGuidance = (config.guidance ?? []).join('\n');
    expect(joinedGuidance).toContain('safe migration parallelism');
    expect(joinedGuidance).toContain('distinct target-file ownership');
    expect(joinedGuidance).toContain('serialization bottlenecks');
  });
});
