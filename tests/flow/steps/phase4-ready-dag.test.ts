import { describe, it, expect, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileExists } from '../../../src/util/fs.js';
import { join } from 'node:path';
import pLimit from 'p-limit';
import { FlowRunner } from '@cadre-dev/framework/flow';
import { MigrationConfigSchema } from '../../../src/config/schema.js';
import { CheckpointManager, computeEpochPlanFingerprint } from '../../../src/core/checkpoint.js';
import { epochPlanSettings, stubVerifierRegistrations } from '../../../src/core/epoch-plan-settings.js';
import { TargetChangeSetManager, type TransactionJournalEntry } from '../../../src/core/target-change-set.js';
import { EpochContractScope, isExcludableUnownedTestPath } from '../../../src/core/epoch-history.js';
import { validateRecoveredEpoch } from '../../../src/core/epoch-seal.js';
import { replayGitEpoch } from '../../../src/core/native-epoch-recovery.js';
import { rollbackScopeCandidate, runSealParityRecoveryAttempt } from '../../../src/flow/steps/phase4-substeps.js';
import { buildRuntimePaths } from '../../../src/core/runtime-paths.js';
import { ProgressWriter } from '../../../src/core/progress.js';
import { Logger } from '../../../src/logging/logger.js';
import { ContextBuilder } from '../../../src/agents/context-builder.js';
import { TokenTracker } from '../../../src/budget/token-tracker.js';
import { CostEstimator } from '../../../src/budget/cost-estimator.js';
import { MetricsCollector } from '../../../src/observability/metrics-collector.js';
import { ReportGenerator } from '../../../src/observability/report-generator.js';
import { Phase4CheckpointAdapter } from '../../../src/flow/checkpoint-adapter.js';
import { buildPhase4Subflow, computePhase4RunnerOptions } from '../../../src/flow/steps/migration.js';
import { MigrationRuntime } from '../../../src/core/runtime.js';
import { NativeGitRun } from '../../../src/core/native-git-run.js';
import { SingleWriterIntegrator } from '../../../src/core/single-writer-integrator.js';
import {
  buildSyncEpochFlow,
  computeReadyDagInEpochDependencies,
  SYNC_EPOCH_FLOW_ID,
  type Epoch,
} from '../../../src/flow/steps/phase4-sync-epoch.js';
import {
  checkParityResult,
  hasNonMinorParityIssues,
  RoutingBudgetTracker,
} from '../../../src/flow/steps/shared.js';
import type { MigrationFlowContext } from '../../../src/flow/context.js';
import type { AgentInvocation, AgentResult, MigrationTask } from '../../../src/agents/types.js';

const tempDirs: string[] = [];
const activeControllers: AbortController[] = [];

async function makeTempFixture(label: string): Promise<string> {
  const base = join(process.cwd(), '.vitest-fixtures');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, `${label}-`));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'AAMF Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@aamf.local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '--no-verify', '-m', 'initial'], { cwd: dir, stdio: 'pipe' });
}

function gitCommitCount(dir: string): number {
  return Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim());
}

function privateDir(inv: AgentInvocation, canonical: string): string {
  const dir = inv.extensions?.workingDirectory;
  if (!dir || dir === canonical) throw new Error(`Unexpected canonical ${inv.agent} invocation`);
  expect(inv.extensions?.isolation).toMatchObject({ enforced: true, workspaceTargetDir: dir, disableSharedTargetKb: true });
  expect(inv.extensions?.targetKbDbPath).toBeUndefined();
  expect(inv.extensions?.targetMcpConfig).toBeUndefined();
  return dir;
}

function makeTask(id: string, targetFile: string, dependencies: string[] = []): MigrationTask {
  return {
    id,
    name: `Migrate ${id}`,
    sourceFiles: [`src/${id}.c`],
    targetFiles: [targetFile],
    knowledgeBaseRef: 'kb/ref.md',
    dependencies,
    complexity: 'simple',
    description: `Migrate ${id}`,
    acceptanceCriteria: [`${id} works`],
    parityChecks: [`${id} parity`],
  };
}

function makeSuccessAgentResult(inv: AgentInvocation, parsedOutput: Record<string, unknown>): AgentResult {
  const stdout = `\`\`\`aamf-json\n${JSON.stringify(parsedOutput)}\n\`\`\`\n`;
  return {
    agent: inv.agent,
    workItemId: inv.workItemId,
    invocationId: inv.invocationId,
    exitCode: 0,
    success: true,
    timedOut: false,
    duration: 5,
    stdout,
    stderr: '',
    tokenUsage: { input: 10, output: 10 },
    outputPath: inv.outputPath,
    outputExists: true,
    extensions: {
      outputParsed: true,
      structuredOutput: parsedOutput,
    },
  };
}

async function createFlowContext(options: {
  scheduler: 'staged' | 'ready-dag';
  maxParallelAgents?: number;
  gitEnabled?: boolean;
  onTaskExhaustion?: 'halt' | 'quarantine';
  onLaunch: (inv: AgentInvocation, signal?: AbortSignal) => Promise<AgentResult>;
}) {
  const root = await makeTempFixture(`ready-dag-${options.scheduler}`);
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  await mkdir(join(sourceDir, 'src'), { recursive: true });
  await mkdir(join(targetDir, 'src'), { recursive: true });
  await writeFile(join(sourceDir, 'src', 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
  await writeFile(join(targetDir, 'src', 'lib.rs'), '// root\n', 'utf8');
  if (options.gitEnabled ?? true) {
    initGitRepo(targetDir);
  }

  const config = MigrationConfigSchema.parse({
    projectName: 'sqlite-ready-dag-test',
    source: {
      path: sourceDir,
      language: 'c',
      entryPoints: ['src/main.c'],
    },
    target: {
      language: 'rust',
      outputPath: targetDir,
      git: {
        enabled: options.gitEnabled ?? true,
        autoInit: true,
        authorName: 'AAMF Test',
        authorEmail: 'test@aamf.local',
      },
    },
    execution: {
      maxParallelAgents: options.maxParallelAgents ?? 4,
      maxRetriesPerTask: 1,
    },
    pipeline: {
      migration: {
        mode: 'sync-epoch',
        onTaskExhaustion: options.onTaskExhaustion ?? 'halt',
        epochs: {
          scheduler: options.scheduler,
          levelsPerSync: 3,
          testEveryNEpochs: 1,
        },
      },
    },
  });

  const paths = buildRuntimePaths(root, config.projectName);
  await mkdir(paths.stateDir, { recursive: true });
  await mkdir(paths.logsRuntimeDir, { recursive: true });
  const logger = new Logger({ logDir: paths.logsRuntimeDir, level: 'error', console: false });
  const checkpoint = new CheckpointManager(paths.root, logger);
  await checkpoint.load(config.projectName, { fresh: true });
  const targetChanges = new TargetChangeSetManager(targetDir, paths.stateDir, logger);
  const progress = new ProgressWriter(paths.progressReportFile, config.projectName);
  await progress.initialize(config);

  const controller = new AbortController();
  activeControllers.push(controller);
  const ctx: MigrationFlowContext = {
    config,
    projectRoot: root,
    runId: 'test-run',
    paths,
    signal: controller.signal,
    checkpoint,
    launcher: {
      launchAgent: options.onLaunch,
      getResolvedPath: () => process.env.PATH,
    },
    progress,
    logger,
    tokenTracker: new TokenTracker(),
    costEstimator: new CostEstimator(),
    metricsCollector: new MetricsCollector(),
    reportGenerator: new ReportGenerator(),
    contextBuilder: new ContextBuilder(config, paths.root, paths),
    buildLimiter: pLimit(1),
    gitLimiter: pLimit(1),
    targetChanges,
    terminateActiveProcesses: async () => undefined,
    peakConcurrency: 0,
    parityResults: new Map(),
    routingBudget: new RoutingBudgetTracker(),
  };

  return { root, targetDir, config, ctx, checkpoint, targetChanges };
}

function makeSqliteShapedTasks(): MigrationTask[] {
  // Initially 108 & 223 ready; 87 and 219 depend on 223 ONLY; all disjoint.
  return [
    makeTask('task-108', 'src/t108.rs', []),
    makeTask('task-223', 'src/t223.rs', []),
    makeTask('task-87', 'src/t87.rs', ['task-223']),
    makeTask('task-219', 'src/t219.rs', ['task-223']),
  ];
}

async function saveFixturePlan(ctx: MigrationFlowContext) {
  const state = ctx.checkpoint.getState();
  state.frozenEpochPlanMetadata ??= {
    version: 1, planFingerprint: computeEpochPlanFingerprint(state.frozenEpochPlan!),
    stubVerifierRegistrationsV1: stubVerifierRegistrations(ctx.config),
    semanticSettings: epochPlanSettings(ctx.config), updatedAt: new Date().toISOString(),
  };
  await ctx.checkpoint.save(state);
}

afterEach(async () => {
  while (activeControllers.length > 0) {
    activeControllers.pop()!.abort();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

type Fixture = Awaited<ReturnType<typeof createFlowContext>>;
const apiA = 'import type { T } from "./types"; export function a(value: T): T { return value; }\n';
const apiB = 'export const b = 2;\n';
const typeT = 'export interface T { value: string }\n';
async function configureStubCompiler(fx: Fixture, witnessed = true) {
  const tsc = join(process.cwd(), 'node_modules/typescript/bin/tsc');
  fx.config.target.language = 'typescript';
  fx.config.target.buildCommand = `"${process.execPath}" "${tsc}" -p tsconfig.json --pretty false`;
  const options = { noEmit: true, strict: true, skipLibCheck: true, types: [], target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', allowImportingTsExtensions: true };
  await writeFile(join(fx.targetDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: options, include: ['src/**/*.ts'] }));
  await writeFile(join(fx.targetDir, 'src/types.ts'), typeT);
  if (fx.config.target.git.enabled) {
    execFileSync('git', ['add', 'tsconfig.json', 'src/types.ts'], { cwd: fx.targetDir });
    execFileSync('git', ['commit', '-qm', 'fixture compiler inputs'], { cwd: fx.targetDir });
  }
  if (!witnessed) return;
  // A frozen external consumer checks the actual required value export and its
  // full structural type. Neither API names nor types are scraped from source.
  const program = `
    import { execFileSync } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    import { fileURLToPath } from 'node:url';
    const dir = dirname(fileURLToPath(import.meta.url));
    const signature = '(value: {value:string}) => {value:string}';
    const api = join(process.cwd(), 'src/api.ts');
    writeFileSync(join(dir, 'consumer.ts'), 'import { a } from ' + JSON.stringify(api) + ';\\n' +
      'type Equal<X,Y> = (<T>()=>T extends X?1:2) extends (<T>()=>T extends Y?1:2) ? true : false;\\n' +
      'import type { T as Native } from ' + JSON.stringify(join(process.cwd(), 'src/types.ts')) + ';\\n' +
      'type Assert<T extends true> = T; type CheckSignature = Assert<Equal<typeof a, (value: Native)=>Native>>;\\n' +
      'type CheckTransitiveType = Assert<Equal<Native,{value:string}>>;\\n');
    writeFileSync(join(dir,'tsconfig.json'), JSON.stringify({compilerOptions:${JSON.stringify(options)},files:['consumer.ts']}));
    try { execFileSync(process.execPath, [${JSON.stringify(tsc)}, '-p', join(dir, 'tsconfig.json'), '--pretty', 'false'], {stdio:'pipe'}); }
    catch (err) { process.stderr.write(err.stdout || String(err)); process.exit(2); }
    console.log(JSON.stringify({version:1,taskId:process.env.AAMF_STUB_TASK_ID,modules:{'src/api.ts':{'value:a':signature}}}));
  `;
  const path = join(fx.root, 'verify-A.mjs');
  await writeFile(path, program);
  fx.config.oracle = { stubContractWitnesses: { A: { program: path, sha256: createHash('sha256').update(program).digest('hex') } } };
}

async function planWithParent(fx: Fixture, tasks: MigrationTask[]) {
  await mkdir(fx.ctx.paths.artifactsPlanningDir, { recursive: true });
  await writeFile(join(fx.ctx.paths.artifactsPlanningDir, 'tasks-merged.json'), JSON.stringify(tasks));
  return buildPhase4Subflow({
    context: fx.ctx, flowId: 'aamf-migration', executionId: 'aamf-migration/iterative-migration',
    executionPath: ['aamf-migration', 'iterative-migration'], attempt: 1, startedAt: new Date().toISOString(),
    signal: fx.ctx.signal, outputs: {}, executionOutputs: {}, getStepOutput: () => undefined, getExecutionOutput: () => undefined,
    getCheckpointMetadata: () => undefined, setCheckpointMetadata: () => undefined,
  });
}
async function resumeThroughStartup(fx: Fixture, resume: 'integrated' | 'epoch') {
  const configPath = join(fx.root, 'original.config.json');
  await writeFile(configPath, JSON.stringify(fx.config));
  const rt = new MigrationRuntime({ createAgentLauncher: () => ({ init: async () => {}, getResolvedPath: () => process.env.PATH,
    launchAgent: async () => { throw new Error('No live scenario in startup regression'); } }) });
  await rt.initialize({ configPath, resume, silentConsole: true });
  const runner = vi.spyOn(FlowRunner.prototype, 'run').mockResolvedValue({ flowId: 'aamf-migration', status: 'completed', outputs: {}, executionOutputs: {},
    context: {}, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), completedExecutionIds: [] });
  try { return await rt.run(); } finally { runner.mockRestore(); }
}

describe('Phase 4 opt-in ready-dag scheduler', () => {
  it.each([
    'passes',
    'edits with scopeReduced then passes',
    'edits with scopeReduced still blocked',
    ...(process.platform === 'darwin' ? ['passes in native Git' as const] : []),
    'migrator widened scope', 'mismatched confirmation', 'unreported write', 'waives without edits', 'failed test', 'still blocked', 'breaks owner',
  ] as const)(
    'promotes only an independently confirmed and tested isolated facade repair: %s', { timeout: 25_000 }, async outcome => {
      const owner = { ...makeTask('owner', 'src/owner.rs'), compilationUnit: 'core' };
      const consumer = { ...makeTask('consumer', 'src/consumer.rs', ['owner']), compilationUnit: 'core', facadeFiles: ['src/facade.rs'] };
      let resolvers = 0, ownerRechecks = 0, consumerParityCalls = 0;
      const fx = await createFlowContext({ scheduler: 'ready-dag', onLaunch: async inv => {
        const ok = makeSuccessAgentResult(inv, { status: 'completed', taskId: inv.workItemId, parity: 'pass', issues: [], summary: 'ok' });
        if (!['code-migrator', 'parity-verifier', 'parity-failure-resolver'].includes(inv.agent)) return ok;
        const dir = privateDir(inv, fx.targetDir);
        const facade = join(dir, 'src/facade.rs'), sibling = join(dir, 'src/owner.rs');
        if (inv.workItemId === 'owner') {
          if (inv.agent === 'code-migrator') await writeFile(sibling, 'owner');
          if (inv.agent === 'parity-verifier' && await readFile(facade, 'utf8') === 'fixed') {
            ownerRechecks++;
            if (outcome === 'breaks owner') return makeSuccessAgentResult(inv, { status: 'completed', parity: 'fail', issues: [] });
          }
          return ok;
        }
        const blocker = { entryPoint: 'reset', facadeFile: facade, relatedFiles: [sibling], reason: 'needs canonical state' };
        if (inv.agent === 'code-migrator') {
          await writeFile(join(dir, 'src/consumer.rs'), 'impl');
          if (outcome === 'migrator widened scope') await writeFile(facade, 'sneaked');
          return { ...ok, success: false, error: 'ownership blocker', extensions: { outputParsed: true, outputFiles: ['src/consumer.rs'],
            structuredStatus: 'needs-review', failureKind: 'review-required', structuredOutput: { status: 'needs-review', taskId: consumer.id, ownershipBlocker: blocker } } };
        }
        if (inv.agent === 'parity-verifier') {
          consumerParityCalls++;
          if (await readFile(facade, 'utf8') === 'fixed' && outcome !== 'still blocked' && outcome !== 'edits with scopeReduced still blocked') return ok;
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'fail',
            issues: [{ severity: 'critical', description: 'blocked', details: 'public entry is not wired', sourceLocation: 'orig.c:1' }],
            ownershipBlocker: { ...blocker, entryPoint: outcome === 'mismatched confirmation' ? 'other' : blocker.entryPoint } });
        }
        const { payload } = JSON.parse(await readFile(inv.contextPath, 'utf8'));
        expect(payload.targetFiles).toContain(facade);
        expect(payload.targetFiles).toContain(sibling);
        resolvers++;
        if (outcome !== 'waives without edits') {
          await writeFile(facade, 'fixed'); await writeFile(sibling, 'fixed-owner');
        }
        if (outcome === 'unreported write') await writeFile(join(dir, 'src/other.rs'), 'out of scope');
        const setsScopeReduced = outcome === 'waives without edits' ||
          outcome === 'edits with scopeReduced then passes' ||
          outcome === 'edits with scopeReduced still blocked';
        return makeSuccessAgentResult(inv, { status: 'completed', outputFiles: [], scopeReduced: setsScopeReduced });
      } });
      await writeFile(join(fx.targetDir, 'src/facade.rs'), 'original');
      execFileSync('git', ['add', '--', 'src/facade.rs'], { cwd: fx.targetDir });
      execFileSync('git', ['commit', '-qm', 'fixture facade'], { cwd: fx.targetDir });
      await mkdir(fx.ctx.paths.artifactsPlanningDir, { recursive: true });
      await writeFile(join(fx.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
        { id: 'core', name: 'Core', targetPath: 'src', sourceFiles: [], dependsOn: [] },
      ]));
      fx.config.target.testCommand = outcome === 'failed test' ? 'exit 1' : 'test "$(cat src/facade.rs)" = fixed';
      let native: NativeGitRun | undefined;
      if (outcome === 'passes in native Git') {
        native = await NativeGitRun.open({ targetRoot: fx.targetDir, stateDir: fx.ctx.paths.stateDir,
          projectName: fx.config.projectName, ...fx.config.target.git }, false);
        fx.config.target.outputPath = native.controlDir;
        const changes = new TargetChangeSetManager(native.controlDir, fx.ctx.paths.stateDir, fx.ctx.logger, undefined, native);
        const v = await native.verified();
        await changes.materializeTreeToDirectory(v.tree, native.controlDir, v.commit);
        fx.ctx = { ...fx.ctx, targetChanges: changes, contextBuilder: new ContextBuilder(fx.config, fx.ctx.paths.root, fx.ctx.paths),
          nativeConfinement: { operatorRoot: fx.targetDir, sourceRoot: fx.config.source.path, stateDir: fx.ctx.paths.stateDir,
            controlDir: native.controlDir, gitDir: native.gitDir } };
      }
      const flow = await planWithParent(fx, [owner, consumer]);
      const run = new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx));
      if (outcome === 'passes' || outcome === 'passes in native Git' || outcome === 'edits with scopeReduced then passes') {
        expect((await run).status).toBe('completed');
        expect(ownerRechecks).toBeGreaterThan(0);
        // Independent parity-verifier MUST run both initially and after repair even when scopeReduced=true was set
        expect(consumerParityCalls).toBe(2);
        expect(await readFile(join(fx.config.target.outputPath, 'src/owner.rs'), 'utf8')).toBe('fixed-owner');
        if (native) {
          expect(execFileSync('git', ['show', `${native.verifiedRef}:src/facade.rs`], { cwd: fx.targetDir, encoding: 'utf8' })).toBe('fixed');
          expect(await readFile(join(fx.targetDir, 'src/facade.rs'), 'utf8')).toBe('original');
        }
      } else {
        await expect(run).rejects.toThrow({
          'migrator widened scope': /outside declared ownership before repair/, 'mismatched confirmation': /exclusive repair/,
          'unreported write': /unauthorized target change/, 'waives without edits': /Exclusive repair failed/,
          'failed test': /ownership-repair-test/, 'still blocked': /Exclusive repair did not resolve/,
          'edits with scopeReduced still blocked': /Exclusive repair did not resolve/,
          'breaks owner': /Cannot preserve validation/,
        }[outcome]);
        expect(await readFile(join(fx.targetDir, 'src/facade.rs'), 'utf8')).toBe('original');
        expect(await readFile(join(fx.targetDir, 'src/owner.rs'), 'utf8')).toBe('owner');
        expect(await fileExists(join(fx.targetDir, 'src/other.rs'))).toBe(false);
        expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['owner']);
        if (outcome === 'edits with scopeReduced still blocked') {
          expect(consumerParityCalls).toBe(2);
        }
      }
      expect(resolvers).toBe(['migrator widened scope', 'mismatched confirmation'].includes(outcome) ? 0 : 1);
    });

  it.each(['round 2 fixes consumer', 'round 2 widens scope to facade', 'round 2 breaks repair test'] as const)(
    'allows multi-round recovery after isolated ownership repair resolves blocker: %s', { timeout: 25_000 }, async mode => {
      const owner = { ...makeTask('owner', 'src/owner.rs'), compilationUnit: 'core' };
      const consumer = { ...makeTask('consumer', 'src/consumer.rs', ['owner']), compilationUnit: 'core', facadeFiles: ['src/facade.rs'] };
      let resolverRound = 0, ownerRechecks = 0, consumerParityCalls = 0;
      const fx = await createFlowContext({ scheduler: 'ready-dag', onLaunch: async inv => {
        const ok = makeSuccessAgentResult(inv, { status: 'completed', taskId: inv.workItemId, parity: 'pass', issues: [], summary: 'ok' });
        if (!['code-migrator', 'parity-verifier', 'parity-failure-resolver'].includes(inv.agent)) return ok;
        const dir = privateDir(inv, fx.targetDir);
        const facade = join(dir, 'src/facade.rs'), sibling = join(dir, 'src/owner.rs'), target = join(dir, 'src/consumer.rs');
        if (inv.workItemId === 'owner') {
          if (inv.agent === 'code-migrator') await writeFile(sibling, 'owner');
          if (inv.agent === 'parity-verifier' && await readFile(facade, 'utf8') === 'fixed') ownerRechecks++;
          return ok;
        }
        const blocker = { entryPoint: 'reset', facadeFile: facade, relatedFiles: [sibling], reason: 'needs canonical state' };
        if (inv.agent === 'code-migrator') {
          await writeFile(target, 'impl-v1');
          return { ...ok, success: false, error: 'ownership blocker', extensions: { outputParsed: true, outputFiles: ['src/consumer.rs'],
            structuredStatus: 'needs-review', failureKind: 'review-required', structuredOutput: { status: 'needs-review', taskId: consumer.id, ownershipBlocker: blocker } } };
        }
        if (inv.agent === 'parity-verifier') {
          consumerParityCalls++;
          const facadeContent = await readFile(facade, 'utf8');
          const consumerContent = await readFile(target, 'utf8');
          if (facadeContent !== 'fixed') {
            return makeSuccessAgentResult(inv, { status: 'completed', parity: 'fail',
              issues: [{ severity: 'critical', description: 'blocked', details: 'public entry is not wired', sourceLocation: 'orig.c:1' }],
              ownershipBlocker: blocker });
          }
          if (consumerContent !== 'impl-v2') {
            // Blocker is resolved, but an ordinary parity issue remains in consumer.rs
            return makeSuccessAgentResult(inv, { status: 'completed', parity: 'fail',
              issues: [{ severity: 'major', description: 'missing edge check', details: 'handle empty input in consumer.rs', sourceLocation: 'orig.c:20' }] });
          }
          return ok;
        }
        resolverRound++;
        const { payload } = JSON.parse(await readFile(inv.contextPath, 'utf8'));
        if (resolverRound === 1) {
          expect(payload.targetFiles).toContain(facade);
          expect(payload.targetFiles).toContain(sibling);
          await writeFile(facade, 'fixed');
          await writeFile(sibling, 'fixed-owner');
          return makeSuccessAgentResult(inv, { status: 'completed', outputFiles: [], scopeReduced: true });
        }
        // Round 2: ordinary retry — facade MUST NOT be writable
        expect(payload.targetFiles).not.toContain(facade);
        expect(payload.targetFiles).not.toContain(sibling);
        await writeFile(target, 'impl-v2');
        if (mode === 'round 2 widens scope to facade') await writeFile(facade, 'unauthorized-round-2-edit');
        return makeSuccessAgentResult(inv, { status: 'completed', outputFiles: ['src/consumer.rs'], scopeReduced: false });
      } });
      fx.config.execution.maxRetriesPerTask = 2;
      await writeFile(join(fx.targetDir, 'src/facade.rs'), 'original');
      execFileSync('git', ['add', '--', 'src/facade.rs'], { cwd: fx.targetDir });
      execFileSync('git', ['commit', '-qm', 'fixture facade'], { cwd: fx.targetDir });
      await mkdir(fx.ctx.paths.artifactsPlanningDir, { recursive: true });
      await writeFile(join(fx.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
        { id: 'core', name: 'Core', targetPath: 'src', sourceFiles: [], dependsOn: [] },
      ]));
      const testLog = join(fx.root, 'repair-tests.log');
      fx.config.target.testCommand = mode === 'round 2 breaks repair test'
        ? 'test "$(cat src/facade.rs)" = fixed && test "$(cat src/consumer.rs)" != impl-v2'
        : `test "$(cat src/facade.rs)" = fixed && cat src/consumer.rs >> "${testLog}" && echo "" >> "${testLog}"`;
      const flow = await planWithParent(fx, [owner, consumer]);
      const run = new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx));
      if (mode === 'round 2 fixes consumer') {
        expect((await run).status).toBe('completed');
        expect(resolverRound).toBe(2);
        expect(consumerParityCalls).toBe(3);
        expect(ownerRechecks).toBeGreaterThan(0);
        expect(await readFile(join(fx.targetDir, 'src/facade.rs'), 'utf8')).toBe('fixed');
        expect(await readFile(join(fx.targetDir, 'src/owner.rs'), 'utf8')).toBe('fixed-owner');
        expect(await readFile(join(fx.targetDir, 'src/consumer.rs'), 'utf8')).toBe('impl-v2');
        // Ownership-repair test ran after round 1 (impl-v1) AND re-ran on the final round-2 tree (impl-v2)
        const logged = (await readFile(testLog, 'utf8')).trim().split('\n');
        expect(logged).toContain('impl-v1');
        expect(logged).toContain('impl-v2');
      } else {
        await expect(run).rejects.toThrow(
          mode === 'round 2 widens scope to facade' ? /changes outside declared ownership/ : /ownership-repair-test/,
        );
        expect(await readFile(join(fx.targetDir, 'src/facade.rs'), 'utf8')).toBe('original');
        expect(await readFile(join(fx.targetDir, 'src/owner.rs'), 'utf8')).toBe('owner');
        expect(await fileExists(join(fx.targetDir, 'src/consumer.rs'))).toBe(false);
        expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['owner']);
      }
    },
  );
  it.each(['workspace', 'no-suite', 'suite-mutates-source'])('does not re-run independent sealed tasks per promotion (%s)', { timeout: 25_000 }, async mode => {
    const pastTrees: string[] = [];
    const inEpochParityCounts = new Map<string, number>();
    const tasks = ['past', 'one', 'two', 'three', 'tail'].map((id, i, ids) => ({
      ...makeTask(id, `src/${id}.rs`, i > 1 ? [ids[i - 1]!] : []), compilationUnit: i === 0 ? 'prior' : 'next',
    }));
    const fx = await createFlowContext({ scheduler: 'ready-dag', onLaunch: async inv => {
      if (inv.agent === 'code-migrator') await writeFile(join(privateDir(inv, fx.targetDir), `src/${inv.workItemId}.rs`), inv.workItemId);
      if (inv.agent === 'parity-verifier') {
        if (inv.workItemId === 'past') {
          pastTrees.push((await readdir(join(privateDir(inv, fx.targetDir), 'src'))).sort().join(','));
        } else {
          inEpochParityCounts.set(inv.workItemId, (inEpochParityCounts.get(inv.workItemId) ?? 0) + 1);
        }
      }
      return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
    } });
    const workspaceTest = mode === 'workspace';
    const trace = join(fx.root, 'test-commands.log');
    if (workspaceTest) fx.config.target.unitTestCommand = `echo unit-{unit} >> "${trace}"`;
    if (mode !== 'no-suite') fx.config.target.testCommand = workspaceTest ? `test -f src/past.rs && echo workspace >> "${trace}"` :
      'test -f src/past.rs && if test -f src/three.rs; then printf generated > binding; fi';
    const epochs = [{ index: 0, levels: [0], tasks: tasks.slice(0, 1) }, { index: 1, levels: [1, 2, 3], tasks: tasks.slice(1, 4) },
      { index: 2, levels: [4], tasks: tasks.slice(4) }];
    fx.checkpoint.getState().frozenEpochPlan = epochs.map(({ index, levels, tasks: batch }) => ({ index, levels, taskIds: batch.map(t => t.id) }));
    await saveFixturePlan(fx.ctx);
    await mkdir(fx.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(fx.ctx.paths.artifactsPlanningDir, 'tasks-merged.json'), JSON.stringify(tasks));
    const accept = fx.targetChanges.accept.bind(fx.targetChanges);
    const crash = vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (...args) => {
      const result = await accept(...args);
      if (args[0] === 'phase-4-epoch-1') throw new Error('stop after seal');
      return result;
    });
    await expect(new FlowRunner<MigrationFlowContext>().run(buildSyncEpochFlow(fx.ctx, epochs), fx.ctx, computePhase4RunnerOptions(fx.ctx))).rejects.toThrow('stop after seal');
    crash.mockRestore();
    expect(pastTrees).toEqual(workspaceTest ? ['lib.rs,past.rs'] : ['lib.rs,past.rs', 'lib.rs,one.rs,past.rs,three.rs,two.rs']);
    const wal = (await fx.targetChanges.inspectPending())!;
    if (workspaceTest) {
      // One deterministic workspace regression covers transitive prerequisite `one` before releasing `three`,
      // replacing O(N^2) LLM parity re-audits of prior in-epoch receipts.
      expect((await readFile(trace, 'utf8')).trim().split('\n')).toEqual(['unit-prior', 'workspace', 'unit-next', 'workspace']);
      expect(inEpochParityCounts.get('one')).toBe(1);
      expect(inEpochParityCounts.get('two')).toBe(1);
      expect(inEpochParityCounts.get('three')).toBe(1);
      expect(wal.epochSeal?.workspaceRegression).toEqual({ treeOid: wal.candidateTree, taskIds: ['one', 'two', 'past'] });
      const disk = (await fx.checkpoint.peek())!;
      const snapshot = disk.subflowCheckpoints!['phase-4']!.snapshot;
      const key = `${snapshot.flowId}/epoch-1-test-check`;
      const gate = snapshot.executionOutputs[key];
      snapshot.executionOutputs[key] = { success: true };
      await fx.checkpoint.save(disk);
      await expect(resumeThroughStartup(fx, 'integrated')).rejects.toThrow(/Inconsistent final epoch proof/);
      expect(gitCommitCount(fx.targetDir)).toBe(2);
      snapshot.executionOutputs[key] = gate;
      await fx.checkpoint.save(disk);
    } else {
      expect(wal.epochSeal?.workspaceRegression).toBeUndefined();
      expect(wal.epochSeal?.reverifiedTaskIds).toContain('past');
    }
    expect((await resumeThroughStartup(fx, 'integrated')).status).toBe('completed');
    expect((await fx.checkpoint.peek())?.completedTasks.sort()).toEqual(['one', 'past', 'three', 'two']);
  });

  it('holds a consumer for uncertain historical reads after a provisional WAL is replayed', { timeout: 20_000 }, async () => {
    const tasks = [makeTask('A', 'src/a.rs'), makeTask('B', 'src/helper.rs'), makeTask('D', 'src/d.rs', ['A', 'B'])];
    const dispatched: string[] = [];
    const fx = await createFlowContext({ scheduler: 'ready-dag', onLaunch: async inv => {
      if (inv.agent !== 'code-migrator' && inv.agent !== 'parity-verifier') return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
      const dir = privateDir(inv, fx.targetDir);
      if (inv.agent === 'code-migrator') {
        dispatched.push(inv.workItemId);
        await writeFile(join(dir, tasks.find(t => t.id === inv.workItemId)!.targetFiles[0]!), inv.workItemId);
      }
      const fails = inv.workItemId === 'A' && inv.agent === 'parity-verifier' && await fileExists(join(dir, 'src/helper.rs'));
      return makeSuccessAgentResult(inv, { status: 'completed', parity: fails ? 'fail' : 'pass', issues: [], summary: 'ok' });
    } });
    const epochs = [{ index: 0, levels: [0], tasks: tasks.slice(0, 1) }, { index: 1, levels: [1, 2], tasks: tasks.slice(1) }];
    fx.checkpoint.getState().frozenEpochPlan = epochs.map(({ index, levels, tasks: batch }) => ({ index, levels, taskIds: batch.map(t => t.id) }));
    await saveFixturePlan(fx.ctx);
    const run = () => new FlowRunner<MigrationFlowContext>().run(buildSyncEpochFlow(fx.ctx, epochs), fx.ctx, computePhase4RunnerOptions(fx.ctx));
    const accept = fx.targetChanges.accept.bind(fx.targetChanges);
    const crash = vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (...args) => {
      const result = await accept(...args);
      if (args[0] === 'phase-4-epoch-1-task-B') throw new Error('interrupt promotion');
      return result;
    });
    await expect(run()).rejects.toThrow('interrupt promotion');
    crash.mockRestore();
    const wal = (await fx.targetChanges.inspectPending())!;
    expect(wal.provisional).toMatchObject({ historicalTaskIds: [], deferredHistoricalTaskIds: ['A'] });
    const dir = join(fx.ctx.paths.stateDir, 'transaction-journal'), path = join(dir, (await readdir(dir))[0]!);
    await writeFile(path, JSON.stringify({ ...wal, provisional: { ...wal.provisional, deferredHistoricalTaskIds: [] } }));
    await expect(resumeThroughStartup(fx, 'integrated')).rejects.toThrow(/Incomplete historical task validation/);
    await writeFile(path, JSON.stringify(wal));
    await resumeThroughStartup(fx, 'integrated');
    await fx.checkpoint.load(fx.config.projectName);
    await expect(run()).rejects.toThrow(/Cannot release D: prerequisite A failed/);
    expect(dispatched).toEqual(['A', 'B']);
    expect(fx.checkpoint.getState().completedTasks).toEqual(['A']);
    expect(fx.checkpoint.getState().verifiedEpochAnchor?.epochIndex).toBe(0);
    expect(gitCommitCount(fx.targetDir)).toBe(2);
  });

  it.each(['pass', 'fail', 'mutate'])('holds two dependent workers for one pinned workspace regression (%s)', { timeout: 25_000 }, async mode => {
    const tasks = [makeTask('A', 'src/a.rs'), makeTask('B', 'src/b.rs'),
      makeTask('C', 'src/c.rs', ['B']), makeTask('D', 'src/d.rs', ['B'])].map(t => ({
        ...t, compilationUnit: t.id === 'A' ? 'prior' : 'next',
      }));
    const dispatched: string[] = [], bothStarted = Promise.withResolvers<void>();
    let pastCalls = 0;
    const fx = await createFlowContext({ scheduler: 'ready-dag', onLaunch: async inv => {
      if (inv.agent === 'code-migrator') {
        dispatched.push(inv.workItemId);
        const dir = privateDir(inv, fx.targetDir);
        if (['C', 'D'].includes(inv.workItemId)) {
          expect(await readFile(join(dir, 'src/b.rs'), 'utf8')).toBe('B');
          if (dispatched.includes('C') && dispatched.includes('D')) bothStarted.resolve();
          await bothStarted.promise;
        } else await writeFile(join(dir, `src/${inv.workItemId.toLowerCase()}.rs`), inv.workItemId);
      }
      if (inv.agent === 'parity-verifier' && inv.workItemId === 'A') pastCalls++;
      return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
    } });
    const log = join(fx.root, 'tested-workspaces');
    const action = mode === 'pass' ? 'test "$(cat src/b.rs)" = B' : mode === 'fail' ? 'exit 1' : 'echo changed > src/b.rs';
    fx.config.target.testCommand = `if test -f src/b.rs; then pwd >> "${log}"; ${action}; fi`;
    await mkdir(fx.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(fx.ctx.paths.artifactsPlanningDir, 'compilation-units.json'), JSON.stringify([
      { id: 'prior', name: 'prior', dependsOn: [], sourceFiles: ['src/A.c'], targetPath: 'prior' },
      { id: 'next', name: 'next', dependsOn: ['prior'], sourceFiles: ['src/B.c', 'src/C.c', 'src/D.c'], targetPath: 'next' },
    ]));
    const flow = await planWithParent(fx, tasks);
    expect(fx.checkpoint.getState().frozenEpochPlan?.map(epoch => epoch.taskIds)).toEqual([['A'], ['B', 'C', 'D']]);
    const run = new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx));
    if (mode === 'pass') {
      expect((await run).status).toBe('completed');
      expect(dispatched.sort()).toEqual(['A', 'B', 'C', 'D']);
    } else {
      await expect(run).rejects.toThrow(mode === 'fail' ? /workspace regression failed/ : /test changed managed files/);
      expect(dispatched).toEqual(['A', 'B']);
      expect(fx.checkpoint.getState().verifiedEpochAnchor?.epochIndex).toBe(0);
    }
    const privateTests = (await readFile(log, 'utf8')).trim().split('\n').filter(dir => dir.includes('/state/workspaces/'));
    expect(privateTests).toHaveLength(1);
    expect(pastCalls).toBe(1);
    expect(await readFile(join(fx.targetDir, 'src/b.rs'), 'utf8')).toBe('B');
  });

  it('rechecks sealed facade owners and their consumers, but not unrelated sealed tasks', { timeout: 20_000 }, async () => {
    const a = { ...makeTask('A', 'src/a.rs'), facadeFiles: ['src/api.rs'] };
    const past = [a, makeTask('consumer', 'src/consumer.rs', ['A']), makeTask('independent', 'src/free.rs')];
    const writer = makeTask('writer', 'src/api.rs');
    const checked: string[] = [];
    const fx = await createFlowContext({ scheduler: 'ready-dag', onLaunch: async inv => {
      if (inv.agent === 'code-migrator') {
        const t = [...past, writer].find(t => t.id === inv.workItemId)!;
        await writeFile(join(privateDir(inv, fx.targetDir), t.targetFiles[0]!), t.id);
      } else if (inv.agent === 'parity-verifier' && inv.workItemId !== writer.id &&
          await fileExists(join(privateDir(inv, fx.targetDir), 'src/api.rs'))) {
        checked.push(inv.workItemId);
        if (inv.workItemId === 'consumer') return makeSuccessAgentResult(inv, { status: 'completed', parity: 'fail', issues: [] });
      }
      return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
    } });
    const epochs = [{ index: 0, levels: [0, 1], tasks: past }, { index: 1, levels: [2], tasks: [writer] }];
    fx.checkpoint.getState().frozenEpochPlan = epochs.map(({ index, levels, tasks }) => ({ index, levels, taskIds: tasks.map(t => t.id) }));
    await saveFixturePlan(fx.ctx);
    await expect(new FlowRunner<MigrationFlowContext>().run(buildSyncEpochFlow(fx.ctx, epochs), fx.ctx, computePhase4RunnerOptions(fx.ctx))).rejects.toThrow(/Historical task consumer failed/);
    expect(checked).toEqual(['A', 'consumer']);
    expect(await fileExists(join(fx.targetDir, 'src/api.rs'))).toBe(false);
    expect(fx.checkpoint.getState().completedTasks.sort()).toEqual(['A', 'consumer', 'independent']);
  });

  it('cutover preserves inherited quarantine in untouched epochs after a real verified epoch is recovered and released', { timeout: 25_000 }, async () => {
    const tasks = [makeTask('bad', 'src/bad.rs'), makeTask('good', 'src/good.rs'),
      makeTask('child', 'src/child.rs', ['bad']), makeTask('sibling', 'src/sibling.rs', ['good']), makeTask('tail', 'src/tail.rs', ['child'])];
    const fx = await createFlowContext({ scheduler: 'ready-dag', onTaskExhaustion: 'quarantine', onLaunch: async inv => {
      if (inv.agent === 'code-migrator') await writeFile(join(privateDir(inv, fx.targetDir), inv.workItemId === 'bad' ? 'unowned' : `src/${inv.workItemId}.rs`), 'worker');
      return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
    } });
    fx.config.pipeline.migration.epochs.levelsPerSync = 1;
    fx.config.pipeline.migration.epochs.preferCompilationUnitClosure = false;
    await fx.checkpoint.load(fx.config.projectName, { fresh: true, expectedIdentity: {
      sourcePath: fx.config.source.path, targetOutputPath: fx.targetDir, executionMode: 'sync-epoch', targetLanguage: 'rust',
    } });
    const flow = await planWithParent(fx, tasks);
    expect(fx.checkpoint.getState().frozenEpochPlan).toHaveLength(3);
    const accept = fx.targetChanges.accept.bind(fx.targetChanges);
    const crash = vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (...args) => {
      const result = await accept(...args);
      if (args[0] === 'phase-4-epoch-0') throw new Error('stop before suffix');
      return result;
    });
    await expect(new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx))).rejects.toThrow('stop before suffix');
    crash.mockRestore();
    const original = join(fx.root, 'original.json');
    await writeFile(original, JSON.stringify(fx.config));
    const rt = new MigrationRuntime();
    await rt.initialize({ configPath: original, resume: 'epoch', stopAtEpochBoundary: true, silentConsole: true });
    expect((await rt.run()).status).toBe('paused-at-boundary');
    const before = (await fx.checkpoint.peek())!;
    expect(before.verifiedEpochAnchor?.epochIndex).toBe(0);
    expect(before.completedTasks).toEqual(['good']);
    expect(before.blockedTasks.sort()).toEqual(['bad', 'child', 'tail']);
    expect(before.subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds.some(id => /\/epoch-[12]-/.test(id))).toBe(false);
    const recorded = before.verifiedEpochAnchor!.gitFingerprint!;
    expect(recorded.indexEntriesV1).toBeTruthy();
    expect(execFileSync('git', ['status', '--porcelain'], {
      cwd: fx.targetDir, env: { ...process.env, GIT_OPTIONAL_LOCKS: '1' }, encoding: 'utf8',
    })).toBe('');
    const refreshed = await fx.targetChanges.captureGitMetadataFingerprint({ logicalIndex: true });
    expect(refreshed.indexSha256).not.toBe(recorded.indexSha256);
    expect(refreshed.indexEntriesV1).toBe(recorded.indexEntriesV1);
    await rt.initialize({ configPath: original, resume: 'epoch', stopAtEpochBoundary: true, silentConsole: true });
    expect((await rt.run()).status).toBe('paused-at-boundary');
    fx.config.pipeline.migration.epochs.levelsPerSync = 3;
    const next = join(fx.root, 'next.json');
    await writeFile(next, JSON.stringify(fx.config));
    await rt.initialize({ configPath: next, stateOnly: true, silentConsole: true });
    const preview = await rt.previewEpochCutover();
    expect((await fx.targetChanges.captureGitMetadataFingerprint()).indexSha256).toBe(refreshed.indexSha256);
    expect(preview).toMatchObject({ safe: true, cutoverFromEpoch: 1 });
    expect(preview.replannedSuffix.flatMap(e => e.taskIds).sort()).toEqual(['child', 'sibling', 'tail']);
    expect((await rt.applyEpochCutover()).applied).toBe(true);
    expect((await fx.checkpoint.peek())?.quarantinedTasks).toEqual(before.quarantinedTasks);
    expect(gitCommitCount(fx.targetDir)).toBe(2);
  });

  it.each(['managed-binding', 'mutating-verifier', 'excluded-cache'])('binds combined build and parity to the exact promoted tree (%s)', { timeout: 25_000 }, async output => {
    const tasks = [makeTask('A', 'src/flag.ts'), makeTask('B', 'src/api.ts'), makeTask('D', 'src/child.ts', ['A', 'B'])];
    const bStarted = Promise.withResolvers<void>(), aIntegrated = Promise.withResolvers<void>();
    const dispatched: string[] = [];
    const fx = await createFlowContext({ scheduler: 'ready-dag', gitEnabled: false, onLaunch: async inv => {
      if (inv.agent === 'code-migrator') {
        dispatched.push(inv.workItemId);
        const dir = privateDir(inv, fx.targetDir);
        if (inv.workItemId === 'A') await bStarted.promise;
        if (inv.workItemId === 'B') bStarted.resolve();
        await writeFile(join(dir, tasks.find(t => t.id === inv.workItemId)!.targetFiles[0]!), inv.workItemId);
        if (inv.workItemId === 'D') expect(await readFile(join(dir, 'src/binding.ts'), 'utf8')).toBe('old binding');
      } else if (inv.agent === 'parity-verifier' && inv.workItemId === 'B') {
        await aIntegrated.promise;
        const dir = privateDir(inv, fx.targetDir);
        if (output === 'mutating-verifier' && await fileExists(join(dir, 'src/flag.ts'))) await writeFile(join(dir, 'src/binding.ts'), 'verifier edit');
      }
      return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
    } });
    await writeFile(join(fx.targetDir, 'src/binding.ts'), 'old binding');
    fx.config.target.buildCommand = output === 'managed-binding' ? 'printf generated > src/binding.ts' : 'mkdir -p node_modules/generated && printf cache > node_modules/generated/binding';
    const save = fx.checkpoint.recordIntegratedReceipt.bind(fx.checkpoint);
    vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockImplementation(async (r, opts) => {
      await save(r, opts); if (r.taskIds.includes('A')) aIntegrated.resolve();
    });
    const run = new FlowRunner<MigrationFlowContext>().run(await planWithParent(fx, tasks), fx.ctx, computePhase4RunnerOptions(fx.ctx));
    if (output !== 'excluded-cache') {
      await expect(run).rejects.toThrow(output === 'managed-binding' ? /Combined-tree build changed managed files for B/ : /Private parity verifier changed managed files for B/);
      expect(dispatched.filter(id => id === 'B')).toHaveLength(1);
      expect(dispatched).not.toContain('D');
      expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['A']);
      expect(await fileExists(join(fx.targetDir, 'src/api.ts'))).toBe(false);
    } else {
      expect((await run).status).toBe('completed');
      expect(dispatched).toContain('D');
    }
    expect(await readFile(join(fx.targetDir, 'src/binding.ts'), 'utf8')).toBe('old binding');
  });

  it.each(['parity', 'compiled-stub-consumer'])('revalidates a prior epoch (%s) before releasing a shared-file successor, including accepted-WAL resume', { timeout: 35_000 }, async gate => {
    const tasks = [{ ...makeTask('A', 'src/api.ts'), compilationUnit: 'prior' },
      { ...makeTask('B', 'src/api.ts', ['A']), compilationUnit: 'next' },
      { ...makeTask('D', 'src/d.ts', ['A', 'B']), compilationUnit: 'next' }];
    let preserve = false;
    const originalApi = gate === 'parity' ? 'A' : apiA, badApi = gate === 'parity' ? 'B' : apiB, bothApi = gate === 'parity' ? 'A+B' : apiA + apiB;
    const dispatched: string[] = [], historicalChecks: string[] = [];
    const fx = await createFlowContext({ scheduler: 'ready-dag', onLaunch: async inv => {
      if (inv.agent === 'code-migrator') {
        const dir = privateDir(inv, fx.targetDir);
        dispatched.push(inv.workItemId);
        if (inv.workItemId === 'D') {
          expect(await readFile(join(dir, 'src/api.ts'), 'utf8')).toBe(bothApi);
          await writeFile(join(dir, 'src/d.ts'), gate === 'parity' ? 'D' : 'import { a, b } from "./api"; export const d = a({value:String(b)});\n');
        } else await writeFile(join(dir, 'src/api.ts'), inv.workItemId === 'A' ? originalApi : preserve ? bothApi : badApi);
      } else if (inv.agent === 'parity-verifier') {
        const bytes = await readFile(join(privateDir(inv, fx.targetDir), 'src/api.ts'), 'utf8');
        if (inv.workItemId === 'A') historicalChecks.push(bytes);
        return makeSuccessAgentResult(inv, { status: 'completed', parity: inv.workItemId === 'A' && !bytes.includes('A') ? 'fail' : 'pass', issues: [], summary: 'exact API checked' });
      }
      return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
    } });
    fx.config.pipeline.migration.epochs.levelsPerSync = 1;
    if (gate === 'compiled-stub-consumer') {
      tasks[0]!.name = '[stubs] A';
      await configureStubCompiler(fx);
    }
    const run = async () => new FlowRunner<MigrationFlowContext>().run(await planWithParent(fx, tasks), fx.ctx, computePhase4RunnerOptions(fx.ctx));
    await expect(run()).rejects.toThrow(gate === 'parity' ? /Historical task A failed validation/ : /Compiler\/consumer witness failed for A:[\s\S]*TS2305/);
    expect(fx.checkpoint.getState().frozenEpochPlan?.map(ep => ep.taskIds)).toEqual([['A'], ['B', 'D']]);
    expect(fx.checkpoint.getState().completedTasks).toEqual(['A']);
    expect(await readFile(join(fx.targetDir, 'src/api.ts'), 'utf8')).toBe(originalApi);
    expect(dispatched).toEqual(['A', 'B']);
    preserve = true;
    await fx.checkpoint.load(fx.config.projectName);
    const accept = fx.targetChanges.accept.bind(fx.targetChanges);
    const stop = vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (...args) => {
      const result = await accept(...args); if (args[0] === 'phase-4-epoch-1-task-B') throw new Error('crash after validated shared write'); return result;
    });
    await expect(run()).rejects.toThrow(/crash after validated shared write/);
    stop.mockRestore();
    const pending = (await fx.targetChanges.inspectPending())!;
    expect(pending.provisional?.historicalTaskIds).toEqual(['A']);
    await resumeThroughStartup(fx, 'integrated');
    await fx.checkpoint.load(fx.config.projectName);
    expect(fx.checkpoint.getState().openEpochRecovery?.historicalValidation).toEqual({ treeOid: pending.candidateTree, taskIds: ['A'] });
    if (gate === 'compiled-stub-consumer') {
      const witness = fx.config.oracle!.stubContractWitnesses!.A!;
      const saved = await readFile(witness.program);
      await writeFile(witness.program, '// unpinned replacement');
      await expect(run()).rejects.toThrow(/witness digest mismatch/);
      expect(dispatched).not.toContain('D');
      await writeFile(witness.program, saved);
      await fx.checkpoint.load(fx.config.projectName);
      const stopAtSeal = vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (...args) => {
        const result = await accept(...args);
        if (args[0] === 'phase-4-epoch-1') throw new Error('crash after witnessed final seal');
        return result;
      });
      try { await expect(run()).rejects.toThrow('crash after witnessed final seal'); } finally { stopAtSeal.mockRestore(); }
      const seal = (await fx.targetChanges.inspectPending())!;
      const dir = join(fx.ctx.paths.stateDir, 'transaction-journal'), path = join(dir, (await readdir(dir))[0]!);
      expect(seal.epochSeal?.stubContractChecks?.A?.verifierSha256).toBe(witness.sha256);
      await writeFile(path, JSON.stringify({ ...seal, epochSeal: { ...seal.epochSeal, stubContractChecks: undefined } }));
      await expect(resumeThroughStartup(fx, 'integrated')).rejects.toThrow(/Legacy seal has no compiler\/consumer proof/);
      expect(gitCommitCount(fx.targetDir)).toBe(3);
      await writeFile(path, JSON.stringify(seal));
      expect((await resumeThroughStartup(fx, 'integrated')).status).toBe('completed');
    } else expect((await run()).status).toBe('completed');
    expect(dispatched).toEqual(['A', 'B', 'B', 'D']);
    if (gate === 'parity') {
      expect(historicalChecks).toContain('B');
      expect(historicalChecks).toContain('A+B');
    } else expect(historicalChecks).toEqual([]);
    expect(gitCommitCount(fx.targetDir)).toBe(gate === 'parity' ? 3 : 4);
  });

  it.each(['missing-import', 'changed-dependency-type', 'unwitnessed', 'unchanged'] as const)('protects historical stub compile inputs and signatures: %s', { timeout: 25_000 }, async variant => {
    const tasks = [{ ...makeTask('A', 'src/api.ts'), name: '[stubs] A', compilationUnit: 'prior' },
      { ...makeTask('B', 'src/types.ts', ['A']), compilationUnit: 'next' },
      { ...makeTask('D', 'src/d.ts', ['A', 'B']), compilationUnit: 'next' }];
    const dispatched: string[] = [];
    const fx = await createFlowContext({ scheduler: 'ready-dag', gitEnabled: false, onLaunch: async inv => {
      if (inv.agent === 'code-migrator') {
        const dir = privateDir(inv, fx.targetDir); dispatched.push(inv.workItemId);
        if (inv.workItemId === 'A') await writeFile(join(dir, 'src/api.ts'), apiA);
        if (inv.workItemId === 'B' && variant !== 'unchanged') await writeFile(join(dir, 'src/types.ts'),
          variant === 'changed-dependency-type' ? 'export interface T { value: number }' : 'export interface U { value: string }');
      }
      return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
    } });
    fx.config.pipeline.migration.epochs.levelsPerSync = 1;
    await configureStubCompiler(fx, variant === 'missing-import' || variant === 'changed-dependency-type');
    const run = new FlowRunner<MigrationFlowContext>().run(await planWithParent(fx, tasks), fx.ctx, computePhase4RunnerOptions(fx.ctx));
    if (variant === 'unchanged') {
      expect((await run).status).toBe('completed');
      expect(dispatched).toEqual(['A', 'B', 'D']);
    } else {
      await expect(run).rejects.toThrow(variant === 'unwitnessed' ? /No matching pinned signature witness.*historical stub A/ :
        variant === 'missing-import' ? /Historical task A failed validation:[\s\S]*TS2305/ : /Compiler\/consumer witness failed for A:[\s\S]*TS2344/);
      expect(dispatched).toEqual(['A', 'B']);
      expect(fx.checkpoint.getState().completedTasks).toEqual(['A']);
      expect(await readFile(join(fx.targetDir, 'src/types.ts'), 'utf8')).toBe(typeT);
    }
  });

  it('recovers only the validated closure set after planner binding, quarantine and a crash following final WAL acceptance', { timeout: 20_000 }, async () => {
    const tasks = [makeTask('good', 'src/good.rs'), makeTask('bad', 'src/bad.rs')];
    const fx = await createFlowContext({ scheduler: 'ready-dag', onTaskExhaustion: 'quarantine', onLaunch: async inv => {
      if (inv.agent === 'code-migrator') await writeFile(join(privateDir(inv, fx.targetDir), inv.workItemId === 'good' ? 'src/good.rs' : 'unowned'), 'worker');
      return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
    } });
    const flow = await planWithParent(fx, tasks);
    expect(fx.targetChanges.scopeForTask('bad')).toBe('phase-4-epoch-0');
    const accept = fx.targetChanges.accept.bind(fx.targetChanges);
    const stop = vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (...args) => {
      const result = await accept(...args);
      if (args[0] === 'phase-4-epoch-0') throw new Error('crash after final acceptance');
      return result;
    });
    await expect(new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx))).rejects.toThrow(/crash after final acceptance/);
    stop.mockRestore();
    const wal = (await fx.targetChanges.inspectPending())!;
    expect(wal.taskIds).toEqual(['good']);
    expect(wal.epochSeal?.receipts.map(r => r.taskId)).toEqual(['good']);
    const dir = join(fx.ctx.paths.stateDir, 'transaction-journal'), path = join(dir, (await readdir(dir))[0]!);
    await writeFile(path, JSON.stringify({ ...wal, taskIds: ['good', 'bad'] }));
    await expect(resumeThroughStartup(fx, 'integrated')).rejects.toThrow(/Inconsistent final epoch proof/);
    expect(gitCommitCount(fx.targetDir)).toBe(1);
    await writeFile(path, JSON.stringify(wal));
    await resumeThroughStartup(fx, 'integrated');
    const final = (await fx.checkpoint.peek())!;
    expect(final.completedTasks).toEqual(['good']);
    expect(final.quarantinedTasks?.map(q => q.taskId)).toEqual(['bad']);
    expect(final.verifiedEpochAnchor?.epochIndex).toBe(0);
    expect(gitCommitCount(fx.targetDir)).toBe(2);
  });

  it('refuses to seal orphan bytes with an independent survivor; explicit rewind removes contamination before private replay', { timeout: 20_000 }, async () => {
    const tasks = [makeTask('A', 'src/A.rs'), makeTask('B', 'src/B.rs', ['A']), makeTask('C', 'src/C.rs')];
    const fx = await createFlowContext({ scheduler: 'ready-dag', onTaskExhaustion: 'quarantine', onLaunch: async inv => {
      if (inv.agent === 'code-migrator') await writeFile(join(privateDir(inv, fx.targetDir), inv.workItemId === 'A' ? 'unowned' : `src/${inv.workItemId}.rs`), 'clean replay');
      return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
    } });
    const flow = await planWithParent(fx, tasks);
    const baseline = await fx.targetChanges.captureSnapshotTree(), fp = computeEpochPlanFingerprint(fx.checkpoint.getState().frozenEpochPlan!);
    await fx.checkpoint.initializeOpenEpoch({ epochIndex: 0, planFingerprint: fp, epochBaselineTreeOid: baseline });
    let base = baseline;
    for (const id of ['B', 'C']) {
      await writeFile(join(fx.targetDir, `src/${id}.rs`), 'unverified chain');
      const tree = await fx.targetChanges.captureSnapshotTree();
      const ref = { flowId: SYNC_EPOCH_FLOW_ID, executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-0-task-${id}-integrate`, ownerPhase: 4, subflowKey: 'phase-4' };
      await fx.checkpoint.recordIntegratedReceipt({ receiptId: id, baseTreeOid: base, integratedTreeOid: tree, taskIds: [id], executionRefs: [ref],
        kind: 'task', epochIndex: 0, planFingerprint: fp, changedPaths: [`src/${id}.rs`], recordedAt: new Date().toISOString() });
      await fx.checkpoint.recordCompletedExecution(ref);
      base = tree;
    }
    await expect(new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx))).rejects.toThrow(/--resume=epoch/);
    expect(gitCommitCount(fx.targetDir)).toBe(1);
    await resumeThroughStartup(fx, 'epoch');
    expect(await fx.targetChanges.matchesSnapshotTree(baseline)).toBe(true);
    await fx.checkpoint.load(fx.config.projectName);
    await new FlowRunner<MigrationFlowContext>().run(await planWithParent(fx, tasks), fx.ctx, computePhase4RunnerOptions(fx.ctx));
    expect(fx.checkpoint.getState().completedTasks).toEqual(['C']);
    expect(await fileExists(join(fx.targetDir, 'src/B.rs'))).toBe(false);
    expect(await readFile(join(fx.targetDir, 'src/C.rs'), 'utf8')).toBe('clean replay');
    expect(gitCommitCount(fx.targetDir)).toBe(2);
  });

  it.each(['convergence', 'unit-oracle'])('does not certify stale parity after a real %s repair replaces a passing implementation', { timeout: 20_000 }, async kind => {
    const task = { ...makeTask('A', 'src/A.rs'), compilationUnit: 'core' };
    const observations: string[] = [];
    const fx = await createFlowContext({ scheduler: 'ready-dag', onLaunch: async inv => {
      if (inv.agent === 'code-migrator') await writeFile(join(privateDir(inv, fx.targetDir), 'src/A.rs'), 'verified');
      if (inv.agent === 'parity-failure-resolver') {
        await writeFile(join(fx.targetDir, 'src/A.rs'), 'replaced without parity');
        await writeFile(join(fx.targetDir, 'gate-ok'), 'command now succeeds');
      }
      if (inv.agent === 'parity-verifier') {
        const implementation = await readFile(join(privateDir(inv, fx.targetDir), 'src/A.rs'), 'utf8');
        observations.push(implementation);
        return makeSuccessAgentResult(inv, { status: 'completed', parity: implementation === 'verified' ? 'pass' : 'fail', issues: [], summary: 'observed exact tree' });
      }
      return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
    } });
    if (kind === 'convergence') fx.config.target.buildCommand = 'test -f gate-ok';
    else fx.config.oracle = { unitVerifyCommands: { core: 'test -f gate-ok' } };
    const flow = await planWithParent(fx, [task]);
    await expect(new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx))).rejects.toThrow(/final candidate failed parity/);
    expect(observations).toEqual(['verified', 'replaced without parity']);
    expect(fx.checkpoint.getState().completedTasks).toEqual([]);
    expect((await fx.targetChanges.inspectPending())?.status).toBe('active');
    expect(gitCommitCount(fx.targetDir)).toBe(1);
  });

  async function runEpoch(fx: Awaited<ReturnType<typeof createFlowContext>>, tasks: MigrationTask[]) {
    const epochs = [{ index: 0, levels: [0], tasks }];
    const state = fx.checkpoint.getState();
    state.frozenEpochPlan ??= [{ index: 0, levels: [0], taskIds: tasks.map(t => t.id) }];
    await saveFixturePlan(fx.ctx);
    return new FlowRunner<MigrationFlowContext>().run(buildSyncEpochFlow(fx.ctx, epochs), fx.ctx, computePhase4RunnerOptions(fx.ctx));
  }

  it('keeps retries, exhaustion resolver and post-resolver retry private; restores exact worker-only Cargo tree for parity repair', { timeout: 20_000 }, async () => {
    let migrations = 0;
    let checks = 0;
    const roles: string[] = [];
    const fx = await createFlowContext({
      scheduler: 'ready-dag', gitEnabled: false,
      onLaunch: async inv => {
        if (inv.agent === 'test-writer') return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [] });
        const dir = privateDir(inv, fx.targetDir);
        expect(inv.contextPath).toContain('/artifacts/');
        const raw = await readFile(inv.contextPath, 'utf8');
        expect(raw).not.toContain(fx.targetDir);
        roles.push(inv.agent);
        if (inv.agent === 'code-migrator') {
          if (++migrations <= 2) return { ...makeSuccessAgentResult(inv, {}), success: false, exitCode: 1, error: 'logical retry' };
          await mkdir(join(dir, 'src/inner'), { recursive: true });
          await writeFile(join(dir, 'src/inner/task.rs'), 'pub fn f() {}');
        } else if (inv.agent === 'parity-verifier') {
          expect(await fileExists(join(dir, 'src/inner/mod.rs'))).toBe(true);
          if (++checks === 1) return makeSuccessAgentResult(inv, {
            status: 'completed', parity: 'fail', summary: 'needs correction',
            issues: [{ severity: 'critical', description: 'behavior', details: 'return value', sourceLocation: 'src/A.c:1' }],
          });
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        } else if (inv.agent === 'parity-failure-resolver' && checks > 0) {
          expect(await fileExists(join(dir, 'src/inner/mod.rs'))).toBe(false);
          await writeFile(join(dir, 'src/inner/task.rs'), 'pub fn f() -> i32 { 42 }');
          return makeSuccessAgentResult(inv, { status: 'completed', outputFiles: ['src/inner/task.rs'] });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
      },
    });
    fx.config.execution.maxRetriesPerTask = 2;
    fx.config.agent.rateLimitBackoff.initialDelayMs = 0;
    await writeFile(join(fx.targetDir, 'Cargo.toml'), '[package]\nname="fixture"\nversion="0.1.0"\n');
    expect((await runEpoch(fx, [makeTask('A', 'src/inner/task.rs')])).status).toBe('completed');
    expect(roles).toEqual(['code-migrator', 'code-migrator', 'parity-failure-resolver', 'code-migrator', 'parity-verifier', 'parity-failure-resolver', 'parity-verifier']);
    expect(await readFile(join(fx.targetDir, 'src/inner/task.rs'), 'utf8')).toContain('42');
    expect(await readFile(join(fx.targetDir, 'src/inner/mod.rs'), 'utf8')).toContain('mod task');
  });

  it('discards an unproven native completion and cannot release children across a quarantine persistence failure', { timeout: 20_000 }, async () => {
    const tasks = [makeTask('A', 'src/a.rs'), makeTask('B', 'src/b.rs', ['A'])];
    const migrated: string[] = [];
    const fx = await createFlowContext({ scheduler: 'ready-dag', onTaskExhaustion: 'quarantine', onLaunch: async inv => {
      const dir = privateDir(inv, fx.targetDir);
      if (inv.agent === 'code-migrator') {
        migrated.push(inv.workItemId);
        await writeFile(join(dir, 'unowned'), 'refuse integration');
      }
      return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
    } });
    const state = fx.checkpoint.getState();
    state.frozenEpochPlan = [{ index: 0, levels: [0], taskIds: ['A', 'B'] }];
    fx.ctx.phase4TaskGraph = { tasks, compilationUnits: [] };
    const tree = await fx.targetChanges.captureSnapshotTree();
    await fx.checkpoint.initializeOpenEpoch({
      epochIndex: 0, planFingerprint: computeEpochPlanFingerprint(state.frozenEpochPlan),
      epochBaselineTreeOid: tree,
    });
    await fx.checkpoint.recordIntegratedReceipt({
      receiptId: 'child-B', kind: 'task', epochIndex: 0, planFingerprint: computeEpochPlanFingerprint(state.frozenEpochPlan),
      baseTreeOid: tree, integratedTreeOid: tree, changedPaths: [], taskIds: ['B'], executionRefs: [], recordedAt: new Date().toISOString(),
    });
    for (const node of ['start', 'task-A-integrate', 'task-B-integrate']) await fx.checkpoint.recordCompletedExecution({
      flowId: SYNC_EPOCH_FLOW_ID, executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-0-${node}`, ownerPhase: 4, subflowKey: 'phase-4',
    });
    vi.spyOn(fx.checkpoint, 'quarantineTasks').mockRejectedValueOnce(new Error('crash before quarantine save'));
    await expect(runEpoch(fx, tasks)).rejects.toThrow('crash before quarantine save');
    expect((await fx.checkpoint.peek())?.openEpochRecovery?.receipts.find(r => r.receiptId === 'child-B')?.stale).toBe(true);
    expect((await fx.checkpoint.peek())?.subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds)
      .not.toContain(`${SYNC_EPOCH_FLOW_ID}/epoch-0-task-A-integrate`);
    await fx.checkpoint.load(fx.config.projectName);
    expect((await runEpoch(fx, tasks)).status).toBe('completed');
    expect(migrated).toEqual(['A', 'A']);
    expect(fx.checkpoint.getState().blockedTasks.sort()).toEqual(['A', 'B']);
  });

  it('orders both convergence recoveries after their current validation with two Cadre slots', { timeout: 20_000 }, async () => {
    const repairs: string[] = [];
    const fx = await createFlowContext({ scheduler: 'ready-dag', maxParallelAgents: 2, gitEnabled: false, onLaunch: async inv => {
      if (inv.agent === 'code-migrator') {
        await writeFile(join(privateDir(inv, fx.targetDir), 'src/a.rs'), 'worker');
      } else if (inv.agent === 'parity-failure-resolver') {
        const marker = repairs.length ? 'test-ok' : 'build-ok';
        await writeFile(join(fx.targetDir, marker), 'repaired in exclusive epoch transaction');
        repairs.push(marker);
      }
      return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
    } });
    fx.config.target.buildCommand = 'test -f build-ok';
    fx.config.target.testCommand = 'test -f test-ok';
    expect((await runEpoch(fx, [makeTask('A', 'src/a.rs')])).status).toBe('completed');
    expect(repairs).toEqual(['build-ok', 'test-ok']);
  });

  it('retries only post-task work in a single-batch ready DAG and publishes the original epoch diff once', { timeout: 20_000 }, async () => {
    let migrations = 0;
    let writers = 0;
    const fx = await createFlowContext({ scheduler: 'ready-dag', onLaunch: async inv => {
      if (inv.agent === 'code-migrator') {
        migrations++;
        await writeFile(join(privateDir(inv, fx.targetDir), 'src/a.rs'), 'first migration');
      } else if (inv.agent === 'test-writer') {
        await writeFile(join(fx.targetDir, 'test.rs'), 'final tests');
        if (++writers === 1) return { ...makeSuccessAgentResult(inv, {}), success: false, exitCode: 1, error: 'test writer interrupted' };
      }
      return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
    } });
    const tasks = [makeTask('A', 'src/a.rs')];
    const baseline = await fx.targetChanges.captureSnapshotTree();
    await expect(runEpoch(fx, tasks)).rejects.toThrow(/test.writer/i);
    expect(fx.checkpoint.getState().openEpochRecovery).toMatchObject({ epochBaselineTreeOid: baseline, integratedTaskIds: ['A'] });
    expect(await fileExists(join(fx.targetDir, 'test.rs'))).toBe(false);
    await fx.checkpoint.load(fx.config.projectName);
    expect((await runEpoch(fx, tasks)).status).toBe('completed');
    expect(migrations).toBe(1);
    expect(gitCommitCount(fx.targetDir)).toBe(2);
    expect(execFileSync('git', ['show', '--format=', '--name-only', 'HEAD'], { cwd: fx.targetDir, encoding: 'utf8' }).trim().split('\n').sort())
      .toEqual(['src/a.rs', 'test.rs']);
  });

  it('keeps staged as default and enables Cadre concurrentNodes only for ready-dag', async () => {
    const staged = await createFlowContext({
      scheduler: 'staged',
      onLaunch: async (inv) => makeSuccessAgentResult(inv, { status: 'completed', filesModified: [] }),
    });
    expect(staged.config.pipeline.migration.epochs.scheduler).toBe('staged');
    expect(computePhase4RunnerOptions(staged.ctx).concurrentNodes).toBeUndefined();

    const readyDag = await createFlowContext({
      scheduler: 'ready-dag',
      onLaunch: async (inv) => makeSuccessAgentResult(inv, { status: 'completed', filesModified: [] }),
    });
    expect(readyDag.config.pipeline.migration.epochs.scheduler).toBe('ready-dag');
    expect(computePhase4RunnerOptions(readyDag.ctx).concurrentNodes).toBe(true);
  });

  it('runs SQLite-shaped DAG (108, 223 -> 87, 219): both successors integrate before 108 finishes', { timeout: 20_000 }, async () => {
    const tasks = makeSqliteShapedTasks();
    const started: string[] = [];
    let release108!: () => void;
    const hold108 = new Promise<void>(resolve => { release108 = resolve; });
    const bothIntegrated = Promise.withResolvers<void>();
    let t108Finished = false;

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 4,
      onLaunch: async (inv) => {
        if (inv.agent === 'code-migrator') {
          started.push(inv.workItemId);
          if (inv.workItemId === 'task-87' || inv.workItemId === 'task-219') {
            expect(t108Finished).toBe(false);
          }
          if (inv.workItemId === 'task-108') {
            await hold108;
            t108Finished = true;
          }
          const workDir = privateDir(inv, fx.targetDir);
          const fileName = `t${inv.workItemId.replace('task-', '')}.rs`;
          await writeFile(join(workDir, 'src', fileName), `pub fn f_${inv.workItemId.replace('-', '_')}() {}\n`, 'utf8');
          return makeSuccessAgentResult(inv, {
            status: 'completed',
            filesModified: [`src/${fileName}`],
            summary: `Migrated ${inv.workItemId}`,
          });
        }
        if (inv.agent === 'parity-verifier') {
          return makeSuccessAgentResult(inv, {
            status: 'completed',
            parity: 'pass',
            issues: [],
            summary: 'ok',
          });
        }
        return makeSuccessAgentResult(inv, {
          status: 'completed',
          testsWritten: [],
          summary: 'ok',
        });
      },
    });

    const epoch: Epoch = { index: 0, tasks, levels: [0, 1] };
    const st = fx.checkpoint.getState();
    st.frozenEpochPlan = [{ index: 0, levels: [0, 1], taskIds: tasks.map(t => t.id) }];
    await saveFixturePlan(fx.ctx);

    const storeReceipt = fx.checkpoint.recordIntegratedReceipt.bind(fx.checkpoint);
    vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockImplementation(async (receipt, options) => {
      await storeReceipt(receipt, options);
      const saved = fx.checkpoint.getState().openEpochRecovery!.integratedTaskIds;
      if (saved.includes('task-87') && saved.includes('task-219')) bothIntegrated.resolve();
    });
    const flow = buildSyncEpochFlow(fx.ctx, [epoch]);
    const runner = new FlowRunner<MigrationFlowContext>();
    const runPromise = runner.run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx));

    try {
      await Promise.race([bothIntegrated.promise, runPromise]);
      expect(t108Finished).toBe(false);
      expect(started).toEqual(expect.arrayContaining(['task-108', 'task-223', 'task-87', 'task-219']));
      const disk = (await fx.checkpoint.peek())!;
      expect(disk.openEpochRecovery?.integratedTaskIds).toEqual(['task-219', 'task-223', 'task-87']);
      expect(disk.completedTasks).toEqual([]);
      expect(gitCommitCount(fx.targetDir)).toBe(1);
    } finally { release108(); }
    const result = await runPromise;
    expect(result.status).toBe('completed');
    expect(fx.checkpoint.getState().completedTasks.sort()).toEqual([
      'task-108', 'task-219', 'task-223', 'task-87',
    ]);
    expect(gitCommitCount(fx.targetDir)).toBe(2);
    expect(fx.checkpoint.getState().verifiedEpochAnchor?.epochIndex).toBe(0);
  });

  it('resumes from a non-prefix integrated set without replaying integrated tasks, matches serial reference tree byte-for-byte, and avoids double commits', { timeout: 20_000 }, async () => {
    const tasks = makeSqliteShapedTasks();
    const epoch: Epoch = { index: 0, tasks, levels: [0, 1] };

    // 1. Deterministic serial reference run (staged, concurrency 1)
    const refFx = await createFlowContext({
      scheduler: 'staged',
      maxParallelAgents: 1,
      onLaunch: async (inv) => {
        if (inv.agent === 'code-migrator') {
          const fileName = `t${inv.workItemId.replace('task-', '')}.rs`;
          await writeFile(join(refFx.targetDir, 'src', fileName), `pub fn f_${inv.workItemId.replace('-', '_')}() {}\n`, 'utf8');
          return makeSuccessAgentResult(inv, {
            status: 'completed',
            filesModified: [`src/${fileName}`],
            summary: 'ok',
          });
        }
        if (inv.agent === 'parity-verifier') {
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
      },
    });
    const refSt = refFx.checkpoint.getState();
    refSt.frozenEpochPlan = [{ index: 0, levels: [0, 1], taskIds: tasks.map(t => t.id) }];
    await saveFixturePlan(refFx.ctx);
    const refFlow = buildSyncEpochFlow(refFx.ctx, [epoch]);
    const refResult = await new FlowRunner<MigrationFlowContext>().run(refFlow, refFx.ctx, computePhase4RunnerOptions(refFx.ctx));
    expect(refResult.status).toBe('completed');
    const referenceTreeOid = await refFx.targetChanges.captureSnapshotTree();

    // 2. Ready-DAG run interrupted after non-prefix set {task-223, task-219} integrated (task-108 & task-87 fail/interrupt)
    const run1Migrated: string[] = [];
    const run2Migrated: string[] = [];
    let interruptRun = true;
    let release219!: () => void;
    const done219 = new Promise<void>(r => { release219 = r; });

    const dagFx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 4,
      onLaunch: async (inv) => {
        if (inv.agent === 'code-migrator') {
          if (interruptRun) {
            run1Migrated.push(inv.workItemId);
            if (inv.workItemId === 'task-108' || inv.workItemId === 'task-87') {
              await done219;
              return {
                ...makeSuccessAgentResult(inv, { status: 'failed', summary: 'interrupted' }),
                success: false,
                exitCode: 1,
                error: `Simulated interrupt on ${inv.workItemId}`,
              };
            }
          } else {
            run2Migrated.push(inv.workItemId);
          }
          const workDir = privateDir(inv, dagFx.targetDir);
          const fileName = `t${inv.workItemId.replace('task-', '')}.rs`;
          await writeFile(join(workDir, 'src', fileName), `pub fn f_${inv.workItemId.replace('-', '_')}() {}\n`, 'utf8');
          return makeSuccessAgentResult(inv, {
            status: 'completed',
            filesModified: [`src/${fileName}`],
            summary: 'ok',
          });
        }
        if (inv.agent === 'parity-verifier') {
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
      },
    });
    const storeReceipt = dagFx.checkpoint.recordIntegratedReceipt.bind(dagFx.checkpoint);
    vi.spyOn(dagFx.checkpoint, 'recordIntegratedReceipt').mockImplementation(async (receipt, options) => {
      await storeReceipt(receipt, options);
      if (receipt.taskIds.includes('task-219')) release219();
    });
    const dagSt = dagFx.checkpoint.getState();
    dagSt.frozenEpochPlan = [{ index: 0, levels: [0, 1], taskIds: tasks.map(t => t.id) }];
    await saveFixturePlan(dagFx.ctx);

    const flow1 = buildSyncEpochFlow(dagFx.ctx, [epoch]);
    await expect(
      new FlowRunner<MigrationFlowContext>().run(flow1, dagFx.ctx, computePhase4RunnerOptions(dagFx.ctx)),
    ).rejects.toThrow();

    // Non-prefix integrated set persisted: task-223 (and task-219) integrated, task-108 & task-87 NOT integrated
    const midState = dagFx.checkpoint.getState();
    expect(midState.completedTasks).toEqual([]);
    expect(midState.openEpochRecovery?.integratedTaskIds).toContain('task-223');
    expect(midState.openEpochRecovery?.integratedTaskIds).not.toContain('task-108');
    expect(midState.openEpochRecovery?.integratedTaskIds).not.toContain('task-87');
    expect(gitCommitCount(dagFx.targetDir)).toBe(1);

    // Resume (simulating --resume=integrated): integrated tasks MUST NOT replay!
    interruptRun = false;
    const integratedBeforeResume = new Set(midState.openEpochRecovery?.integratedTaskIds ?? []);
    // Reset failed subflow status to running (as CheckpointManager.load does on resume)
    if (midState.subflowCheckpoints?.['phase-4']) {
      midState.subflowCheckpoints['phase-4'].snapshot.status = 'running';
      midState.subflowCheckpoints['phase-4'].snapshot.error = undefined;
      await dagFx.checkpoint.save(midState);
    }

    const flow2 = buildSyncEpochFlow(dagFx.ctx, [epoch]);
    const res2 = await new FlowRunner<MigrationFlowContext>().run(flow2, dagFx.ctx, {
      checkpoint: new Phase4CheckpointAdapter(dagFx.checkpoint),
      concurrency: 4,
      concurrentNodes: true,
    });
    expect(res2.status).toBe('completed');

    // Already-integrated tasks were NOT replayed!
    for (const id of integratedBeforeResume) {
      expect(run2Migrated).not.toContain(id);
    }
    expect(run2Migrated).toContain('task-108');
    expect(run2Migrated).toContain('task-87');

    // Exact same final managed tree OID as serial reference and NO double commits!
    const finalDagTreeOid = await dagFx.targetChanges.captureSnapshotTree();
    expect(finalDagTreeOid).toBe(referenceTreeOid);
    expect(gitCommitCount(dagFx.targetDir)).toBe(2);
    expect(await readFile(join(dagFx.targetDir, 'src', 't108.rs'), 'utf8')).toContain('f_task_108');
  });

  it('does not unblock dependents when integration/ownership validation fails and preserves epoch boundaries', { timeout: 20_000 }, async () => {
    const tasks = makeSqliteShapedTasks();
    const started: string[] = [];

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 4,
      onLaunch: async (inv) => {
        if (inv.agent === 'code-migrator') {
          started.push(inv.workItemId);
          const workDir = privateDir(inv, fx.targetDir);
          if (inv.workItemId === 'task-223') {
            // Write out-of-scope file -> integration MUST fail and NEVER unblock 87 or 219
            await writeFile(join(workDir, 'src', 'rogue.rs'), 'pub fn rogue() {}\n', 'utf8');
          } else {
            const fileName = `t${inv.workItemId.replace('task-', '')}.rs`;
            await writeFile(join(workDir, 'src', fileName), 'pub fn ok() {}\n', 'utf8');
          }
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: [], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
      },
    });

    const epoch: Epoch = { index: 0, tasks, levels: [0, 1] };
    const st = fx.checkpoint.getState();
    st.frozenEpochPlan = [{ index: 0, levels: [0, 1], taskIds: tasks.map(t => t.id) }];
    await saveFixturePlan(fx.ctx);

    const flow = buildSyncEpochFlow(fx.ctx, [epoch]);
    await expect(
      new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx)),
    ).rejects.toThrow();
    expect(started).not.toContain('task-87');
    expect(started).not.toContain('task-219');
  });

  it('never crosses epoch boundaries on the fly: Epoch 1 waits for Epoch 0 commit', { timeout: 20_000 }, async () => {
    const events: string[] = [];
    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 4,
      onLaunch: async (inv) => {
        if (inv.agent === 'code-migrator') {
          events.push(`migrate:${inv.workItemId}`);
          if (inv.workItemId === 'task-e1') {
            // Epoch 0 MUST already be committed (task-e0 in completedTasks)!
            expect(fx.checkpoint.getState().completedTasks).toContain('task-e0');
          }
          const workDir = privateDir(inv, fx.targetDir);
          await writeFile(join(workDir, 'src', `${inv.workItemId}.rs`), `pub fn ${inv.workItemId.replace('-', '_')}() {}
`, 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: [`src/${inv.workItemId}.rs`], summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
      },
    });

    const t0 = makeTask('task-e0', 'src/task-e0.rs', []);
    const t1 = makeTask('task-e1', 'src/task-e1.rs', []);
    const epochs: Epoch[] = [
      { index: 0, tasks: [t0], levels: [0] },
      { index: 1, tasks: [t1], levels: [1] },
    ];
    const st = fx.checkpoint.getState();
    st.frozenEpochPlan = epochs.map(ep => ({ index: ep.index, levels: ep.levels, taskIds: ep.tasks.map(t => t.id) }));
    await saveFixturePlan(fx.ctx);

    const flow = buildSyncEpochFlow(fx.ctx, epochs);
    const res = await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx));
    expect(res.status).toBe('completed');
    expect(events).toEqual(['migrate:task-e0', 'migrate:task-e1']);
    expect(gitCommitCount(fx.targetDir)).toBe(3); // initial + epoch 0 + epoch 1
  });

  it('strict parity failure on predecessor prevents receipt creation and never launches dependents (halt and quarantine)', { timeout: 20_000 }, async () => {
    for (const exhaustionPolicy of ['halt', 'quarantine'] as const) {
      const tasks = makeSqliteShapedTasks();
      tasks[0]!.name = '[stubs] independent 108';
      const migrated: string[] = [];

      const fx = await createFlowContext({
        scheduler: 'ready-dag',
        maxParallelAgents: 4,
        onTaskExhaustion: exhaustionPolicy,
        onLaunch: async (inv) => {
          const workDir = privateDir(inv, fx.targetDir);
          if (inv.agent === 'code-migrator') {
            migrated.push(inv.workItemId);
            const fileName = `t${inv.workItemId.replace('task-', '')}.rs`;
            await writeFile(join(workDir, 'src', fileName), `pub fn f_${inv.workItemId.replace('-', '_')}() {}\n`, 'utf8');
            return makeSuccessAgentResult(inv, { status: 'completed', filesModified: [`src/${fileName}`], summary: 'ok' });
          }
          if (inv.agent === 'parity-verifier') {
            if (inv.workItemId === 'task-223') {
              return makeSuccessAgentResult(inv, {
                status: 'completed',
                parity: 'fail',
                issues: [{
                  severity: 'critical',
                  description: 'Missing core behavior in 223',
                  details: 'Return value diverges from C source',
                  sourceLocation: 'src/task-223.c:1',
                }],
                summary: 'parity failed',
              });
            }
            return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
          }
          if (inv.agent === 'parity-failure-resolver') {
            return makeSuccessAgentResult(inv, { status: 'failed', summary: 'unresolvable parity failure' });
          }
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
        },
      });

      const epoch: Epoch = { index: 0, tasks, levels: [0, 1] };
      const st = fx.checkpoint.getState();
      st.frozenEpochPlan = [{ index: 0, levels: [0, 1], taskIds: tasks.map(t => t.id) }];
      await saveFixturePlan(fx.ctx);

      const flow = buildSyncEpochFlow(fx.ctx, [epoch]);
      if (exhaustionPolicy === 'halt') {
        await expect(
          new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx)),
        ).rejects.toThrow();
        expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds ?? []).not.toContain('task-223');
      } else {
        const res = await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx));
        expect(res.status).toBe('completed');
        expect(fx.checkpoint.isTaskQuarantined('task-223')).toBe(true);
        expect(fx.checkpoint.isTaskQuarantined('task-87')).toBe(true);
        expect(fx.checkpoint.isTaskQuarantined('task-219')).toBe(true);
        expect(migrated.filter(id => id === 'task-108')).toHaveLength(1);
      }

      // Under BOTH halt and quarantine, failing predecessor 223 MUST NOT promote or release 87 / 219!
      expect(migrated).not.toContain('task-87');
      expect(migrated).not.toContain('task-219');
      expect(await fileExists(join(fx.targetDir, 'src', 't223.rs'))).toBe(false);
    }
  });

  it('same-unit sibling drift forces real combined-tree parity revalidation and failed revalidation never promotes', { timeout: 20_000 }, async () => {
    // 2 independent tasks in the same compilation unit starting from the same base T0
    const taskA: MigrationTask = { ...makeTask('task-a', 'src/ta.rs', []), compilationUnit: 'core' };
    const taskB: MigrationTask = { ...makeTask('task-b', 'src/tb.rs', []), compilationUnit: 'core' };
    const tasks = [taskA, taskB];

    let releaseTaskBParity!: () => void;
    const waitForTaskAIntegrated = new Promise<void>(r => { releaseTaskBParity = r; });
    let taskBParityCalls = 0;
    let sawCombinedSiblingInRevalidation = false;

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 2,
      onLaunch: async (inv) => {
        if (inv.agent === 'code-migrator') {
          const workDir = privateDir(inv, fx.targetDir);
          const fileName = inv.workItemId === 'task-a' ? 'ta.rs' : 'tb.rs';
          await writeFile(join(workDir, 'src', fileName), `pub fn ${inv.workItemId.replace('-', '_')}() {}\n`, 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: [`src/${fileName}`], summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          const workDir = privateDir(inv, fx.targetDir);
          if (inv.workItemId === 'task-b') {
            taskBParityCalls++;
            if (taskBParityCalls === 1) {
              // Wait until task-a has integrated so task-b's base T0 is now stale!
              await waitForTaskAIntegrated;
              return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'initial pass' });
            }
            // Second parity-verifier call MUST be combined-tree revalidation containing BOTH ta.rs & tb.rs!
            const hasTa = await fileExists(join(workDir, 'src', 'ta.rs'));
            const hasTb = await fileExists(join(workDir, 'src', 'tb.rs'));
            sawCombinedSiblingInRevalidation = hasTa && hasTb;
            // Fail revalidation -> MUST NOT promote task-b!
            return makeSuccessAgentResult(inv, {
              status: 'completed',
              parity: 'fail',
              issues: [{
                severity: 'major',
                description: 'Combined tree symbol clash with sibling task-a',
                details: 'Duplicate symbol in unit core',
                sourceLocation: 'src/task-b.c:1',
              }],
              summary: 'combined revalidation failed',
            });
          }
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
      },
    });

    const storeReceipt = fx.checkpoint.recordIntegratedReceipt.bind(fx.checkpoint);
    vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockImplementation(async (receipt, options) => {
      await storeReceipt(receipt, options);
      if (receipt.taskIds.includes('task-a')) releaseTaskBParity();
    });
    const epoch: Epoch = { index: 0, tasks, levels: [0] };
    const st = fx.checkpoint.getState();
    st.frozenEpochPlan = [{ index: 0, levels: [0], taskIds: tasks.map(t => t.id) }];
    await saveFixturePlan(fx.ctx);

    const flow = buildSyncEpochFlow(fx.ctx, [epoch]);
    await expect(
      new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx)),
    ).rejects.toThrow(/Integration failed for task-b/);

    expect(taskBParityCalls).toBe(2);
    expect(sawCombinedSiblingInRevalidation).toBe(true);
    // task-a promoted cleanly; task-b NEVER promoted!
    expect(await fileExists(join(fx.targetDir, 'src', 'ta.rs'))).toBe(true);
    expect(await fileExists(join(fx.targetDir, 'src', 'tb.rs'))).toBe(false);
    expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['task-a']);
  });

  it('separates declared worker writes from deterministic runtime barrel wiring (rejects unauthorized worker lib.rs edits)', { timeout: 20_000 }, async () => {
    const task = makeTask('task-barrel', 'src/tbarrel.rs', []);
    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 2,
      onLaunch: async (inv) => {
        if (inv.agent === 'code-migrator') {
          const workDir = privateDir(inv, fx.targetDir);
          await writeFile(join(workDir, 'src', 'tbarrel.rs'), 'pub fn ok() {}\n', 'utf8');
          // Worker illicitly mutates shared barrel src/lib.rs outside declared targetFiles!
          await writeFile(join(workDir, 'src', 'lib.rs'), '// unauthorized worker barrel edit\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['src/tbarrel.rs'], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
      },
    });

    const epoch: Epoch = { index: 0, tasks: [task], levels: [0] };
    const st = fx.checkpoint.getState();
    st.frozenEpochPlan = [{ index: 0, levels: [0], taskIds: [task.id] }];
    await saveFixturePlan(fx.ctx);

    const flow = buildSyncEpochFlow(fx.ctx, [epoch]);
    await expect(
      new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx)),
    ).rejects.toThrow(/outside declared ownership.*src\/lib\.rs/);
    expect(await readFile(join(fx.targetDir, 'src', 'lib.rs'), 'utf8')).toBe('// root\n');
  });

  it.each(['with-test-command', 'without-test-command'] as const)(
    'scopes in-epoch prior-receipt revalidation and verifies un-revalidated in-epoch prerequisites before releasing dependents (%s)',
    { timeout: 25_000 },
    async mode => {
      // A and B are independent; C depends on A and B so C dispatches only after B integrates on top of A.
      const tasks = [
        makeTask('task-a', 'src/a.rs', []),
        makeTask('task-b', 'src/b.rs', []),
        makeTask('task-c', 'src/c.rs', ['task-a', 'task-b']),
      ];
      const parityCalls = new Map<string, number>();
      const aIntegrated = Promise.withResolvers<void>();

      const fx = await createFlowContext({
        scheduler: 'ready-dag',
        maxParallelAgents: 2,
        onLaunch: async inv => {
          if (inv.agent === 'code-migrator') {
            if (inv.workItemId === 'task-b') await aIntegrated.promise;
            const workDir = privateDir(inv, fx.targetDir);
            const file = tasks.find(t => t.id === inv.workItemId)!.targetFiles[0]!;
            await writeFile(join(workDir, file), `pub fn ${inv.workItemId.replace('-', '_')}() {}\n`, 'utf8');
            return makeSuccessAgentResult(inv, { status: 'completed', filesModified: [file], summary: 'ok' });
          }
          if (inv.agent === 'parity-verifier') {
            parityCalls.set(inv.workItemId, (parityCalls.get(inv.workItemId) ?? 0) + 1);
            return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
          }
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
        },
      });
      const regressionLog = join(fx.root, 'regression.log');
      if (mode === 'with-test-command') {
        fx.config.target.testCommand = `pwd >> "${regressionLog}"`;
      }
      const storeReceipt = fx.checkpoint.recordIntegratedReceipt.bind(fx.checkpoint);
      vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockImplementation(async (receipt, opts) => {
        await storeReceipt(receipt, opts);
        if (receipt.taskIds.includes('task-a')) aIntegrated.resolve();
      });

      const epoch: Epoch = { index: 0, tasks, levels: [0, 1] };
      fx.checkpoint.getState().frozenEpochPlan = [{ index: 0, levels: [0, 1], taskIds: tasks.map(t => t.id) }];
      await saveFixturePlan(fx.ctx);

      const res = await new FlowRunner<MigrationFlowContext>().run(
        buildSyncEpochFlow(fx.ctx, [epoch]),
        fx.ctx,
        computePhase4RunnerOptions(fx.ctx),
      );
      expect(res.status).toBe('completed');
      if (mode === 'with-test-command') {
        // task-a was NOT re-audited by LLM when disjoint task-b integrated or before releasing task-c!
        expect(parityCalls.get('task-a')).toBe(1);
        expect(parityCalls.get('task-b')).toBe(1);
        expect(parityCalls.get('task-c')).toBe(1);
        const privateRuns = (await readFile(regressionLog, 'utf8')).trim().split('\n')
          .filter(line => line.includes('/state/workspaces/') || line.includes('/state/integrator-verify/'));
        // Exactly one deterministic workspace regression ran on the combined tree (reused before releasing task-c)
        expect(privateRuns).toHaveLength(1);
      } else {
        // Without testCommand, task-a is NOT re-audited on disjoint task-b integration,
        // but IS verified via parity before releasing dependent task-c (and at epoch commit if un-attested).
        expect(parityCalls.get('task-a')).toBeGreaterThanOrEqual(2);
      }
    },
  );

  it.each(['disjoint-drift', 'affected-drift'] as const)(
    'handles concurrent drift during revalidateCombinedTree with deterministic build+test on disjoint drift and full parity on affected drift (%s)',
    { timeout: 25_000 },
    async mode => {
      const taskA = mode === 'affected-drift'
        ? makeTask('task-a', 'src/shared.rs', [])
        : makeTask('task-a', 'src/ta.rs', []);
      const taskB: MigrationTask = mode === 'affected-drift'
        ? { ...makeTask('task-b', 'src/tb.rs', []), facadeFiles: ['src/shared.rs'] }
        : makeTask('task-b', 'src/tb.rs', []);
      const tasks = [taskA, taskB];

      const aIntegrated = Promise.withResolvers<void>();
      const bStarted = Promise.withResolvers<void>();
      let taskBParityCalls = 0;

      const fx = await createFlowContext({
        scheduler: 'ready-dag',
        maxParallelAgents: 2,
        onLaunch: async inv => {
          if (inv.agent === 'code-migrator') {
            const workDir = privateDir(inv, fx.targetDir);
            if (inv.workItemId === 'task-a') await bStarted.promise;
            if (inv.workItemId === 'task-b') bStarted.resolve();
            const file = tasks.find(t => t.id === inv.workItemId)!.targetFiles[0]!;
            await writeFile(join(workDir, file), `pub fn ${inv.workItemId.replace('-', '_')}() {}\n`, 'utf8');
            return makeSuccessAgentResult(inv, { status: 'completed', filesModified: [file], summary: 'ok' });
          }
          if (inv.agent === 'parity-verifier') {
            if (inv.workItemId === 'task-b') {
              taskBParityCalls++;
              if (taskBParityCalls === 1) await aIntegrated.promise;
            }
            return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
          }
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
        },
      });
      const cmdLog = join(fx.root, 'reval-cmds.log');
      fx.config.target.buildCommand = `echo build >> "${cmdLog}"`;
      fx.config.target.testCommand = `echo test >> "${cmdLog}"`;

      const storeReceipt = fx.checkpoint.recordIntegratedReceipt.bind(fx.checkpoint);
      vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockImplementation(async (receipt, opts) => {
        await storeReceipt(receipt, opts);
        if (receipt.taskIds.includes('task-a')) aIntegrated.resolve();
      });

      const epoch: Epoch = { index: 0, tasks, levels: [0] };
      fx.checkpoint.getState().frozenEpochPlan = [{ index: 0, levels: [0], taskIds: tasks.map(t => t.id) }];
      await saveFixturePlan(fx.ctx);

      const res = await new FlowRunner<MigrationFlowContext>().run(
        buildSyncEpochFlow(fx.ctx, [epoch]),
        fx.ctx,
        computePhase4RunnerOptions(fx.ctx),
      );
      expect(res.status).toBe('completed');
      const cmds = (await readFile(cmdLog, 'utf8')).trim().split('\n');
      expect(cmds).toContain('build');
      expect(cmds).toContain('test');
      if (mode === 'disjoint-drift') {
        // Disjoint drift uses deterministic build+test instead of a second cold LLM parity-verifier
        expect(taskBParityCalls).toBe(1);
      } else {
        // Affected drift (facade file changed by task-a) MUST re-run full LLM parity-verifier on task-b
        expect(taskBParityCalls).toBe(2);
      }
    },
  );

  it('attests un-revalidated Epoch 0 in-epoch receipts in workspaceRegression and rejects tampered epoch-0-test-check on recovery', { timeout: 25_000 }, async () => {
    const tasks = [makeTask('task-a', 'src/a.rs', []), makeTask('task-b', 'src/b.rs', ['task-a'])];
    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 2,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          const dir = privateDir(inv, fx.targetDir);
          const file = tasks.find(t => t.id === inv.workItemId)!.targetFiles[0]!;
          await writeFile(join(dir, file), `pub fn ${inv.workItemId.replace('-', '_')}() {}\n`, 'utf8');
        }
        return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
      },
    });
    fx.config.target.testCommand = 'test -f src/a.rs && test -f src/b.rs';

    const accept = fx.targetChanges.accept.bind(fx.targetChanges);
    const crash = vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (...args) => {
      const result = await accept(...args);
      if (args[0] === 'phase-4-epoch-0') throw new Error('stop after epoch 0 seal');
      return result;
    });
    await expect(
      new FlowRunner<MigrationFlowContext>().run(await planWithParent(fx, tasks), fx.ctx, computePhase4RunnerOptions(fx.ctx)),
    ).rejects.toThrow('stop after epoch 0 seal');
    crash.mockRestore();

    const wal = (await fx.targetChanges.inspectPending())!;
    expect(wal.epochSeal?.workspaceRegression).toEqual({ treeOid: wal.candidateTree, taskIds: ['task-a'] });

    // 1. Tamper epoch-0-test-check workspaceTestTreeOid in checkpoint -> MUST reject!
    const disk = (await fx.checkpoint.peek())!;
    const snapshot = disk.subflowCheckpoints!['phase-4']!.snapshot;
    const key = `${snapshot.flowId}/epoch-0-test-check`;
    const originalGate = snapshot.executionOutputs[key];
    snapshot.executionOutputs[key] = { success: true, workspaceTestTreeOid: '0'.repeat(40) };
    await fx.checkpoint.save(disk);
    await expect(resumeThroughStartup(fx, 'integrated')).rejects.toThrow(/Inconsistent final epoch proof/);
    expect(gitCommitCount(fx.targetDir)).toBe(1);

    // 2. Restore gate, but strip workspaceRegression from WAL -> un-revalidated task-a is unattested -> MUST reject!
    snapshot.executionOutputs[key] = originalGate;
    await fx.checkpoint.save(disk);
    const journalDir = join(fx.ctx.paths.stateDir, 'transaction-journal');
    const journalPath = join(journalDir, (await readdir(journalDir))[0]!);
    const strippedSeal = { ...wal, epochSeal: { ...wal.epochSeal!, workspaceRegression: undefined } };
    await writeFile(journalPath, JSON.stringify(strippedSeal));
    await expect(resumeThroughStartup(fx, 'integrated')).rejects.toThrow(/Inconsistent final epoch proof/);
    expect(gitCommitCount(fx.targetDir)).toBe(1);

    // 3. Restore valid WAL -> startup recovery completes cleanly!
    await writeFile(journalPath, JSON.stringify(wal));
    expect((await resumeThroughStartup(fx, 'integrated')).status).toBe('completed');
    expect((await fx.checkpoint.peek())?.completedTasks.sort()).toEqual(['task-a', 'task-b']);
    expect(gitCommitCount(fx.targetDir)).toBe(2);
  });

  it.each(['testEveryNEpochs-gt-1', 'no-test-command'] as const)(
    'requires reverifiedTaskIds for un-revalidated in-epoch tasks when workspace test does not attest epoch (%s)',
    { timeout: 25_000 },
    async variant => {
      const tasks = variant === 'testEveryNEpochs-gt-1'
        ? [
            makeTask('task-a', 'src/a.rs', []),
            makeTask('task-b', 'src/b.rs', []),
            makeTask('task-tail', 'src/tail.rs', ['task-a', 'task-b']),
          ]
        : [makeTask('task-a', 'src/a.rs', []), makeTask('task-b', 'src/b.rs', [])];
      const aIntegrated = Promise.withResolvers<void>();
      const fx = await createFlowContext({
        scheduler: 'ready-dag',
        maxParallelAgents: 2,
        onLaunch: async inv => {
          if (inv.agent === 'code-migrator') {
            if (inv.workItemId === 'task-b') await aIntegrated.promise;
            const dir = privateDir(inv, fx.targetDir);
            const file = tasks.find(t => t.id === inv.workItemId)!.targetFiles[0]!;
            await writeFile(join(dir, file), `pub fn ${inv.workItemId.replace('-', '_')}() {}\n`, 'utf8');
          }
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        },
      });
      if (variant === 'testEveryNEpochs-gt-1') {
        fx.config.pipeline.migration.epochs.levelsPerSync = 1;
        fx.config.pipeline.migration.epochs.testEveryNEpochs = 2;
        fx.config.target.testCommand = 'true';
      }
      const saveReceipt = fx.checkpoint.recordIntegratedReceipt.bind(fx.checkpoint);
      vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockImplementation(async (r, opts) => {
        await saveReceipt(r, opts);
        if (r.taskIds.includes('task-a')) aIntegrated.resolve();
      });

      const accept = fx.targetChanges.accept.bind(fx.targetChanges);
      const crash = vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (...args) => {
        const result = await accept(...args);
        if (args[0] === 'phase-4-epoch-0') throw new Error('stop after epoch 0 seal');
        return result;
      });
      await expect(
        new FlowRunner<MigrationFlowContext>().run(await planWithParent(fx, tasks), fx.ctx, computePhase4RunnerOptions(fx.ctx)),
      ).rejects.toThrow('stop after epoch 0 seal');
      crash.mockRestore();

      const wal = (await fx.targetChanges.inspectPending())!;
      expect(wal.epochSeal?.workspaceRegression).toBeUndefined();
      expect(wal.epochSeal?.reverifiedTaskIds).toContain('task-a');

      const journalDir = join(fx.ctx.paths.stateDir, 'transaction-journal');
      const journalPath = join(journalDir, (await readdir(journalDir))[0]!);

      // Omit un-revalidated task-a from reverifiedTaskIds -> MUST reject!
      await writeFile(journalPath, JSON.stringify({
        ...wal,
        epochSeal: {
          ...wal.epochSeal!,
          reverifiedTaskIds: wal.epochSeal!.reverifiedTaskIds.filter(id => id !== 'task-a'),
        },
      }));
      await expect(resumeThroughStartup(fx, 'integrated')).rejects.toThrow(/Inconsistent final epoch proof/);
      expect(gitCommitCount(fx.targetDir)).toBe(1);

      // Forge workspaceRegression when epoch-0-test-check never attested -> MUST reject!
      await writeFile(journalPath, JSON.stringify({
        ...wal,
        epochSeal: {
          ...wal.epochSeal!,
          reverifiedTaskIds: [],
          workspaceRegression: { treeOid: wal.candidateTree, taskIds: ['task-a'] },
        },
      }));
      await expect(resumeThroughStartup(fx, 'integrated')).rejects.toThrow(/Inconsistent final epoch proof/);
      expect(gitCommitCount(fx.targetDir)).toBe(1);

      // Restore valid WAL -> completes cleanly!
      await writeFile(journalPath, JSON.stringify(wal));
      expect((await resumeThroughStartup(fx, 'integrated')).status).toBe('completed');
    },
  );

  it('excludes deterministic Cargo syncTargetModuleTree barrel edits from O(N^2) overlap re-audits while revalidating real src/lib.rs edits', { timeout: 25_000 }, async () => {
    // Disjoint new-module tasks A, B, C (C depends on A & B) plus task D that directly edits src/lib.rs.
    const tasks = [
      makeTask('task-a', 'src/mod_a.rs', []),
      makeTask('task-b', 'src/mod_b.rs', []),
      makeTask('task-c', 'src/mod_c.rs', ['task-a', 'task-b']),
      makeTask('task-d', 'src/lib.rs', ['task-c']),
    ];
    const parityCalls = new Map<string, number>();
    const parityBeforeD = new Map<string, number>();
    const aIntegrated = Promise.withResolvers<void>();

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 2,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          if (inv.workItemId === 'task-b') await aIntegrated.promise;
          if (inv.workItemId === 'task-d') {
            for (const [k, v] of parityCalls) parityBeforeD.set(k, v);
          }
          const dir = privateDir(inv, fx.targetDir);
          if (inv.workItemId === 'task-d') {
            const currentLib = await readFile(join(dir, 'src/lib.rs'), 'utf8');
            expect(currentLib).toContain('pub mod mod_a;');
            expect(currentLib).toContain('pub mod mod_b;');
            expect(currentLib).toContain('pub mod mod_c;');
            await writeFile(join(dir, 'src/lib.rs'), `${currentLib}// direct worker barrel edit\n`, 'utf8');
          } else {
            const file = tasks.find(t => t.id === inv.workItemId)!.targetFiles[0]!;
            await writeFile(join(dir, file), `pub fn ${inv.workItemId.replace('-', '_')}() {}\n`, 'utf8');
          }
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: [tasks.find(t => t.id === inv.workItemId)!.targetFiles[0]!], summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          parityCalls.set(inv.workItemId, (parityCalls.get(inv.workItemId) ?? 0) + 1);
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
      },
    });
    // Real Cargo.toml so syncTargetModuleTree actually mutates src/lib.rs for every new Rust module!
    await writeFile(join(fx.targetDir, 'Cargo.toml'), '[package]\nname = "barrel-fixture"\nversion = "0.1.0"\nedition = "2021"\n', 'utf8');
    execFileSync('git', ['add', 'Cargo.toml'], { cwd: fx.targetDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '--no-verify', '-m', 'add Cargo.toml'], { cwd: fx.targetDir, stdio: 'pipe' });
    fx.config.target.testCommand = 'true';
    fx.config.pipeline.migration.epochs.levelsPerSync = 4;

    const observedReceipts = new Map<string, { changedPaths: string[]; wiringPaths?: string[] }>();
    const saveReceipt = fx.checkpoint.recordIntegratedReceipt.bind(fx.checkpoint);
    vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockImplementation(async (r, opts) => {
      await saveReceipt(r, opts);
      for (const id of r.taskIds) observedReceipts.set(id, { changedPaths: [...r.changedPaths], wiringPaths: r.wiringPaths ? [...r.wiringPaths] : undefined });
      if (r.taskIds.includes('task-a')) aIntegrated.resolve();
    });

    const epoch: Epoch = { index: 0, tasks, levels: [0, 1, 2] };
    fx.checkpoint.getState().frozenEpochPlan = [{ index: 0, levels: [0, 1, 2], taskIds: tasks.map(t => t.id) }];
    await saveFixturePlan(fx.ctx);

    const res = await new FlowRunner<MigrationFlowContext>().run(
      buildSyncEpochFlow(fx.ctx, [epoch]),
      fx.ctx,
      computePhase4RunnerOptions(fx.ctx),
    );
    expect(res.status).toBe('completed');

    // Before direct edit task-d ran, NO spurious O(N^2) parity re-audits occurred despite src/lib.rs changing on every task!
    expect(parityBeforeD.get('task-a')).toBe(1);
    expect(parityBeforeD.get('task-b')).toBe(1);
    expect(parityBeforeD.get('task-c')).toBe(1);

    // Deterministic wiring receipts separate wiringPaths from worker-authored changedPaths
    expect(observedReceipts.get('task-a')).toEqual({ changedPaths: ['src/lib.rs', 'src/mod_a.rs'], wiringPaths: ['src/lib.rs'] });
    expect(observedReceipts.get('task-b')).toEqual({ changedPaths: ['src/lib.rs', 'src/mod_b.rs'], wiringPaths: ['src/lib.rs'] });
    expect(observedReceipts.get('task-c')).toEqual({ changedPaths: ['src/lib.rs', 'src/mod_c.rs'], wiringPaths: ['src/lib.rs'] });
    expect(observedReceipts.get('task-d')).toEqual({ changedPaths: ['src/lib.rs'], wiringPaths: undefined });

    // Direct worker edit to src/lib.rs in task-d STILL triggered revalidation of prior tasks!
    expect(parityCalls.get('task-a')).toBe(2);
    expect(parityCalls.get('task-b')).toBe(2);
    expect(parityCalls.get('task-c')).toBe(2);
    expect(parityCalls.get('task-d')).toBe(1);
    expect(await readFile(join(fx.targetDir, 'src/lib.rs'), 'utf8')).toContain('// direct worker barrel edit');
  });

  it.each(['unknown-ownership-drift', 'broad-repair-drift', 'test-failure', 'test-mutates-source'] as const)(
    'revalidateCombinedTree fails closed on %s',
    { timeout: 25_000 },
    async scenario => {
      const taskA: MigrationTask = scenario === 'unknown-ownership-drift'
        ? { ...makeTask('task-a', 'src/extra.rs', []), targetFiles: [] }
        : makeTask('task-a', 'src/ta.rs', []);
      const taskB = makeTask('task-b', 'src/tb.rs', []);
      const tasks = scenario === 'broad-repair-drift' ? [taskB] : [taskA, taskB];

      const aIntegrated = Promise.withResolvers<void>();
      const bStarted = Promise.withResolvers<void>();
      let taskBParityCalls = 0;

      const fx = await createFlowContext({
        scheduler: 'ready-dag',
        maxParallelAgents: 2,
        onLaunch: async inv => {
          if (inv.agent === 'code-migrator') {
            const dir = privateDir(inv, fx.targetDir);
            if (inv.workItemId === 'task-a') {
              await bStarted.promise;
              await writeFile(join(dir, scenario === 'unknown-ownership-drift' ? 'src/extra.rs' : 'src/ta.rs'), 'pub fn a() {}\n', 'utf8');
            } else {
              bStarted.resolve();
              await writeFile(join(dir, 'src/tb.rs'), 'pub fn b() {}\n', 'utf8');
            }
          } else if (inv.agent === 'parity-verifier') {
            if (inv.workItemId === 'task-b') {
              taskBParityCalls++;
              if (taskBParityCalls === 1 && scenario !== 'broad-repair-drift') await aIntegrated.promise;
            }
          }
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        },
      });
      if (scenario === 'unknown-ownership-drift' || scenario === 'broad-repair-drift') {
        fx.config.target.testCommand = 'true';
      } else if (scenario === 'test-failure') {
        fx.config.target.testCommand = 'if test -f src/ta.rs && test -f src/tb.rs; then exit 1; fi';
      } else {
        fx.config.target.testCommand = 'if test -f src/ta.rs && test -f src/tb.rs; then printf dirty > src/lib.rs; fi';
      }

      const saveReceipt = fx.checkpoint.recordIntegratedReceipt.bind(fx.checkpoint);
      vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockImplementation(async (r, opts) => {
        await saveReceipt(r, opts);
        if (r.taskIds.includes('task-a')) aIntegrated.resolve();
      });

      let repairTriggered = false;
      const integrateSpy = scenario === 'broad-repair-drift'
        ? vi.spyOn(SingleWriterIntegrator.prototype, 'integrate').mockImplementation(async function (this: SingleWriterIntegrator, cand) {
            if (!repairTriggered && cand.taskId === 'task-b') {
              repairTriggered = true;
              await this.runExclusiveRepair({
                epochIndex: cand.epochIndex,
                planFingerprint: cand.planFingerprint,
                repairId: 'concurrent-broad-repair',
                taskIds: [],
                mutate: async dir => {
                  await writeFile(join(dir, 'src/repaired.rs'), 'pub fn repaired() {}\n', 'utf8');
                },
              });
            }
            integrateSpy!.mockRestore();
            return this.integrate(cand);
          })
        : undefined;

      try {
        const epoch: Epoch = { index: 0, tasks, levels: [0] };
        fx.checkpoint.getState().frozenEpochPlan = [{ index: 0, levels: [0], taskIds: tasks.map(t => t.id) }];
        await saveFixturePlan(fx.ctx);

        const run = new FlowRunner<MigrationFlowContext>().run(
          buildSyncEpochFlow(fx.ctx, [epoch]),
          fx.ctx,
          computePhase4RunnerOptions(fx.ctx),
        );
        if (scenario === 'unknown-ownership-drift' || scenario === 'broad-repair-drift') {
          expect((await run).status).toBe('completed');
          // Unknown-ownership or broad-repair concurrent drift MUST fail closed to full LLM parity re-audit even with testCommand!
          expect(taskBParityCalls).toBe(2);
        } else if (scenario === 'test-failure') {
          await expect(run).rejects.toThrow(/Integration failed for task-b/);
          expect(await fileExists(join(fx.targetDir, 'src/tb.rs'))).toBe(false);
          expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['task-a']);
        } else {
          await expect(run).rejects.toThrow(/Combined-tree test changed managed files for task-b/);
          expect(await fileExists(join(fx.targetDir, 'src/tb.rs'))).toBe(false);
          expect(await readFile(join(fx.targetDir, 'src/lib.rs'), 'utf8')).toBe('// root\n');
        }
      } finally {
        integrateSpy?.mockRestore();
      }
    },
  );

  it('revalidateCombinedTree runs deterministic build+test without redundant parity on zero-delta rebasedGeneration', { timeout: 25_000 }, async () => {
    const tasks = [makeTask('task-a', 'src/ta.rs', []), makeTask('task-b', 'src/tb.rs', [])];
    const bSaved = Promise.withResolvers<void>();
    const aIntegrated = Promise.withResolvers<void>();
    let bMigrations = 0;
    let bParityCalls = 0;
    let crashOnce = true;

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 2,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          const dir = privateDir(inv, fx.targetDir);
          if (inv.workItemId === 'task-a') {
            await bSaved.promise;
            await writeFile(join(dir, 'src/ta.rs'), 'pub fn a() {}\n', 'utf8');
          } else {
            bMigrations++;
            await writeFile(join(dir, 'src/tb.rs'), 'pub fn b() {}\n', 'utf8');
          }
        } else if (inv.agent === 'parity-verifier' && inv.workItemId === 'task-b') {
          if (crashOnce) {
            crashOnce = false;
            await aIntegrated.promise;
            throw new Error('simulated crash after saveTask');
          }
          bParityCalls++;
        }
        return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
      },
    });
    const native = await NativeGitRun.open({
      targetRoot: fx.targetDir, stateDir: fx.ctx.paths.stateDir, projectName: fx.config.projectName,
      ...fx.config.target.git,
    }, false);
    fx.config.target.outputPath = native.controlDir;
    const changes = new TargetChangeSetManager(native.controlDir, fx.ctx.paths.stateDir, fx.ctx.logger, undefined, native);
    const v = await native.verified();
    await changes.materializeTreeToDirectory(v.tree, native.controlDir, v.commit);
    fx.ctx = {
      ...fx.ctx,
      targetChanges: changes,
      contextBuilder: new ContextBuilder(fx.config, fx.ctx.paths.root, fx.ctx.paths),
    };
    fx.targetChanges = changes;
    fx.config.target.buildCommand = 'true';
    fx.config.target.testCommand = 'test -f src/ta.rs && test -f src/tb.rs';

    const origSaveTask = native.saveTask.bind(native);
    vi.spyOn(native, 'saveTask').mockImplementation(async (...args) => {
      await origSaveTask(...args);
      if (args[1] === 'task-b') bSaved.resolve();
    });
    const origSavedTask = native.savedTask.bind(native);
    let sawRestoredCandidate = false;
    vi.spyOn(native, 'savedTask').mockImplementation(async (...args) => {
      const found = await origSavedTask(...args);
      if (args[1] === 'task-b' && found) sawRestoredCandidate = true;
      return found;
    });
    const saveReceipt = fx.checkpoint.recordIntegratedReceipt.bind(fx.checkpoint);
    vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockImplementation(async (r, opts) => {
      await saveReceipt(r, opts);
      if (r.taskIds.includes('task-a')) aIntegrated.resolve();
    });

    // Run 1: task-b saves candidate on T0, task-a integrates T0 -> T1, then task-b crashes before integration.
    await expect(
      new FlowRunner<MigrationFlowContext>().run(
        await planWithParent(fx, tasks),
        fx.ctx,
        computePhase4RunnerOptions(fx.ctx),
      ),
    ).rejects.toThrow(/simulated crash after saveTask/);

    // Run 2: resume on T1 restores task-b's saved delta (rebasedGeneration=true, treeDelta=[]),
    // runs deterministic build+test inside revalidateCombinedTree without a redundant second parity call!
    let sawRebasedFlag = false;
    const integrateSpy = vi.spyOn(SingleWriterIntegrator.prototype, 'integrate').mockImplementation(async function (this: SingleWriterIntegrator, cand) {
      if (cand.taskId === 'task-b' && cand.rebasedGeneration) sawRebasedFlag = true;
      integrateSpy.mockRestore();
      return this.integrate(cand);
    });
    try {
      const res = await new FlowRunner<MigrationFlowContext>().run(
        await planWithParent(fx, tasks),
        fx.ctx,
        computePhase4RunnerOptions(fx.ctx),
      );
      expect(res.status).toBe('completed');
    } finally {
      integrateSpy.mockRestore();
    }
    expect(sawRestoredCandidate).toBe(true);
    expect(sawRebasedFlag).toBe(true);
    // Resume reused the saved candidate generation without re-running code-migrator!
    expect(bMigrations).toBe(1);
    // Exactly one parity-verifier run on the rebased tree — zero-delta rebasedGeneration did not re-audit parity!
    expect(bParityCalls).toBe(1);
  });

  it('computeReadyDagInEpochDependencies serializes exact and prefix target-file overlaps acyclically without mutating tasks', () => {
    const targetRoot = '/workspace/target-root';
    const taskB = makeTask('task-b', './src/shared.rs', ['task-a']);
    const taskA = makeTask('task-a', `${targetRoot}/src/shared.rs`, []);
    const taskC = { ...makeTask('task-c', 'src/shared.rs', []), targetFiles: ['src/shared.rs', 'src/dir'] };
    const taskD = makeTask('task-d', 'src/dir/sub.rs', []);
    const taskE = makeTask('task-e', 'src/disjoint.rs', []);

    // Intentionally pass task-b before its explicit dependency task-a
    const deps = computeReadyDagInEpochDependencies([taskB, taskA, taskC, taskD, taskE], targetRoot);
    expect(deps.get('task-a')).toEqual([]);
    // Layer 0 in topological order is [task-a, task-c, task-d, task-e], Layer 1 is [task-b]
    // task-c overlaps task-a on src/shared.rs; task-d overlaps task-c on src/dir; task-b depends on task-a explicitly and task-c on src/shared.rs
    expect(deps.get('task-c')).toEqual(['task-a']);
    expect(deps.get('task-d')).toEqual(['task-c']);
    expect(deps.get('task-e')).toEqual([]);
    expect(deps.get('task-b')).toEqual(['task-a', 'task-c']);

    // Original task.dependencies arrays remain untouched
    expect(taskA.dependencies).toEqual([]);
    expect(taskB.dependencies).toEqual(['task-a']);
    expect(taskC.dependencies).toEqual([]);
    expect(taskD.dependencies).toEqual([]);
  });

  it.each([
    'breaks-A',
    'preserves-A',
    ...(process.platform === 'darwin' ? ['preserves-A-native-git' as const] : []),
  ] as const)(
    'handles same-epoch shared-file dependent A -> B (with in-epoch dependent C of A): %s',
    { timeout: 25_000 },
    async variant => {
      const taskA = makeTask('task-a', 'src/shared.rs', []);
      const taskC = makeTask('task-c', 'src/consumer.rs', ['task-a']);
      const taskB = makeTask('task-b', 'src/shared.rs', ['task-a', 'task-c']);
      const tasks = [taskA, taskC, taskB];
      const revalidatedAfterB: string[] = [];

      const fx = await createFlowContext({
        scheduler: 'ready-dag',
        maxParallelAgents: 2,
        onLaunch: async inv => {
          const ok = makeSuccessAgentResult(inv, { status: 'completed', taskId: inv.workItemId, parity: 'pass', issues: [], summary: 'ok' });
          if (inv.agent === 'test-writer') return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [] });
          const dir = privateDir(inv, fx.targetDir);
          const sharedPath = join(dir, 'src/shared.rs');
          if (inv.agent === 'code-migrator') {
            if (inv.workItemId === 'task-a') {
              await writeFile(sharedPath, 'pub fn a() -> i32 { 1 }\n', 'utf8');
            } else if (inv.workItemId === 'task-c') {
              await writeFile(join(dir, 'src/consumer.rs'), 'pub fn c() -> i32 { crate::shared::a() }\n', 'utf8');
            } else if (inv.workItemId === 'task-b') {
              const existing = await readFile(sharedPath, 'utf8');
              expect(existing).toContain('pub fn a()');
              await writeFile(
                sharedPath,
                variant === 'breaks-A'
                  ? 'pub fn b() -> i32 { 2 }\n'
                  : `${existing}pub fn b() -> i32 { 2 }\n`,
                'utf8',
              );
            }
            return ok;
          }
          if (inv.agent === 'parity-verifier') {
            const sharedContent = await fileExists(sharedPath) ? await readFile(sharedPath, 'utf8') : '';
            if (sharedContent.includes('pub fn b()') && (inv.workItemId === 'task-a' || inv.workItemId === 'task-c')) {
              revalidatedAfterB.push(inv.workItemId);
              if (inv.workItemId === 'task-a' && !sharedContent.includes('pub fn a()')) {
                return makeSuccessAgentResult(inv, {
                  status: 'completed',
                  parity: 'fail',
                  issues: [{ severity: 'critical', description: 'missing a()', details: 'task-b broke task-a', sourceLocation: 'src/a.c:1' }],
                  summary: 'broken',
                });
              }
            }
            return ok;
          }
          return ok;
        },
      });

      let native: NativeGitRun | undefined;
      if (variant === 'preserves-A-native-git') {
        native = await NativeGitRun.open({
          targetRoot: fx.targetDir,
          stateDir: fx.ctx.paths.stateDir,
          projectName: fx.config.projectName,
          ...fx.config.target.git,
        }, false);
        fx.config.target.outputPath = native.controlDir;
        const changes = new TargetChangeSetManager(native.controlDir, fx.ctx.paths.stateDir, fx.ctx.logger, undefined, native);
        const v = await native.verified();
        await changes.materializeTreeToDirectory(v.tree, native.controlDir, v.commit);
        fx.ctx = {
          ...fx.ctx,
          targetChanges: changes,
          contextBuilder: new ContextBuilder(fx.config, fx.ctx.paths.root, fx.ctx.paths),
        };
        fx.targetChanges = changes;
      }

      const flow = await planWithParent(fx, tasks);
      const runPromise = new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx));

      if (variant === 'breaks-A') {
        await expect(runPromise).rejects.toThrow(/Integration failed for task-b/);
        expect(revalidatedAfterB).toContain('task-a');
        expect(await readFile(join(fx.targetDir, 'src/shared.rs'), 'utf8')).toBe('pub fn a() -> i32 { 1 }\n');
        expect(fx.checkpoint.getState().failedTasks.map(f => f.taskId)).toContain('task-b');
        expect(gitCommitCount(fx.targetDir)).toBe(1);
      } else {
        expect((await runPromise).status).toBe('completed');
        expect(revalidatedAfterB).toContain('task-a');
        expect(revalidatedAfterB).toContain('task-c');
        expect(fx.checkpoint.getState().completedTasks.sort()).toEqual(['task-a', 'task-b', 'task-c']);
        expect(await readFile(join(fx.config.target.outputPath, 'src/shared.rs'), 'utf8')).toBe('pub fn a() -> i32 { 1 }\npub fn b() -> i32 { 2 }\n');
        if (native) {
          expect(execFileSync('git', ['show', `${native.verifiedRef}:src/shared.rs`], { cwd: fx.targetDir, encoding: 'utf8' })).toBe('pub fn a() -> i32 { 1 }\npub fn b() -> i32 { 2 }\n');
        } else {
          expect(gitCommitCount(fx.targetDir)).toBe(2);
        }
      }
    },
  );

  it('serializes independent same-epoch siblings sharing a target file so B starts on A tree with zero conflict retries', { timeout: 25_000 }, async () => {
    // No task.dependencies edge between task-a and task-b, yet both own src/shared.rs
    const tasks = [
      makeTask('task-a', 'src/shared.rs', []),
      makeTask('task-b', 'src/shared.rs', []),
    ];
    let activeMigrators = 0;
    let peakMigrators = 0;
    let aMigratorRuns = 0;
    let bMigratorRuns = 0;
    let bSawAOnAttempt1 = false;
    let aRevalidatedAfterB = false;

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 4,
      onLaunch: async inv => {
        const ok = makeSuccessAgentResult(inv, { status: 'completed', taskId: inv.workItemId, parity: 'pass', issues: [], summary: 'ok' });
        if (inv.agent === 'test-writer') return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [] });
        const dir = privateDir(inv, fx.targetDir);
        const sharedPath = join(dir, 'src/shared.rs');
        if (inv.agent === 'code-migrator') {
          activeMigrators++;
          peakMigrators = Math.max(peakMigrators, activeMigrators);
          try {
            if (inv.workItemId === 'task-a') {
              aMigratorRuns++;
              await new Promise(r => setTimeout(r, 40));
              await writeFile(sharedPath, 'pub fn a() -> i32 { 1 }\n', 'utf8');
            } else if (inv.workItemId === 'task-b') {
              bMigratorRuns++;
              const existing = await fileExists(sharedPath) ? await readFile(sharedPath, 'utf8') : '';
              if (bMigratorRuns === 1 && existing.includes('pub fn a()')) {
                bSawAOnAttempt1 = true;
              }
              await writeFile(sharedPath, `${existing}pub fn b() -> i32 { 2 }\n`, 'utf8');
            }
          } finally {
            activeMigrators--;
          }
          return ok;
        }
        if (inv.agent === 'parity-verifier' && inv.workItemId === 'task-a') {
          const content = await readFile(sharedPath, 'utf8');
          if (content.includes('pub fn b()')) aRevalidatedAfterB = true;
        }
        return ok;
      },
    });
    fx.config.execution.maxRetriesPerTask = 3;

    const flow = await planWithParent(fx, tasks);
    expect((await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx))).status).toBe('completed');
    expect(peakMigrators).toBe(1);
    expect(aMigratorRuns).toBe(1);
    expect(bMigratorRuns).toBe(1);
    expect(bSawAOnAttempt1).toBe(true);
    expect(aRevalidatedAfterB).toBe(true);
    expect(await readFile(join(fx.targetDir, 'src/shared.rs'), 'utf8')).toBe('pub fn a() -> i32 { 1 }\npub fn b() -> i32 { 2 }\n');
  });

  it('clears transient migrator retry failures from failedTasks on success and records terminal integration failure', { timeout: 25_000 }, async () => {
    const tasks = [
      makeTask('task-ok-retry', 'src/ok.rs', []),
      makeTask('task-fail-int', 'src/fail.rs', ['task-ok-retry']),
    ];
    let okAttempts = 0;

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        const ok = makeSuccessAgentResult(inv, { status: 'completed', taskId: inv.workItemId, parity: 'pass', issues: [], summary: 'ok' });
        if (inv.agent === 'test-writer') return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [] });
        const dir = privateDir(inv, fx.targetDir);
        if (inv.agent === 'code-migrator') {
          if (inv.workItemId === 'task-ok-retry') {
            okAttempts++;
            if (okAttempts === 1) {
              return {
                ...ok,
                success: false,
                exitCode: 0,
                error: 'needs-review transient failure',
                extensions: {
                  outputParsed: true,
                  structuredStatus: 'needs-review',
                  failureKind: 'review-required',
                  structuredOutput: { status: 'needs-review', taskId: 'task-ok-retry' },
                },
              };
            }
            await writeFile(join(dir, 'src/ok.rs'), 'pub fn ok() -> i32 { 1 }\n', 'utf8');
            return ok;
          }
          // task-fail-int writes an out-of-scope file -> terminal integration failure
          await writeFile(join(dir, 'src/rogue.rs'), 'pub fn rogue() {}\n', 'utf8');
          return ok;
        }
        return ok;
      },
    });
    fx.config.execution.maxRetriesPerTask = 2;
    fx.config.agent.rateLimitBackoff.initialDelayMs = 0;

    const flow = await planWithParent(fx, tasks);
    await expect(
      new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx)),
    ).rejects.toThrow(/Integration failed for task-fail-int/);

    expect(okAttempts).toBe(2);
    const failedIds = fx.checkpoint.getState().failedTasks.map(f => f.taskId);
    expect(failedIds).not.toContain('task-ok-retry');
    expect(failedIds).toEqual(['task-fail-int']);
    expect(fx.checkpoint.getState().openEpochRecovery?.integratedTaskIds).toEqual(['task-ok-retry']);
  });

  it('verifies unmodified transitive dependents deterministically when build+test are configured while running diff-scoped parity on direct shared-file owners', { timeout: 25_000 }, async () => {
    // Reproduces the SQLite task-119-0 -> task-174-0 -> task-198-0 pattern:
    // task-a owns src/shared.rs, task-c owns src/consumer.rs (depends on task-a),
    // task-b owns src/shared.rs (depends on task-a and task-c).
    const taskA = makeTask('task-a', 'src/shared.rs', []);
    const taskC = makeTask('task-c', 'src/consumer.rs', ['task-a']);
    const taskB = makeTask('task-b', 'src/shared.rs', ['task-a', 'task-c']);
    const parityCalls = new Map<string, number>();
    let sawTargetedRegressionPromptForA = false;

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 2,
      onLaunch: async inv => {
        const ok = makeSuccessAgentResult(inv, { status: 'completed', taskId: inv.workItemId, parity: 'pass', issues: [], summary: 'ok' });
        if (inv.agent === 'test-writer') return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [] });
        const dir = privateDir(inv, fx.targetDir);
        const sharedPath = join(dir, 'src/shared.rs');
        if (inv.agent === 'code-migrator') {
          if (inv.workItemId === 'task-a') {
            await writeFile(sharedPath, 'pub fn a() -> i32 { 1 }\n', 'utf8');
          } else if (inv.workItemId === 'task-c') {
            await writeFile(join(dir, 'src/consumer.rs'), 'pub fn c() -> i32 { crate::shared::a() }\n', 'utf8');
          } else if (inv.workItemId === 'task-b') {
            const existing = await readFile(sharedPath, 'utf8');
            await writeFile(sharedPath, `${existing}pub fn b() -> i32 { 2 }\n`, 'utf8');
          }
          return ok;
        }
        if (inv.agent === 'parity-verifier') {
          parityCalls.set(inv.workItemId, (parityCalls.get(inv.workItemId) ?? 0) + 1);
          const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf8')) as {
            payload?: { inlineContextSections?: Array<{ title: string; content: string }> };
          };
          if (
            inv.workItemId === 'task-a' &&
            (ctxJson.payload?.inlineContextSections ?? []).some(s =>
              s.title === 'Targeted Regression Revalidation Scope' && s.content.includes('task-b'),
            )
          ) {
            sawTargetedRegressionPromptForA = true;
          }
          return ok;
        }
        return ok;
      },
    });
    fx.config.target.buildCommand = 'true';
    fx.config.target.testCommand = 'true';

    const flow = await planWithParent(fx, [taskA, taskC, taskB]);
    expect((await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx))).status).toBe('completed');
    // Direct overlap task-a got diff-scoped revalidation (initial + targeted regression = 2).
    expect(parityCalls.get('task-a')).toBe(2);
    expect(sawTargetedRegressionPromptForA).toBe(true);
    // Unmodified transitive dependent task-c was verified deterministically via build+test — NO spurious LLM re-audit!
    expect(parityCalls.get('task-c')).toBe(1);
    expect(parityCalls.get('task-b')).toBe(1);
  });

  it('seals post-integration #[cfg(test)] additions via workspaceRegression without re-auditing tasks, while still requiring re-audit for semantic production edits', { timeout: 25_000 }, async () => {
    const taskA = makeTask('task-a', 'src/mod_a.rs', []);
    const parityCalls = new Map<string, number>();

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          await writeFile(join(privateDir(inv, fx.targetDir), 'src/mod_a.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['src/mod_a.rs'], summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          parityCalls.set(inv.workItemId, (parityCalls.get(inv.workItemId) ?? 0) + 1);
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        if (inv.agent === 'test-writer') {
          // Append an inline Rust #[cfg(test)] module directly to src/mod_a.rs (non-semantic production change)
          const file = join(fx.targetDir, 'src/mod_a.rs');
          const existing = await readFile(file, 'utf8');
          await writeFile(
            file,
            `${existing}\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn checks_a() { assert_eq!(super::a(), 1); }\n}\n`,
            'utf8',
          );
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: ['src/mod_a.rs'], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
      },
    });
    fx.config.target.testCommand = 'true';

    let capturedWal: TransactionJournalEntry | undefined;
    let preSealState: ReturnType<CheckpointManager['getState']> | undefined;
    const origAccept = fx.targetChanges.accept.bind(fx.targetChanges);
    vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (scopeId, opts) => {
      const res = await origAccept(scopeId, opts);
      if (scopeId === 'phase-4-epoch-0') {
        capturedWal = await fx.targetChanges.getJournalEntry(scopeId);
        preSealState = structuredClone(fx.checkpoint.getState());
      }
      return res;
    });

    const flow = await planWithParent(fx, [taskA]);
    const tasksFile = join(fx.ctx.paths.artifactsPlanningDir, 'tasks-merged.json');
    await writeFile(tasksFile, JSON.stringify([taskA]), 'utf8');
    const adapter = new Phase4CheckpointAdapter(fx.checkpoint);
    expect((await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, {
      ...computePhase4RunnerOptions(fx.ctx),
      checkpoint: adapter,
    })).status).toBe('completed');
    // Zero extra LLM parity re-audit at epoch seal!
    expect(parityCalls.get('task-a')).toBe(1);
    expect(capturedWal?.epochSeal?.reverifiedTaskIds).toEqual([]);
    expect(capturedWal?.epochSeal?.workspaceRegression).toEqual({
      treeOid: capturedWal?.candidateTree,
      taskIds: ['task-a'],
    });
    // Recovery validation independently accepts the test-only seal:
    await expect(validateRecoveredEpoch(
      preSealState!,
      capturedWal!,
      0,
      true,
      {
        targetRoot: fx.targetDir,
        tasksFile,
        targetChanges: fx.targetChanges,
        loadUnits: async () => [],
      },
    )).resolves.toBeUndefined();

    // Tamper 1 production token on candidateTree without adding task-a to reverifiedTaskIds -> MUST fail closed!
    await writeFile(join(fx.targetDir, 'src/mod_a.rs'), 'pub fn a() -> i32 { 999 }\n', 'utf8');
    const tamperedTree = await fx.targetChanges.captureSnapshotTree();
    const tamperedWal: TransactionJournalEntry = {
      ...capturedWal!,
      candidateTree: tamperedTree,
      epochSeal: {
        ...capturedWal!.epochSeal!,
        candidateTreeOid: tamperedTree,
        workspaceRegression: { treeOid: tamperedTree, taskIds: ['task-a'] },
      },
    };
    // Even if test-check output were updated to tamperedTree, semantic production edit MUST still reject without reverifiedTaskIds!
    const snap = preSealState!.subflowCheckpoints?.['phase-4']?.snapshot;
    if (snap) {
      snap.executionOutputs[`${snap.flowId}/epoch-0-test-check`] = { success: true, workspaceTestTreeOid: tamperedTree };
    }
    await expect(validateRecoveredEpoch(
      preSealState!,
      tamperedWal,
      0,
      true,
      {
        targetRoot: fx.targetDir,
        tasksFile,
        targetChanges: fx.targetChanges,
        loadUnits: async () => [],
      },
    )).rejects.toThrow(/Inconsistent final epoch proof/);

    // Semantic post-integration edit to an UNOWNED production file (e.g. src/lib.rs) MUST also reject without reverifiedTaskIds!
    await writeFile(join(fx.targetDir, 'src/mod_a.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
    await writeFile(join(fx.targetDir, 'src/unowned_helper.rs'), 'pub fn sneaky() -> i32 { 7 }\n', 'utf8');
    const unownedTree = await fx.targetChanges.captureSnapshotTree();
    const unownedWal: TransactionJournalEntry = {
      ...capturedWal!,
      candidateTree: unownedTree,
      epochSeal: {
        ...capturedWal!.epochSeal!,
        candidateTreeOid: unownedTree,
        workspaceRegression: { treeOid: unownedTree, taskIds: ['task-a'] },
      },
    };
    if (snap) {
      snap.executionOutputs[`${snap.flowId}/epoch-0-test-check`] = { success: true, workspaceTestTreeOid: unownedTree };
    }
    await expect(validateRecoveredEpoch(
      preSealState!,
      unownedWal,
      0,
      true,
      {
        targetRoot: fx.targetDir,
        tasksFile,
        targetChanges: fx.targetChanges,
        loadUnits: async () => [],
      },
    )).rejects.toThrow(/Inconsistent final epoch proof/);
  });

  it('persists scope-reduced waivers durably and forwards them to subsequent parity revalidation', { timeout: 25_000 }, async () => {
    const taskA = makeTask('task-a', 'src/shared.rs', []);
    const taskB = makeTask('task-b', 'src/shared.rs', ['task-a']);
    let aParityCount = 0;
    let sawWaiverOnRevalidation = false;

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        if (inv.agent === 'test-writer') return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [] });
        const dir = privateDir(inv, fx.targetDir);
        if (inv.agent === 'code-migrator') {
          const sharedPath = join(dir, 'src/shared.rs');
          const prev = await fileExists(sharedPath) ? await readFile(sharedPath, 'utf8') : '';
          await writeFile(sharedPath, `${prev}pub fn ${inv.workItemId.replace('-', '_')}() {}\n`, 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['src/shared.rs'], summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          if (inv.workItemId === 'task-a') {
            aParityCount++;
            if (aParityCount === 1) {
              return makeSuccessAgentResult(inv, {
                status: 'completed',
                parity: 'partial',
                issues: [{
                  severity: 'major',
                  description: 'Allocator rounding differs from C malloc',
                  details: 'Safe Rust uses standard allocator.',
                  sourceLocation: 'src/hash.c:123-145',
                }],
                summary: 'partial',
              });
            }
            const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf8')) as {
              payload?: { inlineContextSections?: Array<{ title: string; content: string }> };
            };
            if ((ctxJson.payload?.inlineContextSections ?? []).some(s =>
              s.title === 'Previously adjudicated out-of-scope parity waivers' &&
              s.content.includes('Allocator rounding differs from C malloc'),
            )) {
              sawWaiverOnRevalidation = true;
            }
          }
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        if (inv.agent === 'parity-failure-resolver') {
          return makeSuccessAgentResult(inv, {
            status: 'completed',
            scopeReduced: true,
            strategyApplied: 'Adjudicated allocator rounding as target-language equivalent',
            outputFiles: [],
          });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
      },
    });

    const flow = await planWithParent(fx, [taskA, taskB]);
    expect((await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx))).status).toBe('completed');
    expect(sawWaiverOnRevalidation).toBe(true);
    // Waivers survive epoch completion (unlike transient parityResults which are pruned on task completion).
    const waivers = fx.checkpoint.getParityWaivers('task-a');
    expect(waivers).toHaveLength(1);
    expect(waivers?.[0]?.description).toBe('Allocator rounding differs from C malloc');
  });

  it('persists post-parity candidate fixes on native Git so resume restores fixed output instead of raw pre-parity generation', { timeout: 25_000 }, async () => {
    const taskA = makeTask('task-a', 'src/fixed.rs', []);
    let migratorCalls = 0;
    let resolverCalls = 0;
    let crashOnce = true;

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        if (inv.agent === 'test-writer') return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [] });
        const dir = privateDir(inv, fx.targetDir);
        const file = join(dir, 'src/fixed.rs');
        if (inv.agent === 'code-migrator') {
          migratorCalls++;
          await writeFile(file, 'pub fn broken() -> i32 { 0 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['src/fixed.rs'], summary: 'raw' });
        }
        if (inv.agent === 'parity-failure-resolver') {
          resolverCalls++;
          await writeFile(file, 'pub fn fixed() -> i32 { 42 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', outputFiles: ['src/fixed.rs'], scopeReduced: false });
        }
        if (inv.agent === 'parity-verifier') {
          const content = await readFile(file, 'utf8');
          if (content.includes('fixed()')) {
            return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'fixed' });
          }
          return makeSuccessAgentResult(inv, {
            status: 'completed',
            parity: 'fail',
            issues: [{ severity: 'major', description: 'missing fixed()', details: 'broken', sourceLocation: 'src/a.c:1' }],
            summary: 'broken',
          });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
      },
    });
    const native = await NativeGitRun.open({
      targetRoot: fx.targetDir, stateDir: fx.ctx.paths.stateDir, projectName: fx.config.projectName,
      ...fx.config.target.git,
    }, false);
    fx.config.target.outputPath = native.controlDir;
    const changes = new TargetChangeSetManager(native.controlDir, fx.ctx.paths.stateDir, fx.ctx.logger, undefined, native);
    const v = await native.verified();
    await changes.materializeTreeToDirectory(v.tree, native.controlDir, v.commit);
    fx.ctx = {
      ...fx.ctx,
      targetChanges: changes,
      contextBuilder: new ContextBuilder(fx.config, fx.ctx.paths.root, fx.ctx.paths),
    };
    fx.targetChanges = changes;

    const crashSpy = vi.spyOn(SingleWriterIntegrator.prototype, 'integrate').mockImplementation(async function (this: SingleWriterIntegrator, cand) {
      if (crashOnce) {
        crashOnce = false;
        throw new Error('simulated crash after post-parity save');
      }
      crashSpy.mockRestore();
      return this.integrate(cand);
    });

    try {
      await expect(
        new FlowRunner<MigrationFlowContext>().run(await planWithParent(fx, [taskA]), fx.ctx, computePhase4RunnerOptions(fx.ctx)),
      ).rejects.toThrow(/simulated crash after post-parity save/);
      expect(migratorCalls).toBe(1);
      expect(resolverCalls).toBe(1);

      const res = await new FlowRunner<MigrationFlowContext>().run(
        await planWithParent(fx, [taskA]),
        fx.ctx,
        computePhase4RunnerOptions(fx.ctx),
      );
      expect(res.status).toBe('completed');
      // Resume restored the post-parity fixed candidate: no second migrator AND no second resolver round!
      expect(migratorCalls).toBe(1);
      expect(resolverCalls).toBe(1);
      expect(execFileSync('git', ['show', `${native.verifiedRef}:src/fixed.rs`], { cwd: fx.targetDir, encoding: 'utf8' })).toBe('pub fn fixed() -> i32 { 42 }\n');
    } finally {
      crashSpy.mockRestore();
    }
  });

  it('passes rejection remediationContext on retryable integration failure and fails fast on unfixable transitive prior-task parity rejection', { timeout: 25_000 }, async () => {
    // Part A: task-b breaks task-a (direct overlap on src/shared.rs) on attempt 1 -> attempt 2 receives remediationContext and succeeds.
    const taskA = makeTask('task-a', 'src/shared.rs', []);
    const taskB = makeTask('task-b', 'src/shared.rs', ['task-a']);
    let bAttempts = 0;
    let sawRejectionRemediation = false;

    const fxA = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        const ok = makeSuccessAgentResult(inv, { status: 'completed', taskId: inv.workItemId, parity: 'pass', issues: [], summary: 'ok' });
        if (inv.agent === 'test-writer') return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [] });
        const dir = privateDir(inv, fxA.targetDir);
        const sharedPath = join(dir, 'src/shared.rs');
        if (inv.agent === 'code-migrator') {
          if (inv.workItemId === 'task-a') {
            await writeFile(sharedPath, 'pub fn a() -> i32 { 1 }\n', 'utf8');
          } else {
            bAttempts++;
            const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf8')) as {
              payload?: {
                remediationContext?: {
                  priorAttempts?: Array<{ unresolvedIssues?: string[] }>;
                };
              };
            };
            const priorReasons = (ctxJson.payload?.remediationContext?.priorAttempts ?? [])
              .flatMap(a => a.unresolvedIssues ?? []);
            if (bAttempts === 2 && priorReasons.some(r => r.includes('task-a'))) {
              sawRejectionRemediation = true;
            }
            await writeFile(
              sharedPath,
              bAttempts === 1
                ? 'pub fn b() -> i32 { 2 }\n'
                : 'pub fn a() -> i32 { 1 }\npub fn b() -> i32 { 2 }\n',
              'utf8',
            );
          }
          return ok;
        }
        if (inv.agent === 'parity-verifier' && inv.workItemId === 'task-a') {
          const content = await readFile(sharedPath, 'utf8');
          if (!content.includes('pub fn a()')) {
            return makeSuccessAgentResult(inv, {
              status: 'completed', parity: 'fail',
              issues: [{ severity: 'major', description: 'missing a()', details: 'deleted', sourceLocation: 'src/a.c:1' }],
              summary: 'missing a()',
            });
          }
        }
        return ok;
      },
    });
    fxA.config.execution.maxRetriesPerTask = 3;
    expect((await new FlowRunner<MigrationFlowContext>().run(
      await planWithParent(fxA, [taskA, taskB]), fxA.ctx, computePhase4RunnerOptions(fxA.ctx),
    )).status).toBe('completed');
    expect(bAttempts).toBe(2);
    expect(sawRejectionRemediation).toBe(true);

    // Part B: task-c (unowned consumer) fails parity with no build/test configured -> task-b fails fast on attempt 1 instead of burning 3 retries!
    const taskA2 = makeTask('task-a', 'src/shared.rs', []);
    const taskC2 = makeTask('task-c', 'src/consumer.rs', ['task-a']);
    const taskB2 = makeTask('task-b', 'src/shared.rs', ['task-a', 'task-c']);
    let b2Attempts = 0;

    const fxB = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        const ok = makeSuccessAgentResult(inv, { status: 'completed', taskId: inv.workItemId, parity: 'pass', issues: [], summary: 'ok' });
        if (inv.agent === 'test-writer') return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [] });
        const dir = privateDir(inv, fxB.targetDir);
        if (inv.agent === 'code-migrator') {
          if (inv.workItemId === 'task-a') await writeFile(join(dir, 'src/shared.rs'), 'pub fn a() {}\n', 'utf8');
          if (inv.workItemId === 'task-c') await writeFile(join(dir, 'src/consumer.rs'), 'pub fn c() {}\n', 'utf8');
          if (inv.workItemId === 'task-b') {
            b2Attempts++;
            await writeFile(join(dir, 'src/shared.rs'), 'pub fn a() {}\npub fn b() {}\n', 'utf8');
          }
          return ok;
        }
        if (inv.agent === 'parity-verifier' && inv.workItemId === 'task-c') {
          const shared = await readFile(join(dir, 'src/shared.rs'), 'utf8');
          if (shared.includes('pub fn b()')) {
            return makeSuccessAgentResult(inv, {
              status: 'completed', parity: 'fail',
              issues: [{ severity: 'major', description: 'Unrelated consumer flake', details: 'flake', sourceLocation: 'src/c.c:1' }],
              summary: 'flake',
            });
          }
        }
        return ok;
      },
    });
    fxB.config.execution.maxRetriesPerTask = 3;
    await expect(new FlowRunner<MigrationFlowContext>().run(
      await planWithParent(fxB, [taskA2, taskC2, taskB2]), fxB.ctx, computePhase4RunnerOptions(fxB.ctx),
    )).rejects.toThrow(/Integration failed for task-b/);
    expect(b2Attempts).toBe(1);
  });

  it('rejects persisted scopeReduced parity waivers when policy.waivers is disallow', async () => {
    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      onLaunch: async inv => makeSuccessAgentResult(inv, { status: 'completed' }),
    });
    fx.ctx.parityResults.set('task-w', {
      status: 'completed',
      parity: 'pass',
      issues: [],
      scopeReduced: true,
      waivedIssues: [{
        fingerprint: 'major|src/a.c:1|waived',
        severity: 'major',
        description: 'waived',
        sourceLocation: 'src/a.c:1',
        waivedAt: new Date().toISOString(),
      }],
    });
    expect(checkParityResult(fx.ctx, 'task-w')).toBe(true);
    expect(hasNonMinorParityIssues(fx.ctx, 'task-w')).toBe(false);

    fx.config.policy = {
      style: 'native-rewrite',
      apiCompatibility: 'idiomatic',
      prohibitedDependencies: [],
      nonFunctionalRequirements: [],
      waivers: 'disallow',
    };
    expect(checkParityResult(fx.ctx, 'task-w')).toBe(false);
    expect(hasNonMinorParityIssues(fx.ctx, 'task-w')).toBe(true);
  });

  it('seals post-integration Rust #[allow(dead_code)] lint fixes and unowned dedicated test files with zero LLM parity re-audits and passes recovery validation', { timeout: 25_000 }, async () => {
    const task0 = { ...makeTask('task-0', 'crates/engine/src/base.rs', []), compilationUnit: 'engine' };
    const task1 = { ...makeTask('task-1', 'crates/engine/src/registry.rs', ['task-0']), compilationUnit: 'engine' };
    const parityCalls = new Map<string, number>();

    const registryInitial = [
      '#[derive(Clone, Copy)]',
      'pub(crate) enum MutexKind { Fast, Recursive }',
      'pub(crate) enum MutexHandle {',
      '    Static(usize),',
      '    Custom(usize),',
      '}',
      'pub struct MutexRegistry;',
      'impl MutexRegistry {',
      '    pub(crate) const fn new() -> Self { Self }',
      '}',
      'pub(crate) fn free(_id: usize) {}',
      '',
    ].join('\n');

    const registryWithAllows = [
      '#[derive(Clone, Copy)]',
      '#[allow(dead_code, reason = "used in later epochs")]',
      'pub(crate) enum MutexKind { Fast, Recursive }',
      'pub(crate) enum MutexHandle {',
      '    Static(usize),',
      '    #[allow(dead_code, reason = "custom mutex registered later")]',
      '    Custom(usize),',
      '}',
      'pub struct MutexRegistry;',
      'impl MutexRegistry {',
      '    #[allow(dead_code, reason = "init path")]',
      '    pub(crate) const fn new() -> Self { Self }',
      '}',
      '#[allow(dead_code, reason = "cleanup")]',
      'pub(crate) fn free(_id: usize) {}',
      '',
    ].join('\n');

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          const dir = privateDir(inv, fx.targetDir);
          if (inv.workItemId === 'task-0') {
            await mkdir(join(dir, 'crates/engine/src'), { recursive: true });
            await writeFile(join(dir, 'crates/engine/src/base.rs'), 'pub fn base() -> i32 { 1 }\n', 'utf8');
            return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['crates/engine/src/base.rs'], summary: 'ok' });
          }
          await mkdir(join(dir, 'crates/engine/src'), { recursive: true });
          await writeFile(join(dir, 'crates/engine/src/registry.rs'), registryInitial, 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['crates/engine/src/registry.rs'], summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          parityCalls.set(inv.workItemId, (parityCalls.get(inv.workItemId) ?? 0) + 1);
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        if (inv.agent === 'parity-failure-resolver') {
          await writeFile(join(fx.targetDir, 'crates/engine/src/registry.rs'), registryWithAllows, 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', outputFiles: ['crates/engine/src/registry.rs'], summary: 'added allow(dead_code)' });
        }
        if (inv.agent === 'test-writer') {
          if (inv.workItemId === 'task-1') {
            await mkdir(join(fx.targetDir, 'crates/engine/tests'), { recursive: true });
            await writeFile(
              join(fx.targetDir, 'crates/engine/tests/epoch_1_contracts.rs'),
              '#[test]\nfn epoch_1_smoke() { assert_eq!(1 + 1, 2); }\n',
              'utf8',
            );
            return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: ['crates/engine/tests/epoch_1_contracts.rs'], summary: 'ok' });
          }
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
      },
    });
    fx.config.pipeline.migration.epochs!.levelsPerSync = 1;
    fx.config.pipeline.migration.epochs!.testEveryNEpochs = 1;
    fx.config.pipeline.migration.epochs!.preferCompilationUnitClosure = false;
    // Lint passes in Epoch 0 (registry.rs absent) and fails once in Epoch 1 until #[allow(dead_code)] is added
    fx.config.target.lintCommand = `node -e "const fs=require('fs'); const p='crates/engine/src/registry.rs'; if(fs.existsSync(p) && !fs.readFileSync(p,'utf8').includes('allow(dead_code')) process.exit(1)"`;
    fx.config.target.testCommand = 'true';

    let capturedWal: TransactionJournalEntry | undefined;
    let preSealState: ReturnType<CheckpointManager['getState']> | undefined;
    const origAccept = fx.targetChanges.accept.bind(fx.targetChanges);
    vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (scopeId, opts) => {
      const res = await origAccept(scopeId, opts);
      if (scopeId === 'phase-4-epoch-1') {
        capturedWal = await fx.targetChanges.getJournalEntry(scopeId);
        preSealState = structuredClone(fx.checkpoint.getState());
      }
      return res;
    });

    const flow = await planWithParent(fx, [task0, task1]);
    const tasksFile = join(fx.ctx.paths.artifactsPlanningDir, 'tasks-merged.json');
    await writeFile(tasksFile, JSON.stringify([task0, task1]), 'utf8');
    const adapter = new Phase4CheckpointAdapter(fx.checkpoint);
    expect((await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, {
      ...computePhase4RunnerOptions(fx.ctx),
      checkpoint: adapter,
    })).status).toBe('completed');

    // Zero extra LLM parity re-audits for either Epoch 0 historical task-0 or Epoch 1 task-1!
    expect(parityCalls.get('task-0')).toBe(1);
    expect(parityCalls.get('task-1')).toBe(1);
    expect(capturedWal?.epochSeal?.reverifiedTaskIds).toEqual([]);
    expect(capturedWal?.epochSeal?.workspaceRegression).toEqual({
      treeOid: capturedWal?.candidateTree,
      taskIds: ['task-1', 'task-0'],
    });

    await expect(validateRecoveredEpoch(
      preSealState!,
      capturedWal!,
      1,
      true,
      {
        targetRoot: fx.targetDir,
        tasksFile,
        targetChanges: fx.targetChanges,
        loadUnits: async () => [],
      },
    )).resolves.toBeUndefined();
  });

  it('scopes post-integration-only seal revalidation to integratedTreeOid->candidateTreeOid and orders task-owned diffs first before large unrelated files', { timeout: 25_000 }, async () => {
    const taskEarly = makeTask('task-early', 'crates/engine/src/z_counters.rs', []);
    const taskBig = makeTask('task-big', 'crates/engine/src/a_catalog.rs', ['task-early']);
    const sealParityInlineContents: string[] = [];
    const parityCalls = new Map<string, number>();

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          const dir = privateDir(inv, fx.targetDir);
          await mkdir(join(dir, 'crates/engine/src'), { recursive: true });
          if (inv.workItemId === 'task-early') {
            await writeFile(join(dir, 'crates/engine/src/z_counters.rs'), 'pub fn count() -> i32 { 1 }\n', 'utf8');
            return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['crates/engine/src/z_counters.rs'], summary: 'ok' });
          }
          const initialBig = Array.from({ length: 400 }, (_, idx) => `pub fn cat_init_${idx}() -> i32 { ${idx} }`).join('\n') + '\n';
          await writeFile(join(dir, 'crates/engine/src/a_catalog.rs'), initialBig, 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['crates/engine/src/a_catalog.rs'], summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          const count = (parityCalls.get(inv.workItemId) ?? 0) + 1;
          parityCalls.set(inv.workItemId, count);
          if (inv.workItemId === 'task-early' && count > 1) {
            const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf8')) as {
              payload?: { inlineContextSections?: Array<{ title: string; content: string }> };
            };
            const scopeSection = ctxJson.payload?.inlineContextSections?.find(
              s => s.title === 'Targeted Regression Revalidation Scope',
            );
            if (scopeSection) sealParityInlineContents.push(scopeSection.content);
          }
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        if (inv.agent === 'test-writer' && inv.workItemId === 'task-early') {
          // Introduce a >25KB semantic edit in alphabetically-earlier a_catalog.rs AND a 1-line semantic edit in z_counters.rs
          const bigUpdated = Array.from({ length: 500 }, (_, idx) => `pub fn cat_updated_symbol_${idx}(v: i32) -> i32 { v + ${idx * 3} }`).join('\n') + '\n';
          await writeFile(join(fx.targetDir, 'crates/engine/src/a_catalog.rs'), bigUpdated, 'utf8');
          await writeFile(join(fx.targetDir, 'crates/engine/src/z_counters.rs'), 'pub fn count() -> i32 { 2 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
      },
    });
    fx.config.target.testCommand = 'true';

    const flow = await planWithParent(fx, [taskEarly, taskBig]);
    expect((await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx))).status).toBe('completed');
    expect(sealParityInlineContents).toHaveLength(1);
    const scopeContent = sealParityInlineContents[0]!;
    // Must be scoped strictly to post-integration changes (integratedTreeOid -> candidateTreeOid)
    expect(scopeContent).toContain('across post-integration changes');
    // Owned file z_counters.rs must be prioritized BEFORE >25KB a_catalog.rs so its diff is never truncated out
    expect(scopeContent).toContain('crates/engine/src/z_counters.rs');
    expect(scopeContent).toContain('+pub fn count() -> i32 { 2 }');
    expect(scopeContent.indexOf('crates/engine/src/z_counters.rs')).toBeLessThan(
      scopeContent.indexOf('crates/engine/src/a_catalog.rs'),
    );
  });

  it('recovers from a genuine post-integration parity regression at epoch-N-commit via bounded seal parity recovery and passes recovery validation', { timeout: 25_000 }, async () => {
    const taskA = makeTask('task-a', 'src/mod_a.rs', []);
    const taskB = makeTask('task-b', 'src/mod_b.rs', []);
    let sealResolverCalls = 0;

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          const dir = privateDir(inv, fx.targetDir);
          if (inv.workItemId === 'task-a') {
            await writeFile(join(dir, 'src/mod_a.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
            return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['src/mod_a.rs'], summary: 'ok' });
          }
          await writeFile(join(dir, 'src/mod_b.rs'), 'pub fn b() -> i32 { 2 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['src/mod_b.rs'], summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          const dir = privateDir(inv, fx.targetDir);
          if (inv.workItemId === 'task-a') {
            const content = await readFile(join(dir, 'src/mod_a.rs'), 'utf8');
            if (content.includes('999')) {
              return makeSuccessAgentResult(inv, {
                status: 'completed',
                parity: 'fail',
                issues: [{
                  severity: 'major',
                  description: 'Post-integration edit changed return value to 999',
                  details: 'Expected return value 1',
                  sourceLocation: 'src/a.c:1',
                  targetLocation: 'src/mod_a.rs:1',
                }],
                summary: 'regression detected',
              });
            }
          }
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        if (inv.agent === 'test-writer' && inv.workItemId === 'task-a') {
          // Introduce a real semantic production regression in src/mod_a.rs after integration
          await writeFile(join(fx.targetDir, 'src/mod_a.rs'), 'pub fn a() -> i32 { 999 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
        }
        if (inv.agent === 'parity-failure-resolver' && inv.workItemId === 'task-a') {
          sealResolverCalls++;
          await writeFile(join(fx.targetDir, 'src/mod_a.rs'), 'pub fn a() -> i32 { 1 + 0 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', outputFiles: ['src/mod_a.rs'], summary: 'fixed regression' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
      },
    });
    fx.config.target.buildCommand = 'true';
    fx.config.target.testCommand = 'true';

    let capturedWal: TransactionJournalEntry | undefined;
    let preSealState: ReturnType<CheckpointManager['getState']> | undefined;
    const origAccept = fx.targetChanges.accept.bind(fx.targetChanges);
    vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (scopeId, opts) => {
      const res = await origAccept(scopeId, opts);
      if (scopeId === 'phase-4-epoch-0') {
        capturedWal = await fx.targetChanges.getJournalEntry(scopeId);
        preSealState = structuredClone(fx.checkpoint.getState());
      }
      return res;
    });

    const flow = await planWithParent(fx, [taskA, taskB]);
    const tasksFile = join(fx.ctx.paths.artifactsPlanningDir, 'tasks-merged.json');
    await writeFile(tasksFile, JSON.stringify([taskA, taskB]), 'utf8');
    const adapter = new Phase4CheckpointAdapter(fx.checkpoint);
    expect((await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, {
      ...computePhase4RunnerOptions(fx.ctx),
      checkpoint: adapter,
    })).status).toBe('completed');

    expect(sealResolverCalls).toBe(1);
    expect(fx.checkpoint.getState().completedTasks.sort()).toEqual(['task-a', 'task-b']);
    expect(preSealState?.openEpochRecovery?.sealWorkspaceTestTreeOid).toBe(capturedWal?.candidateTree);
    expect(capturedWal?.epochSeal?.reverifiedTaskIds).toContain('task-a');
    expect(capturedWal?.epochSeal?.workspaceRegression).toEqual({
      treeOid: capturedWal?.candidateTree,
      taskIds: ['task-b'],
    });

    // Recovery validation accepts the seal-recovered WAL via open.sealWorkspaceTestTreeOid:
    await expect(validateRecoveredEpoch(
      preSealState!,
      capturedWal!,
      0,
      true,
      {
        targetRoot: fx.targetDir,
        tasksFile,
        targetChanges: fx.targetChanges,
        loadUnits: async () => [],
      },
    )).resolves.toBeUndefined();

    // Tampering the tree WITHOUT matching sealWorkspaceTestTreeOid MUST still fail closed!
    await writeFile(join(fx.targetDir, 'src/mod_b.rs'), 'pub fn b() -> i32 { 777 }\n', 'utf8');
    const tamperedTree = await fx.targetChanges.captureSnapshotTree();
    const tamperedWal: TransactionJournalEntry = {
      ...capturedWal!,
      candidateTree: tamperedTree,
      epochSeal: {
        ...capturedWal!.epochSeal!,
        candidateTreeOid: tamperedTree,
        workspaceRegression: { treeOid: tamperedTree, taskIds: ['task-b'] },
      },
    };
    await expect(validateRecoveredEpoch(
      preSealState!,
      tamperedWal,
      0,
      true,
      {
        targetRoot: fx.targetDir,
        tasksFile,
        targetChanges: fx.targetChanges,
        loadUnits: async () => [],
      },
    )).rejects.toThrow(/Inconsistent final epoch proof/);
  });

  it('fails closed at epoch-N-commit without accepting publication when bounded seal parity recovery exhausts retries', { timeout: 25_000 }, async () => {
    const taskA = makeTask('task-a', 'src/mod_a.rs', []);
    let sealResolverCalls = 0;

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          const dir = privateDir(inv, fx.targetDir);
          await writeFile(join(dir, 'src/mod_a.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['src/mod_a.rs'], summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          const dir = privateDir(inv, fx.targetDir);
          const content = await readFile(join(dir, 'src/mod_a.rs'), 'utf8');
          if (!content.includes('{ 1 }')) {
            return makeSuccessAgentResult(inv, {
              status: 'completed',
              parity: 'fail',
              issues: [{
                severity: 'major',
                description: 'Still wrong return value',
                details: 'Expected 1',
                sourceLocation: 'src/a.c:1',
                targetLocation: 'src/mod_a.rs:1',
              }],
              summary: 'still failing',
            });
          }
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        if (inv.agent === 'test-writer') {
          await writeFile(join(fx.targetDir, 'src/mod_a.rs'), 'pub fn a() -> i32 { 999 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
        }
        if (inv.agent === 'parity-failure-resolver') {
          sealResolverCalls++;
          await writeFile(join(fx.targetDir, 'src/mod_a.rs'), `pub fn a() -> i32 { ${900 + sealResolverCalls} }\n`, 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', outputFiles: ['src/mod_a.rs'], summary: 'still broken' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
      },
    });
    fx.config.execution.maxRetriesPerTask = 2;
    fx.config.target.buildCommand = 'true';
    fx.config.target.testCommand = 'true';

    const flow = await planWithParent(fx, [taskA]);
    await expect(new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx)))
      .rejects.toThrow(/Cannot certify Epoch 0: final candidate failed parity for task-a/);
    expect(sealResolverCalls).toBe(2);
    expect(fx.checkpoint.getState().completedTasks).toEqual([]);
    expect((await fx.targetChanges.inspectPending())?.status).toBe('active');
    expect(gitCommitCount(fx.targetDir)).toBe(1);
  });

  it('never excludes Rust src/ test-named files or paths in facadeFiles, receipt.validationPaths, or anchor.validationInputs from semanticProductionPostDelta', () => {
    const taskA: MigrationTask = {
      ...makeTask('task-a', 'crates/engine/src/mod_a.rs', []),
      facadeFiles: ['crates/engine/tests/facade_contract.rs'],
    };
    const scope = new EpochContractScope([taskA], '/workspace/target');
    const open = {
      epochIndex: 0,
      planFingerprint: 'fp',
      epochBaselineTreeOid: 't0',
      integratedTreeOid: 't1',
      receipts: [{
        receiptId: 'r1',
        kind: 'task' as const,
        epochIndex: 0,
        planFingerprint: 'fp',
        baseTreeOid: 't0',
        integratedTreeOid: 't1',
        validatedTreeOid: 't1',
        changedPaths: ['crates/engine/src/mod_a.rs'],
        validationPaths: ['crates/engine/tests/receipt_checked.rs'],
        taskIds: ['task-a'],
        executionRefs: [],
        recordedAt: '2026-01-01T00:00:00Z',
      }],
      integratedTaskIds: ['task-a'],
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const anchor = {
      epochIndex: -1,
      treeOid: 't0',
      planFingerprint: 'fp',
      validationInputs: {
        'task-prev': { treeOid: 't0', paths: ['crates/engine/tests/anchor_checked.rs'] },
      },
      recordedAt: '2026-01-01T00:00:00Z',
    };

    // Unowned Cargo integration test outside src/ and unreferenced by contracts IS excludable
    expect(isExcludableUnownedTestPath('crates/engine/tests/epoch_1_contracts.rs', scope, open, anchor)).toBe(true);
    // Rust files under src/ are compiled into production code and MUST NEVER be excluded
    expect(isExcludableUnownedTestPath('crates/engine/src/tests/helper.rs', scope, open, anchor)).toBe(false);
    expect(isExcludableUnownedTestPath('crates/engine/src/foo_test.rs', scope, open, anchor)).toBe(false);
    // Dedicated test paths appearing in facadeFiles, receipt.validationPaths, or anchor.validationInputs MUST NOT be excluded
    expect(isExcludableUnownedTestPath('crates/engine/tests/facade_contract.rs', scope, open, anchor)).toBe(false);
    expect(isExcludableUnownedTestPath('crates/engine/tests/receipt_checked.rs', scope, open, anchor)).toBe(false);
    expect(isExcludableUnownedTestPath('crates/engine/tests/anchor_checked.rs', scope, open, anchor)).toBe(false);
  });

  it('clears openEpochRecovery.sealWorkspaceTestTreeOid on unattested retry, new receipt, invalidation, rollback, and replayGitEpoch', { timeout: 25_000 }, async () => {
    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' }),
    });
    const plan = [{ index: 0, levels: [0], taskIds: ['task-a'] }];
    const fp = computeEpochPlanFingerprint(plan);
    fx.checkpoint.getState().frozenEpochPlan = plan;
    await fx.checkpoint.save(fx.checkpoint.getState());
    const t0 = await fx.targetChanges.captureSnapshotTree();
    await fx.checkpoint.recordVerifiedEpochAnchor({
      epochIndex: -1,
      treeOid: t0,
      planFingerprint: fp,
      recordedAt: new Date().toISOString(),
    });
    await fx.checkpoint.initializeOpenEpoch({ epochIndex: 0, planFingerprint: fp, epochBaselineTreeOid: t0 });

    // 1. Unattested retry clears sealWorkspaceTestTreeOid via recordSealWorkspaceTestAttestation(epoch, undefined)
    await fx.checkpoint.recordSealWorkspaceTestAttestation(0, 'tree-attested-1');
    expect(fx.checkpoint.getState().openEpochRecovery?.sealWorkspaceTestTreeOid).toBe('tree-attested-1');
    await fx.checkpoint.recordSealWorkspaceTestAttestation(0, undefined);
    expect(fx.checkpoint.getState().openEpochRecovery?.sealWorkspaceTestTreeOid).toBeUndefined();

    // 2. recordIntegratedReceipt clears sealWorkspaceTestTreeOid
    await fx.checkpoint.recordSealWorkspaceTestAttestation(0, 'tree-attested-2');
    await fx.checkpoint.recordIntegratedReceipt({
      receiptId: 'phase-4-epoch-0-task-task-a',
      kind: 'task',
      epochIndex: 0,
      planFingerprint: fp,
      baseTreeOid: t0,
      integratedTreeOid: 't1',
      validatedTreeOid: 't1',
      changedPaths: ['src/mod_a.rs'],
      taskIds: ['task-a'],
      executionRefs: [],
      recordedAt: new Date().toISOString(),
    });
    expect(fx.checkpoint.getState().openEpochRecovery?.sealWorkspaceTestTreeOid).toBeUndefined();

    // 3. invalidateIntegratedReceipts clears sealWorkspaceTestTreeOid
    await fx.checkpoint.recordSealWorkspaceTestAttestation(0, 'tree-attested-3');
    await fx.checkpoint.invalidateIntegratedReceipts(['phase-4-epoch-0-task-task-a'], 'repair-1');
    expect(fx.checkpoint.getState().openEpochRecovery?.sealWorkspaceTestTreeOid).toBeUndefined();

    // 4. rollbackScopeCandidate clears sealWorkspaceTestTreeOid even with preserveFlowCheckpoint: true
    await fx.checkpoint.recordSealWorkspaceTestAttestation(0, 'tree-attested-4');
    await fx.targetChanges.begin('phase-4-epoch-0', { taskIds: ['task-a'] });
    await writeFile(join(fx.targetDir, 'src/mod_a.rs'), 'pub fn dirty() {}\n', 'utf8');
    await rollbackScopeCandidate(fx.ctx, 'phase-4-epoch-0', ['task-a'], undefined, { preserveFlowCheckpoint: true });
    expect(fx.checkpoint.getState().openEpochRecovery?.sealWorkspaceTestTreeOid).toBeUndefined();

    // 5. replayGitEpoch clears sealWorkspaceTestTreeOid on native Git replay
    const native = await NativeGitRun.open({
      targetRoot: fx.targetDir,
      stateDir: fx.ctx.paths.stateDir,
      projectName: fx.config.projectName,
      ...fx.config.target.git,
    }, false);
    const nativeChanges = new TargetChangeSetManager(native.controlDir, fx.ctx.paths.stateDir, fx.ctx.logger, undefined, native);
    const verified = await native.verified();
    await fx.checkpoint.recordVerifiedEpochAnchor({
      epochIndex: -1,
      treeOid: verified.tree,
      planFingerprint: fp,
      gitFingerprint: { isGitRepo: true, headFile: 'HEAD', headSha: verified.commit, refsSha256: null, indexSha256: null },
      recordedAt: new Date().toISOString(),
    });
    const tip = await native.beginEpoch(0, fp);
    await fx.checkpoint.initializeOpenEpoch({
      epochIndex: 0,
      planFingerprint: fp,
      epochBaselineTreeOid: verified.tree,
      gitGeneration: tip.generation,
      gitIntegratedCommit: tip.commit,
    });
    await fx.checkpoint.recordSealWorkspaceTestAttestation(0, 'tree-stale-git');
    expect(fx.checkpoint.getState().openEpochRecovery?.sealWorkspaceTestTreeOid).toBe('tree-stale-git');
    await replayGitEpoch(fx.checkpoint, nativeChanges, tip);
    expect(fx.checkpoint.getState().openEpochRecovery?.sealWorkspaceTestTreeOid).toBeUndefined();

    // 6. invalidateRecoveredChangeSet clears sealWorkspaceTestTreeOid on rolled-back post-integration epoch recovery
    await fx.checkpoint.recordSealWorkspaceTestAttestation(0, 'tree-stale-post-rollback');
    expect(fx.checkpoint.getState().openEpochRecovery?.sealWorkspaceTestTreeOid).toBe('tree-stale-post-rollback');
    const runtime = new MigrationRuntime() as unknown as {
      checkpoint: CheckpointManager;
      invalidateRecoveredChangeSet: (recovery: unknown) => Promise<void>;
    };
    runtime.checkpoint = fx.checkpoint;
    await runtime.invalidateRecoveredChangeSet({
      scopeId: 'phase-4-epoch-0',
      outcome: 'rolled-back',
      taskIds: ['task-a'],
      executionScopePrefixes: ['sync-epoch/epoch-0-commit'],
      entry: { baselineTree: fx.checkpoint.getState().acceptedWorkingTreeOid ?? verified.tree },
    });
    expect(fx.checkpoint.getState().openEpochRecovery?.sealWorkspaceTestTreeOid).toBeUndefined();
  });

  it('restores preRecoveryTree when runSealParityRecoveryAttempt fails after making partial target edits', { timeout: 25_000 }, async () => {
    const taskA = makeTask('task-a', 'src/mod_a.rs', []);
    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        // Simulate a failed parity-failure-resolver that partially mutates target files before crashing/failing
        await writeFile(join(fx.targetDir, 'src/mod_a.rs'), 'pub fn half_written_corrupt() {}\n', 'utf8');
        await writeFile(join(fx.targetDir, 'src/leftover_junk.rs'), 'pub fn junk() {}\n', 'utf8');
        return {
          agent: inv.agent,
          workItemId: inv.workItemId,
          invocationId: inv.invocationId,
          exitCode: 1,
          success: false,
          timedOut: false,
          duration: 5,
          stdout: '',
          stderr: 'resolver crashed mid-edit',
          error: 'resolver crashed mid-edit',
          tokenUsage: { input: 10, output: 10 },
          outputPath: inv.outputPath,
          outputExists: false,
          extensions: { outputParsed: false },
        };
      },
    });
    await mkdir(join(fx.targetDir, 'src'), { recursive: true });
    await writeFile(join(fx.targetDir, 'src/mod_a.rs'), 'pub fn pre_recovery() -> i32 { 1 }\n', 'utf8');
    const preTree = await fx.targetChanges.captureSnapshotTree();

    const result = await runSealParityRecoveryAttempt(fx.ctx, taskA, new AbortController().signal, {
      epoch: 0,
      attempt: 1,
      maxAttempts: 2,
      parityResult: { passed: false, issues: [], error: 'parity failed' },
    });

    expect(result.recovered).toBe(false);
    expect(await fx.targetChanges.captureSnapshotTree()).toBe(preTree);
    expect(await readFile(join(fx.targetDir, 'src/mod_a.rs'), 'utf8')).toBe('pub fn pre_recovery() -> i32 { 1 }\n');
    expect(await fileExists(join(fx.targetDir, 'src/leftover_junk.rs'))).toBe(false);
  });

  it('passes the full receipt.validatedTreeOid->candidateTreeOid diff during seal revalidation when !workspaceTestAttested and receipt.validatedTreeOid !== integratedTreeOid', { timeout: 25_000 }, async () => {
    const taskEarly = makeTask('task-early', 'crates/engine/src/early.rs', []);
    const taskLater = makeTask('task-later', 'crates/engine/src/later.rs', ['task-early']);
    const parityCalls = new Map<string, number>();
    const sealScopeSections: string[] = [];

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          const dir = privateDir(inv, fx.targetDir);
          await mkdir(join(dir, 'crates/engine/src'), { recursive: true });
          if (inv.workItemId === 'task-early') {
            await writeFile(join(dir, 'crates/engine/src/early.rs'), 'pub fn early() -> i32 { 1 }\n', 'utf8');
            return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['crates/engine/src/early.rs'], summary: 'ok' });
          }
          await writeFile(join(dir, 'crates/engine/src/later.rs'), 'pub fn later() -> i32 { 10 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['crates/engine/src/later.rs'], summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          const count = (parityCalls.get(inv.workItemId) ?? 0) + 1;
          parityCalls.set(inv.workItemId, count);
          if (inv.workItemId === 'task-early' && count > 1) {
            const ctxJson = JSON.parse(await readFile(inv.contextPath, 'utf8')) as {
              payload?: { inlineContextSections?: Array<{ title: string; content: string }> };
            };
            const scopeSection = ctxJson.payload?.inlineContextSections?.find(
              s => s.title === 'Targeted Regression Revalidation Scope',
            );
            if (scopeSection) sealScopeSections.push(scopeSection.content);
          }
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        if (inv.agent === 'test-writer' && inv.workItemId === 'task-early') {
          // Semantic post-integration edit to early.rs so task-early is revalidated at seal
          await writeFile(join(fx.targetDir, 'crates/engine/src/early.rs'), 'pub fn early() -> i32 { 2 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
      },
    });
    // Explicitly unset testCommand so workspaceTestAttested === false!
    fx.config.target.testCommand = undefined;

    const flow = await planWithParent(fx, [taskEarly, taskLater]);
    expect((await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx))).status).toBe('completed');
    expect(sealScopeSections).toHaveLength(1);
    const scopeContent = sealScopeSections[0]!;
    // Because !workspaceTestAttested and task-early's validatedTreeOid !== integratedTreeOid,
    // seal revalidation MUST NOT narrow to post-integration-only and MUST include later.rs from validatedTreeOid->integratedTreeOid!
    expect(scopeContent).toContain('across changes since last verified tree');
    expect(scopeContent).toContain('crates/engine/src/early.rs');
    expect(scopeContent).toContain('crates/engine/src/later.rs');
  });

  it('attests unmodified post-integration transitive dependent C via workspaceRegression while requiring reverifiedTaskIds for directly edited A and rejecting tampered C or missing regression', { timeout: 25_000 }, async () => {
    const taskA = makeTask('task-a', 'src/mod_a.rs', []);
    const taskC = makeTask('task-c', 'src/consumer.rs', ['task-a']);
    const parityCalls = new Map<string, number>();

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          const dir = privateDir(inv, fx.targetDir);
          if (inv.workItemId === 'task-a') {
            await writeFile(join(dir, 'src/mod_a.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
          } else {
            await writeFile(join(dir, 'src/consumer.rs'), 'pub fn c() -> i32 { crate::mod_a::a() }\n', 'utf8');
          }
          return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          parityCalls.set(inv.workItemId, (parityCalls.get(inv.workItemId) ?? 0) + 1);
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        if (inv.agent === 'test-writer' && inv.workItemId === 'task-a') {
          // Semantic production edit to task-a's file post-integration; task-c's file is untouched.
          await writeFile(join(fx.targetDir, 'src/mod_a.rs'), 'pub fn a() -> i32 { 2 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: ['src/mod_a.rs'], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
      },
    });
    fx.config.target.testCommand = 'true';

    let capturedWal: TransactionJournalEntry | undefined;
    let preSealState: ReturnType<CheckpointManager['getState']> | undefined;
    const origAccept = fx.targetChanges.accept.bind(fx.targetChanges);
    vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (scopeId, opts) => {
      const res = await origAccept(scopeId, opts);
      if (scopeId === 'phase-4-epoch-0') {
        capturedWal = await fx.targetChanges.getJournalEntry(scopeId);
        preSealState = structuredClone(fx.checkpoint.getState());
      }
      return res;
    });

    const tasks = [taskA, taskC];
    const flow = await planWithParent(fx, tasks);
    const tasksFile = join(fx.ctx.paths.artifactsPlanningDir, 'tasks-merged.json');
    await writeFile(tasksFile, JSON.stringify(tasks), 'utf8');
    const adapter = new Phase4CheckpointAdapter(fx.checkpoint);
    expect((await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, {
      ...computePhase4RunnerOptions(fx.ctx),
      checkpoint: adapter,
    })).status).toBe('completed');

    // Direct owner task-a was re-audited at seal; unmodified transitive dependent task-c was attested by workspaceRegression with 0 extra LLM re-audits!
    expect(parityCalls.get('task-a')).toBe(2);
    expect(parityCalls.get('task-c')).toBe(1);
    expect(capturedWal?.epochSeal?.reverifiedTaskIds).toEqual(['task-a']);
    expect(capturedWal?.epochSeal?.workspaceRegression).toEqual({
      treeOid: capturedWal?.candidateTree,
      taskIds: ['task-c'],
    });

    // validateRecoveredEpoch accepts the valid direct-overlap + workspaceRegression seal:
    await expect(validateRecoveredEpoch(
      preSealState!,
      capturedWal!,
      0,
      true,
      { targetRoot: fx.targetDir, tasksFile, targetChanges: fx.targetChanges, loadUnits: async () => [] },
    )).resolves.toBeUndefined();

    // Omitting workspaceRegression for unmodified transitive dependent task-c MUST reject:
    await expect(validateRecoveredEpoch(
      preSealState!,
      { ...capturedWal!, epochSeal: { ...capturedWal!.epochSeal!, workspaceRegression: undefined } },
      0,
      true,
      { targetRoot: fx.targetDir, tasksFile, targetChanges: fx.targetChanges, loadUnits: async () => [] },
    )).rejects.toThrow(/Inconsistent final epoch proof/);

    // Tampering task-c's own file on candidateTree without adding task-c to reverifiedTaskIds MUST reject even if test-check attests tamperedTree:
    await writeFile(join(fx.targetDir, 'src/consumer.rs'), 'pub fn c() -> i32 { 999 }\n', 'utf8');
    const tamperedTree = await fx.targetChanges.captureSnapshotTree();
    const snap = preSealState!.subflowCheckpoints?.['phase-4']?.snapshot;
    if (snap) {
      snap.executionOutputs[`${snap.flowId}/epoch-0-test-check`] = { success: true, workspaceTestTreeOid: tamperedTree };
    }
    await expect(validateRecoveredEpoch(
      preSealState!,
      {
        ...capturedWal!,
        candidateTree: tamperedTree,
        epochSeal: {
          ...capturedWal!.epochSeal!,
          candidateTreeOid: tamperedTree,
          workspaceRegression: { treeOid: tamperedTree, taskIds: ['task-c'] },
        },
      },
      0,
      true,
      { targetRoot: fx.targetDir, tasksFile, targetChanges: fx.targetChanges, loadUnits: async () => [] },
    )).rejects.toThrow(/Inconsistent final epoch proof/);
  });

  it('attests unmodified historical transitive dependent via workspaceRegression while enforcing direct-overlap and fail-closed recovery invariants', { timeout: 25_000 }, async () => {
    const taskA = makeTask('task-a', 'src/mod_a.rs', []);
    const taskC = makeTask('task-c', 'src/consumer.rs', ['task-a']);
    const taskD = makeTask('task-d', 'src/leaf.rs', ['task-c']);
    const tasks = [taskA, taskC, taskD];
    const parityCalls = new Map<string, number>();

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          const dir = privateDir(inv, fx.targetDir);
          if (inv.workItemId === 'task-a') {
            await writeFile(join(dir, 'src/mod_a.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
          } else if (inv.workItemId === 'task-c') {
            await writeFile(join(dir, 'src/consumer.rs'), 'pub fn c() -> i32 { crate::mod_a::a() }\n', 'utf8');
          } else {
            await writeFile(join(dir, 'src/leaf.rs'), 'pub fn d() -> i32 { crate::consumer::c() }\n', 'utf8');
          }
          return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
        }
        if (inv.agent === 'parity-verifier') {
          parityCalls.set(inv.workItemId, (parityCalls.get(inv.workItemId) ?? 0) + 1);
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        }
        if (inv.agent === 'test-writer' && inv.workItemId === 'task-d') {
          // During Epoch 1 post-integration, semantically edit historical task-a's file while leaving historical task-c untouched.
          await writeFile(join(fx.targetDir, 'src/mod_a.rs'), 'pub fn a() -> i32 { 42 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: ['src/mod_a.rs'], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
      },
    });
    fx.config.target.testCommand = 'true';

    let capturedEpoch1Wal: TransactionJournalEntry | undefined;
    let preSealEpoch1State: ReturnType<CheckpointManager['getState']> | undefined;
    const origAccept = fx.targetChanges.accept.bind(fx.targetChanges);
    vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (scopeId, opts) => {
      const res = await origAccept(scopeId, opts);
      if (scopeId === 'phase-4-epoch-1') {
        capturedEpoch1Wal = await fx.targetChanges.getJournalEntry(scopeId);
        preSealEpoch1State = structuredClone(fx.checkpoint.getState());
      }
      return res;
    });

    const epochs = [
      { index: 0, levels: [0, 1], tasks: [taskA, taskC] },
      { index: 1, levels: [2], tasks: [taskD] },
    ];
    fx.checkpoint.getState().frozenEpochPlan = epochs.map(({ index, levels, tasks: batch }) => ({
      index,
      levels,
      taskIds: batch.map(t => t.id),
    }));
    await saveFixturePlan(fx.ctx);
    const tasksFile = join(fx.ctx.paths.artifactsPlanningDir, 'tasks-merged.json');
    await mkdir(fx.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(tasksFile, JSON.stringify(tasks), 'utf8');

    const adapter = new Phase4CheckpointAdapter(fx.checkpoint);
    expect((await new FlowRunner<MigrationFlowContext>().run(
      buildSyncEpochFlow(fx.ctx, epochs),
      fx.ctx,
      { ...computePhase4RunnerOptions(fx.ctx), checkpoint: adapter },
    )).status).toBe('completed');

    // Historical direct owner task-a was re-audited in Epoch 1; historical transitive dependent task-c
    // and in-epoch transitive dependent task-d were attested by workspaceRegression with 0 extra LLM re-audits!
    expect(parityCalls.get('task-a')).toBe(2);
    expect(parityCalls.get('task-c')).toBe(1);
    expect(parityCalls.get('task-d')).toBe(1);
    expect(capturedEpoch1Wal?.epochSeal?.reverifiedTaskIds).toEqual(['task-a']);
    expect(capturedEpoch1Wal?.epochSeal?.workspaceRegression?.taskIds.sort()).toEqual(['task-c', 'task-d']);

    // validateRecoveredEpoch accepts the valid Epoch 1 seal:
    await expect(validateRecoveredEpoch(
      preSealEpoch1State!,
      capturedEpoch1Wal!,
      1,
      true,
      { targetRoot: fx.targetDir, tasksFile, targetChanges: fx.targetChanges, loadUnits: async () => [] },
    )).resolves.toBeUndefined();

    // Omitting historical transitive dependent task-c from workspaceRegression MUST reject even if anchor.validationInputs marks task-c's own file unchanged!
    const stateWithReusableInput = structuredClone(preSealEpoch1State!);
    stateWithReusableInput.verifiedEpochAnchor!.validationInputs = {
      'task-c': { treeOid: stateWithReusableInput.verifiedEpochAnchor!.treeOid, paths: ['src/consumer.rs'] },
    };
    await expect(validateRecoveredEpoch(
      stateWithReusableInput,
      {
        ...capturedEpoch1Wal!,
        epochSeal: {
          ...capturedEpoch1Wal!.epochSeal!,
          workspaceRegression: { treeOid: capturedEpoch1Wal!.candidateTree!, taskIds: ['task-d'] },
        },
      },
      1,
      true,
      { targetRoot: fx.targetDir, tasksFile, targetChanges: fx.targetChanges, loadUnits: async () => [] },
    )).rejects.toThrow(/Inconsistent final epoch proof/);

    // Tampering historical task-c's file on candidateTree MUST reject without adding task-c to reverifiedTaskIds:
    await writeFile(join(fx.targetDir, 'src/consumer.rs'), 'pub fn c() -> i32 { -1 }\n', 'utf8');
    const tamperedTree = await fx.targetChanges.captureSnapshotTree();
    const snap = preSealEpoch1State!.subflowCheckpoints?.['phase-4']?.snapshot;
    if (snap) {
      snap.executionOutputs[`${snap.flowId}/epoch-1-test-check`] = { success: true, workspaceTestTreeOid: tamperedTree };
    }
    await expect(validateRecoveredEpoch(
      preSealEpoch1State!,
      {
        ...capturedEpoch1Wal!,
        candidateTree: tamperedTree,
        epochSeal: {
          ...capturedEpoch1Wal!.epochSeal!,
          candidateTreeOid: tamperedTree,
          workspaceRegression: { treeOid: tamperedTree, taskIds: ['task-c', 'task-d'] },
        },
      },
      1,
      true,
      { targetRoot: fx.targetDir, tasksFile, targetChanges: fx.targetChanges, loadUnits: async () => [] },
    )).rejects.toThrow(/Inconsistent final epoch proof/);
  });

  it('seals an unwitnessed Rust [stubs] task cleanly across post-integration #[allow(dead_code)], #[cfg(test)], and unowned Cargo tests, and passes crash recovery', { timeout: 25_000 }, async () => {
    const stubTask: MigrationTask = {
      ...makeTask('task-4-0', 'crates/engine/src/connection/init_entry.rs', []),
      name: '[stubs] sqlite3Initialize',
      facadeFiles: ['crates/engine/src/connection/mod.rs'],
      compilationUnit: 'engine',
    };
    const siblingTask: MigrationTask = {
      ...makeTask('task-1-0', 'crates/engine/src/token.rs', []),
      compilationUnit: 'engine',
    };

    const seedRustWorkspace = async (dir: string) => {
      await mkdir(join(dir, 'crates/core/src'), { recursive: true });
      await mkdir(join(dir, 'crates/engine/src/connection'), { recursive: true });
      await writeFile(join(dir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/core", "crates/engine"]\n', 'utf8');
      await writeFile(join(dir, 'crates/core/Cargo.toml'), '[package]\nname = "core"\n[lib]\nname = "sqlite_core"\n', 'utf8');
      await writeFile(join(dir, 'crates/core/src/lib.rs'), 'pub mod codes;\npub use codes::DbError;\n', 'utf8');
      await writeFile(join(dir, 'crates/core/src/codes.rs'), 'pub struct DbError;\n', 'utf8');
      await writeFile(join(dir, 'crates/engine/Cargo.toml'), '[package]\nname = "engine"\n[dependencies]\ncore = { path = "../core" }\n', 'utf8');
      await writeFile(join(dir, 'crates/engine/src/lib.rs'), 'macro_rules! pending { ($n:expr) => { unimplemented!($n) }; }\npub mod connection;\npub mod token;\npub use sqlite_core::DbError;\npub type Result<T> = std::result::Result<T, DbError>;\n', 'utf8');
      await writeFile(join(dir, 'crates/engine/src/connection/mod.rs'), 'pub mod init_entry;\n', 'utf8');
      await writeFile(join(dir, 'crates/engine/src/connection/init_entry.rs'), '// placeholder\n', 'utf8');
      await writeFile(join(dir, 'crates/engine/src/token.rs'), '// placeholder\n', 'utf8');
    };

    const stubContent = 'use crate::Result;\npub fn sqlite3_initialize() -> Result<()> { pending!("sqlite3Initialize") }\n';
    const stubContentWithAllowAndTest = [
      'use crate::Result;',
      '#[allow(dead_code, reason = "used in later epochs")]',
      'pub fn sqlite3_initialize() -> Result<()> { pending!("sqlite3Initialize") }',
      '#[cfg(test)]',
      'mod tests { #[test] fn ok() {} }',
      '',
    ].join('\n');

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          const dir = privateDir(inv, fx.targetDir);
          if (inv.workItemId === 'task-4-0') {
            await writeFile(join(dir, 'crates/engine/src/connection/init_entry.rs'), stubContent, 'utf8');
            return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['crates/engine/src/connection/init_entry.rs'], summary: 'ok' });
          }
          await writeFile(join(dir, 'crates/engine/src/token.rs'), 'pub fn token_kind() -> u32 { 1 }\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', filesModified: ['crates/engine/src/token.rs'], summary: 'ok' });
        }
        if (inv.agent === 'test-writer') {
          await writeFile(join(fx.targetDir, 'crates/engine/src/connection/init_entry.rs'), stubContentWithAllowAndTest, 'utf8');
          await mkdir(join(fx.targetDir, 'crates/engine/tests'), { recursive: true });
          await writeFile(join(fx.targetDir, 'crates/engine/tests/token_contract.rs'), '#[test]\nfn contract() {}\n', 'utf8');
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: ['crates/engine/tests/token_contract.rs'], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
      },
    });
    await seedRustWorkspace(fx.targetDir);
    execFileSync('git', ['add', '-A'], { cwd: fx.targetDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '--no-verify', '-m', 'seed workspace'], { cwd: fx.targetDir, stdio: 'pipe' });
    fx.config.target.buildCommand = 'true';
    fx.config.target.testCommand = 'true';

    const origAccept = fx.targetChanges.accept.bind(fx.targetChanges);
    const stop = vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (...args) => {
      const res = await origAccept(...args);
      if (args[0] === 'phase-4-epoch-0') throw new Error('crash after unwitnessed stub seal');
      return res;
    });
    const flow = await planWithParent(fx, [stubTask, siblingTask]);
    try {
      await expect(new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx)))
        .rejects.toThrow('crash after unwitnessed stub seal');
    } finally {
      stop.mockRestore();
    }

    const wal = (await fx.targetChanges.inspectPending())!;
    expect(wal.epochSeal?.stubContractChecks?.['task-4-0']?.verifierSha256).toBeUndefined();
    expect(wal.epochSeal?.stubContractChecks?.['task-4-0']?.originTreeOid).toBeTruthy();
    expect(wal.epochSeal?.candidateTreeOid).not.toBe(wal.epochSeal?.stubContractChecks?.['task-4-0']?.originTreeOid);

    expect((await resumeThroughStartup(fx, 'integrated')).status).toBe('completed');
    const finalState = (await fx.checkpoint.peek())!;
    expect(finalState.completedTasks.sort()).toEqual(['task-1-0', 'task-4-0']);
    expect(finalState.verifiedEpochAnchor?.stubContracts?.['task-4-0']).toBeDefined();
    expect(finalState.verifiedEpochAnchor?.stubContracts?.['task-4-0']?.witness).toBeUndefined();
  });

  it('preserves historical unwitnessed Rust [stubs] across multi-epoch disjoint edits and fails closed when a transitive compile input changes', { timeout: 30_000 }, async () => {
    const runScenario = async (mutateTransitiveInput: boolean) => {
      const stubTask: MigrationTask = {
        ...makeTask('task-4-0', 'crates/engine/src/connection/init_entry.rs', []),
        name: '[stubs] sqlite3Initialize',
        facadeFiles: ['crates/engine/src/connection/mod.rs'],
        compilationUnit: 'core-init',
      };
      const siblingTask: MigrationTask = {
        ...makeTask('task-5-0', mutateTransitiveInput ? 'crates/core/src/codes.rs' : 'crates/engine/src/connection/identity.rs', ['task-4-0']),
        facadeFiles: mutateTransitiveInput ? [] : ['crates/engine/src/connection/mod.rs'],
        compilationUnit: 'engine-next',
      };
      const consumerTask: MigrationTask = {
        ...makeTask('task-6-0', 'crates/sqlite-capi/src/lib.rs', ['task-4-0', 'task-5-0']),
        compilationUnit: 'engine-next',
      };

      const fx = await createFlowContext({
        scheduler: 'ready-dag',
        maxParallelAgents: 1,
        gitEnabled: false,
        onLaunch: async inv => {
          if (inv.agent === 'test-writer') return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
          if (inv.agent === 'code-migrator') {
            const dir = privateDir(inv, fx.targetDir);
            if (inv.workItemId === 'task-4-0') {
              await writeFile(
                join(dir, 'crates/engine/src/connection/init_entry.rs'),
                'use crate::Result;\npub fn sqlite3_initialize() -> Result<()> { pending!("sqlite3Initialize") }\n',
                'utf8',
              );
            } else if (inv.workItemId === 'task-5-0') {
              if (mutateTransitiveInput) {
                await writeFile(join(dir, 'crates/core/src/codes.rs'), 'pub struct DbError { pub code: i64 }\n', 'utf8');
              } else {
                await writeFile(join(dir, 'crates/engine/src/connection/identity.rs'), 'pub fn conn_id() -> u64 { 7 }\n', 'utf8');
              }
            } else if (inv.workItemId === 'task-6-0') {
              await writeFile(join(dir, 'crates/sqlite-capi/src/lib.rs'), '#[no_mangle]\npub extern "C" fn sqlite3_initialize() -> i32 { 0 }\n', 'utf8');
            }
          }
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        },
      });

      await mkdir(join(fx.targetDir, 'crates/core/src'), { recursive: true });
      await mkdir(join(fx.targetDir, 'crates/engine/src/connection'), { recursive: true });
      await mkdir(join(fx.targetDir, 'crates/sqlite-capi/src'), { recursive: true });
      await writeFile(join(fx.targetDir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/core", "crates/engine", "crates/sqlite-capi"]\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/core/Cargo.toml'), '[package]\nname = "core"\n[lib]\nname = "sqlite_core"\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/core/src/lib.rs'), 'pub mod codes;\npub use codes::DbError;\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/core/src/codes.rs'), 'pub struct DbError { pub code: i32 }\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/engine/Cargo.toml'), '[package]\nname = "engine"\n[dependencies]\ncore = { path = "../core" }\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/engine/src/lib.rs'), 'macro_rules! pending { ($n:expr) => { unimplemented!($n) }; }\npub mod connection;\npub use sqlite_core::DbError;\npub type Result<T> = std::result::Result<T, DbError>;\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/engine/src/connection/mod.rs'), 'pub mod init_entry;\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/engine/src/connection/init_entry.rs'), '// placeholder\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/sqlite-capi/Cargo.toml'), '[package]\nname = "sqlite-capi"\n[dependencies]\nengine = { path = "../engine" }\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/sqlite-capi/src/lib.rs'), 'pub fn init() {}\n', 'utf8');

      fx.config.pipeline.migration.epochs.levelsPerSync = 1;
      fx.config.target.buildCommand = 'true';
      fx.config.target.testCommand = 'true';

      const flow = await planWithParent(fx, [stubTask, siblingTask, consumerTask]);
      const runner = new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx));
      if (mutateTransitiveInput) {
        await expect(runner).rejects.toThrow(/No matching pinned signature witness/);
        expect(fx.checkpoint.getState().completedTasks).toEqual(['task-4-0']);
      } else {
        expect((await runner).status).toBe('completed');
        expect(fx.checkpoint.getState().completedTasks.sort()).toEqual(['task-4-0', 'task-5-0', 'task-6-0']);
      }
    };

    await runScenario(false);
    await runScenario(true);
  });

  it('pins combinedTreeOid on same-epoch concurrent sibling drift for unwitnessed Rust [stubs] when disjoint, and rejects when drift touches a compile input', { timeout: 30_000 }, async () => {
    const runConcurrentDrift = async (touchCompileInput: boolean) => {
      const siblingTask: MigrationTask = {
        ...makeTask('sibling', touchCompileInput ? 'crates/core/src/codes.rs' : 'crates/engine/src/connection/other.rs', []),
        facadeFiles: touchCompileInput ? [] : ['crates/engine/src/connection/mod.rs'],
        compilationUnit: 'engine',
      };
      const stubTask: MigrationTask = {
        ...makeTask('stub-a', 'crates/engine/src/connection/init_entry.rs', []),
        name: '[stubs] sqlite3Initialize',
        facadeFiles: ['crates/engine/src/connection/mod.rs'],
        compilationUnit: 'engine',
      };

      let releaseStub!: () => void;
      const stubGate = new Promise<void>(resolve => { releaseStub = resolve; });
      let stubAttempts = 0;

      const fx = await createFlowContext({
        scheduler: 'ready-dag',
        maxParallelAgents: 2,
        gitEnabled: false,
        onLaunch: async inv => {
          if (inv.agent === 'test-writer') return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
          if (inv.agent === 'code-migrator') {
            const dir = privateDir(inv, fx.targetDir);
            if (inv.workItemId === 'sibling') {
              if (touchCompileInput) {
                await writeFile(join(dir, 'crates/core/src/codes.rs'), 'pub struct DbError { pub code: i64 }\n', 'utf8');
              } else {
                await writeFile(join(dir, 'crates/engine/src/connection/other.rs'), 'pub fn other() -> u32 { 1 }\n', 'utf8');
              }
              return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
            }
            if (inv.workItemId === 'stub-a') {
              stubAttempts++;
              if (stubAttempts === 1) {
                await stubGate;
              }
              await writeFile(
                join(dir, 'crates/engine/src/connection/init_entry.rs'),
                'use crate::Result;\npub fn sqlite3_initialize() -> Result<()> { pending!("sqlite3Initialize") }\n',
                'utf8',
              );
              return makeSuccessAgentResult(inv, { status: 'completed', summary: 'ok' });
            }
          }
          return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
        },
      });

      await mkdir(join(fx.targetDir, 'crates/core/src'), { recursive: true });
      await mkdir(join(fx.targetDir, 'crates/engine/src/connection'), { recursive: true });
      await writeFile(join(fx.targetDir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/core", "crates/engine"]\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/core/Cargo.toml'), '[package]\nname = "core"\n[lib]\nname = "sqlite_core"\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/core/src/lib.rs'), 'pub mod codes;\npub use codes::DbError;\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/core/src/codes.rs'), 'pub struct DbError { pub code: i32 }\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/engine/Cargo.toml'), '[package]\nname = "engine"\n[dependencies]\ncore = { path = "../core" }\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/engine/src/lib.rs'), 'macro_rules! pending { ($n:expr) => { unimplemented!($n) }; }\npub mod connection;\npub use sqlite_core::DbError;\npub type Result<T> = std::result::Result<T, DbError>;\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/engine/src/connection/mod.rs'), 'pub mod init_entry;\n', 'utf8');
      await writeFile(join(fx.targetDir, 'crates/engine/src/connection/init_entry.rs'), '// placeholder\n', 'utf8');

      const origRecord = fx.checkpoint.recordIntegratedReceipt.bind(fx.checkpoint);
      vi.spyOn(fx.checkpoint, 'recordIntegratedReceipt').mockImplementation(async receipt => {
        const out = await origRecord(receipt);
        if (receipt.taskIds.includes('sibling')) releaseStub();
        return out;
      });

      fx.config.target.buildCommand = 'true';
      fx.config.target.testCommand = 'true';
      fx.config.execution.maxRetriesPerTask = 2;

      const flow = await planWithParent(fx, [siblingTask, stubTask]);
      try {
        const res = await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx));
        expect(res.status).toBe('completed');
      } finally {
        releaseStub();
      }

      const finalAnchor = fx.checkpoint.getState().verifiedEpochAnchor!;
      const stubOriginOid = finalAnchor.stubContracts?.['stub-a']?.originTreeOid;
      expect(stubOriginOid).toBeTruthy();

      if (touchCompileInput) {
        expect(stubAttempts).toBe(2);
      } else {
        expect(stubAttempts).toBe(1);
        expect(stubOriginOid).toBe(finalAnchor.treeOid);
      }
    };

    await runConcurrentDrift(false);
    await runConcurrentDrift(true);
  });

  it('rejects a tampered WAL in validateRecoveredEpoch when an unwitnessed stub compile input changed', { timeout: 25_000 }, async () => {
    const stubTask: MigrationTask = {
      ...makeTask('task-4-0', 'crates/engine/src/connection/init_entry.rs', []),
      name: '[stubs] sqlite3Initialize',
      facadeFiles: ['crates/engine/src/connection/mod.rs'],
      compilationUnit: 'engine',
    };

    const fx = await createFlowContext({
      scheduler: 'ready-dag',
      maxParallelAgents: 1,
      gitEnabled: false,
      onLaunch: async inv => {
        if (inv.agent === 'code-migrator') {
          const dir = privateDir(inv, fx.targetDir);
          await writeFile(
            join(dir, 'crates/engine/src/connection/init_entry.rs'),
            'use crate::Result;\npub fn sqlite3_initialize() -> Result<()> { pending!("sqlite3Initialize") }\n',
            'utf8',
          );
        }
        if (inv.agent === 'test-writer') {
          return makeSuccessAgentResult(inv, { status: 'completed', testsWritten: [], summary: 'ok' });
        }
        return makeSuccessAgentResult(inv, { status: 'completed', parity: 'pass', issues: [], summary: 'ok' });
      },
    });

    await mkdir(join(fx.targetDir, 'crates/core/src'), { recursive: true });
    await mkdir(join(fx.targetDir, 'crates/engine/src/connection'), { recursive: true });
    await writeFile(join(fx.targetDir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/core", "crates/engine"]\n', 'utf8');
    await writeFile(join(fx.targetDir, 'crates/core/Cargo.toml'), '[package]\nname = "core"\n[lib]\nname = "sqlite_core"\n', 'utf8');
    await writeFile(join(fx.targetDir, 'crates/core/src/lib.rs'), 'pub mod codes;\npub use codes::DbError;\n', 'utf8');
    await writeFile(join(fx.targetDir, 'crates/core/src/codes.rs'), 'pub struct DbError { pub code: i32 }\n', 'utf8');
    await writeFile(join(fx.targetDir, 'crates/engine/Cargo.toml'), '[package]\nname = "engine"\n[dependencies]\ncore = { path = "../core" }\n', 'utf8');
    await writeFile(join(fx.targetDir, 'crates/engine/src/lib.rs'), 'macro_rules! pending { ($n:expr) => { unimplemented!($n) }; }\npub mod connection;\npub use sqlite_core::DbError;\npub type Result<T> = std::result::Result<T, DbError>;\n', 'utf8');
    await writeFile(join(fx.targetDir, 'crates/engine/src/connection/mod.rs'), 'pub mod init_entry;\n', 'utf8');
    await writeFile(join(fx.targetDir, 'crates/engine/src/connection/init_entry.rs'), '// placeholder\n', 'utf8');
    fx.config.target.buildCommand = 'true';
    fx.config.target.testCommand = 'true';

    let capturedWal: TransactionJournalEntry | undefined;
    let preSealState: ReturnType<CheckpointManager['getState']> | undefined;
    const origAccept = fx.targetChanges.accept.bind(fx.targetChanges);
    vi.spyOn(fx.targetChanges, 'accept').mockImplementation(async (scopeId, opts) => {
      const res = await origAccept(scopeId, opts);
      if (scopeId === 'phase-4-epoch-0') {
        capturedWal = await fx.targetChanges.getJournalEntry(scopeId);
        preSealState = structuredClone(fx.checkpoint.getState());
      }
      return res;
    });

    const flow = await planWithParent(fx, [stubTask]);
    const tasksFile = join(fx.ctx.paths.artifactsPlanningDir, 'tasks-merged.json');
    await writeFile(tasksFile, JSON.stringify([stubTask]), 'utf8');
    expect((await new FlowRunner<MigrationFlowContext>().run(flow, fx.ctx, computePhase4RunnerOptions(fx.ctx))).status).toBe('completed');

    await writeFile(join(fx.targetDir, 'crates/core/src/codes.rs'), 'pub struct DbError { pub code: i64 }\n', 'utf8');
    const mutatedTree = await fx.targetChanges.captureSnapshotTree();
    const tamperedWal: TransactionJournalEntry = {
      ...capturedWal!,
      candidateTree: mutatedTree,
      epochSeal: {
        ...capturedWal!.epochSeal!,
        candidateTreeOid: mutatedTree,
        reverifiedTaskIds: ['task-4-0'],
        stubContractChecks: {
          'task-4-0': { originTreeOid: capturedWal!.epochSeal!.integratedTreeOid },
        },
      },
    };

    await expect(validateRecoveredEpoch(
      preSealState!,
      tamperedWal,
      0,
      true,
      {
        targetRoot: fx.targetDir,
        tasksFile,
        targetChanges: fx.targetChanges,
        targetLanguage: 'rust',
        hasBuildCommand: true,
        loadUnits: async () => [],
      },
    )).rejects.toThrow(/Inconsistent final epoch proof/);
  });
});
