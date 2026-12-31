#!/usr/bin/env node
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import { z } from 'zod';
import {
  createBackend,
  database,
  inspectViews,
  runAvailability,
  type ConfigDocument,
  type ConfigSummary,
  type ControlPlane,
  type ControlStatus,
  type DryRunPreview,
  type MigrationBackend,
  type MigrationSpec,
  type PreflightReport,
  type PreflightSummary,
} from './backend.ts';
import { ConfigurationError, load } from './config.ts';
import { DomainError, id, type Stop } from './contracts.ts';
import {
  formatCheckpointHuman,
  formatDryRunHuman,
  formatGuidanceHuman,
  formatLiveStatusLine,
  formatPreflightHuman,
  formatSnapshotHuman,
} from './observability/cli-format.ts';
import { serve } from './observability/server.ts';

const version = z.object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))).version;
const backend = createBackend();
const cliEntrypoint = fileURLToPath(import.meta.url);

function openBrowser(url: string) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
  child.once('error', error => console.error(JSON.stringify({ error: error.message })));
  child.unref();
}

const stopSchema = z.union([
  z.enum(['init', 'plan', 'skeleton', 'final']),
  z.templateLiteral(['unit:', id]),
]);

function redactEnvMap(env: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.keys(env).sort().map(key => [key, '[redacted]']));
}

export function sanitizeSpecForDisplay(spec: MigrationSpec): Readonly<Record<string, unknown>> {
  const indexers = Object.fromEntries(
    Object.entries(spec.source.indexing.indexers).map(([lang, entry]) => [
      lang,
      { ...entry, env: redactEnvMap(entry.env) },
    ]),
  );
  return {
    ...spec,
    source: {
      ...spec.source,
      indexing: {
        ...spec.source.indexing,
        indexers,
      },
    },
    agents: {
      ...spec.agents,
      env: redactEnvMap(spec.agents.env),
    },
  };
}

function summarizeConfig(spec: MigrationSpec): ConfigSummary {
  return {
    name: spec.name,
    sourcePath: spec.source.path,
    sourceLanguages: spec.source.languages,
    targetPath: spec.target.path,
    targetLanguage: spec.target.language,
    stateDir: spec.stateDir,
    runtime: spec.agents.runtime,
    concurrency: spec.agents.concurrency,
    reviewMode: spec.checks.review,
    lintMode: spec.checks.lint,
    hasOracle: Boolean(spec.target.oracle),
    maxRepairAttempts: spec.budgets.maxRepairAttempts,
    maxReviewRounds: spec.budgets.maxReviewRounds,
    onExhausted: spec.budgets.onExhausted,
  };
}

function summarizePreflight(report: PreflightReport): PreflightSummary {
  return {
    ok: report.ok,
    node: report.node,
    gitVersion: report.git.version,
    gitInitRequired: report.git.initializationRequired,
    files: report.files,
    indexers: report.indexers,
    commands: report.commands,
    confinement: report.confinement.mechanism,
    agentRuntime: report.agent.runtime,
    agentVersion: 'version' in report.agent ? report.agent.version : undefined,
  };
}

function parseChildError(stderr: string, exitCode: number | null): string {
  const lines = stderr.trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null && 'error' in parsed && typeof parsed.error === 'string') {
        return parsed.error;
      }
    } catch {
      continue;
    }
  }
  const trimmed = stderr.trim();
  return trimmed || `Process exited with code ${exitCode ?? 'unknown'}`;
}

export function createProcessControlPlane(
  configPath: string,
  spec: MigrationSpec,
  runtimeBackend: MigrationBackend,
): ControlPlane {
  const listeners = new Set<() => void>();
  let child: ChildProcess | null = null;
  let activeAction: string | null = null;
  let lastError: string | null = null;
  let cancelRequested = false;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const currentStatus = (): ControlStatus => ({
    writable: true,
    managedActive: child !== null,
    activeAction,
    lastError,
  });

  const launchSubcommand = (label: string, args: readonly string[]): ControlStatus => {
    if (child !== null) {
      throw new DomainError('conflict', `Migration action already running: ${activeAction ?? 'active'}`);
    }
    const obs = runtimeBackend.inspect(database(spec), {
      hasOracle: Boolean(spec.target.oracle),
      reviewMode: spec.checks.review,
    });
    if (obs.invalidation().liveActive) {
      throw new DomainError('conflict', 'Another migration session is currently active');
    }
    lastError = null;
    cancelRequested = false;
    activeAction = label;
    const spawned = spawn(process.execPath, [cliEntrypoint, '--json', '-c', configPath, ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child = spawned;
    let stderr = '';
    spawned.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 32_768) stderr = stderr.slice(-32_768);
    });
    spawned.once('error', error => {
      if (child === spawned) {
        child = null;
        activeAction = null;
        lastError = error.message;
        emit();
      }
    });
    spawned.once('exit', (exitCode, sig) => {
      if (child === spawned) {
        child = null;
        activeAction = null;
        if (!cancelRequested && exitCode !== 0 && sig !== 'SIGINT') {
          lastError = parseChildError(stderr, exitCode);
        }
        emit();
      }
    });
    emit();
    return currentStatus();
  };

  return {
    configSummary: () => summarizeConfig(spec),
    configDocument: (): ConfigDocument => ({
      path: configPath,
      config: sanitizeSpecForDisplay(spec),
    }),
    status: currentStatus,
    async preflight(skipIndex?: boolean): Promise<PreflightSummary> {
      try {
        return summarizePreflight(await runtimeBackend.preflight(spec, { skipIndex }));
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    async start(options) {
      const args = ['run', ...(options.until ? ['--until', options.until] : [])];
      return launchSubcommand('run', args);
    },
    async resume(options) {
      const args = ['resume', ...(options.until ? ['--until', options.until] : [])];
      return launchSubcommand('resume', args);
    },
    async cancel() {
      if (child) {
        cancelRequested = true;
        child.kill('SIGINT');
      }
      return currentStatus();
    },
    previewRetry(target) {
      return runtimeBackend.open(spec).previewRetry(target);
    },
    async retry(target, options) {
      const args = [
        'retry',
        ...(options.until ? [`--until=${options.until}`] : []),
        ...(options.model ? [`--model=${options.model}`] : []),
        ...(options.guidance ?? []).map(line => `--guidance=${line}`),
        '--',
        target,
      ];
      return launchSubcommand(`retry ${target}`, args);
    },
    async replan(unitId, options) {
      const args = [
        'replan',
        ...(options.reason ? [`--reason=${options.reason}`] : []),
        ...(options.guidance ?? []).map(line => `--guidance=${line}`),
        '--',
        unitId,
      ];
      return launchSubcommand(`replan ${unitId}`, args);
    },
    addGuidance(input) {
      return runtimeBackend.open(spec).addGuidance(input);
    },
    setGuidanceActive(guidanceId, active) {
      return runtimeBackend.open(spec).setGuidanceActive(guidanceId, active);
    },
    exportRef(source, options) {
      return runtimeBackend.open(spec).export(source, options);
    },
    taskCode(taskId) {
      return runtimeBackend.open(spec).readTaskCode(taskId);
    },
    taskCodeFile(taskId, side, filePath) {
      return runtimeBackend.open(spec).readTaskCodeFile(taskId, side, filePath);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      listeners.clear();
      if (child) {
        cancelRequested = true;
        child.kill('SIGTERM');
        child = null;
        activeAction = null;
      }
    },
  };
}

async function spawnCompanionUi(
  configPath: string,
  port: string,
  open: boolean,
  signal: AbortSignal,
): Promise<{ readonly url: string; readonly close: () => void }> {
  signal.throwIfAborted();
  const args = [cliEntrypoint, '-c', configPath, 'ui', '--read-only', '--port', port, ...(open ? ['--open'] : [])];
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    let buffer = '';
    let stderr = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline >= 0) {
        cleanup();
        child.stdout.resume();
        child.stderr.resume();
        resolveUrl(buffer.slice(0, newline).trim());
      }
    };
    const onStderr = (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    };
    const onError = (error: Error) => {
      cleanup();
      rejectUrl(error);
    };
    const onExit = (exitCode: number | null) => {
      cleanup();
      rejectUrl(new Error(stderr.trim() || `UI server exited with code ${exitCode ?? 'unknown'}`));
    };
    const onAbort = () => {
      cleanup();
      if (!child.killed) child.kill('SIGTERM');
      rejectUrl(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    const cleanup = () => {
      child.stdout.off('data', onData);
      child.stderr.off('data', onStderr);
      child.off('error', onError);
      child.off('exit', onExit);
      signal.removeEventListener('abort', onAbort);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onStderr);
    child.once('error', onError);
    child.once('exit', onExit);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return {
    url,
    close: () => {
      if (!child.killed) child.kill('SIGTERM');
    },
  };
}

function isDryRunPreview(value: unknown): value is DryRunPreview {
  return typeof value === 'object' && value !== null && 'mode' in value && value.mode === 'Dry-run';
}

export async function main(argv: string[]): Promise<number> {
  let code = 0;
  const cli = new Command('raa')
    .description('Rewrite Almost Anything')
    .version(version)
    .exitOverride()
    .option('--json', 'output machine-readable JSON')
    .option('-c, --config <path>', 'migration configuration file', 'migration.config.json');

  const configPath = () => resolve(String(cli.opts().config));
  const config = () => load(String(cli.opts().config));
  const jsonOutput = () => Boolean(cli.opts().json) || !process.stdout.isTTY;
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

  async function controlled<T>(
    body: (signal: AbortSignal) => Promise<T>,
    formatHuman?: (result: T) => string,
  ) {
    const controller = new AbortController();
    const interrupt = (name: NodeJS.Signals) => {
      code = name === 'SIGINT' ? 130 : 143;
      controller.abort(new Error(`Cancelled by ${name}; use resume to continue`));
    };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    try {
      const result = await body(controller.signal);
      controller.signal.throwIfAborted();
      if (!jsonOutput() && formatHuman) {
        console.log(formatHuman(result));
      } else {
        print(result);
      }
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  }

  async function withLifecycleMonitor<T>(
    spec: MigrationSpec,
    opts: { readonly ui?: boolean; readonly uiPort?: string; readonly open?: boolean; readonly dryRun?: boolean },
    signal: AbortSignal,
    body: () => Promise<T>,
  ): Promise<T> {
    const companion = opts.ui && !opts.dryRun
      ? await spawnCompanionUi(configPath(), opts.uiPort ?? '0', Boolean(opts.open), signal)
      : null;
    if (companion) {
      console.error(`Dashboard: ${companion.url}`);
    }
    let timer: ReturnType<typeof setInterval> | null = null;
    let lastLine = '';
    if (!jsonOutput() && !opts.dryRun) {
      const obs = backend.inspect(database(spec), {
        hasOracle: Boolean(spec.target.oracle),
        reviewMode: spec.checks.review,
      });
      timer = setInterval(() => {
        try {
          const line = formatLiveStatusLine(obs.snapshot(), companion?.url);
          if (line !== lastLine) {
            lastLine = line;
            console.error(line);
          }
        } catch (error) {
          process.emitWarning(`Lifecycle status poll failed: ${String(error)}`, { code: 'RAA_STATUS_POLL' });
        }
      }, 1000);
    }
    try {
      return await body();
    } finally {
      if (timer !== null) clearInterval(timer);
      companion?.close();
    }
  }

  function parseStop(raw: string | undefined): Stop {
    const parsed = stopSchema.safeParse(raw ?? 'final');
    if (!parsed.success) throw new Error(`Invalid --until boundary: ${raw}`);
    return parsed.data;
  }

  cli.command('preflight')
    .description('Check source, Git, confinement, indexers, toolchain, and runtime')
    .option('--skip-index', 'skip SCIP executable check')
    .action(opts => controlled(
      signal => backend.preflight(config(), { skipIndex: Boolean(opts.skipIndex), signal }),
      report => formatPreflightHuman(summarizePreflight(report)),
    ));

  cli.command('run')
    .description('Start a fresh migration')
    .option('--until <boundary>', 'init, plan, skeleton, unit:<id>, or final', 'final')
    .option('--dry-run', 'preview without dispatching agents')
    .option('--ui', 'start the live workbench UI in a companion process')
    .option('--ui-port <port>', 'localhost HTTP port for --ui', '0')
    .option('--open', 'open the dashboard browser when --ui is enabled')
    .action(opts => controlled(
      async signal => {
        const spec = config();
        const until = parseStop(opts.until);
        if (!opts.dryRun) {
          if (runAvailability(database(spec)) === 'ready') throw new Error('Run exists; use resume');
          await backend.preflight(spec, { signal });
        }
        return withLifecycleMonitor(spec, opts, signal, () =>
          backend.open(spec).run({ until, dryRun: Boolean(opts.dryRun), signal }),
        );
      },
      result => isDryRunPreview(result) ? formatDryRunHuman(result) : formatCheckpointHuman(result, 'run'),
    ));

  cli.command('resume')
    .description('Resume a paused or interrupted migration')
    .option('--until <boundary>', 'init, plan, skeleton, unit:<id>, or final', 'final')
    .option('--dry-run', 'preview without dispatching agents')
    .option('--ui', 'start the live workbench UI in a companion process')
    .option('--ui-port <port>', 'localhost HTTP port for --ui', '0')
    .option('--open', 'open the dashboard browser when --ui is enabled')
    .action(opts => controlled(
      signal => {
        const spec = config();
        return withLifecycleMonitor(spec, opts, signal, () =>
          backend.open(spec).resume({ until: parseStop(opts.until), dryRun: Boolean(opts.dryRun), signal }),
        );
      },
      result => isDryRunPreview(result) ? formatDryRunHuman(result) : formatCheckpointHuman(result, 'resume'),
    ));

  cli.command('undo <target>')
    .description('Selectively undo a task or unit and its dependents while preserving unrelated sibling work')
    .action(target => controlled(signal => backend.open(config()).undo(target, signal)));

  cli.command('rewind <checkpoint>')
    .description('Rewind migration head to a named checkpoint (init, plan, skeleton, unit:<id>)')
    .action(checkpoint => controlled(signal => backend.open(config()).rewind(checkpoint, signal)));

  cli.command('retry <target>')
    .description('Undo target if committed, optionally record guidance, and re-run')
    .option('--until <boundary>', 'init, plan, skeleton, unit:<id>, or final', 'final')
    .option('--model <name>', 'override model for this retry session')
    .option('--guidance <text>', 'persist guidance on the target (repeatable)', (text: string, list: string[]) => [...list, text], [])
    .option('--dry-run', 'preview without executing')
    .option('--ui', 'start the live workbench UI in a companion process')
    .option('--ui-port <port>', 'localhost HTTP port for --ui', '0')
    .option('--open', 'open the dashboard browser when --ui is enabled')
    .action((target, opts) => controlled(
      signal => {
        const spec = config();
        return withLifecycleMonitor(spec, opts, signal, () =>
          backend.open(spec).retry(target, {
            until: parseStop(opts.until),
            model: opts.model,
            guidance: opts.guidance,
            dryRun: Boolean(opts.dryRun),
            signal,
          }),
        );
      },
      result => isDryRunPreview(result) ? formatDryRunHuman(result) : formatCheckpointHuman(result, `retry ${target}`),
    ));

  cli.command('replan <unitId>')
    .description('Ask planner to revise an unfinished unit in the database')
    .option('--reason <text>', 'reason for replanning')
    .option('--guidance <text>', 'add unit guidance before replanning (repeatable)', (text: string, list: string[]) => [...list, text], [])
    .action((unitId, opts) => controlled(signal =>
      backend.open(config()).replan(unitId, { reason: opts.reason, guidance: opts.guidance, signal }),
    ));

  const guidanceCmd = cli.command('guidance').description('Manage persistent scoped guidance in SQLite');
  guidanceCmd.command('add <text>')
    .description('Add a persistent guidance entry')
    .option('--unit <id>', 'scope guidance to a unit')
    .option('--task <id>', 'scope guidance to a task')
    .action((text, opts) => controlled(() => {
      if (opts.unit && opts.task) throw new Error('Specify either --unit or --task, not both');
      const scope = opts.task ? 'task' as const : opts.unit ? 'unit' as const : 'global' as const;
      const targetId = opts.task ?? opts.unit ?? null;
      return backend.open(config()).addGuidance({ scope, targetId, body: text });
    }));
  guidanceCmd.command('list')
    .description('List stored guidance entries')
    .option('--active', 'show only active guidance')
    .action(opts => {
      const records = backend.open(config()).listGuidance(Boolean(opts.active));
      if (!jsonOutput()) console.log(formatGuidanceHuman(records));
      else print(records);
    });
  guidanceCmd.command('disable <id>')
    .description('Disable a guidance entry without deleting it')
    .action(rawId => controlled(() => backend.open(config()).setGuidanceActive(z.coerce.number().int().positive().parse(rawId), false)));
  guidanceCmd.command('enable <id>')
    .description('Re-enable a disabled guidance entry')
    .action(rawId => controlled(() => backend.open(config()).setGuidanceActive(z.coerce.number().int().positive().parse(rawId), true)));

  cli.command('export [source]')
    .description('Export head, a checkpoint name, or unit:<id> to a Git ref')
    .requiredOption('--ref <ref>', 'full destination ref under refs/heads/ or refs/tags/')
    .option('--expect <oid>', 'expected current destination commit OID')
    .action((source, opts) => controlled(
      signal => backend.open(config()).export(source ?? 'head', { ref: opts.ref, expected: opts.expect, signal }),
      record => formatCheckpointHuman(record, `export to ${opts.ref}`),
    ));

  cli.command('inspect [view] [id]')
    .alias('status')
    .description('Inspect run snapshot, views, or a single attempt')
    .option('--view <view>', inspectViews.join(', '))
    .action((view, item, opts) => {
      const spec = config();
      const observations = backend.inspect(database(spec), {
        hasOracle: Boolean(spec.target.oracle),
        reviewMode: spec.checks.review,
      });
      const selected = opts.view ?? view;
      if (selected === undefined) {
        const snap = observations.snapshot();
        if (!jsonOutput()) console.log(formatSnapshotHuman(snap));
        else print(snap);
        return;
      }
      if (selected === 'attempt') {
        const attemptId = z.coerce.number().int().positive().parse(item);
        const found = observations.attempt(attemptId);
        if (!found) throw new Error(`Unknown attempt: ${attemptId}`);
        print(found);
        return;
      }
      const parsed = z.enum(inspectViews).safeParse(selected);
      if (!parsed.success) throw new Error(`Invalid inspection view: ${selected}`);
      print(observations.inspect(parsed.data));
    });

  cli.command('report')
    .description('Render run summary as Markdown or JSON')
    .option('--json', 'output JSON report')
    .action(opts => {
      const observations = backend.inspect(database(config()));
      if (opts.json || cli.opts().json) {
        print(observations.report('json'));
      } else {
        console.log(observations.report('markdown'));
      }
    });

  cli.command('ui')
    .alias('visualize')
    .description('Launch the live RAA workbench UI and control plane')
    .option('--port <port>', 'localhost HTTP port', '0')
    .option('--open', 'open dashboard in the default browser')
    .option('--read-only', 'serve the dashboard without control-plane mutations')
    .action(async opts => {
      const resolvedConfigPath = configPath();
      const spec = config();
      const control = opts.readOnly ? undefined : createProcessControlPlane(resolvedConfigPath, spec, backend);
      const server = await serve(
        database(spec),
        z.coerce.number().int().min(0).max(65535).parse(opts.port),
        {
          entryPoints: spec.source.entryPoints,
          hasOracle: Boolean(spec.target.oracle),
          reviewMode: spec.checks.review,
          control,
          configSummary: summarizeConfig(spec),
          configDocument: { path: resolvedConfigPath, config: sanitizeSpecForDisplay(spec) },
        },
      );
      const address = server.address();
      if (address && typeof address === 'object') {
        const url = `http://127.0.0.1:${address.port}`;
        console.log(url);
        if (opts.open) openBrowser(url);
      }
      await new Promise<void>(resolveShutdown => {
        const shutdown = () => {
          process.off('SIGINT', shutdown);
          process.off('SIGTERM', shutdown);
          server.close(() => resolveShutdown());
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
      });
    });

  try {
    await cli.parseAsync(argv, { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    const message = error instanceof Error ? error.message : String(error);
    const detail = error instanceof ConfigurationError ? { code: error.code, issues: error.issues } : {};
    if (!jsonOutput()) {
      console.error(`✗ ${message}`);
    } else {
      console.error(JSON.stringify({ ...detail, error: message }));
    }
    if (!code) code = 1;
  }
  return code;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
