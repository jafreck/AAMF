import { describe, it, expect } from 'vitest';
import { MigrationConfigSchema } from '../../src/config/schema.js';

describe('MigrationConfigSchema', () => {
  it('accepts reuseKb for validation-gated index reuse', () => {
    const result = MigrationConfigSchema.parse({
      projectName: 'test-project',
      source: { path: '/src', language: 'python' },
      target: { language: 'typescript', outputPath: '/target' },
      options: { reuseKb: true },
    });

    expect(result.options.reuseKb).toBe(true);
  });

  it('rejects LSP enablement because Phase 0 is SCIP-only', () => {
    const result = MigrationConfigSchema.safeParse({
      projectName: 'test-project',
      source: { path: '/src', language: 'c' },
      target: { language: 'rust', outputPath: '/target' },
      options: { kbIndex: { lsp: { enabled: true } } },
    });

    expect(result.success).toBe(false);
  });

  it('defaults source scope and keeps Lore execution denied', () => {
    const result = MigrationConfigSchema.parse({
      projectName: 'test-project',
      source: { path: '/src', language: 'python' },
      target: { language: 'typescript', outputPath: '/target' },
      options: { kbIndex: {} },
    });

    expect(result.source).toMatchObject({
      branch: 'main',
      includePatterns: ['**/*'],
    });
    expect(result.source.languages).toBeUndefined();
    expect(result.options.kbIndex?.execution).toEqual({
      allowSubprocessExecution: false,
      allowBuildExecution: false,
      allowCustomIndexerCommands: false,
      allowCustomLspCommands: false,
      allowAutoInstall: false,
      allowedCwdRoots: [],
    });
  });

  it('accepts trusted source scope, execution, and required index facts', () => {
    const result = MigrationConfigSchema.parse({
      projectName: 'test-project',
      source: {
        path: '/src',
        language: 'c',
        branch: 'dev',
        languages: ['c', 'cpp'],
        includePatterns: ['lib/**/*.{c,h}'],
      },
      target: { language: 'rust', outputPath: '/target' },
      options: {
        kbIndex: {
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
        },
      },
    });

    expect(result.source).toMatchObject({
      branch: 'dev',
      languages: ['c', 'cpp'],
      includePatterns: ['lib/**/*.{c,h}'],
    });
    expect(result.options.kbIndex?.execution.allowSubprocessExecution).toBe(true);
    expect(result.options.kbIndex?.execution.allowBuildExecution).toBe(false);
    expect(result.options.kbIndex?.validation?.requiredCalls?.[0]?.resolutionMethod)
      .toBe('scip_definition');
  });

  it('rejects attempts to downgrade Lore certification', () => {
    const result = MigrationConfigSchema.safeParse({
      projectName: 'test-project',
      source: { path: '/src', language: 'c' },
      target: { language: 'rust', outputPath: '/target' },
      options: { kbIndex: { validation: { profile: 'standard' } } },
    });

    expect(result.success).toBe(false);
  });

  it('rejects relaxed global migration coverage thresholds', () => {
    for (const thresholds of [
      { minCallRefs: 0 },
      { maxSymbolLessFiles: 1 },
    ]) {
      const result = MigrationConfigSchema.safeParse({
        projectName: 'test-project',
        source: { path: '/src', language: 'c' },
        target: { language: 'rust', outputPath: '/target' },
        options: { kbIndex: { validation: { thresholds } } },
      });

      expect(result.success).toBe(false);
    }
  });

  const validConfig = {
    projectName: 'test-project',
    source: { path: './src', language: 'python' },
    target: { language: 'typescript', outputPath: './out' },
  };

  it('should accept minimal valid config', () => {
    const result = MigrationConfigSchema.safeParse(validConfig);
    expect(result.success).toBe(true);
  });

  it('should apply defaults', () => {
    const result = MigrationConfigSchema.parse(validConfig);
    expect(result.options.maxParallelAgents).toBe(3);
    expect(result.options.maxRetriesPerTask).toBe(3);
    expect(result.options.dryRun).toBe(false);
    expect(result.options.buildConcurrency).toBe(1);
    expect(result.options.executionMode).toBe('sync-epoch');
    expect(result.options.epochControl).toEqual({
      levelsPerSync: 2,
      testEveryNEpochs: 2,
      preferCompilationUnitClosure: true,
      respectCompilationUnitOrder: true,
      maxConvergenceIterations: 3,
    });
    expect(result.options.kbConstructionMode).toBe('architecture-only');
    expect(result.options.minorRepass).toBe(false);
    expect(result.options.parityVerifierExecute).toBeUndefined();
    expect(result.options.testWriterScope).toBe('per-task');
    expect(result.options.qualityPolicy).toBe('strict');
    expect(result.options.maxInfraRetries).toBe(3);
    expect(result.options.git?.enabled).toBe(true);
    expect(result.options.git?.autoInit).toBe(true);
    expect(result.options.git?.commitPerTask).toBe(true);
    expect(result.options.git?.allowEmptyTaskCommits).toBe(true);
    expect(result.models.default).toBeUndefined();
    expect(result.models.failureRecovery).toBeUndefined();
    expect(result.agentBackend.cliCommand).toBe('copilot');
    expect(result.agentBackend.timeout).toBe(300000);
  });

  it('should accept git automation overrides', () => {
    const result = MigrationConfigSchema.parse({
      ...validConfig,
      options: {
        git: {
          enabled: false,
          autoInit: false,
          commitPerTask: true,
          authorName: 'Custom Bot',
          authorEmail: 'custom@example.com',
        },
      },
    });

    expect(result.options.git?.enabled).toBe(false);
    expect(result.options.git?.autoInit).toBe(false);
    expect(result.options.git?.commitPerTask).toBe(true);
    expect(result.options.git?.authorName).toBe('Custom Bot');
    expect(result.options.git?.authorEmail).toBe('custom@example.com');
  });

  it('should default allowEmptyTaskCommits to true', () => {
    const result = MigrationConfigSchema.parse(validConfig);
    expect(result.options.git?.allowEmptyTaskCommits).toBe(true);
  });

  it('should accept allowEmptyTaskCommits set to false', () => {
    const result = MigrationConfigSchema.parse({
      ...validConfig,
      options: {
        git: {
          allowEmptyTaskCommits: false,
        },
      },
    });
    expect(result.options.git?.allowEmptyTaskCommits).toBe(false);
  });

  it('should default git authorName and authorEmail', () => {
    const result = MigrationConfigSchema.parse(validConfig);
    expect(result.options.git?.authorName).toBe('AAMF Migration Bot');
    expect(result.options.git?.authorEmail).toBe('aamf@local.invalid');
  });

  it('should reject invalid project name', () => {
    const result = MigrationConfigSchema.safeParse({
      ...validConfig,
      projectName: 'Invalid Name!',
    });
    expect(result.success).toBe(false);
  });

  it('should reject empty project name', () => {
    const result = MigrationConfigSchema.safeParse({
      ...validConfig,
      projectName: '',
    });
    expect(result.success).toBe(false);
  });

  it('should accept large maxParallelAgents values', () => {
    const result = MigrationConfigSchema.safeParse({
      ...validConfig,
      options: { maxParallelAgents: 20 },
    });
    expect(result.success).toBe(true);
  });

  it('should accept full config', () => {
    const full = {
      ...validConfig,
      source: { ...validConfig.source, entryPoints: ['main.py'], excludePatterns: ['venv'] },
      target: { ...validConfig.target, framework: 'express' },
      options: { maxParallelAgents: 5, tokenBudget: 1000000 },
      models: { default: 'gpt-6.2-sol' },
      agentBackend: { runtime: 'copilot', cliCommand: 'copilot', timeout: 300000 },
    };
    const result = MigrationConfigSchema.safeParse(full);
    expect(result.success).toBe(true);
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

  it('should accept optional formatCommand and lintCommand', () => {
    const result = MigrationConfigSchema.parse({
      ...validConfig,
      target: {
        ...validConfig.target,
        formatCommand: 'cargo fmt --all',
        lintCommand: 'cargo clippy -- -D warnings',
      },
    });
    expect(result.target.formatCommand).toBe('cargo fmt --all');
    expect(result.target.lintCommand).toBe('cargo clippy -- -D warnings');
  });

  it('should default formatCommand and lintCommand to undefined', () => {
    const result = MigrationConfigSchema.parse(validConfig);
    expect(result.target.formatCommand).toBeUndefined();
    expect(result.target.lintCommand).toBeUndefined();
  });

  describe('Additional Validation', () => {
    it('should accept models.failureRecovery override', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        models: { failureRecovery: 'gpt-6.2-astra' },
      });
      expect(result.models.failureRecovery).toBe('gpt-6.2-astra');
    });

    it('should reject agentBackend.failureRecoveryModel compatibility configuration', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        agentBackend: { runtime: 'claude-code', failureRecoveryModel: 'claude-sonnet-5.5' },
      });
      expect(result.success).toBe(false);
    });

    it('should reject maxRetriesPerTask above 10', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { maxRetriesPerTask: 11 },
      });
      expect(result.success).toBe(false);
    });

    it('should reject maxRetriesPerTask of 0', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { maxRetriesPerTask: 0 },
      });
      expect(result.success).toBe(false);
    });

    it('should reject maxParallelAgents of 0', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { maxParallelAgents: 0 },
      });
      expect(result.success).toBe(false);
    });

    it('should accept empty source.path (string validation only)', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        source: { path: '', language: 'python' },
      });
      expect(result.success).toBe(true);
    });

    it('should reject projectName with spaces', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        projectName: 'has space',
      });
      expect(result.success).toBe(false);
    });

    it('should reject projectName with uppercase', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        projectName: 'HasUppercase',
      });
      expect(result.success).toBe(false);
    });

    it('should reject projectName with underscores', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        projectName: 'has_underscore',
      });
      expect(result.success).toBe(false);
    });

    it('should strip unknown fields from parsed result', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        foo: 'bar',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect((result.data as Record<string, unknown>)['foo']).toBeUndefined();
      }
    });

    it('should reject buildConcurrency above 10', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { buildConcurrency: 11 },
      });
      expect(result.success).toBe(false);
    });

    it('should accept buildConcurrency of 0 (unlimited)', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { buildConcurrency: 0 },
      });
      expect(result.success).toBe(true);
    });

    it('should reject negative buildConcurrency', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { buildConcurrency: -1 },
      });
      expect(result.success).toBe(false);
    });

  it('should accept optional unitBuildCommand and unitTestCommand', () => {
    const result = MigrationConfigSchema.parse({
      ...validConfig,
      target: {
        ...validConfig.target,
        unitBuildCommand: 'cargo check -p {unit}',
        unitTestCommand: 'cargo test -p {unit}',
      },
    });
    expect(result.target.unitBuildCommand).toBe('cargo check -p {unit}');
    expect(result.target.unitTestCommand).toBe('cargo test -p {unit}');
  });

  it('should reject removed continueOnBlocked and maxBlockedTasks options', () => {
    expect(MigrationConfigSchema.safeParse({
      ...validConfig,
      options: { continueOnBlocked: false },
    }).success).toBe(false);
    expect(MigrationConfigSchema.safeParse({
      ...validConfig,
      options: { maxBlockedTasks: 5 },
    }).success).toBe(false);
  });

    it('should accept valid qualityPolicy values', () => {
      for (const qualityPolicy of ['strict', 'advisory'] as const) {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: { qualityPolicy },
        });
        expect(result.options.qualityPolicy).toBe(qualityPolicy);
      }
    });

    it('should reject invalid or removed qualityPolicy values', () => {
      for (const qualityPolicy of ['lenient', 'balanced', 'deferred-strict']) {
        const result = MigrationConfigSchema.safeParse({
          ...validConfig,
          options: { qualityPolicy },
        });
        expect(result.success).toBe(false);
      }
    });

    it('should reject maxInfraRetries above 10', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { maxInfraRetries: 11 },
      });
      expect(result.success).toBe(false);
    });

    it('should accept phaseTimeouts mapping phase numbers to ms values', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        agentBackend: { phaseTimeouts: { 1: 60000, 3: 120000 } },
      });
      expect(result.agentBackend.phaseTimeouts).toEqual({ 1: 60000, 3: 120000 });
    });

    it('should leave phaseTimeouts undefined when omitted', () => {
      const result = MigrationConfigSchema.parse(validConfig);
      expect(result.agentBackend.phaseTimeouts).toBeUndefined();
    });

    it('should reject the removed keepArtifacts option', () => {
      expect(() => MigrationConfigSchema.parse({
        ...validConfig,
        options: { keepArtifacts: false },
      })).toThrow();
    });

    describe('interfaceContracts option', () => {
      it('is omitted by default and defaults enabled to false when object is empty', () => {
        const defaultParsed = MigrationConfigSchema.parse(validConfig);
        expect(defaultParsed.options.interfaceContracts).toBeUndefined();

        const emptyParsed = MigrationConfigSchema.parse({
          ...validConfig,
          options: { interfaceContracts: {} },
        });
        expect(emptyParsed.options.interfaceContracts).toEqual({ enabled: false });
      });

      it('accepts enabled: true and rejects unknown keys', () => {
        const enabled = MigrationConfigSchema.parse({
          ...validConfig,
          options: { interfaceContracts: { enabled: true } },
        });
        expect(enabled.options.interfaceContracts).toEqual({ enabled: true });

        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          options: { interfaceContracts: { enabled: true, extra: 1 } },
        }).success).toBe(false);
      });
    });

    describe('source.buildProfiles and source.nonCodeAssets', () => {
      it('accepts valid buildProfiles and nonCodeAssets with defaults', () => {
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
      });

      it('rejects malformed buildProfiles and nonCodeAssets', () => {
        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          source: { ...validConfig.source, buildProfiles: [{ name: '' }] },
        }).success).toBe(false);
        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          source: { ...validConfig.source, buildProfiles: [{ name: 'ok', unknownKey: true }] },
        }).success).toBe(false);
        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          source: { ...validConfig.source, nonCodeAssets: [{ path: 'a.txt', kind: 'invalid' }] },
        }).success).toBe(false);
        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          source: { ...validConfig.source, nonCodeAssets: [{ path: '', kind: 'fixture' }] },
        }).success).toBe(false);
      });
    });

    describe('idiomaticRefactor option', () => {
      it('should leave idiomaticRefactor undefined when omitted', () => {
        const result = MigrationConfigSchema.parse(validConfig);
        expect(result.options.idiomaticRefactor).toBeUndefined();
      });

      it('should default enabled to false and maxIterations to 2 when idiomaticRefactor is {}', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: { idiomaticRefactor: {} },
        });
        expect(result.options.idiomaticRefactor?.enabled).toBe(false);
        expect(result.options.idiomaticRefactor?.maxIterations).toBe(2);
      });

      it('should accept idiomaticRefactor: { enabled: true, maxIterations: 3 }', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: { idiomaticRefactor: { enabled: true, maxIterations: 3 } },
        });
        expect(result.options.idiomaticRefactor?.enabled).toBe(true);
        expect(result.options.idiomaticRefactor?.maxIterations).toBe(3);
      });

      it('should accept idiomaticRefactor.maxIterations of 0 (unlimited)', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: { idiomaticRefactor: { enabled: true, maxIterations: 0 } },
        });
        expect(result.options.idiomaticRefactor?.maxIterations).toBe(0);
      });
    });

    describe('finalParityMaxIterations & onTaskExhaustion options', () => {
      it('should default finalParityMaxIterations to 3 and onTaskExhaustion to halt', () => {
        const result = MigrationConfigSchema.parse(validConfig);
        expect(result.options.finalParityMaxIterations).toBe(3);
        expect(result.options.onTaskExhaustion).toBe('halt');
      });

      it('should accept finalParityMaxIterations of 0 (unlimited) and positive integers', () => {
        const unlimited = MigrationConfigSchema.parse({
          ...validConfig,
          options: { finalParityMaxIterations: 0 },
        });
        expect(unlimited.options.finalParityMaxIterations).toBe(0);

        const custom = MigrationConfigSchema.parse({
          ...validConfig,
          options: { finalParityMaxIterations: 6 },
        });
        expect(custom.options.finalParityMaxIterations).toBe(6);
      });

      it('should reject negative or non-integer finalParityMaxIterations', () => {
        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          options: { finalParityMaxIterations: -1 },
        }).success).toBe(false);

        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          options: { finalParityMaxIterations: 1.5 },
        }).success).toBe(false);
      });

      it('should accept onTaskExhaustion of quarantine and reject unknown values', () => {
        const quarantine = MigrationConfigSchema.parse({
          ...validConfig,
          options: { onTaskExhaustion: 'quarantine' },
        });
        expect(quarantine.options.onTaskExhaustion).toBe('quarantine');

        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          options: { onTaskExhaustion: 'skip' },
        }).success).toBe(false);
      });
    });

    it('should default agentBackend.runtime to copilot', () => {
      const result = MigrationConfigSchema.parse(validConfig);
      expect(result.agentBackend.runtime).toBe('copilot');
    });

    it('should accept agentBackend.runtime of claude-code', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        agentBackend: { runtime: 'claude-code' },
      });
      expect(result.agentBackend.runtime).toBe('claude-code');
    });

    it('should reject invalid agentBackend.runtime value', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        agentBackend: { runtime: 'openai' },
      });
      expect(result.success).toBe(false);
    });

    it('should apply agentBackend defaults for copilot runtime', () => {
      const result = MigrationConfigSchema.parse(validConfig);
      expect(result.agentBackend.runtime).toBe('copilot');
      expect(result.agentBackend.cliCommand).toBe('copilot');
      expect(result.agentBackend.timeout).toBe(300000);
      expect(result.models.default).toBeUndefined();
      expect(result.agentBackend.phaseTimeouts).toBeUndefined();
    });

    it('should apply agentBackend defaults for claude-code runtime', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        agentBackend: { runtime: 'claude-code' },
      });
      expect(result.agentBackend.runtime).toBe('claude-code');
      expect(result.agentBackend.cliCommand).toBe('claude');
      expect(result.agentBackend.timeout).toBe(300000);
    });

    it('should accept explicit agentBackend config', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        models: { default: 'claude-sonnet-5-5' },
        agentBackend: {
          runtime: 'claude-code',
          cliCommand: 'claude',
          timeout: 600000,
          phaseTimeouts: { 4: 120000 },
        },
      });
      expect(result.models.default).toBe('claude-sonnet-5-5');
      expect(result.agentBackend.timeout).toBe(600000);
    });

    it('should accept Copilot max effort and long context', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        agentBackend: {
          runtime: 'copilot',
          effort: 'max',
          context: 'long_context',
        },
      });
      expect(result.agentBackend.effort).toBe('max');
      expect(result.agentBackend.context).toBe('long_context');
    });

    it('should reject a blank Copilot context', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        agentBackend: { runtime: 'copilot', context: '  ' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects the removed agentBackend.agentDir key without a compatibility field', () => {
      expect(() => MigrationConfigSchema.parse({
        ...validConfig,
        agentBackend: { runtime: 'copilot', agentDir: '.github/agents' },
      })).toThrow(/agentDir/);
    });

    it('should accept executionMode of per-task and sync-epoch and reject wave-barrier', () => {
      for (const mode of ['per-task', 'sync-epoch'] as const) {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: { executionMode: mode },
        });
        expect(result.options.executionMode).toBe(mode);
      }
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { executionMode: 'wave-barrier' },
      }).success).toBe(false);
    });

    it('should reject invalid executionMode and removed waveControl', () => {
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { executionMode: 'serial-wave' },
      }).success).toBe(false);
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { waveControl: { maxConvergenceIterations: 0 } },
      }).success).toBe(false);
    });

    it('should accept epochControl.maxConvergenceIterations of 0 (unlimited)', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { epochControl: { maxConvergenceIterations: 0 } },
      });
      expect(result.success).toBe(true);
    });

    it('should reject waveControl.maxConvergenceIterations less than 0', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        options: { waveControl: { maxConvergenceIterations: -1 } },
      });
      expect(result.success).toBe(false);
    });

    describe('models routing', () => {
      it('should leave models.routing undefined when omitted', () => {
        const result = MigrationConfigSchema.parse(validConfig);
        expect(result.models.routing).toBeUndefined();
      });

      it('should default enabled to false when models.routing is {}', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          models: { routing: {} },
        });
        expect(result.models.routing?.enabled).toBe(false);
      });

      it('should default thresholds and caps correctly', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          models: { routing: {} },
        });
        const mr = result.models.routing;
        expect(mr?.heavyThreshold).toBe(40);
        expect(mr?.criticalThreshold).toBe(70);
        expect(mr?.maxEscalatedTasks).toBe(0);
        expect(mr?.maxEscalationCostUsd).toBe(0);
        expect(mr?.escalateOnRetryAttempt).toBe(2);
      });

      it('should accept models.routing with enabled: true and heavy', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          models: { routing: { enabled: true, heavy: 'claude-opus-5.5' } },
        });
        expect(result.models.routing?.enabled).toBe(true);
        expect(result.models.routing?.heavy).toBe('claude-opus-5.5');
      });

      it('should accept criticalAgents as an array of strings', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          models: { routing: { criticalAgents: ['code-migrator', 'parity-verifier'] } },
        });
        expect(result.models.routing?.criticalAgents).toEqual(['code-migrator', 'parity-verifier']);
      });

      it('should accept criticalTaskPatterns as an array of strings', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          models: { routing: { criticalTaskPatterns: ['task-00*'] } },
        });
        expect(result.models.routing?.criticalTaskPatterns).toEqual(['task-00*']);
      });

      it('should reject options.modelRouting compatibility configuration', () => {
        const result = MigrationConfigSchema.safeParse({
          ...validConfig,
          options: { modelRouting: { enabled: true, heavyModel: 'claude-opus-5.5' } },
        });
        expect(result.success).toBe(false);
      });

      it('should reject mixed canonical and legacy model configuration', () => {
        const result = MigrationConfigSchema.safeParse({
          ...validConfig,
          models: { default: 'gpt-6.2-sol', routing: { enabled: true } },
          agentBackend: { runtime: 'copilot', model: 'legacy-model' },
          options: { modelRouting: { enabled: true } },
        });
        expect(result.success).toBe(false);
      });

    });

    describe('rateLimitBackoff option', () => {
      it('should apply sensible defaults when omitted', () => {
        const result = MigrationConfigSchema.parse(validConfig);
        expect(result.options.rateLimitBackoff).toEqual({
          initialDelayMs: 60_000,
          maxDelayMs: 7_200_000,
          backoffMultiplier: 2,
          maxInfraRetries: 10,
        });
      });

      it('should apply defaults when rateLimitBackoff is {}', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: { rateLimitBackoff: {} },
        });
        expect(result.options.rateLimitBackoff).toEqual({
          initialDelayMs: 60_000,
          maxDelayMs: 7_200_000,
          backoffMultiplier: 2,
          maxInfraRetries: 10,
        });
      });

      it('should accept partial and full rateLimitBackoff overrides', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: {
            rateLimitBackoff: {
              initialDelayMs: 15_000,
              maxDelayMs: 600_000,
              backoffMultiplier: 1.5,
              maxInfraRetries: 6,
            },
          },
        });
        expect(result.options.rateLimitBackoff).toEqual({
          initialDelayMs: 15_000,
          maxDelayMs: 600_000,
          backoffMultiplier: 1.5,
          maxInfraRetries: 6,
        });
      });

      it('should reject invalid rateLimitBackoff values and unknown keys', () => {
        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          options: { rateLimitBackoff: { initialDelayMs: -1 } },
        }).success).toBe(false);

        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          options: { rateLimitBackoff: { backoffMultiplier: 0.5 } },
        }).success).toBe(false);

        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          options: { rateLimitBackoff: { maxInfraRetries: -1 } },
        }).success).toBe(false);

        expect(MigrationConfigSchema.safeParse({
          ...validConfig,
          options: { rateLimitBackoff: { unknownKey: 123 } },
        }).success).toBe(false);
      });
    });

    describe('kbIndex option', () => {
      it('should leave kbIndex undefined when omitted', () => {
        const result = MigrationConfigSchema.parse(validConfig);
        expect(result.options.kbIndex).toBeUndefined();
      });

      it('should reject obsolete kbIndex.enabled configuration', () => {
        expect(() => MigrationConfigSchema.parse({
          ...validConfig,
          options: { kbIndex: { enabled: true } },
        })).toThrow();
      });

      it('should default kbIndex logLevel to debug when kbIndex is {}', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: { kbIndex: {} },
        });
        expect(result.options.kbIndex?.logLevel).toBe('debug');
      });

      it('should leave embeddings undefined when omitted from kbIndex', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: { kbIndex: {} },
        });
        expect(result.options.kbIndex?.embeddings).toBeUndefined();
      });

      it('should apply bounded KB server defaults when configured', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: { kbIndex: { server: {} } },
        });
        expect(result.options.kbIndex?.server).toEqual({
          maxRequestBytes: 4 * 1024 * 1024,
          sessionIdleTimeoutMs: 10 * 60_000,
          sessionSweepIntervalMs: 30_000,
          maxSessions: 256,
          stopTimeoutMs: 5_000,
        });
      });

      it('should reject unsafe KB server bounds', () => {
        expect(() => MigrationConfigSchema.parse({
          ...validConfig,
          options: { kbIndex: { server: { maxRequestBytes: 0, maxSessions: 0, stopTimeoutMs: 0 } } },
        })).toThrow();
      });

      it('should default embeddings.enabled to false when embeddings is {}', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: { kbIndex: { embeddings: {} } },
        });
        expect(result.options.kbIndex?.embeddings?.enabled).toBe(false);
      });

      it('should accept embeddings with all fields', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: {
            kbIndex: {
              embeddings: { enabled: true, model: 'BAAI/bge-small-en-v1.5', pythonBin: '/usr/bin/python3.11' },
            },
          },
        });
        const emb = result.options.kbIndex?.embeddings;
        expect(emb?.enabled).toBe(true);
        expect(emb?.model).toBe('BAAI/bge-small-en-v1.5');
        expect(emb?.pythonBin).toBe('/usr/bin/python3.11');
      });

      it('should default model to Qwen3-Embedding-0.6B and pythonBin to python3', () => {
        const result = MigrationConfigSchema.parse({
          ...validConfig,
          options: {
            kbIndex: { embeddings: { enabled: true } },
          },
        });
        const emb = result.options.kbIndex?.embeddings;
        expect(emb?.model).toBe('Qwen/Qwen3-Embedding-0.6B');
        expect(emb?.pythonBin).toBe('python3');
      });
    });
  });

  describe('Guidance', () => {
    it('should accept guidance as an array of strings', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        guidance: ['Do not use wrapper crates', 'Write native Rust code'],
      });
      expect(result.guidance).toEqual(['Do not use wrapper crates', 'Write native Rust code']);
    });

    it('should default guidance to undefined when omitted', () => {
      const result = MigrationConfigSchema.parse(validConfig);
      expect(result.guidance).toBeUndefined();
    });

    it('should reject guidance with empty strings', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        guidance: ['valid', ''],
      });
      expect(result.success).toBe(false);
    });

    it('should accept an empty guidance array', () => {
      const result = MigrationConfigSchema.parse({
        ...validConfig,
        guidance: [],
      });
      expect(result.guidance).toEqual([]);
    });

    it('should reject guidance when not an array', () => {
      const result = MigrationConfigSchema.safeParse({
        ...validConfig,
        guidance: 'single string',
      });
      expect(result.success).toBe(false);
    });
  });

  describe('oracle', () => {
    it('should leave oracle undefined when omitted', () => {
      const result = MigrationConfigSchema.parse(validConfig);
      expect(result.oracle).toBeUndefined();
    });

    it('should accept empty oracle object and all configured commands', () => {
      expect(MigrationConfigSchema.parse({ ...validConfig, oracle: {} }).oracle).toEqual({});

      const full = MigrationConfigSchema.parse({
        ...validConfig,
        oracle: {
          captureCommand: 'python3 capture_golden.py',
          verifyCommand: 'cargo test --test golden',
          differentialCommand: './scripts/diff_oracle.sh',
          timeout: 60_000,
        },
      });
      expect(full.oracle).toEqual({
        captureCommand: 'python3 capture_golden.py',
        verifyCommand: 'cargo test --test golden',
        differentialCommand: './scripts/diff_oracle.sh',
        timeout: 60_000,
      });
    });

    it('should reject empty command strings, invalid timeout, and unknown keys', () => {
      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        oracle: { captureCommand: '' },
      }).success).toBe(false);

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        oracle: { verifyCommand: '' },
      }).success).toBe(false);

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        oracle: { differentialCommand: '' },
      }).success).toBe(false);

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        oracle: { timeout: 0 },
      }).success).toBe(false);

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        oracle: { timeout: 12.5 },
      }).success).toBe(false);

      expect(MigrationConfigSchema.safeParse({
        ...validConfig,
        oracle: { unknownOption: true },
      }).success).toBe(false);
    });
  });
});
