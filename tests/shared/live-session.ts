import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDispatch } from '../../src/agents/index.ts';
import { parseConfig, type Spec } from '../../src/config.ts';
import type { Dispatch, Stop } from '../../src/contracts.ts';
import { preservesPosixMode } from '../../src/platform.ts';
import { migrate, type Action } from '../../src/run.ts';
import {
  LiveBudgetExceededError,
  liveMatches,
  PRIMARY_LIVE_RUNTIME,
  type LiveRuntime,
  type LiveSelector,
  type LiveStats,
} from './live-policy.ts';
import { createRecordingDispatch } from './replay-recorder.ts';

export type LiveTargetLanguage = 'javascript' | 'rust' | 'python';

export interface LiveOptions {
  readonly runtime: LiveRuntime;
  readonly model?: string;
  readonly cliCommand?: string;
  readonly maxCalls: number;
  readonly concurrency?: number;
  readonly selector?: LiveSelector;
  readonly fallback?: Dispatch;
  readonly recordReplayDir?: string;
  readonly extraArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface LiveSession {
  readonly spec: Spec;
  readonly dispatch: Dispatch;
  readonly stats: LiveStats;
  readonly maxCalls: number;
}

const pythonBin = preservesPosixMode() ? 'python3' : 'python';

export async function createLiveWorkspace(
  root: string,
  targetLanguage: LiveTargetLanguage,
  runtime: LiveRuntime = PRIMARY_LIVE_RUNTIME,
): Promise<{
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
      runtime,
      concurrency: 1,
    },
  }, root);

  return { root, sourceDir, targetDir, stateDir, spec };
}

export function buildLiveSpec(base: Spec, options: LiveOptions): Spec {
  const raw = structuredClone(base) as Record<string, unknown>;
  const agents = structuredClone(base.agents) as Record<string, unknown>;
  agents.runtime = options.runtime;
  agents.concurrency = options.concurrency ?? 1;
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
