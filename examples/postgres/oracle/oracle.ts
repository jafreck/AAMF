#!/usr/bin/env node
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { auditCandidateWorkspace } from './audit.ts';
import { MismatchError, SetupError } from './errors.ts';
import { PINNED_REFERENCE, buildReferenceBinaries, verifyReferenceIdentity } from './reference.ts';
import { SCENARIO_CATALOG, selectScenarios } from './scenarios/index.ts';
import type {
  CandidateBinarySet,
  CargoProfile,
  DifferentialReport,
  ExecFn,
  ReferenceBinarySet,
  ReferenceBuildHandle,
  ReleaseVerificationReport,
  Scenario,
  ScenarioOutcome,
  ScenarioResult,
} from './types.ts';
import {
  asUtf8,
  defaultExec,
  fileExists,
  isNonEmptyString,
  makeWritableRecursive,
  resolveCandidateBinaries,
  resolveReferenceBinariesFromDir,
} from './util.ts';

const here = dirname(fileURLToPath(import.meta.url));

const FLAGS = {
  target: { type: 'string' },
  source: { type: 'string' },
  profile: { type: 'string' },
  'reference-dir': { type: 'string' },
  'ref-cache-dir': { type: 'string' },
  case: { type: 'string' },
  unit: { type: 'string' },
  category: { type: 'string' },
  concurrency: { type: 'string' },
  'query-timeout': { type: 'string' },
  'suite-timeout': { type: 'string' },
  'fail-fast': { type: 'boolean', default: false },
  'verify-release': { type: 'boolean', default: false },
  'skip-release': { type: 'boolean', default: false },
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
  concurrency?: string;
  'query-timeout'?: string;
  'suite-timeout'?: string;
  'fail-fast'?: boolean;
  'verify-release'?: boolean;
  'skip-release'?: boolean;
  help?: boolean;
}

export interface OracleDeps {
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  candidateBinaries?: CandidateBinarySet;
  releaseBinaries?: CandidateBinarySet;
  referenceBinaries?: ReferenceBinarySet;
  assetsDir?: string;
  skipAudit?: boolean;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

export const RELEASE_VERIFICATION_SCENARIO_IDS: readonly string[] = Object.freeze([
  'wire-startup-and-protocol-v3',
  'wire-scram-sha256-auth',
  'wire-tls-handshake',
  'ref-pg-regress',
  'ref-isolationtester',
  'storage-crash-recovery-sigkill',
  'storage-pgdata-wal-bidirectional',
  'storage-pg-dump-roundtrip',
  'storage-cluster-cli-parity',
  'storage-replication-parity',
  'storage-performance-and-eviction',
]);

function usage(): string {
  return [
    'oracle.ts <differential|certify-reference|build-reference|list> [options]',
    '  differential --target <dir> (--source <dir> | --reference-dir <dir>) [--case <id>] [--unit <id>] [--category <cat>] [--profile <debug|release>] [--concurrency <n>] [--ref-cache-dir <dir>] [--query-timeout <ms>] [--suite-timeout <ms>] [--fail-fast] [--verify-release] [--skip-release]',
    '  certify-reference (--source <dir> | --reference-dir <dir>) [--case <id>] [--unit <id>] [--category <cat>] [--concurrency <n>] [--ref-cache-dir <dir>] [--query-timeout <ms>] [--suite-timeout <ms>] [--fail-fast]',
    '  build-reference --source <dir> [--ref-cache-dir <dir>]',
    '  list [--case <id>] [--unit <id>] [--category <cat>]',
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

function parseOptionalInt(raw: string | undefined, name: string, fallback: number, min = 0): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) throw new SetupError(`Invalid --${name}: ${raw}`);
  return parsed;
}

async function resolveReference(
  options: OracleCliOptions,
  exec: ExecFn,
  env: NodeJS.ProcessEnv,
  injected?: ReferenceBinarySet,
): Promise<{ binaries: ReferenceBinarySet; sourceDir: string | null; handle: ReferenceBuildHandle | null }> {
  const sourceOpt = options.source ?? env.RAA_SOURCE_PATH;
  const resolvedSource = sourceOpt ? resolve(sourceOpt) : null;
  if (injected) return { binaries: injected, sourceDir: resolvedSource, handle: null };
  const refDirOpt = options['reference-dir'] ?? env.RAA_POSTGRES_REF_DIR;
  if (refDirOpt) {
    return { binaries: await resolveReferenceBinariesFromDir(refDirOpt), sourceDir: resolvedSource, handle: null };
  }
  if (resolvedSource && (await fileExists(join(resolvedSource, 'meson.build')))) {
    const handle = await buildReferenceBinaries(resolvedSource, exec, { cacheDir: options['ref-cache-dir'], env });
    return { binaries: handle.binaries, sourceDir: resolvedSource, handle };
  }
  throw new SetupError(
    'Requires --reference-dir, RAA_POSTGRES_REF_DIR, or --source / RAA_SOURCE_PATH containing PostgreSQL 19.0 meson.build',
  );
}

async function executeScenarios(
  scenarios: readonly Scenario[],
  options: {
    concurrency: number;
    failFast: boolean;
    idPrefix?: string;
    log: (line: string) => void;
    logError: (line: string) => void;
    runOne: (scenario: Scenario) => Promise<ScenarioResult>;
  },
): Promise<ScenarioOutcome[]> {
  const results: Array<ScenarioOutcome | undefined> = Array.from({ length: scenarios.length });
  const effective = options.failFast ? 1 : Math.max(1, Math.min(options.concurrency, scenarios.length));
  let nextIndex = 0;
  let stopped = false;

  async function loop(): Promise<void> {
    while (!stopped) {
      const idx = nextIndex++;
      if (idx >= scenarios.length) return;
      const scenario = scenarios[idx];
      const displayId = options.idPrefix ? `${options.idPrefix}${scenario.id}` : scenario.id;
      const start = Date.now();
      try {
        const result = await options.runOne(scenario);
        const elapsedMs = Date.now() - start;
        results[idx] = {
          id: displayId,
          category: scenario.category,
          unit: scenario.unit,
          status: 'pass',
          elapsedMs,
          detail: result.detail,
          digest: result.digest,
        };
        options.log(`PASS [${displayId}] (${elapsedMs}ms): ${result.detail}`);
      } catch (error) {
        const elapsedMs = Date.now() - start;
        const message = error instanceof Error ? error.message : String(error);
        results[idx] = {
          id: displayId,
          category: scenario.category,
          unit: scenario.unit,
          status: 'fail',
          elapsedMs,
          error: message,
          phaseId: error instanceof MismatchError ? error.phaseId : undefined,
          isSetup: error instanceof SetupError,
        };
        options.logError(`FAIL [${displayId}] (${elapsedMs}ms): ${message}`);
        if (options.failFast) stopped = true;
      }
    }
  }

  await Promise.all(Array.from({ length: effective }, () => loop()));
  return results.filter((item): item is ScenarioOutcome => item !== undefined);
}

function throwIfFailed(outcomes: readonly ScenarioOutcome[], asSetup = false): void {
  const failed = outcomes.filter(item => item.status === 'fail');
  if (failed.length === 0) return;
  const summary = failed.map(item => `[${item.id}] ${item.error}`).join('\n\n');
  if (asSetup || failed.some(item => item.isSetup)) throw new SetupError(summary);
  throw new MismatchError(summary, { caseId: failed[0]?.id, phaseId: failed[0]?.phaseId });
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

function buildReportHeader(runtimeDetails: string | null) {
  return {
    project: PINNED_REFERENCE.project,
    version: PINNED_REFERENCE.version,
    commit: PINNED_REFERENCE.commit,
    pgControlVersion: PINNED_REFERENCE.pgControlVersion,
    catalogVersionNo: PINNED_REFERENCE.catalogVersionNo,
    runtimeDetails,
  };
}

export async function buildReference(options: OracleCliOptions, deps: OracleDeps = {}): Promise<ReferenceBuildHandle> {
  const exec = deps.exec ?? defaultExec;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));
  const sourceDir = resolve(requireOption(options.source ?? env.RAA_SOURCE_PATH, 'source'));
  const handle = await buildReferenceBinaries(sourceDir, exec, { cacheDir: options['ref-cache-dir'], env });
  const details = verifyReferenceIdentity(handle.binaries.postgres, sourceDir, exec);
  log(
    `Reference C PostgreSQL 19.0 ${handle.cached ? 'cached' : 'built'} at ${handle.cacheDir ?? dirname(handle.binaries.postgres)} (${details})`,
  );
  return handle;
}

export async function differential(options: OracleCliOptions, deps: OracleDeps = {}): Promise<DifferentialReport> {
  const exec = deps.exec ?? defaultExec;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));
  const logError = deps.logError ?? ((line: string) => console.error(line));
  const target = resolve(requireOption(options.target, 'target'));
  const assetsDir = resolve(deps.assetsDir ?? env.RAA_ORACLE_ASSETS ?? here);
  const profile = parseProfile(options.profile);
  const queryTimeoutMs = parseOptionalInt(options['query-timeout'], 'query-timeout', 30_000, 1000);
  const suiteTimeoutMs = parseOptionalInt(options['suite-timeout'], 'suite-timeout', 1_800_000, 10_000);
  const concurrency = parseOptionalInt(
    options.concurrency,
    'concurrency',
    Math.max(1, Math.min(4, availableParallelism())),
    1,
  );
  const failFast = Boolean(options['fail-fast']);

  const audit = deps.skipAudit ? undefined : await auditCandidateWorkspace(target, exec, env);
  const candidateBinaries = deps.candidateBinaries ?? (await resolveCandidateBinaries(target, env, profile));
  const ref = await resolveReference(options, exec, env, deps.referenceBinaries);

  const work = await realpath(await mkdtemp(join(tmpdir(), 'postgres-oracle-diff-')));
  try {
    const runtimeDetails = verifyReferenceIdentity(ref.binaries.postgres, ref.sourceDir, exec);
    const selected = selectScenarios({
      caseId: options.case,
      unitId: options.unit,
      category: options.category,
      filter: env.RAA_ORACLE_FILTER,
    });

    const outcomes = await executeScenarios(selected, {
      concurrency,
      failFast,
      log,
      logError,
      runOne: async scenario => {
        const scenarioWork = join(work, scenario.id);
        await mkdir(scenarioWork, { recursive: true });
        return scenario.run({
          reference: ref.binaries,
          candidate: candidateBinaries,
          sourceDir: ref.sourceDir,
          assetsDir,
          workDir: scenarioWork,
          exec,
          queryTimeoutMs,
          suiteTimeoutMs,
          isRelease: profile === 'release',
        });
      },
    });

    const passed = outcomes.filter(item => item.status === 'pass').length;
    const failed = outcomes.length - passed;
    if (failed > 0) {
      await writeReportIfConfigured(env, {
        mode: 'differential',
        reference: buildReportHeader(runtimeDetails),
        selected: selected.length,
        passed,
        failed,
        audit,
        releaseVerification: { status: 'skipped', reason: 'primary-scenarios-failed' },
        outcomes,
      });
      throwIfFailed(outcomes);
    }

    const isFiltered = Boolean(options.case || options.unit || options.category || env.RAA_ORACLE_FILTER);
    const shouldVerifyRelease =
      !options['skip-release'] &&
      profile !== 'release' &&
      (Boolean(options['verify-release']) ||
        (!isFiltered && profile !== 'debug' && (!deps.candidateBinaries || Boolean(deps.releaseBinaries))));

    let releaseVerification: ReleaseVerificationReport;
    if (!shouldVerifyRelease) {
      const reason = options['skip-release']
        ? 'skip-release-flag'
        : profile === 'release'
          ? 'already-release-profile'
          : profile === 'debug'
            ? 'debug-profile-requested'
            : isFiltered
              ? 'filtered-run'
              : 'injected-candidate-binaries';
      releaseVerification = { status: 'skipped', reason };
    } else {
      const buildStart = Date.now();
      let releaseBins = deps.releaseBinaries;
      if (!releaseBins) {
        log('All primary scenarios passed; building --release binaries for production gate...');
        const buildRes = exec(
          'cargo',
          ['build', '--workspace', '--bins', '--all-features', '--locked', '--offline', '--release'],
          { cwd: target, env, timeoutMs: 1_800_000 },
        );
        if (buildRes.status !== 0) {
          throw new MismatchError(
            `Release build failed (exit ${buildRes.status}): ${asUtf8(buildRes.stderr).slice(0, 800)}`,
            { caseId: 'release-build-gate', phaseId: 'cargo-build-release' },
          );
        }
        releaseBins = await resolveCandidateBinaries(target, env, 'release');
      }
      const buildElapsedMs = Date.now() - buildStart;
      const releaseSet = new Set(RELEASE_VERIFICATION_SCENARIO_IDS);
      const releaseScenarios = selected.filter(item => releaseSet.has(item.id));
      const scenariosToVerify = releaseScenarios.length > 0 ? releaseScenarios : selected;
      const verifyStart = Date.now();
      const releaseOutcomes = await executeScenarios(scenariosToVerify, {
        concurrency,
        failFast,
        idPrefix: 'release:',
        log,
        logError,
        runOne: async scenario => {
          const relWork = join(work, `release-${scenario.id}`);
          await mkdir(relWork, { recursive: true });
          return scenario.run({
            reference: ref.binaries,
            candidate: releaseBins,
            sourceDir: ref.sourceDir,
            assetsDir,
            workDir: relWork,
            exec,
            queryTimeoutMs,
            suiteTimeoutMs,
            isRelease: true,
          });
        },
      });
      throwIfFailed(releaseOutcomes);
      releaseVerification = {
        status: 'passed',
        buildElapsedMs,
        verifyElapsedMs: Date.now() - verifyStart,
        scenarios: scenariosToVerify.map(item => item.id),
      };
    }

    const report: DifferentialReport = {
      mode: 'differential',
      reference: buildReportHeader(runtimeDetails),
      selected: selected.length,
      passed,
      failed: 0,
      audit,
      releaseVerification,
      outcomes,
    };
    await writeReportIfConfigured(env, report);
    log(
      `\nOracle summary: ${passed} passed, 0 failed (of ${selected.length} selected); release gate: ${releaseVerification.status}`,
    );
    return report;
  } finally {
    await makeWritableRecursive(work);
    await rm(work, { recursive: true, force: true });
    if (ref.handle) await ref.handle.cleanup();
  }
}

export async function certifyReference(options: OracleCliOptions, deps: OracleDeps = {}): Promise<DifferentialReport> {
  const exec = deps.exec ?? defaultExec;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));
  const logError = deps.logError ?? ((line: string) => console.error(line));
  const assetsDir = resolve(deps.assetsDir ?? env.RAA_ORACLE_ASSETS ?? here);
  const queryTimeoutMs = parseOptionalInt(options['query-timeout'], 'query-timeout', 30_000, 1000);
  const suiteTimeoutMs = parseOptionalInt(options['suite-timeout'], 'suite-timeout', 1_800_000, 10_000);
  const concurrency = parseOptionalInt(
    options.concurrency,
    'concurrency',
    Math.max(1, Math.min(4, availableParallelism())),
    1,
  );
  const ref = await resolveReference(options, exec, env, deps.referenceBinaries);

  const work = await realpath(await mkdtemp(join(tmpdir(), 'postgres-oracle-certify-')));
  try {
    const runtimeDetails = verifyReferenceIdentity(ref.binaries.postgres, ref.sourceDir, exec);
    const selected = selectScenarios({
      caseId: options.case,
      unitId: options.unit,
      category: options.category,
      filter: env.RAA_ORACLE_FILTER,
    });
    const refAsCandidate: CandidateBinarySet = {
      postgres: ref.binaries.postgres,
      initdb: ref.binaries.initdb,
      pg_ctl: ref.binaries.pg_ctl,
      pg_controldata: ref.binaries.pg_controldata,
      pg_resetwal: ref.binaries.pg_resetwal,
      pg_checksums: ref.binaries.pg_checksums,
      pg_waldump: ref.binaries.pg_waldump,
    };

    const outcomes = await executeScenarios(selected, {
      concurrency,
      failFast: Boolean(options['fail-fast']),
      log,
      logError,
      runOne: async scenario => {
        const run1Work = join(work, scenario.id, 'run1');
        const run2Work = join(work, scenario.id, 'run2');
        await Promise.all([mkdir(run1Work, { recursive: true }), mkdir(run2Work, { recursive: true })]);
        const baseCtx = {
          reference: ref.binaries,
          candidate: refAsCandidate,
          sourceDir: ref.sourceDir,
          assetsDir,
          exec,
          queryTimeoutMs,
          suiteTimeoutMs,
          isRelease: false,
        };
        const res1 = await scenario.run({ ...baseCtx, workDir: run1Work });
        const res2 = await scenario.run({ ...baseCtx, workDir: run2Work });
        if (!res1.digest || res1.digest !== res2.digest) {
          throw new SetupError(`Non-deterministic C reference digest in ${scenario.id}: ${res1.digest} vs ${res2.digest}`);
        }
        return { detail: `two-run C reference deterministic (digest ${res1.digest.slice(0, 12)})`, digest: res1.digest };
      },
    });

    const passed = outcomes.filter(item => item.status === 'pass').length;
    const failed = outcomes.length - passed;
    const report: DifferentialReport = {
      mode: 'certify-reference',
      reference: buildReportHeader(runtimeDetails),
      selected: selected.length,
      passed,
      failed,
      outcomes,
    };
    await writeReportIfConfigured(env, report);
    log(`\nReference certification summary: ${passed} passed, ${failed} failed (of ${selected.length} selected)`);
    throwIfFailed(outcomes, true);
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
    const selected = selectScenarios({
      caseId: values.case,
      unitId: values.unit,
      category: values.category,
      filter: process.env.RAA_ORACLE_FILTER,
    });
    console.log(selected.map(item => item.id).join('\n'));
    return;
  }
  if (command === 'build-reference') {
    await buildReference(values);
    return;
  }
  if (command === 'certify-reference') {
    await certifyReference(values);
    return;
  }
  if (command === 'differential') {
    await differential(values);
    return;
  }
  throw new SetupError(`Unknown oracle command: ${command}`);
}

export { SCENARIO_CATALOG, selectScenarios };

if (import.meta.main) {
  runCli(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof MismatchError ? 1 : 2;
  });
}
