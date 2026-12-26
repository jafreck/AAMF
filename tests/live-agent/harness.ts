#!/usr/bin/env node
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { createDispatch } from '../../src/agents/index.ts';
import { parseConfig, type Spec } from '../../src/config.ts';
import {
  agentJobSchema,
  roleSchema,
  type AgentAssignment,
  type AgentJob,
  type Dispatch,
  type Role,
  type Stop,
} from '../../src/contracts.ts';
import { preservesPosixMode } from '../../src/platform.ts';
import { database, deliver, migrate, type Action } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import { createRecordingDispatch } from '../shared/replay-recorder.ts';

export type LiveRuntime = Exclude<Spec['agents']['runtime'], 'replay'>;
export type LiveTargetLanguage = 'javascript' | 'rust' | 'python';

export interface LiveSelector {
  readonly role?: Role;
  readonly job?: AgentJob;
  readonly unitId?: string;
  readonly scope?: string;
}

export interface LiveOptions {
  readonly runtime: LiveRuntime;
  readonly model?: string;
  readonly cliCommand?: string;
  readonly maxCalls: number;
  readonly selector?: LiveSelector;
  readonly fallback?: Dispatch;
  readonly recordReplayDir?: string;
  readonly extraArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface LiveStats {
  routed: number;
  physicalCalls: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

export interface LiveSession {
  readonly spec: Spec;
  readonly dispatch: Dispatch;
  readonly stats: LiveStats;
  readonly maxCalls: number;
}

export class LiveBudgetExceededError extends Error {
  readonly maxCalls: number;

  constructor(maxCalls: number) {
    super(`Live agent call budget exhausted (maxCalls=${maxCalls})`);
    this.name = 'LiveBudgetExceededError';
    this.maxCalls = maxCalls;
  }
}

const runtimeSchema = z.enum(['copilot', 'claude-code', 'deepseek', 'antigravity']);
const targetSchema = z.enum(['javascript', 'rust', 'python']);
const pythonBin = preservesPosixMode() ? 'python3' : 'python';

export function liveModeBlocked(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CI);
}

export function liveMatches(
  selector: LiveSelector | undefined,
  assignment: Pick<AgentAssignment, 'role' | 'job' | 'unit' | 'scope'>,
): boolean {
  if (!selector) return true;
  if (selector.role !== undefined && selector.role !== assignment.role) return false;
  if (selector.job !== undefined && selector.job !== assignment.job) return false;
  if (selector.unitId !== undefined && selector.unitId !== assignment.unit?.id) return false;
  if (selector.scope !== undefined && !assignment.scope.some(item => item === selector.scope || item.startsWith(`${selector.scope}/`) || selector.scope!.startsWith(`${item}/`))) {
    return false;
  }
  return true;
}

export async function createLiveWorkspace(root: string, targetLanguage: LiveTargetLanguage): Promise<{
  readonly root: string;
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly stateDir: string;
  readonly spec: Spec;
}> {
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  const stateDir = join(root, 'state');
  await mkdir(sourceDir, { recursive: true });
  await writeFile(
    join(sourceDir, 'package.json'),
    JSON.stringify({ name: 'live-source', private: true, type: 'module' }, null, 2) + '\n',
    'utf8',
  );
  await writeFile(
    join(sourceDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
      },
      include: ['math.ts', 'format.ts', 'app.ts'],
    }, null, 2) + '\n',
    'utf8',
  );
  await writeFile(
    join(sourceDir, 'math.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
    'utf8',
  );
  await writeFile(
    join(sourceDir, 'format.ts'),
    'export function label(name: string, value: number): string {\n  return `${name}=${value}`;\n}\n',
    'utf8',
  );
  await writeFile(
    join(sourceDir, 'app.ts'),
    [
      "import { add } from './math.ts';",
      "import { label } from './format.ts';",
      '',
      'export function summary(a: number, b: number): string {',
      "  return label('sum', add(a, b));",
      '}',
    ].join('\n') + '\n',
    'utf8',
  );
  await writeFile(
    join(sourceDir, 'oracle.mjs'),
    [
      "import { join } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const { summary } = await import(pathToFileURL(join(process.env.AAMF_TARGET_PATH, 'src', 'app', 'app.js')).href);",
      "if (summary(4, 6) !== 'sum=10') {",
      "  console.error('ORACLE_MISMATCH: expected sum=10');",
      '  process.exit(1);',
      '}',
    ].join('\n') + '\n',
    'utf8',
  );

  const targetConfig = targetLanguage === 'javascript'
    ? {
        path: targetDir,
        language: 'javascript',
        commands: {
          build: 'node --check src/app/app.js',
          test: 'node --test',
        },
        oracle: {
          command: preservesPosixMode()
            ? 'node "$AAMF_SOURCE_PATH/oracle.mjs"'
            : 'node "%AAMF_SOURCE_PATH%\\oracle.mjs"',
        },
      }
    : targetLanguage === 'rust'
      ? {
          path: targetDir,
          language: 'rust',
        }
      : {
          path: targetDir,
          language: 'python',
          commands: {
            test: {
              workspace: `${pythonBin} -m unittest discover`,
              unit: `${pythonBin} -m unittest discover -s {unitPath}`,
            },
          },
        };

  const guidance = targetLanguage === 'javascript'
    ? ['Export add, label, and summary as ESM functions with src/app/app.js exporting summary(a, b). Use node:test and zero external packages.']
    : targetLanguage === 'rust'
      ? ['Build a zero-dependency Cargo workspace with crates/math and crates/app and unit tests verifying summary(4, 6) == "sum=10".']
      : ['Build a zero-dependency Python workspace with pyproject.toml, stdlib unittest tests, and summary(4, 6) == "sum=10".'];

  const spec = parseConfig({
    name: `live-ts-to-${targetLanguage}`,
    stateDir,
    source: {
      path: sourceDir,
      languages: ['typescript'],
      entryPoints: ['app.ts'],
      assets: [
        { path: 'oracle.mjs', role: 'reference' },
        { path: 'package.json', role: 'reference' },
        { path: 'tsconfig.json', role: 'reference' },
      ],
    },
    target: targetConfig,
    guidance,
    checks: {
      lint: targetLanguage === 'rust' ? 'hard' : 'off',
      autoFormat: targetLanguage === 'rust',
      review: 'unit',
      offline: true,
    },
    policy: { allowExternalDependencies: false },
    agents: {
      runtime: 'copilot',
      concurrency: 1,
    },
  }, root);

  return { root, sourceDir, targetDir, stateDir, spec };
}

function buildLiveSpec(base: Spec, options: LiveOptions): Spec {
  const raw = structuredClone(base) as Record<string, unknown>;
  const agents = structuredClone(base.agents) as Record<string, unknown>;
  agents.runtime = options.runtime;
  agents.concurrency = 1;
  delete agents.replayDir;
  if (options.cliCommand !== undefined) agents.cliCommand = options.cliCommand;
  if (options.extraArgs !== undefined) agents.extraArgs = [...options.extraArgs];
  if (options.env !== undefined) agents.env = { ...options.env };
  if (options.model !== undefined) {
    agents.models = {
      default: { ...base.agents.models.default, model: options.model },
    };
  }
  raw.agents = agents;
  return parseConfig(raw, base.stateDir);
}

export function createLiveSession(baseSpec: Spec, options: LiveOptions): LiveSession {
  if (!Number.isSafeInteger(options.maxCalls) || options.maxCalls < 1) {
    throw new Error('Live call budget maxCalls must be a positive integer');
  }
  const spec = buildLiveSpec(baseSpec, options);
  const rawLive = createDispatch(spec);
  const liveDispatch = options.recordReplayDir
    ? createRecordingDispatch(spec, rawLive, options.recordReplayDir).dispatch
    : rawLive;
  const stats: LiveStats = { routed: 0, physicalCalls: 0, inputTokens: 0, outputTokens: 0, cost: 0 };

  const dispatch: Dispatch = async (assignment, env, accounting) => {
    if (!liveMatches(options.selector, assignment)) {
      if (!options.fallback) {
        throw new Error(`No fallback dispatcher configured for non-selected assignment ${assignment.workId}`);
      }
      return options.fallback(assignment, env, accounting);
    }
    stats.routed += 1;
    const guardedAccounting: typeof accounting = {
      start: (model, promptHash) => {
        if (stats.physicalCalls >= options.maxCalls) {
          throw new LiveBudgetExceededError(options.maxCalls);
        }
        stats.physicalCalls += 1;
        return accounting.start(model, promptHash);
      },
      finish: (id, usage, error, diagnostics) => {
        stats.inputTokens += usage.input ?? 0;
        stats.outputTokens += usage.output ?? 0;
        stats.cost += usage.cost ?? 0;
        accounting.finish(id, usage, error, diagnostics);
      },
    };
    return liveDispatch(assignment, env, guardedAccounting);
  };

  return { spec, dispatch, stats, maxCalls: options.maxCalls };
}

export async function runLiveMigration(
  session: LiveSession,
  action: Action,
  until: Stop,
  signal: AbortSignal = new AbortController().signal,
) {
  return migrate(session.spec, action, until, signal, { dispatch: session.dispatch });
}

function parseStop(value: string): Stop {
  if (value === 'init' || value === 'plan' || value === 'skeleton' || value === 'final') return value;
  if (value.startsWith('unit:')) return value as Stop;
  throw new Error(`Invalid stop checkpoint: ${value}`);
}

function usageText(): string {
  return [
    'Usage: node tests/live-agent/harness.ts --authorize --runtime <copilot|claude-code|deepseek|antigravity> --max-calls <N> (--all | --role <r> | --job <j> | --unit <u> | --scope <s>) [options]',
    'Options:',
    '  --model <name>         Model override for all roles',
    '  --cli <command>        Override agent CLI executable path',
    '  --target <lang>        Target language: javascript | rust | python (default: javascript)',
    '  --until <stop>         Stop checkpoint: init | plan | skeleton | unit:<id> | final (default: final)',
    '  --replay-dir <dir>     Fallback recorded replay directory for selective live runs',
    '  --record-replay <dir>  Record live prompt-hash responses to a replay directory',
    '  --export-ref <ref>     Export final commit to a Git ref (default: refs/heads/live-migrated)',
    '  --keep                 Keep the temporary workspace after completion',
  ].join('\n');
}

async function main() {
  const { values } = parseArgs({
    options: {
      authorize: { type: 'boolean', default: false },
      runtime: { type: 'string' },
      model: { type: 'string' },
      cli: { type: 'string' },
      'max-calls': { type: 'string' },
      target: { type: 'string', default: 'javascript' },
      until: { type: 'string', default: 'final' },
      all: { type: 'boolean', default: false },
      role: { type: 'string' },
      job: { type: 'string' },
      unit: { type: 'string' },
      scope: { type: 'string' },
      'replay-dir': { type: 'string' },
      'record-replay': { type: 'string' },
      'export-ref': { type: 'string', default: 'refs/heads/live-migrated' },
      keep: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(usageText());
    return;
  }
  if (liveModeBlocked(process.env)) throw new Error('Live agent mode is disabled in CI');
  if (!values.authorize) throw new Error(`Live calls require --authorize.\n${usageText()}`);
  if (!values.runtime || !values['max-calls']) {
    throw new Error(`Missing required --runtime or --max-calls.\n${usageText()}`);
  }

  const runtime = runtimeSchema.parse(values.runtime);
  const target = targetSchema.parse(values.target);
  const maxCalls = z.int().positive().parse(Number(values['max-calls']));
  const until = parseStop(values.until);
  const selector: LiveSelector = {
    ...(values.role ? { role: roleSchema.parse(values.role) } : {}),
    ...(values.job ? { job: agentJobSchema.parse(values.job) } : {}),
    ...(values.unit ? { unitId: values.unit } : {}),
    ...(values.scope ? { scope: values.scope } : {}),
  };
  if (values.all && Object.keys(selector).length > 0) throw new Error('--all cannot be combined with a selector');
  if (!values.all && Object.keys(selector).length === 0) throw new Error('Pass --all or at least one selector');

  const root = await mkdtemp(join(tmpdir(), `aamf-live-${target}-`));
  const workspace = await createLiveWorkspace(root, target);
  const fallback = values['replay-dir']
    ? createDispatch(parseConfig({
        ...structuredClone(workspace.spec),
        agents: { runtime: 'replay', replayDir: resolve(values['replay-dir']), concurrency: 1 },
      }, workspace.stateDir))
    : undefined;

  const session = createLiveSession(workspace.spec, {
    runtime,
    model: values.model,
    cliCommand: values.cli,
    maxCalls,
    selector: values.all ? undefined : selector,
    fallback,
    recordReplayDir: values['record-replay'] ? resolve(values['record-replay']) : undefined,
  });

  let failure: unknown;
  let exportedCommit: string | undefined;
  try {
    const signal = new AbortController().signal;
    const head = await runLiveMigration(session, 'run', until, signal);
    if (!session.stats.routed) throw new Error('Live selector matched no agent invocation');
    if (until === 'final' && values['export-ref']) {
      const delivered = await deliver(session.spec, 'head', values['export-ref'], undefined, signal);
      exportedCommit = delivered.commit;
    }
    const facts = queryRun(database(session.spec), readFacts);
    console.log(JSON.stringify({
      mode: values.all ? 'full' : 'selected',
      target,
      runtime,
      model: values.model ?? null,
      head: head.name,
      status: facts?.run.status ?? null,
      exportedRef: exportedCommit ? values['export-ref'] : null,
      exportedCommit: exportedCommit ?? null,
      live: session.stats,
      ...(values.keep ? { workspace: root } : {}),
    }, null, 2));
  } catch (error) {
    failure = error;
    process.exitCode = 1;
    console.error(JSON.stringify({
      mode: values.all ? 'full' : 'selected',
      target,
      runtime,
      error: error instanceof Error ? error.message : String(error),
      live: session.stats,
      workspace: root,
    }, null, 2));
  } finally {
    if (!values.keep && failure === undefined) {
      await rm(root, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) await main();
