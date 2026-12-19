#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { Command, CommanderError, Option } from 'commander';
import { z } from 'zod';
import { backup, restore } from './backup.ts';
import { id } from './contracts.ts';
import { preflight } from './preflight.ts';
import { database, deliver, migrate, preview, type Action } from './run.ts';
import { ConfigurationError, load } from './spec.ts';
import { html, inspect, report, serve } from './observability/index.ts';

const version = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))).version;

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

  function run(action: Action, opts: { until?: string; dryRun?: boolean }) {
    return controlled(async signal => {
      const until = stop.safeParse(opts.until ?? 'final');
      if (!until.success) throw new Error(`Invalid --until boundary: ${opts.until}`);
      const spec = config();
      log('debug', { database: database(spec), until: until.data });
      if (opts.dryRun) return preview(spec, action, until.data);
      if (action === 'run') await preflight(spec, false, signal);
      if (typeof action === 'object' && 'retry' in action) {
        const projection = await preview(spec, action, until.data);
        if ('invalidation' in projection) log('info', { invalidation: projection.invalidation });
      }
      return migrate(spec, action, until.data, signal);
    });
  }
  function lifecycle(name: string) {
    return cli.command(name).option('--until <boundary>', 'init, plan, skeleton, unit:<id>, oracle, verified, final', 'final')
      .option('--dry-run', 'show projected work without starting a migration or changing the target');
  }
  cli.command('preflight').description('Check source, Git, confinement, indexers, toolchain and backend without running agents')
    .option('--skip-index', 'skip only the SCIP executable check; Stage 0 still requires SCIP')
    .action(opts => controlled(signal => preflight(config(), !!opts.skipIndex, signal)));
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
      return deliver(config(), (opts.ref ? source : opts.from) ?? 'head', ref, opts.expect ?? opts.expected, signal);
    }));
  for (const [name, operation] of [['backup', backup], ['restore', restore]] as const) {
    cli.command(`${name} <directory>`).action(async directory => {
      await operation(config(), directory);
      print({ ok: true, directory });
    });
  }
  cli.command('inspect').alias('status').action(() => print(inspect(database(config()))));
  cli.command('report').option('--html').action(opts => console.log((opts.html ? html : report)(database(config()))));
  cli.command('visualize').option('--port <port>', 'localhost HTTP port', '0').action(async opts => {
    const server = await serve(database(config()), z.coerce.number().int().min(0).max(65535).parse(opts.port));
    const address = server.address();
    if (address && typeof address === 'object') console.log(`http://127.0.0.1:${address.port}`);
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
