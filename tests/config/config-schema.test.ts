import { describe, it, expect } from 'vitest';
import {
  MigrationConfigSchema,
  buildPromptCatalogVars,
  isParityVerifierExecuteEnabled,
  resolveMigrationPolicy,
} from '../../src/config/schema.js';

describe('MigrationConfigSchema', () => {
  const validConfig = {
    projectName: 'test-project',
    source: { path: './src', language: 'python' },
    target: { language: 'typescript', outputPath: './out' },
  };

  it('should accept minimal valid config and apply all domain defaults', () => {
    const result = MigrationConfigSchema.parse(validConfig);

    expect(result.source).toMatchObject({
      branch: 'main',
      includePatterns: ['**/*'],
    });
    expect(result.source.languages).toBeUndefined();

    expect(result.target.git).toEqual({
      enabled: true,
      autoInit: true,
      commitPerTask: true,
      allowEmptyTaskCommits: true,
      authorName: 'AAMF Migration Bot',
      authorEmail: 'aamf@local.invalid',
    });

    expect(result.agent).toEqual({
      runtime: 'copilot',
      cliCommand: 'copilot',
      timeout: 300_000,
      invocationDelayMs: 0,
      rateLimitBackoff: {
        initialDelayMs: 60_000,
        maxDelayMs: 7_200_000,
        backoffMultiplier: 2,
        maxRetries: 10,
      },
    });

    expect(result.kb).toEqual({
      constructionMode: 'architecture-only',
      reuse: false,
      indexTimeout: 300_000,
      logLevel: 'debug',
      execution: {
        allowSubprocessExecution: false,
        allowBuildExecution: false,
        allowCustomIndexerCommands: false,
        allowAutoInstall: false,
        allowedCwdRoots: [],
      },
    });

    expect(result.execution).toEqual({
      maxParallelAgents: 3,
      buildConcurrency: 1,
      maxRetriesPerTask: 3,
      commandInfraRetries: 3,
      commandTimeout: 300_000,
    });

    expect(result.pipeline).toEqual({
      maxLinesPerTask: 1000,
      migration: {
        mode: 'sync-epoch',
        epochs: {
          scheduler: 'staged',
          levelsPerSync: 2,
          testEveryNEpochs: 2,
          preferCompilationUnitClosure: true,
          respectCompilationUnitOrder: true,
          maxConvergenceIterations: 3,
        },
        qualityPolicy: 'strict',
        onTaskExhaustion: 'halt',
        testWriterScope: 'per-task',
        minorRepass: false,
      },
      finalParity: {
        maxIterations: 3,
      },
    });

    expect(result.environment).toEqual({
      inheritShellPath: true,
      extraPath: [],
    });
  });

  it('rejects unknown keys strictly at root and across every section', () => {
    const cases: Array<Record<string, unknown>> = [
      { ...validConfig, foo: 'bar' },
      { ...validConfig, options: {} },
      { ...validConfig, models: {} },
      { ...validConfig, agentBackend: {} },
      { ...validConfig, source: { ...validConfig.source, extra: true } },
      { ...validConfig, target: { ...validConfig.target, extra: true } },
      { ...validConfig, target: { ...validConfig.target, git: { extra: true } } },
      { ...validConfig, agent: { extra: true } },
      { ...validConfig, agent: { byAgent: { 'code-migrator': { extra: true } } } },
      { ...validConfig, agent: { routing: { extra: true } } },
      { ...validConfig, kb: { lsp: { enabled: false } } },
      { ...validConfig, kb: { execution: { allowCustomLspCommands: false } } },
      { ...validConfig, execution: { dryRun: false } },
      { ...validConfig, execution: { resume: false } },
      { ...validConfig, pipeline: { extra: true } },
      { ...validConfig, pipeline: { migration: { extra: true } } },
      { ...validConfig, environment: { extra: true } },
    ];

    for (const candidate of cases) {
      expect(MigrationConfigSchema.safeParse(candidate).success).toBe(false);
    }
  });

  describe('Root & Source', () => {
    it('rejects invalid projectName values', () => {
      for (const projectName of ['', 'Invalid Name!', 'has space', 'HasUppercase', 'has_underscore']) {
        expect(MigrationConfigSchema.safeParse({ ...validConfig, projectName }).success).toBe(false);
      }
    });

    it('normalizes directory names, nested paths, and explicit source globs once', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        source: {
          ...validConfig.source,
          excludePatterns: ['node_modules', './vendor/generated/', 'tests/**', 'node_modules'],
        },
      });

      expect(result.source.excludePatterns).toEqual([
        '**/node_modules',
        '**/node_modules/**',
        'tests/**',
        'vendor/generated',
        'vendor/generated/**',
      ]);
    });

    it('accepts valid buildProfiles and nonCodeAssets with defaults and rejects malformed entries', () => {
      const parsed = MigrationConfigSchema.parse({
        ...validConfig,
        source: {
          ...validConfig.source,
          buildProfiles: [
            { name: 'default' },
            { name: 'no-simd', defines: ['DISABLE_AVX2'], platform: 'linux', notes: 'Scalar fallback' },
          ],
          nonCodeAssets: [
            { path: 'fixtures/input.bin' },
            { path: 'schemas/config.json', kind: 'schema', targetPath: 'schemas/config.json', notes: 'CLI schema' },
          ],
        },
      });
      expect(parsed.source.buildProfiles).toEqual([
        { name: 'default', defines: [] },
        { name: 'no-simd', defines: ['DISABLE_AVX2'], platform: 'linux', notes: 'Scalar fallback' },
      ]);
      expect(parsed.source.nonCodeAssets).toEqual([
        { path: 'fixtures/input.bin', kind: 'asset' },
        { path: 'schemas/config.json', kind: 'schema', targetPath: 'schemas/config.json', notes: 'CLI schema' },
      ]);

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        source: { ...validConfig.source, buildProfiles: [{ name: '' }] },
      }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        source: { ...validConfig.source, nonCodeAssets: [{ path: 'a.txt', kind: 'invalid' }] },
      }).success).toBe(false);
    });

    it('validates guidance arrays', () => {
      expect(MigrationConfigSchema.parse(validConfig).guidance).toBeUndefined();
      expect(MigrationConfigSchema.parse({ ...validConfig, guidance: ['No FFI'] }).guidance).toEqual(['No FFI']);
      expect(MigrationConfigSchema.safeParse({ ...validConfig, guidance: ['ok', ''] }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({ ...validConfig, guidance: 'not-array' }).success).toBe(false);
    });
  });

  describe('Target & Git', () => {
    it('accepts optional build/test/unit/format/lint commands and git overrides', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        target: {
          ...validConfig.target,
          framework: 'express',
          buildCommand: 'cargo build',
          testCommand: 'cargo test',
          unitBuildCommand: 'cargo check -p {unit}',
          unitTestCommand: 'cargo test -p {unit}',
          unitLintCommand: 'cargo clippy -p {unit} --all-targets -- -D warnings',
          formatCommand: 'cargo fmt --all',
          lintCommand: 'cargo clippy -- -D warnings',
          git: {
            enabled: false,
            autoInit: false,
            commitPerTask: false,
            allowEmptyTaskCommits: false,
            authorName: 'Custom Bot',
            authorEmail: 'custom@example.com',
          },
        },
      });

      expect(result.target.unitBuildCommand).toBe('cargo check -p {unit}');
      expect(result.target.unitTestCommand).toBe('cargo test -p {unit}');
      expect(result.target.unitLintCommand).toBe('cargo clippy -p {unit} --all-targets -- -D warnings');
      expect(result.target.formatCommand).toBe('cargo fmt --all');
      expect(result.target.lintCommand).toBe('cargo clippy -- -D warnings');
      expect(result.target.git).toEqual({
        enabled: false,
        autoInit: false,
        commitPerTask: false,
        allowEmptyTaskCommits: false,
        authorName: 'Custom Bot',
        authorEmail: 'custom@example.com',
      });
    });
  });

  describe('Agent (unified runtime, profiles, routing, backoff)', () => {
    it('defaults cliCommand from runtime for copilot and claude-code', () => {
      const copilot = MigrationConfigSchema.parse(validConfig);
      expect(copilot.agent.runtime).toBe('copilot');
      expect(copilot.agent.cliCommand).toBe('copilot');

      const claude = MigrationConfigSchema.parse({
        ...validConfig,
        agent: { runtime: 'claude-code' },
      });
      expect(claude.agent.runtime).toBe('claude-code');
      expect(claude.agent.cliCommand).toBe('claude');

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        agent: { runtime: 'openai' },
      }).success).toBe(false);
    });

    it('accepts unified AgentProfile overrides for byAgent, byComplexity, failureRecovery, and routing', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        agent: {
          runtime: 'copilot',
          model: 'gpt-6.2-sol',
          effort: 'high',
          context: 'long_context',
          longContextLineThreshold: 500,
          timeout: 600_000,
          phaseTimeouts: { 4: 900_000 },
          invocationDelayMs: 250,
          rateLimitBackoff: {
            initialDelayMs: 15_000,
            maxDelayMs: 600_000,
            backoffMultiplier: 1.5,
            maxRetries: 6,
          },
          byAgent: {
            'parity-verifier': { model: 'claude-opus-5.5', effort: 'max', context: null },
            'test-writer': { effort: 'medium' },
          },
          byComplexity: {
            simple: { model: 'claude-haiku-5.5', effort: 'low' },
            moderate: { effort: 'medium' },
            complex: { model: 'claude-opus-5.5', effort: 'xhigh', context: 'long_context' },
          },
          failureRecovery: {
            model: 'claude-opus-5.5',
            effort: 'max',
            context: 'long_context',
          },
          routing: {
            enabled: true,
            normal: { effort: 'medium' },
            heavy: { model: 'claude-opus-5.5', effort: 'high' },
            critical: { model: 'claude-opus-5.5', effort: 'xhigh' },
            heavyThreshold: 40,
            criticalThreshold: 70,
            criticalAgents: ['code-migrator'],
            criticalTaskPatterns: ['task-00*'],
            maxEscalatedTasks: 5,
            maxEscalationCostUsd: 10,
            escalateOnRetryAttempt: 2,
          },
        },
      });

      expect(result.agent.model).toBe('gpt-6.2-sol');
      expect(result.agent.byAgent?.['parity-verifier']).toEqual({
        model: 'claude-opus-5.5',
        effort: 'max',
        context: null,
      });
      expect(result.agent.byComplexity?.simple).toEqual({
        model: 'claude-haiku-5.5',
        effort: 'low',
      });
      expect(result.agent.failureRecovery).toEqual({
        model: 'claude-opus-5.5',
        effort: 'max',
        context: 'long_context',
      });
      expect(result.agent.routing?.heavy).toEqual({
        model: 'claude-opus-5.5',
        effort: 'high',
      });
      expect(result.agent.rateLimitBackoff).toEqual({
        initialDelayMs: 15_000,
        maxDelayMs: 600_000,
        backoffMultiplier: 1.5,
        maxRetries: 6,
      });
    });

    it('rejects blank context, invalid rateLimitBackoff values, and non-positive timeout', () => {
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        agent: { context: '   ' },
      }).success).toBe(false);

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        agent: { timeout: 0 },
      }).success).toBe(false);

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        agent: { rateLimitBackoff: { initialDelayMs: -1 } },
      }).success).toBe(false);

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        agent: { rateLimitBackoff: { backoffMultiplier: 0.5 } },
      }).success).toBe(false);

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        agent: { rateLimitBackoff: { maxRetries: -1 } },
      }).success).toBe(false);
    });
  });

  describe('KB', () => {
    it('accepts trusted source scope, execution grants, validation facts, embeddings, and server bounds', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        source: {
          path: '/src',
          language: 'c',
          branch: 'dev',
          languages: ['c', 'cpp'],
          includePatterns: ['lib/**/*.{c,h}'],
        },
        kb: {
          constructionMode: 'deterministic',
          reuse: true,
          indexTimeout: 1_800_000,
          logLevel: 'warn',
          embeddings: { enabled: true },
          execution: { allowSubprocessExecution: true },
          validation: {
            profile: 'migration-grade',
            thresholds: { minCallRefs: 1 },
            requiredSymbols: [{ name: 'create', path: 'lib/create.c', kind: 'function' }],
            requiredCalls: [{
              caller: { name: 'create', path: 'lib/create.c' },
              callee: { name: 'create_advanced', path: 'lib/create.c' },
              resolutionMethod: 'scip_definition',
            }],
          },
          server: {},
        },
      });

      expect(result.kb.constructionMode).toBe('deterministic');
      expect(result.kb.reuse).toBe(true);
      expect(result.kb.indexTimeout).toBe(1_800_000);
      expect(result.kb.embeddings).toEqual({
        enabled: true,
        model: 'Qwen/Qwen3-Embedding-0.6B',
        pythonBin: 'python3',
      });
      expect(result.kb.execution.allowSubprocessExecution).toBe(true);
      expect(result.kb.execution.allowBuildExecution).toBe(false);
      expect(result.kb.validation?.requiredCalls?.[0]?.resolutionMethod).toBe('scip_definition');
      expect(result.kb.server).toEqual({
        maxRequestBytes: 4 * 1024 * 1024,
        sessionIdleTimeoutMs: 10 * 60_000,
        sessionSweepIntervalMs: 30_000,
        maxSessions: 256,
        stopTimeoutMs: 5_000,
      });
    });

    it('rejects downgrading Lore certification or relaxing migration thresholds', () => {
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        kb: { validation: { profile: 'standard' } },
      }).success).toBe(false);

      for (const thresholds of [{ minCallRefs: 0 }, { maxSymbolLessFiles: 1 }]) {
        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          kb: { validation: { thresholds } },
        }).success).toBe(false);
      }

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        kb: { server: { maxRequestBytes: 0, maxSessions: 0, stopTimeoutMs: 0 } },
      }).success).toBe(false);
    });
  });

  describe('Execution & Pipeline', () => {
    it('validates concurrency, retry, and timeout bounds in execution', () => {
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        execution: { maxParallelAgents: 20, buildConcurrency: 0, commandTimeout: 0 },
      }).success).toBe(true);

      expect(MigrationConfigSchema.safeParse({ ...validConfig, execution: { maxParallelAgents: 0 } }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({ ...validConfig, execution: { maxRetriesPerTask: 0 } }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({ ...validConfig, execution: { maxRetriesPerTask: 11 } }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({ ...validConfig, execution: { buildConcurrency: -1 } }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({ ...validConfig, execution: { buildConcurrency: 11 } }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({ ...validConfig, execution: { commandInfraRetries: 11 } }).success).toBe(false);
    });

    it('validates pipeline migration mode, epochs, qualityPolicy, exhaustion, finalParity, interfaceContracts, and idiomaticRefactor', () => {
      const parsed = MigrationConfigSchema.parse({
        ...validConfig,
        pipeline: {
          maxLinesPerTask: 2000,
          interfaceContracts: { enabled: true },
          migration: {
            mode: 'per-task',
            epochs: { maxConvergenceIterations: 0 },
            qualityPolicy: 'advisory',
            onTaskExhaustion: 'quarantine',
            testWriterScope: 'per-epoch-unit',
            parityVerifierExecute: false,
            minorRepass: true,
          },
          finalParity: { maxIterations: 0 },
          idiomaticRefactor: { enabled: true, maxIterations: 0 },
        },
      });

      expect(parsed.pipeline.interfaceContracts).toEqual({ enabled: true });
      expect(parsed.pipeline.migration.mode).toBe('per-task');
      expect(parsed.pipeline.migration.epochs.maxConvergenceIterations).toBe(0);
      expect(parsed.pipeline.migration.qualityPolicy).toBe('advisory');
      expect(parsed.pipeline.migration.onTaskExhaustion).toBe('quarantine');
      expect(parsed.pipeline.finalParity.maxIterations).toBe(0);
      expect(parsed.pipeline.idiomaticRefactor).toEqual({ enabled: true, maxIterations: 0 });
      expect(isParityVerifierExecuteEnabled(parsed)).toBe(false);

      const perTaskDefault = MigrationConfigSchema.parse({
        ...validConfig,
        pipeline: { migration: { mode: 'per-task' } },
      });
      expect(isParityVerifierExecuteEnabled(perTaskDefault)).toBe(true);

      const syncEpochDefault = MigrationConfigSchema.parse(validConfig);
      expect(syncEpochDefault.pipeline.migration.testWriterScope).toBe('per-task');

      const perUnitParsed = MigrationConfigSchema.parse({
        ...validConfig,
        pipeline: { migration: { testWriterScope: 'per-unit' } },
      });
      expect(perUnitParsed.pipeline.migration.testWriterScope).toBe('per-unit');

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        pipeline: { migration: { testWriterScope: 'per-file' } },
      }).success).toBe(false);
      expect(isParityVerifierExecuteEnabled(syncEpochDefault)).toBe(false);

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        pipeline: { migration: { mode: 'wave-barrier' } },
      }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        pipeline: { migration: { qualityPolicy: 'lenient' } },
      }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        pipeline: { migration: { onTaskExhaustion: 'skip' } },
      }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        pipeline: { finalParity: { maxIterations: -1 } },
      }).success).toBe(false);
    });
  });

  describe('Oracle', () => {
    it('leaves oracle undefined when omitted and validates configured commands', () => {
      expect(MigrationConfigSchema.parse(validConfig).oracle).toBeUndefined();
      expect(MigrationConfigSchema.parse({ ...validConfig, oracle: {} }).oracle).toEqual({});

      const full = MigrationConfigSchema.parse({
        ...validConfig,
        oracle: {
          captureCommand: 'python3 capture_golden.py',
          policyCommand: 'node check-policy.mjs',
          verifyCommand: 'cargo test --test golden',
          differentialCommand: './scripts/diff_oracle.sh',
          unitVerifyCommands: { core: 'cargo test -p core' },
          timeout: 60_000,
        },
      });
      expect(full.oracle?.timeout).toBe(60_000);
      expect(full.oracle?.unitVerifyCommands).toEqual({ core: 'cargo test -p core' });

      expect(MigrationConfigSchema.safeParse({ ...validConfig, oracle: { captureCommand: '' } }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({ ...validConfig, oracle: { timeout: 0 } }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({ ...validConfig, oracle: { unknownOption: true } }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        oracle: { stubContractWitnesses: { A: { program: 'verify.mjs', sha256: 'a'.repeat(64) } } },
      }).success).toBe(false);
    });
  });

  describe('Migration Policy & Language Pack Overrides', () => {
    it('derives sensible defaults for omitted policy and style-specific FFI defaults', () => {
      const base = MigrationConfigSchema.parse(validConfig);
      expect(base.policy).toBeUndefined();
      expect(resolveMigrationPolicy(base)).toEqual({
        style: 'native-rewrite',
        ffi: 'forbid',
        apiCompatibility: 'idiomatic',
        waivers: 'allow-constraint-impossible',
        prohibitedDependencies: [],
        nonFunctionalRequirements: [],
      });

      const bindings = MigrationConfigSchema.parse({
        ...validConfig,
        policy: { style: 'safe-bindings' },
      });
      expect(resolveMigrationPolicy(bindings).ffi).toBe('allow-internal');

      const strangler = MigrationConfigSchema.parse({
        ...validConfig,
        policy: { style: 'incremental-strangler' },
      });
      expect(resolveMigrationPolicy(strangler).ffi).toBe('allow');

      const explicitOverride = MigrationConfigSchema.parse({
        ...validConfig,
        policy: {
          style: 'safe-bindings',
          ffi: 'forbid',
          apiCompatibility: 'strict',
          waivers: 'disallow',
          prohibitedDependencies: ['libz-sys'],
          allowedDependencies: ['thiserror'],
          nonFunctionalRequirements: ['Throughput within 10% of C'],
        },
      });
      expect(resolveMigrationPolicy(explicitOverride)).toEqual({
        style: 'safe-bindings',
        ffi: 'forbid',
        apiCompatibility: 'strict',
        waivers: 'disallow',
        prohibitedDependencies: ['libz-sys'],
        allowedDependencies: ['thiserror'],
        nonFunctionalRequirements: ['Throughput within 10% of C'],
      });

      const vars = buildPromptCatalogVars(explicitOverride);
      expect(vars.ffiForbid).toBe('true');
      expect(vars.ffiAllowInternal).toBe('');
      expect(vars.apiStrict).toBe('true');
      expect(vars.apiIdiomatic).toBe('');
      expect(vars.waiversDisallowed).toBe('true');
      expect(vars.waiversAllowed).toBe('');
      expect(vars.targetLanguageHints).toContain('typescript');
    });

    it('validates custom languages packs and rejects unknown keys strictly', () => {
      const parsed = MigrationConfigSchema.parse({
        ...validConfig,
        target: { language: 'zig', outputPath: './out' },
        languages: {
          zig: {
            sourceExtension: '.zig',
            usesSrcSubdir: true,
            estimatedLinesPerStub: 4,
            manifestNames: ['build.zig'],
            scaffoldCommand: 'zig init',
            promptHints: { testPlacement: 'Inline test blocks' },
          },
        },
      });
      expect(parsed.languages?.zig?.scaffoldCommand).toBe('zig init');

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        policy: { style: 'invalid-style' },
      }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        policy: { unknownField: true },
      }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        languages: { zig: { unknownKey: true } },
      }).success).toBe(false);
    });
  });
});
