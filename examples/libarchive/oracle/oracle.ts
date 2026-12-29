#!/usr/bin/env node
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { auditCandidateWorkspace } from './audit.ts';
import { MismatchError, SetupError } from './errors.ts';
import {
  DEFAULT_FUZZ_SEED,
  DEFAULT_UPSTREAM_UU_LIMIT,
  MUTATIONAL_SEED_SPECS,
  buildSyntheticFixtures,
  collectUpstreamUuFixtures,
  serializeCreateSpec,
} from './fixtures.ts';
import { PINNED_REFERENCE, buildReferenceBinaries, verifyReferenceIdentity } from './reference.ts';
import {
  SCENARIO_CATALOG,
  type Scenario,
  parseJsonOutput,
  runScenario,
  selectScenarios,
  verifyBidirectionalInterop,
} from './scenarios.ts';
import type {
  BinarySet,
  CargoProfile,
  DifferentialReport,
  ExecFn,
  ProbeVersionResult,
  ReferenceBuildHandle,
  ScenarioOutcome,
} from './types.ts';
import {
  defaultExec,
  executableExists,
  fileExists,
  firstDiff,
  isNonEmptyString,
  makeWritableRecursive,
  resolveBinariesFromDir,
  resolveCandidateBinaries,
} from './util.ts';

const FLAGS = {
  target: { type: 'string' },
  source: { type: 'string' },
  profile: { type: 'string' },
  'reference-dir': { type: 'string' },
  'ref-cache-dir': { type: 'string' },
  case: { type: 'string' },
  unit: { type: 'string' },
  category: { type: 'string' },
  'skip-upstream-uu': { type: 'boolean', default: false },
  'upstream-uu-limit': { type: 'string' },
  seed: { type: 'string' },
  'fail-fast': { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
} as const;

export interface OracleCliOptions {
  target?: string;
  source?: string;
  profile?: string;
  'reference-dir'?: string;
  'ref-cache-dir'?: string;
  case?: string;
  unit?: string;
  category?: string;
  'skip-upstream-uu'?: boolean;
  'upstream-uu-limit'?: string;
  seed?: string;
  'fail-fast'?: boolean;
  help?: boolean;
}

export interface OracleDeps {
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  candidateBinaries?: BinarySet;
  referenceBinaries?: BinarySet;
  rusageExec?: string;
  skipAudit?: boolean;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

function usage(): string {
  return [
    'oracle.ts <differential|certify-reference|build-reference|list> [options]',
    '  differential --target <dir> (--source <dir> | --reference-dir <dir>) [--case <id>] [--unit <id>] [--category <cat>] [--profile <debug|release>] [--ref-cache-dir <dir>] [--skip-upstream-uu] [--upstream-uu-limit <n>] [--seed <n>] [--fail-fast]',
    '  certify-reference (--source <dir> | --reference-dir <dir>) [--case <id>] [--unit <id>] [--category <cat>] [--ref-cache-dir <dir>] [--skip-upstream-uu] [--upstream-uu-limit <n>] [--seed <n>] [--fail-fast]',
    '  build-reference --source <dir> [--ref-cache-dir <dir>]',
    '  list [--unit <id>] [--category <cat>]',
  ].join('\n');
}

function requireOption(value: string | undefined, name: string): string {
  if (!isNonEmptyString(value)) throw new SetupError(`Missing required option: --${name}`);
  return value;
}

function parseProfile(raw: string | undefined): CargoProfile | null {
  if (!raw) return null;
  if (raw !== 'debug' && raw !== 'release') {
    throw new SetupError(`Unsupported cargo profile: ${raw} (expected debug or release)`);
  }
  return raw;
}

function parseOptionalInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) throw new SetupError(`Invalid --${name}: ${raw}`);
  return parsed;
}

async function resolveReference(
  options: OracleCliOptions,
  exec: ExecFn,
  env: NodeJS.ProcessEnv,
  injected?: BinarySet,
  injectedRusageExec?: string,
): Promise<{
  binaries: BinarySet;
  rusageExec?: string;
  sourceDir: string | null;
  handle: ReferenceBuildHandle | null;
}> {
  const sourceOpt = options.source ?? env.RAA_SOURCE_PATH ?? env.AAMF_SOURCE_PATH;
  const resolvedSource = sourceOpt ? resolve(sourceOpt) : null;
  if (injected) {
    return { binaries: injected, rusageExec: injectedRusageExec, sourceDir: resolvedSource, handle: null };
  }

  const refDirOpt = options['reference-dir'] ?? env.RAA_LIBARCHIVE_REF_DIR ?? env.AAMF_LIBARCHIVE_REF_DIR;
  if (refDirOpt) {
    const resolvedRefDir = resolve(refDirOpt);
    const binaries = await resolveBinariesFromDir(resolvedRefDir);
    const candidateRusage = join(resolvedRefDir, 'rusage-exec');
    const rusageExec =
      injectedRusageExec ?? ((await executableExists(candidateRusage)) ? candidateRusage : undefined);
    return { binaries, rusageExec, sourceDir: resolvedSource, handle: null };
  }
  if (resolvedSource && (await fileExists(join(resolvedSource, 'CMakeLists.txt')))) {
    const handle = await buildReferenceBinaries(resolvedSource, exec, {
      cacheDir: options['ref-cache-dir'],
      env,
    });
    return {
      binaries: handle.binaries,
      rusageExec: injectedRusageExec ?? handle.rusageExec,
      sourceDir: resolvedSource,
      handle,
    };
  }
  throw new SetupError(
    'Requires --reference-dir, RAA_LIBARCHIVE_REF_DIR, or --source / RAA_SOURCE_PATH containing libarchive CMakeLists.txt',
  );
}

async function materializeFixtures(
  fixturesDir: string,
  sourceDir: string | null,
  refProbeBin: string,
  exec: ExecFn,
  selected: readonly Scenario[],
  options: OracleCliOptions,
): Promise<number> {
  const fixtures = buildSyntheticFixtures();
  const needsUpstream = selected.some(item => item.kind === 'upstream-uu-corpus');
  const needsMutationalSeeds = selected.some(item => item.kind === 'mutational-fuzz');
  if (needsUpstream && sourceDir && !options['skip-upstream-uu']) {
    const limit = parseOptionalInt(options['upstream-uu-limit'], 'upstream-uu-limit', DEFAULT_UPSTREAM_UU_LIMIT);
    Object.assign(fixtures, await collectUpstreamUuFixtures(sourceDir, { limit }));
  }
  for (const [name, data] of Object.entries(fixtures)) {
    const full = join(fixturesDir, name);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, data);
  }
  let seedCount = 0;
  if (needsMutationalSeeds) {
    const seedDir = join(fixturesDir, 'mutational-seeds');
    await mkdir(seedDir, { recursive: true });
    for (const [seedName, spec] of Object.entries(MUTATIONAL_SEED_SPECS)) {
      const specPath = join(seedDir, `${seedName}.spec`);
      const outPath = join(seedDir, seedName);
      await writeFile(specPath, serializeCreateSpec(spec), 'utf8');
      const created = exec(refProbeBin, ['create', '--spec', specPath, '--output', outPath]);
      if (created.status !== 0) {
        throw new SetupError(`Failed to build mutational seed ${seedName} with reference probe (exit ${created.status})`);
      }
      seedCount += 1;
    }
  }
  return Object.keys(fixtures).length + seedCount;
}

async function writeReportIfConfigured(env: NodeJS.ProcessEnv, report: DifferentialReport): Promise<void> {
  const logDir = env.RAA_ORACLE_LOG_DIR;
  if (!isNonEmptyString(logDir)) return;
  try {
    await writeFile(join(logDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch {
    return;
  }
}

export async function buildReference(options: OracleCliOptions, deps: OracleDeps = {}): Promise<ReferenceBuildHandle> {
  const exec = deps.exec ?? defaultExec;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));
  const sourceDir = resolve(requireOption(options.source ?? env.RAA_SOURCE_PATH, 'source'));
  if (!(await fileExists(join(sourceDir, 'CMakeLists.txt')))) {
    throw new SetupError(`Missing libarchive CMakeLists.txt under ${sourceDir}`);
  }
  const handle = await buildReferenceBinaries(sourceDir, exec, {
    cacheDir: options['ref-cache-dir'],
    env,
  });
  const versionRes = exec(handle.binaries['libarchive-probe'], ['version']);
  const versionParsed = parseJsonOutput<ProbeVersionResult>(
    versionRes,
    'reference libarchive-probe version',
    'build-reference',
    'version',
  );
  verifyReferenceIdentity(versionParsed, sourceDir, exec);
  log(
    `Reference C libarchive ${handle.cached ? 'cached' : 'built'} at ${handle.cacheDir ?? dirname(handle.binaries['libarchive-probe'])} (${versionParsed.details ?? versionParsed.version ?? ''})`,
  );
  return handle;
}

export async function differential(options: OracleCliOptions, deps: OracleDeps = {}): Promise<DifferentialReport> {
  const exec = deps.exec ?? defaultExec;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));
  const logError = deps.logError ?? ((line: string) => console.error(line));
  const target = resolve(requireOption(options.target, 'target'));
  const profile = parseProfile(options.profile);
  const seed = parseOptionalInt(options.seed, 'seed', DEFAULT_FUZZ_SEED);

  const audit = deps.skipAudit ? undefined : await auditCandidateWorkspace(target);
  const candidateBinaries = deps.candidateBinaries ?? (await resolveCandidateBinaries(target, env, profile));
  const ref = await resolveReference(options, exec, env, deps.referenceBinaries, deps.rusageExec);

  const work = await realpath(await mkdtemp(join(tmpdir(), 'libarchive-oracle-diff-')));
  try {
    const versionRes = exec(ref.binaries['libarchive-probe'], ['version']);
    const versionParsed = parseJsonOutput<ProbeVersionResult>(
      versionRes,
      'reference libarchive-probe version',
      'differential',
      'version',
    );
    verifyReferenceIdentity(versionParsed, ref.sourceDir, exec);

    const selected = selectScenarios({
      caseId: options.case,
      unitId: options.unit,
      category: options.category,
      filter: env.RAA_ORACLE_FILTER,
    });

    const fixturesDir = join(work, 'fixtures');
    await materializeFixtures(fixturesDir, ref.sourceDir, ref.binaries['libarchive-probe'], exec, selected, options);

    const outcomes: ScenarioOutcome[] = [];
    for (const scenario of selected) {
      const start = Date.now();
      const refWork = join(work, scenario.id, 'ref');
      const candWork = join(work, scenario.id, 'cand');
      const interopWork = join(work, scenario.id, 'interop');
      await mkdir(refWork, { recursive: true });
      await mkdir(candWork, { recursive: true });
      await mkdir(interopWork, { recursive: true });

      try {
        const refOut = await runScenario(scenario, ref.binaries, fixturesDir, refWork, exec, {
          seed,
          rusageExec: ref.rusageExec,
        });
        const candOut = await runScenario(scenario, candidateBinaries, fixturesDir, candWork, exec, {
          seed,
          rusageExec: ref.rusageExec,
        });
        const diff = firstDiff(refOut.result, candOut.result);
        if (diff) {
          throw new MismatchError(`Differential parity mismatch in ${scenario.id}: ${diff}`, {
            caseId: scenario.id,
            phaseId: 'parity',
          });
        }
        const interopChecks = await verifyBidirectionalInterop(
          scenario,
          ref.binaries,
          candidateBinaries,
          refOut,
          candOut,
          interopWork,
          exec,
        );
        const elapsedMs = Date.now() - start;
        const detail =
          interopChecks > 0 ? `parity ok + ${interopChecks} bidirectional C<->Rust checks` : 'live C parity ok';
        outcomes.push({
          id: scenario.id,
          category: scenario.category,
          unit: scenario.unit,
          status: 'pass',
          elapsedMs,
          detail,
        });
        log(`PASS [${scenario.id}] (${elapsedMs}ms): ${detail}`);
      } catch (error) {
        const elapsedMs = Date.now() - start;
        const message = error instanceof Error ? error.message : String(error);
        const phaseId = error instanceof MismatchError ? error.phaseId : undefined;
        const isSetup = error instanceof SetupError;
        outcomes.push({
          id: scenario.id,
          category: scenario.category,
          unit: scenario.unit,
          status: 'fail',
          elapsedMs,
          error: message,
          phaseId,
          isSetup,
        });
        logError(`FAIL [${scenario.id}] (${elapsedMs}ms): ${message}`);
        if (options['fail-fast']) break;
      }
    }

    const passed = outcomes.filter(item => item.status === 'pass').length;
    const failedItems = outcomes.filter(item => item.status === 'fail');
    const report: DifferentialReport = {
      mode: 'differential',
      reference: {
        project: PINNED_REFERENCE.project,
        version: PINNED_REFERENCE.version,
        commit: PINNED_REFERENCE.commit,
        runtimeVersion: versionParsed.version ?? null,
        runtimeDetails: versionParsed.details ?? null,
      },
      seed,
      selected: selected.length,
      passed,
      failed: failedItems.length,
      audit,
      outcomes,
    };
    await writeReportIfConfigured(env, report);
    log(`\nOracle summary: ${passed} passed, ${failedItems.length} failed (of ${selected.length} selected)`);

    if (failedItems.length > 0) {
      const anySetup = failedItems.some(item => item.isSetup);
      const summary = failedItems.map(item => `[${item.id}] ${item.error}`).join('\n\n');
      if (anySetup) throw new SetupError(summary);
      throw new MismatchError(summary, {
        caseId: failedItems[0]?.id,
        phaseId: failedItems[0]?.phaseId,
      });
    }
    return report;
  } finally {
    await makeWritableRecursive(work);
    await rm(work, { recursive: true, force: true });
    if (ref.handle) await ref.handle.cleanup();
  }
}

export async function certifyReference(
  options: OracleCliOptions,
  deps: OracleDeps = {},
): Promise<DifferentialReport> {
  const exec = deps.exec ?? defaultExec;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));
  const logError = deps.logError ?? ((line: string) => console.error(line));
  const seed = parseOptionalInt(options.seed, 'seed', DEFAULT_FUZZ_SEED);
  const ref = await resolveReference(options, exec, env, deps.referenceBinaries, deps.rusageExec);

  const work = await realpath(await mkdtemp(join(tmpdir(), 'libarchive-oracle-certify-')));
  try {
    const versionRes = exec(ref.binaries['libarchive-probe'], ['version']);
    const versionParsed = parseJsonOutput<ProbeVersionResult>(
      versionRes,
      'reference libarchive-probe version',
      'certify-reference',
      'version',
    );
    verifyReferenceIdentity(versionParsed, ref.sourceDir, exec);

    const selected = selectScenarios({
      caseId: options.case,
      unitId: options.unit,
      category: options.category,
      filter: env.RAA_ORACLE_FILTER,
    });

    const fixturesDir = join(work, 'fixtures');
    await materializeFixtures(fixturesDir, ref.sourceDir, ref.binaries['libarchive-probe'], exec, selected, options);

    const outcomes: ScenarioOutcome[] = [];
    for (const scenario of selected) {
      const start = Date.now();
      const run1Work = join(work, scenario.id, 'run1');
      const run2Work = join(work, scenario.id, 'run2');
      await mkdir(run1Work, { recursive: true });
      await mkdir(run2Work, { recursive: true });

      try {
        const out1 = await runScenario(scenario, ref.binaries, fixturesDir, run1Work, exec, {
          seed,
          rusageExec: ref.rusageExec,
        });
        const out2 = await runScenario(scenario, ref.binaries, fixturesDir, run2Work, exec, {
          seed,
          rusageExec: ref.rusageExec,
        });
        const diff = firstDiff(out1.result, out2.result);
        if (diff) {
          throw new SetupError(`Non-deterministic C reference behavior in ${scenario.id}: ${diff}`);
        }
        const elapsedMs = Date.now() - start;
        const detail = 'two-run C reference deterministic ok';
        outcomes.push({
          id: scenario.id,
          category: scenario.category,
          unit: scenario.unit,
          status: 'pass',
          elapsedMs,
          detail,
        });
        log(`PASS [${scenario.id}] (${elapsedMs}ms): ${detail}`);
      } catch (error) {
        const elapsedMs = Date.now() - start;
        const message = error instanceof Error ? error.message : String(error);
        const isSetup = error instanceof SetupError;
        outcomes.push({
          id: scenario.id,
          category: scenario.category,
          unit: scenario.unit,
          status: 'fail',
          elapsedMs,
          error: message,
          isSetup,
        });
        logError(`FAIL [${scenario.id}] (${elapsedMs}ms): ${message}`);
        if (options['fail-fast']) break;
      }
    }

    const passed = outcomes.filter(item => item.status === 'pass').length;
    const failedItems = outcomes.filter(item => item.status === 'fail');
    const report: DifferentialReport = {
      mode: 'certify-reference',
      reference: {
        project: PINNED_REFERENCE.project,
        version: PINNED_REFERENCE.version,
        commit: PINNED_REFERENCE.commit,
        runtimeVersion: versionParsed.version ?? null,
        runtimeDetails: versionParsed.details ?? null,
      },
      seed,
      selected: selected.length,
      passed,
      failed: failedItems.length,
      outcomes,
    };
    await writeReportIfConfigured(env, report);
    log(`\nReference certification summary: ${passed} passed, ${failedItems.length} failed (of ${selected.length} selected)`);

    if (failedItems.length > 0) {
      const summary = failedItems.map(item => `[${item.id}] ${item.error}`).join('\n\n');
      throw new SetupError(summary);
    }
    return report;
  } finally {
    await makeWritableRecursive(work);
    await rm(work, { recursive: true, force: true });
    if (ref.handle) await ref.handle.cleanup();
  }
}

async function runCli(argv: string[]): Promise<void> {
  const command = argv[0];
  if (!command || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  const { values } = parseArgs({ args: argv.slice(1), options: FLAGS, allowPositionals: true });
  if (values.help) {
    console.log(usage());
    return;
  }
  if (command === 'list') {
    const selected = selectScenarios({ unitId: values.unit, category: values.category });
    console.log(selected.map(item => item.id).join('\n'));
    return;
  }
  if (command === 'build-reference') {
    await buildReference(values);
    return;
  }
  if (command === 'differential') {
    await differential(values);
    return;
  }
  if (command === 'certify-reference') {
    await certifyReference(values);
    return;
  }
  throw new SetupError(`Unknown oracle command: ${command}\n${usage()}`);
}

export { SCENARIO_CATALOG };

if (import.meta.main) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode =
      error instanceof Error && 'exitCode' in error && typeof (error as { exitCode: unknown }).exitCode === 'number'
        ? (error as { exitCode: number }).exitCode
        : 2;
  }
}
