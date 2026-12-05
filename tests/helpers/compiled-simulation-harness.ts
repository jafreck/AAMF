import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type {
  AgentContext,
  AgentInvocation,
  AgentResult,
  CompilationUnit,
} from '../../src/agents/types.js';
import type { SourceBuildProfile, SourceNonCodeAsset } from '../../src/config/schema.js';
import { getOutputSchema } from '../../src/agents/registry.js';
import type { RuntimeAgentLauncher } from '../../src/core/runtime.js';

const REPO_ROOT = process.cwd();
const LOCAL_TSC_BIN = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsc');
const execFile = promisify(execFileCallback);

export interface CompiledFixtureOptions {
  projectName?: string;
  executionMode?: 'per-task' | 'sync-epoch';
  maxParallelAgents?: number;
  maxRetriesPerTask?: number;
  git?: boolean;
  idiomaticRefactor?: boolean;
  withOracle?: boolean;
  withLint?: boolean;
  interfaceContracts?: boolean;
  buildProfiles?: SourceBuildProfile[];
  nonCodeAssets?: SourceNonCodeAsset[];
  unitVerifyCommands?: Record<string, string>;
  policyCommand?: string;
  /** Convenience flag to attach a real executable `core` unit milestone oracle script. */
  withCoreUnitOracle?: boolean;
  /** Convenience flag to attach a real executable policy check script as `oracle.policyCommand`. */
  withPolicyCommand?: boolean;
  onTaskExhaustion?: 'halt' | 'quarantine';
  epochControl?: {
    levelsPerSync?: number;
    testEveryNEpochs?: number;
    preferCompilationUnitClosure?: boolean;
    maxConvergenceIterations?: number;
  };
}

export interface CompiledFixture {
  root: string;
  sourceDir: string;
  targetDir: string;
  scriptsDir: string;
  configPath: string;
  projectName: string;
  buildCommand: string;
  testCommand: string;
  lintCommand: string;
  oracleLogPath: string;
}

export interface InvocationTrace {
  startSeq: number;
  endSeq: number;
  invocation: AgentInvocation;
  context: AgentContext;
}

export interface CompiledScriptedLauncherOptions {
  /** Optional hook returning an error message to fail an invocation. */
  fail?: (
    invocation: AgentInvocation,
    context: AgentContext,
    attemptIndex: number,
  ) => string | undefined;
  /** Optional hook to run custom side effects (e.g. write broken code or trigger cancel). */
  beforeComplete?: (
    invocation: AgentInvocation,
    context: AgentContext,
    attemptIndex: number,
  ) => Promise<void> | void;
  /** Optional override for structured output. */
  structuredOutput?: (
    invocation: AgentInvocation,
    context: AgentContext,
    attemptIndex: number,
    defaultOutput: Record<string, unknown>,
  ) => Record<string, unknown> | undefined;
  /** Optional hook to write custom files instead of the default generated code for an invocation. */
  customWrite?: (
    invocation: AgentInvocation,
    context: AgentContext,
    attemptIndex: number,
  ) => Promise<string[] | undefined> | string[] | undefined;
}

export async function gitExec(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFile('git', args, { cwd, encoding: 'utf-8' });
  return result.stdout.trim();
}

export async function initTargetGitRepo(targetDir: string): Promise<string> {
  await mkdir(targetDir, { recursive: true });
  await gitExec(targetDir, 'init', '--quiet');
  await gitExec(targetDir, 'config', 'user.name', 'AAMF Simulation');
  await gitExec(targetDir, 'config', 'user.email', 'aamf-sim@local.invalid');
  await writeFile(join(targetDir, '.gitignore'), 'node_modules/\ndist/\n*.tsbuildinfo\n', 'utf-8');
  await writeFile(join(targetDir, 'README.md'), '# Target Repo Baseline\n', 'utf-8');
  await gitExec(targetDir, 'add', '-A');
  await gitExec(targetDir, 'commit', '--quiet', '-m', 'chore: baseline target repo');
  return await gitExec(targetDir, 'rev-parse', 'HEAD');
}

function createBuildScriptSource(): string {
  return `import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const tscBin = ${JSON.stringify(LOCAL_TSC_BIN)};

function hasTsFiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (hasTsFiles(full)) return true;
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      return true;
    }
  }
  return false;
}

const cwd = process.cwd();
const packages = ['packages/core', 'packages/app'];
const populated = packages.filter((pkg) => hasTsFiles(join(cwd, pkg, 'src')));

if (populated.length === 0) {
  process.exit(0);
}

if (populated.length === packages.length) {
  execFileSync(tscBin, ['-b', '--force'], { cwd, stdio: 'inherit' });
} else {
  for (const pkg of populated) {
    execFileSync(tscBin, ['-b', '--force', pkg], { cwd, stdio: 'inherit' });
  }
}
`;
}

function createTestScriptSource(): string {
  return `import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

function collectTests(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTests(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
      out.push(full);
    }
  }
  return out;
}

const testFiles = collectTests(join(process.cwd(), 'tests')).sort();
if (testFiles.length === 0) {
  console.error('No compiled test files found under tests/');
  process.exit(1);
}
execFileSync(process.execPath, ['--test', '--test-isolation=none', ...testFiles], { cwd: process.cwd(), stdio: 'inherit' });
`;
}

function createLintScriptSource(): string {
  return `import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const FORBIDDEN = [/\\bTODO\\b/, /\\bFIXME\\b/, /\\bunimplemented\\b/i, /:\\s*any\\b/, /\\bas\\s+any\\b/];

function collectTs(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'dist' || entry.name === 'node_modules') continue;
      collectTs(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

const files = collectTs(join(process.cwd(), 'packages'));
const violations = [];
for (const file of files) {
  const lines = readFileSync(file, 'utf-8').split(/\\r?\\n/);
  lines.forEach((line, index) => {
    for (const pattern of FORBIDDEN) {
      if (pattern.test(line)) {
        violations.push(\`\${file}:\${index + 1}: matched forbidden pattern \${pattern}\`);
      }
    }
  });
}

if (violations.length > 0) {
  console.error(violations.join('\\n'));
  process.exit(1);
}
`;
}

function createOracleVerifyScriptSource(oracleLogPath: string): string {
  return `import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const oracleDir = process.env.AAMF_ORACLE_DIR;
if (!oracleDir) {
  console.error('AAMF_ORACLE_DIR is not set');
  process.exit(1);
}

const boundsPath = join(process.cwd(), 'packages', 'core', 'src', 'core', 'bounds.ts');
const boundsSource = existsSync(boundsPath) ? readFileSync(boundsPath, 'utf-8') : '';
appendFileSync(
  ${JSON.stringify(oracleLogPath)},
  JSON.stringify({
    kind: 'verify',
    hasIdiomaticBounds: boundsSource.includes('Math.min('),
  }) + '\\n',
  'utf-8',
);

const expectedPath = join(oracleDir, 'expected.txt');
const actualPath = join(oracleDir, 'actual.txt');
const expected = readFileSync(expectedPath, 'utf-8').trim();
const actual = execFileSync(
  process.execPath,
  [join(process.cwd(), 'packages', 'app', 'dist', 'app', 'cli.js')],
  { cwd: process.cwd(), encoding: 'utf-8' },
).trim();

writeFileSync(actualPath, actual + '\\n', 'utf-8');

if (actual !== expected) {
  console.error(\`Oracle mismatch!\\nExpected: \${expected}\\nActual:   \${actual}\`);
  process.exit(1);
}
`;
}

function createCoreUnitOracleScriptSource(oracleLogPath: string): string {
  return `import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const cwd = process.cwd();
const coreIndex = join(cwd, 'packages', 'core', 'dist', 'index.js');
const appCli = join(cwd, 'packages', 'app', 'dist', 'app', 'cli.js');
const appCliExists = existsSync(appCli);

const mod = await import(pathToFileURL(coreIndex).href);
if (mod.add(3, 4) !== 7 || mod.multiply(5, 7) !== 35 || mod.clamp(42, 0, 20) !== 20 || !mod.isEven(12) || !mod.isOdd(35)) {
  console.error('Core unit milestone oracle check failed');
  process.exit(1);
}

appendFileSync(
  ${JSON.stringify(oracleLogPath)},
  JSON.stringify({
    kind: 'unit-verify',
    unitId: process.env.AAMF_UNIT_ID ?? 'core',
    appCliExists,
  }) + '\\n',
  'utf-8',
);
`;
}

function createPolicyScriptSource(oracleLogPath: string): string {
  return `import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const cwd = process.cwd();
const boundsPath = join(cwd, 'packages', 'core', 'src', 'core', 'bounds.ts');
const boundsSource = existsSync(boundsPath) ? readFileSync(boundsPath, 'utf-8') : '';

function collectTs(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'dist' || entry.name === 'node_modules') continue;
      collectTs(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

const tsFiles = collectTs(join(cwd, 'packages'));
for (const file of tsFiles) {
  const src = readFileSync(file, 'utf-8');
  if (/\\bunsafe\\b|:\\s*any\\b|\\bas\\s+any\\b/.test(src)) {
    console.error(\`Policy violation in \${file}\`);
    process.exit(1);
  }
}

appendFileSync(
  ${JSON.stringify(oracleLogPath)},
  JSON.stringify({
    kind: 'policy',
    unitId: process.env.AAMF_UNIT_ID ?? null,
    fileCount: tsFiles.length,
    hasIdiomaticBounds: boundsSource.includes('Math.min('),
  }) + '\\n',
  'utf-8',
);
`;
}

/**
 * Create a multi-file, multi-unit Python source fixture + real TypeScript build,
 * `node --test`, lint, and differential oracle scripts.
 */
export async function createCompiledSimulationFixture(
  options: CompiledFixtureOptions = {},
): Promise<CompiledFixture> {
  const projectName = options.projectName ?? 'compiled-sim';
  const root = await realpath(await mkdtemp(join(tmpdir(), `aamf-${projectName}-`)));
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  const scriptsDir = join(root, 'scripts');

  await mkdir(join(sourceDir, 'core'), { recursive: true });
  await mkdir(join(sourceDir, 'app'), { recursive: true });
  await mkdir(join(sourceDir, 'excluded'), { recursive: true });
  await mkdir(scriptsDir, { recursive: true });

  // Unit `core`: mutual-recursion SCC (is_even <-> is_odd), independent leaf (clamp), math_ops calling both.
  await writeFile(
    join(sourceDir, 'core', 'parity.py'),
    [
      'def is_even(n: int) -> bool:',
      '    value = abs(n)',
      '    if value == 0:',
      '        return True',
      '    return is_odd(value - 1)',
      '',
      '',
      'def is_odd(n: int) -> bool:',
      '    value = abs(n)',
      '    if value == 0:',
      '        return False',
      '    return is_even(value - 1)',
      '',
    ].join('\n'),
    'utf-8',
  );

  await writeFile(
    join(sourceDir, 'core', 'bounds.py'),
    [
      'def clamp(value: int, low: int, high: int) -> int:',
      '    if value < low:',
      '        return low',
      '    if value > high:',
      '        return high',
      '    return value',
      '',
    ].join('\n'),
    'utf-8',
  );

  await writeFile(
    join(sourceDir, 'core', 'math_ops.py'),
    [
      'from core.bounds import clamp',
      'from core.parity import is_even',
      '',
      '',
      'def add(a: int, b: int) -> int:',
      '    return a + b',
      '',
      '',
      'def multiply(a: int, b: int) -> int:',
      '    total = a * b',
      '    bounded = clamp(total, -1000, 1000)',
      '    return bounded if is_even(bounded) else bounded',
      '',
    ].join('\n'),
    'utf-8',
  );

  // Unit `app`: formatter importing core symbols + CLI entrypoint producing deterministic JSON.
  await writeFile(
    join(sourceDir, 'app', 'formatter.py'),
    [
      'from core.bounds import clamp',
      'from core.math_ops import add, multiply',
      'from core.parity import is_even, is_odd',
      '',
      '',
      'def format_report(a: int, b: int) -> dict[str, object]:',
      '    total = add(a, b)',
      '    product = multiply(a, b)',
      '    bounded = clamp(product, 0, 20)',
      '    return {',
      '        "sum": total,',
      '        "product": product,',
      '        "bounded": bounded,',
      '        "productEven": is_even(product),',
      '        "productOdd": is_odd(product),',
      '    }',
      '',
    ].join('\n'),
    'utf-8',
  );

  await writeFile(
    join(sourceDir, 'app', 'cli.py'),
    [
      'import json',
      'from app.formatter import format_report',
      '',
      '',
      'def run_cli() -> str:',
      '    reports = [',
      '        format_report(3, 4),',
      '        format_report(5, 7),',
      '    ]',
      '    return json.dumps(reports, sort_keys=True, separators=(",", ":"))',
      '',
      '',
      'if __name__ == "__main__":',
      '    print(run_cli())',
      '',
    ].join('\n'),
    'utf-8',
  );

  await writeFile(
    join(sourceDir, 'excluded', 'ignored.py'),
    'EXCLUDED_SECRET = "must-not-be-indexed"\n',
    'utf-8',
  );

  // Materialize any declared non-code assets inside sourceDir so preflight verifies them.
  for (const asset of options.nonCodeAssets ?? []) {
    const assetPath = isAbsolute(asset.path) ? asset.path : join(sourceDir, asset.path);
    await mkdir(dirname(assetPath), { recursive: true });
    await writeFile(assetPath, JSON.stringify({ asset: asset.path, kind: asset.kind }, null, 2) + '\n', 'utf-8');
  }

  await gitExec(sourceDir, 'init', '--quiet');
  await gitExec(sourceDir, 'config', 'user.name', 'AAMF Simulation');
  await gitExec(sourceDir, 'config', 'user.email', 'aamf-sim@local.invalid');
  await gitExec(sourceDir, 'add', '-A');
  await gitExec(sourceDir, 'commit', '--quiet', '-m', 'chore: python source fixture');

  const oracleLogPath = join(root, 'oracle-events.jsonl');
  const buildScript = join(scriptsDir, 'build.mjs');
  const testScript = join(scriptsDir, 'test.mjs');
  const lintScript = join(scriptsDir, 'lint.mjs');
  const oracleVerifyScript = join(scriptsDir, 'oracle-verify.mjs');
  const coreUnitOracleScript = join(scriptsDir, 'core-unit-oracle.mjs');
  const policyScript = join(scriptsDir, 'policy-check.mjs');

  await writeFile(buildScript, createBuildScriptSource(), 'utf-8');
  await writeFile(testScript, createTestScriptSource(), 'utf-8');
  await writeFile(lintScript, createLintScriptSource(), 'utf-8');
  await writeFile(oracleVerifyScript, createOracleVerifyScriptSource(oracleLogPath), 'utf-8');
  await writeFile(coreUnitOracleScript, createCoreUnitOracleScriptSource(oracleLogPath), 'utf-8');
  await writeFile(policyScript, createPolicyScriptSource(oracleLogPath), 'utf-8');

  const buildCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(buildScript)}`;
  const testCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(testScript)}`;
  const lintCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(lintScript)}`;
  const oracleVerifyCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(oracleVerifyScript)}`;
  const coreUnitOracleCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(coreUnitOracleScript)}`;
  const defaultPolicyCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(policyScript)}`;

  const resolvedUnitVerifyCommands: Record<string, string> | undefined =
    options.unitVerifyCommands || options.withCoreUnitOracle
      ? {
          ...(options.withCoreUnitOracle ? { core: coreUnitOracleCommand } : {}),
          ...(options.unitVerifyCommands ?? {}),
        }
      : undefined;
  const resolvedPolicyCommand = options.policyCommand ?? (options.withPolicyCommand ? defaultPolicyCommand : undefined);
  const includeOracle =
    options.withOracle !== false || Boolean(resolvedUnitVerifyCommands) || Boolean(resolvedPolicyCommand);

  const config: Record<string, unknown> = {
    projectName,
    source: {
      path: './source',
      language: 'python',
      entryPoints: ['app/cli.py'],
      excludePatterns: ['excluded/**'],
      ...(options.buildProfiles?.length ? { buildProfiles: options.buildProfiles } : {}),
      ...(options.nonCodeAssets?.length ? { nonCodeAssets: options.nonCodeAssets } : {}),
    },
    target: {
      language: 'typescript',
      framework: 'none',
      outputPath: './target',
      buildCommand,
      testCommand,
      ...(options.withLint !== false ? { lintCommand } : {}),
      git: {
        enabled: options.git ?? false,
        autoInit: true,
        commitPerTask: true,
        allowEmptyTaskCommits: false,
      },
    },
    ...(includeOracle
      ? {
          oracle: {
            ...(options.withOracle !== false
              ? {
                  captureCommand: 'PYTHONPATH=. python3 app/cli.py > "$AAMF_ORACLE_DIR/expected.txt"',
                  verifyCommand: oracleVerifyCommand,
                }
              : {}),
            ...(resolvedPolicyCommand ? { policyCommand: resolvedPolicyCommand } : {}),
            ...(resolvedUnitVerifyCommands ? { unitVerifyCommands: resolvedUnitVerifyCommands } : {}),
            timeout: 30_000,
          },
        }
      : {}),
    agent: {
      runtime: 'copilot',
      // Real executable on PATH so runtime.preflight() reports ready: true;
      // never actually spawned because createAgentLauncher injects our deterministic launcher.
      cliCommand: process.execPath,
      model: 'claude-sonnet-4',
      timeout: 30_000,
      invocationDelayMs: 0,
      rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0 },
    },
    kb: {
      reuse: false,
      logLevel: 'error',
      embeddings: { enabled: false },
      execution: { allowSubprocessExecution: true },
    },
    execution: {
      maxParallelAgents: options.maxParallelAgents ?? 2,
      maxRetriesPerTask: options.maxRetriesPerTask ?? 1,
      buildConcurrency: 1,
    },
    pipeline: {
      maxLinesPerTask: 500,
      ...(options.interfaceContracts ? { interfaceContracts: { enabled: true } } : {}),
      migration: {
        mode: options.executionMode ?? 'per-task',
        qualityPolicy: 'strict',
        ...(options.epochControl ? { epochs: options.epochControl } : {}),
        ...(options.onTaskExhaustion ? { onTaskExhaustion: options.onTaskExhaustion } : {}),
      },
      idiomaticRefactor: {
        enabled: options.idiomaticRefactor ?? true,
        maxIterations: 1,
      },
    },
    environment: { inheritShellPath: false, extraPath: [] },
  };

  const configPath = join(root, 'migration.config.json');
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');

  return {
    root,
    sourceDir,
    targetDir,
    scriptsDir,
    configPath,
    projectName,
    buildCommand,
    testCommand,
    lintCommand,
    oracleLogPath,
  };
}

// ─── Real Compiled TypeScript Implementations ────────────────────────────────

export const TS_SOURCES: Record<string, string> = {
  'packages/core/src/core/parity.ts': [
    'export function isEven(n: number): boolean {',
    '  const value = Math.abs(Math.trunc(n));',
    '  if (value === 0) return true;',
    '  return isOdd(value - 1);',
    '}',
    '',
    'export function isOdd(n: number): boolean {',
    '  const value = Math.abs(Math.trunc(n));',
    '  if (value === 0) return false;',
    '  return isEven(value - 1);',
    '}',
    '',
  ].join('\n'),

  'packages/core/src/core/bounds.ts': [
    'export function clamp(value: number, low: number, high: number): number {',
    '  if (value < low) {',
    '    return low;',
    '  }',
    '  if (value > high) {',
    '    return high;',
    '  }',
    '  return value;',
    '}',
    '',
  ].join('\n'),

  'packages/core/src/core/math_ops.ts': [
    "import { clamp } from './bounds.js';",
    "import { isEven } from './parity.js';",
    '',
    'export function add(a: number, b: number): number {',
    '  return a + b;',
    '}',
    '',
    'export function multiply(a: number, b: number): number {',
    '  const total = a * b;',
    '  const bounded = clamp(total, -1000, 1000);',
    '  return isEven(bounded) ? bounded : bounded;',
    '}',
    '',
  ].join('\n'),

  'packages/core/src/index.ts': [
    "export { isEven, isOdd } from './core/parity.js';",
    "export { clamp } from './core/bounds.js';",
    "export { add, multiply } from './core/math_ops.js';",
    '',
  ].join('\n'),

  'packages/app/src/app/formatter.ts': [
    "import { add, clamp, isEven, isOdd, multiply } from '../../../core/dist/index.js';",
    '',
    'export interface ReportRecord {',
    '  sum: number;',
    '  product: number;',
    '  bounded: number;',
    '  productEven: boolean;',
    '  productOdd: boolean;',
    '}',
    '',
    'export function formatReport(a: number, b: number): ReportRecord {',
    '  const total = add(a, b);',
    '  const product = multiply(a, b);',
    '  const bounded = clamp(product, 0, 20);',
    '  return {',
    '    sum: total,',
    '    product,',
    '    bounded,',
    '    productEven: isEven(product),',
    '    productOdd: isOdd(product),',
    '  };',
    '}',
    '',
  ].join('\n'),

  'packages/app/src/app/cli.ts': [
    "import { formatReport } from './formatter.js';",
    '',
    'declare const console: { log(message: string): void };',
    'declare const process: { argv: readonly string[] };',
    '',
    'export function runCli(): string {',
    '  const reports = [formatReport(3, 4), formatReport(5, 7)];',
    '  return JSON.stringify(',
    '    reports.map((record) =>',
    '      Object.fromEntries(',
    '        Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),',
    '      ),',
    '    ),',
    '  );',
    '}',
    '',
    "if (process.argv[1]?.endsWith('cli.js')) {",
    '  console.log(runCli());',
    '}',
    '',
  ].join('\n'),
};

export const IDIOMATIC_BOUNDS_TS = [
  'export function clamp(value: number, low: number, high: number): number {',
  '  return Math.min(Math.max(value, low), high);',
  '}',
  '',
].join('\n');

function buildUnitTestSource(targetRelPath: string): string {
  if (targetRelPath.endsWith('core/parity.ts')) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { isEven, isOdd } from '../packages/core/dist/core/parity.js';",
      '',
      "test('parity mutual recursion', () => {",
      '  assert.equal(isEven(0), true);',
      '  assert.equal(isEven(6), true);',
      '  assert.equal(isEven(7), false);',
      '  assert.equal(isOdd(5), true);',
      '  assert.equal(isOdd(-4), false);',
      '});',
      '',
    ].join('\n');
  }
  if (targetRelPath.endsWith('core/bounds.ts')) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { clamp } from '../packages/core/dist/core/bounds.js';",
      '',
      "test('clamp bounds', () => {",
      '  assert.equal(clamp(-5, 0, 10), 0);',
      '  assert.equal(clamp(4, 0, 10), 4);',
      '  assert.equal(clamp(42, 0, 10), 10);',
      '});',
      '',
    ].join('\n');
  }
  if (targetRelPath.endsWith('core/math_ops.ts')) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { add, multiply } from '../packages/core/dist/core/math_ops.js';",
      '',
      "test('math ops', () => {",
      '  assert.equal(add(3, 4), 7);',
      '  assert.equal(multiply(5, 7), 35);',
      '});',
      '',
    ].join('\n');
  }
  if (targetRelPath.endsWith('app/formatter.ts')) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { formatReport } from '../packages/app/dist/app/formatter.js';",
      '',
      "test('formatReport', () => {",
      '  assert.deepEqual(formatReport(3, 4), {',
      '    sum: 7,',
      '    product: 12,',
      '    bounded: 12,',
      '    productEven: true,',
      '    productOdd: false,',
      '  });',
      '});',
      '',
    ].join('\n');
  }
  return [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runCli } from '../packages/app/dist/app/cli.js';",
    '',
    "test('runCli output', () => {",
    '  const parsed = JSON.parse(runCli());',
    '  assert.equal(parsed.length, 2);',
    '  assert.equal(parsed[0].sum, 7);',
    '  assert.equal(parsed[1].bounded, 20);',
    '});',
    '',
  ].join('\n');
}

export const E2E_WORKFLOW_TEST_SOURCE = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { formatReport } from '../../packages/app/dist/app/formatter.js';",
  "import { runCli } from '../../packages/app/dist/app/cli.js';",
  '',
  "test('e2e workflow matches expected records', () => {",
  '  const report = formatReport(5, 7);',
  '  assert.equal(report.bounded, 20);',
  '  assert.equal(report.productOdd, true);',
  '  const cliJson = JSON.parse(runCli());',
  '  assert.equal(cliJson.length, 2);',
  '  assert.equal(cliJson[0].productEven, true);',
  '  assert.equal(cliJson[1].product, 35);',
  '});',
  '',
].join('\n');

export const COMPILATION_UNITS: CompilationUnit[] = [
  {
    id: 'core',
    name: 'Core Math & Parity',
    targetPath: 'packages/core',
    sourceFiles: ['core/parity.py', 'core/bounds.py', 'core/math_ops.py'],
    dependsOn: [],
  },
  {
    id: 'app',
    name: 'App Formatter & CLI',
    targetPath: 'packages/app',
    sourceFiles: ['app/formatter.py', 'app/cli.py'],
    dependsOn: ['core'],
  },
];

/**
 * Deterministic, zero-network scripted launcher that emits real compiling
 * strict ESM TypeScript, real `node:test` unit & E2E suites, compilation units,
 * competing strategies, and idiomatic refactors.
 */
export class CompiledScriptedLauncher implements RuntimeAgentLauncher {
  readonly invocations: AgentInvocation[] = [];
  readonly traces: InvocationTrace[] = [];
  private seq = 0;

  constructor(private readonly options: CompiledScriptedLauncherOptions = {}) {}

  async init(): Promise<void> {}

  getResolvedPath(): string | undefined {
    return undefined;
  }

  async launchAgent(invocation: AgentInvocation): Promise<AgentResult> {
    const context = JSON.parse(await readFile(invocation.contextPath, 'utf-8')) as AgentContext;
    const attemptIndex = this.invocations.length;
    const startSeq = ++this.seq;
    this.invocations.push(invocation);

    await this.options.beforeComplete?.(invocation, context, attemptIndex);

    const failure = this.options.fail?.(invocation, context, attemptIndex);
    if (failure) {
      const endSeq = ++this.seq;
      this.traces.push({ startSeq, endSeq, invocation, context });
      return this.buildResult(invocation, {
        success: false,
        exitCode: 1,
        error: failure,
        structuredOutput: { status: 'failed', ...(context.taskId ? { taskId: context.taskId } : {}) },
      });
    }

    const customFiles = await this.options.customWrite?.(invocation, context, attemptIndex);
    const outputFiles = customFiles ?? (await this.writeDefaultArtifacts(context));
    const defaultOutput = this.defaultStructuredOutput(invocation, context);
    const structuredOutput =
      this.options.structuredOutput?.(invocation, context, attemptIndex, defaultOutput) ?? defaultOutput;

    const endSeq = ++this.seq;
    this.traces.push({ startSeq, endSeq, invocation, context });

    return this.buildResult(invocation, {
      success: true,
      exitCode: 0,
      outputFiles,
      structuredOutput,
    });
  }

  private async writeDefaultArtifacts(context: AgentContext): Promise<string[]> {
    const outputFiles: string[] = [];
    const write = async (filePath: string, content: string): Promise<void> => {
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, content, 'utf-8');
      outputFiles.push(filePath);
    };

    const targetRoot = context.config.target.outputPath;

    switch (context.agent) {
      case 'knowledge-builder': {
        const kbDir = context.outputPath!;
        await write(join(kbDir, 'index.md'), '# Knowledge Base Index\n\n- Core\n- App\n');
        await write(join(kbDir, 'architecture.md'), '# Architecture\n\nTwo units: `core` and `app`.\n');
        await write(join(kbDir, 'patterns.md'), '# Patterns\n\nMutual recursion in `parity.py`.\n');
        await write(join(kbDir, 'integrations.md'), '# Integrations\n\nCLI prints JSON to stdout.\n');
        await write(join(kbDir, 'modules', 'core.md'), '# Core Module\n\nParity, bounds, and math_ops.\n');
        await write(join(kbDir, 'modules', 'app.md'), '# App Module\n\nFormatter and CLI entrypoint.\n');
        break;
      }

      case 'migration-planner': {
        const planningDir = context.outputPath!;
        await write(join(planningDir, 'strategy.md'), '# Migration Strategy\n\nMigrate `core` then `app`.\n');
        await write(
          join(planningDir, 'competing-strategies.md'),
          '# Competing Strategies\n\n## Strategy A\nBottom-up multi-package workspace.\n\n## Strategy B\nSingle monolith.\n',
        );
        await write(
          join(planningDir, 'compilation-units.json'),
          `${JSON.stringify(COMPILATION_UNITS, null, 2)}\n`,
        );
        break;
      }

      case 'interface-contract-designer': {
        const unit = this.record(context.payload?.unit);
        const unitId = typeof unit?.id === 'string' ? unit.id : 'core';
        if (unitId === 'core') {
          await write(
            join(targetRoot, 'packages/core/src/contracts.ts'),
            [
              'export interface BoundsRange {',
              '  readonly low: number;',
              '  readonly high: number;',
              '}',
              '',
              'export class CoreMathError extends Error {',
              '  constructor(message: string) {',
              '    super(message);',
              "    this.name = 'CoreMathError';",
              '  }',
              '}',
              '',
            ].join('\n'),
          );
        } else {
          await write(
            join(targetRoot, 'packages/app/src/contracts.ts'),
            [
              "import type { BoundsRange } from '../../core/dist/contracts.js';",
              '',
              'export interface ReportContract {',
              '  readonly sum: number;',
              '  readonly product: number;',
              '  readonly bounded: number;',
              '  readonly productEven: boolean;',
              '  readonly productOdd: boolean;',
              '  readonly range?: BoundsRange;',
              '}',
              '',
              'export class AppFormatError extends Error {',
              '  constructor(message: string) {',
              '    super(message);',
              "    this.name = 'AppFormatError';",
              '  }',
              '}',
              '',
            ].join('\n'),
          );
        }
        break;
      }

      case 'code-migrator': {
        const targetFiles = this.stringArray(context.payload?.targetFiles);
        for (const targetFile of targetFiles) {
          const absPath = this.resolveTarget(targetRoot, targetFile);
          const relPosix = absPath
            .slice(targetRoot.length)
            .replace(/\\/g, '/')
            .replace(/^\//, '');
          const source = TS_SOURCES[relPosix];
          if (!source) {
            throw new Error(`Unexpected target file in compiled simulation: ${relPosix}`);
          }
          await write(absPath, source);
          // Write core barrel once math_ops (which depends on parity + bounds) is migrated.
          if (relPosix === 'packages/core/src/core/math_ops.ts') {
            await write(join(targetRoot, 'packages/core/src/index.ts'), TS_SOURCES['packages/core/src/index.ts']!);
          }
        }
        break;
      }

      case 'test-writer': {
        const suiteBrief = this.record(context.payload?.e2eSuiteBrief);
        if (suiteBrief && typeof suiteBrief.outputLocation === 'string') {
          const e2ePath = this.resolveTarget(targetRoot, suiteBrief.outputLocation);
          await write(e2ePath, E2E_WORKFLOW_TEST_SOURCE);
          break;
        }
        const targetFiles = this.stringArray(context.payload?.targetFiles);
        const primaryTarget = targetFiles[0] ?? '';
        const relPosix = primaryTarget.replace(/\\/g, '/');
        const safeId = (context.taskId ?? 'unit').replace(/[^a-zA-Z0-9_-]/g, '_');
        const testPath = join(targetRoot, 'tests', `${safeId}.test.mjs`);
        await write(testPath, buildUnitTestSource(relPosix));
        break;
      }

      case 'e2e-test-crafter':
        break;

      case 'documentation-writer': {
        await write(
          join(context.outputPath!, 'migration-guide.md'),
          '# Migration Guide\n\nMigrated `core` and `app` to strict ESM TypeScript workspaces.\n',
        );
        break;
      }

      case 'idiomatic-refactorer': {
        const task = this.record(context.payload?.task);
        for (const file of this.stringArray(task?.files)) {
          const absPath = this.resolveTarget(targetRoot, file);
          if (absPath.replace(/\\/g, '/').endsWith('packages/core/src/core/bounds.ts')) {
            await write(absPath, IDIOMATIC_BOUNDS_TS);
          }
        }
        break;
      }

      case 'parity-failure-resolver': {
        const targetFiles = this.stringArray(context.payload?.targetFiles);
        for (const targetFile of targetFiles) {
          const absPath = this.resolveTarget(targetRoot, targetFile);
          const relPosix = absPath
            .slice(targetRoot.length)
            .replace(/\\/g, '/')
            .replace(/^\//, '');
          const source = TS_SOURCES[relPosix];
          if (source) {
            let nextContent = source;
            if (context.phase === 5) {
              try {
                const current = await readFile(absPath, 'utf-8');
                if (current === source) {
                  nextContent = `${source}// phase-5 parity fix (${this.invocations.length})\n`;
                }
              } catch {
                // File did not exist yet; writing `source` is already a diff
              }
            }
            await write(absPath, nextContent);
          }
        }
        break;
      }

      case 'adjudicator':
      case 'parity-verifier':
      case 'final-parity-checker':
      case 'idiomatic-reviewer':
      case 'idiomatic-planner':
        break;
    }

    return outputFiles;
  }

  private defaultStructuredOutput(
    invocation: AgentInvocation,
    context: AgentContext,
  ): Record<string, unknown> {
    const base: Record<string, unknown> = {
      status: 'completed',
      ...(context.taskId ? { taskId: context.taskId } : {}),
      tokenUsage: { prompt: 12, completion: 6, total: 18 },
    };

    switch (invocation.agent) {
      case 'interface-contract-designer': {
        const unit = this.record(context.payload?.unit);
        const unitId = typeof unit?.id === 'string' ? unit.id : 'core';
        if (unitId === 'core') {
          return {
            ...base,
            contracts: [
              {
                name: 'BoundsRange',
                kind: 'interface',
                modulePath: 'packages/core/src/contracts.ts',
                signature: 'export interface BoundsRange { readonly low: number; readonly high: number; }',
              },
              {
                name: 'CoreMathError',
                kind: 'error',
                modulePath: 'packages/core/src/contracts.ts',
                signature: 'export class CoreMathError extends Error',
              },
            ],
            errorTypes: ['CoreMathError'],
          };
        }
        return {
          ...base,
          contracts: [
            {
              name: 'ReportContract',
              kind: 'interface',
              modulePath: 'packages/app/src/contracts.ts',
              signature: 'export interface ReportContract { readonly sum: number; readonly product: number; readonly bounded: number; readonly productEven: boolean; readonly productOdd: boolean; readonly range?: BoundsRange; }',
            },
            {
              name: 'AppFormatError',
              kind: 'error',
              modulePath: 'packages/app/src/contracts.ts',
              signature: 'export class AppFormatError extends Error',
            },
          ],
          errorTypes: ['AppFormatError'],
        };
      }
      case 'adjudicator':
        return {
          ...base,
          outputFiles: [],
          decision: {
            selectedOption: 'Strategy A',
            rationale: 'Bottom-up multi-package workspace preserves core/app boundaries.',
            tradeOffs: ['Requires project references build'],
            risks: [{ description: 'Cross-package import paths', mitigation: 'Barrel exports + tsc -b' }],
          },
        };
      case 'parity-verifier':
        return { ...base, parity: 'pass', issues: [] };
      case 'parity-failure-resolver':
        return {
          ...base,
          failureType: 'parity',
          strategyApplied: 'Re-emitted compliant TypeScript implementation',
          attempts: 1,
        };
      case 'final-parity-checker': {
        const scope = this.record(context.payload?.scope);
        const scopeId = typeof scope?.scopeId === 'string' && scope.scopeId.length > 0
          ? scope.scopeId
          : (invocation.workItemId || 'whole-repo');
        return {
          ...base,
          fixes: [],
          coverage: [
            {
              scopeId,
              status: 'passed',
              evidence: `Verified assigned scope ${scopeId}`,
            },
          ],
        };
      }
      case 'e2e-test-crafter':
        return {
          ...base,
          outputFiles: [],
          suites: [
            {
              id: 'suite-001',
              name: 'Compiled CLI Workflow',
              purpose: 'Verify end-to-end report formatting and CLI output.',
              targetFiles: ['packages/app/src/app/formatter.ts', 'packages/app/src/app/cli.ts'],
              kbReferences: ['app'],
              framework: 'node:test',
              outputLocation: 'tests/e2e/workflow.test.mjs',
              scenarios: ['formats report records and prints deterministic JSON'],
            },
          ],
        };
      case 'idiomatic-reviewer':
        if (invocation.workItemId === 'core') {
          return {
            ...base,
            issues: [
              {
                file: 'packages/core/src/core/bounds.ts',
                location: 'clamp',
                category: 'idiom',
                issue: 'Manual if-chain clamping',
                suggestion: 'Use Math.min(Math.max(value, low), high)',
                details: 'Concise idiomatic TypeScript numeric clamp.',
              },
            ],
          };
        }
        return { ...base, issues: [] };
      case 'idiomatic-planner':
        return {
          ...base,
          tasks: [
            {
              id: 'idiom-001',
              name: 'Simplify clamp with Math.min/Math.max',
              description: 'Use standard Math clamping in packages/core/src/core/bounds.ts.',
              files: ['packages/core/src/core/bounds.ts'],
              issues: [
                {
                  file: 'packages/core/src/core/bounds.ts',
                  location: 'clamp',
                  issue: 'Manual if-chain clamping',
                  suggestion: 'Use Math.min(Math.max(value, low), high)',
                },
              ],
              dependencies: [],
            },
          ],
        };
      default:
        return base;
    }
  }

  private buildResult(
    invocation: AgentInvocation,
    options: {
      success: boolean;
      exitCode: number;
      error?: string;
      outputFiles?: string[];
      structuredOutput: Record<string, unknown>;
    },
  ): AgentResult {
    const parsedOutput = getOutputSchema(invocation.agent).parse(options.structuredOutput) as Record<
      string,
      unknown
    >;
    return {
      agent: invocation.agent,
      workItemId: invocation.workItemId,
      invocationId: invocation.invocationId,
      exitCode: options.exitCode,
      success: options.success,
      timedOut: false,
      duration: 1,
      stdout: `\`\`\`aamf-json\n${JSON.stringify(parsedOutput)}\n\`\`\``,
      stderr: '',
      tokenUsage: { input: 12, output: 6 },
      outputPath: invocation.outputPath,
      outputExists: (options.outputFiles?.length ?? 0) > 0,
      error: options.error,
      extensions: {
        outputFiles: options.outputFiles ?? [],
        outputParsed: true,
        structuredOutput: parsedOutput,
        tokenUsageSource: 'agent-reported',
      },
    };
  }

  private resolveTarget(targetRoot: string, filePath: string): string {
    return isAbsolute(filePath) ? filePath : join(targetRoot, filePath);
  }

  private stringArray(value: unknown): string[] {
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : [];
  }

  private record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  }
}
