import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { schema, type Spec } from './configuration.ts';
import { language, sourcePacks, type Pack } from './languages/index.ts';
import { toolchain } from './languages/toolchain.ts';
import { installedModules } from './languages/modules.ts';

export { schema, type Spec };

export function immutable<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) immutable(entry);
    Object.freeze(value);
  }
  return value;
}

// Typed sequences preserve order. Sets encode their sorted membership. Optional
// object properties are absent when undefined; null is a distinct payload.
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

type Rule = 'immutable' | 'plan' | 'verification' | 'audit' | 'assignment' | 'presentation';
type Rules<T, Name = 'root'> =
  T extends readonly (infer E)[] ? E extends object ? { '*': Rules<E> } : Rule :
  T extends object ? string extends keyof T ? { '*': Rules<T[string]> } :
    Name extends 'byRole' | 'tiers' ? { '*': Rules<NonNullable<T[keyof T]>> } :
      { [K in keyof T]-?: Rules<NonNullable<T[K]>, K> } : Rule;
type Tree = { [key: string]: Rule | Tree };

const commands = {
  build: 'verification', test: 'verification', lint: 'verification', format: 'verification',
  unitBuild: 'verification', unitTest: 'verification', unitBoundaryCheck: 'verification',
  testRunner: 'verification', unitTestRunner: 'verification', dependencyGraph: 'verification',
} as const;
const model = { model: 'assignment', context: 'assignment', effort: 'assignment' } as const;
const route = { ...model, tier: 'assignment' } as const;

// The mapped type makes even optional, nested additions a compile-time error
// until they have an applicability rule. Dynamic keys are not dotted paths.
const rules = {
  version: 'immutable', projectName: 'immutable', guidance: 'assignment',
  requirements: { '*': { id: 'assignment', description: 'assignment' } },
  source: {
    path: 'immutable', language: 'immutable', languages: 'immutable', branch: 'immutable', include: 'immutable',
    exclude: 'immutable', entryPoints: 'immutable',
    buildProfiles: { '*': { name: 'immutable', defines: 'immutable', platform: 'immutable', notes: 'presentation' } },
    indexers: { '*': { command: 'immutable', args: 'immutable', cwd: 'immutable', env: { '*': 'immutable' } } },
    assets: { '*': { path: 'immutable', targetPath: 'immutable', kind: 'immutable', role: 'immutable', notes: 'presentation' } },
  },
  target: {
    outputPath: 'immutable', language: 'plan', commands,
    git: { authorName: 'assignment', authorEmail: 'assignment', autoInit: 'immutable' },
  },
  policy: {
    ffi: 'plan', apiCompatibility: 'plan',
    prohibitedDependencies: 'verification', allowedDependencies: 'verification', allowExternalDependencies: 'verification',
    strictDeadCodeLint: 'verification',
    waivers: { '*': { id: 'verification', scope: 'verification', reason: 'verification', approvedBy: 'verification' } },
  },
  verification: {
    assurance: 'verification',
    auditMode: 'audit', sampleRate: 'audit', maxTaskRetries: 'assignment', maxUnitRetries: 'assignment',
    maxAuditRounds: 'assignment', maxFinalRetries: 'assignment', maxConvergenceRounds: 'assignment',
    stage4ParallelWidth: 'assignment', maxApiEvolutionsPerUnit: 'assignment',
    maxReplansPerUnit: 'assignment', maxGlobalReplans: 'assignment',
    canaryFanOutThreshold: 'assignment', canaryCount: 'assignment',
    offlineVerify: 'verification', commandTimeoutMs: 'verification',
  },
  oracle: {
    captureCommand: 'immutable', verifyCommand: 'verification', differentialCommand: 'verification',
    mutationCommand: 'verification', timeoutMs: 'verification', network: 'verification',
    assetsPath: 'verification',
    loopbackListeners: { '*': { name: 'verification', host: 'verification' } },
  },
  agents: {
    runtime: 'assignment', cliCommand: 'assignment', replayDir: 'assignment', concurrency: 'assignment',
    timeoutMs: 'assignment', inactivityTimeoutMs: 'assignment', progressTimeoutMs: 'assignment',
    transportRetries: 'assignment', schemaRetries: 'assignment', tokenBudget: 'assignment',
    tiers: { '*': model }, byRole: { '*': route }, retryEscalation: { ...route, onAttempt: 'assignment' },
    costOverrides: { '*': { input: 'assignment', output: 'assignment', cacheRead: 'assignment', cacheWrite: 'assignment' } },
    deepseek: { auth: 'assignment', provider: 'assignment', profile: 'assignment', permissionMode: 'assignment',
      home: 'assignment', extraArgs: 'assignment' },
  },
  pipeline: {
    stateDir: 'immutable', confinement: { enabled: 'immutable' }, maxLinesPerTask: 'plan', coalesceSmallTasks: 'plan',
    wideUnit: { minParallelWidth: 'plan', minEstimatedLines: 'plan' },
  },
  languages: { '*': {
    aliases: 'immutable', sourceExtension: 'immutable', sourceExtensions: 'immutable', defaultCommands: commands,
    unitRootBarrels: 'plan', moduleEntryNames: 'plan', gitignore: 'plan',
    scaffoldFiles: { '*': 'plan' }, testPatterns: 'plan', manifest: 'plan', lockfiles: 'plan',
    cacheEnv: { '*': 'verification' }, cacheSeed: 'verification',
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
const tools = new WeakMap<Spec, ReturnType<typeof toolchain>>();
const installed = new WeakMap<Spec, { capture?: string[]; verification: string[] }>();

export async function bindVerificationEnvironment(spec: Spec, signal?: AbortSignal) {
  pinVerificationTools(spec);
  const pins = tools.get(spec)!;
  const capture = pins.capture?.modules ?? [];
  const verification = pins.verification.modules;
  if (!capture.length && !verification.length) return;
  const identities = await installedModules([...capture, ...verification], signal);
  installed.set(spec, {
    capture: capture.length ? identities.slice(0, capture.length) : undefined,
    verification: identities.slice(capture.length),
  });
  resolved.set(spec, immutable(evaluate(spec, sourcePacks(spec), language(spec, spec.target.language))));
}

// Only load/claim may touch the filesystem. All subsequent profile reads,
// including those inside a database transaction, use this snapshot.
export function pinVerificationTools(spec: Spec): void {
  if (resolved.has(spec)) return;
  const commands = { ...language(spec, spec.target.language).commands, ...spec.target.commands };
  pin(spec, commands);
}

function pin(spec: Spec, commands: Spec['target']['commands']) {
  try {
    tools.set(spec, toolchain(spec, commands));
  } catch (error) {
    const message = error instanceof Error && !('code' in error) ? error.message : 'Verification tool or script missing or unreadable';
    throw new ConfigurationError([{ path: ['verification'], message }]);
  }
}

function hostProfiles(spec: Spec) {
  return spec.source.buildProfiles.filter(({ platform }) => !platform || platform === host.platform ||
    platform === `${host.platform}-${host.arch}`);
}

export function applicableProfiles(spec: Spec): Spec['source']['buildProfiles'] {
  return resolved.get(spec)?.profiles ?? hostProfiles(spec);
}

function evaluate(spec: Spec, sources: Pack[], target: Pack) {
  const profiles = hostProfiles(spec);
  const pinned = tools.get(spec);
  // Bind pack inputs by their resolved values, not by unused overrides.
  const inputs = settings(spec).filter(({ path }) => path[0] !== 'languages' &&
    !(path[0] === 'target' && path[1] === 'commands'));
  const select = (rule: Rule) => Object.fromEntries(inputs.filter(item => item.rule === rule)
    .map(item => [JSON.stringify(item.path), item.value]));
  const source = {
    inputs: select('immutable'), profiles: profiles.map(item => item.name),
    captureTools: pinned?.capture, captureModules: installed.get(spec)?.capture,
    indexing: sources.map(({ id, extensions, scip }) => ({ id, extensions: [...extensions], scip })),
  };
  const { id, extensions, manifest, scaffoldFiles, testPatterns, unitRootBarrels, moduleEntryNames, gitignore, lockfiles } = target;
  const plan = digest('proposal', {
    inputs: select('plan'), id, extensions, manifest, scaffoldFiles, testPatterns, unitRootBarrels, moduleEntryNames,
    gitignore, lockfiles,
  });
  const compiler = digest('compiler', {
    host, analyzerVersion: 1, reporterVersion: 1, inputs: select('verification'),
    tools: pinned, modules: installed.get(spec)?.verification,
    commands: { ...target.commands, ...spec.target.commands }, capture: spec.oracle?.captureCommand,
    pack: id, manifest, lockfiles, extensions, cacheEnv: target.cacheEnv, cacheSeed: target.cacheSeed,
    environment: target.unitEnv?.(spec), policy: spec.policy,
    confined: spec.pipeline.confinement.enabled,
    profiles: profiles.map(({ name, defines, platform }) => ({ name, defines, platform })),
  });
  const verification = digest('verification', { compiler, audit: select('audit') });
  return { profiles, source, plan, compiler, verification };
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

export function compilerProfile(spec: Spec): string {
  return effective(spec).compiler;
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
    const sensitive = path.some(part => /command|args|env|guidance|notes|defines|reason|requirements|scaffoldFiles/i.test(part));
    return {
      path, rule, origin: origins.get(spec)?.get(JSON.stringify(path)) ?? 'derived',
      value: sensitive ? { digest: digest('setting', value) } : value,
    };
  });
}

export function explain(spec: Spec) {
  return {
    host, profiles: applicableProfiles(spec).map(profile => profile.name),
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
  if (!spec.pipeline.confinement.enabled) {
    throw new ConfigurationError([{ path: ['pipeline', 'confinement', 'enabled'], message: 'Confinement is mandatory' }]);
  }
  if (spec.oracle?.loopbackListeners?.length && process.platform !== 'darwin') {
    throw new ConfigurationError([{ path: ['oracle', 'loopbackListeners'],
      message: 'Loopback listener handoff requires macOS; run oracle verification on a macOS runner' }]);
  }
  const root = dirname(resolve(file));
  spec.source.path = absolute(root, spec.source.path);
  spec.target.outputPath = absolute(root, spec.target.outputPath);
  spec.pipeline.stateDir = absolute(root, spec.pipeline.stateDir);
  if (spec.oracle?.assetsPath) spec.oracle.assetsPath = absolute(root, spec.oracle.assetsPath);
  if (spec.agents.replayDir) spec.agents.replayDir = absolute(root, spec.agents.replayDir);
  if (spec.agents.deepseek.home) {
    const home = spec.agents.deepseek.home;
    spec.agents.deepseek.home = absolute(root, home === '~' ? homedir()
      : home.startsWith('~/') ? resolve(homedir(), home.slice(2)) : home);
  }
  try {
    const sources = sourcePacks(spec);
    spec.source.languages = sources.map(pack => pack.id);
    spec.source.language = spec.source.languages[0];
    const pack = language(spec, spec.target.language);
    spec.target.language = pack.id;
    spec.target.commands = { ...pack.commands, ...spec.target.commands };
    pin(spec, spec.target.commands);
    resolved.set(spec, immutable(evaluate(spec, sources, pack)));
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
    throw new ConfigurationError([{ path: ['languages'], message: String(error) }]);
  }
  origins.set(spec, new Map(settings(spec).map(({ path }) => [JSON.stringify(path), origin(input, spec, path)])));
  return immutable(spec);
}
