#!/usr/bin/env node
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { auditCandidateWorkspace } from './audit.ts';
import { MismatchError, SetupError } from './errors.ts';
import {
  DEFAULT_FUZZ_SEED,
  DEFAULT_UPSTREAM_UU_LIMIT,
  LARGE_STREAM_ENTRY_BYTES,
  LARGE_STREAM_ENTRY_COUNT,
  MANY_ENTRIES_COUNT,
  SMALL_STREAM_ENTRY_BYTES,
  SMALL_STREAM_ENTRY_COUNT,
  WRITE_STREAM_LARGE_BYTES,
  WRITE_STREAM_SMALL_BYTES,
  buildSyntheticFixtures,
  collectUpstreamUuFixtures,
  writeIncompressibleFile,
  writeManyEntriesTar,
  writeStreamingTarGz,
} from './fixtures.ts';
import { PINNED_REFERENCE, buildReferenceBinaries, verifyReferenceIdentity } from './reference.ts';
import {
  SCENARIO_CATALOG,
  type Scenario,
  selectScenarios,
  verifyBidirectionalInterop,
} from './scenarios/index.ts';
import type {
  BinarySet,
  CargoProfile,
  DifferentialReport,
  ExecFn,
  ReferenceBuildHandle,
  ReleaseVerificationReport,
  ScenarioOutcome,
  ScenarioRunOutput,
} from './types.ts';
import {
  asUtf8,
  defaultExec,
  executableExists,
  fileExists,
  firstDiff,
  isNonEmptyString,
  makeWritableRecursive,
  mustExec,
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
  concurrency: { type: 'string' },
  'skip-upstream-uu': { type: 'boolean', default: false },
  'upstream-uu-limit': { type: 'string' },
  seed: { type: 'string' },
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
  'skip-upstream-uu'?: boolean;
  'upstream-uu-limit'?: string;
  seed?: string;
  'fail-fast'?: boolean;
  'verify-release'?: boolean;
  'skip-release'?: boolean;
  help?: boolean;
}

export interface OracleDeps {
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  candidateBinaries?: BinarySet;
  releaseBinaries?: BinarySet;
  referenceBinaries?: BinarySet;
  rusageExec?: string;
  skipAudit?: boolean;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

export const RELEASE_VERIFICATION_SCENARIO_IDS: readonly string[] = Object.freeze([
  'formats-cli-roundtrip',
  'streaming-memory-and-bomb-bounds',
  'security-extraction-hardening',
  'security-malformed-and-cve',
  'security-mutational-fuzz',
]);

const MUTATIONAL_CLI_SEEDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['seed.7z', ['--format', '7zip']],
  ['seed.a', ['--format', 'arbsd']],
  ['seed.iso', ['--format', 'iso9660']],
  ['seed.xar', ['--format', 'xar']],
  ['seed.tar.bz2', ['--format', 'pax', '--bzip2']],
  ['seed.tar.xz', ['--format', 'pax', '--xz']],
  ['seed.tar.zst', ['--format', 'pax', '--zstd']],
  ['seed.tar.lz4', ['--format', 'pax', '--lz4']],
  ['seed.tar.lz', ['--format', 'pax', '--lzip']],
  ['seed.tar.lzo', ['--format', 'pax', '--lzop']],
  ['seed.tar.Z', ['--format', 'ustar', '-Z']],
  ['seed-aes256.zip', ['--format', 'zip', '--options', 'zip:encryption=aes256', '--passphrase', 'fuzz-pass']],
];

const STREAMING_CHUNK_SEEDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['chunk-bzip2.tar.bz2', ['--format', 'pax', '--bzip2']],
  ['chunk-xz.tar.xz', ['--format', 'pax', '--xz']],
  ['chunk-zstd.tar.zst', ['--format', 'pax', '--zstd']],
  ['chunk-lz4.tar.lz4', ['--format', 'pax', '--lz4']],
  ['chunk-lzip.tar.lz', ['--format', 'pax', '--lzip']],
  ['chunk-lzop.tar.lzo', ['--format', 'pax', '--lzop']],
  ['chunk-compress.tar.Z', ['--format', 'ustar', '-Z']],
  ['chunk-ar.a', ['--format', 'arbsd']],
  ['chunk-iso.iso', ['--format', 'iso9660']],
  ['chunk-xar.xar', ['--format', 'xar']],
  ['chunk-mtree.mtree', ['--format', 'mtree']],
  ['chunk-7z.7z', ['--format', '7zip']],
];

function usage(): string {
  return [
    'oracle.ts <differential|certify-reference|build-reference|list> [options]',
    '  differential --target <dir> (--source <dir> | --reference-dir <dir>) [--case <id>] [--unit <id>] [--category <cat>] [--profile <debug|release>] [--concurrency <n>] [--ref-cache-dir <dir>] [--skip-upstream-uu] [--upstream-uu-limit <n>] [--seed <n>] [--fail-fast] [--verify-release] [--skip-release]',
    '  certify-reference (--source <dir> | --reference-dir <dir>) [--case <id>] [--unit <id>] [--category <cat>] [--concurrency <n>] [--ref-cache-dir <dir>] [--skip-upstream-uu] [--upstream-uu-limit <n>] [--seed <n>] [--fail-fast]',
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
  refBsdtarBin: string,
  exec: ExecFn,
  selected: readonly Scenario[],
  options: OracleCliOptions,
  hasRusageExec: boolean,
): Promise<number> {
  const fixtures = buildSyntheticFixtures();
  const needsUpstream = selected.some(item => item.id === 'corpus-upstream-uu' || item.id === 'security-mutational-fuzz');
  const needsMutationalSeeds = selected.some(item => item.id === 'security-mutational-fuzz');
  const needsStreamingSeeds = selected.some(item => item.id === 'streaming-chunk-boundaries');
  const needsStreamingPayload = hasRusageExec && selected.some(item => item.id === 'streaming-memory-and-bomb-bounds');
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
  if (needsStreamingPayload) {
    const streamDir = join(fixturesDir, 'streaming');
    const writeSrcDir = join(streamDir, 'write-src');
    await mkdir(writeSrcDir, { recursive: true });
    await Promise.all([
      writeStreamingTarGz(join(streamDir, 'streaming-small.tar.gz'), SMALL_STREAM_ENTRY_BYTES, SMALL_STREAM_ENTRY_COUNT),
      writeStreamingTarGz(join(streamDir, 'streaming-96mb.tar.gz'), LARGE_STREAM_ENTRY_BYTES, LARGE_STREAM_ENTRY_COUNT),
      writeIncompressibleFile(join(writeSrcDir, 'small.bin'), WRITE_STREAM_SMALL_BYTES, 0x11111111),
      writeIncompressibleFile(join(writeSrcDir, 'large.bin'), WRITE_STREAM_LARGE_BYTES, 0x22222222),
      writeManyEntriesTar(join(streamDir, 'streaming-many-entries.tar'), MANY_ENTRIES_COUNT),
    ]);
    seedCount += 5;
  }
  if (needsMutationalSeeds || needsStreamingSeeds) {
    const seedSrc = join(fixturesDir, '_seed-src');
    await mkdir(seedSrc, { recursive: true });
    await writeFile(join(seedSrc, 'seed-a.txt'), 'mutational-fuzz-seed-alpha-payload\n'.repeat(16));
    await writeFile(join(seedSrc, 'seed-b.bin'), Buffer.from([0, 1, 2, 3, 250, 251, 254, 255]));
    if (needsMutationalSeeds) {
      const seedDir = join(fixturesDir, 'mutational-seeds');
      await mkdir(seedDir, { recursive: true });
      for (const [name, formatArgs] of MUTATIONAL_CLI_SEEDS) {
        const outPath = join(seedDir, name);
        mustExec(exec, refBsdtarBin, ['-cf', outPath, ...formatArgs, '-C', seedSrc, 'seed-a.txt', 'seed-b.bin'], {
          label: `reference mutational seed ${name}`,
          options: { isSetup: true },
        });
        seedCount += 1;
      }
    }
    if (needsStreamingSeeds) {
      const streamSeedDir = join(fixturesDir, 'streaming-seeds');
      await mkdir(streamSeedDir, { recursive: true });
      for (const [name, formatArgs] of STREAMING_CHUNK_SEEDS) {
        const outPath = join(streamSeedDir, name);
        mustExec(exec, refBsdtarBin, ['-cf', outPath, ...formatArgs, '-C', seedSrc, 'seed-a.txt', 'seed-b.bin'], {
          label: `reference streaming seed ${name}`,
          options: { isSetup: true },
        });
        seedCount += 1;
      }
    }
    await rm(seedSrc, { recursive: true, force: true });
  }
  return Object.keys(fixtures).length + seedCount;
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
  const details = verifyReferenceIdentity(handle.binaries.bsdtar, sourceDir, exec);
  log(`Reference C libarchive ${handle.cached ? 'cached' : 'built'} at ${handle.cacheDir ?? dirname(handle.binaries.bsdtar)} (${details})`);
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
  const defaultConcurrency = Math.max(1, Math.min(4, availableParallelism()));
  const concurrency = parseOptionalInt(options.concurrency, 'concurrency', defaultConcurrency, 1);

  const audit = deps.skipAudit ? undefined : await auditCandidateWorkspace(target);
  const candidateBinaries = deps.candidateBinaries ?? (await resolveCandidateBinaries(target, env, profile));
  const ref = await resolveReference(options, exec, env, deps.referenceBinaries, deps.rusageExec);

  const work = await realpath(await mkdtemp(join(tmpdir(), 'libarchive-oracle-diff-')));
  try {
    const runtimeDetails = verifyReferenceIdentity(ref.binaries.bsdtar, ref.sourceDir, exec);
    const selected = selectScenarios({
      caseId: options.case,
      unitId: options.unit,
      category: options.category,
      filter: env.RAA_ORACLE_FILTER,
    });

    const fixturesDir = join(work, 'fixtures');
    await materializeFixtures(fixturesDir, ref.sourceDir, ref.binaries.bsdtar, exec, selected, options, Boolean(ref.rusageExec));
    const requireUpstreamUu = Boolean(ref.sourceDir && !options['skip-upstream-uu']);
    const refOutputs = new Map<string, ScenarioRunOutput>();

    const outcomes = await runWithConcurrency(selected, concurrency, Boolean(options['fail-fast']), async scenario => {
      const start = Date.now();
      const refWork = join(work, scenario.id, 'ref');
      const candWork = join(work, scenario.id, 'cand');
      const interopWork = join(work, scenario.id, 'interop');
      await Promise.all([
        mkdir(refWork, { recursive: true }),
        mkdir(candWork, { recursive: true }),
        mkdir(interopWork, { recursive: true }),
      ]);

      try {
        const refOut = await scenario.run({
          binaries: ref.binaries,
          fixturesDir,
          workDir: refWork,
          exec,
          seed,
          rusageExec: ref.rusageExec,
          requireUpstreamUu,
          isRelease: profile === 'release',
        });
        refOutputs.set(scenario.id, refOut);
        const candOut = await scenario.run({
          binaries: candidateBinaries,
          fixturesDir,
          workDir: candWork,
          exec,
          seed,
          rusageExec: ref.rusageExec,
          requireUpstreamUu,
          isRelease: profile === 'release',
        });
        const diff = scenario.compare ? scenario.compare(refOut.result, candOut.result) : firstDiff(refOut.result, candOut.result);
        if (diff) {
          throw new MismatchError(`Differential parity mismatch in ${scenario.id}: ${diff}`, {
            caseId: scenario.id,
            phaseId: 'parity',
          });
        }
        const interopChecks = await verifyBidirectionalInterop(
          scenario.id,
          ref.binaries,
          candidateBinaries,
          refOut,
          candOut,
          interopWork,
          exec,
        );
        const elapsedMs = Date.now() - start;
        const detail = interopChecks > 0 ? `parity ok + ${interopChecks} bidirectional C<->Rust checks` : 'live C parity ok';
        const outcome: ScenarioOutcome = {
          id: scenario.id,
          category: scenario.category,
          unit: scenario.unit,
          status: 'pass',
          elapsedMs,
          detail,
        };
        log(`PASS [${scenario.id}] (${elapsedMs}ms): ${detail}`);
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
    });

    const passed = outcomes.filter(item => item.status === 'pass').length;
    const failedItems = outcomes.filter(item => item.status === 'fail');

    if (failedItems.length > 0) {
      const report: DifferentialReport = {
        mode: 'differential',
        reference: {
          project: PINNED_REFERENCE.project,
          version: PINNED_REFERENCE.version,
          commit: PINNED_REFERENCE.commit,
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
      log(`\nOracle summary: ${passed} passed, ${failedItems.length} failed (of ${selected.length} selected); skipped --release gate`);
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
      (Boolean(options['verify-release']) || (!isFiltered && profile !== 'debug' && (!deps.candidateBinaries || Boolean(deps.releaseBinaries))));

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
          { cwd: target, env, timeoutMs: 600_000 },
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
          const relCandWork = join(work, scenario.id, 'release-cand');
          const relInteropWork = join(work, scenario.id, 'release-interop');
          await Promise.all([
            mkdir(relCandWork, { recursive: true }),
            mkdir(relInteropWork, { recursive: true }),
          ]);
          try {
            const refOut = refOutputs.get(scenario.id);
            if (!refOut) {
              throw new SetupError(`Missing cached reference output for release scenario ${scenario.id}`);
            }
            const candOut = await scenario.run({
              binaries: releaseBins,
              fixturesDir,
              workDir: relCandWork,
              exec,
              seed,
              rusageExec: ref.rusageExec,
              requireUpstreamUu,
              isRelease: true,
            });
            const diff = scenario.compare
              ? scenario.compare(refOut.result, candOut.result)
              : firstDiff(refOut.result, candOut.result);
            if (diff) {
              throw new MismatchError(`Release differential parity mismatch in ${scenario.id}: ${diff}`, {
                caseId: scenario.id,
                phaseId: 'release-parity',
              });
            }
            const interopChecks = await verifyBidirectionalInterop(
              scenario.id,
              ref.binaries,
              releaseBins,
              refOut,
              candOut,
              relInteropWork,
              exec,
            );
            const elapsedMs = Date.now() - start;
            const detail =
              interopChecks > 0
                ? `release parity ok + ${interopChecks} bidirectional C<->Rust checks`
                : 'release live C parity ok';
            log(`PASS [release:${scenario.id}] (${elapsedMs}ms): ${detail}`);
            const outcome: ScenarioOutcome = {
              id: `release:${scenario.id}`,
              category: scenario.category,
              unit: scenario.unit,
              status: 'pass',
              elapsedMs,
              detail,
            };
            return { result: outcome, failed: false };
          } catch (error) {
            const elapsedMs = Date.now() - start;
            const message = error instanceof Error ? error.message : String(error);
            const phaseId = error instanceof MismatchError ? error.phaseId : undefined;
            const isSetup = error instanceof SetupError;
            logError(`FAIL [release:${scenario.id}] (${elapsedMs}ms): ${message}`);
            const outcome: ScenarioOutcome = {
              id: `release:${scenario.id}`,
              category: scenario.category,
              unit: scenario.unit,
              status: 'fail',
              elapsedMs,
              error: message,
              phaseId,
              isSetup,
            };
            return { result: outcome, failed: true };
          }
        },
      );

      const releaseFailed = releaseOutcomes.filter(item => item.status === 'fail');
      if (releaseFailed.length > 0) {
        await writeReportIfConfigured(env, {
          mode: 'differential',
          reference: {
            project: PINNED_REFERENCE.project,
            version: PINNED_REFERENCE.version,
            commit: PINNED_REFERENCE.commit,
            runtimeDetails,
          },
          seed,
          selected: selected.length,
          passed,
          failed: releaseFailed.length,
          audit,
          releaseVerification: {
            status: 'skipped',
            reason: 'release-scenarios-failed',
            buildElapsedMs,
            verifyElapsedMs: Date.now() - verifyStart,
            scenarios: scenariosToVerify.map(item => item.id),
          },
          outcomes: [...outcomes, ...releaseOutcomes],
        });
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
  const seed = parseOptionalInt(options.seed, 'seed', DEFAULT_FUZZ_SEED);
  const defaultConcurrency = Math.max(1, Math.min(4, availableParallelism()));
  const concurrency = parseOptionalInt(options.concurrency, 'concurrency', defaultConcurrency, 1);
  const ref = await resolveReference(options, exec, env, deps.referenceBinaries, deps.rusageExec);

  const work = await realpath(await mkdtemp(join(tmpdir(), 'libarchive-oracle-certify-')));
  try {
    const runtimeDetails = verifyReferenceIdentity(ref.binaries.bsdtar, ref.sourceDir, exec);
    const selected = selectScenarios({
      caseId: options.case,
      unitId: options.unit,
      category: options.category,
      filter: env.RAA_ORACLE_FILTER,
    });

    const fixturesDir = join(work, 'fixtures');
    await materializeFixtures(fixturesDir, ref.sourceDir, ref.binaries.bsdtar, exec, selected, options, Boolean(ref.rusageExec));
    const requireUpstreamUu = Boolean(ref.sourceDir && !options['skip-upstream-uu']);

    const outcomes = await runWithConcurrency(selected, concurrency, Boolean(options['fail-fast']), async scenario => {
      const start = Date.now();
      const run1Work = join(work, scenario.id, 'run1');
      const run2Work = join(work, scenario.id, 'run2');
      await Promise.all([mkdir(run1Work, { recursive: true }), mkdir(run2Work, { recursive: true })]);

      try {
        const out1 = await scenario.run({
          binaries: ref.binaries,
          fixturesDir,
          workDir: run1Work,
          exec,
          seed,
          rusageExec: ref.rusageExec,
          requireUpstreamUu,
        });
        const out2 = await scenario.run({
          binaries: ref.binaries,
          fixturesDir,
          workDir: run2Work,
          exec,
          seed,
          rusageExec: ref.rusageExec,
          requireUpstreamUu,
        });
        const diff = firstDiff(out1.result, out2.result);
        if (diff) {
          throw new SetupError(`Non-deterministic C reference behavior in ${scenario.id}: ${diff}`);
        }
        const elapsedMs = Date.now() - start;
        const outcome: ScenarioOutcome = {
          id: scenario.id,
          category: scenario.category,
          unit: scenario.unit,
          status: 'pass',
          elapsedMs,
          detail: 'two-run C reference deterministic ok',
        };
        log(`PASS [${scenario.id}] (${elapsedMs}ms): two-run C reference deterministic ok`);
        return { result: outcome, failed: false };
      } catch (error) {
        const elapsedMs = Date.now() - start;
        const message = error instanceof Error ? error.message : String(error);
        const outcome: ScenarioOutcome = {
          id: scenario.id,
          category: scenario.category,
          unit: scenario.unit,
          status: 'fail',
          elapsedMs,
          error: message,
          isSetup: error instanceof SetupError,
        };
        logError(`FAIL [${scenario.id}] (${elapsedMs}ms): ${message}`);
        return { result: outcome, failed: true };
      }
    });

    const passed = outcomes.filter(item => item.status === 'pass').length;
    const failedItems = outcomes.filter(item => item.status === 'fail');
    const report: DifferentialReport = {
      mode: 'certify-reference',
      reference: {
        project: PINNED_REFERENCE.project,
        version: PINNED_REFERENCE.version,
        commit: PINNED_REFERENCE.commit,
        runtimeDetails,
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
