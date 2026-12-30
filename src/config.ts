import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { z } from 'zod';
import { digest, globPath, id, immutable, isGlobPath, path, scope } from './contracts.ts';
import { containsPath } from './platform.ts';

const positive = z.int().positive();
const timeout = positive.max(2_147_483_647);
const nonNegInt = z.int().nonnegative();
const text = z.string().regex(/\S/).refine(value => !value.includes('\0'), 'Unexpected NUL');
const strings = z.array(text).default([]);
const price = z.number().nonnegative();
const key = text.refine(value => value !== '__proto__');
const langName = z.string().trim().regex(/^[a-zA-Z0-9.+#_-]+$/).toLowerCase();
const extension = z.string().regex(/^\.?[a-zA-Z0-9_+.-]*[a-zA-Z0-9_+]$/);
const envMap = z.record(z.string().regex(/^[A-Z_][A-Z_0-9]*$/i), text).default({});

function unique(values: readonly string[], label: string, ctx: z.RefinementCtx) {
  if (new Set(values).size !== values.length) {
    ctx.addIssue({ code: 'custom', message: `Duplicate ${label}` });
  }
}

const scopedCommandInput = z.union([
  text.transform(workspace => ({ workspace, unit: undefined as string | undefined })),
  z.strictObject({ workspace: text, unit: text.optional() }),
  z.literal(false),
]);

const formatCommandInput = z.union([
  text.transform(fix => ({ fix, check: undefined as string | undefined })),
  z.strictObject({ fix: text.optional(), check: text.optional() }).refine(
    value => Boolean(value.fix || value.check),
    'Format command requires fix or check',
  ),
  z.literal(false),
]);

const targetCommandsSchema = z.strictObject({
  build: scopedCommandInput.optional(),
  test: scopedCommandInput.optional(),
  lint: scopedCommandInput.optional(),
  format: formatCommandInput.optional(),
});

const customLanguageSchema = z.strictObject({
  aliases: z.array(langName).default([]),
  extensions: z.array(extension).min(1).optional(),
  ignorePatterns: z.array(text).optional(),
  build: scopedCommandInput.optional(),
  test: scopedCommandInput.optional(),
  lint: scopedCommandInput.optional(),
  format: formatCommandInput.optional(),
  scipCommand: text.optional(),
  lockfiles: z.array(path).optional(),
  cacheEnv: z.record(z.string().regex(/^[A-Z_][A-Z_0-9]*$/i), path).optional(),
});

const assetSchema = z.strictObject({
  path: globPath,
  targetPath: path.optional(),
  role: z.enum(['deliverable', 'reference']).optional(),
  notes: text.optional(),
}).transform(item => ({
  ...item,
  role: item.role ?? (item.targetPath ? 'deliverable' as const : 'reference' as const),
})).superRefine((item, ctx) => {
  if (item.role === 'deliverable' && !item.targetPath) {
    ctx.addIssue({ code: 'custom', path: ['targetPath'], message: 'Deliverable assets require targetPath' });
  }
});

const indexerSchema = z.strictObject({
  command: text.optional(),
  args: z.array(text).optional().refine(
    value => value === undefined || value.some(arg => arg.includes('{output}')),
    'Indexer args require {output}',
  ),
  cwd: scope.optional(),
  timeoutMs: timeout.optional(),
  env: envMap,
});

const glob = text.refine(
  value => !value.startsWith('/') && !value.split('/').includes('..') && !value.includes('\\') && !value.includes('\n'),
  'Expected a relative POSIX glob',
);

function excludeGlobsSchema(defaultPatterns: readonly string[] = []) {
  return z.array(glob).default([...defaultPatterns]).transform(patterns => {
    const entries = new Set<string>();
    for (const pattern of patterns) {
      const value = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
      if (isGlobPath(value)) entries.add(value);
      else {
        const directory = value.includes('/') ? value : `**/${value}`;
        entries.add(directory);
        entries.add(`${directory}/**`);
      }
    }
    return [...entries].sort();
  });
}

const sourceIndexingSchema = z.strictObject({
  exclude: excludeGlobsSchema(),
  indexers: z.record(z.string().regex(/^[a-z0-9][a-z0-9.+#_-]*$/), indexerSchema).default({}),
});

const sourceSchema = z.strictObject({
  path: text,
  languages: z.union([langName, z.array(langName).min(1)]).transform(
    value => [...new Set(Array.isArray(value) ? value : [value])],
  ),
  include: z.array(glob).min(1).default(['**/*']),
  exclude: excludeGlobsSchema(['.git']),
  entryPoints: z.array(path).default([]),
  assets: z.array(assetSchema).default([]),
  indexing: sourceIndexingSchema.prefault({}),
}).superRefine((value, ctx) => {
  unique(value.entryPoints, 'entry point', ctx);
  unique(value.assets.map(item => item.path), 'asset path', ctx);
  const fileTargets: string[] = [];
  for (const item of value.assets) {
    if (item.role === 'deliverable' && item.targetPath && !isGlobPath(item.path)) {
      fileTargets.push(item.targetPath);
    }
  }
  unique(fileTargets, 'asset target', ctx);
  for (const fileTarget of fileTargets) {
    const conflict = value.assets.some(item => {
      if (item.role !== 'deliverable' || !item.targetPath) return false;
      if (item.targetPath === fileTarget) return isGlobPath(item.path);
      return item.targetPath.startsWith(`${fileTarget}/`);
    });
    if (conflict) {
      ctx.addIssue({ code: 'custom', path: ['assets'], message: `Conflicting asset target: ${fileTarget}` });
    }
  }
});

const oracleNetworkSchema = z.enum(['none', 'loopback', 'unix-socket']);
export type OracleNetwork = z.infer<typeof oracleNetworkSchema>;

const oracleConfinementSchema = z.enum(['confined', 'none']);
export type OracleConfinement = z.infer<typeof oracleConfinementSchema>;

const oracleServiceSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/),
  command: text,
  readyTimeoutMs: timeout.optional(),
  matchFilters: z.array(text).nonempty().optional(),
});
export type OracleService = z.infer<typeof oracleServiceSchema>;

const oracleSchema = z.strictObject({
  command: text,
  timeoutMs: timeout.optional(),
  assetsPath: text.optional(),
  readablePaths: z.array(text).optional(),
  network: oracleNetworkSchema.optional(),
  confinement: oracleConfinementSchema.default('confined'),
  loopbackListeners: z.array(z.strictObject({
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/),
    host: z.literal('127.0.0.1').default('127.0.0.1'),
  })).nonempty().refine(
    listeners => new Set(listeners.map(item => item.name)).size === listeners.length,
    'Duplicate loopback listener name',
  ).optional(),
  services: z.array(oracleServiceSchema).nonempty().refine(
    services => new Set(services.map(item => item.name)).size === services.length,
    'Duplicate oracle service name',
  ).optional(),
}).superRefine((value, ctx) => {
  if (value.network === 'loopback' && value.loopbackListeners?.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['loopbackListeners'],
      message: 'loopback network mode cannot be combined with explicit loopbackListeners',
    });
  }
  if (value.confinement === 'none' && value.loopbackListeners?.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['loopbackListeners'],
      message: 'loopbackListeners requires OS confinement',
    });
  }
  if (value.services?.length && value.confinement !== 'none' && value.network !== 'loopback') {
    ctx.addIssue({
      code: 'custom',
      path: ['services'],
      message: 'oracle services require network: loopback when confined',
    });
  }
});

const targetSchema = z.strictObject({
  path: text,
  language: langName,
  commands: targetCommandsSchema.prefault({}),
  oracle: oracleSchema.optional(),
  git: z.strictObject({
    authorName: text.default('RAA Migration Bot'),
    authorEmail: text.default('raa@local.invalid'),
    autoInit: z.boolean().default(true),
  }).prefault({}),
});

const dependenciesSchema = strings.transform(values => [...new Set(values)].sort());

const policySchema = z.strictObject({
  allowExternalDependencies: z.boolean().default(true),
  allowedDependencies: dependenciesSchema,
  prohibitedDependencies: dependenciesSchema,
}).superRefine((value, ctx) => {
  if (value.prohibitedDependencies.some(name => value.allowedDependencies.includes(name))) {
    ctx.addIssue({ code: 'custom', path: ['allowedDependencies'], message: 'Cannot allow a prohibited dependency' });
  }
});

const modelRouteSchema = z.strictObject({
  model: text.optional(),
  effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  context: z.literal('long_context').nullish(),
}).refine(
  route => Boolean(route.model || route.effort || route.context !== undefined),
  'Model route must specify at least one setting',
);
export type ModelRoute = z.infer<typeof modelRouteSchema>;

const agentsSchema = z.strictObject({
  runtime: z.enum(['copilot', 'claude-code', 'deepseek', 'antigravity', 'replay']).default('antigravity'),
  cliCommand: text.optional(),
  replayDir: text.optional(),
  extraArgs: z.array(text).default([]),
  env: envMap,
  concurrency: positive.default(4),
  timeoutMs: timeout.default(600_000),
  inactivityTimeoutMs: timeout.optional(),
  progressTimeoutMs: timeout.optional(),
  transportRetries: nonNegInt.default(1),
  schemaRetries: nonNegInt.default(2),
  models: z.strictObject({
    default: modelRouteSchema.optional(),
    planner: modelRouteSchema.optional(),
    worker: modelRouteSchema.optional(),
    reviewer: modelRouteSchema.optional(),
    escalate: modelRouteSchema.extend({ onAttempt: positive }).optional(),
  }).prefault({}),
  costOverrides: z.record(key, z.strictObject({
    input: price,
    output: price,
    cacheRead: price.optional(),
    cacheWrite: price.optional(),
  })).optional(),
}).superRefine((value, ctx) => {
  if (value.runtime === 'replay' && !value.replayDir) {
    ctx.addIssue({ code: 'custom', path: ['replayDir'], message: 'Replay requires replayDir' });
  }
  if (value.runtime === 'replay' && value.cliCommand) {
    ctx.addIssue({ code: 'custom', path: ['cliCommand'], message: 'Replay does not launch a CLI' });
  }
  if (value.runtime !== 'replay' && value.replayDir) {
    ctx.addIssue({ code: 'custom', path: ['replayDir'], message: 'replayDir is only supported for replay' });
  }
});

export const schema = z.strictObject({
  name: id,
  stateDir: text.default('.raa'),
  source: sourceSchema,
  target: targetSchema,
  guidance: z.union([text, z.array(text)]).default([]).transform(value => Array.isArray(value) ? value : [value]),
  policy: policySchema.prefault({}),
  checks: z.strictObject({
    lint: z.enum(['hard', 'advisory', 'off']).default('advisory'),
    autoFormat: z.boolean().default(true),
    review: z.enum(['none', 'unit', 'task']).default('unit'),
    offline: z.boolean().default(false),
    timeoutMs: timeout.default(300_000),
  }).prefault({}),
  budgets: z.strictObject({
    maxRepairAttempts: nonNegInt.default(3),
    maxReviewRounds: nonNegInt.default(2),
    maxReplans: nonNegInt.default(5),
    maxUnitFiles: positive.default(100),
    maxUnitLines: positive.default(25_000),
    onExhausted: z.enum(['pause', 'continue']).default('pause'),
    tokenBudget: positive.optional(),
  }).prefault({}),
  agents: agentsSchema.prefault({}),
  languages: z.record(z.string().regex(/^[a-z0-9][a-z0-9.+#_-]*$/), customLanguageSchema).default({}),
});

export type Spec = z.infer<typeof schema>;
export type CustomLanguagePack = z.infer<typeof customLanguageSchema>;

export class ConfigurationError extends Error {
  readonly code = 'INVALID_CONFIGURATION';
  readonly issues: readonly { path: PropertyKey[]; message: string }[];
  constructor(issues: readonly { path: PropertyKey[]; message: string }[]) {
    super(`Invalid configuration: ${issues.map(item => `${item.path.join('.')}: ${item.message}`).join('; ')}`);
    this.name = 'ConfigurationError';
    this.issues = issues.map(({ path: issuePath, message }) => ({ path: issuePath, message }));
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function isMissingEntry(target: string): boolean {
  try {
    lstatSync(target);
    return false;
  } catch (error) {
    if (isEnoent(error)) return true;
    throw error;
  }
}

export function absolute(root: string, value: string): string {
  const target = resolve(root, value);
  try {
    return realpathSync(target);
  } catch (error) {
    const parent = dirname(target);
    if (parent === target || !isEnoent(error) || !isMissingEntry(target)) throw error;
    return resolve(absolute(root, parent), basename(target));
  }
}

export function runIdentityDigest(spec: Spec): string {
  return digest('run-identity', {
    name: spec.name,
    sourcePath: spec.source.path,
    targetPath: spec.target.path,
    stateDir: spec.stateDir,
  });
}

export function explain(spec: Spec) {
  return {
    name: spec.name,
    source: { path: spec.source.path, languages: spec.source.languages },
    target: { path: spec.target.path, language: spec.target.language },
    stateDir: spec.stateDir,
    checks: spec.checks,
    budgets: spec.budgets,
    runtime: spec.agents.runtime,
    concurrency: spec.agents.concurrency,
  };
}

export function parseConfig(input: unknown, baseDir = process.cwd()): Spec {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ConfigurationError(parsed.error.issues);
  const spec = parsed.data;
  spec.source.path = absolute(baseDir, spec.source.path);
  spec.target.path = absolute(baseDir, spec.target.path);
  spec.stateDir = absolute(baseDir, spec.stateDir);
  if (spec.target.oracle?.assetsPath) {
    spec.target.oracle.assetsPath = absolute(baseDir, spec.target.oracle.assetsPath);
  }
  if (spec.target.oracle?.readablePaths) {
    const resolved = [...new Set(spec.target.oracle.readablePaths.map(entry => absolute(baseDir, entry)))];
    for (const entry of resolved) {
      if (containsPath(spec.stateDir, entry) || containsPath(entry, spec.stateDir)) {
        throw new ConfigurationError([{
          path: ['target', 'oracle', 'readablePaths'],
          message: `Oracle readablePaths cannot overlap stateDir: ${entry}`,
        }]);
      }
    }
    spec.target.oracle.readablePaths = resolved;
  }
  if (spec.agents.replayDir) {
    spec.agents.replayDir = absolute(baseDir, spec.agents.replayDir);
  }
  return immutable(spec);
}

export function load(file: string): Spec {
  const content = readFileSync(file, 'utf8');
  let input: unknown;
  try {
    input = JSON.parse(content);
  } catch {
    throw new ConfigurationError([{ path: [file], message: 'Invalid JSON' }]);
  }
  return parseConfig(input, dirname(resolve(file)));
}
