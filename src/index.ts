import { Command } from 'commander';
import chalk from 'chalk';
import { MigrationRuntime } from './core/runtime.js';
import { formatPreflightReport } from './core/preflight.js';
import { formatEpochCutoverReport } from './core/epoch-cutover.js';

async function runCliAction(
  action: () => Promise<void>,
  options?: { leadingNewline?: boolean; includeStack?: boolean },
): Promise<void> {
  try {
    await action();
  } catch (err) {
    const prefix = options?.leadingNewline ? '\nError: ' : 'Error: ';
    console.error(chalk.red(`${prefix}${err instanceof Error ? err.message : String(err)}`));
    if (options?.includeStack && err instanceof Error && err.stack) {
      console.error(chalk.gray(err.stack));
    }
    process.exit(1);
  }
}

const program = new Command()
  .name('aamf')
  .description('Agent Architecture for Migration Framework — runtime')
  .version('0.1.0');

program
  .command('migrate')
  .description('Run a full migration')
  .requiredOption('-c, --config <path>', 'Path to migration.config.json')
  .option('--resume [mode]', 'Resume from last checkpoint (integrated|epoch; default: integrated)')
  .option('--stop-at-boundary', 'With --resume=epoch, finish journal recovery, rewind the open epoch and stop without executing the suffix')
  .option('--confirm-legacy-settings', 'Attest that this is the original execution configuration of a frozen plan without recorded settings')
  .option('--dry-run', 'Validate config and produce plan only')
  .option('--phase <number>', 'Run up to and including this phase (0-8)', parseInt)
  .option('--from-phase <number>', 'Restart from this phase (0-8), preserving earlier phases', parseInt)
  .option('--log-level <level>', 'Log level (debug|info|warn|error)', 'info')
  .action((opts) => runCliAction(async () => {
    const runtime = new MigrationRuntime();
    await runtime.initialize({
      configPath: opts.config,
      resume: opts.resume,
      stopAtEpochBoundary: opts.stopAtBoundary,
      confirmLegacySettings: opts.confirmLegacySettings,
      dryRun: opts.dryRun,
      phase: opts.phase,
      fromPhase: opts.fromPhase,
      logLevel: opts.logLevel,
    });
    const result = await runtime.run();
    process.exit(result.success || result.status === 'paused-at-boundary' ? 0 : 1);
  }, { leadingNewline: true, includeStack: true }));

program
  .command('preflight')
  .description('Run deterministic $0 pre-flight readiness checks and print a Migration Readiness Report')
  .requiredOption('-c, --config <path>', 'Path to migration.config.json')
  .option('--json', 'Output structured preflight report as JSON')
  .option('--skip-index', 'Skip Phase 0 indexing and Phase 1 task graph construction')
  .option('--log-level <level>', 'Log level (debug|info|warn|error)', 'warn')
  .action((opts) => runCliAction(async () => {
    const runtime = new MigrationRuntime();
    await runtime.initialize({
      configPath: opts.config,
      stateOnly: true,
      logLevel: opts.json ? 'error' : opts.logLevel,
      silentConsole: Boolean(opts.json),
    });
    const report = await runtime.preflight({
      skipIndexing: Boolean(opts.skipIndex),
    });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatPreflightReport(report));
    }
    process.exit(report.ready ? 0 : 1);
  }));

program
  .command('status')
  .description('Show current migration status')
  .requiredOption('-c, --config <path>', 'Path to migration.config.json')
  .action((opts) => runCliAction(async () => {
    const runtime = new MigrationRuntime();
    await runtime.initialize({ configPath: opts.config, stateOnly: true });
    console.log(await runtime.getStatus());
  }));

program
  .command('reset')
  .description('Reset checkpoint execution state (no files are deleted)')
  .requiredOption('-c, --config <path>', 'Path to migration.config.json')
  .option('--phase <number>', 'Reset from a specific phase onward', parseInt)
  .action((opts) => runCliAction(async () => {
    const runtime = new MigrationRuntime();
    await runtime.initialize({ configPath: opts.config, stateOnly: true });
    await runtime.reset(opts.phase);
    console.log(chalk.green('Migration state reset successfully.'));
  }));


program
  .command('cutover-epochs')
  .description('Preview or explicitly apply a safe Phase 4 suffix epoch cutover/replan at a verified boundary')
  .requiredOption('-c, --config <path>', 'Path to migration.config.json')
  .option('--apply', 'Apply the validated suffix cutover atomically under run+target locks (default: read-only preview)')
  .option('--json', 'Output structured JSON report')
  .action((opts) => runCliAction(async () => {
    const runtime = new MigrationRuntime();
    await runtime.initialize({
      configPath: opts.config,
      stateOnly: true,
      logLevel: opts.json ? 'error' : 'warn',
      silentConsole: Boolean(opts.json),
    });
    const result = opts.apply
      ? await runtime.applyEpochCutover()
      : await runtime.previewEpochCutover();
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatEpochCutoverReport(result));
    }
    process.exit(result.safe ? 0 : 1);
  }));

program.parse();

