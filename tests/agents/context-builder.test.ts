import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ContextBuilder } from '../../src/agents/context-builder.js';
import { AgentContext } from '../../src/agents/types.js';
import { assembleScenarioInvocation } from '../../src/core/prompt-assembly.js';
import { ScenarioPromptCatalog } from '../../src/agents/prompt-catalog.js';
import { createMockConfig } from '../helpers/mocks.js';
import { ensureDir, fileExists, readJson } from '../../src/util/fs.js';
import type { RuntimePaths } from '../../src/core/runtime-paths.js';
import { AGENT_REGISTRY, ALL_AGENT_NAMES } from '../../src/agents/registry.js';

describe('ContextBuilder', () => {
  let tempDir: string;
  let progressDir: string;
  let builder: ContextBuilder;
  let paths: RuntimePaths;

  function buildTestPaths(root: string): RuntimePaths {
    const stateDir = join(root, 'state');
    const logsRuntimeDir = join(root, 'logs', 'runtime');
    const logsAgentsDir = join(root, 'logs', 'agents');
    const logsCommandsDir = join(root, 'logs', 'commands');
    const artifactsDir = join(root, 'artifacts');
    const artifactsPlanningDir = join(artifactsDir, 'planning');
    const artifactsParityDir = join(artifactsDir, 'parity');
    const reportsDir = join(root, 'reports');
    const metricsDir = join(root, 'metrics');
    return {
      root,
      stateDir,
      runLockFile: join(stateDir, 'run.lock.json'),
      checkpointFile: join(stateDir, 'checkpoint.json'),
      checkpointBackupFile: join(stateDir, 'checkpoint.backup.json'),
      runManifestFile: join(stateDir, 'run-manifest.json'),
      logsRuntimeDir,
      migrationLogFile: join(logsRuntimeDir, 'migration.log'),
      logsAgentsDir,
      logsCommandsDir,
      logsCommandBuildDir: join(logsCommandsDir, 'build'),
      logsCommandTestDir: join(logsCommandsDir, 'test'),
      logsCommandFormatDir: join(logsCommandsDir, 'format'),
      logsCommandLintDir: join(logsCommandsDir, 'lint'),
      artifactsDir,
      artifactsContextsDir: join(artifactsDir, 'contexts'),
      artifactsResultsDir: join(artifactsDir, 'results'),
      artifactsPlanningDir,
      artifactsParityDir,
      artifactsAdjudicationDir: join(artifactsDir, 'adjudication'),
      reportsDir,
      progressReportFile: join(reportsDir, 'progress.md'),
      reportsObservabilityDir: join(reportsDir, 'observability'),
      metricsDir,
      metricsInvocationsFile: join(metricsDir, 'invocations.jsonl'),
      metricsSummaryFile: join(metricsDir, 'summary.json'),
      kbDbFile: join(root, 'kb.db'),
      kbTargetDbFile: join(root, 'kb-target.db'),
      knowledgeBaseDir: join(root, 'knowledge-base'),
      dependencySummaryFile: join(artifactsPlanningDir, 'dependency-summary.json'),
      strategyFile: join(artifactsPlanningDir, 'strategy.md'),
      adjudicationResultFile: join(artifactsDir, 'adjudication', 'adjudication-result.md'),
      migrationPlanFile: join(artifactsPlanningDir, 'migration-plan.md'),
      competingStrategiesFile: join(artifactsPlanningDir, 'competing-strategies.md'),
      finalParityReportFile: join(artifactsParityDir, 'final-parity-report.md'),
      idiomaticReviewReportFile: join(artifactsParityDir, 'idiomatic-review-report.md'),
      loreLogFile: join(logsRuntimeDir, 'lore.log'),
      loreTargetLogFile: join(logsRuntimeDir, 'lore-target.log'),
    };
  }

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-ctx-test-'));
    progressDir = join(tempDir, 'progress');
    await ensureDir(progressDir);
    const config = createMockConfig();
    paths = buildTestPaths(progressDir);
    builder = new ContextBuilder(config, progressDir, paths);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  // ─── Context File Creation ─────────────────────────────────────────

  describe('Context File Creation', () => {
    it('should write context JSON to the contexts directory', async () => {
      const { contextPath } = await builder.buildContext('knowledge-builder', 3);

      expect(contextPath).toContain('contexts');
      expect(await fileExists(contextPath)).toBe(true);

      const context = await readJson<AgentContext>(contextPath);
      expect(context.agent).toBe('knowledge-builder');
    });

    it('should include correct base fields in context', async () => {
      const { contextPath } = await builder.buildContext('knowledge-builder', 3);
      const context = await readJson<AgentContext>(contextPath);

      expect(context.agent).toBe('knowledge-builder');
      expect(context.projectName).toBe('test-project');
      expect(context.phase).toBe(3);
      expect(context.config.source.path).toBe('/tmp/source');
      expect(context.config.source.language).toBe('python');
      expect(context.config.target.language).toBe('typescript');
      expect(context.config.target.framework).toBe('express');
      expect(context.config.target.outputPath).toBe('/tmp/target');
    });

    it('should include optional taskId when provided', async () => {
      const { contextPath } = await builder.buildContext('code-migrator', 4, 'task-001');
      const context = await readJson<AgentContext>(contextPath);

      expect(context.taskId).toBe('task-001');
    });

    it('should inject resolved migration policy when configured and render it inline for Phase 4', async () => {
      const policyConfig = createMockConfig({
        policy: {
          style: 'safe-bindings',
          apiCompatibility: 'contract-defined',
          waivers: 'disallow',
          prohibitedDependencies: ['raw-wrapper'],
          allowedDependencies: ['thiserror'],
          nonFunctionalRequirements: ['No raw pointers in public API'],
        },
      });
      const policyBuilder = new ContextBuilder(policyConfig, progressDir, paths);
      const { contextPath } = await policyBuilder.buildContext('code-migrator', 4, 'task-policy', {
        sourceFiles: ['src/codec.c'],
        targetFiles: ['src/codec.rs'],
      });
      const context = await readJson<AgentContext & { policy?: Record<string, unknown> }>(contextPath);
      expect(context.policy).toEqual({
        style: 'safe-bindings',
        ffi: 'allow-internal',
        apiCompatibility: 'contract-defined',
        waivers: 'disallow',
        prohibitedDependencies: ['raw-wrapper'],
        allowedDependencies: ['thiserror'],
        nonFunctionalRequirements: ['No raw pointers in public API'],
      });

      const catalog = await ScenarioPromptCatalog.load();
      const assembled = assembleScenarioInvocation(
        catalog.get('code-migrator'),
        {
          agent: 'code-migrator',
          workItemId: 'task-policy',
          phase: 4,
          contextPath,
          outputPath: '/tmp/target',
        },
        tempDir,
      );
      expect(assembled.prompt).toContain('### Migration Policy');
      expect(assembled.prompt).toContain('- Style: safe-bindings');
      expect(assembled.prompt).toContain('- FFI policy: allow-internal');
      expect(assembled.prompt).toContain('- API compatibility: contract-defined');
      expect(assembled.prompt).toContain('- Waiver policy: disallow');
      expect(assembled.prompt).toContain('- Prohibited dependencies: raw-wrapper');
      expect(assembled.prompt).toContain('- Allowed dependencies: thiserror');
      expect(assembled.prompt).toContain('No raw pointers in public API');
    });
  });

  // ─── Per-Agent File Routing ────────────────────────────────────────

  describe('Per-Agent File Routing', () => {
    it('should route knowledge-builder to source, output to KB dir', async () => {
      const { contextPath } = await builder.buildContext('knowledge-builder', 3);
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toContain('/tmp/source');
      expect(context.outputPath).toContain('knowledge-base');
      expect(context.payload?.dependencySummaryPath).toContain('dependency-summary.json');
    });

    it('should route migration-planner to KB index + dependency summary', async () => {
      const { contextPath } = await builder.buildContext('migration-planner', 4);
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles.some((f: string) => f.includes('index.md'))).toBe(true);
      expect(context.inputFiles.some((f: string) => f.includes('dependency-summary.json'))).toBe(true);
      // Output path is now the planning/ directory (migration-planner emits
      // strategy.md; the runtime builds the task graph deterministically)
      expect(context.outputPath).toContain('planning');
    });

    it('should include executionStrategy in migration-planner payload with default config', async () => {
      const { contextPath } = await builder.buildContext('migration-planner', 4);
      const context = await readJson<AgentContext>(contextPath);
      const strategy = context.payload?.executionStrategy as Record<string, unknown>;

      expect(strategy).toBeDefined();
      expect(strategy.executionMode).toBe('sync-epoch');
      expect(strategy.maxParallelAgents).toBe(3);
      expect(strategy.maxRetriesPerTask).toBe(3);
      expect(strategy.requiresNonOverlappingTargets).toBe(true);
      expect(strategy.epochControl).toEqual({
        levelsPerSync: 2,
        testEveryNEpochs: 2,
        preferCompilationUnitClosure: true,
        maxConvergenceIterations: 3,
      });
      expect(strategy.buildCommand).toBeUndefined();
      expect(strategy.testCommand).toBeUndefined();
    });

    it('should reflect wave-barrier mode and build/test commands in migration-planner executionStrategy', async () => {
      const config = createMockConfig({
        target: {
          language: 'rust',
          outputPath: '/tmp/target',
          buildCommand: 'cargo build',
          testCommand: 'cargo test',
          git: { enabled: false, autoInit: true, commitPerTask: true, authorName: 'AAMF Migration Bot', authorEmail: 'aamf@local.invalid' },
        },
        execution: {
          maxParallelAgents: 5,
          maxRetriesPerTask: 2,
          buildConcurrency: 1,
          commandInfraRetries: 3,
        },
        pipeline: {
          maxLinesPerTask: 500,
          migration: {
            qualityPolicy: 'strict' as const,
            mode: 'sync-epoch' as const,
            epochs: { levelsPerSync: 1, testEveryNEpochs: 1, preferCompilationUnitClosure: false, maxConvergenceIterations: 5 },
          },
        },
      });
      const b = new ContextBuilder(config, progressDir, paths);
      const { contextPath } = await b.buildContext('migration-planner', 4);
      const context = await readJson<AgentContext>(contextPath);
      const strategy = context.payload?.executionStrategy as Record<string, unknown>;

      expect(strategy.executionMode).toBe('sync-epoch');
      expect(strategy.maxParallelAgents).toBe(5);
      expect(strategy.maxRetriesPerTask).toBe(2);
      expect(strategy.epochControl).toEqual({
        levelsPerSync: 1,
        testEveryNEpochs: 1,
        preferCompilationUnitClosure: false,
        maxConvergenceIterations: 5,
      });
      expect(strategy.buildCommand).toBe('cargo build');
      expect(strategy.testCommand).toBe('cargo test');
      expect(strategy.requiresNonOverlappingTargets).toBe(true);
    });

    it('should preserve unlimited epoch convergence in migration-planner executionStrategy', async () => {
      const config = createMockConfig({
        pipeline: {
          migration: {
            mode: 'sync-epoch' as const,
            epochs: { levelsPerSync: 2, testEveryNEpochs: 2, preferCompilationUnitClosure: true, maxConvergenceIterations: 0 },
          },
        },
      });
      const b = new ContextBuilder(config, progressDir, paths);
      const { contextPath } = await b.buildContext('migration-planner', 4);
      const context = await readJson<AgentContext>(contextPath);
      const strategy = context.payload?.executionStrategy as Record<string, unknown>;

      expect(strategy.epochControl).toEqual({
        levelsPerSync: 2,
        testEveryNEpochs: 2,
        preferCompilationUnitClosure: true,
        maxConvergenceIterations: 0,
      });
    });

    it('should route adjudicator to competing strategies file', async () => {
      const { contextPath, outputPath } = await builder.buildContext('adjudicator', 3, undefined, {
        competingStrategiesFile: '/tmp/strategies.md',
        decisionType: 'migration-strategy',
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toContain('/tmp/strategies.md');
      expect(context).not.toHaveProperty('outputPath');
      expect(outputPath).toContain('adjudication-result.md');
    });

    it('should default adjudicator decisionType and allow empty competing strategies input', async () => {
      const { contextPath } = await builder.buildContext('adjudicator', 3);
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toEqual([]);
      expect(context.payload?.decisionType).toBe('migration-strategy');
      expect(context).not.toHaveProperty('outputPath');
    });

    it('should route code-migrator with task-specific source/target files', async () => {
      const { contextPath } = await builder.buildContext('code-migrator', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        kbEntry: 'kb/auth.md',
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.outputPath).toBe('/tmp/target');
      expect(context.payload?.taskId).toBe('task-001');
      expect(context.payload?.sourceFiles).toEqual(['src/auth.py']);
      expect(context.payload?.targetFiles).toEqual(['src/auth.ts']);
    });

    it('should include remediationContext in code-migrator payload for recovery-triggered remigration', async () => {
      const { contextPath } = await builder.buildContext('code-migrator', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        remediationContext: {
          failureKind: 'parity',
          failureTarget: { wave: 1, workItemId: 'task-001', check: 'auth-parity' },
          artifactPaths: ['/tmp/parity/task-001.md'],
          expectedSuccessCondition: 'Parity report returns minor-or-better',
        },
      });
      const context = await readJson<AgentContext>(contextPath);
      const remediation = context.payload?.remediationContext as Record<string, unknown> | undefined;

      expect(context.payload?.taskId).toBe('task-001');
      expect(context.payload?.sourceFiles).toEqual(['src/auth.py']);
      expect(context.payload?.targetFiles).toEqual(['src/auth.ts']);
      expect(remediation?.failureKind).toBe('parity');
      expect(remediation?.failureSummary).toBeUndefined();
    });

    it('should not include .md artifact paths as inputFiles for code-migrator during recovery (structured context only)', async () => {
      const { contextPath } = await builder.buildContext('code-migrator', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        kbEntry: 'kb/auth.md',
        remediationContext: {
          failureKind: 'parity',
          failureTarget: { workItemId: 'task-001', check: 'parity-verifier' },
          artifactPaths: ['/tmp/parity/task-001.md', '/tmp/source/auth.py', '/tmp/target/auth.rs'],
          expectedSuccessCondition: 'Parity passes',
        },
      });
      const context = await readJson<AgentContext>(contextPath);

      // .md files from artifactPaths should NOT appear in inputFiles — structured data only
      expect(context.inputFiles).not.toContain('/tmp/parity/task-001.md');
      expect(context.inputFiles).not.toContain('/tmp/source/auth.py');
      expect(context.inputFiles).not.toContain('/tmp/target/auth.rs');
    });

    it('should not include adjudicationReportPath as inputFile for code-migrator during recovery (structured context only)', async () => {
      const { contextPath } = await builder.buildContext('code-migrator', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        remediationContext: {
          failureKind: 'parity',
          failureTarget: { workItemId: 'task-001', check: 'parity-verifier' },
          artifactPaths: ['/tmp/parity/task-001.md'],
          expectedSuccessCondition: 'Parity passes',
          adjudicationReportPath: '/tmp/adjudication/task-001.md',
        },
      });
      const context = await readJson<AgentContext>(contextPath);

      // Sidecar .md paths should NOT appear in inputFiles
      expect(context.inputFiles).not.toContain('/tmp/adjudication/task-001.md');
      expect(context.inputFiles).not.toContain('/tmp/parity/task-001.md');
    });

    it('should not add recovery inputFiles or nonexistent migration-plan.md for code-migrator without remediationContext', async () => {
      await ensureDir(paths.artifactsPlanningDir);
      await writeFile(paths.strategyFile, '# Strategy\n');
      const { contextPath } = await builder.buildContext('code-migrator', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        kbEntry: 'kb/auth.md',
      });
      const context = await readJson<AgentContext>(contextPath);

      // Task files and existing strategy.md are inputs; nonexistent migration-plan.md and synthetic kbEntry are excluded.
      expect(context.inputFiles).toEqual(expect.arrayContaining([
        'src/auth.py', 'src/auth.ts', paths.strategyFile,
      ]));
      expect(context.inputFiles).not.toContain(paths.migrationPlanFile);
      expect(context.inputFiles).not.toContain('kb/auth.md');
    });

    it('should thread strategy.md, adjudication-result.md, and KB docs into Phase 4 contexts when present on disk', async () => {
      const kbIndex = join(paths.knowledgeBaseDir, 'index.md');
      const kbPatterns = join(paths.knowledgeBaseDir, 'patterns.md');
      const unitContractsDir = join(paths.artifactsPlanningDir, 'contracts');
      const unitContractSlice = join(unitContractsDir, 'core.md');
      const interfaceContractsMd = join(paths.artifactsPlanningDir, 'interface-contracts.md');
      await ensureDir(paths.artifactsPlanningDir);
      await ensureDir(unitContractsDir);
      await ensureDir(paths.artifactsAdjudicationDir);
      await ensureDir(paths.knowledgeBaseDir);
      await writeFile(paths.strategyFile, '# Strategy\n');
      await writeFile(paths.adjudicationResultFile, '# Adjudication\n');
      await writeFile(interfaceContractsMd, '# Target Interface Contracts\n');
      await writeFile(unitContractSlice, '# Core Unit Contracts\n');
      await writeFile(kbIndex, '# KB Index\n');
      await writeFile(kbPatterns, '# KB Patterns\n');

      // code-migrator receives full planning + KB context + per-unit contract slice + readOnlyContextFiles
      const migratorCtx = await readJson<AgentContext>((await builder.buildContext('code-migrator', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        readOnlyContextFiles: ['src/facade.ts'],
        taskScope: { description: 'Migrate auth', compilationUnit: 'core' },
      })).contextPath);
      expect(migratorCtx.inputFiles).toEqual(expect.arrayContaining([
        'src/auth.py',
        'src/auth.ts',
        'src/facade.ts',
        paths.strategyFile,
        paths.adjudicationResultFile,
        unitContractSlice,
        kbIndex,
        kbPatterns,
      ]));
      expect(migratorCtx.inputFiles).not.toContain(paths.migrationPlanFile);
      expect((migratorCtx.payload?.taskScope as Record<string, unknown> | undefined)?.compilationUnit).toBe('core');

      // parity-verifier (initial): prunes index.md, keeps strategy/adjudication/patterns/unit contract/readOnlyContextFiles
      const parityInitialCtx = await readJson<AgentContext>((await builder.buildContext('parity-verifier', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        readOnlyContextFiles: ['src/facade.ts'],
        taskScope: { description: 'Migrate auth', compilationUnit: 'core' },
      })).contextPath);
      expect(parityInitialCtx.inputFiles).toEqual(expect.arrayContaining([
        'src/auth.py',
        'src/auth.ts',
        'src/facade.ts',
        paths.strategyFile,
        paths.adjudicationResultFile,
        unitContractSlice,
        kbPatterns,
      ]));
      expect(parityInitialCtx.inputFiles).not.toContain(kbIndex);

      // parity-verifier (re-check with priorIssues/lastResolution/priorAttempts): prunes strategy.md, patterns.md, index.md; preserves per-unit contract & readOnlyContextFiles
      for (const recheckFields of [
        { priorIssues: [{ severity: 'major', description: 'missing branch' }] },
        { lastResolution: { strategyApplied: 'fix branch', notes: 'added else arm' } },
        { priorAttempts: [{ attempt: 1, unresolvedIssues: ['missing branch'] }] },
      ]) {
        const recheckCtx = await readJson<AgentContext>((await builder.buildContext('parity-verifier', 4, 'task-001', {
          sourceFiles: ['src/auth.py'],
          targetFiles: ['src/auth.ts'],
          readOnlyContextFiles: ['src/facade.ts'],
          taskScope: { description: 'Migrate auth', compilationUnit: 'core' },
          ...recheckFields,
        })).contextPath);
        expect(recheckCtx.inputFiles).toEqual(expect.arrayContaining([
          'src/auth.py',
          'src/auth.ts',
          'src/facade.ts',
          unitContractSlice,
        ]));
        expect(recheckCtx.inputFiles).not.toContain(paths.strategyFile);
        expect(recheckCtx.inputFiles).not.toContain(paths.adjudicationResultFile);
        expect(recheckCtx.inputFiles).not.toContain(kbIndex);
        expect(recheckCtx.inputFiles).not.toContain(kbPatterns);
      }

      // parity-failure-resolver: prunes index.md, preserves strategy, patterns, unit contract & readOnlyContextFiles
      const resolverCtx = await readJson<AgentContext>((await builder.buildContext('parity-failure-resolver', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        readOnlyContextFiles: ['src/facade.ts'],
        attemptNumber: 1,
        taskScope: { description: 'Migrate auth', compilationUnit: 'core' },
      })).contextPath);
      expect(resolverCtx.inputFiles).toEqual(expect.arrayContaining([
        'src/auth.py',
        'src/auth.ts',
        'src/facade.ts',
        paths.strategyFile,
        paths.adjudicationResultFile,
        unitContractSlice,
        kbPatterns,
      ]));
      expect(resolverCtx.inputFiles).not.toContain(kbIndex);
      expect(resolverCtx.payload?.readOnlyContextFiles).toEqual(['src/facade.ts']);

      // test-writer: prunes strategy.md, patterns.md, index.md; preserves per-unit contract & readOnlyContextFiles
      const testWriterCtx = await readJson<AgentContext>((await builder.buildContext('test-writer', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        readOnlyContextFiles: ['src/facade.ts'],
        testType: 'unit' as const,
        taskScope: { description: 'Migrate auth', compilationUnit: 'core' },
      })).contextPath);
      expect(testWriterCtx.inputFiles).toEqual(expect.arrayContaining([
        'src/auth.py',
        'src/auth.ts',
        'src/facade.ts',
        unitContractSlice,
      ]));
      expect(testWriterCtx.inputFiles).not.toContain(paths.strategyFile);
      expect(testWriterCtx.inputFiles).not.toContain(paths.adjudicationResultFile);
      expect(testWriterCtx.inputFiles).not.toContain(kbIndex);
      expect(testWriterCtx.inputFiles).not.toContain(kbPatterns);
      expect(testWriterCtx.payload?.readOnlyContextFiles).toEqual(['src/facade.ts']);
    });

    it('should omit optional adjudication-result.md and patterns.md when absent on disk', async () => {
      const kbIndex = join(paths.knowledgeBaseDir, 'index.md');
      const kbPatterns = join(paths.knowledgeBaseDir, 'patterns.md');
      await ensureDir(paths.artifactsPlanningDir);
      await ensureDir(paths.knowledgeBaseDir);
      await writeFile(paths.strategyFile, '# Strategy\n');
      await writeFile(kbIndex, '# KB Index\n');

      const { contextPath } = await builder.buildContext('parity-verifier', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        taskPlanSlice: '/tmp/slice.md',
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toEqual(expect.arrayContaining([
        'src/auth.py',
        'src/auth.ts',
        '/tmp/slice.md',
        paths.strategyFile,
      ]));
      expect(context.inputFiles).not.toContain(kbIndex);
      expect(context.inputFiles).not.toContain(paths.adjudicationResultFile);
      expect(context.inputFiles).not.toContain(kbPatterns);
      expect(context.inputFiles).not.toContain(paths.migrationPlanFile);
    });

    it('should prioritize nested remediationContext payload for code-migrator when both shapes are provided', async () => {
      const nestedRemediation = {
        failureKind: 'parity',
        failureTarget: { wave: 1, workItemId: 'task-001', check: 'parity' },
        artifactPaths: ['/tmp/parity.md'],
        expectedSuccessCondition: 'Parity delta is minor-or-better',
      };
      const { contextPath } = await builder.buildContext('code-migrator', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        remediationContext: nestedRemediation,
        failureKind: 'command',
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.payload?.remediationContext).toEqual(nestedRemediation);
    });

    it('should route parity-verifier to source + target files', async () => {
      const { contextPath } = await builder.buildContext('parity-verifier', 4, 'task-001', {
        sourceFiles: ['src/auth.py', 'src/session.py'],
        targetFiles: ['src/auth.ts', 'src/session.ts'],
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toEqual(expect.arrayContaining([
        'src/auth.py', 'src/session.py', 'src/auth.ts', 'src/session.ts',
      ]));
      expect(context.payload?.sourceFiles).toEqual(['src/auth.py', 'src/session.py']);
      expect(context.payload?.targetFiles).toEqual(['src/auth.ts', 'src/session.ts']);
      expect(context).not.toHaveProperty('outputPath');
    });

    it('should include taskScope in parity-verifier payload when provided', async () => {
      const { contextPath } = await builder.buildContext('parity-verifier', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        taskScope: {
          description: 'Scaffold auth module with type stubs',
          acceptanceCriteria: ['Function signatures compile'],
          parityChecks: ['API surface only'],
        },
      });
      const context = await readJson<AgentContext>(contextPath);
      const scope = context.payload?.taskScope as Record<string, unknown> | undefined;

      expect(scope).toBeDefined();
      expect(scope?.description).toBe('Scaffold auth module with type stubs');
      expect(scope?.acceptanceCriteria).toEqual(['Function signatures compile']);
      expect(scope?.parityChecks).toEqual(['API surface only']);
    });

    it('should omit taskScope from parity-verifier payload when not provided', async () => {
      const { contextPath } = await builder.buildContext('parity-verifier', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.payload?.taskScope).toBeUndefined();
    });

    it('should route test-writer to every source and target task file', async () => {
      const { contextPath } = await builder.buildContext('test-writer', 4, 'task-001', {
        sourceFiles: ['src/auth.py', 'src/session.py'],
        targetFiles: ['src/auth.ts', 'src/session.ts'],
        testType: 'unit',
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toEqual([
        'src/auth.py', 'src/session.py', 'src/auth.ts', 'src/session.ts',
      ]);
      expect(context.payload?.sourceFiles).toEqual(['src/auth.py', 'src/session.py']);
      expect(context.payload?.targetFiles).toEqual(['src/auth.ts', 'src/session.ts']);
      expect(context.outputPath).toBe('/tmp/target');
    });

    it('should include taskScope in test-writer payload when provided', async () => {
      const { contextPath } = await builder.buildContext('test-writer', 4, 'task-001', {
        targetFiles: ['src/auth.ts'],
        testType: 'unit',
        taskScope: {
          description: 'Migrate auth module login flow',
          acceptanceCriteria: ['Login function returns token on success'],
          parityChecks: ['Login returns equivalent token format'],
        },
      });
      const context = await readJson<AgentContext>(contextPath);
      const scope = context.payload?.taskScope as Record<string, unknown> | undefined;

      expect(scope).toBeDefined();
      expect(scope?.description).toBe('Migrate auth module login flow');
      expect(scope?.acceptanceCriteria).toEqual(['Login function returns token on success']);
    });

    it('should set test-writer outputPath to target root, not a subdirectory', async () => {
      const { contextPath } = await builder.buildContext('test-writer', 4, 'task-001', {
        targetFiles: ['src/auth.ts'],
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.outputPath).toBe('/tmp/target');
      expect(context.outputPath).not.toContain('__tests__');
    });

    it('should include parityReport in test-writer inputFiles when provided', async () => {
      const { contextPath } = await builder.buildContext('test-writer', 4, 'task-001', {
        targetFiles: ['src/auth.ts'],
        parityReport: '/tmp/parity/auth-report.md',
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toContain('src/auth.ts');
      expect(context.inputFiles).toContain('/tmp/parity/auth-report.md');
      expect(context.outputPath).toBe('/tmp/target');
    });

    it('should default test-writer testType to unit when not specified', async () => {
      const { contextPath } = await builder.buildContext('test-writer', 4, 'task-001', {
        targetFiles: ['src/auth.ts'],
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.payload?.testType).toBe('unit');
    });

    it('should route Phase 6 per-suite test-writer with e2eSuiteBrief payload', async () => {
      const suiteBrief = {
        id: 'suite-001',
        name: 'Auth E2E',
        purpose: 'Validate authentication workflows end-to-end',
        targetFiles: ['/tmp/target/src/auth.ts', '/tmp/target/src/session.ts'],
        kbReferences: ['kb/auth.md', 'kb/session.md'],
        framework: 'vitest',
        outputLocation: '/tmp/target/tests/e2e/auth',
        scenarios: ['Login flow', 'Token refresh', 'Logout'],
      };
      const { contextPath } = await builder.buildContext('test-writer', 6, 'suite-001', {
        e2eSuiteBrief: suiteBrief,
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toContain('/tmp/target/src/auth.ts');
      expect(context.inputFiles).toContain('/tmp/target/src/session.ts');
      expect(context.inputFiles).toContain('kb/auth.md');
      expect(context.inputFiles).toContain('kb/session.md');
      expect(context.outputPath).toBe('/tmp/target/tests/e2e/auth');
      expect(context.payload?.testType).toBe('e2e');
      const e2eSuiteBrief = context.payload?.e2eSuiteBrief as Record<string, unknown> | undefined;
      expect(e2eSuiteBrief).toBeDefined();
      expect(e2eSuiteBrief?.name).toBe('Auth E2E');
      expect(e2eSuiteBrief?.scenarios).toEqual([
        'Login flow', 'Token refresh', 'Logout',
      ]);
    });

    it('should fall back to target outputPath when e2eSuiteBrief has no outputLocation', async () => {
      const suiteBrief = {
        id: 'suite-002',
        name: 'Payments E2E',
        purpose: 'Validate payment processing',
        targetFiles: ['/tmp/target/src/payments.ts'],
        kbReferences: [],
        framework: 'vitest',
        outputLocation: '',
        scenarios: ['Charge card'],
      };
      const { contextPath } = await builder.buildContext('test-writer', 6, 'suite-002', {
        e2eSuiteBrief: suiteBrief,
      });
      const context = await readJson<AgentContext>(contextPath);

      // Empty outputLocation falls back to target outputPath
      expect(context.outputPath).toBe('/tmp/target');
    });

    it('should resolve relative E2E output locations inside target.outputPath', async () => {
      const { contextPath } = await builder.buildContext('test-writer', 6, 'suite-relative', {
        e2eSuiteBrief: {
          id: 'suite-relative', name: 'Relative', targetFiles: [], kbReferences: [],
          outputLocation: 'tests/e2e/relative.ts', scenarios: [],
        },
      });
      const context = await readJson<AgentContext>(contextPath);
      expect(context.outputPath).toBe('/tmp/target/tests/e2e/relative.ts');
    });

    it('should reject E2E output locations outside target.outputPath', async () => {
      await expect(builder.buildContext('test-writer', 6, 'suite-escape', {
        e2eSuiteBrief: {
          id: 'suite-escape', name: 'Escape', targetFiles: [], kbReferences: [],
          outputLocation: '../outside.ts', scenarios: [],
        },
      })).rejects.toThrow('escapes target.outputPath');
    });

    it('should not change Phase 4 test-writer context when e2eSuiteBrief is absent', async () => {
      const { contextPath } = await builder.buildContext('test-writer', 4, 'task-001', {
        targetFiles: ['src/auth.ts'],
        testType: 'unit',
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toContain('src/auth.ts');
      expect(context.payload?.testType).toBe('unit');
      expect(context.payload?.e2eSuiteBrief).toBeUndefined();
    });

    it('should default to empty inputFiles when e2eSuiteBrief has non-array targetFiles and kbReferences', async () => {
      const suiteBrief = {
        id: 'suite-bad',
        name: 'Bad Brief',
        targetFiles: 'not-an-array',
        kbReferences: 42,
        outputLocation: '/tmp/target/tests/e2e/bad',
      };
      const { contextPath } = await builder.buildContext('test-writer', 6, 'suite-bad', {
        e2eSuiteBrief: suiteBrief,
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toEqual([]);
      expect(context.payload?.testType).toBe('e2e');
      expect(context.outputPath).toBe('/tmp/target/tests/e2e/bad');
    });

    it('should fall through to Phase 4 path when e2eSuiteBrief is not a record', async () => {
      const { contextPath } = await builder.buildContext('test-writer', 6, 'suite-str', {
        e2eSuiteBrief: 'not-an-object',
        targetFiles: ['src/payments.ts'],
      });
      const context = await readJson<AgentContext>(contextPath);

      // Falls through to the Phase 4 unit-test path
      expect(context.inputFiles).toContain('src/payments.ts');
      expect(context.payload?.testType).toBe('unit');
      expect(context.payload?.e2eSuiteBrief).toBeUndefined();
    });

    it('should propagate taskId in e2e suite brief payload', async () => {
      const suiteBrief = {
        id: 'suite-tid',
        name: 'TaskId Test',
        targetFiles: ['/tmp/target/src/app.ts'],
        kbReferences: [],
        outputLocation: '/tmp/target/tests/e2e/app',
        scenarios: ['Boot'],
      };
      const { contextPath } = await builder.buildContext('test-writer', 6, 'suite-tid', {
        e2eSuiteBrief: suiteBrief,
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.payload?.taskId).toBe('suite-tid');
      expect(context.taskId).toBe('suite-tid');
    });

    it('should produce empty inputFiles when e2eSuiteBrief has empty targetFiles and kbReferences', async () => {
      const suiteBrief = {
        id: 'suite-empty',
        name: 'Empty Arrays',
        targetFiles: [],
        kbReferences: [],
        outputLocation: '/tmp/target/tests/e2e/empty',
        scenarios: [],
      };
      const { contextPath } = await builder.buildContext('test-writer', 6, 'suite-empty', {
        e2eSuiteBrief: suiteBrief,
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toEqual([]);
      expect(context.outputPath).toBe('/tmp/target/tests/e2e/empty');
      expect(context.payload?.testType).toBe('e2e');
    });

    it('should route parity-failure-resolver with source/target (no failureReport in inputFiles)', async () => {
      const { contextPath } = await builder.buildContext('parity-failure-resolver', 4, 'task-001', {
        failureReport: '/tmp/failure.md',
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        kbEntry: 'kb/auth.md',
        attemptNumber: 2,
      });
      const context = await readJson<AgentContext>(contextPath);

      // failureReport is passed via payload, not inputFiles
      expect(context.inputFiles).not.toContain('/tmp/failure.md');
      expect(context.inputFiles).toContain('src/auth.py');
      expect(context.inputFiles).toContain('src/auth.ts');
      expect(context.outputPath).toBe('/tmp/target');
    });

    it('should include taskScope in parity-failure-resolver payload when provided', async () => {
      const { contextPath } = await builder.buildContext('parity-failure-resolver', 4, 'task-001', {
        failureReport: 'Parity failed',
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        kbEntry: 'kb/auth.md',
        attemptNumber: 1,
        taskScope: {
          description: 'Scaffold auth module',
          acceptanceCriteria: ['Signatures compile'],
          parityChecks: ['API surface matches'],
        },
      });
      const context = await readJson<AgentContext>(contextPath);
      const scope = context.payload?.taskScope as Record<string, unknown> | undefined;

      expect(scope).toBeDefined();
      expect(scope?.description).toBe('Scaffold auth module');
      expect(scope?.acceptanceCriteria).toEqual(['Signatures compile']);
      expect(scope?.parityChecks).toEqual(['API surface matches']);
    });

    it('should include taskScope in code-migrator payload when provided', async () => {
      const { contextPath } = await builder.buildContext('code-migrator', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        kbEntry: 'kb/auth.md',
        taskScope: {
          description: 'Migrate auth login',
          acceptanceCriteria: ['Login/logout parity'],
          parityChecks: ['Token format matches'],
        },
      });
      const context = await readJson<AgentContext>(contextPath);
      const scope = context.payload?.taskScope as Record<string, unknown> | undefined;

      expect(scope).toBeDefined();
      expect(scope?.description).toBe('Migrate auth login');
      expect(scope?.acceptanceCriteria).toEqual(['Login/logout parity']);
    });

    it('should omit taskScope from code-migrator payload when not provided', async () => {
      const { contextPath } = await builder.buildContext('code-migrator', 4, 'task-001', {
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.payload?.taskScope).toBeUndefined();
    });

    it('should preserve remediation payload fields in parity-failure-resolver payload', async () => {
      const { contextPath } = await builder.buildContext('parity-failure-resolver', 4, 'task-001', {
        failureReport: '/tmp/failure.md',
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        kbEntry: 'kb/auth.md',
        attemptNumber: 2,
        failureKind: 'command',
        failureTarget: { wave: 2, workItemId: 'task-001', check: 'test' },
        artifactPaths: ['/tmp/failure.md', '/tmp/test.log'],
        expectedSuccessCondition: 'Test command exits with code 0',
      });
      const context = await readJson<AgentContext>(contextPath);
      const remediation = context.payload?.remediationContext as Record<string, unknown> | undefined;

      expect(context.inputFiles).not.toContain('/tmp/failure.md');
      expect(context.inputFiles).toContain('src/auth.py');
      expect(context.inputFiles).toContain('src/auth.ts');
      expect(context.payload?.attemptNumber).toBe(2);
      expect(remediation?.failureKind).toBe('command');
      expect(remediation?.expectedSuccessCondition).toBe('Test command exits with code 0');
    });

    it('should keep inline failure text in payload and exclude it from inputFiles', async () => {
      const inlineFailure = [
        'test command failed (exit code 101):',
        'error[E0601]: `main` function not found in crate `common`',
        ' --> examples/common.rs:256:2',
      ].join('\n');

      const { contextPath } = await builder.buildContext('parity-failure-resolver', 4, 'wave-1', {
        failureReport: inlineFailure,
        failureType: 'test',
        sourceFiles: ['examples/common.h'],
        targetFiles: ['examples/common.rs'],
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).not.toContain(inlineFailure);
      expect(context.inputFiles).toContain('examples/common.h');
      expect(context.inputFiles).toContain('examples/common.rs');
      expect(context.payload?.failureReport).toBe(inlineFailure);
      expect(context.payload?.failureType).toBe('test');
    });

    it('should support legacy remediation alias in parity-failure-resolver payload', async () => {
      const { contextPath } = await builder.buildContext('parity-failure-resolver', 4, 'task-001', {
        failureReport: '/tmp/failure.md',
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        remediation: {
          failureKind: 'build',
          failureTarget: { wave: 2, workItemId: 'task-001', check: 'build' },
          artifactPaths: ['/tmp/build.log'],
          expectedSuccessCondition: 'Build command exits with code 0',
        },
      });
      const context = await readJson<AgentContext>(contextPath);
      const remediation = context.payload?.remediationContext as Record<string, unknown> | undefined;

      expect(remediation?.failureKind).toBe('build');
      expect(remediation?.failureSummary).toBeUndefined();
    });

    it('should omit remediationContext when nested remediation payload is not an object', async () => {
      const { contextPath } = await builder.buildContext('parity-failure-resolver', 4, 'task-001', {
        failureReport: '/tmp/failure.md',
        sourceFiles: ['src/auth.py'],
        targetFiles: ['src/auth.ts'],
        remediationContext: 'invalid-remediation-shape',
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.payload?.remediationContext).toBeUndefined();
    });

    it('should route final-parity-checker to source + output + existing planning artifacts (excluding nonexistent migration-plan.md)', async () => {
      await ensureDir(paths.artifactsPlanningDir);
      await writeFile(paths.strategyFile, '# Strategy\n', 'utf-8');
      const contractsFile = join(paths.artifactsPlanningDir, 'interface-contracts.md');
      await writeFile(contractsFile, '# Contracts\n', 'utf-8');

      const { contextPath } = await builder.buildContext('final-parity-checker', 5);
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toContain('/tmp/source');
      expect(context.inputFiles).toContain('/tmp/target');
      expect(context.inputFiles).toContain(paths.strategyFile);
      expect(context.inputFiles).toContain(contractsFile);
      expect(context.inputFiles).not.toContain(paths.migrationPlanFile);
      expect(context).not.toHaveProperty('outputPath');
    });

    it('should scope final-parity-checker to unit sourceFiles, targetPath, and per-unit contract slice when payload.scope is provided', async () => {
      await ensureDir(join(paths.artifactsPlanningDir, 'contracts'));
      await writeFile(paths.strategyFile, '# Strategy\n', 'utf-8');
      const unitSlice = join(paths.artifactsPlanningDir, 'contracts', 'core.md');
      await writeFile(unitSlice, '# Core Contracts\n', 'utf-8');

      const { contextPath } = await builder.buildContext('final-parity-checker', 5, 'core', {
        scope: {
          unitId: 'core',
          unitName: 'Core Library',
          targetPath: 'crates/core',
          sourceFiles: ['src/core.c', '/tmp/source/src/util.c'],
        },
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.taskId).toBe('core');
      expect(context.inputFiles).toContain('/tmp/source/src/core.c');
      expect(context.inputFiles).toContain('/tmp/source/src/util.c');
      expect(context.inputFiles).toContain('/tmp/target/crates/core');
      expect(context.inputFiles).toContain(paths.strategyFile);
      expect(context.inputFiles).toContain(unitSlice);
      expect(context.inputFiles).not.toContain(paths.migrationPlanFile);
      expect(context.inputFiles).not.toContain('/tmp/source');
      expect(context.inputFiles).not.toContain('/tmp/target');
      expect(context.payload?.scope).toEqual({
        unitId: 'core',
        unitName: 'Core Library',
        targetPath: 'crates/core',
        sourceFiles: ['src/core.c', '/tmp/source/src/util.c'],
      });
      expect(context).not.toHaveProperty('outputPath');
    });

    it('should route knowledge-builder chunkScope and synthesisOnly payloads with scoped inputFiles', async () => {
      const { contextPath: chunkPath } = await builder.buildContext('knowledge-builder', 2, 'kb-chunk-0', {
        moduleGroups: [{ id: 'auth', files: ['src/auth.py'], lines: 500, symbolCount: 10 }],
        chunkScope: { chunkId: 'kb-chunk-0', moduleIds: ['auth'], files: ['src/auth.py'] },
      });
      const chunkCtx = await readJson<AgentContext>(chunkPath);
      expect(chunkCtx.inputFiles).toContain('/tmp/source/src/auth.py');
      expect(chunkCtx.inputFiles).toContain(paths.dependencySummaryFile);
      expect(chunkCtx.inputFiles).not.toContain('/tmp/source');

      const { contextPath: synthPath } = await builder.buildContext('knowledge-builder', 2, 'kb-synthesis', {
        synthesisOnly: true,
        moduleDocs: ['/tmp/kb/modules/auth.md'],
      });
      const synthCtx = await readJson<AgentContext>(synthPath);
      expect(synthCtx.inputFiles).toEqual(['/tmp/kb/modules/auth.md', paths.dependencySummaryFile]);
      expect(synthCtx.payload?.synthesisOnly).toBe(true);
    });

    it('should route e2e-test-crafter to KB architecture docs', async () => {
      const { contextPath } = await builder.buildContext('e2e-test-crafter', 6);
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles.some((f: string) => f.includes('architecture.md'))).toBe(true);
      expect(context.inputFiles.some((f: string) => f.includes('integrations.md'))).toBe(true);
      expect(context.outputPath).toBeUndefined();
    });

    it('should route documentation-writer to KB + existing planning artifacts (excluding nonexistent migration-plan.md)', async () => {
      await ensureDir(paths.artifactsPlanningDir);
      await writeFile(paths.strategyFile, '# Strategy\n', 'utf-8');
      const contractsFile = join(paths.artifactsPlanningDir, 'interface-contracts.md');
      await writeFile(contractsFile, '# Contracts\n', 'utf-8');

      const { contextPath } = await builder.buildContext('documentation-writer', 6);
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles.some((f: string) => f.includes('knowledge-base'))).toBe(true);
      expect(context.inputFiles).toContain(paths.strategyFile);
      expect(context.inputFiles).toContain(contractsFile);
      expect(context.inputFiles).not.toContain(paths.migrationPlanFile);
      // No longer includes final-parity-report.md — structured data only
      expect(context.inputFiles.every((f: string) => !f.includes('final-parity-report.md'))).toBe(true);
      expect(context.outputPath).toContain('docs');
    });

    it('should route idiomatic-reviewer to target output dir', async () => {
      const { contextPath } = await builder.buildContext('idiomatic-reviewer', 7, 'all');
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toContain('/tmp/target');
      expect(context).not.toHaveProperty('outputPath');
    });

    it('should round-trip an idiomatic-refactorer task and include every task file', async () => {
      const task = {
        id: 'idiomatic-1',
        name: 'Use array combinators',
        description: 'Apply related collection idioms',
        files: ['src/utils.ts', 'src/session.ts'],
        issues: [{
          file: 'src/utils.ts', location: '42-58',
          issue: 'Uses manual loop', suggestion: 'Use map()',
        }],
        dependencies: [],
      };
      const { contextPath } = await builder.buildContext('idiomatic-refactorer', 7, task.id, {
        task,
      });
      const context = await readJson<AgentContext>(contextPath);

      expect(context.inputFiles).toEqual([
        '/tmp/target/src/utils.ts', '/tmp/target/src/session.ts',
      ]);
      expect(context.outputPath).toBe('/tmp/target');
      expect(context.payload?.task).toEqual(task);
    });

    it('should honor idiomatic-reviewer target scopes', async () => {
      const { contextPath } = await builder.buildContext('idiomatic-reviewer', 7, 'core', {
        scope: { unitId: 'core', targetPath: 'src/core' },
      });
      const context = await readJson<AgentContext>(contextPath);
      expect(context.inputFiles).toEqual(['/tmp/target/src/core']);
      expect(context.payload?.scope).toEqual({ unitId: 'core', targetPath: 'src/core' });
    });

    it('should route interface-contract-designer to unit targetPath with planning inputs and upstreamContracts', async () => {
      await ensureDir(paths.artifactsAdjudicationDir);
      await writeFile(paths.adjudicationResultFile, '# Adjudication\n');
      const unit = {
        id: 'dict',
        name: 'Dictionary Builder',
        targetPath: 'crates/zstd-dict',
        sourceFiles: ['lib/dictBuilder/zdict.c'],
        dependsOn: ['core'],
      };
      const upstreamContracts = [
        {
          unitId: 'core',
          unitName: 'Core',
          targetPath: 'crates/zstd-core',
          dependsOn: [],
          outputFiles: ['crates/zstd-core/src/lib.rs'],
          contracts: [
            {
              name: 'ZstdError',
              kind: 'error' as const,
              modulePath: 'crates/zstd-core/src/error.rs',
              signature: 'pub enum ZstdError { Corruption }',
            },
          ],
          errorTypes: ['ZstdError'],
        },
      ];
      const { contextPath, outputPath } = await builder.buildContext(
        'interface-contract-designer',
        3,
        'contract-dict',
        { unit, upstreamContracts },
      );
      const context = await readJson<AgentContext>(contextPath);

      expect(outputPath).toBe('/tmp/target/crates/zstd-dict');
      expect(context.outputPath).toBe('/tmp/target/crates/zstd-dict');
      expect(context.inputFiles).toEqual(expect.arrayContaining([
        paths.strategyFile,
        join(paths.knowledgeBaseDir, 'index.md'),
        paths.dependencySummaryFile,
        paths.adjudicationResultFile,
      ]));
      expect(context.payload?.unit).toEqual(unit);
      expect(context.payload?.upstreamContracts).toEqual(upstreamContracts);
      expect(context.payload?.dependencySummaryPath).toBe(paths.dependencySummaryFile);
    });

    it.each(ALL_AGENT_NAMES)('should preserve caller payload for explicit %s context mapping', async (agent) => {
      const phaseByAgent: Partial<Record<typeof agent, 0 | 2 | 3 | 4 | 5 | 6 | 7>> = {
        'knowledge-builder': 2, 'migration-planner': 3, adjudicator: 3,
        'interface-contract-designer': 3,
        'code-migrator': 4, 'parity-verifier': 4, 'test-writer': 4,
        'parity-failure-resolver': 4, 'final-parity-checker': 5,
        'e2e-test-crafter': 6, 'documentation-writer': 6,
        'idiomatic-reviewer': 7, 'idiomatic-planner': 7, 'idiomatic-refactorer': 7,
      };
      const payload = {
        callerMarker: agent,
        ...(agent === 'interface-contract-designer'
          ? { unit: { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] } }
          : {}),
        ...(agent === 'idiomatic-planner' ? { reviewFindings: { issues: [] } } : {}),
        ...(agent === 'idiomatic-refactorer' ? { task: { files: ['src/a.ts'] } } : {}),
      };
      const { contextPath, outputPath } = await builder.buildContext(agent, phaseByAgent[agent] ?? 0, 'contract', payload);
      const context = await readJson<AgentContext>(contextPath);
      expect(context.agent).toBe(agent);
      expect(context.payload?.callerMarker).toBe(agent);
      expect(() => AGENT_REGISTRY[agent].contextSchema.parse(context)).not.toThrow();
      const scenario = AGENT_REGISTRY[agent];
      if (scenario.artifactPolicy === 'structured-only' && !scenario.capabilities.includes('write')) {
        expect(context).not.toHaveProperty('outputPath');
        expect(scenario.contextSchema.safeParse({ ...context, outputPath }).success).toBe(false);
      } else {
        expect(context.outputPath).toBe(outputPath);
      }
    });

  });

  // ─── Guidance Propagation ──────────────────────────────────────────

  describe('Guidance Propagation', () => {
    it('should include guidance in context when config has guidance', async () => {
      const config = createMockConfig({
        guidance: ['Do not use wrapper crates', 'Write native Rust port'],
      });
      const guidanceBuilder = new ContextBuilder(config, progressDir, paths);

      const { contextPath } = await guidanceBuilder.buildContext('code-migrator', 4, 'task-001');
      const context = await readJson<AgentContext>(contextPath);

      expect(context.guidance).toEqual(['Do not use wrapper crates', 'Write native Rust port']);
    });

    it('should inject buildProfiles and nonCodeAssets into agent contexts when configured in config.source', async () => {
      const config = createMockConfig({
        source: {
          path: '/tmp/source',
          language: 'c',
          buildProfiles: [
            {
              name: 'portable-scalar',
              defines: ['ZSTD_DISABLE_ASM=1'],
              platform: 'linux-x86_64',
              notes: 'Fallback without AVX2 intrinsics',
            },
          ],
          nonCodeAssets: [
            {
              path: 'tests/corpus',
              kind: 'corpus',
              targetPath: 'tests/fixtures/corpus',
              notes: 'Golden compression vectors',
            },
          ],
        },
      });
      const enrichedBuilder = new ContextBuilder(config, progressDir, paths);

      for (const [agent, phase, taskId] of [
        ['migration-planner', 3, undefined],
        ['code-migrator', 4, 'task-001'],
        ['e2e-test-crafter', 6, undefined],
      ] as const) {
        const { contextPath } = await enrichedBuilder.buildContext(agent, phase, taskId);
        const context = await readJson<AgentContext>(contextPath);
        expect(context.buildProfiles).toEqual([
          {
            name: 'portable-scalar',
            defines: ['ZSTD_DISABLE_ASM=1'],
            platform: 'linux-x86_64',
            notes: 'Fallback without AVX2 intrinsics',
          },
        ]);
        expect(context.nonCodeAssets).toEqual([
          {
            path: 'tests/corpus',
            kind: 'corpus',
            targetPath: 'tests/fixtures/corpus',
            notes: 'Golden compression vectors',
          },
        ]);
      }

      // Omitted when not configured
      const { contextPath: plainPath } = await builder.buildContext('migration-planner', 3);
      const plainContext = await readJson<AgentContext>(plainPath);
      expect(plainContext.buildProfiles).toBeUndefined();
      expect(plainContext.nonCodeAssets).toBeUndefined();
    });

    it('should omit guidance from context when config has no guidance', async () => {
      const { contextPath } = await builder.buildContext('code-migrator', 4, 'task-001');
      const context = await readJson<AgentContext>(contextPath);

      expect(context.guidance).toBeUndefined();
    });

    it('should omit guidance from context when config guidance is empty array', async () => {
      const config = createMockConfig({ guidance: [] });
      const emptyGuidanceBuilder = new ContextBuilder(config, progressDir, paths);

      const { contextPath } = await emptyGuidanceBuilder.buildContext('migration-planner', 4);
      const context = await readJson<AgentContext>(contextPath);

      expect(context.guidance).toBeUndefined();
    });

    it('should propagate guidance to all agent types', async () => {
      const config = createMockConfig({
        guidance: ['No FFI bindings allowed'],
      });
      const guidanceBuilder = new ContextBuilder(config, progressDir, paths);

      for (const agent of ['migration-planner', 'code-migrator', 'parity-verifier'] as const) {
        const { contextPath } = await guidanceBuilder.buildContext(agent, 1, 'task-001');
        const context = await readJson<AgentContext>(contextPath);
        expect(context.guidance).toEqual(['No FFI bindings allowed']);
      }
    });
  });
});
