import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { schema, type Spec } from './configuration.ts';
import { language, packDigestInputs, sourcePacks, type Pack } from './languages/index.ts';

export { schema, type Spec };

export function immutable<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) immutable(entry);
    Object.freeze(value);
  }
  return value;
}

export function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonical).join(',')}]`;
  if (value instanceof Set) return `[${Array.from(value, canonical).sort().join(',')}]`;
  if (typeof value !== 'object' || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError('Expected a canonical payload');
  }
  const fields = value as Record<string, unknown>;
  return `{${Object.keys(fields).sort().filter(key => fields[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${canonical(fields[key])}`).join(',')}}`;
}

export function digest(domain: string, value: unknown): string {
  if (!domain.trim()) throw new TypeError('A digest domain is required');
  return createHash('sha256').update(canonical(['aamf', 1, domain, value]), 'utf8').digest('hex');
}

type Rule = 'immutable' | 'plan' | 'verification' | 'assignment' | 'presentation';
type Rules<T, Name = 'root'> =
  T extends readonly (infer E)[] ? E extends object ? { '*': Rules<E> } : Rule :
  T extends object ? string extends keyof T ? { '*': Rules<T[string]> } :
    Name extends 'byRole' | 'tiers' ? { '*': Rules<NonNullable<T[keyof T]>> } :
      { [K in keyof T]-?: Rules<NonNullable<T[K]>, K> } : Rule;
type Tree = { [key: string]: Rule | Tree };

const commands = {
  build: 'verification', test: 'verification', lint: 'verification', format: 'verification',
  unitBuild: 'verification', unitTest: 'verification', unitBoundaryCheck: 'verification',
  testRunner: 'verification', unitTestRunner: 'verification',
} as const;
const model = { model: 'assignment', context: 'assignment', effort: 'assignment' } as const;
const route = { ...model, tier: 'assignment' } as const;

const rules = {
  version: 'immutable', projectName: 'immutable', guidance: 'assignment',
  requirements: { '*': { id: 'assignment', description: 'assignment', scope: 'assignment' } },
  source: {
    path: 'immutable', language: 'immutable', languages: 'immutable', branch: 'immutable', include: 'immutable',
    exclude: 'immutable', entryPoints: 'immutable',
    indexers: { '*': { command: 'immutable', args: 'immutable', cwd: 'immutable', timeoutMs: 'immutable', env: { '*': 'immutable' } } },
    assets: { '*': { path: 'immutable', targetPath: 'immutable', kind: 'immutable', role: 'immutable', notes: 'presentation' } },
  },
  target: {
    outputPath: 'immutable', language: 'plan', commands,
    git: { authorName: 'assignment', authorEmail: 'assignment', autoInit: 'immutable' },
  },
  policy: {
    apiCompatibility: 'plan',
    prohibitedDependencies: 'verification', allowedDependencies: 'verification', allowExternalDependencies: 'verification',
    strictDeadCodeLint: 'verification',
  },
  verification: {
    maxTaskAuditFailures: 'assignment',
    maxUnitVerifyRepairs: 'assignment',
    maxUnitParityRounds: 'assignment',
    maxParallelRepairs: 'assignment',
    maxWorkspaceVerifyRounds: 'assignment',
    maxWorkspaceParityRounds: 'assignment',
    maxFinalRetries: 'assignment',
    maxReplansPerUnit: 'assignment',
    maxGlobalReplans: 'assignment',
    escalationPolicy: 'assignment',
    offlineVerify: 'verification',
    commandTimeoutMs: 'verification',
  },
  oracle: {
    verifyCommand: 'verification', differentialCommand: 'verification',
    timeoutMs: 'verification', network: 'verification',
    assetsPath: 'verification',
    loopbackListeners: { '*': { name: 'verification', host: 'verification' } },
  },
  agents: {
    runtime: 'assignment', cliCommand: 'assignment', replayDir: 'assignment',
    extraArgs: 'assignment', env: { '*': 'assignment' }, concurrency: 'assignment',
    timeoutMs: 'assignment', inactivityTimeoutMs: 'assignment', progressTimeoutMs: 'assignment',
    transportRetries: 'assignment', schemaRetries: 'assignment', tokenBudget: 'assignment',
    tiers: { '*': model }, byRole: { '*': route }, retryEscalation: { ...route, onAttempt: 'assignment' },
    costOverrides: { '*': { input: 'assignment', output: 'assignment', cacheRead: 'assignment', cacheWrite: 'assignment' } },
  },
  pipeline: {
    stateDir: 'immutable', maxLinesPerTask: 'plan', coalesceSmallTasks: 'plan',
  },
  languages: { '*': {
    aliases: 'immutable', sourceExtension: 'immutable', sourceExtensions: 'immutable', defaultCommands: commands,
    unitRootBarrels: 'plan', moduleEntryNames: 'plan', gitignore: 'plan',
    testPatterns: 'plan', manifest: 'plan', lockfiles: 'plan',
    cacheEnv: { '*': 'verification' },
  } },
} as const satisfies Rules<Spec>;

function flatten(tree: Tree, prefix = ''): [string, Rule][] {
  return Object.entries(tree).flatMap(([name, child]): [string, Rule][] => typeof child === 'string'
    ? [[prefix + name, child]] : flatten(child, `${prefix}${name}.`));
}
export const changeMatrix: Readonly<Record<string, Rule>> = Object.freeze(Object.fromEntries(flatten(rules)));

type Setting = { path: string[]; value: unknown; rule: Rule };
function settings(value: unknown, tree: Tree = rules, path: string[] = []): Setting[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([name, field]) => {
    if (field === undefined) return [];
    const child = tree['*'] ?? tree[name];
    const next = [...path, name];
    if (!child) throw new Error(`Missing configuration rule for ${next.join('.')}`);
    return typeof child === 'string' ? [{ path: next, value: field, rule: child }] : settings(field, child, next);
  });
}

const host = Object.freeze({ platform: process.platform, arch: process.arch, node: process.versions.node });
const resolved = new WeakMap<Spec, ReturnType<typeof evaluate>>();

function evaluate(spec: Spec, sources: Pack[], target: Pack) {
  const inputs = settings(spec).filter(({ path }) => path[0] !== 'languages' &&
    !(path[0] === 'target' && path[1] === 'commands'));
  const select = (rule: Rule) => Object.fromEntries(inputs.filter(item => item.rule === rule)
    .map(item => [JSON.stringify(item.path), item.value]));
  const source = {
    inputs: select('immutable'),
    indexing: sources.map(({ id, extensions, indexing }) => ({ id, extensions: [...extensions], scip: indexing.scip })),
  };
  const digestInputs = packDigestInputs(target, spec);
  const plan = digest('proposal', { inputs: select('plan'), ...digestInputs });
  const verification = digest('verification', {
    host, analyzerVersion: 1, reporterVersion: 1, inputs: select('verification'),
    commands: { ...target.commands, ...spec.target.commands },
    pack: digestInputs, policy: spec.policy,
    confined: true,
  });
  return { source, plan, verification };
}

function effective(spec: Spec) {
  return resolved.get(spec) ?? evaluate(spec, sourcePacks(spec), language(spec, spec.target.language));
}

export function binding(spec: Spec): unknown {
  return effective(spec).source;
}

export function planProfile(spec: Spec): string {
  return effective(spec).plan;
}

export function verificationProfile(spec: Spec): string {
  return effective(spec).verification;
}

type Origin = 'explicit' | 'default' | 'derived' | 'pack' | 'pack override';
const origins = new WeakMap<Spec, Map<string, Origin>>();

function origin(input: unknown, spec: Spec, path: string[]): Origin {
  let node = input;
  for (const key of path) {
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) {
      if (path[0] === 'target' && path[1] === 'commands') {
        const custom = spec.languages[spec.target.language]?.defaultCommands;
        return custom && Object.hasOwn(custom, path[2]) ? 'pack override' : 'pack';
      }
      if (path[1] === 'languages' || path.at(-1) === 'role') return 'derived';
      return 'default';
    }
    node = (node as Record<string, unknown>)[key];
  }
  return 'explicit';
}

export function sessionSettings(spec: Spec) {
  return settings(spec).map(({ path, value, rule }) => {
    const sensitive = path.some(part => /command|args|env|guidance|notes|reason|requirements/i.test(part));
    return {
      path, rule, origin: origins.get(spec)?.get(JSON.stringify(path)) ?? 'derived',
      value: sensitive ? { digest: digest('setting', value) } : value,
    };
  });
}

export function explain(spec: Spec) {
  return {
    host,
    settings: sessionSettings(spec), plan: planProfile(spec), verification: verificationProfile(spec),
  };
}

function absolute(root: string, value: string): string {
  const path = resolve(root, value);
  try { return realpathSync(path); }
  catch (error) {
    const parent = dirname(path);
    if (parent === path || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return resolve(absolute(root, parent), basename(path));
  }
}

export class ConfigurationError extends Error {
  readonly code = 'INVALID_CONFIGURATION';
  readonly issues: readonly { path: PropertyKey[]; message: string }[];
  constructor(issues: readonly { path: PropertyKey[]; message: string }[]) {
    super(`Invalid configuration: ${issues.map(item => `${item.path.join('.')}: ${item.message}`).join('; ')}`);
    this.issues = issues.map(({ path, message }) => ({ path, message }));
  }
}

export function load(file: string): Spec {
  const content = readFileSync(file, 'utf8');
  let input: unknown;
  try { input = JSON.parse(content); }
  catch { throw new ConfigurationError([{ path: [file], message: 'Invalid JSON' }]); }
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ConfigurationError(parsed.error.issues);
  const spec = parsed.data;
  const root = dirname(resolve(file));
  spec.source.path = absolute(root, spec.source.path);
  spec.target.outputPath = absolute(root, spec.target.outputPath);
  spec.pipeline.stateDir = absolute(root, spec.pipeline.stateDir);
  if (spec.oracle?.assetsPath) spec.oracle.assetsPath = absolute(root, spec.oracle.assetsPath);
  if (spec.agents.replayDir) spec.agents.replayDir = absolute(root, spec.agents.replayDir);
  try {
    const sources = sourcePacks(spec);
    spec.source.languages = sources.map(pack => pack.id);
    spec.source.language = spec.source.languages[0];
    const pack = language(spec, spec.target.language);
    spec.target.language = pack.id;
    spec.target.commands = { ...pack.commands, ...spec.target.commands };
    resolved.set(spec, immutable(evaluate(spec, sources, pack)));
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
    throw new ConfigurationError([{ path: ['languages'], message: String(error) }]);
  }
  origins.set(spec, new Map(settings(spec).map(({ path }) => [JSON.stringify(path), origin(input, spec, path)])));
  return immutable(spec);
}
