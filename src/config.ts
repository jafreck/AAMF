import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { digest, globPath, id, immutable, isGlobPath, path, scope } from './contracts.ts';
import { containsPath, errorCode } from './platform.ts';

const positive = z.int().positive();
const timeout = positive.max(2_147_483_647);
const nonNegInt = z.int().nonnegative();
const text = z.string().regex(/\S/).refine(value => !value.includes('\0'), 'Unexpected NUL');
const langName = z.string().trim().regex(/^[a-zA-Z0-9.+#_-]+$/).toLowerCase();
const extension = z.string().regex(/^\.?[a-zA-Z0-9_+.-]*[a-zA-Z0-9_+]$/);
const envMap = z.record(z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/), text).default({});

function unique(values: readonly string[], label: string, ctx: z.RefinementCtx) {
  if (new Set(values).size !== values.length) {
    ctx.addIssue({ code: 'custom', message: `Duplicate ${label}` });
  }
}

const scopedCommandInput = z.union([
  text.transform(workspace => ({ workspace, unit: undefined as string | undefined })),
  z.strictObject({
    workspace: text.describe('Shell command executed against the entire target workspace.'),
    unit: text.optional().describe('Optional shell command scoped to a single migration unit (supports {unit}).'),
  }),
  z.literal(false),
]);

const formatCommandInput = z.union([
  text.transform(fix => ({ fix, check: undefined as string | undefined })),
  z.strictObject({
    fix: text.optional().describe('Shell command that formats target files in place.'),
    check: text.optional().describe('Shell command that verifies target formatting without modifying files.'),
  }).refine(
    value => Boolean(value.fix || value.check),
    'Format command requires fix or check',
  ),
  z.literal(false),
]);

const targetCommandsSchema = z.strictObject({
  build: scopedCommandInput.optional().describe('Build command string, { workspace, unit? } object, or false to disable build checks.'),
  test: scopedCommandInput.optional().describe('Test command string, { workspace, unit? } object, or false to disable test checks.'),
  lint: scopedCommandInput.optional().describe('Lint command string, { workspace, unit? } object, or false to disable lint checks.'),
  format: formatCommandInput.optional().describe('Formatter command string, { fix?, check? } object, or false to disable formatting.'),
});

const customLanguageSchema = z.strictObject({
  aliases: z.array(langName).default([]).describe('Alternative language names mapped to this language pack.'),
  extensions: z.array(extension).min(1).optional().describe('File extensions recognized for this language (e.g. [".ml", ".mli"]).'),
  ignorePatterns: z.array(text).optional().describe('Glob patterns ignored when scanning files for this language.'),
  build: scopedCommandInput.optional().describe('Default build command string, { workspace, unit? } object, or false.'),
  test: scopedCommandInput.optional().describe('Default test command string, { workspace, unit? } object, or false.'),
  lint: scopedCommandInput.optional().describe('Default lint command string, { workspace, unit? } object, or false.'),
  format: formatCommandInput.optional().describe('Default format command string, { fix?, check? } object, or false.'),
  lockfiles: z.array(path).optional().describe('Relative lockfile paths tracked and reconciled across concurrent merges.'),
  cacheEnv: z.record(z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/), path).optional().describe('Environment variables mapped to relative cache directories for offline toolchains.'),
}).describe('Custom or overridden LanguageAdapter definition for a language.');

const assetSchema = z.strictObject({
  path: globPath.describe('Relative POSIX path or glob pattern inside the source repository.'),
  targetPath: path.optional().describe('Destination path inside the target repository; required when role is "deliverable".'),
  role: z.enum(['deliverable', 'reference']).optional().describe('Whether the asset is copied into the target ("deliverable") or provided as read-only context ("reference").'),
  notes: text.optional().describe('Optional notes explaining how agents should use or transform this asset.'),
}).describe('Source asset entry matching a relative path or glob.').transform(item => ({
  ...item,
  role: item.role ?? (item.targetPath ? 'deliverable' as const : 'reference' as const),
})).superRefine((item, ctx) => {
  if (item.role === 'deliverable' && !item.targetPath) {
    ctx.addIssue({ code: 'custom', path: ['targetPath'], message: 'Deliverable assets require targetPath' });
  }
});

const indexerSchema = z.strictObject({
  command: text.optional().describe('Executable name or path overriding the built-in SCIP indexer.'),
  args: z.array(text).optional().refine(
    value => value === undefined || value.some(arg => arg.includes('{output}')),
    'Indexer args require {output}',
  ).describe('CLI arguments passed to the SCIP indexer; must include an "{output}" placeholder.'),
  cwd: scope.optional().describe('Relative subdirectory (or ".") inside the source repository where the indexer runs.'),
  timeoutMs: timeout.optional().describe('Maximum duration in milliseconds to wait for SCIP indexing to finish.'),
  env: envMap.describe('Additional environment variables passed to the SCIP indexer process.'),
}).describe('Custom SCIP indexer command configuration for a source language.');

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
  exclude: excludeGlobsSchema().describe('Additional relative POSIX globs or directories excluded only from SCIP indexing.'),
  indexers: z.record(z.string().regex(/^[a-z0-9][a-z0-9.+#_-]*$/), indexerSchema).default({}).describe('Per-language SCIP indexer overrides keyed by lowercase language identifier.'),
}).describe('Lore SCIP source indexing exclusions and per-language indexer overrides.');

const sourceSchema = z.strictObject({
  path: text.describe('Path to the source repository root, relative to the config file (bound to run identity).'),
  languages: z.union([langName, z.array(langName).min(1)]).transform(
    value => [...new Set(Array.isArray(value) ? value : [value])],
  ).describe('One or more source language identifiers to index and migrate (e.g. "python" or ["java", "scala"]).'),
  include: z.array(glob).min(1).default(['**/*']).describe('Relative POSIX glob patterns selecting source files to migrate.'),
  exclude: excludeGlobsSchema(['.git']).describe('Relative POSIX globs or directories excluded from migration.'),
  entryPoints: z.array(path).default([]).describe('Relative paths to key source entry points prioritized during planning and visualization.'),
  assets: z.array(assetSchema).prefault([]).describe('Non-code or auxiliary source files attached as reference context or copied as deliverables.'),
  indexing: sourceIndexingSchema.prefault({}),
}).describe('Source codebase location, language selection, file filters, assets, and SCIP indexing settings.').superRefine((value, ctx) => {
  unique(value.entryPoints, 'entry point', ctx);
  unique(value.assets.map(item => item.path), 'asset path', ctx);
  unique(
    value.assets.flatMap(item => item.role === 'deliverable' && item.targetPath ? [item.targetPath] : []),
    'asset target',
    ctx,
  );
});

export const oracleNetworkSchema = z.enum(['none', 'loopback', 'unix-socket']);
export type OracleNetwork = z.infer<typeof oracleNetworkSchema>;

export const oracleConfinementSchema = z.enum(['confined', 'none']);
export type OracleConfinement = z.infer<typeof oracleConfinementSchema>;

export const oracleServiceSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/).describe('Unique service name identifier.'),
  command: text.describe('Shell command used to start the background service.'),
  readyTimeoutMs: timeout.optional().describe('Maximum time in milliseconds to wait for the service to become ready.'),
  matchFilters: z.array(text).nonempty().optional().describe('Optional oracle filter patterns selecting when this service should run.'),
}).describe('Background service launched alongside oracle verification.');
export type OracleService = z.infer<typeof oracleServiceSchema>;

const oracleCommonFields = {
  timeoutMs: timeout.optional().describe('Maximum time in milliseconds allowed for an oracle verification run.'),
  readablePaths: z.array(text).optional().describe('Additional host paths mounted read-only into a confined oracle sandbox (must not overlap stateDir).'),
  network: oracleNetworkSchema.optional().describe('Network access granted to a confined oracle: "none", "loopback", or "unix-socket".'),
  confinement: oracleConfinementSchema.default('confined').describe('Sandbox confinement mode for oracle execution: "confined" or "none".'),
  services: z.array(oracleServiceSchema).nonempty().refine(
    services => new Set(services.map(item => item.name)).size === services.length,
    'Duplicate oracle service name',
  ).optional().describe('Background services started before the oracle runs (requires network: "loopback" when confined).'),
};

function refineOracleServices(
  value: { readonly services?: readonly OracleService[]; readonly confinement: OracleConfinement; readonly network?: OracleNetwork },
  ctx: z.RefinementCtx,
): void {
  if (value.services?.length && value.confinement !== 'none' && value.network !== 'loopback') {
    ctx.addIssue({
      code: 'custom',
      path: ['services'],
      message: 'oracle services require network: loopback when confined',
    });
  }
}

const manualOracleSchema = z.strictObject({
  command: text.describe('Shell command invoked to verify target behavior (receives $RAA_SOURCE_PATH with target cwd).'),
  ...oracleCommonFields,
}).describe('External verification oracle command and optional supporting services run against the target.').superRefine(refineOracleServices);

const managedOracleSchema = z.strictObject({
  dir: text.describe('Directory for the managed differential oracle repository, relative to the config file (must not overlap stateDir, source.path, or target.path).'),
  auto: z.union([z.literal(true), z.literal('certify-only')]).describe('Auto-build and certify the differential oracle (true), or certify an existing oracle without invoking agents ("certify-only").'),
  language: langName.default('typescript').describe('Language pack used to author and check the generated oracle harness (defaults to "typescript").'),
  sourceBuild: text.optional().describe('Optional shell command run once per source fingerprint in a read-only-source sandbox to build source artifacts into $RAA_SOURCE_BUILD_DIR.'),
  ...oracleCommonFields,
}).describe('Managed differential oracle directory built and certified as an integrated run stage.').superRefine(refineOracleServices);

const oracleSchema = z.union([manualOracleSchema, managedOracleSchema])
  .describe('External verification oracle command or managed differential oracle configuration.');

export type ManualOracleConfig = z.infer<typeof manualOracleSchema>;
export type ManagedOracleConfig = z.infer<typeof managedOracleSchema>;
export type OracleConfig = z.infer<typeof oracleSchema>;

export interface RuntimeOracleConfig {
  readonly command: string;
  readonly timeoutMs?: number;
  readonly readablePaths?: readonly string[];
  readonly managedReadablePaths?: readonly string[];
  readonly network?: OracleNetwork;
  readonly confinement: OracleConfinement;
  readonly services?: readonly OracleService[];
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export function isManagedOracle(oracle: OracleConfig | undefined): oracle is ManagedOracleConfig {
  return oracle !== undefined && 'dir' in oracle;
}

export function isManualOracle(oracle: OracleConfig | undefined): oracle is ManualOracleConfig {
  return oracle !== undefined && 'command' in oracle;
}

const targetSchema = z.strictObject({
  path: text.describe('Path to the target repository root, relative to the config file (bound to run identity).'),
  language: langName.describe('Target programming language identifier matching a built-in or custom language pack.'),
  commands: targetCommandsSchema.prefault({}).describe('Overrides for target build, test, lint, and format commands; set any command to false to disable it.'),
  oracle: oracleSchema.optional(),
  git: z.strictObject({
    autoInit: z.boolean().default(true).describe('Automatically initialize a Git repository at target.path if one does not exist.'),
  }).prefault({}).describe('Target Git repository management options.'),
}).describe('Target repository path, language, verification commands, optional oracle, and Git settings.');

const dependencyListSchema = z.array(text).min(1).transform(values => [...new Set(values)].sort());

const dependencyPolicySchema = z.union([
  z.enum(['allow-all', 'none']),
  z.strictObject({ allow: dependencyListSchema.describe('Allowlist of permitted external package names.') }),
  z.strictObject({ deny: dependencyListSchema.describe('Denylist of prohibited external package names.') }),
]).prefault('allow-all').describe('External dependency policy for the target codebase: "allow-all", "none", { allow }, or { deny }.');
export type DependencyPolicy = z.infer<typeof dependencyPolicySchema>;

const modelRouteSchema = z.strictObject({
  model: text.optional().describe('Model identifier passed to the selected agent runtime.'),
  effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional().describe('Reasoning effort level requested from the agent runtime.'),
  context: z.literal('long_context').nullish().describe('Context tier override: "long_context" enables Copilot\'s long-context tier; null resets to the standard context window.'),
}).refine(
  route => Boolean(route.model || route.effort || route.context !== undefined),
  'Model route must specify at least one setting',
);
export type ModelRoute = z.infer<typeof modelRouteSchema>;

const modelRouteInputSchema = z.union([
  text.transform((model): ModelRoute => ({ model })),
  modelRouteSchema,
]);

const agentsSchema = z.strictObject({
  runtime: z.enum(['copilot', 'claude-code', 'deepseek', 'antigravity']).default('antigravity').describe('Agent CLI runtime backend.'),
  cliCommand: text.optional().describe('Override executable name or path for the selected agent runtime CLI.'),
  extraArgs: z.array(text).default([]).describe('Additional CLI arguments forwarded to every agent runtime invocation.'),
  env: envMap.describe('Additional environment variables passed to agent runtime subprocesses.'),
  concurrency: positive.default(4).describe('Maximum number of concurrent agent tasks executed in parallel.'),
  timeoutMs: timeout.default(600_000).describe('Maximum wall-clock duration in milliseconds for a single agent invocation.'),
  inactivityTimeoutMs: timeout.optional().describe('Optional timeout in milliseconds when an agent produces no output activity.'),
  progressTimeoutMs: timeout.optional().describe('Optional timeout in milliseconds when an agent makes no observable workspace progress.'),
  transportRetries: nonNegInt.default(1).describe('Retry count for transient CLI transport or rate-limit failures.'),
  schemaRetries: nonNegInt.default(2).describe('Retry count when an agent returns output that fails structured schema validation.'),
  models: z.strictObject({
    default: modelRouteInputSchema.optional().describe('Default model name or route object used by all roles unless overridden.'),
    planner: modelRouteInputSchema.optional().describe('Model name or route object for the planner role.'),
    worker: modelRouteInputSchema.optional().describe('Model name or route object for the worker role.'),
    reviewer: modelRouteInputSchema.optional().describe('Model name or route object for the reviewer role.'),
    escalate: modelRouteSchema.extend({
      onAttempt: positive.describe('1-based attempt number at which to switch to this escalated model route.'),
    }).optional().describe('Model route override applied automatically starting on attempt onAttempt (e.g. a stronger model or Copilot long_context tier).'),
  }).prefault({}).describe('Per-role model routing and attempt escalation settings.'),
}).describe('Agent runtime selection, concurrency, timeouts, retry counts, and per-role model routing.');

export const schema = z.strictObject({
  $schema: z.string().optional().describe('Optional JSON Schema URI for editor validation and autocompletion; stripped on load.'),
  name: id.describe('Unique identifier for this migration run (bound to run identity).'),
  stateDir: text.default('.raa').describe('Directory where RAA stores SQLite state, Lore index, and run artifacts (bound to run identity).'),
  source: sourceSchema,
  target: targetSchema,
  guidance: z.union([text, z.array(text)]).default([]).transform(value => Array.isArray(value) ? value : [value]).describe('Global migration guidance string or list of instructions seeded into agent prompts.'),
  dependencies: dependencyPolicySchema,
  checks: z.strictObject({
    lint: z.enum(['hard', 'advisory', 'off']).default('advisory').describe('Lint check severity: "advisory", "hard" (cannot combine with target.commands.lint: false), or "off".'),
    autoFormat: z.boolean().default(true).describe('Automatically run the target formatter before verification checks.'),
    review: z.enum(['none', 'unit', 'task']).default('unit').describe('Agent code review cadence: "unit", "task", or "none".'),
    offline: z.boolean().default(false).describe('Run target toolchain commands in offline mode using language cache settings.'),
    timeoutMs: timeout.default(300_000).describe('Default timeout in milliseconds for target build, test, lint, and format checks.'),
  }).prefault({}).describe('Verification policy controlling linting, formatting, code review, offline mode, and check timeouts.'),
  planning: z.strictObject({
    maxUnitFiles: positive.default(100).describe('Maximum number of source files assigned to a single migration unit.'),
    maxUnitLines: positive.default(25_000).describe('Maximum number of source lines assigned to a single migration unit.'),
  }).prefault({}).describe('Unit decomposition sizing limits used during migration planning.'),
  budgets: z.strictObject({
    maxRepairAttempts: nonNegInt.default(3).describe('Maximum repair attempts per failing task or unit before exhausting the budget.'),
    maxReviewRounds: nonNegInt.default(2).describe('Maximum review-and-fix rounds per reviewed unit or task.'),
    maxReplans: nonNegInt.default(5).describe('Maximum dynamic planner revisions allowed during a migration run.'),
    onExhausted: z.enum(['pause', 'continue']).default('pause').describe('Action when repair or review budget is exhausted: "pause" the run or "continue".'),
    tokenBudget: positive.optional().describe('Optional hard cap on total tokens consumed across agent calls before pausing.'),
  }).prefault({}).describe('Retry, review, replan, and token limits governing bounded migration loops.'),
  agents: agentsSchema.prefault({}),
  languages: z.record(z.string().regex(/^[a-z0-9][a-z0-9.+#_-]*$/), customLanguageSchema).prefault({}).describe('Custom or overridden language pack definitions keyed by lowercase language identifier.'),
}).superRefine((value, ctx) => {
  if (value.checks.lint === 'hard' && value.target.commands.lint === false) {
    ctx.addIssue({
      code: 'custom',
      path: ['checks', 'lint'],
      message: 'checks.lint cannot be "hard" when target.commands.lint is false',
    });
  }
}).transform(({ $schema: _schema, ...spec }) => spec).describe('Configuration for a Rewrite Almost Anything (RAA) codebase migration.');

export function generateConfigJsonSchema(): z.core.JSONSchema.BaseSchema {
  const { $schema: draft, ...rest } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  return {
    $schema: draft,
    $id: 'https://raw.githubusercontent.com/jafreck/RewriteAlmostAnything/main/config.schema.json',
    title: 'RAA Migration Configuration',
    ...rest,
  };
}

export type Spec = z.infer<typeof schema>;

export class ConfigurationError extends Error {
  readonly code = 'INVALID_CONFIGURATION';
  readonly issues: readonly { path: PropertyKey[]; message: string }[];
  constructor(issues: readonly { path: PropertyKey[]; message: string }[]) {
    super(`Invalid configuration: ${issues.map(item => `${item.path.join('.')}: ${item.message}`).join('; ')}`);
    this.name = 'ConfigurationError';
    this.issues = issues.map(({ path: issuePath, message }) => ({ path: issuePath, message }));
  }
}

function isMissingEntry(target: string): boolean {
  try {
    lstatSync(target);
    return false;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return true;
    throw error;
  }
}

export function absolute(root: string, value: string): string {
  const target = resolve(root, value);
  try {
    return realpathSync(target);
  } catch (error) {
    const parent = dirname(target);
    if (parent === target || errorCode(error) !== 'ENOENT' || !isMissingEntry(target)) throw error;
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

export function parseConfig(input: unknown, baseDir = process.cwd()): Spec {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ConfigurationError(parsed.error.issues);
  const spec = parsed.data;
  spec.source.path = absolute(baseDir, spec.source.path);
  spec.target.path = absolute(baseDir, spec.target.path);
  spec.stateDir = absolute(baseDir, spec.stateDir);
  if (isManagedOracle(spec.target.oracle)) {
    const oracleDir = absolute(baseDir, spec.target.oracle.dir);
    for (const [label, root] of [
      ['stateDir', spec.stateDir],
      ['source.path', spec.source.path],
      ['target.path', spec.target.path],
    ] as const) {
      if (containsPath(root, oracleDir) || containsPath(oracleDir, root)) {
        throw new ConfigurationError([{
          path: ['target', 'oracle', 'dir'],
          message: `Oracle dir cannot overlap ${label}: ${oracleDir}`,
        }]);
      }
    }
    spec.target.oracle.dir = oracleDir;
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
  return immutable(spec);
}

export const database = (spec: Pick<Spec, 'stateDir'>) => join(spec.stateDir, 'run.db');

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
