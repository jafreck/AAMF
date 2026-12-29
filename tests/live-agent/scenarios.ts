import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Scheduler } from '@cadre-dev/framework/graph';
import { parseConfig, type Spec } from '../../src/config.ts';
import type { Plan, Revision, Source } from '../../src/contracts.ts';
import { indexSource, releaseSource, sourceManifest } from '../../src/knowledge/index.ts';
import { migrationLanes } from '../../src/migration/graph.ts';
import { CommitQueue, FileLockManager } from '../../src/migration/locks.ts';
import type { Services } from '../../src/migration/services.ts';
import { database } from '../../src/run.ts';
import { claim, finish, open } from '../../src/state/schema.ts';
import { recordCheckpoint, savePlan, setRunHead, setSourceBinding } from '../../src/state/store.ts';
import { createChecker, createFormatter, createReconciler } from '../../src/verification/index.ts';
import { openGit, type CommitTrailers, type Git } from '../../src/workspace/index.ts';
import { resolveLiveEnv, type ResolvedLiveEnv } from '../shared/live-policy.ts';
import { createLiveSession, type LiveSession } from '../shared/live-session.ts';

export function requireLiveEnv(env: NodeJS.ProcessEnv = process.env): ResolvedLiveEnv {
  const resolved = resolveLiveEnv(env);
  if (resolved.blocked) {
    throw new Error('Live agent tests are disabled in CI');
  }
  if (!resolved.authorized) {
    throw new Error('Set RAA_LIVE_AUTHORIZE=1 to run live agent tests (optional: RAA_LIVE_RUNTIME, RAA_LIVE_MODEL, RAA_LIVE_CLI)');
  }
  return resolved;
}

export async function writeTreeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    const dest = join(root, relPath);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content, 'utf8');
  }
}

export async function seedTsSourceProject(sourceDir: string): Promise<void> {
  await writeTreeFiles(sourceDir, {
    'package.json': JSON.stringify({ name: 'live-scenario-source', private: true, type: 'module' }, null, 2) + '\n',
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
      },
      include: ['math.ts', 'format.ts', 'validator.ts', 'app.ts'],
    }, null, 2) + '\n',
    'math.ts': [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      'export function clamp(value: number, min: number, max: number): number {',
      '  return Math.min(max, Math.max(min, value));',
      '}',
    ].join('\n') + '\n',
    'format.ts': [
      'export function label(name: string, value: number): string {',
      '  return `${name}=${value}`;',
      '}',
    ].join('\n') + '\n',
    'validator.ts': [
      'export function requireFinite(n: number, field: string): number {',
      '  if (!Number.isFinite(n)) throw new RangeError(`${field} must be finite`);',
      '  return n;',
      '}',
    ].join('\n') + '\n',
    'app.ts': [
      "import { add, clamp } from './math.ts';",
      "import { label } from './format.ts';",
      "import { requireFinite } from './validator.ts';",
      '',
      'export function summary(a: number, b: number): string {',
      "  const total = clamp(add(requireFinite(a, 'a'), requireFinite(b, 'b')), 0, 100);",
      "  return label('sum', total);",
      '}',
    ].join('\n') + '\n',
  });
}

export function makeSeededJsPlan(): Plan {
  return {
    architecture: 'Four modular JS ESM units (math, format, validator, app) tested with node:test.',
    skippedSources: [],
    skippedScopes: [],
    skippedSymbols: [],
    dependencyBreaks: [],
    units: [
      {
        id: 'math',
        root: 'src/math',
        contract: 'Exports add(a, b) and clamp(value, min, max)',
        dependsOn: [],
        sources: ['math.ts'],
        sourceLines: 6,
        planState: 'planned',
        tasks: [{
          id: 'math-impl',
          description: 'Port math.ts with node:test unit tests',
          sources: ['math.ts'],
          paths: ['src/math/math.js', 'src/math/math.test.js'],
          dependsOn: [],
        }],
      },
      {
        id: 'format',
        root: 'src/format',
        contract: 'Exports label(name, value)',
        dependsOn: [],
        sources: ['format.ts'],
        sourceLines: 3,
        planState: 'planned',
        tasks: [{
          id: 'format-impl',
          description: 'Port format.ts with node:test unit tests',
          sources: ['format.ts'],
          paths: ['src/format/format.js', 'src/format/format.test.js'],
          dependsOn: [],
        }],
      },
      {
        id: 'validator',
        root: 'src/validator',
        contract: 'Exports requireFinite(n, field)',
        dependsOn: [],
        sources: ['validator.ts'],
        sourceLines: 4,
        planState: 'planned',
        tasks: [{
          id: 'validator-impl',
          description: 'Port validator.ts with node:test unit tests',
          sources: ['validator.ts'],
          paths: ['src/validator/validator.js', 'src/validator/validator.test.js'],
          dependsOn: [],
        }],
      },
      {
        id: 'app',
        root: 'src/app',
        contract: 'Exports summary(a, b)',
        dependsOn: ['math', 'format', 'validator'],
        sources: ['app.ts'],
        sourceLines: 8,
        planState: 'planned',
        tasks: [{
          id: 'app-impl',
          description: 'Port app.ts with node:test unit tests',
          sources: ['app.ts'],
          paths: ['src/app/app.js', 'src/app/app.test.js'],
          dependsOn: [],
        }],
      },
    ],
  };
}

export async function commitFiles(
  git: Git,
  parent: Revision,
  files: Readonly<Record<string, string>>,
  message: string,
  trailers?: CommitTrailers,
): Promise<Revision> {
  return git.checkout(parent, async cwd => {
    await writeTreeFiles(cwd, files);
    return (await git.commitWorktree(cwd, parent, message, trailers)).revision;
  });
}

export interface SeededLiveContext {
  readonly spec: Spec;
  readonly session: LiveSession;
  readonly services: Services;
  readonly git: Git;
  readonly source: Source;
  readonly initRev: Revision;
  readonly close: () => Promise<void>;
}

export async function openSeededScenario(
  root: string,
  env: ResolvedLiveEnv,
  options: {
    readonly maxCalls: number;
    readonly plan?: Plan;
    readonly skeletonFiles?: Readonly<Record<string, string>>;
    readonly guidance?: readonly string[];
    readonly buildCommand?: string;
    readonly testCommand?: string;
  },
  signal: AbortSignal,
): Promise<SeededLiveContext> {
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  const stateDir = join(root, 'state');
  await seedTsSourceProject(sourceDir);
  await mkdir(stateDir, { recursive: true });

  const baseSpec = parseConfig({
    name: 'live-scenario',
    stateDir,
    source: {
      path: sourceDir,
      languages: ['typescript'],
      entryPoints: ['app.ts'],
      assets: [
        { path: 'package.json', role: 'reference' },
        { path: 'tsconfig.json', role: 'reference' },
      ],
    },
    target: {
      path: targetDir,
      language: 'javascript',
      commands: {
        build: options.buildCommand ?? 'node --check src/math/math.js',
        test: options.testCommand ?? 'node --test',
      },
    },
    guidance: [...(options.guidance ?? ['Use pure ESM JavaScript with node:test and zero external packages.'])],
    checks: { lint: 'off', autoFormat: false, review: 'unit', offline: true },
    policy: { allowExternalDependencies: false },
    agents: {
      runtime: env.runtime,
      concurrency: 1,
      ...(env.cliCommand ? { cliCommand: env.cliCommand } : {}),
      ...(env.model ? { models: { default: { model: env.model } } } : {}),
    },
  }, root);

  const session = createLiveSession(baseSpec, {
    runtime: env.runtime,
    model: env.model,
    cliCommand: env.cliCommand,
    maxCalls: options.maxCalls,
  });

  const db = open(database(session.spec));
  const writer = claim(db, session.spec);
  const git = await openGit(session.spec, writer.runId);
  const source = await indexSource(session.spec, signal);

  const initRev = await git.initial();
  await git.setRef(`${git.runPrefix}/head`, initRev);
  await git.setRef(`${git.runPrefix}/checkpoints/init`, initRev);
  setSourceBinding(writer, {
    fingerprint: source.fingerprint,
    manifest: sourceManifest(source) ?? null,
  });
  setRunHead(writer, initRev, 'init');
  recordCheckpoint(writer, { name: 'init', stage: 0, revision: initRev });

  if (options.plan) {
    savePlan(writer, options.plan);
    await git.setRef(`${git.runPrefix}/checkpoints/plan`, initRev);
    recordCheckpoint(writer, { name: 'plan', stage: 1, revision: initRev });
    setRunHead(writer, initRev, 'planned');
  }

  if (options.skeletonFiles) {
    const skelRev = await commitFiles(git, initRev, options.skeletonFiles, 'scaffold:skeleton', { kind: 'scaffold' });
    await git.setRef(`${git.runPrefix}/head`, skelRev);
    await git.setRef(`${git.runPrefix}/checkpoints/skeleton`, skelRev);
    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: skelRev });
    setRunHead(writer, skelRev, 'scaffolded');
  }

  const services: Services = {
    spec: session.spec,
    writer,
    git,
    source,
    check: createChecker(session.spec),
    format: createFormatter(session.spec),
    reconcile: createReconciler(session.spec),
    dispatch: session.dispatch,
    scheduler: new Scheduler(migrationLanes(1)),
    locks: new FileLockManager(),
    mainQueue: new CommitQueue(),
  };

  return {
    spec: session.spec,
    session,
    services,
    git,
    source,
    initRev,
    async close() {
      finish(writer, 'paused');
      await releaseSource(source);
      await git[Symbol.asyncDispose]();
      db.close();
    },
  };
}
