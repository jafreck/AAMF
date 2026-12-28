import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { extname, join, posix } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import { isAutoOracle, type OracleConfinement, type Spec } from '../config.ts';
import { canonical, type SourceOverview } from '../contracts.ts';
import { readLoreOverview } from '../knowledge/index.ts';
import { errorCode, resolveExecutable } from '../platform.ts';
import { trimOutput } from '../verification/index.ts';
import { isShellBuiltin, runCertifyInSandbox } from '../verification/sandbox.ts';

const IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'target',
  'dist',
  'build',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  'vendor',
  '.raa',
]);

const TEST_DIR_PATTERN = /(?:^|\/)(?:test|tests|__tests__|spec|specs|it|integration|e2e)(?:\/|$)/i;
const TEST_FILE_PATTERN = /(?:^|\/)(?:test_[^/]+|[^/]+(?:_test|\.test|\.spec|Test|Spec)\.[^/.]+)$/i;
const FIXTURE_PATTERN = /(?:^|\/)(?:fixtures?|testdata|test-data|samples?|golden|snapshots?)(?:\/|$)|\.(?:golden|snap)$/i;
const IDL_PATTERN = /\.(?:proto|thrift|graphql|gql|avsc|sql|xsd)$|(?:^|\/)(?:openapi|swagger)[^/]*\.(?:ya?ml|json)$/i;

const HOST_TOOL_CANDIDATES = [
  'node',
  'python3',
  'python',
  'go',
  'cargo',
  'rustc',
  'mvn',
  'gradle',
  'php',
  'ruby',
  'dotnet',
  'gcc',
  'clang',
  'protoc',
  'buf',
  'grpcurl',
  'openssl',
  'curl',
  'jq',
  'pytest',
  'coverage',
  'llvm-cov',
  'gcov',
  'c8',
  'nyc',
  'docker',
] as const;

const COLD_CACHE_PATTERNS = [
  /offline/i,
  /could not resolve/i,
  /network is unreachable/i,
  /failed to download/i,
  /no matching version/i,
  /ENOTFOUND/i,
  /EAI_AGAIN/i,
  /unable to access/i,
  /cannot resolve dependencies/i,
  /cache miss/i,
];

export type SourceRunnabilityStatus = 'ok' | 'cold-cache' | 'missing-tool' | 'build-error';

export interface SourceRunnability {
  readonly status: SourceRunnabilityStatus;
  readonly detail: string;
  readonly remediation?: string;
}

export interface OracleSourceProbe {
  readonly sourceRoot: string;
  readonly sourceFingerprint: string;
  readonly loreAvailable: boolean;
  readonly overview: SourceOverview | null;
  readonly testFiles: readonly string[];
  readonly fixtureFiles: readonly string[];
  readonly idlFiles: readonly string[];
  readonly installedTools: readonly string[];
  readonly runnability: SourceRunnability;
}

export interface ProbeOptions {
  readonly overview?: SourceOverview | null;
  readonly sourceFingerprint?: string;
  readonly sourceBuild?: string | null;
  readonly sourceRun?: string | null;
  readonly confinement?: OracleConfinement;
  readonly checkBuild?: boolean;
}

function firstCommandToken(command: string): string | undefined {
  const match = /^([a-zA-Z0-9_./+-]+)(?:\s|$)/.exec(command.trim());
  const token = match?.[1];
  if (!token || isShellBuiltin(token)) return undefined;
  return token;
}

export async function computeSourceTreeFingerprint(spec: Pick<Spec, 'source'>): Promise<string> {
  const root = await realpath(spec.source.path);
  const files: Array<[string, string]> = [];

  async function walk(relDir: string): Promise<void> {
    const absDir = relDir ? join(root, relDir) : root;
    const entries = await readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relDir ? posix.join(relDir, entry.name) : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (spec.source.exclude.some(pattern => matchesGlob(rel, pattern))) continue;
        await walk(rel);
      } else if (entry.isFile()) {
        if (spec.source.exclude.some(pattern => matchesGlob(rel, pattern))) continue;
        if (!spec.source.include.some(pattern => matchesGlob(rel, pattern))) continue;
        const bytes = await readFile(join(absDir, entry.name));
        files.push([rel, createHash('sha256').update(bytes).digest('hex')]);
      }
    }
  }

  await walk('');
  files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return `sha256:${createHash('sha256').update(canonical(['raa-source-tree', 1, files]), 'utf8').digest('hex')}`;
}

async function discoverSourceArtifacts(
  sourceRoot: string,
  excludeGlobs: readonly string[],
  customTestGlobs: readonly string[] | null | undefined,
): Promise<{
  readonly testFiles: string[];
  readonly fixtureFiles: string[];
  readonly idlFiles: string[];
}> {
  const testFiles: string[] = [];
  const fixtureFiles: string[] = [];
  const idlFiles: string[] = [];

  async function walk(relDir: string): Promise<void> {
    const absDir = relDir ? join(sourceRoot, relDir) : sourceRoot;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'EACCES') return;
      throw error;
    }
    for (const entry of entries) {
      const rel = relDir ? posix.join(relDir, entry.name) : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (excludeGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
        await walk(rel);
      } else if (entry.isFile()) {
        if (excludeGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
        const isTest = customTestGlobs?.length
          ? customTestGlobs.some(pattern => matchesGlob(rel, pattern))
          : TEST_DIR_PATTERN.test(rel) || TEST_FILE_PATTERN.test(rel);
        if (isTest) testFiles.push(rel);
        if (FIXTURE_PATTERN.test(rel)) fixtureFiles.push(rel);
        if (IDL_PATTERN.test(rel) || extname(entry.name).toLowerCase() === '.proto') {
          if (!idlFiles.includes(rel)) idlFiles.push(rel);
        }
      }
    }
  }

  await walk('');
  return {
    testFiles: testFiles.sort(),
    fixtureFiles: fixtureFiles.sort(),
    idlFiles: idlFiles.sort(),
  };
}

function detectInstalledTools(): string[] {
  const found: string[] = [];
  for (const name of HOST_TOOL_CANDIDATES) {
    if (resolveExecutable(name)) found.push(name);
  }
  return found;
}

export function classifyBuildOutput(exitCode: number | null, stdout: string, stderr: string): SourceRunnability {
  if (exitCode === 0) {
    return { status: 'ok', detail: 'Source build succeeded' };
  }
  const combined = `${stderr}\n${stdout}`;
  if (COLD_CACHE_PATTERNS.some(pattern => pattern.test(combined))) {
    return {
      status: 'cold-cache',
      detail: trimOutput(stdout, stderr, `Source build exited ${exitCode}`),
      remediation: 'Warm the host toolchain cache before certifying offline, or configure target.oracle.confinement = "none".',
    };
  }
  return {
    status: 'build-error',
    detail: trimOutput(stdout, stderr, `Source build exited ${exitCode}`),
    remediation: 'Fix sourceBuild configuration or set target.oracle.certification = "best-effort".',
  };
}

async function classifyRunnability(
  spec: Spec,
  sourceRoot: string,
  signal: AbortSignal,
  options: ProbeOptions,
): Promise<SourceRunnability> {
  const auto = isAutoOracle(spec.target.oracle) ? spec.target.oracle : undefined;
  const sourceBuild = options.sourceBuild ?? auto?.sourceBuild ?? null;
  const sourceRun = options.sourceRun ?? auto?.sourceRun ?? null;
  const confinement = options.confinement ?? auto?.confinement ?? 'confined';

  for (const command of [sourceBuild, sourceRun]) {
    if (!command) continue;
    const exe = firstCommandToken(command);
    if (exe && !exe.startsWith('./') && !exe.startsWith('/') && !resolveExecutable(exe)) {
      return {
        status: 'missing-tool',
        detail: `Missing executable "${exe}" required by "${command}"`,
        remediation: `Install "${exe}" on PATH or update sourceBuild/sourceRun.`,
      };
    }
  }

  if (options.checkBuild && sourceBuild) {
    const result = await runCertifyInSandbox(
      spec,
      signal,
      { confinement },
      job => job.exec(sourceBuild, { cwd: sourceRoot }),
    );
    if (result.timedOut) {
      return {
        status: 'build-error',
        detail: trimOutput(result.stdout, result.stderr, 'Source build timed out'),
        remediation: 'Increase timeout or pre-build source artifacts before certification.',
      };
    }
    return classifyBuildOutput(result.exitCode, result.stdout, result.stderr);
  }

  return { status: 'ok', detail: 'Source probe succeeded' };
}

export async function probeOracleSource(
  spec: Spec,
  signal: AbortSignal,
  options: ProbeOptions = {},
): Promise<OracleSourceProbe> {
  signal.throwIfAborted();
  const sourceRoot = await realpath(spec.source.path);
  const lorePath = join(spec.stateDir, 'lore.db');
  let overview = options.overview ?? null;
  if (!overview && existsSync(lorePath)) {
    try {
      overview = readLoreOverview(lorePath, spec.source.entryPoints);
    } catch (error) {
      process.emitWarning(`Failed to read Lore overview during oracle probe: ${error instanceof Error ? error.message : String(error)}`);
      overview = null;
    }
  }
  const sourceFingerprint = options.sourceFingerprint ?? await computeSourceTreeFingerprint(spec);
  const auto = isAutoOracle(spec.target.oracle) ? spec.target.oracle : undefined;
  const artifacts = await discoverSourceArtifacts(sourceRoot, spec.source.exclude, auto?.testSources);
  const installedTools = detectInstalledTools();
  const runnability = await classifyRunnability(spec, sourceRoot, signal, options);
  return {
    sourceRoot,
    sourceFingerprint,
    loreAvailable: overview !== null,
    overview,
    testFiles: artifacts.testFiles,
    fixtureFiles: artifacts.fixtureFiles,
    idlFiles: artifacts.idlFiles,
    installedTools,
    runnability,
  };
}
