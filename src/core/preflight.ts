/**
 * Deterministic $0 Pre-Flight Readiness checks and Migration Readiness Report.
 *
 * Runs without invoking any LLM or requiring network access:
 *   1. Source path & entry-point availability
 *   2. Agent CLI availability on the resolved login/extra PATH
 *   3. Target toolchain & oracle command availability on PATH
 *   4. Phase 0 (Lore SCIP indexing + health validation) & Phase 1 (task graph
 *      + dependency summary), unless `skipIndexing` is set
 *   5. Readiness metrics (index coverage, task count, line percentiles, SCCs,
 *      DAG critical-path depth, max wave parallelism, cost/token forecast)
 */

import { access, realpath, stat } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { IndexHealthReport } from '@jafreck/lore';
import type { MigrationTask } from '../agents/types.js';
import { CostEstimator } from '../budget/cost-estimator.js';
import type { MigrationConfig } from '../config/schema.js';
import type { MigrationFlowContext } from '../flow/context.js';
import { resolveKbIndexInputs } from '../flow/steps/kb-fingerprint.js';
import { buildKbIndex, buildKbValidationOptions } from '../flow/steps/kb-indexing.js';
import { AVG_TOKENS_PER_TASK, RETRY_OVERHEAD_MULTIPLIER, RoutingBudgetTracker } from '../flow/steps/model-routing.js';
import {
  computeDagMetrics as computeSharedDagMetrics,
  stripSccInternalDependencies,
  type DagMetrics,
} from '../execution/task-graph.js';
import { Logger } from '../logging/logger.js';
import { fileExists, writeJson } from '../util/fs.js';
import { resolveCommandPath } from '../util/process.js';
import { resolveLanguageMetadata } from '../languages/metadata.js';
import { buildRuntimePaths, type RuntimePaths } from './runtime-paths.js';
import {
  buildDependencySummary,
  buildTaskGraph,
  type DependencySummary,
  type TaskGraphResult,
} from './task-graph-builder.js';

export interface PreflightCheck {
  name: string;
  category: 'source' | 'agent-cli' | 'toolchain' | 'kb-index' | 'task-graph';
  status: 'ok' | 'missing' | 'warning' | 'error' | 'skipped';
  message: string;
  command?: string;
  executable?: string;
  resolvedPath?: string;
}

export interface PreflightIndexMetrics {
  status: 'healthy' | 'degraded' | 'invalid';
  ok: boolean;
  files: number;
  symbols: number;
  callRefsTotal: number;
  callRefsResolved: number;
  callResolutionRate: number | null;
  typeRefsTotal: number;
  typeRefsResolved: number;
  typeResolutionRate: number | null;
}

export interface PreflightGraphMetrics {
  taskCount: number;
  dependencyEdgeCount: number;
  lines: {
    total: number;
    median: number;
    p95: number;
    max: number;
  };
  sccCount: number;
  largestSccSize: number;
  criticalPathDepth: number;
  maxParallelism: number;
  fileCount: number;
  connectedComponentCount: number;
  compilationUnitCount: number;
}

export interface PreflightCostForecast {
  model: string;
  tokensPerTaskEstimate: number;
  tokens: {
    low: number;
    expected: number;
    high: number;
  };
  usd: {
    low: number;
    expected: number;
    high: number;
  };
}

export interface PreflightReport {
  projectName: string;
  generatedAt: string;
  ready: boolean;
  indexingSkipped: boolean;
  reportPath?: string;
  checks: PreflightCheck[];
  index?: PreflightIndexMetrics;
  graph?: PreflightGraphMetrics;
  cost?: PreflightCostForecast;
  warnings: string[];
  errors: string[];
}

export interface PreflightPhase01Result {
  healthReport?: IndexHealthReport;
  taskGraph?: TaskGraphResult;
  dependencySummary?: DependencySummary;
  indexError?: string;
  taskGraphError?: string;
}

export interface PreflightDependencies {
  validateSource?: (config: MigrationConfig) => Promise<void>;
  resolvePath?: (env: MigrationConfig['environment']) => Promise<string | undefined>;
  findExecutable?: (command: string, pathEnv: string, cwd?: string) => Promise<ExecutableResolution>;
  runPhase0And1?: (
    config: MigrationConfig,
    projectRoot: string,
    paths: RuntimePaths,
    logger: Logger,
  ) => Promise<PreflightPhase01Result>;
}

export interface PreflightOptions {
  config: MigrationConfig;
  projectRoot: string;
  paths?: RuntimePaths;
  logger?: Logger;
  /** When true, skip Phase 0 indexing and Phase 1 task graph construction. */
  skipIndexing?: boolean;
  /** Write `preflight-report.json` under `paths.artifactsDir` (default: true). */
  writeReport?: boolean;
  /** Optional dependency overrides for tests. */
  deps?: PreflightDependencies;
}

export interface ExecutableResolution {
  executable: string;
  resolvedPath?: string;
  builtin?: boolean;
}

const SHELL_BUILTINS = new Set([
  ':', '.', '[', 'alias', 'bg', 'break', 'builtin', 'cd', 'command',
  'continue', 'echo', 'eval', 'exec', 'exit', 'export', 'false', 'fg',
  'hash', 'jobs', 'kill', 'local', 'printf', 'pwd', 'read', 'readonly',
  'return', 'set', 'shift', 'source', 'test', 'times', 'trap', 'true',
  'type', 'ulimit', 'umask', 'unalias', 'unset', 'wait',
]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Check whether a token is a standard POSIX shell builtin. */
export function isShellBuiltin(token: string): boolean {
  return SHELL_BUILTINS.has(token);
}

function tokenizeSimpleShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '\'' | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== '\'') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/**
 * Extract the primary executable token from a shell command string.
 * Skips leading `KEY=VALUE` assignments and moves past leading `cd ... &&`
 * directory-change prefixes to inspect the actual tool binary.
 */
export function extractExecutableToken(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  // Split on top-level command separators when advancing past `cd` or `export`.
  const segments = trimmed.split(/(?:&&|\|\||;)/);
  let fallbackToken: string | undefined;

  for (const rawSegment of segments) {
    const tokens = tokenizeSimpleShellSegment(rawSegment.trim());
    let idx = 0;
    while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx]!)) {
      idx++;
    }
    if (idx < tokens.length && tokens[idx] === 'env') {
      idx++;
      while (idx < tokens.length) {
        const arg = tokens[idx]!;
        if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-') || ENV_ASSIGNMENT_RE.test(arg)) {
          idx++;
          continue;
        }
        break;
      }
    }
    const token = tokens[idx];
    if (!token) continue;
    if (!fallbackToken) fallbackToken = token;
    if (token === 'cd' || token === 'export' || token === 'set') {
      continue;
    }
    return token;
  }

  return fallbackToken;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the executable for `command` against `pathEnv` without executing it.
 */
export async function findExecutableOnPath(
  command: string,
  pathEnv: string,
  cwd?: string,
): Promise<ExecutableResolution> {
  const executable = extractExecutableToken(command) ?? command.trim();
  if (!executable) {
    return { executable: '' };
  }
  if (isShellBuiltin(executable)) {
    return { executable, resolvedPath: 'shell-builtin', builtin: true };
  }

  // Explicit path (absolute or relative with path separator)
  if (executable.includes('/') || executable.includes('\\')) {
    const candidate = isAbsolute(executable)
      ? executable
      : resolve(cwd ?? process.cwd(), executable);
    if (await isExecutableFile(candidate)) {
      return { executable, resolvedPath: candidate };
    }
    return { executable };
  }

  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = join(dir, `${executable}${ext}`);
      if (await isExecutableFile(candidate)) {
        return { executable, resolvedPath: candidate };
      }
    }
  }

  return { executable };
}

function taskLineCount(task: MigrationTask): number {
  if (typeof task.totalLines === 'number' && Number.isFinite(task.totalLines)) {
    return Math.max(0, task.totalLines);
  }
  if (task.lineRange) {
    return Math.max(0, task.lineRange.end - task.lineRange.start + 1);
  }
  return 0;
}

/**
 * Compute total, median, p95, and max line counts across migration tasks.
 */
export function computeLineStats(tasks: MigrationTask[]): {
  total: number;
  median: number;
  p95: number;
  max: number;
} {
  if (tasks.length === 0) {
    return { total: 0, median: 0, p95: 0, max: 0 };
  }

  const counts = tasks.map(taskLineCount).sort((a, b) => a - b);
  const total = counts.reduce((sum, n) => sum + n, 0);
  const mid = Math.floor(counts.length / 2);
  const median = counts.length % 2 === 1
    ? counts[mid]!
    : Math.round((counts[mid - 1]! + counts[mid]!) / 2);
  const p95Index = Math.min(counts.length - 1, Math.max(0, Math.ceil(0.95 * counts.length) - 1));
  const p95 = counts[p95Index]!;
  const max = counts[counts.length - 1]!;
  return { total, median, p95, max };
}

/**
 * Compute DAG critical-path depth (longest dependency chain) and max
 * achievable parallelism (widest topological layer) via the shared DAG
 * traversal. SCCs must be contracted explicitly before calling (or passed via
 * `sccs`); uncontracted cycles throw an explicit error.
 */
export function computeDagMetrics(
  tasks: readonly MigrationTask[],
  sccs: readonly (readonly string[])[] = [],
): DagMetrics {
  const preprocessed = sccs.length > 0 ? stripSccInternalDependencies(tasks, sccs) : tasks;
  return computeSharedDagMetrics(preprocessed, { missingDependencyPolicy: 'ignore' });
}

/**
 * Project low / expected / high token usage and USD cost using AAMF's
 * {@link CostEstimator} and {@link AVG_TOKENS_PER_TASK}.
 */
export function computeCostForecast(
  taskCount: number,
  model: string,
  costEstimator: CostEstimator = new CostEstimator(),
): PreflightCostForecast {
  const safeTasks = Math.max(0, taskCount);
  const lowTokens = Math.round(safeTasks * AVG_TOKENS_PER_TASK * 0.6);
  const expectedTokens = Math.round(safeTasks * AVG_TOKENS_PER_TASK * RETRY_OVERHEAD_MULTIPLIER);
  const highTokens = Math.round(safeTasks * AVG_TOKENS_PER_TASK * 2.2);

  return {
    model,
    tokensPerTaskEstimate: AVG_TOKENS_PER_TASK,
    tokens: {
      low: lowTokens,
      expected: expectedTokens,
      high: highTokens,
    },
    usd: {
      low: costEstimator.estimateFromTotal(model, lowTokens).total,
      expected: costEstimator.estimateFromTotal(model, expectedTokens).total,
      high: costEstimator.estimateFromTotal(model, highTokens).total,
    },
  };
}

function toIndexMetrics(report: IndexHealthReport): PreflightIndexMetrics {
  const overall = report.coverage.overall;
  return {
    status: report.status,
    ok: report.ok,
    files: overall.files,
    symbols: overall.symbols,
    callRefsTotal: overall.calls.total,
    callRefsResolved: overall.calls.resolved,
    callResolutionRate: overall.calls.resolutionRate,
    typeRefsTotal: overall.types.total,
    typeRefsResolved: overall.types.resolved,
    typeResolutionRate: overall.types.resolutionRate,
  };
}

/**
 * Verify that the configured source path exists and configured entry points
 * are present before any migration phases run.
 */
export async function validateSourceAvailability(config: MigrationConfig): Promise<void> {
  const sourcePath = config.source.path;
  let sourceStat;
  try {
    sourceStat = await stat(sourcePath);
  } catch {
    throw new Error(
      `Source path does not exist: ${sourcePath}. ` +
      'Ensure the source code is downloaded/present before running migration.',
    );
  }
  if (!sourceStat.isDirectory()) {
    throw new Error(`Source path is not a directory: ${sourcePath}`);
  }
  for (const entryPoint of config.source.entryPoints ?? []) {
    const resolvedEntryPoint = resolve(sourcePath, entryPoint);
    let entryStat;
    try {
      entryStat = await stat(resolvedEntryPoint);
    } catch {
      throw new Error(
        `Configured source entry point not found: ${entryPoint} ` +
        `(resolved: ${resolvedEntryPoint})`,
      );
    }
    if (!entryStat.isFile()) {
      throw new Error(
        `Configured source entry point is not a file: ${entryPoint} ` +
        `(resolved: ${resolvedEntryPoint})`,
      );
    }
  }
}

async function runHealthValidation(
  dbPath: string,
  preflightCtx: MigrationFlowContext,
): Promise<IndexHealthReport> {
  const lore = await import('@jafreck/lore');
  const inputs = await resolveKbIndexInputs(preflightCtx);
  return lore.validateIndex(dbPath, buildKbValidationOptions(inputs));
}

async function defaultRunPhase0And1(
  config: MigrationConfig,
  projectRoot: string,
  paths: RuntimePaths,
  logger: Logger,
): Promise<PreflightPhase01Result> {
  const abortController = new AbortController();
  const inMemoryCheckpointState: Record<string, unknown> = {};
  const stubCheckpoint = {
    getState: () => inMemoryCheckpointState,
    save: async () => {},
  };

  // Lightweight flow context for Phase 0 indexing only — never writes checkpoint.json.
  const preflightCtx = {
    config,
    projectRoot,
    runId: 'preflight',
    paths,
    signal: abortController.signal,
    checkpoint: stubCheckpoint,
    logger,
    peakConcurrency: 0,
    parityResults: new Map(),
    routingBudget: new RoutingBudgetTracker(),
  } as unknown as MigrationFlowContext;

  const flowExecCtx = {
    context: preflightCtx,
    signal: abortController.signal,
  } as Parameters<typeof buildKbIndex>[0];

  let healthReport: IndexHealthReport | undefined;
  let indexError: string | undefined;

  try {
    await buildKbIndex(flowExecCtx);
    healthReport = await runHealthValidation(paths.kbDbFile, preflightCtx);
  } catch (err) {
    indexError = err instanceof Error ? err.message : String(err);
    if (await fileExists(paths.kbDbFile)) {
      try {
        healthReport = await runHealthValidation(paths.kbDbFile, preflightCtx);
      } catch {
        // Keep original indexError.
      }
    }
  } finally {
    const server = preflightCtx.kbServer;
    preflightCtx.kbServer = undefined;
    if (server) {
      await server.stop().catch(() => {});
    }
    const embedder = preflightCtx.embedder;
    preflightCtx.embedder = undefined;
    if (embedder) {
      await embedder.dispose().catch(() => {});
    }
  }

  if (indexError || !(await fileExists(paths.kbDbFile))) {
    return { healthReport, indexError: indexError ?? 'KB database was not produced' };
  }

  try {
    const canonicalSourceRoot = await realpath(config.source.path).catch(() => config.source.path);
    const dependencySummary = await buildDependencySummary(
      paths.kbDbFile,
      config.pipeline.maxLinesPerTask,
      canonicalSourceRoot,
    );
    const taskGraph = await buildTaskGraph({
      kbDbPath: paths.kbDbFile,
      sourceRoot: canonicalSourceRoot,
      maxLinesPerTask: config.pipeline.maxLinesPerTask,
      targetLanguage: config.target.language,
      outputPath: config.target.outputPath,
      customPacks: config.languages,
    });
    return { healthReport, taskGraph, dependencySummary };
  } catch (err) {
    return {
      healthReport,
      taskGraphError: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Run deterministic $0 pre-flight readiness checks and produce a structured
 * {@link PreflightReport}.
 */
export async function runPreflight(options: PreflightOptions): Promise<PreflightReport> {
  const { config, projectRoot } = options;
  const paths = options.paths ?? buildRuntimePaths(projectRoot, config.projectName);
  const logger = options.logger ?? new Logger({
    logDir: paths.logsRuntimeDir,
    level: 'warn',
    console: false,
  });
  const skipIndexing = Boolean(options.skipIndexing);
  const deps = options.deps ?? {};

  const checks: PreflightCheck[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];

  // 1. Source availability
  let sourceOk = true;
  try {
    await (deps.validateSource ?? validateSourceAvailability)(config);
    checks.push({
      name: 'source',
      category: 'source',
      status: 'ok',
      message: `Source directory available: ${config.source.path}`,
      resolvedPath: config.source.path,
    });
  } catch (err) {
    sourceOk = false;
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({
      name: 'source',
      category: 'source',
      status: 'error',
      message: msg,
    });
    errors.push(msg);
  }

  // 1b. Declared source build profiles & non-code assets
  const buildProfiles = config.source.buildProfiles ?? [];
  if (buildProfiles.length > 0) {
    checks.push({
      name: 'source.buildProfiles',
      category: 'source',
      status: 'ok',
      message: `Configured ${buildProfiles.length} build profile(s): ${buildProfiles.map(p => p.name).join(', ')}`,
    });
  }

  const nonCodeAssets = config.source.nonCodeAssets ?? [];
  if (nonCodeAssets.length > 0) {
    if (!sourceOk) {
      checks.push({
        name: 'source.nonCodeAssets',
        category: 'source',
        status: 'skipped',
        message: `Skipped validating ${nonCodeAssets.length} declared non-code asset(s) because source path is unavailable`,
      });
    } else {
      const missingAssets: string[] = [];
      for (const asset of nonCodeAssets) {
        const resolvedAsset = isAbsolute(asset.path)
          ? asset.path
          : resolve(config.source.path, asset.path);
        try {
          await stat(resolvedAsset);
        } catch {
          missingAssets.push(`${asset.path} (${asset.kind})`);
        }
      }
      if (missingAssets.length === 0) {
        checks.push({
          name: 'source.nonCodeAssets',
          category: 'source',
          status: 'ok',
          message: `Verified ${nonCodeAssets.length} declared non-code asset(s)`,
        });
      } else {
        const msg = `Missing ${missingAssets.length} of ${nonCodeAssets.length} declared non-code asset(s): ${missingAssets.join(', ')}`;
        checks.push({
          name: 'source.nonCodeAssets',
          category: 'source',
          status: 'error',
          message: msg,
        });
        errors.push(msg);
      }
    }
  }

  // Resolve effective PATH from config.environment
  const resolvedPath = await (deps.resolvePath ?? resolveCommandPath)(config.environment);
  const effectivePath = resolvedPath ?? process.env.PATH ?? '';
  const findExec = deps.findExecutable ?? findExecutableOnPath;

  // 2. Agent CLI availability
  const cliCommand = config.agent.cliCommand;
  const cliResolution = await findExec(cliCommand, effectivePath, projectRoot);
  if (cliResolution.resolvedPath) {
    checks.push({
      name: `agent-cli (${config.agent.runtime})`,
      category: 'agent-cli',
      status: 'ok',
      message: `Found ${cliResolution.executable} at ${cliResolution.resolvedPath}`,
      command: cliCommand,
      executable: cliResolution.executable,
      resolvedPath: cliResolution.resolvedPath,
    });
  } else {
    const msg = `Agent CLI "${cliResolution.executable}" (${config.agent.runtime}) not found on PATH`;
    checks.push({
      name: `agent-cli (${config.agent.runtime})`,
      category: 'agent-cli',
      status: 'missing',
      message: msg,
      command: cliCommand,
      executable: cliResolution.executable,
    });
    errors.push(msg);
  }

  // 3. Target toolchain & oracle commands
  const toolchainSpecs: Array<{ name: string; command: string }> = [];
  if (config.target.git.enabled !== false) {
    toolchainSpecs.push({ name: 'git', command: 'git' });
  }
  const targetPack = resolveLanguageMetadata(config.target.language, config.languages);
  if (targetPack.scaffoldCommand) {
    toolchainSpecs.push({ name: `languages.${targetPack.id}.scaffoldCommand`, command: targetPack.scaffoldCommand });
  }
  const optionalCommands: Array<[string, string | undefined]> = [
    ['target.buildCommand', config.target.buildCommand],
    ['target.testCommand', config.target.testCommand],
    ['target.unitBuildCommand', config.target.unitBuildCommand],
    ['target.unitTestCommand', config.target.unitTestCommand],
    ['target.unitLintCommand', config.target.unitLintCommand],
    ['target.formatCommand', config.target.formatCommand],
    ['target.lintCommand', config.target.lintCommand],
    ['oracle.captureCommand', config.oracle?.captureCommand],
    ['oracle.policyCommand', config.oracle?.policyCommand],
    ['oracle.verifyCommand', config.oracle?.verifyCommand],
    ['oracle.differentialCommand', config.oracle?.differentialCommand],
  ];
  for (const [name, command] of optionalCommands) {
    if (command) toolchainSpecs.push({ name, command });
  }
  if (config.oracle?.unitVerifyCommands) {
    for (const unitId of Object.keys(config.oracle.unitVerifyCommands).sort()) {
      const command = config.oracle.unitVerifyCommands[unitId];
      if (command) {
        toolchainSpecs.push({ name: `oracle.unitVerifyCommands.${unitId}`, command });
      }
    }
  }

  for (const spec of toolchainSpecs) {
    const res = await findExec(spec.command, effectivePath, projectRoot);
    if (res.resolvedPath) {
      checks.push({
        name: spec.name,
        category: 'toolchain',
        status: 'ok',
        message: `Found ${res.executable} (${res.resolvedPath})`,
        command: spec.command,
        executable: res.executable,
        resolvedPath: res.resolvedPath,
      });
    } else {
      const msg = `Toolchain command "${res.executable}" for ${spec.name} not found on PATH`;
      checks.push({
        name: spec.name,
        category: 'toolchain',
        status: 'missing',
        message: msg,
        command: spec.command,
        executable: res.executable,
      });
      errors.push(msg);
    }
  }

  // 4. Phase 0 (SCIP indexing) + Phase 1 (task graph + dependency summary)
  let indexMetrics: PreflightIndexMetrics | undefined;
  let graphMetrics: PreflightGraphMetrics | undefined;
  let costForecast: PreflightCostForecast | undefined;

  if (skipIndexing) {
    checks.push({
      name: 'kb-index',
      category: 'kb-index',
      status: 'skipped',
      message: 'Skipped Phase 0 KB indexing (--skip-index)',
    });
    checks.push({
      name: 'task-graph',
      category: 'task-graph',
      status: 'skipped',
      message: 'Skipped Phase 1 task graph construction (--skip-index)',
    });
    warnings.push('Phase 0 indexing and Phase 1 task graph construction were skipped (--skip-index)');
  } else if (!sourceOk) {
    checks.push({
      name: 'kb-index',
      category: 'kb-index',
      status: 'skipped',
      message: 'Skipped because source path is unavailable',
    });
    checks.push({
      name: 'task-graph',
      category: 'task-graph',
      status: 'skipped',
      message: 'Skipped because source path is unavailable',
    });
  } else {
    const phase01 = await (deps.runPhase0And1 ?? defaultRunPhase0And1)(
      config,
      projectRoot,
      paths,
      logger,
    );

    if (phase01.healthReport) {
      indexMetrics = toIndexMetrics(phase01.healthReport);
      for (const issue of phase01.healthReport.warnings) {
        warnings.push(`KB index warning (${issue.code}): ${issue.message}`);
      }
      for (const issue of phase01.healthReport.errors) {
        errors.push(`KB index error (${issue.code}): ${issue.message}`);
      }
    }

    if (phase01.indexError) {
      checks.push({
        name: 'kb-index',
        category: 'kb-index',
        status: 'error',
        message: phase01.indexError,
      });
      if (!errors.includes(phase01.indexError)) {
        errors.push(phase01.indexError);
      }
    } else if (indexMetrics) {
      checks.push({
        name: 'kb-index',
        category: 'kb-index',
        status: indexMetrics.ok ? (indexMetrics.status === 'degraded' ? 'warning' : 'ok') : 'error',
        message: `KB index ${indexMetrics.status}: ${indexMetrics.files} file(s), ${indexMetrics.symbols} symbol(s)`,
      });
      if (indexMetrics.ok && indexMetrics.status === 'degraded') {
        warnings.push('KB index validation passed with degraded status');
      }
    }

    if (phase01.taskGraphError) {
      checks.push({
        name: 'task-graph',
        category: 'task-graph',
        status: 'error',
        message: phase01.taskGraphError,
      });
      errors.push(phase01.taskGraphError);
    } else if (phase01.taskGraph) {
      const { tasks, sccs, compilationUnits } = phase01.taskGraph;
      const lineStats = computeLineStats(tasks);
      const dag = computeDagMetrics(tasks, sccs);
      const largestSccSize = sccs.reduce((max, scc) => Math.max(max, scc.length), 0);

      graphMetrics = {
        taskCount: dag.taskCount,
        dependencyEdgeCount: dag.dependencyEdgeCount,
        lines: lineStats,
        sccCount: sccs.length,
        largestSccSize,
        criticalPathDepth: dag.criticalPathDepth,
        maxParallelism: dag.maxParallelism,
        fileCount: phase01.dependencySummary?.fileCount ?? indexMetrics?.files ?? 0,
        connectedComponentCount: phase01.dependencySummary?.connectedComponents.length ?? 0,
        compilationUnitCount: compilationUnits.length,
      };

      checks.push({
        name: 'task-graph',
        category: 'task-graph',
        status: 'ok',
        message: `Task graph built: ${graphMetrics.taskCount} task(s), ${graphMetrics.dependencyEdgeCount} edge(s), critical path ${graphMetrics.criticalPathDepth}, max parallelism ${graphMetrics.maxParallelism}`,
      });

      if (largestSccSize > 1) {
        warnings.push(`Detected ${sccs.length} SCC(s) with cyclic dependencies (largest SCC: ${largestSccSize} task(s))`);
      }
      if (lineStats.max > config.pipeline.maxLinesPerTask) {
        warnings.push(
          `Largest task has ${lineStats.max} lines, exceeding maxLinesPerTask (${config.pipeline.maxLinesPerTask})`,
        );
      }

      const model = config.agent.model ?? 'claude-sonnet-5.5';
      costForecast = computeCostForecast(graphMetrics.taskCount, model);

      if (config.execution.tokenBudget && config.execution.tokenBudget < costForecast.tokens.expected) {
        warnings.push(
          `Configured tokenBudget (${config.execution.tokenBudget.toLocaleString()}) is below expected token forecast (${costForecast.tokens.expected.toLocaleString()})`,
        );
      }
    }
  }

  const report: PreflightReport = {
    projectName: config.projectName,
    generatedAt: new Date().toISOString(),
    ready: errors.length === 0,
    indexingSkipped: skipIndexing,
    checks,
    ...(indexMetrics ? { index: indexMetrics } : {}),
    ...(graphMetrics ? { graph: graphMetrics } : {}),
    ...(costForecast ? { cost: costForecast } : {}),
    warnings,
    errors,
  };

  if (options.writeReport !== false) {
    const reportPath = join(paths.artifactsDir, 'preflight-report.json');
    report.reportPath = reportPath;
    await writeJson(reportPath, report);
  }

  return report;
}

function formatRate(rate: number | null): string {
  if (rate === null) return 'n/a';
  return `${(rate * 100).toFixed(1)}%`;
}

function statusIcon(status: PreflightCheck['status']): string {
  switch (status) {
    case 'ok': return '✅';
    case 'warning': return '⚠️';
    case 'skipped': return '⏭️';
    case 'missing':
    case 'error': return '❌';
  }
}

/**
 * Format a {@link PreflightReport} as a concise terminal-friendly
 * Migration Readiness Report.
 */
export function formatPreflightReport(report: PreflightReport): string {
  const lines: string[] = [];
  const bar = '='.repeat(60);

  lines.push('');
  lines.push(bar);
  lines.push(
    report.ready
      ? `✅ Migration Readiness Report — ${report.projectName} (READY)`
      : `❌ Migration Readiness Report — ${report.projectName} (NOT READY)`,
  );
  lines.push(bar);

  lines.push('\nChecks:');
  for (const check of report.checks) {
    lines.push(`  ${statusIcon(check.status)} [${check.category}] ${check.name}: ${check.message}`);
  }

  if (report.index) {
    lines.push('\nKnowledge Base Index (Phase 0):');
    lines.push(`  Status:               ${report.index.status} (ok=${report.index.ok})`);
    lines.push(`  Indexed Files:        ${report.index.files.toLocaleString()}`);
    lines.push(`  Indexed Symbols:      ${report.index.symbols.toLocaleString()}`);
    lines.push(
      `  Call Resolution:      ${formatRate(report.index.callResolutionRate)} ` +
      `(${report.index.callRefsResolved}/${report.index.callRefsTotal})`,
    );
    lines.push(
      `  Type Resolution:      ${formatRate(report.index.typeResolutionRate)} ` +
      `(${report.index.typeRefsResolved}/${report.index.typeRefsTotal})`,
    );
  }

  if (report.graph) {
    lines.push('\nTask Graph & Parallelism (Phase 1):');
    lines.push(`  Tasks:                ${report.graph.taskCount.toLocaleString()}`);
    lines.push(`  Dependency Edges:     ${report.graph.dependencyEdgeCount.toLocaleString()}`);
    lines.push(
      `  Task Lines:           total=${report.graph.lines.total.toLocaleString()}, ` +
      `median=${report.graph.lines.median.toLocaleString()}, ` +
      `p95=${report.graph.lines.p95.toLocaleString()}, ` +
      `max=${report.graph.lines.max.toLocaleString()}`,
    );
    lines.push(
      `  SCCs:                 ${report.graph.sccCount} (largest=${report.graph.largestSccSize})`,
    );
    lines.push(`  Critical Path Depth:  ${report.graph.criticalPathDepth}`);
    lines.push(`  Max Parallelism:      ${report.graph.maxParallelism}`);
  }

  if (report.cost) {
    lines.push(`\nCost & Token Forecast (model: ${report.cost.model}):`);
    lines.push(
      `  Low:                  ${report.cost.tokens.low.toLocaleString()} tokens ` +
      `(${CostEstimator.formatCost(report.cost.usd.low)})`,
    );
    lines.push(
      `  Expected:             ${report.cost.tokens.expected.toLocaleString()} tokens ` +
      `(${CostEstimator.formatCost(report.cost.usd.expected)})`,
    );
    lines.push(
      `  High:                 ${report.cost.tokens.high.toLocaleString()} tokens ` +
      `(${CostEstimator.formatCost(report.cost.usd.high)})`,
    );
  }

  if (report.warnings.length > 0) {
    lines.push('\nWarnings:');
    for (const warning of report.warnings) {
      lines.push(`  ⚠️  ${warning}`);
    }
  }

  if (report.errors.length > 0) {
    lines.push('\nErrors:');
    for (const error of report.errors) {
      lines.push(`  ❌ ${error}`);
    }
  }

  if (report.reportPath) {
    lines.push(`\nReport saved to: ${report.reportPath}`);
  }

  lines.push(bar);
  lines.push('');
  return lines.join('\n');
}
