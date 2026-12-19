#!/usr/bin/env node
import { Command } from 'commander';
import { z } from 'zod';
import { database, deliver, migrate, type Action } from './run.ts';
import { load } from './spec.ts';
import { html, inspect, report, serve } from './observability/index.ts';

const cli = new Command('aamf').description('Migrate against a durable run database')
  .option('-c, --config <path>', 'migration specification', 'migration.config.json');
const config = () => load(cli.opts().config);
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const controller = new AbortController();
const stop = z.union([z.enum(['init', 'plan', 'skeleton', 'oracle', 'verified', 'final']),
  z.templateLiteral(['unit:', z.string().min(1)])]);
async function run(action: Action, opts: { until: string }) {
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  print(await migrate(config(), action, stop.parse(opts.until), controller.signal));
}
for (const command of ['run', 'resume'] as const) {
  cli.command(command).option('--until <boundary>', 'stop at a named boundary', 'final')
    .action(opts => run(command, opts));
}
cli.command('rewind <boundary>').option('--until <name>', 'stop after re-execution', 'final')
  .action((rewind, opts) => run({ rewind }, opts));
cli.command('retry <target>').description('Retry a unit or task:<id> and its dependents').option('--until <name>', 'stop after re-execution', 'final')
  .action((retry, opts) => run({ retry }, opts));
cli.command('export <ref>').option('--from <name>', 'head, unit:<id>, safe:<name>', 'head')
  .option('--expected <oid>').action(async (ref, opts) => print(await deliver(config(), opts.from, ref, opts.expected)));
cli.command('inspect').alias('status').action(() => print(inspect(database(config()))));
cli.command('report').option('--html').action(opts => console.log((opts.html ? html : report)(database(config()))));
cli.command('visualize').option('--port <port>', 'localhost HTTP port', '0').action(async opts => {
  const server = await serve(database(config()), z.coerce.number().int().min(0).max(65535).parse(opts.port));
  const address = server.address();
  if (address && typeof address === 'object') console.log(`http://127.0.0.1:${address.port}`);
});
try {
  await cli.parseAsync();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
