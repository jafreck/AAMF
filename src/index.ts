#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { Command, CommanderError, Option } from 'commander';
import { z } from 'zod';
import { backup, restore } from './backup.ts';
import { createBackend, database, inspectViews, type Action, type RunOptions } from './backend.ts';
import { id } from './contracts.ts';
import { ConfigurationError, load } from './spec.ts';
import { serve } from './observability/server.ts';

const version = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))).version;
const backend = createBackend();

export function formatInspectResult(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function openBrowser(url: string) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
  child.once('error', error => console.error(JSON.stringify({ error: error.message })));
  child.unref();
}

export async function main(argv: string[]) {
  let code = 0;
  const cli = new Command('aamf').description('Migrate against a durable run database').version(version).exitOverride()
    .option('--json', 'machine-readable output (default for lifecycle commands)')
    .addOption(new Option('--log-level <level>', 'console diagnostic threshold').choices(['debug', 'info', 'warn', 'error']).default('info'))
    .option('-c, --config <path>', 'migration specification', 'migration.config.json');
  const config = () => load(cli.opts().config);
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  const stop = z.union([z.enum(['init', 'plan', 'skeleton', 'oracle', 'verified', 'final']),
    z.templateLiteral(['unit:', id])]);
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  function log(level: 'debug' | 'info', detail: unknown) {
    if (cli.opts().logLevel === 'debug' || (level === 'info' && cli.opts().logLevel === 'info')) {
      console.error(JSON.stringify({ level, detail }));
    }
  }

  async function controlled(body: (signal: AbortSignal) => Promise<unknown>) {
    const controller = new AbortController();
    const interrupt = (name: NodeJS.Signals) => {
      code = name === 'SIGINT' ? 130 : 143;
      controller.abort(new Error(`Cancelled by ${name}; use resume to continue interrupted migration work`));
    };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    try {
      const result = await body(controller.signal);
      controller.signal.throwIfAborted();
      print(result);
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  }

  function run(action: Action, opts: { until?: string; dryRun?: boolean; plan?: boolean }) {
    return controlled(async signal => {
      const until = stop.safeParse(opts.until ?? 'final');
      if (!until.success) throw new Error(`Invalid --until boundary: ${opts.until}`);
      const spec = config();
      const run = backend.open(spec);
      const options: RunOptions = { until: until.data, dryRun: opts.dryRun, plan: opts.plan, signal };
      log('debug', { database: database(spec), until: until.data });
      if (action === 'run') {
        if (options.dryRun || options.plan) return run.run(options);
        await backend.preflight(spec, { signal });
        return run.run(options);
      }
      if (action === 'resume' || typeof action === 'object' && 'rewind' in action) {
        return run.resume({ ...options, fromSafePoint: typeof action === 'object' ? action.rewind : undefined });
      }
      if (typeof action === 'object' && 'retry' in action) {
        const retry = { ...options, model: action.model, guidance: action.guidance };
        if (options.dryRun || options.plan) return run.retry(action.retry, retry);
        const projection = await run.previewRetry(action.retry, retry);
        if ('invalidation' in projection) log('info', { invalidation: projection.invalidation });
        return run.retry(action.retry, retry);
      }
      return run.adopt(action.adopt, { message: action.message, signal });
    });
  }
  function lifecycle(name: string) {
    return cli.command(name).option('--until <boundary>', 'init, plan, skeleton, unit:<id>, oracle, verified, final', 'final')
      .option('--dry-run', 'show projected work without starting a migration or changing the target')
      .option('--plan', 'preview without starting a migration, even when a run exists');
  }
  cli.command('preflight').description('Check source, Git, confinement, indexers, toolchain and backend without running agents')
    .option('--skip-index', 'skip only the SCIP executable check; Stage 0 still requires SCIP')
    .action(opts => controlled(signal => backend.preflight(config(), { skipIndex: !!opts.skipIndex, signal })));
  cli.command('plan [path]').description('Preview the configured migration without starting it')
    .option('--until <boundary>', 'init, plan, skeleton, unit:<id>, oracle, verified, final', 'final')
    .action((path, opts) => controlled(signal => {
      const until = stop.safeParse(opts.until);
      if (!until.success) throw new Error(`Invalid --until boundary: ${opts.until}`);
      return backend.open(load(path ?? cli.opts().config)).run({ plan: true, until: until.data, signal });
    }));
  lifecycle('run').description('Start a fresh migration').action(opts => run('run', opts));
  lifecycle('resume').option('--from-safe-point <name>', 'rewind to an active safe point before continuing')
    .action(opts => run(opts.fromSafePoint ? { rewind: opts.fromSafePoint } : 'resume', opts));
  lifecycle('rewind <boundary>').action((rewind, opts) => run({ rewind }, opts));
  lifecycle('retry <target>').description('Retry a unit or task and affected dependents; use unit:<id> or task:<id> for ambiguous IDs')
    .option('--model <name>', 'override the model for this retry session')
    .option('--guidance <text>', 'append retry-session guidance (repeatable)', (text, entries: string[]) => [...entries, text], [])
    .action((retry, opts) => run({ retry, model: z.string().trim().min(1).optional().parse(opts.model),
      guidance: z.array(z.string().trim().min(1)).parse(opts.guidance) }, opts));
  cli.command('adopt <ref-or-patch>').description('Verify and publish an explicit operator change, then pause before assurance')
    .option('--message <text>', 'reason for the operator edit')
    .action((adopt, opts) => run({ adopt, message: opts.message }, {}));
  cli.command('export [source]').description('Deliver head, safe:<name> or unit:<id>[@vN] to a Git ref')
    .option('--ref <ref>', 'full destination ref under refs/heads/ or refs/tags/')
    .option('--expect <oid>', 'expected old value; defaults to observed value')
    .option('--from <name>', 'source when the positional argument is the destination ref')
    .option('--expected <oid>', 'expected old value')
    .action((source, opts) => controlled(async signal => {
      if (opts.ref && opts.from || opts.expect && opts.expected) throw new Error('Conflicting export options');
      const ref = opts.ref ?? source;
      if (!ref?.startsWith('refs/')) throw new Error('Specify --ref refs/heads/<branch> or --ref refs/tags/<tag>');
      return backend.open(config()).export((opts.ref ? source : opts.from) ?? 'head', { ref, expected: opts.expect ?? opts.expected, signal });
    }));
  cli.command('backup <directory>').option('--with-logs', 'include .aamf-agent-logs files in the backup')
    .action(async (directory, opts) => {
      await backup(config(), directory, { withLogs: !!opts.withLogs });
      print({ ok: true, directory });
    });
  cli.command('restore <directory>').action(async directory => {
    await restore(config(), directory);
    print({ ok: true, directory });
  });
  cli.command('inspect [view] [id]').alias('status').option('--view <view>', 'overview, units, tasks, obligations, safe-points, cost, failures, diagnostics or invocation')
    .action((view, item, opts) => {
      const observations = backend.inspect(database(config()));
      const selected = opts.view ?? view;
      if (selected === undefined) return console.log(formatInspectResult(observations.snapshot()));
      if (selected === 'invocation') {
        if (!item) throw new Error('Specify an invocation id');
        const record = observations.invocation(item);
        if (!record) throw new Error(`Unknown invocation: ${item}`);
        return console.log(formatInspectResult(record));
      }
      const parsed = z.enum(inspectViews).safeParse(selected);
      if (!parsed.success) throw new Error(`Invalid inspection view: ${selected}`);
      return console.log(formatInspectResult(observations.inspect(parsed.data)));
    });
  cli.command('report').option('--html').option('--json', 'JSON report facts').action(opts => {
    if (opts.html && opts.json) throw new Error('Conflicting report formats');
    const observations = backend.inspect(database(config()));
    if (opts.html) return console.log(observations.exportHtml());
    if (opts.json || cli.opts().json) return print(observations.report('json'));
    return console.log(observations.report());
  });
  cli.command('visualize').option('--port <port>', 'localhost HTTP port', '0')
    .option('--output <path>', 'export static HTML instead of serving HTTP')
    .option('--plan <path>', 'preview a frozen plan file without opening a run ledger')
    .option('--json', 'print typed plan facts')
    .option('--open', 'open the live page in the default browser').action(async opts => {
    if (opts.plan) {
      if (opts.open) throw new Error('Cannot open a static plan preview');
      if (opts.json || cli.opts().json) {
        if (opts.output) throw new Error('Conflicting plan output formats');
        return print(await backend.previewPlan(opts.plan));
      }
      const html = await backend.planHtml(opts.plan);
      if (!opts.output || opts.output === '-') return console.log(html);
      return writeFileSync(opts.output, html);
    }
    if (opts.output) {
      if (opts.open) throw new Error('Cannot open a static export');
      const html = backend.exportHtml(database(config()));
      if (opts.output === '-') return console.log(html);
      return writeFileSync(opts.output, html);
    }
    const server = await serve(database(config()), z.coerce.number().int().min(0).max(65535).parse(opts.port));
    const address = server.address();
    if (address && typeof address === 'object') {
      const url = `http://127.0.0.1:${address.port}`;
      console.log(url);
      if (opts.open) openBrowser(url);
    }
  });
  try {
    await cli.parseAsync(argv, { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    const diagnostic = message(error);
    if (cli.args[0] === 'preflight') print({ version: 1, ok: false, checks: [{ name: 'preflight', ok: false, diagnostic }] });
    const detail = error instanceof ConfigurationError ? { code: error.code, issues: error.issues } : {};
    console.error(JSON.stringify({ ...detail, error: diagnostic, next: 'Check the reported requirement; use preflight or inspect before retrying.' }));
    if (!code) code = 1;
  }
  return code;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
