import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_MODEL_TIERS,
  MigrationSpecSchema,
  hydrateTargetCommands,
  loadMigrationSpec,
  normalizeSourceExcludePatterns,
  parseMigrationSpec,
  resolvePolicySpec,
} from '../../src/spec/index.js';

describe('AAMF v2 MigrationSpecSchema & Loader', () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = join(import.meta.dirname, `.tmp-spec-${randomUUID()}`);
    await mkdir(workDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  const minimalConfig = {
    projectName: 'tiny-calc',
    source: { path: './src', language: 'c' },
    target: { outputPath: './out', language: 'rust' },
  };

  it('loads a minimal 10-line config and hydrates LanguagePack default commands', async () => {
    const configPath = join(workDir, 'migration.config.json');
    await writeFile(configPath, JSON.stringify(minimalConfig, null, 2), 'utf-8');

    const spec = await loadMigrationSpec(configPath);

    expect(spec.projectName).toBe('tiny-calc');
    expect(spec.source.path).toBe(resolve(workDir, './src'));
    expect(spec.source.language).toBe('c');
    expect(spec.source.include).toEqual(['**/*']);
    expect(spec.source.exclude).toEqual(
      expect.arrayContaining(['**/node_modules', '**/node_modules/**', '**/.git', '**/.git/**']),
    );
    expect(spec.source.buildProfiles).toEqual([]);
    expect(spec.source.assets).toEqual([]);

    expect(spec.target.outputPath).toBe(resolve(workDir, './out'));
    expect(spec.target.language).toBe('rust');
    expect(spec.target.commands).toEqual({
      build: 'cargo build --workspace',
      test: 'cargo test --workspace',
      unitBuild: 'cargo build -p {unit}',
      unitTest: 'cargo test -p {unit}',
      lint: 'cargo clippy --workspace --all-targets -- -D warnings',
      format: 'cargo fmt --all',
    });
    expect(spec.target.git).toEqual({
      authorName: 'AAMF Migration Bot',
      authorEmail: 'aamf@local.invalid',
      autoInit: true,
    });

    expect(spec.policy).toEqual({
      style: 'native-rewrite',
      apiCompatibility: 'idiomatic',
      prohibitedDependencies: [],
      allowExternalDependencies: true,
      nonFunctionalRequirements: [],
      waivers: [],
      strictDeadCodeLint: true,
    });
    expect(resolvePolicySpec(spec.policy).ffi).toBe('forbid');

    expect(spec.verification).toEqual({
      auditMode: 'risk-gated',
      sampleRate: 0.15,
      maxTaskRetries: 3,
      maxUnitRetries: 2,
      maxAuditRounds: 2,
      maxFinalRetries: 3,
      maxStage4Rounds: 15,
      stage4ParallelWidth: 3,
      stage4MaxAuditConvergenceRounds: 8,
      stage4MaxAttemptsPerFinding: 4,
      stage4MaxConsecutiveZeroEditRounds: 2,
      stage4MaxSameFailureRounds: 4,
      offlineVerify: false,
      commandTimeoutMs: 300_000,
    });

    expect(spec.oracle).toEqual({ synthesize: false });

    expect(spec.agents).toEqual({
      runtime: 'copilot',
      concurrency: 4,
      timeoutMs: 600_000,
      tiers: DEFAULT_MODEL_TIERS,
    });

    expect(spec.pipeline).toEqual({
      stateDir: resolve(workDir, '.aamf'),
      maxLinesPerTask: 1500,
      coalesceSmallTasks: true,
      wideUnit: { minParallelWidth: 3, minEstimatedLines: 10_000 },
      polish: { enabled: false },
      confinement: { enabled: true },
    });

    expect(spec.guidance).toEqual([]);
  });

  it('preserves explicit target commands while hydrating omitted ones from the LanguagePack', () => {
    const hydrated = hydrateTargetCommands('rust', {
      build: 'cargo build --release',
      lint: 'cargo clippy --workspace',
    });

    expect(hydrated).toEqual({
      build: 'cargo build --release',
      test: 'cargo test --workspace',
      unitBuild: 'cargo build -p {unit}',
      unitTest: 'cargo test -p {unit}',
      lint: 'cargo clippy --workspace',
      format: 'cargo fmt --all',
    });

    const unknownLang = hydrateTargetCommands('brainfuck', { build: 'bf-build' });
    expect(unknownLang).toEqual({ build: 'bf-build' });
  });

  it('parses a full expressive config with all optional sections and normalizes guidance', async () => {
    const configPath = join(workDir, 'expressive.config.json');
    const fullConfig = {
      projectName: 'zstd-rust-v2',
      source: {
        path: '../legacy/zstd',
        language: 'c',
        languages: ['c', 'cpp'],
        branch: 'release',
        exclude: ['tests/fuzz', './contrib/', 'vendor/**', 'tests/fuzz'],
        include: ['lib/**/*.{c,h}'],
        entryPoints: ['lib/zstd.h'],
        buildProfiles: [
          { name: 'portable', defines: ['ZSTD_DISABLE_ASM=1'], platform: 'linux-x64', notes: 'No AVX2' },
        ],
        assets: [
          { path: 'tests/golden-corpus', kind: 'corpus', targetPath: 'fixtures/corpus', notes: 'Reference vectors' },
        ],
      },
      target: {
        outputPath: './target-rust',
        language: 'rust',
        framework: 'no_std',
        commands: {
          test: 'cargo nextest run --workspace',
        },
        git: {
          authorName: 'Release Bot',
          authorEmail: 'bot@example.com',
          autoInit: false,
        },
      },
      policy: {
        style: 'safe-bindings',
        apiCompatibility: 'contract-defined',
        prohibitedDependencies: ['zstd-sys'],
        allowedDependencies: ['thiserror', 'libc'],
        nonFunctionalRequirements: ['zero unsafe in public API'],
        waivers: [
          {
            id: 'W-001',
            scope: 'platform/win32',
            reason: 'Windows IOCP profile unavailable on Linux CI',
            approvedBy: 'lead-eng',
          },
        ],
        strictDeadCodeLint: false,
      },
      verification: {
        auditMode: 'every-task',
        sampleRate: 1,
        maxTaskRetries: 4,
        maxUnitRetries: 3,
        maxFinalRetries: 2,
        commandTimeoutMs: 120_000,
      },
      oracle: {
        captureCommand: 'node scripts/oracle.mjs --capture',
        verifyCommand: 'node scripts/oracle.mjs --verify',
        differentialCommand: 'node scripts/oracle.mjs --diff',
        unitCommand: 'node scripts/oracle.mjs --unit {unit}',
        policyCommand: 'node scripts/oracle.mjs --policy',
        synthesize: true,
        timeoutMs: 90_000,
      },
      agents: {
        runtime: 'replay',
        concurrency: 6,
        timeoutMs: 420_000,
        tiers: {
          frontier: { model: 'gpt-6.2-astra', effort: 'max', context: 'long_context' },
        },
        byRole: {
          architect: { tier: 'frontier', effort: 'max' },
          'doc-writer': { model: 'claude-haiku-4.5', context: null },
        },
        retryEscalation: {
          tier: 'frontier',
          effort: 'xhigh',
          onAttempt: 2,
        },
        costOverrides: {
          'gpt-6.2-astra': {
            inputPerMillionUsd: 10,
            cachedInputPerMillionUsd: 1,
            cacheWritePerMillionUsd: 12.5,
            outputPerMillionUsd: 30,
          },
        },
        tokenBudget: 2_000_000,
        replayDir: './recordings',
      },
      pipeline: {
        stateDir: './state-dir',
        polish: { enabled: true },
        confinement: { enabled: false },
      },
      guidance: 'Preserve exact wire-format frame headers.',
    };

    await writeFile(configPath, JSON.stringify(fullConfig), 'utf-8');
    const spec = await loadMigrationSpec(configPath);

    expect(spec.source.path).toBe(resolve(workDir, '../legacy/zstd'));
    expect(spec.source.exclude).toEqual([
      '**/contrib',
      '**/contrib/**',
      'tests/fuzz',
      'tests/fuzz/**',
      'vendor/**',
    ]);
    expect(spec.target.outputPath).toBe(resolve(workDir, './target-rust'));
    expect(spec.target.commands.test).toBe('cargo nextest run --workspace');
    expect(spec.target.commands.build).toBe('cargo build --workspace');
    expect(spec.target.git.autoInit).toBe(false);

    expect(resolvePolicySpec(spec.policy)).toMatchObject({
      style: 'safe-bindings',
      ffi: 'allow-internal',
      apiCompatibility: 'contract-defined',
      prohibitedDependencies: ['zstd-sys'],
      allowedDependencies: ['thiserror', 'libc'],
      strictDeadCodeLint: false,
    });
    expect(spec.policy.waivers).toHaveLength(1);
    expect(spec.policy.waivers[0]!.approvedBy).toBe('lead-eng');

    expect(spec.agents.runtime).toBe('replay');
    expect(spec.agents.replayDir).toBe(resolve(workDir, './recordings'));
    expect(spec.agents.tiers.fast).toEqual(DEFAULT_MODEL_TIERS.fast);
    expect(spec.agents.tiers.balanced).toEqual(DEFAULT_MODEL_TIERS.balanced);
    expect(spec.agents.tiers.frontier).toEqual({
      model: 'gpt-6.2-astra',
      effort: 'max',
      context: 'long_context',
    });
    expect(spec.agents.byRole?.architect).toEqual({ tier: 'frontier', effort: 'max' });
    expect(spec.agents.byRole?.['doc-writer']).toEqual({ model: 'claude-haiku-4.5', context: null });
    expect(spec.agents.tokenBudget).toBe(2_000_000);

    expect(spec.pipeline.stateDir).toBe(resolve(workDir, './state-dir'));
    expect(spec.pipeline.polish.enabled).toBe(true);
    expect(spec.pipeline.confinement.enabled).toBe(false);
    expect(spec.guidance).toEqual(['Preserve exact wire-format frame headers.']);
  });

  it('derives FFI policy defaults per migration style and respects explicit overrides', () => {
    const strangler = MigrationSpecSchema.parse({
      ...minimalConfig,
      policy: { style: 'incremental-strangler' },
    });
    expect(resolvePolicySpec(strangler.policy).ffi).toBe('allow');

    const explicit = MigrationSpecSchema.parse({
      ...minimalConfig,
      policy: { style: 'safe-bindings', ffi: 'forbid' },
    });
    expect(resolvePolicySpec(explicit.policy).ffi).toBe('forbid');
  });

  it('hydrates commands from custom language packs and built-in overrides', () => {
    const customSpec = parseMigrationSpec({
      projectName: 'nim-port',
      source: { path: './src', language: 'c' },
      target: { outputPath: './out', language: 'nimlang' },
      languages: {
        nim: {
          aliases: ['nimlang'],
          sourceExtension: '.nim',
          defaultCommands: {
            build: 'nimble build',
            test: 'nimble test',
            unitBuild: 'nimble build {unit}',
            unitTest: 'nimble test {unit}',
          },
          cacheSeed: {
            envVar: 'NIMBLE_DIR',
            seedSubdir: 'nimble-cache',
            lockfiles: ['nimble.lock'],
          },
          policyPatterns: {
            stubPatterns: ['raise\\s+newException\\(CatchableError,\\s*"todo"\\)'],
            ffiPatterns: ['\\{\\.importc:'],
            prohibitedDepsManifestKey: 'requires',
          },
        },
      },
    }, workDir);

    expect(customSpec.target.commands).toEqual({
      build: 'nimble build',
      test: 'nimble test',
      unitBuild: 'nimble build {unit}',
      unitTest: 'nimble test {unit}',
    });
  });

  it('deep-freezes loaded specs across nested objects and arrays', async () => {
    const configPath = join(workDir, 'frozen.config.json');
    await writeFile(configPath, JSON.stringify({
      ...minimalConfig,
      guidance: ['Keep API clean'],
      policy: {
        waivers: [{ id: 'W-1', scope: 'foo', reason: 'bar' }],
      },
    }), 'utf-8');

    const spec = await loadMigrationSpec(configPath);
    expect(Object.isFrozen(spec)).toBe(true);
    expect(Object.isFrozen(spec.source)).toBe(true);
    expect(Object.isFrozen(spec.source.exclude)).toBe(true);
    expect(Object.isFrozen(spec.target)).toBe(true);
    expect(Object.isFrozen(spec.target.commands)).toBe(true);
    expect(Object.isFrozen(spec.target.git)).toBe(true);
    expect(Object.isFrozen(spec.policy)).toBe(true);
    expect(Object.isFrozen(spec.policy.waivers)).toBe(true);
    expect(Object.isFrozen(spec.policy.waivers[0])).toBe(true);
    expect(Object.isFrozen(spec.verification)).toBe(true);
    expect(Object.isFrozen(spec.oracle)).toBe(true);
    expect(Object.isFrozen(spec.agents)).toBe(true);
    expect(Object.isFrozen(spec.agents.tiers)).toBe(true);
    expect(Object.isFrozen(spec.pipeline)).toBe(true);
    expect(Object.isFrozen(spec.guidance)).toBe(true);
  });

  it('rejects unknown keys, removed v1 toggles, and invalid enum/range values strictly', () => {
    const invalidCases: unknown[] = [
      // Unknown top-level / v1 legacy keys
      { ...minimalConfig, unknownKey: true },
      { ...minimalConfig, options: {} },
      { ...minimalConfig, execution: { maxParallelAgents: 3 } },
      // Mandatory Target Git: no `enabled: false` toggle
      { ...minimalConfig, target: { ...minimalConfig.target, git: { enabled: false } } },
      // No legacy epoch/scheduler/qualityPolicy toggles
      { ...minimalConfig, pipeline: { levelsPerSync: 2 } },
      { ...minimalConfig, pipeline: { mode: 'per-task' } },
      { ...minimalConfig, pipeline: { qualityPolicy: 'strict' } },
      // Bad projectName
      { ...minimalConfig, projectName: 'Bad_Project_Name' },
      // Bad enums
      { ...minimalConfig, verification: { auditMode: 'never' } },
      { ...minimalConfig, agents: { runtime: 'unknown-cli' } },
      { ...minimalConfig, agents: { byRole: { 'code-migrator': { tier: 'fast' } } } },
      { ...minimalConfig, policy: { style: 'yolo' } },
      { ...minimalConfig, policy: { ffi: 'maybe' } },
      { ...minimalConfig, policy: { apiCompatibility: 'loose' } },
      // Out-of-range numeric fields
      { ...minimalConfig, verification: { sampleRate: 1.5 } },
      { ...minimalConfig, verification: { maxAuditRounds: 0 } },
      { ...minimalConfig, verification: { maxStage4Rounds: 0 } },
      { ...minimalConfig, verification: { maxStage4Rounds: 51 } },
      { ...minimalConfig, verification: { stage4ParallelWidth: 0 } },
      { ...minimalConfig, verification: { stage4ParallelWidth: 9 } },
      { ...minimalConfig, verification: { stage4MaxAuditConvergenceRounds: 0 } },
      { ...minimalConfig, verification: { stage4MaxAuditConvergenceRounds: 31 } },
      { ...minimalConfig, verification: { stage4MaxAttemptsPerFinding: 0 } },
      { ...minimalConfig, verification: { stage4MaxAttemptsPerFinding: 21 } },
      { ...minimalConfig, verification: { stage4MaxConsecutiveZeroEditRounds: 0 } },
      { ...minimalConfig, verification: { stage4MaxConsecutiveZeroEditRounds: 11 } },
      { ...minimalConfig, verification: { stage4MaxSameFailureRounds: 0 } },
      { ...minimalConfig, verification: { stage4MaxSameFailureRounds: 21 } },
      { ...minimalConfig, verification: { maxApiEvolutionsPerUnit: 0 } },
      { ...minimalConfig, agents: { concurrency: 0 } },
      { ...minimalConfig, agents: { tokenBudget: 0 } },
      { ...minimalConfig, agents: { tokenBudget: -10 } },
      { ...minimalConfig, agents: { tokenBudget: 1.5 } },
      { ...minimalConfig, agents: { budgetUsd: 250 } },
    ];

    for (const candidate of invalidCases) {
      expect(MigrationSpecSchema.safeParse(candidate).success).toBe(false);
    }

    const customVerification = parseMigrationSpec({
      ...minimalConfig,
      target: {
        ...minimalConfig.target,
        commands: { unitBoundaryCheck: 'python3 check_exports.py --unit {unit}' },
      },
      verification: {
        maxStage4Rounds: 20,
        stage4ParallelWidth: 5,
        stage4MaxAuditConvergenceRounds: 10,
        stage4MaxAttemptsPerFinding: 5,
        stage4MaxConsecutiveZeroEditRounds: 3,
        stage4MaxSameFailureRounds: 6,
        maxApiEvolutionsPerUnit: 12,
      },
    }, workDir);
    expect(customVerification.verification.maxStage4Rounds).toBe(20);
    expect(customVerification.verification.stage4ParallelWidth).toBe(5);
    expect(customVerification.verification.stage4MaxAuditConvergenceRounds).toBe(10);
    expect(customVerification.verification.stage4MaxAttemptsPerFinding).toBe(5);
    expect(customVerification.verification.stage4MaxConsecutiveZeroEditRounds).toBe(3);
    expect(customVerification.verification.stage4MaxSameFailureRounds).toBe(6);
    expect(customVerification.verification.maxApiEvolutionsPerUnit).toBe(12);
    expect(customVerification.target.commands.unitBoundaryCheck).toBe(
      'python3 check_exports.py --unit {unit}',
    );

    // Explicit maxFinalRetries (including 0) MUST control maxStage4Rounds when maxStage4Rounds is omitted
    const zeroRetries = parseMigrationSpec(
      { ...minimalConfig, verification: { maxFinalRetries: 0 } },
      workDir,
    );
    expect(zeroRetries.verification.maxFinalRetries).toBe(0);
    expect(zeroRetries.verification.maxStage4Rounds).toBe(1);

    const twoRetries = parseMigrationSpec(
      { ...minimalConfig, verification: { maxFinalRetries: 2 } },
      workDir,
    );
    expect(twoRetries.verification.maxFinalRetries).toBe(2);
    expect(twoRetries.verification.maxStage4Rounds).toBe(3);

    // Explicit maxStage4Rounds takes precedence when both are configured
    const bothSet = parseMigrationSpec(
      { ...minimalConfig, verification: { maxFinalRetries: 0, maxStage4Rounds: 8 } },
      workDir,
    );
    expect(bothSet.verification.maxFinalRetries).toBe(0);
    expect(bothSet.verification.maxStage4Rounds).toBe(8);
  });

  it('throws clear errors for missing files, invalid JSON, and schema failures', async () => {
    await expect(loadMigrationSpec(join(workDir, 'missing.json'))).rejects.toThrow(/not found/i);

    const badJsonPath = join(workDir, 'bad.json');
    await writeFile(badJsonPath, '{ not valid json', 'utf-8');
    await expect(loadMigrationSpec(badJsonPath)).rejects.toThrow(/invalid JSON/i);

    const invalidSchemaPath = join(workDir, 'invalid.json');
    await writeFile(invalidSchemaPath, JSON.stringify({ projectName: 'ok' }), 'utf-8');
    await expect(loadMigrationSpec(invalidSchemaPath)).rejects.toThrow(/Invalid configuration/i);
  });

  it('normalizes source exclude patterns deterministically', () => {
    expect(normalizeSourceExcludePatterns([
      'node_modules',
      './vendor\\gen/',
      'tests/**/*.snap',
      '   ',
      'node_modules',
    ])).toEqual([
      '**/node_modules',
      '**/node_modules/**',
      'tests/**/*.snap',
      'vendor/gen',
      'vendor/gen/**',
    ]);
  });
});
