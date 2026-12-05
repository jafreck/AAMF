/**
 * Shared mock factory for flow step unit tests.
 *
 * Builds a complete MigrationFlowContext with sensible test defaults
 * and a FlowExecutionContext wrapper that step functions expect.
 */
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import pLimit from 'p-limit';
import type { MigrationFlowContext } from '../../src/flow/context.js';
import type { FlowExecutionContext } from '@cadre-dev/framework/flow';
import { CheckpointManager } from '../../src/core/checkpoint.js';
import { ProgressWriter } from '../../src/core/progress.js';
import { TokenTracker } from '../../src/budget/token-tracker.js';
import { CostEstimator } from '../../src/budget/cost-estimator.js';
import { MetricsCollector } from '../../src/observability/metrics-collector.js';
import { ReportGenerator } from '../../src/observability/report-generator.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { ContextBuilder } from '../../src/agents/context-builder.js';
import { ensureDir } from '../../src/util/fs.js';
import { TargetChangeSetManager } from '../../src/core/target-change-set.js';
import { RoutingBudgetTracker } from '../../src/flow/steps/model-routing.js';
import {
  createMockConfig,
  createMockLauncher,
  createFailingLauncher,
  createSilentLogger,
  makeAgentResult,
  MockAgentLauncher,
  makeTask,
} from './mocks.js';
import type { AgentInvocation, AgentResult, MigrationTask } from '../../src/agents/types.js';

// Re-export so test files only need one import
export {
  createMockConfig,
  createMockLauncher,
  createFailingLauncher,
  createSilentLogger,
  makeAgentResult,
  MockAgentLauncher,
  makeTask,
};

// ─── Default Tasks ──────────────────────────────────────────────────────────

export const DEFAULT_PLANNING_TASKS: MigrationTask[] = [
  {
    id: 'task-001', name: 'User Auth Module',
    sourceFiles: ['src/task-001.py'], targetFiles: ['src/task-001.ts'],
    knowledgeBaseRef: 'kb/task-001.md', dependencies: [],
    complexity: 'moderate', description: 'Migrate auth module',
    acceptanceCriteria: ['works'], parityChecks: ['matches'],
    lineRange: { start: 1, end: 200 },
  },
  {
    id: 'task-002', name: 'Database Layer',
    sourceFiles: ['src/task-002.py'], targetFiles: ['src/task-002.ts'],
    knowledgeBaseRef: 'kb/task-002.md', dependencies: ['task-001'],
    complexity: 'moderate', description: 'Migrate database layer',
    acceptanceCriteria: ['works'], parityChecks: ['matches'],
    lineRange: { start: 1, end: 200 },
  },
];

export const SINGLE_AUTH_TASK: MigrationTask = {
  id: 'task-001', name: 'Auth Module',
  sourceFiles: ['src/auth.py'], targetFiles: ['src/auth.ts'],
  knowledgeBaseRef: 'kb/auth.md', dependencies: [],
  complexity: 'simple', description: 'Migrate auth',
  acceptanceCriteria: ['works'], parityChecks: ['matches'],
  lineRange: { start: 1, end: 200 },
};

// ─── Parity output wrappers ────────────────────────────────────────────────

export function withParityPassOutput(
  fn: (inv: AgentInvocation) => Promise<AgentResult>,
): (inv: AgentInvocation) => Promise<AgentResult> {
  return async (inv: AgentInvocation): Promise<AgentResult> => {
    const result = await fn(inv);
    if (inv.agent === 'parity-verifier' && inv.workItemId) {
      if (!result.extensions.structuredOutput || !(result.extensions.structuredOutput as any).parity) {
        result.extensions.structuredOutput = {
          ...(result.extensions.structuredOutput ?? {}),
          agent: 'parity-verifier', status: 'completed', taskId: inv.workItemId,
          parity: 'pass', issues: [],
        };
        result.extensions.outputParsed = true;
      }
    }
    if (inv.agent === 'final-parity-checker') {
      if (!result.extensions.structuredOutput || !Array.isArray((result.extensions.structuredOutput as any).fixes)) {
        const scopeId = inv.workItemId || 'whole-repo';
        result.extensions.structuredOutput = {
          ...(result.extensions.structuredOutput ?? {}),
          fixes: [],
          coverage: [
            {
              scopeId,
              status: 'passed',
              evidence: `Verified assigned scope ${scopeId}`,
            },
          ],
        };
        result.extensions.outputParsed = true;
      }
    }
    if (inv.agent === 'idiomatic-reviewer') {
      if (!result.extensions.structuredOutput || !Array.isArray((result.extensions.structuredOutput as any).issues)) {
        result.extensions.structuredOutput = { ...(result.extensions.structuredOutput ?? {}), issues: [] };
        result.extensions.outputParsed = true;
      }
    }
    if (inv.agent === 'e2e-test-crafter' && result.success) {
      if (!result.extensions.structuredOutput || !Array.isArray((result.extensions.structuredOutput as any).suites)) {
        result.extensions.structuredOutput = {
          ...(result.extensions.structuredOutput ?? {}),
          status: 'completed',
          outputFiles: [],
          suites: [
            {
              id: 'suite-001',
              name: 'Default E2E Suite',
              purpose: 'Default test suite',
              targetFiles: ['src/task-001.ts'],
              kbReferences: ['kb/task-001.md'],
              framework: 'vitest',
              outputLocation: 'tests/suite-001.test.ts',
              scenarios: ['happy path'],
            },
          ],
        };
        result.extensions.outputParsed = true;
      }
    }
    return result;
  };
}

export function withParityOutput(
  fn: (inv: AgentInvocation) => Promise<AgentResult>,
  overrides: Record<string, { parity: string; issues: Array<{ severity: string; description: string; details: string; sourceLocation: string; targetLocation?: string }> }>,
): (inv: AgentInvocation) => Promise<AgentResult> {
  return async (inv: AgentInvocation): Promise<AgentResult> => {
    const result = await fn(inv);
    if (inv.agent === 'parity-verifier' && inv.workItemId) {
      const override = overrides[inv.workItemId];
      if (override) {
        result.extensions.structuredOutput = {
          ...(result.extensions.structuredOutput ?? {}),
          agent: 'parity-verifier', status: 'completed', taskId: inv.workItemId,
          parity: override.parity, issues: override.issues,
        };
        result.extensions.outputParsed = true;
      } else if (!result.extensions.structuredOutput || !(result.extensions.structuredOutput as any).parity) {
        result.extensions.structuredOutput = {
          ...(result.extensions.structuredOutput ?? {}),
          agent: 'parity-verifier', status: 'completed', taskId: inv.workItemId,
          parity: 'pass', issues: [],
        };
        result.extensions.outputParsed = true;
      }
    }
    return result;
  };
}

// ─── File helpers ────────────────────────────────────────────────────────────

export async function writePhase3PlanningArtifacts(
  progressDir: string,
  tasks: MigrationTask[] = DEFAULT_PLANNING_TASKS,
): Promise<void> {
  const planningDir = join(progressDir, 'artifacts', 'planning');
  await mkdir(planningDir, { recursive: true });
  await writeFile(join(planningDir, 'tasks-merged.json'), JSON.stringify(tasks, null, 2));
}

export async function writeE2eTestPlan(
  planningDir: string,
  suites: Array<{ id: string; name: string; purpose?: string; framework?: string; outputLocation?: string; scenarios?: string[] }>,
): Promise<void> {
  await mkdir(planningDir, { recursive: true });
  const normalized = suites.map(suite => ({
    id: suite.id,
    name: suite.name,
    purpose: suite.purpose ?? 'Test suite',
    targetFiles: [`src/${suite.id}.ts`],
    kbReferences: [`kb/${suite.id}.md`],
    framework: suite.framework ?? 'vitest',
    outputLocation: suite.outputLocation ?? `tests/${suite.id}`,
    scenarios: suite.scenarios ?? ['basic test'],
  }));
  await writeFile(join(planningDir, 'e2e-test-plan.json'), JSON.stringify(normalized, null, 2));
}

// ─── Mock Flow Context Builder ──────────────────────────────────────────────

export interface FlowTestEnv {
  tempDir: string;
  progressDir: string;
  ctx: MigrationFlowContext;
  flowCtx: FlowExecutionContext<MigrationFlowContext>;
  mockLauncher: MockAgentLauncher;
  logger: ReturnType<typeof createSilentLogger>;
  checkpoint: CheckpointManager;
  progress: ProgressWriter;
  cleanup: () => Promise<void>;
}

/**
 * Build a complete MigrationFlowContext and a FlowExecutionContext wrapper
 * for testing individual step functions.
 *
 * Usage:
 *   const env = await setupFlowTest(launcherFn);
 *   const result = await someStepFunction(env.flowCtx);
 *   await env.cleanup();
 */
export async function setupFlowTest(
  launcherFn: (inv: AgentInvocation) => Promise<AgentResult>,
  configOverrides?: Parameters<typeof createMockConfig>[0],
): Promise<FlowTestEnv> {
  const tempDir = await mkdtemp(join(tmpdir(), 'aamf-flow-test-'));
  const config = createMockConfig({
    ...configOverrides,
    agent: {
      ...configOverrides?.agent,
      rateLimitBackoff: {
        initialDelayMs: 0,
        maxDelayMs: 0,
        ...configOverrides?.agent?.rateLimitBackoff,
      },
    },
    target: {
      ...configOverrides?.target,
      outputPath:
        !configOverrides?.target?.outputPath || configOverrides.target.outputPath === '/tmp/target'
          ? join(tempDir, 'target')
          : configOverrides.target.outputPath,
    },
  });
  const logger = createSilentLogger(tempDir);
  const paths = buildRuntimePaths(tempDir, config.projectName);

  // Create directory structure
  await ensureDir(paths.root);
  await ensureDir(paths.stateDir);
  await ensureDir(paths.artifactsDir);
  await ensureDir(paths.artifactsPlanningDir);
  await ensureDir(paths.artifactsContextsDir);
  await ensureDir(paths.metricsDir);
  await ensureDir(paths.logsAgentsDir);
  await ensureDir(paths.logsCommandsDir);
  await ensureDir(paths.reportsDir);
  await ensureDir(paths.reportsObservabilityDir);

  const checkpoint = new CheckpointManager(paths.root, logger);
  await checkpoint.load(config.projectName);

  const progress = new ProgressWriter(paths.progressReportFile);
  await progress.initialize(config);

  const mockLauncher = new MockAgentLauncher(withParityPassOutput(launcherFn));
  const tokenTracker = new TokenTracker();
  const costEstimator = new CostEstimator();
  const metricsCollector = new MetricsCollector();
  const reportGenerator = new ReportGenerator();

  const contextBuilder = new ContextBuilder(config, paths.root, paths);

  const ctx: MigrationFlowContext = {
    config,
    projectRoot: tempDir,
    runId: 'test-run-id',
    paths,
    signal: new AbortController().signal,
    checkpoint,
    launcher: mockLauncher,
    progress,
    logger,
    tokenTracker,
    costEstimator,
    metricsCollector,
    reportGenerator,
    contextBuilder,
    buildLimiter: pLimit(1),
    gitLimiter: pLimit(1),
    targetChanges: new TargetChangeSetManager(config.target.outputPath, paths.stateDir, logger),
    terminateActiveProcesses: async () => undefined,
    kbServer: undefined,
    embedder: undefined,
    peakConcurrency: 0,
    parityResults: new Map(),
    routingBudget: new RoutingBudgetTracker(),
    phase4Snapshot: undefined,
  };

  // Wrap in a FlowExecutionContext
  const flowCtx: FlowExecutionContext<MigrationFlowContext> = {
    context: ctx,
    flowId: 'aamf-migration',
    executionId: 'aamf-migration/test-node',
    executionPath: ['aamf-migration', 'test-node'],
    attempt: 1,
    startedAt: new Date().toISOString(),
    signal: new AbortController().signal,
    outputs: {},
    executionOutputs: {},
    getStepOutput: () => undefined,
    getExecutionOutput: () => undefined,
    getCheckpointMetadata: () => undefined,
    setCheckpointMetadata: () => undefined,
  };

  const cleanup = async () => {
    await logger.flush();
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
  };

  return { tempDir, progressDir: paths.root, ctx, flowCtx, mockLauncher, logger, checkpoint, progress, cleanup };
}

/**
 * Convenience: set up a flow test env with tasks pre-loaded for Phase 4+.
 */
export async function setupFlowTestWithTasks(
  launcherFn: (inv: AgentInvocation) => Promise<AgentResult>,
  tasks: MigrationTask[] = DEFAULT_PLANNING_TASKS,
  configOverrides?: Parameters<typeof createMockConfig>[0],
): Promise<FlowTestEnv> {
  const env = await setupFlowTest(launcherFn, configOverrides);

  // Write planning artifacts
  await writePhase3PlanningArtifacts(env.progressDir, tasks);

  // Write empty kb.db so phases that check it find it
  await writeFile(env.ctx.paths.kbDbFile, '');

  return env;
}
