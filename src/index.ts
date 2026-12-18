#!/usr/bin/env node
/**
 * AAMF CLI entry point.
 *
 * Exposes the 7 commands (`preflight`, `run`, `resume`, `retry`, `adopt`,
 * `inspect`, `visualize`) through an exported, testable `createCli()` factory.
 *
 * @module index
 */

import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { Command } from 'commander';
import type { WideUnitModeThresholds } from './analysis/index.js';
import type { LogLevel } from './logging/events.js';
import { Logger } from './logging/logger.js';
import {
  DEFAULT_VISUALIZER_HOST,
  DEFAULT_VISUALIZER_PORT,
  MigrationVisualizerServer,
  createWaitingSnapshot,
  formatInspectCost,
  loadSnapshotFromPlanFile,
  loadSnapshotFromStateDir,
  openVisualizerInBrowser,
  type MigrationVisualizerServerOptions,
  type VisualizerServerAddress,
} from './observability/index.js';
import { exportRecordedVisualization } from './observability/visualizer-export.js';
import {
  AamfRuntime,
  parseStopBoundary,
  runPreflight as defaultRunPreflight,
  type AamfRuntimeOptions,
  type AdoptOptions,
  type AdoptResult,
  type ExportOperationResult,
  type ExportOptions,
  type InspectResult,
  type InspectView,
  type OverviewInspectResult,
  type PreflightOptions,
  type PreflightReport,
  type ResumeOptions,
  type RetryOptions,
  type RetryResult,
  type RunOptions,
  type RuntimeRunResult,
  type StopBoundary,
} from './pipeline/index.js';
import {
  loadMigrationSpec,
  type MigrationSpec,
  type ObligationRecord,
  type SafePointRecord,
} from './spec/index.js';
import { atomicWrite, ensureDir } from './util/fs.js';
import type { CostSummary, FailureSummary, TaskRow, UnitRow } from './workspace/index.js';

export const VALID_INSPECT_VIEWS: readonly InspectView[] = Object.freeze([
  'overview',
  'safe-points',
  'units',
  'tasks',
  'obligations',
  'cost',
  'failures',
]);

export const VALID_LOG_LEVELS: readonly LogLevel[] = Object.freeze([
  'debug',
  'info',
  'warn',
  'error',
]);

export interface InspectResultByView {
  overview: OverviewInspectResult;
  'safe-points': SafePointRecord[];
  units: UnitRow[];
  tasks: TaskRow[];
  obligations: ObligationRecord[];
  cost: CostSummary;
  failures: FailureSummary;
}

export interface CliRuntimeHandle {
  readonly run: (opts?: RunOptions) => Promise<RuntimeRunResult>;
  readonly resume: (opts?: ResumeOptions) => Promise<RuntimeRunResult>;
  readonly retry: (targetId: string, opts?: RetryOptions) => Promise<RetryResult>;
  readonly adopt: (refOrPatch: string, opts?: AdoptOptions) => Promise<AdoptResult>;
  readonly export: (source: string, opts: ExportOptions) => Promise<ExportOperationResult>;
  readonly inspect: (view: InspectView) => Promise<InspectResult>;
}

export interface CliVisualizerHandle {
  readonly start: () => Promise<VisualizerServerAddress>;
  readonly close: () => Promise<void>;
}

export interface CliDependencies {
  readonly loadSpec?: (configPath: string) => Promise<MigrationSpec>;
  readonly runPreflight?: (
    spec: MigrationSpec,
    options?: PreflightOptions,
  ) => Promise<PreflightReport>;
  readonly createRuntime?: (
    spec: MigrationSpec,
    options?: AamfRuntimeOptions,
  ) => CliRuntimeHandle;
  readonly createVisualizer?: (
    options: MigrationVisualizerServerOptions,
  ) => CliVisualizerHandle;
  readonly openBrowser?: (url: string) => boolean;
  readonly waitForShutdown?: () => Promise<void>;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly exit?: (code: number) => void;
}

export function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid port "${raw}". Expected an integer between 0 and 65535.`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port "${raw}". Expected an integer between 0 and 65535.`);
  }
  return port;
}

export function parseLogLevel(raw: string): LogLevel {
  if ((VALID_LOG_LEVELS as readonly string[]).includes(raw)) {
    return raw as LogLevel;
  }
  throw new Error(
    `Invalid log level "${raw}". Expected one of: ${VALID_LOG_LEVELS.join(', ')}`,
  );
}

export function parseInspectView(raw?: string): InspectView {
  const view = raw ?? 'overview';
  if ((VALID_INSPECT_VIEWS as readonly string[]).includes(view)) {
    return view as InspectView;
  }
  throw new Error(
    `Invalid inspect view "${view}". Expected one of: ${VALID_INSPECT_VIEWS.join(', ')}`,
  );
}

export function formatPreflightReport(report: PreflightReport): string {
  const lines: string[] = [
    report.ok ? chalk.green(`PASS: ${report.summary}`) : chalk.red(`FAIL: ${report.summary}`),
  ];
  for (const check of report.checks) {
    const badge = check.ok
      ? check.severity === 'warning'
        ? chalk.yellow('WARN')
        : chalk.green('OK  ')
      : chalk.red('FAIL');
    lines.push(`  [${badge}] ${check.name}: ${check.message}`);
  }
  return lines.join('\n');
}

export function formatRunResult(result: RuntimeRunResult): string {
  if (result.status === 'dry-run') {
    const lines = [chalk.cyan(`Dry-run completed for run ${result.runId}`)];
    if (result.preflight) {
      lines.push(formatPreflightReport(result.preflight));
    }
    return lines.join('\n');
  }
  const header = result.status === 'stopped'
    ? chalk.yellow(
        `Migration run ${result.runId} stopped${result.stoppedAt ? ` at --until ${result.stoppedAt}` : ''} (generation ${result.generation}).`,
      )
    : chalk.green(`Migration run ${result.runId} completed (generation ${result.generation}).`);
  const lines = [header];
  if (result.stage3) {
    lines.push(
      `  Tasks integrated: ${result.stage3.integratedTasks.length}, Units certified: ${result.stage3.certifiedUnits.length}`,
    );
  }
  if (result.stage4) {
    lines.push(`  Oracle safe point: ${result.stage4.oracleCommit.slice(0, 12)}`);
  }
  if (result.stage5) {
    lines.push(`  Assurance level: ${result.stage5.assuranceLevel}`);
    lines.push(`  Report: ${result.stage5.reportMarkdownPath}`);
  }
  return lines.join('\n');
}

export function formatRetryResult(result: RetryResult): string {
  if (result.status === 'requires-rewind') {
    return [
      chalk.yellow(`Surgical retry for "${result.targetId}" requires rewind: ${result.reason}`),
      `  Invalidated tasks: ${result.invalidatedTaskIds.join(', ') || 'none'}`,
      `  Invalidated units: ${result.invalidatedUnitIds.join(', ') || 'none'}`,
      `  Recommended command: aamf resume --from-safe-point ${result.nearestSafePoint} -c <config>`,
    ].join('\n');
  }
  return [
    chalk.green(`Surgical retry for "${result.targetId}" completed (generation ${result.generation}).`),
    `  Commit: ${result.commitOid.slice(0, 12)}`,
    `  Invalidated tasks: ${result.invalidatedTaskIds.join(', ') || 'none'}`,
    `  Preserved tasks: ${result.preservedTaskIds.join(', ') || 'none'}`,
  ].join('\n');
}

export function formatExportResult(result: ExportOperationResult): string {
  const summary = result.changed
    ? chalk.green(`Exported ${result.source} to ${result.ref}.`)
    : chalk.yellow(`${result.ref} already points at ${result.source}.`);
  return [
    summary,
    `  Commit: ${result.commitOid}`,
    ...(result.previous && result.changed ? [`  Previous: ${result.previous}`] : []),
  ].join('\n');
}

export function formatAdoptResult(result: AdoptResult): string {
  const totalFiles =
    result.authoredDelta.added.length
    + result.authoredDelta.modified.length
    + result.authoredDelta.deleted.length;
  return [
    chalk.green(`Adopted changes at safe point "${result.safePoint.name}".`),
    `  Commit: ${result.commitOid.slice(0, 12)}`,
    `  Files changed: ${totalFiles} (+${result.authoredDelta.added.length} ~${result.authoredDelta.modified.length} -${result.authoredDelta.deleted.length})`,
    `  Gates passed: ${result.gateResults.length}`,
  ].join('\n');
}

const inspectFormatters: { [V in InspectView]: (result: InspectResultByView[V]) => string } = {
  overview: (ov) => [
    `Run ID: ${ov.meta?.runId ?? 'unknown'}`,
    `Status: ${ov.liveness === 'unknown' ? 'started; no terminal record; liveness unknown' : ov.meta?.status ?? 'unknown'} (generation ${ov.meta?.generation ?? 0})`,
    `Recorded integration tip: ${ov.integrationTip ?? 'none'}`,
    `Safe points: ${ov.safePointsCount}`,
    `Units: ${ov.certifiedUnitsCount}/${ov.unitsCount} certified`,
    `Tasks: ${ov.integratedTasksCount}/${ov.tasksCount} integrated`,
    `Obligations: ${ov.obligationsOpen} open, ${ov.obligationsUnverified} unverified`,
    `Estimated cost: $${ov.costUsd.toFixed(4)}`,
  ].join('\n'),
  'safe-points': (sps) => sps.length === 0
    ? 'No safe points recorded.'
    : sps.map((sp) => `${sp.name} [${sp.kind}] gen=${sp.generation} commit=${sp.commitOid.slice(0, 12)}`).join('\n'),
  units: (units) => units.length === 0
    ? 'No compilation units recorded.'
    : units.map((u) => `${u.unitId} (${u.targetPath}) status=${u.status} cert=${u.certCommit ? u.certCommit.slice(0, 12) : 'none'}`).join('\n'),
  tasks: (tasks) => tasks.length === 0
    ? 'No tasks recorded.'
    : tasks.map((t) => `${t.taskId} [unit=${t.unitId}] status=${t.status} commit=${t.integratedCommit ? t.integratedCommit.slice(0, 12) : 'none'}`).join('\n'),
  obligations: (obligations) => obligations.length === 0
    ? 'No obligations recorded.'
    : obligations.map((o) => `${o.id} [${o.kind}] status=${o.status} subject=${o.subject}`).join('\n'),
  cost: formatInspectCost,
  failures: (failures) => [
    `Failed tasks: ${failures.failedTasks.length}`,
    `Failed attempts: ${failures.failedAttempts.length}`,
    `Failed gates: ${failures.failedGates.length}`,
    `Failed invocations: ${failures.failedInvocations.length}`,
    `Unsettled invocations: ${failures.unsettledInvocations.length}`,
  ].join('\n'),
};

export function formatInspectResult<V extends InspectView>(view: V, result: InspectResultByView[NoInfer<V>]): string {
  return inspectFormatters[view](result);
}

function buildLogger(spec: MigrationSpec, level: LogLevel, silentConsole = false): Logger {
  return new Logger({
    logDir: join(resolve(spec.pipeline.stateDir), 'logs'),
    level,
    console: !silentConsole,
  });
}

export function waitForProcessSignal(): Promise<void> {
  return new Promise<void>((resolvePromise) => {
    const onSignal = (): void => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      resolvePromise();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  });
}

export function createCli(deps: CliDependencies = {}): Command {
  const loadSpec = deps.loadSpec ?? loadMigrationSpec;
  const runPreflight = deps.runPreflight ?? defaultRunPreflight;
  const createRuntime =
    deps.createRuntime ?? ((spec, options) => new AamfRuntime(spec, options));
  const createVisualizer =
    deps.createVisualizer ?? ((options) => new MigrationVisualizerServer(options));
  const openBrowser = deps.openBrowser ?? openVisualizerInBrowser;
  const waitForShutdown = deps.waitForShutdown ?? waitForProcessSignal;
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const exit = deps.exit ?? ((code: number) => {
    process.exitCode = code;
  });

  async function runAction(action: () => Promise<number | void>): Promise<void> {
    try {
      const code = await action();
      if (typeof code === 'number' && code !== 0) {
        exit(code);
      }
    } catch (err) {
      stderr(chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`));
      exit(1);
    }
  }

  const program = new Command()
    .name('aamf')
    .description('Autonomous Agent Migration Framework (AAMF)')
    .version('0.1.0');

  program
    .command('preflight')
    .description('Run deterministic $0 pre-flight readiness checks')
    .requiredOption('-c, --config <path>', 'Path to migration.config.json')
    .option('--json', 'Output structured preflight report as JSON')
    .option('--skip-index', 'Skip SCIP indexer binary check')
    .option('--log-level <level>', 'Log level (debug|info|warn|error)', 'warn')
    .action((opts: { config: string; json?: boolean; skipIndex?: boolean; logLevel: string }) =>
      runAction(async () => {
        parseLogLevel(opts.logLevel);
        const spec = await loadSpec(opts.config);
        const report = await runPreflight(spec, { skipIndex: Boolean(opts.skipIndex) });
        if (opts.json) {
          stdout(JSON.stringify(report, null, 2));
        } else {
          stdout(formatPreflightReport(report));
        }
        return report.ok ? 0 : 1;
      }));

  program
    .command('run')
    .description('Execute a migration run through the 6-stage pipeline')
    .requiredOption('-c, --config <path>', 'Path to migration.config.json')
    .option('--until <boundary>', 'Stop cleanly at plan|skeleton|unit:<id>|oracle|verified|final')
    .option('--dry-run', 'Validate config and run $0 preflight preview only')
    .option('--log-level <level>', 'Log level (debug|info|warn|error)', 'info')
    .action((opts: {
      config: string;
      until?: string;
      dryRun?: boolean;
      logLevel: string;
    }) =>
      runAction(async () => {
        const level = parseLogLevel(opts.logLevel);
        if (opts.until !== undefined) {
          parseStopBoundary(opts.until as StopBoundary);
        }
        const spec = await loadSpec(opts.config);
        const runtime = createRuntime(spec, { logger: buildLogger(spec, level) });
        const result = await runtime.run({
          until: opts.until as StopBoundary | undefined,
          dryRun: Boolean(opts.dryRun),
        });
        stdout(formatRunResult(result));
        if (result.status === 'dry-run' && result.preflight && !result.preflight.ok) {
          return 1;
        }
        return 0;
      }));

  program
    .command('resume')
    .description('Resume an interrupted run or rewind cleanly to a named safe point')
    .requiredOption('-c, --config <path>', 'Path to migration.config.json')
    .option('--from-safe-point <name>', 'Rewind to a named safe point (e.g. init|plan|skeleton|cut-N|oracle|verified)')
    .option('--until <boundary>', 'Stop cleanly at plan|skeleton|unit:<id>|oracle|verified|final')
    .option('--log-level <level>', 'Log level (debug|info|warn|error)', 'info')
    .action((opts: {
      config: string;
      fromSafePoint?: string;
      until?: string;
      logLevel: string;
    }) =>
      runAction(async () => {
        const level = parseLogLevel(opts.logLevel);
        if (opts.until !== undefined) {
          parseStopBoundary(opts.until as StopBoundary);
        }
        const spec = await loadSpec(opts.config);
        const runtime = createRuntime(spec, { logger: buildLogger(spec, level) });
        const result = await runtime.resume({
          fromSafePoint: opts.fromSafePoint,
          until: opts.until as StopBoundary | undefined,
        });
        stdout(formatRunResult(result));
        return 0;
      }));

  program
    .command('retry')
    .description('Surgically retry a specific task or compilation unit with transitive invalidation')
    .argument('<target-id>', 'Task ID or compilation unit ID to retry')
    .requiredOption('-c, --config <path>', 'Path to migration.config.json')
    .option('--guidance <text>', 'Targeted guidance injected into the retry prompt')
    .option('--model <model>', 'Override implementer model for this retry')
    .option('--log-level <level>', 'Log level (debug|info|warn|error)', 'info')
    .action((targetId: string, opts: { config: string; guidance?: string; model?: string; logLevel: string }) =>
      runAction(async () => {
        const level = parseLogLevel(opts.logLevel);
        const spec = await loadSpec(opts.config);
        const runtime = createRuntime(spec, { logger: buildLogger(spec, level) });
        const result = await runtime.retry(targetId, {
          guidance: opts.guidance,
          model: opts.model,
        });
        stdout(formatRetryResult(result));
        return result.status === 'completed' ? 0 : 1;
      }));

  program
    .command('adopt')
    .description('Verify and adopt an explicit operator commit ref or unified patch into integration')
    .argument('<ref-or-patch>', 'Git commit ref, patch file path, or unified diff')
    .requiredOption('-c, --config <path>', 'Path to migration.config.json')
    .option('--message <msg>', 'Commit subject for the adopted promotion')
    .option('--log-level <level>', 'Log level (debug|info|warn|error)', 'info')
    .action((refOrPatch: string, opts: { config: string; message?: string; logLevel: string }) =>
      runAction(async () => {
        const level = parseLogLevel(opts.logLevel);
        const spec = await loadSpec(opts.config);
        const runtime = createRuntime(spec, { logger: buildLogger(spec, level) });
        const result = await runtime.adopt(refOrPatch, { message: opts.message });
        stdout(formatAdoptResult(result));
        return 0;
      }));

  program
    .command('export')
    .description('Point an operator Git ref at a recorded checkpoint without changing run state')
    .argument('[source]', 'Checkpoint: head | safe:<name> | unit:<id> | unit:<id>@v<N>', 'head')
    .requiredOption('-c, --config <path>', 'Path to migration.config.json')
    .requiredOption('--ref <ref>', 'Destination ref (for example refs/heads/migrated)')
    .option('--expect <oid>', 'Expected current value of the destination ref (compare-and-swap)')
    .action((source: string, opts: { config: string; ref: string; expect?: string }) =>
      runAction(async () => {
        const spec = await loadSpec(opts.config);
        const runtime = createRuntime(spec, { logger: buildLogger(spec, 'error', true) });
        const result = await runtime.export(source, { ref: opts.ref, ...(opts.expect ? { expectedOld: opts.expect } : {}) });
        stdout(formatExportResult(result));
        return 0;
      }));

  program
    .command('inspect')
    .description('Read-only inspection of the run ledger and Git integration state')
    .argument('[view]', 'View: overview|safe-points|units|tasks|obligations|cost|failures', 'overview')
    .requiredOption('-c, --config <path>', 'Path to migration.config.json')
    .option('--json', 'Output raw structured JSON')
    .action((rawView: string | undefined, opts: { config: string; json?: boolean }) =>
      runAction(async () => {
        const view = parseInspectView(rawView);
        const spec = await loadSpec(opts.config);
        const runtime = createRuntime(spec, { logger: buildLogger(spec, 'error', true) });
        const result = await runtime.inspect(view);
        if (opts.json) {
          stdout(JSON.stringify(result, null, 2));
        } else {
          stdout(formatInspectResult(view, result));
        }
        return 0;
      }));

  program
    .command('visualize')
    .description('Watch a live or historical migration dashboard, preview a plan, or export static HTML')
    .option('-c, --config <path>', 'Path to migration.config.json')
    .option('--plan <path>', 'Path to a frozen-plan.json or architecture-proposal.json to preview before running')
    .option('-p, --port <port>', 'Port for the live visualization server', String(DEFAULT_VISUALIZER_PORT))
    .option('--host <host>', 'Bind host for the live visualization server', DEFAULT_VISUALIZER_HOST)
    .option('--open', 'Open the live visualizer URL in the default browser')
    .option('-o, --output <path>', 'Export a self-contained static HTML snapshot and exit')
    .action((opts: {
      config?: string;
      plan?: string;
      port: string;
      host: string;
      open?: boolean;
      output?: string;
    }) =>
      runAction(async () => {
        if (!opts.config && !opts.plan) {
          throw new Error('Provide either -c/--config <path> or --plan <path>.');
        }
        const spec = opts.config ? await loadSpec(opts.config) : undefined;
        const projectName = spec?.projectName ?? 'migration-plan';
        const stateDir = spec ? resolve(spec.pipeline.stateDir) : undefined;
        const planPath = opts.plan ? resolve(opts.plan) : undefined;
        const wideUnitThresholds = spec?.pipeline.wideUnit;
        // The observability plan loader accepts optional thresholds; older implementations may ignore them.
        const loadPlanSnapshot: (
          path: string,
          name?: string,
          thresholds?: WideUnitModeThresholds,
        ) => ReturnType<typeof loadSnapshotFromPlanFile> = loadSnapshotFromPlanFile;

        if (opts.output) {
          const outPath = resolve(opts.output);
          const loaded = planPath
            ? (wideUnitThresholds
                ? await loadPlanSnapshot(planPath, projectName, wideUnitThresholds)
                : await loadSnapshotFromPlanFile(planPath, projectName))
            : (stateDir
                ? await loadSnapshotFromStateDir(stateDir, projectName, {
                    ...(spec ? { maxConvergenceRounds: spec.verification.maxConvergenceRounds } : {}),
                    ...(wideUnitThresholds ? { wideUnitThresholds } : {}),
                  })
                : undefined)
              ?? createWaitingSnapshot(projectName);
          const snapshot = loaded.revision !== undefined ? loaded : {
            ...loaded,
            ...(spec && loaded.maxWorkers === undefined ? { maxWorkers: spec.agents.concurrency } : {}),
            ...(wideUnitThresholds ? { wideUnitThresholds } : {}),
          };
          await ensureDir(dirname(outPath));
          await atomicWrite(outPath, await exportRecordedVisualization(snapshot, planPath ? undefined : stateDir));
          stdout(chalk.green(`Exported migration visualization to ${outPath}`));
          return 0;
        }
        const port = parsePort(opts.port);
        const server = createVisualizer({
          ...(stateDir !== undefined ? { stateDir } : {}),
          ...(planPath !== undefined ? { planPath } : {}),
          projectName,
          ...(spec
            ? {
                maxWorkers: spec.agents.concurrency,
                maxConvergenceRounds: spec.verification.maxConvergenceRounds,
              }
            : {}),
          ...(wideUnitThresholds ? { wideUnitThresholds } : {}),
          host: opts.host,
          port,
        });
        const addr = await server.start();
        const sourceLabel = planPath ? `plan ${planPath}` : `watching ${stateDir}`;
        stdout(chalk.cyan(`Migration visualizer live at ${addr.url} (${sourceLabel})`));
        stdout(chalk.dim('Press Ctrl+C to stop.'));
        if (opts.open) {
          openBrowser(addr.url);
        }
        try {
          await waitForShutdown();
        } finally {
          await server.close();
        }
        return 0;
      }));

  return program;
}

export function isMainModule(
  metaUrl = import.meta.url,
  argvEntry = process.argv[1],
): boolean {
  if (!argvEntry) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(resolve(argvEntry));
  } catch {
    return fileURLToPath(metaUrl) === resolve(argvEntry);
  }
}

/* v8 ignore start */
if (isMainModule()) {
  void createCli().parseAsync(process.argv);
}
/* v8 ignore stop */


