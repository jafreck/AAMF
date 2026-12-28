#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { MismatchError, SetupError } from './client/session.ts';
import { tailLog } from './harness/assert.ts';
import {
  type OracleContext,
  type ProcessLogSnapshot,
  buildCelebornJvmClasspath,
  createDirectBinaryLauncher,
  createJvmWorkerLauncher,
  resolveCandidateBinary,
  verifyPinnedCelebornSource,
} from './harness/cluster.ts';
import { type HdfsBackend, startHdfsBackend } from './harness/hdfs-container.ts';
import { type MockMastersHandle, startMockMasters } from './harness/mock-master.ts';
import { type MockS3Handle, startMockS3 } from './harness/mock-s3.ts';
import { type S3Backend, startGarageBackend } from './harness/s3-container.ts';
import {
  CORE_SCENARIO_IDS,
  HARDENING_SCENARIO_IDS,
  HDFS_SCENARIO_IDS,
  LIVE_SCENARIO_IDS,
  S3_SCENARIO_IDS,
  type Scenario,
  selectScenarios,
} from './scenarios/index.ts';

const FLAGS = {
  target: { type: 'string' },
  source: { type: 'string' },
  binary: { type: 'string' },
  profile: { type: 'string', default: 'debug' },
  case: { type: 'string' },
  tag: { type: 'string' },
  timeout: { type: 'string', default: '30000' },
  concurrency: { type: 'string' },
  'log-dir': { type: 'string' },
  'skip-build': { type: 'boolean', default: false },
  'certify-jvm': { type: 'boolean', default: false },
  'hdfs-uri': { type: 'string' },
  'webhdfs-uri': { type: 'string' },
  'hdfs-image': { type: 'string' },
  's3-endpoint': { type: 'string' },
  's3-bucket': { type: 'string' },
  's3-region': { type: 'string' },
  's3-access-key': { type: 'string' },
  's3-secret-key': { type: 'string' },
  'garage-image': { type: 'string' },
  'container-runtime': { type: 'string' },
  hdfs: { type: 'boolean', default: false },
  live: { type: 'boolean', default: false },
  s3: { type: 'boolean', default: false },
  hardening: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
} as const;

interface CliOptions {
  target?: string;
  source?: string;
  binary?: string;
  profile?: string;
  case?: string;
  tag?: string;
  timeout?: string;
  concurrency?: string;
  'log-dir'?: string;
  'skip-build'?: boolean;
  'certify-jvm'?: boolean;
  'hdfs-uri'?: string;
  'webhdfs-uri'?: string;
  'hdfs-image'?: string;
  's3-endpoint'?: string;
  's3-bucket'?: string;
  's3-region'?: string;
  's3-access-key'?: string;
  's3-secret-key'?: string;
  'garage-image'?: string;
  'container-runtime'?: string;
}

interface SuiteOptions {
  concurrency: number;
  logDir?: string;
  withMockMasters?: boolean;
  withMockS3?: boolean;
}

class ReportedSuiteError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.name = 'ReportedSuiteError';
    this.exitCode = exitCode;
  }
}

function usage(): string {
  return [
    'oracle.ts <verify|certify-jvm|qualify-live|qualify-hdfs|qualify-s3|list> [options]',
    '  verify --target <dir> [--case <id>] [--tag <tag>] [--binary <path>] [--profile <debug|release>] [--concurrency <n>] [--log-dir <dir>] [--timeout <ms>]',
    '  certify-jvm --source <celeborn-0.7.0-dir> [--case <id>] [--tag <tag>] [--concurrency <n>] [--log-dir <dir>] [--skip-build] [--timeout <ms>]',
    '  qualify-live --source <celeborn-0.7.0-dir> [--certify-jvm] [--target <rust-dir>] [--binary <path>] [--profile <debug|release>] [--case <id>] [--tag <tag>] [--log-dir <dir>] [--skip-build] [--timeout <ms>]',
    '  qualify-hdfs [--certify-jvm --source <celeborn-0.7.0-dir>] [--target <rust-dir>] [--binary <path>] [--profile <debug|release>] [--case <id>] [--tag <tag>] [--log-dir <dir>] [--container-runtime <docker|podman|nerdctl|colima>] [--hdfs-image <image>] [--hdfs-uri <uri>] [--webhdfs-uri <uri>] [--skip-build] [--timeout <ms>]',
    '  qualify-s3 [--certify-jvm --source <celeborn-0.7.0-dir>] [--target <rust-dir>] [--binary <path>] [--profile <debug|release>] [--case <id>] [--tag <tag>] [--log-dir <dir>] [--container-runtime <docker|podman|nerdctl|colima>] [--garage-image <image>] [--s3-endpoint <url>] [--s3-bucket <name>] [--s3-region <region>] [--s3-access-key <key>] [--s3-secret-key <secret>] [--skip-build] [--timeout <ms>]',
    '  list [--hardening | --hdfs | --live | --s3]',
  ].join('\n');
}

function requireOption(value: string | undefined, name: string): string {
  if (!value) throw new SetupError(`Missing required option: --${name}`);
  return value;
}

function parseTimeout(raw: string | undefined): number {
  const timeoutMs = Number(raw);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new SetupError(`Invalid --timeout: ${raw}`);
  return timeoutMs;
}

function parseConcurrency(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new SetupError(`Invalid --concurrency: ${raw} (expected positive integer)`);
  }
  return parsed;
}

function parseProfile(raw: string | undefined, fallback: 'debug' | 'release'): 'debug' | 'release' {
  const profile = raw ?? fallback;
  if (profile !== 'debug' && profile !== 'release') {
    throw new SetupError(`Invalid --profile: ${profile} (expected debug or release)`);
  }
  return profile;
}

function resolveLogDir(raw: string | undefined): string | undefined {
  const value = raw ?? process.env.RAA_ORACLE_LOG_DIR;
  return value ? resolve(value) : undefined;
}

async function persistProcessLogs(
  logDir: string,
  scenarioId: string,
  logs: readonly ProcessLogSnapshot[],
): Promise<string | null> {
  const nonEmpty = logs.filter(entry => entry.output.trim().length > 0);
  if (nonEmpty.length === 0) return null;
  const scenarioDir = join(logDir, scenarioId);
  await mkdir(scenarioDir, { recursive: true });
  const counts = new Map<string, number>();
  for (const entry of nonEmpty) {
    const safe = entry.label.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'process';
    const seen = (counts.get(safe) ?? 0) + 1;
    counts.set(safe, seen);
    const fileName = seen === 1 ? `${safe}.log` : `${safe}-${seen}.log`;
    await writeFile(join(scenarioDir, fileName), entry.output, 'utf8');
  }
  return scenarioDir;
}

function formatLogSnippet(logs: readonly ProcessLogSnapshot[], existingMessage: string): string {
  const snippets: string[] = [];
  for (const entry of logs) {
    const tail = tailLog(entry.output, 12, 800);
    if (!tail || existingMessage.includes(tail)) continue;
    snippets.push(`--- ${entry.label} ---\n${tail}`);
  }
  return snippets.join('\n');
}

async function runSingleScenario(
  scenario: Scenario,
  baseCtx: OracleContext,
  options: SuiteOptions,
): Promise<{ id: string; ok: true; detail: string; elapsed: number } | { id: string; ok: false; message: string; elapsed: number; setup: boolean }> {
  let masters: MockMastersHandle | undefined = baseCtx.masters;
  let mockS3: MockS3Handle | null | undefined = baseCtx.mockS3;
  const ownedMasters = Boolean(options.withMockMasters);
  const ownedS3 = Boolean(options.withMockS3);
  const capturedLogs: ProcessLogSnapshot[] = [];
  const start = Date.now();
  try {
    if (ownedMasters) masters = await startMockMasters();
    if (ownedS3) mockS3 = await startMockS3({ requireAuth: true });
    const scenarioCtx: OracleContext = {
      ...baseCtx,
      masters,
      mockS3,
      recordProcessLogs: logs => {
        capturedLogs.push(...logs);
      },
    };
    const detail = await scenario.run(scenarioCtx);
    const elapsed = Date.now() - start;
    console.log(`PASS [${scenario.id}] (${elapsed}ms): ${detail}`);
    return { id: scenario.id, ok: true, detail, elapsed };
  } catch (error) {
    const elapsed = Date.now() - start;
    let message = error instanceof Error ? error.message : String(error);
    if (options.logDir && capturedLogs.length > 0) {
      const savedDir = await persistProcessLogs(options.logDir, scenario.id, capturedLogs);
      if (savedDir) message = `${message}\nProcess logs: ${savedDir}`;
    } else if (capturedLogs.length > 0) {
      const snippet = formatLogSnippet(capturedLogs, message);
      if (snippet) message = `${message}\n${snippet}`;
    }
    console.error(`FAIL [${scenario.id}] (${elapsed}ms): ${message}`);
    return { id: scenario.id, ok: false, message, elapsed, setup: error instanceof SetupError };
  } finally {
    if (ownedS3 && mockS3) await mockS3.close();
    if (ownedMasters && masters) await masters.close();
  }
}

async function runSuite(
  scenarios: readonly Scenario[],
  baseCtx: OracleContext,
  options: SuiteOptions,
): Promise<void> {
  const passed: Array<{ id: string; detail: string; elapsed: number }> = [];
  const failed: Array<{ id: string; message: string; elapsed: number; setup: boolean }> = [];

  const record = (result: Awaited<ReturnType<typeof runSingleScenario>>): void => {
    if (result.ok) passed.push({ id: result.id, detail: result.detail, elapsed: result.elapsed });
    else failed.push({ id: result.id, message: result.message, elapsed: result.elapsed, setup: result.setup });
  };

  let startIndex = 0;
  if (scenarios.length > 0 && scenarios[0].gate) {
    const gateResult = await runSingleScenario(scenarios[0], baseCtx, options);
    record(gateResult);
    startIndex = 1;
    if (!gateResult.ok && scenarios.length > 1) {
      console.error(
        `Gate scenario [${scenarios[0].id}] failed; skipping remaining ${scenarios.length - 1} scenarios until startup and registration succeeds.`,
      );
      startIndex = scenarios.length;
    }
  }

  const remaining = scenarios.slice(startIndex);
  const workerCount = Math.min(Math.max(1, options.concurrency), Math.max(1, remaining.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < remaining.length) {
        const scenario = remaining[cursor++];
        record(await runSingleScenario(scenario, baseCtx, options));
      }
    }),
  );

  console.log(`\nOracle summary: ${passed.length} passed, ${failed.length} failed (of ${scenarios.length} selected)`);
  if (failed.length > 0) {
    const anySetup = failed.some(item => item.setup);
    throw new ReportedSuiteError(`${failed.length} scenario(s) failed`, anySetup ? 2 : 1);
  }
}

async function runVerify(options: CliOptions): Promise<void> {
  const target = resolve(requireOption(options.target, 'target'));
  const timeoutMs = parseTimeout(options.timeout);
  const profile = parseProfile(options.profile, 'debug');
  const concurrency = parseConcurrency(options.concurrency, 4);
  const logDir = resolveLogDir(options['log-dir']);
  const binary = await resolveCandidateBinary(target, options.binary, profile);
  const selected = selectScenarios('core', { caseId: options.case, tag: options.tag, includeHardening: true });

  await runSuite(
    selected,
    { subjectKind: 'rust', target, binary, timeoutMs },
    { concurrency, logDir, withMockMasters: true, withMockS3: true },
  );
}

async function runCertifyJvm(options: CliOptions): Promise<void> {
  const source = resolve(requireOption(options.source, 'source'));
  const timeoutMs = parseTimeout(options.timeout);
  const concurrency = parseConcurrency(options.concurrency, 4);
  const logDir = resolveLogDir(options['log-dir']);
  verifyPinnedCelebornSource(source);
  const classpath = buildCelebornJvmClasspath(source, options['skip-build']);
  const selected = selectScenarios('core', { caseId: options.case, tag: options.tag, includeHardening: false });

  await runSuite(
    selected,
    {
      subjectKind: 'jvm',
      target: source,
      binary: 'java',
      source,
      classpath,
      timeoutMs,
      workerLauncher: createJvmWorkerLauncher(classpath),
    },
    { concurrency, logDir, withMockMasters: true, withMockS3: true },
  );
}

async function runQualifyLive(options: CliOptions): Promise<void> {
  const source = resolve(requireOption(options.source, 'source'));
  const certifyJvm = Boolean(options['certify-jvm']);
  const hasTarget = Boolean(options.target || options.binary);
  if (!certifyJvm && !hasTarget) {
    throw new SetupError('qualify-live requires --certify-jvm and/or --target <rust-dir>');
  }
  const timeoutMs = parseTimeout(options.timeout);
  const concurrency = parseConcurrency(options.concurrency, 1);
  const logDir = resolveLogDir(options['log-dir']);
  const profile = parseProfile(options.profile, 'release');
  verifyPinnedCelebornSource(source);
  const classpath = buildCelebornJvmClasspath(source, options['skip-build']);

  const target = hasTarget ? resolve(requireOption(options.target, 'target')) : null;
  const rustBinary = target ? await resolveCandidateBinary(target, options.binary, profile) : null;

  if (certifyJvm) {
    const selected = selectScenarios('live', { caseId: options.case, tag: options.tag, includeMixedOnly: false });
    console.log(`Certifying live Master<->Worker oracle (${selected.length} scenarios) against Celeborn 0.7.0 JVM...`);
    await runSuite(
      selected,
      { subjectKind: 'jvm', target: source, binary: 'java', source, classpath, timeoutMs },
      { concurrency, logDir },
    );
  }

  if (target && rustBinary) {
    const selected = selectScenarios('live', { caseId: options.case, tag: options.tag, includeMixedOnly: true });
    console.log(`Qualifying Rust Worker (${rustBinary}) against live Celeborn 0.7.0 JVM Master/Worker (${selected.length} scenarios)...`);
    await runSuite(
      selected,
      { subjectKind: 'rust', target, binary: rustBinary, source, classpath, timeoutMs },
      { concurrency, logDir },
    );
  }
}

async function runQualifyHdfs(options: CliOptions): Promise<void> {
  const certifyJvm = Boolean(options['certify-jvm']);
  const hasTarget = Boolean(options.target || options.binary);
  if (!certifyJvm && !hasTarget) {
    throw new SetupError('qualify-hdfs requires --certify-jvm --source <celeborn-0.7.0-dir> and/or --target <rust-dir>');
  }
  const timeoutMs = parseTimeout(options.timeout);
  const concurrency = parseConcurrency(options.concurrency, 1);
  const logDir = resolveLogDir(options['log-dir']);
  const profile = parseProfile(options.profile, 'release');
  const selected = selectScenarios('hdfs', { caseId: options.case, tag: options.tag });

  let source: string | null = null;
  let classpath: string | null = null;
  if (certifyJvm) {
    source = resolve(requireOption(options.source, 'source'));
    verifyPinnedCelebornSource(source);
    classpath = buildCelebornJvmClasspath(source, options['skip-build']);
  }

  const target = hasTarget ? resolve(requireOption(options.target, 'target')) : null;
  const rustBinary = target ? await resolveCandidateBinary(target, options.binary, profile) : null;

  let hdfs: HdfsBackend | null = null;
  try {
    hdfs = await startHdfsBackend({
      preferredRuntime: options['container-runtime'],
      image: options['hdfs-image'],
      hdfsUri: options['hdfs-uri'],
      webHdfsUri: options['webhdfs-uri'],
      timeoutMs: Math.max(timeoutMs, 90000),
    });

    if (source && classpath) {
      console.log(`Certifying HDFS oracle (${selected.length} scenarios) against Celeborn 0.7.0 JVM Worker (${hdfs.baseDir})...`);
      await runSuite(
        selected,
        {
          subjectKind: 'jvm',
          target: source,
          binary: 'java',
          source,
          classpath,
          hdfs,
          timeoutMs,
          workerLauncher: createJvmWorkerLauncher(classpath, { HADOOP_USER_NAME: 'celeborn' }),
        },
        { concurrency, logDir, withMockMasters: true },
      );
    }

    if (target && rustBinary) {
      console.log(`Qualifying Rust Worker (${rustBinary}) against HDFS (${hdfs.baseDir})...`);
      await runSuite(
        selected,
        {
          subjectKind: 'rust',
          target,
          binary: rustBinary,
          hdfs,
          timeoutMs,
          workerLauncher: createDirectBinaryLauncher(rustBinary, { HADOOP_USER_NAME: 'celeborn' }),
        },
        { concurrency, logDir, withMockMasters: true },
      );
    }
  } finally {
    if (hdfs) await hdfs.close();
  }
}

async function runQualifyS3(options: CliOptions): Promise<void> {
  const certifyJvm = Boolean(options['certify-jvm']);
  const hasTarget = Boolean(options.target || options.binary);
  if (!certifyJvm && !hasTarget) {
    throw new SetupError('qualify-s3 requires --certify-jvm --source <celeborn-0.7.0-dir> and/or --target <rust-dir>');
  }
  const timeoutMs = parseTimeout(options.timeout);
  const concurrency = parseConcurrency(options.concurrency, 1);
  const logDir = resolveLogDir(options['log-dir']);
  const profile = parseProfile(options.profile, 'release');
  const selected = selectScenarios('s3', { caseId: options.case, tag: options.tag });

  let source: string | null = null;
  let classpath: string | null = null;
  if (certifyJvm) {
    source = resolve(requireOption(options.source, 'source'));
    verifyPinnedCelebornSource(source);
    classpath = buildCelebornJvmClasspath(source, options['skip-build']);
  }

  const target = hasTarget ? resolve(requireOption(options.target, 'target')) : null;
  const rustBinary = target ? await resolveCandidateBinary(target, options.binary, profile) : null;

  let s3: S3Backend | null = null;
  try {
    s3 = await startGarageBackend({
      preferredRuntime: options['container-runtime'],
      image: options['garage-image'],
      s3Endpoint: options['s3-endpoint'],
      bucket: options['s3-bucket'],
      region: options['s3-region'],
      accessKey: options['s3-access-key'],
      secretKey: options['s3-secret-key'],
      timeoutMs: Math.max(timeoutMs, 60000),
    });

    if (source && classpath) {
      console.log(`Certifying Garage S3 oracle (${selected.length} scenarios) against Celeborn 0.7.0 JVM Worker (${s3.endpoint})...`);
      await runSuite(
        selected,
        {
          subjectKind: 'jvm',
          target: source,
          binary: 'java',
          source,
          classpath,
          s3,
          timeoutMs,
          workerLauncher: createJvmWorkerLauncher(classpath),
        },
        { concurrency, logDir, withMockMasters: true },
      );
    }

    if (target && rustBinary) {
      console.log(`Qualifying Rust Worker (${rustBinary}) against Garage S3 (${s3.endpoint})...`);
      await runSuite(
        selected,
        {
          subjectKind: 'rust',
          target,
          binary: rustBinary,
          s3,
          timeoutMs,
          workerLauncher: createDirectBinaryLauncher(rustBinary),
        },
        { concurrency, logDir, withMockMasters: true },
      );
    }
  } finally {
    if (s3) await s3.close();
  }
}

async function main(): Promise<void> {
  const raw = process.argv.slice(2);
  const command = raw[0];
  if (!command || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  const { values } = parseArgs({ args: raw.slice(1), options: FLAGS, allowPositionals: true });
  if (values.help) {
    console.log(usage());
    return;
  }
  if (command === 'list') {
    const ids = values.hdfs
      ? HDFS_SCENARIO_IDS
      : values.live
        ? LIVE_SCENARIO_IDS
        : values.s3
          ? S3_SCENARIO_IDS
          : values.hardening
            ? HARDENING_SCENARIO_IDS
            : [...CORE_SCENARIO_IDS, ...HARDENING_SCENARIO_IDS];
    console.log(ids.join('\n'));
    return;
  }
  if (command === 'verify') return runVerify(values);
  if (command === 'certify-jvm') return runCertifyJvm(values);
  if (command === 'qualify-live') return runQualifyLive(values);
  if (command === 'qualify-hdfs') return runQualifyHdfs(values);
  if (command === 'qualify-s3') return runQualifyS3(values);
  throw new SetupError(`Unknown oracle command: ${command}\n${usage()}`);
}

try {
  await main();
} catch (error) {
  if (!(error instanceof ReportedSuiteError)) {
    console.error(error instanceof Error ? error.message : String(error));
  }
  process.exitCode =
    error instanceof ReportedSuiteError || error instanceof MismatchError || error instanceof SetupError
      ? error.exitCode
      : 2;
}
