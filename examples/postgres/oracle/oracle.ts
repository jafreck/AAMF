#!/usr/bin/env node
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { auditCandidateWorkspace } from './audit.ts';
import { MismatchError, SetupError } from './errors.ts';
import { DEFAULT_FUZZ_SEED } from './fuzzer.ts';
import {
  PINNED_REFERENCE,
  buildReferenceBinaries,
  fetchUpstreamSqllogictest,
  verifyReferenceIdentity,
} from './reference.ts';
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
  seed: { type: 'string' },
  'query-timeout': { type: 'string' },
  'suite-timeout': { type: 'string' },
  'require-upstream-slt': { type: 'boolean', default: false },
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
  seed?: string;
  'query-timeout'?: string;
  'suite-timeout'?: string;
  'require-upstream-slt'?: boolean;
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
  'sql-differential-corpus',
  'sql-sqllogictest',
  'isolation-hermitage-mvcc-ssi',
  'storage-crash-recovery-sigkill',
  'storage-pgdata-wal-bidirectional',
  'storage-pg-dump-roundtrip',
  'storage-cluster-cli-parity',
  'storage-replication-parity',
  'storage-performance-and-eviction',
  'fuzz-differential-tlp-norec',
]);

function usage(): string {
  return [
    'oracle.ts <differential|certify-reference|build-reference|fetch-sqllogictest|list> [options]',
    '  differential --target <dir> (--source <dir> | --reference-dir <dir>) [--case <id>] [--unit <id>] [--category <cat>] [--profile <debug|release>] [--concurrency <n>] [--ref-cache-dir <dir>] [--seed <n>] [--query-timeout <ms>] [--suite-timeout <ms>] [--require-upstream-slt] [--fail-fast] [--verify-release] [--skip-release]',
    '  certify-reference (--source <dir> | --reference-dir <dir>) [--case <id>] [--unit <id>] [--category <cat>] [--concurrency <n>] [--ref-cache-dir <dir>] [--seed <n>] [--query-timeout <ms>] [--suite-timeout <ms>] [--require-upstream-slt] [--fail-fast]',
    '  build-reference --source <dir> [--ref-cache-dir <dir>]',
    '  fetch-sqllogictest',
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
): Promise<{
  binaries: ReferenceBinarySet;
  sourceDir: string | null;
  handle: ReferenceBuildHandle | null;
}> {
  const sourceOpt = options.source ?? env.RAA_SOURCE_PATH;
  const resolvedSource = sourceOpt ? resolve(sourceOpt) : null;
  if (injected) {
    return { binaries: injected, sourceDir: resolvedSource, handle: null };
  }
  const refDirOpt = options['reference-dir'] ?? env.RAA_POSTGRES_REF_DIR;
  if (refDirOpt) {
    return {
      binaries: await resolveReferenceBinariesFromDir(refDirOpt),
      sourceDir: resolvedSource,
      handle: null,
    };
  }
  if (resolvedSource && (await fileExists(join(resolvedSource, 'meson.build')))) {
    const handle = await buildReferenceBinaries(resolvedSource, exec, {
      cacheDir: options['ref-cache-dir'],
      env,
    });
    return { binaries: handle.binaries, sourceDir: resolvedSource, handle };
  }
  throw new SetupError(
    'Requires --reference-dir, RAA_POSTGRES_REF_DIR, or --source / RAA_SOURCE_PATH containing PostgreSQL 19.0 meson.build',
  );
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  failFast: boolean,
  worker: (item: T) => Promise<{ result: R; failed: boolean }>,
): Promise<R[]> {
  const results: Array<R | undefined> = Array.from({ length: items.length });
  const effective = failFast ? 1 : Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let stopped = false;

  async function loop(): Promise<void> {
    while (!stopped) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      const { result, failed } = await worker(items[idx]);
      results[idx] = result;
      if (failed && failFast) stopped = true;
    }
  }

  await Promise.all(Array.from({ length: effective }, () => loop()));
  return results.filter((item): item is R => item !== undefined);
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

export async function buildReference(
  options: OracleCliOptions,
  deps: OracleDeps = {},
): Promise<ReferenceBuildHandle> {
  const exec = deps.exec ?? defaultExec;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));
  const sourceDir = resolve(requireOption(options.source ?? env.RAA_SOURCE_PATH, 'source'));
  const handle = await buildReferenceBinaries(sourceDir, exec, {
    cacheDir: options['ref-cache-dir'],
    env,
  });
  const details = verifyReferenceIdentity(handle.binaries.postgres, sourceDir, exec);
  log(
    `Reference C PostgreSQL 19.0 ${handle.cached ? 'cached' : 'built'} at ${handle.cacheDir ?? dirname(handle.binaries.postgres)} (${details})`,
  );
  return handle;
}

export async function differential(
  options: OracleCliOptions,
  deps: OracleDeps = {},
): Promise<DifferentialReport> {
  const exec = deps.exec ?? defaultExec;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));
  const logError = deps.logError ?? ((line: string) => console.error(line));
  const target = resolve(requireOption(options.target, 'target'));
  const assetsDir = resolve(deps.assetsDir ?? env.RAA_ORACLE_ASSETS ?? here);
  const profile = parseProfile(options.profile);
  const seed = parseOptionalInt(options.seed, 'seed', DEFAULT_FUZZ_SEED);
  const queryTimeoutMs = parseOptionalInt(options['query-timeout'], 'query-timeout', 30_000, 1000);
  const suiteTimeoutMs = parseOptionalInt(options['suite-timeout'], 'suite-timeout', 1_800_000, 10_000);
  const requireUpstreamSlt = Boolean(options['require-upstream-slt']);
  const defaultConcurrency = Math.max(1, Math.min(4, availableParallelism()));
  const concurrency = parseOptionalInt(options.concurrency, 'concurrency', defaultConcurrency, 1);

  const audit = deps.skipAudit ? undefined : await auditCandidateWorkspace(target);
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

    const outcomes = await runWithConcurrency<Scenario, ScenarioOutcome>(
      selected,
      concurrency,
      Boolean(options['fail-fast']),
      async scenario => {
        const start = Date.now();
        const scenarioWork = join(work, scenario.id);
        await mkdir(scenarioWork, { recursive: true });
        try {
          const result = await scenario.run({
            reference: ref.binaries,
            candidate: candidateBinaries,
            sourceDir: ref.sourceDir,
            assetsDir,
            workDir: scenarioWork,
            exec,
            seed,
            queryTimeoutMs,
            suiteTimeoutMs,
            isRelease: profile === 'release',
            requireUpstreamSlt,
          });
          const elapsedMs = Date.now() - start;
          const outcome: ScenarioOutcome = {
            id: scenario.id,
            category: scenario.category,
            unit: scenario.unit,
            status: 'pass',
            elapsedMs,
            detail: result.detail,
            digest: result.digest,
          };
          log(`PASS [${scenario.id}] (${elapsedMs}ms): ${result.detail}`);
          return { result: outcome, failed: false };
        } catch (error) {
          const elapsedMs = Date.now() - start;
          const message = error instanceof Error ? error.message : String(error);
          const phaseId = error instanceof MismatchError ? error.phaseId : undefined;
          const isSetup = error instanceof SetupError;
          const outcome: ScenarioOutcome = {
            id: scenario.id,
            category: scenario.category,
            unit: scenario.unit,
            status: 'fail',
            elapsedMs,
            error: message,
            phaseId,
            isSetup,
          };
          logError(`FAIL [${scenario.id}] (${elapsedMs}ms): ${message}`);
          return { result: outcome, failed: true };
        }
      },
    );

    const passed = outcomes.filter(item => item.status === 'pass').length;
    const failedItems = outcomes.filter(item => item.status === 'fail');

    if (failedItems.length > 0) {
      const report: DifferentialReport = {
        mode: 'differential',
        reference: {
          project: PINNED_REFERENCE.project,
          version: PINNED_REFERENCE.version,
          commit: PINNED_REFERENCE.commit,
          pgControlVersion: PINNED_REFERENCE.pgControlVersion,
          catalogVersionNo: PINNED_REFERENCE.catalogVersionNo,
          runtimeDetails,
        },
        seed,
        selected: selected.length,
        passed,
        failed: failedItems.length,
        audit,
        releaseVerification: { status: 'skipped', reason: 'primary-scenarios-failed' },
        outcomes,
      };
      await writeReportIfConfigured(env, report);
      const anySetup = failedItems.some(item => item.isSetup);
      const summary = failedItems.map(item => `[${item.id}] ${item.error}`).join('\n\n');
      if (anySetup) throw new SetupError(summary);
      throw new MismatchError(summary, {
        caseId: failedItems[0]?.id,
        phaseId: failedItems[0]?.phaseId,
      });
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

      const releaseOutcomes = await runWithConcurrency<Scenario, ScenarioOutcome>(
        scenariosToVerify,
        concurrency,
        Boolean(options['fail-fast']),
        async scenario => {
          const start = Date.now();
          const relWork = join(work, `release-${scenario.id}`);
          await mkdir(relWork, { recursive: true });
          try {
            const result = await scenario.run({
              reference: ref.binaries,
              candidate: releaseBins,
              sourceDir: ref.sourceDir,
              assetsDir,
              workDir: relWork,
              exec,
              seed,
              queryTimeoutMs,
              suiteTimeoutMs,
              isRelease: true,
              requireUpstreamSlt,
            });
            const elapsedMs = Date.now() - start;
            log(`PASS [release:${scenario.id}] (${elapsedMs}ms): ${result.detail}`);
            return {
              result: {
                id: `release:${scenario.id}`,
                category: scenario.category,
                unit: scenario.unit,
                status: 'pass',
                elapsedMs,
                detail: result.detail,
                digest: result.digest,
              },
              failed: false,
            };
          } catch (error) {
            const elapsedMs = Date.now() - start;
            const message = error instanceof Error ? error.message : String(error);
            const phaseId = error instanceof MismatchError ? error.phaseId : undefined;
            const isSetup = error instanceof SetupError;
            logError(`FAIL [release:${scenario.id}] (${elapsedMs}ms): ${message}`);
            return {
              result: {
                id: `release:${scenario.id}`,
                category: scenario.category,
                unit: scenario.unit,
                status: 'fail',
                elapsedMs,
                error: message,
                phaseId,
                isSetup,
              },
              failed: true,
            };
          }
        },
      );

      const releaseFailed = releaseOutcomes.filter(item => item.status === 'fail');
      if (releaseFailed.length > 0) {
        const anySetup = releaseFailed.some(item => item.isSetup);
        const summary = releaseFailed.map(item => `[${item.id}] ${item.error}`).join('\n\n');
        if (anySetup) throw new SetupError(summary);
        throw new MismatchError(summary, {
          caseId: releaseFailed[0]?.id,
          phaseId: releaseFailed[0]?.phaseId,
        });
      }
      releaseVerification = {
        status: 'passed',
        buildElapsedMs,
        verifyElapsedMs: Date.now() - verifyStart,
        scenarios: scenariosToVerify.map(item => item.id),
      };
    }

    const report: DifferentialReport = {
      mode: 'differential',
      reference: {
        project: PINNED_REFERENCE.project,
        version: PINNED_REFERENCE.version,
        commit: PINNED_REFERENCE.commit,
        pgControlVersion: PINNED_REFERENCE.pgControlVersion,
        catalogVersionNo: PINNED_REFERENCE.catalogVersionNo,
        runtimeDetails,
      },
      seed,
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

export async function certifyReference(
  options: OracleCliOptions,
  deps: OracleDeps = {},
): Promise<DifferentialReport> {
  const exec = deps.exec ?? defaultExec;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));
  const logError = deps.logError ?? ((line: string) => console.error(line));
  const assetsDir = resolve(deps.assetsDir ?? env.RAA_ORACLE_ASSETS ?? here);
  const seed = parseOptionalInt(options.seed, 'seed', DEFAULT_FUZZ_SEED);
  const queryTimeoutMs = parseOptionalInt(options['query-timeout'], 'query-timeout', 30_000, 1000);
  const suiteTimeoutMs = parseOptionalInt(options['suite-timeout'], 'suite-timeout', 1_800_000, 10_000);
  const requireUpstreamSlt = Boolean(options['require-upstream-slt']);
  const defaultConcurrency = Math.max(1, Math.min(4, availableParallelism()));
  const concurrency = parseOptionalInt(options.concurrency, 'concurrency', defaultConcurrency, 1);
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

    const outcomes = await runWithConcurrency<Scenario, ScenarioOutcome>(
      selected,
      concurrency,
      Boolean(options['fail-fast']),
      async scenario => {
        const start = Date.now();
        const run1Work = join(work, scenario.id, 'run1');
        const run2Work = join(work, scenario.id, 'run2');
        await Promise.all([mkdir(run1Work, { recursive: true }), mkdir(run2Work, { recursive: true })]);
        try {
          const res1 = await scenario.run({
            reference: ref.binaries,
            candidate: refAsCandidate,
            sourceDir: ref.sourceDir,
            assetsDir,
            workDir: run1Work,
            exec,
            seed,
            queryTimeoutMs,
            suiteTimeoutMs,
            isRelease: false,
            requireUpstreamSlt,
          });
          const res2 = await scenario.run({
            reference: ref.binaries,
            candidate: refAsCandidate,
            sourceDir: ref.sourceDir,
            assetsDir,
            workDir: run2Work,
            exec,
            seed,
            queryTimeoutMs,
            suiteTimeoutMs,
            isRelease: false,
            requireUpstreamSlt,
          });
          if (!res1.digest || res1.digest !== res2.digest) {
            throw new SetupError(
              `Non-deterministic C reference digest in ${scenario.id}: ${res1.digest} vs ${res2.digest}`,
            );
          }
          const elapsedMs = Date.now() - start;
          log(`PASS [${scenario.id}] (${elapsedMs}ms): two-run C reference deterministic (digest ${res1.digest.slice(0, 12)})`);
          return {
            result: {
              id: scenario.id,
              category: scenario.category,
              unit: scenario.unit,
              status: 'pass',
              elapsedMs,
              detail: res1.detail,
              digest: res1.digest,
            } satisfies ScenarioOutcome,
            failed: false,
          };
        } catch (error) {
          const elapsedMs = Date.now() - start;
          const message = error instanceof Error ? error.message : String(error);
          logError(`FAIL [${scenario.id}] (${elapsedMs}ms): ${message}`);
          return {
            result: {
              id: scenario.id,
              category: scenario.category,
              unit: scenario.unit,
              status: 'fail',
              elapsedMs,
              error: message,
              isSetup: error instanceof SetupError,
            } satisfies ScenarioOutcome,
            failed: true,
          };
        }
      },
    );

    const passed = outcomes.filter(item => item.status === 'pass').length;
    const failedItems = outcomes.filter(item => item.status === 'fail');
    const report: DifferentialReport = {
      mode: 'certify-reference',
      reference: {
        project: PINNED_REFERENCE.project,
        version: PINNED_REFERENCE.version,
        commit: PINNED_REFERENCE.commit,
        pgControlVersion: PINNED_REFERENCE.pgControlVersion,
        catalogVersionNo: PINNED_REFERENCE.catalogVersionNo,
        runtimeDetails,
      },
      seed,
      selected: selected.length,
      passed,
      failed: failedItems.length,
      outcomes,
    };
    await writeReportIfConfigured(env, report);
    log(
      `\nReference certification summary: ${passed} passed, ${failedItems.length} failed (of ${selected.length} selected)`,
    );
    if (failedItems.length > 0) {
      throw new SetupError(failedItems.map(item => `[${item.id}] ${item.error}`).join('\n\n'));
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
  if (command === 'fetch-sqllogictest') {
    const staged = await fetchUpstreamSqllogictest(defaultExec, join(here, '.slt-corpus'));
    console.log(`Staged ${staged.files.length} pinned sqllogictest files at ${staged.dir}`);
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
    process.exitCode = error instanceof MismatchError ? 1 : error instanceof SetupError ? 2 : 2;
  });
}
