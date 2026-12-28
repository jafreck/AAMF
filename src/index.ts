#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Command, CommanderError } from 'commander';
import { z } from 'zod';
import { createBackend, database, inspectViews, runAvailability } from './backend.ts';
import { ConfigurationError, load } from './config.ts';
import { id, type Stop } from './contracts.ts';
import { serve } from './observability/server.ts';

const version = z.object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))).version;
const backend = createBackend();

function openBrowser(url: string) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
  child.once('error', error => console.error(JSON.stringify({ error: error.message })));
  child.unref();
}

const stopSchema = z.union([
  z.enum(['init', 'oracle', 'plan', 'skeleton', 'final']),
  z.templateLiteral(['unit:', id]),
]);

export async function main(argv: string[]): Promise<number> {
  let code = 0;
  const cli = new Command('raa')
    .description('Rewrite Almost Anything')
    .version(version)
    .exitOverride()
    .option('-c, --config <path>', 'migration configuration file', 'migration.config.json');

  const config = () => load(cli.opts().config);
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

  async function controlled(body: (signal: AbortSignal) => Promise<unknown>) {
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
      print(result);
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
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
    .action(opts => controlled(signal => backend.preflight(config(), { skipIndex: Boolean(opts.skipIndex), signal })));

  cli.command('run')
    .description('Start a fresh migration')
    .option('--until <boundary>', 'init, oracle, plan, skeleton, unit:<id>, or final', 'final')
    .option('--dry-run', 'preview without dispatching agents')
    .action(opts => controlled(async signal => {
      const spec = config();
      const until = parseStop(opts.until);
      if (!opts.dryRun) {
        if (runAvailability(database(spec)) === 'ready') throw new Error('Run exists; use resume');
        await backend.preflight(spec, { signal });
      }
      return backend.open(spec).run({ until, dryRun: Boolean(opts.dryRun), signal });
    }));

  cli.command('resume')
    .description('Resume a paused or interrupted migration')
    .option('--until <boundary>', 'init, oracle, plan, skeleton, unit:<id>, or final', 'final')
    .option('--dry-run', 'preview without dispatching agents')
    .action(opts => controlled(signal =>
      backend.open(config()).resume({ until: parseStop(opts.until), dryRun: Boolean(opts.dryRun), signal }),
    ));

  cli.command('undo <target>')
    .description('Selectively undo a task or unit and its dependents while preserving unrelated sibling work')
    .action(target => controlled(signal => backend.open(config()).undo(target, signal)));

  cli.command('rewind <checkpoint>')
    .description('Rewind migration head to a named checkpoint (init, plan, skeleton, unit:<id>)')
    .action(checkpoint => controlled(signal => backend.open(config()).rewind(checkpoint, signal)));

  cli.command('retry <target>')
    .description('Undo target if committed, optionally record guidance, and re-run')
    .option('--until <boundary>', 'init, oracle, plan, skeleton, unit:<id>, or final', 'final')
    .option('--model <name>', 'override model for this retry session')
    .option('--guidance <text>', 'persist guidance on the target (repeatable)', (text: string, list: string[]) => [...list, text], [])
    .option('--dry-run', 'preview without executing')
    .action((target, opts) => controlled(signal =>
      backend.open(config()).retry(target, {
        until: parseStop(opts.until),
        model: opts.model,
        guidance: opts.guidance,
        dryRun: Boolean(opts.dryRun),
        signal,
      }),
    ));

  cli.command('replan <unitId>')
    .description('Ask planner to revise an unfinished unit in the database')
    .option('--reason <text>', 'reason for replanning')
    .option('--guidance <text>', 'add unit guidance before replanning (repeatable)', (text: string, list: string[]) => [...list, text], [])
    .action((unitId, opts) => controlled(signal =>
      backend.open(config()).replan(unitId, { reason: opts.reason, guidance: opts.guidance, signal }),
    ));

  const collect = (value: string, list: string[]) => [...list, value];

  const oracleCmd = cli.command('oracle').description('Generate, refine, certify, inspect, and verify migration oracles');
  oracleCmd.command('generate')
    .description('Generate and source-certify a migration oracle using the spine-first pipeline')
    .option('--out <dir>', 'output directory for the generated oracle')
    .option('--archetype <type>', 'auto, cli, service, library, or custom')
    .option('--confinement <mode>', 'confined or none')
    .option('--certification <mode>', 'required, best-effort, or skip')
    .option('--guidance <text>', 'oracle authoring guidance (repeatable)', collect, [])
    .option('--no-review', 'skip Stage 5 oracle-review audit')
    .option('--skip-index', 'skip fresh Lore SCIP indexing if lore.db is absent')
    .action(opts => controlled(signal => backend.oracle.generate(config(), {
      oracleDir: opts.out,
      archetype: opts.archetype ? z.enum(['auto', 'cli', 'service', 'library', 'custom']).parse(opts.archetype) : undefined,
      confinement: opts.confinement ? z.enum(['confined', 'none']).parse(opts.confinement) : undefined,
      certificationMode: opts.certification ? z.enum(['required', 'best-effort', 'skip']).parse(opts.certification) : undefined,
      guidance: opts.guidance.length ? opts.guidance : undefined,
      review: opts.review === false ? false : undefined,
      skipIndex: Boolean(opts.skipIndex),
      signal,
    })));
  oracleCmd.command('refine')
    .description('Iteratively refine an existing oracle with operator guidance and backup')
    .option('--dir <dir>', 'oracle directory override')
    .requiredOption('--guidance <text>', 'refinement guidance (repeatable)', collect, [])
    .option('--focus <target>', 'optional group or scenario id to focus refinement on')
    .option('--confinement <mode>', 'confined or none')
    .option('--certification <mode>', 'required, best-effort, or skip')
    .option('--no-review', 'skip Stage 5 oracle-review audit')
    .option('--skip-index', 'skip fresh Lore SCIP indexing if lore.db is absent')
    .action(opts => controlled(signal => backend.oracle.refine(config(), {
      oracleDir: opts.dir,
      guidance: opts.guidance,
      focus: opts.focus,
      confinement: opts.confinement ? z.enum(['confined', 'none']).parse(opts.confinement) : undefined,
      certificationMode: opts.certification ? z.enum(['required', 'best-effort', 'skip']).parse(opts.certification) : undefined,
      review: opts.review === false ? false : undefined,
      skipIndex: Boolean(opts.skipIndex),
      signal,
    })));
  oracleCmd.command('certify')
    .description('Deterministically certify an oracle against the source codebase')
    .option('--dir <dir>', 'oracle directory override')
    .option('--case <id>', 'filter to specific scenario id (repeatable)', collect, [])
    .option('--group <name>', 'filter to specific scenario group (repeatable)', collect, [])
    .option('--capture', 'capture golden fixtures via RAA_ORACLE_CAPTURE_DIR and re-verify determinism')
    .option('--confinement <mode>', 'confined or none')
    .option('--certification <mode>', 'required, best-effort, or skip')
    .action(opts => controlled(async signal => {
      const report = await backend.oracle.certify(config(), {
        oracleDir: opts.dir,
        cases: opts.case.length ? opts.case : undefined,
        groups: opts.group.length ? opts.group : undefined,
        capture: Boolean(opts.capture),
        confinement: opts.confinement ? z.enum(['confined', 'none']).parse(opts.confinement) : undefined,
        certificationMode: opts.certification ? z.enum(['required', 'best-effort', 'skip']).parse(opts.certification) : undefined,
        signal,
      });
      if (!report.ok) code = 1;
      return report;
    }));
  oracleCmd.command('inspect')
    .description('Inspect oracle manifest, staleness, traceability, and target contract')
    .option('--dir <dir>', 'oracle directory override')
    .option('--json', 'output JSON report')
    .action(opts => controlled(async () => backend.oracle.inspect(config(), { oracleDir: opts.dir })));
  oracleCmd.command('verify')
    .description('Run oracle verification against a target directory inside the configured sandbox')
    .option('--dir <dir>', 'oracle directory override')
    .option('--target <dir>', 'target directory override')
    .option('--case <id>', 'filter to specific scenario id (repeatable)', collect, [])
    .option('--group <name>', 'filter to specific scenario group (repeatable)', collect, [])
    .option('--no-fail-fast', 'evaluate all scenarios without stopping on first failure')
    .option('--json', 'pass --json to the oracle')
    .option('--confinement <mode>', 'confined or none')
    .action(opts => controlled(async signal => {
      const report = await backend.oracle.verify(config(), {
        oracleDir: opts.dir,
        targetDir: opts.target,
        cases: opts.case.length ? opts.case : undefined,
        groups: opts.group.length ? opts.group : undefined,
        noFailFast: opts.failFast === false,
        json: Boolean(opts.json),
        confinement: opts.confinement ? z.enum(['confined', 'none']).parse(opts.confinement) : undefined,
        signal,
      });
      if (!report.passed) code = report.exitCode && report.exitCode > 0 ? report.exitCode : 1;
      return report;
    }));

  const guidanceCmd = cli.command('guidance').description('Manage persistent scoped guidance in SQLite');
  guidanceCmd.command('add <text>')
    .option('--unit <id>', 'scope guidance to a unit')
    .option('--task <id>', 'scope guidance to a task')
    .action((text, opts) => controlled(() => {
      if (opts.unit && opts.task) throw new Error('Specify either --unit or --task, not both');
      const scope = opts.task ? 'task' as const : opts.unit ? 'unit' as const : 'global' as const;
      const targetId = opts.task ?? opts.unit ?? null;
      return backend.open(config()).addGuidance({ scope, targetId, body: text });
    }));
  guidanceCmd.command('list')
    .option('--active', 'show only active guidance')
    .action(opts => {
      print(backend.open(config()).listGuidance(Boolean(opts.active)));
    });
  guidanceCmd.command('disable <id>')
    .action(rawId => controlled(() => backend.open(config()).setGuidanceActive(z.coerce.number().int().positive().parse(rawId), false)));
  guidanceCmd.command('enable <id>')
    .action(rawId => controlled(() => backend.open(config()).setGuidanceActive(z.coerce.number().int().positive().parse(rawId), true)));

  cli.command('export [source]')
    .description('Export head, a checkpoint name, or unit:<id> to a Git ref')
    .requiredOption('--ref <ref>', 'full destination ref under refs/heads/ or refs/tags/')
    .option('--expect <oid>', 'expected current destination commit OID')
    .action((source, opts) => controlled(signal =>
      backend.open(config()).export(source ?? 'head', { ref: opts.ref, expected: opts.expect, signal }),
    ));

  cli.command('inspect [view] [id]')
    .alias('status')
    .option('--view <view>', inspectViews.join(', '))
    .action((view, item, opts) => {
      const observations = backend.inspect(database(config()));
      const selected = opts.view ?? view;
      if (selected === undefined) {
        print(observations.snapshot());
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
    .option('--json', 'output JSON report')
    .action(opts => {
      const observations = backend.inspect(database(config()));
      if (opts.json) {
        print(observations.report('json'));
      } else {
        console.log(observations.report('markdown'));
      }
    });

  cli.command('visualize')
    .description('Launch the live React Flow migration dashboard')
    .option('--port <port>', 'localhost HTTP port', '0')
    .option('--open', 'open dashboard in the default browser')
    .action(async opts => {
      const spec = config();
      const server = await serve(
        database(spec),
        z.coerce.number().int().min(0).max(65535).parse(opts.port),
        { entryPoints: spec.source.entryPoints },
      );
      const address = server.address();
      if (address && typeof address === 'object') {
        const url = `http://127.0.0.1:${address.port}`;
        console.log(url);
        if (opts.open) openBrowser(url);
      }
      await new Promise<void>(resolveShutdown => {
        const shutdown = () => {
          server.close(() => resolveShutdown());
          server.closeAllConnections();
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
    console.error(JSON.stringify({ ...detail, error: message }));
    if (!code) code = 1;
  }
  return code;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
