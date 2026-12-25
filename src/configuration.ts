import { z } from 'zod';
import { id, path, role, scope } from './contracts.ts';

const positive = z.int().positive();
const timeout = positive.max(2_147_483_647);
const retries = z.int().nonnegative();
const text = z.string().regex(/\S/).refine(value => !value.includes('\0'), 'Unexpected NUL');
const strings = z.array(text).default([]);
const price = z.number().nonnegative();
const key = text.refine(value => value !== '__proto__');
const names = z.string().trim().regex(/^[a-zA-Z0-9.+#_-]+$/).toLowerCase();
const extension = z.string().regex(/^\.?[a-zA-Z0-9_+.-]*[a-zA-Z0-9_+]$/);
const commands = z.strictObject({
  build: text.optional(), test: text.optional(), lint: text.optional(), format: text.optional(),
  unitBuild: text.optional(), unitTest: text.optional(), unitBoundaryCheck: text.optional(),
  testRunner: names.optional(), unitTestRunner: names.optional(),
});
const pack = z.strictObject({
  aliases: z.array(names).default([]), sourceExtension: extension.optional(),
  sourceExtensions: z.array(extension).default([]), defaultCommands: commands.prefault({}),
  unitRootBarrels: z.array(path).optional(), moduleEntryNames: z.array(path).optional(),
  gitignore: z.array(text).optional(), cacheSeed: z.array(path).optional(), testPatterns: z.array(text).optional(),
  lockfiles: z.array(path).optional(),
  manifest: names.optional(),
  cacheEnv: z.record(z.string().regex(/^[A-Z_][A-Z_0-9]*$/i), path).optional(),
});

function unique(values: string[], label: string, ctx: z.RefinementCtx) {
  if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', message: `Duplicate ${label}` });
}

const asset = z.strictObject({
  path, targetPath: path.optional(), kind: text.default('asset'), notes: text.optional(),
  role: z.enum(['deliverable', 'fixture', 'schema', 'reference']).optional(),
}).transform(item => {
  item.role ??= item.kind === 'fixture' || item.kind === 'schema' || item.kind === 'reference'
    ? item.kind : item.targetPath ? 'deliverable' : 'reference';
  return item;
}).refine(item => item.role !== 'deliverable' || !!item.targetPath, 'Deliverable assets require targetPath');

const indexer = z.strictObject({
  command: text.optional(),
  args: z.array(text).optional().refine(value => value === undefined || value.some(arg => arg.includes('{output}')),
    'Indexer args require {output}'),
  cwd: scope.optional(),
  timeoutMs: timeout.optional(),
  env: z.record(z.string().regex(/^[A-Z_][A-Z_0-9]*$/i), text).default({}),
});

const glob = text.refine(value => !value.startsWith('/') && !value.split('/').includes('..') &&
  !value.includes('\\') && !value.includes('\n'), 'Expected a relative POSIX glob');
const exclude = z.array(glob).default(['.git']).transform(patterns => {
  const entries = new Set<string>();
  for (const pattern of patterns) {
    const value = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
    if (/[*?[{]/.test(value)) entries.add(value);
    else {
      const directory = value.includes('/') ? value : `**/${value}`;
      entries.add(directory);
      entries.add(`${directory}/**`);
    }
  }
  return [...entries].sort();
});

const source = z.strictObject({
  path: text, language: z.union([names, z.array(names).min(1)]), languages: z.array(names).default([]),
  branch: text.default('main'), include: z.array(glob).min(1).default(['**/*']), exclude,
  entryPoints: z.array(path).default([]),
  buildProfiles: z.array(z.strictObject({
    name: id, defines: z.array(text.refine(value => !/[\r\n]/.test(value))).default([]),
    platform: text.optional(), notes: text.optional(),
  })).default([]),
  indexers: z.record(z.string().regex(/^[a-z0-9][a-z0-9.+#_-]*$/), indexer).default({}),
  assets: z.array(asset).default([]),
}).superRefine((value, ctx) => {
  unique(value.buildProfiles.map(profile => profile.name), 'build profile', ctx);
  unique(value.entryPoints, 'entry point', ctx);
  unique(value.assets.map(item => item.path), 'asset path', ctx);
  unique(value.assets.flatMap(item => item.role === 'deliverable' ? [item.targetPath!] : []), 'asset target', ctx);
}).transform(value => {
  const languages = [...new Set([value.language, ...value.languages].flat())];
  return { ...value, language: languages[0], languages };
});

const dependencies = strings.transform(values => [...new Set(values)].sort());
const policy = z.strictObject({
  apiCompatibility: z.enum(['idiomatic', 'strict', 'contract-defined']).default('idiomatic'),
  prohibitedDependencies: dependencies, allowedDependencies: dependencies, allowExternalDependencies: z.boolean().default(true),
  strictDeadCodeLint: z.boolean().default(true),
  waivers: z.array(z.strictObject({ id, scope: text, reason: text, approvedBy: text })).default([]),
}).superRefine((value, ctx) => {
  if (value.prohibitedDependencies.some(name => value.allowedDependencies.includes(name))) {
    ctx.addIssue({ code: 'custom', path: ['allowedDependencies'], message: 'Cannot allow a prohibited dependency' });
  }
  unique(value.waivers.map(item => item.id), 'waiver id', ctx);
});

const tier = z.enum(['fast', 'balanced', 'frontier']);
const effort = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional();
const context = z.literal('long_context').nullish();
const model = z.strictObject({ model: text, effort, context });
const override = z.strictObject({ tier: tier.optional(), model: text.optional(), effort, context });
const deepseekEfforts = new Set(['low', 'high', 'max']);
const antigravityEfforts = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
const deepseek = z.strictObject({
  auth: z.enum(['api-key', 'account']).default('api-key'), provider: text.optional(), profile: text.optional(),
  permissionMode: text.optional(), home: text.optional(), extraArgs: z.array(text).default([]),
}).prefault({});
const antigravity = z.strictObject({
  outputFormat: z.enum(['json', 'stream-json']).optional(),
  mode: z.enum(['accept-edits', 'auto', 'plan']).optional(),
  sandbox: z.boolean().optional(),
  dangerouslySkipPermissions: z.boolean().optional(),
  disableSlashCommands: z.boolean().optional(),
  noServer: z.boolean().optional(),
  printTimeout: text.optional(),
  extraArgs: z.array(text).default([]),
}).prefault({});
const agents = z.strictObject({
  runtime: z.enum(['copilot', 'claude-code', 'deepseek', 'antigravity', 'replay']).default('copilot'), cliCommand: text.optional(),
  replayDir: text.optional(), concurrency: positive.default(4), timeoutMs: timeout.default(600_000),
  inactivityTimeoutMs: timeout.optional(), progressTimeoutMs: timeout.optional(),
  transportRetries: retries.default(1), schemaRetries: retries.default(1),
  tiers: z.partialRecord(tier, model).default({}),
  byRole: z.partialRecord(role, override).default({}),
  retryEscalation: override.extend({ onAttempt: positive }).optional(), tokenBudget: positive.optional(),
  costOverrides: z.record(key, z.strictObject({
    input: price, output: price, cacheRead: price.optional(), cacheWrite: price.optional(),
  })).optional(), deepseek, antigravity,
}).superRefine((value, ctx) => {
  function invalid(path: string[], message: string) { ctx.addIssue({ code: 'custom', path, message }); }
  if (value.runtime === 'replay' && !value.replayDir) invalid(['replayDir'], 'Replay requires replayDir');
  if (value.runtime === 'replay' && value.cliCommand) invalid(['cliCommand'], 'Replay does not launch a CLI');
  if (value.runtime !== 'replay' && value.replayDir) invalid(['replayDir'], 'replayDir is only supported for replay');
  if (value.progressTimeoutMs && value.runtime !== 'copilot'
    && !(value.runtime === 'antigravity' && value.antigravity.outputFormat !== 'json')) {
    invalid(['progressTimeoutMs'], 'Requires Copilot or Antigravity stream-json');
  }
  if (value.runtime !== 'deepseek' && (value.deepseek.auth === 'account' || value.deepseek.provider
    || value.deepseek.profile || value.deepseek.permissionMode || value.deepseek.home
    || value.deepseek.extraArgs.length)) {
    invalid(['deepseek'], 'Requires DeepSeek runtime');
  }
  if (value.runtime !== 'antigravity' && (value.antigravity.outputFormat !== undefined
    || value.antigravity.mode !== undefined || value.antigravity.sandbox !== undefined
    || value.antigravity.dangerouslySkipPermissions !== undefined
    || value.antigravity.disableSlashCommands !== undefined || value.antigravity.noServer !== undefined
    || value.antigravity.printTimeout !== undefined || value.antigravity.extraArgs.length)) {
    invalid(['antigravity'], 'Requires Antigravity runtime');
  }
  function validate(route: z.infer<typeof override>, path: string[]) {
    if (!route.model && !route.tier && !route.effort && route.context === undefined) invalid(path, 'Empty route');
    if (value.runtime === 'claude-code' && (route.context || route.effort === 'none' || route.effort === 'minimal')) {
      invalid(path, 'Unsupported Claude context or effort');
    }
    if (value.runtime === 'deepseek' && route.context) invalid(path, 'Unsupported DeepSeek context');
    if (value.runtime === 'deepseek' && route.effort !== undefined && !deepseekEfforts.has(route.effort)) {
      invalid(path, 'Unsupported DeepSeek effort');
    }
    if (value.runtime === 'antigravity' && route.context) invalid(path, 'Unsupported Antigravity context');
    if (value.runtime === 'antigravity' && route.effort !== undefined && !antigravityEfforts.has(route.effort)) {
      invalid(path, 'Unsupported Antigravity effort');
    }
  }
  for (const [name, route] of Object.entries(value.tiers)) validate(route, ['tiers', name]);
  for (const [name, route] of Object.entries(value.byRole)) validate(route, ['byRole', name]);
  if (value.retryEscalation) validate(value.retryEscalation, ['retryEscalation']);
});

export const schema = z.strictObject({
  version: z.literal(2).default(2), projectName: id,
  guidance: z.union([text, z.array(text)]).default([]).transform(value => Array.isArray(value) ? value : [value]),
  requirements: z.array(z.strictObject({ id, description: text })).default([])
    .superRefine((value, ctx) => unique(value.map(item => item.id), 'requirement id', ctx)),
  source,
  target: z.strictObject({
    outputPath: text, language: names, commands: commands.prefault({}),
    git: z.strictObject({
      authorName: text.default('AAMF Migration Bot'), authorEmail: text.default('aamf@local.invalid'),
      autoInit: z.boolean().default(true),
    }).prefault({}),
  }),
  policy: policy.prefault({}),
  verification: z.strictObject({
    auditMode: z.enum(['risk-gated', 'every-task']).default('risk-gated'), sampleRate: z.number().min(0).max(1).default(0.15),
    maxTaskRetries: retries.default(3), maxUnitRetries: retries.default(2), maxAuditRounds: positive.default(2),
    maxFinalRetries: retries.default(3), maxConvergenceRounds: positive.max(50).default(15),
    stage4ParallelWidth: positive.max(8).default(3), maxApiEvolutionsPerUnit: retries.default(2),
    maxReplansPerUnit: retries.default(2), maxGlobalReplans: retries.default(10),
    canaryFanOutThreshold: positive.default(4), canaryCount: positive.default(1),
    offlineVerify: z.boolean().default(false), commandTimeoutMs: timeout.default(300_000),
  }).prefault({}),
  oracle: z.strictObject({
    captureCommand: text, verifyCommand: text, differentialCommand: text.optional(),
    timeoutMs: timeout.optional(), network: z.enum(['none', 'unix-socket']).optional(),
    assetsPath: path.optional(),
    loopbackListeners: z.array(z.strictObject({
      name: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/),
      host: z.literal('127.0.0.1').default('127.0.0.1'),
    })).nonempty().refine(
      listeners => new Set(listeners.map(listener => listener.name)).size === listeners.length,
      'Duplicate loopback listener name',
    ).optional(),
  }).optional(),
  agents: agents.prefault({}),
  pipeline: z.strictObject({
    stateDir: text.default('.aamf'), confinement: z.strictObject({ enabled: z.boolean().default(true) }).prefault({}),
    maxLinesPerTask: positive.default(1500), coalesceSmallTasks: z.boolean().default(true),
    wideUnit: z.strictObject({
      minParallelWidth: positive.default(3), minEstimatedLines: positive.default(10_000),
    }).prefault({}),
  }).prefault({}),
  languages: z.record(z.string().regex(/^[a-z0-9][a-z0-9.+#_-]*$/), pack).default({}),
});
export type Spec = z.infer<typeof schema>;
