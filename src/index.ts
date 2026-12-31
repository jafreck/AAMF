#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import { z } from 'zod';
import {
  createBackend,
  database,
  inspectViews,
  runAvailability,
  type DryRunPreview,
  type MigrationSpec,
} from './backend.ts';
import { ConfigurationError, load, oracleConfinementSchema } from './config.ts';
import { stopSchema, type Stop } from './contracts.ts';
import {
  formatAttemptHuman,
  formatCheckpointHuman,
  formatConfigErrorHuman,
  formatDryRunHuman,
  formatGuidanceChangeHuman,
  formatGuidanceHuman,
  formatInspectViewHuman,
  formatLiveSummaryLine,
  formatPreflightHuman,
  formatReplanHuman,
  formatRewindHuman,
  formatSnapshotHuman,
  formatUndoHuman,
  formatUndoPreviewHuman,
} from './observability/cli-format.ts';
import {
  createProcessControlPlane,
  createTaskCodeReader,
  sanitizeSpecForDisplay,
  summarizeConfig,
  summarizePreflight,
} from './observability/control.ts';
import { serve } from './observability/server.ts';

const version = z.object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))).version;
const backend = createBackend();
const cliEntrypoint = fileURLToPath(import.meta.url);

const portSchema = z.coerce.number().int().min(0).max(65535);
const positiveIntSchema = z.coerce.number().int().positive();

function openBrowser(url: string) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
  child.once('error', error => console.error(JSON.stringify({ error: error.message })));
  child.unref();
}

function isDryRunPreview(value: unknown): value is DryRunPreview {
  return typeof value === 'object' && value !== null && 'mode' in value && value.mode === 'Dry-run';
}

function parseStop(raw: string | undefined): Stop {
  const parsed = stopSchema.safeParse(raw ?? 'final');
  if (!parsed.success) throw new Error(`Invalid --until boundary: ${raw}`);
  return parsed.data;
}

function withRunOptions(command: Command): Command {
  return command
    .option('--until <boundary>', 'init, oracle, plan, skeleton, unit:<id>, or final', 'final')
    .option('--dry-run', 'preview without dispatching agents')
    .option('--ui', 'serve the live workbench UI during execution')
    .option('--ui-port <port>', 'localhost HTTP port for --ui', '0')
    .option('--open', 'open the dashboard browser when --ui is enabled');
}

function resolveExportRef(opts: { readonly ref?: string; readonly tag?: string }): string {
  if (opts.ref !== undefined && opts.tag !== undefined) {
    throw new Error('Specify either --ref or --tag, not both');
  }
  if (opts.tag !== undefined) {
    const name = opts.tag.trim();
    if (!name) throw new Error('Tag name cannot be empty');
    if (name.startsWith('refs/')) {
      if (!/^refs\/tags\/.+/.test(name)) throw new Error(`Invalid tag name: ${name}`);
      return name;
    }
    return `refs/tags/${name}`;
  }
  if (opts.ref !== undefined) {
    const ref = opts.ref.trim();
    if (!ref) throw new Error('Ref name cannot be empty');
    if (ref.startsWith('refs/')) {
      if (!/^refs\/(heads|tags)\/.+/.test(ref)) throw new Error(`Invalid ref name: ${ref}`);
      return ref;
    }
    return `refs/heads/${ref}`;
  }
  throw new Error('Specify either --ref or --tag');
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
  const emit = <T>(value: T, formatHuman: (result: T) => string) => {
    if (!jsonOutput()) console.log(formatHuman(value));
    else print(value);
  };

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
      if (formatHuman) emit(result, formatHuman);
      else print(result);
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
    let uiServer: Server | null = null;
    let uiUrl: string | undefined;
    let timer: ReturnType<typeof setInterval> | null = null;
    try {
      if (opts.ui && !opts.dryRun) {
        signal.throwIfAborted();
        const resolvedConfigPath = configPath();
        uiServer = await serve(database(spec), portSchema.parse(opts.uiPort ?? '0'), {
          entryPoints: spec.source.entryPoints,
          hasOracle: Boolean(spec.target.oracle),
          reviewMode: spec.checks.review,
          control: undefined,
          codeReader: createTaskCodeReader(spec, backend),
          configSummary: summarizeConfig(spec),
          configDocument: { path: resolvedConfigPath, config: sanitizeSpecForDisplay(spec) },
        });
        const address = uiServer.address();
        if (address && typeof address === 'object') {
          uiUrl = `http://127.0.0.1:${address.port}`;
          console.error(`Dashboard: ${uiUrl}`);
          if (opts.open) openBrowser(uiUrl);
        }
      }

      let lastLine = '';
      if (!jsonOutput() && !opts.dryRun) {
        const obs = backend.inspect(database(spec), {
          hasOracle: Boolean(spec.target.oracle),
          reviewMode: spec.checks.review,
        });
        timer = setInterval(() => {
          try {
            const line = formatLiveSummaryLine(obs.summary(), uiUrl);
            if (line !== lastLine) {
              lastLine = line;
              console.error(line);
            }
          } catch (error) {
            process.emitWarning(`Lifecycle status poll failed: ${String(error)}`, { code: 'RAA_STATUS_POLL' });
          }
        }, 1000);
      }

      return await body();
    } finally {
      if (timer !== null) clearInterval(timer);
      if (uiServer) {
        const server = uiServer;
        await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      }
    }
  }

  cli.command('preflight')
    .description('Check source, Git, confinement, indexers, toolchain, and runtime')
    .option('--skip-index', 'skip SCIP executable check')
    .action(opts => controlled(
      signal => backend.preflight(config(), { skipIndex: Boolean(opts.skipIndex), signal }),
      report => formatPreflightHuman(summarizePreflight(report)),
    ));

  withRunOptions(cli.command('run').description('Start a fresh migration'))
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

  withRunOptions(cli.command('resume').description('Resume a paused or interrupted migration'))
    .action(opts => controlled(
      signal => {
        const spec = config();
        const until = parseStop(opts.until);
        return withLifecycleMonitor(spec, opts, signal, () =>
          backend.open(spec).resume({ until, dryRun: Boolean(opts.dryRun), signal }),
        );
      },
      result => isDryRunPreview(result) ? formatDryRunHuman(result) : formatCheckpointHuman(result, 'resume'),
    ));

  cli.command('undo <target>')
    .description('Selectively undo a task or unit and its dependents while preserving unrelated sibling work')
    .option('--dry-run', 'preview invalidated and preserved units/tasks without modifying state')
    .action((target, opts) => {
      if (opts.dryRun) {
        emit(backend.open(config()).previewUndo(target), formatUndoPreviewHuman);
        return;
      }
      return controlled(
        signal => backend.open(config()).undo(target, signal),
        formatUndoHuman,
      );
    });

  cli.command('rewind <checkpoint>')
    .description('Rewind migration head to a named checkpoint (init, oracle, plan, skeleton, unit:<id>)')
    .action(checkpoint => controlled(
      signal => backend.open(config()).rewind(checkpoint, signal),
      formatRewindHuman,
    ));

  withRunOptions(cli.command('retry <target>').description('Undo target if committed, optionally record guidance, and re-run'))
    .option('--model <name>', 'override model for this retry session')
    .option('--guidance <text>', 'persist guidance on the target (repeatable)', (text: string, list: string[]) => [...list, text], [])
    .action((target, opts) => controlled(
      signal => {
        const spec = config();
        const until = parseStop(opts.until);
        return withLifecycleMonitor(spec, opts, signal, () =>
          backend.open(spec).retry(target, {
            until,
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
    .action((unitId, opts) => controlled(
      signal => backend.open(config()).replan(unitId, { reason: opts.reason, guidance: opts.guidance, signal }),
      plan => formatReplanHuman(plan, unitId),
    ));

  const guidanceCmd = cli.command('guidance').description('Manage persistent scoped guidance in SQLite');
  guidanceCmd.command('add <text>')
    .description('Add a persistent guidance entry')
    .option('--unit <id>', 'scope guidance to a unit')
    .option('--task <id>', 'scope guidance to a task')
    .action((text, opts) => controlled(
      () => {
        if (opts.unit && opts.task) throw new Error('Specify either --unit or --task, not both');
        const scope = opts.task ? 'task' as const : opts.unit ? 'unit' as const : 'global' as const;
        const targetId = opts.task ?? opts.unit ?? null;
        return backend.open(config()).addGuidance({ scope, targetId, body: text });
      },
      record => formatGuidanceChangeHuman(record, 'added'),
    ));
  guidanceCmd.command('list')
    .description('List stored guidance entries')
    .option('--active', 'show only active guidance')
    .action(opts => emit(backend.open(config()).listGuidance(Boolean(opts.active)), formatGuidanceHuman));
  guidanceCmd.command('disable <id>')
    .description('Disable a guidance entry without deleting it')
    .action(rawId => controlled(
      () => backend.open(config()).setGuidanceActive(positiveIntSchema.parse(rawId), false),
      record => formatGuidanceChangeHuman(record, 'disabled'),
    ));
  guidanceCmd.command('enable <id>')
    .description('Re-enable a disabled guidance entry')
    .action(rawId => controlled(
      () => backend.open(config()).setGuidanceActive(positiveIntSchema.parse(rawId), true),
      record => formatGuidanceChangeHuman(record, 'enabled'),
    ));

  const oracleCmd = cli.command('oracle').description('Certify or inspect a managed differential oracle');
  oracleCmd.command('certify')
    .description('Run zero-LLM differential oracle certification')
    .option('--filter <suite>', 'limit certification to a single oracle suite or filter')
    .option('--confinement <mode>', 'override confinement mode (confined or none)')
    .action(opts => controlled(
      async signal => {
        const confinement = opts.confinement !== undefined
          ? oracleConfinementSchema.parse(opts.confinement)
          : undefined;
        const result = await backend.open(config()).certifyOracle({
          filter: opts.filter,
          confinement,
          signal,
        });
        if (!result.passed) code = 1;
        return result;
      },
      result => {
        const status = result.passed ? '✓ Oracle certified' : '✗ Oracle certification failed';
        const lines = [status];
        if (result.oracleDigest) lines.push(`Digest: ${result.oracleDigest.slice(0, 12)}`);
        if (result.negativeControlExitCode !== null) {
          lines.push(`Negative control exit: ${result.negativeControlExitCode}`);
        }
        for (const check of result.checks) {
          lines.push(`- ${check.name}: ${check.passed ? 'pass' : 'fail'} (${check.durationMs}ms) ${check.output}`);
        }
        return lines.join('\n');
      },
    ));
  oracleCmd.command('inspect')
    .description('Inspect managed oracle metadata, digest, and freshness')
    .action(() => controlled(
      () => backend.open(config()).inspectOracle(),
      report => {
        if (!report.configured) return 'No oracle configured';
        if (!report.managed) return 'Manual oracle configured (not managed)';
        const state = report.fresh ? 'fresh' : `stale (${report.staleReason ?? 'unknown'})`;
        const lines = [`Oracle (${report.dir}): ${state}`];
        if (report.currentDigest) lines.push(`Digest: ${report.currentDigest.slice(0, 12)}`);
        if (report.metadata) lines.push(`Suites: ${report.metadata.suites.length}`);
        if (report.traceability) {
          lines.push(`Communities: ${report.traceability.mappedCommunities}/${report.traceability.totalCommunities}`);
        }
        if (report.error) lines.push(`Error: ${report.error}`);
        return lines.join('\n');
      },
    ));

  cli.command('export [source]')
    .description('Export head, a checkpoint name, or unit:<id> to a Git ref')
    .option('--ref <ref>', 'destination branch name or full ref under refs/heads/ or refs/tags/')
    .option('--tag <name>', 'destination tag name under refs/tags/')
    .option('--expect <oid>', 'expected current destination commit OID')
    .action((source, opts) => {
      const ref = resolveExportRef(opts);
      return controlled(
        signal => backend.open(config()).export(source ?? 'head', { ref, expected: opts.expect, signal }),
        record => formatCheckpointHuman(record, `export to ${ref}`),
      );
    });

  cli.command('inspect [view] [id]')
    .description(`Inspect run snapshot, a named view (${inspectViews.join(', ')}), or a single attempt (attempt <id>)`)
    .action((view, item) => {
      const spec = config();
      const observations = backend.inspect(database(spec), {
        hasOracle: Boolean(spec.target.oracle),
        reviewMode: spec.checks.review,
      });
      if (view === undefined) {
        emit(observations.snapshot(), formatSnapshotHuman);
        return;
      }
      if (view === 'attempt') {
        const attemptId = positiveIntSchema.parse(item);
        const found = observations.attempt(attemptId);
        if (!found) throw new Error(`Unknown attempt: ${attemptId}`);
        emit(found, formatAttemptHuman);
        return;
      }
      const parsed = z.enum(inspectViews).safeParse(view);
      if (!parsed.success) throw new Error(`Invalid inspection view: ${view}`);
      const entry = observations.inspectEntry(parsed.data);
      emit(entry.data, () => formatInspectViewHuman(entry));
    });

  cli.command('report')
    .description('Render run summary as Markdown or JSON')
    .action(() => {
      const observations = backend.inspect(database(config()));
      if (cli.opts().json) {
        print(observations.report('json'));
      } else {
        console.log(observations.report('markdown'));
      }
    });

  cli.command('ui')
    .description('Launch the live RAA workbench UI and control plane')
    .option('--port <port>', 'localhost HTTP port', '0')
    .option('--open', 'open dashboard in the default browser')
    .option('--read-only', 'serve the dashboard without control-plane mutations')
    .action(async opts => {
      const resolvedConfigPath = configPath();
      const spec = config();
      const control = opts.readOnly ? undefined : createProcessControlPlane(resolvedConfigPath, spec, backend, cliEntrypoint);
      const server = await serve(
        database(spec),
        portSchema.parse(opts.port),
        {
          entryPoints: spec.source.entryPoints,
          hasOracle: Boolean(spec.target.oracle),
          reviewMode: spec.checks.review,
          control,
          codeReader: createTaskCodeReader(spec, backend),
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
      console.error(error instanceof ConfigurationError ? formatConfigErrorHuman(error) : `✗ ${message}`);
    } else {
      console.error(JSON.stringify({ ...detail, error: message }));
    }
    if (!code) code = 1;
  }
  return code;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
