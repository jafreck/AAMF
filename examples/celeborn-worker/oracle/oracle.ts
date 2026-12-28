#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { MismatchError, SetupError } from './client/session.ts';
import {
  type OracleContext,
  buildCelebornJvmClasspath,
  createDirectBinaryLauncher,
  createJvmWorkerLauncher,
  resolveCandidateBinary,
  verifyPinnedCelebornSource,
} from './harness/cluster.ts';
import { type HdfsBackend, startHdfsBackend } from './harness/hdfs-container.ts';
import {
  ALL_LISTENER_NAMES,
  HDFS_LISTENER_NAMES,
  allocateListenerSet,
  masterSpecsFromListeners,
  readInheritedListeners,
} from './harness/listeners.ts';
import { type MockMastersHandle, startMockMasters } from './harness/mock-master.ts';
import { type MockS3Handle, startMockS3 } from './harness/mock-s3.ts';
import { type S3Backend, startGarageBackend } from './harness/s3-container.ts';
import {
  CORE_SCENARIO_IDS,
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

function usage(): string {
  return [
    'oracle.ts <verify|certify-jvm|qualify-live|qualify-hdfs|qualify-s3|list> [options]',
    '  verify --target <dir> [--case <id>] [--tag <tag>] [--binary <path>] [--profile <debug|release>] [--timeout <ms>]',
    '  certify-jvm --source <celeborn-0.7.0-dir> [--case <id>] [--tag <tag>] [--skip-build] [--timeout <ms>]',
    '  qualify-live --source <celeborn-0.7.0-dir> [--certify-jvm] [--target <rust-dir>] [--binary <path>] [--profile <debug|release>] [--case <id>] [--tag <tag>] [--skip-build] [--timeout <ms>]',
    '  qualify-hdfs [--certify-jvm --source <celeborn-0.7.0-dir>] [--target <rust-dir>] [--binary <path>] [--profile <debug|release>] [--case <id>] [--tag <tag>] [--container-runtime <docker|podman|nerdctl|colima>] [--hdfs-image <image>] [--hdfs-uri <uri>] [--webhdfs-uri <uri>] [--skip-build] [--timeout <ms>]',
    '  qualify-s3 [--certify-jvm --source <celeborn-0.7.0-dir>] [--target <rust-dir>] [--binary <path>] [--profile <debug|release>] [--case <id>] [--tag <tag>] [--container-runtime <docker|podman|nerdctl|colima>] [--garage-image <image>] [--s3-endpoint <url>] [--s3-bucket <name>] [--s3-region <region>] [--s3-access-key <key>] [--s3-secret-key <secret>] [--skip-build] [--timeout <ms>]',
    '  list [--hdfs | --live | --s3]',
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

function parseProfile(raw: string | undefined, fallback: 'debug' | 'release'): 'debug' | 'release' {
  const profile = raw ?? fallback;
  if (profile !== 'debug' && profile !== 'release') {
    throw new SetupError(`Invalid --profile: ${profile} (expected debug or release)`);
  }
  return profile;
}

async function runSuite(scenarios: readonly Scenario[], ctx: OracleContext): Promise<void> {
  const passed: Array<{ id: string; detail: string; elapsed: number }> = [];
  const failed: Array<{ id: string; message: string; elapsed: number; setup: boolean }> = [];
  for (const scenario of scenarios) {
    ctx.masters?.reset();
    ctx.mockS3?.reset();
    const start = Date.now();
    try {
      const detail = await scenario.run(ctx);
      const elapsed = Date.now() - start;
      passed.push({ id: scenario.id, detail, elapsed });
      console.log(`PASS [${scenario.id}] (${elapsed}ms): ${detail}`);
    } catch (error) {
      const elapsed = Date.now() - start;
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ id: scenario.id, message, elapsed, setup: error instanceof SetupError });
      console.error(`FAIL [${scenario.id}] (${elapsed}ms): ${message}`);
      if (scenario.gate && scenarios.length > 1) {
        console.error(
          `Gate scenario [${scenario.id}] failed; skipping remaining ${scenarios.length - 1} scenarios until inherited listener handoff succeeds.`,
        );
        break;
      }
    }
  }
  console.log(`\nOracle summary: ${passed.length} passed, ${failed.length} failed (of ${scenarios.length} selected)`);
  if (failed.length > 0) {
    const anySetup = failed.some(item => item.setup);
    const summary = failed.map(item => `[${item.id}] ${item.message}`).join('\n\n');
    if (anySetup) throw new SetupError(summary);
    throw new MismatchError(summary);
  }
}

async function runVerify(options: CliOptions): Promise<void> {
  const target = resolve(requireOption(options.target, 'target'));
  const timeoutMs = parseTimeout(options.timeout);
  const profile = parseProfile(options.profile, 'debug');
  const listeners = readInheritedListeners();
  const binary = await resolveCandidateBinary(target, options.binary, profile);
  const selected = selectScenarios('core', { caseId: options.case, tag: options.tag });

  let masters: MockMastersHandle | null = null;
  let mockS3: MockS3Handle | null = null;
  try {
    masters = await startMockMasters(masterSpecsFromListeners(listeners, true));
    const s3Index = listeners.names.indexOf('remote-storage');
    mockS3 = s3Index >= 0 ? await startMockS3({ fd: 3 + s3Index, port: listeners.ports['remote-storage'] }) : null;
    await runSuite(selected, { subjectKind: 'rust', target, binary, listeners, masters, mockS3, timeoutMs });
  } finally {
    if (mockS3) await mockS3.close();
    if (masters) await masters.close();
  }
}

async function runCertifyJvm(options: CliOptions): Promise<void> {
  const source = resolve(requireOption(options.source, 'source'));
  const timeoutMs = parseTimeout(options.timeout);
  verifyPinnedCelebornSource(source);
  const classpath = buildCelebornJvmClasspath(source, options['skip-build']);
  const listeners = await allocateListenerSet(ALL_LISTENER_NAMES);
  const selected = selectScenarios('core', { caseId: options.case, tag: options.tag, includeRustOnly: false });

  let masters: MockMastersHandle | null = null;
  let mockS3: MockS3Handle | null = null;
  try {
    masters = await startMockMasters(masterSpecsFromListeners(listeners, false));
    mockS3 = await startMockS3({ port: listeners.ports['remote-storage'] });
    await runSuite(selected, {
      subjectKind: 'jvm',
      target: source,
      binary: 'java',
      source,
      classpath,
      listeners,
      masters,
      mockS3,
      timeoutMs,
      workerLauncher: createJvmWorkerLauncher(classpath),
    });
  } finally {
    if (mockS3) await mockS3.close();
    if (masters) await masters.close();
  }
}

async function runQualifyLive(options: CliOptions): Promise<void> {
  const source = resolve(requireOption(options.source, 'source'));
  const certifyJvm = Boolean(options['certify-jvm']);
  const hasTarget = Boolean(options.target || options.binary);
  if (!certifyJvm && !hasTarget) {
    throw new SetupError('qualify-live requires --certify-jvm and/or --target <rust-dir>');
  }
  const timeoutMs = parseTimeout(options.timeout);
  const profile = parseProfile(options.profile, 'release');
  verifyPinnedCelebornSource(source);
  const classpath = buildCelebornJvmClasspath(source, options['skip-build']);

  const target = hasTarget ? resolve(requireOption(options.target, 'target')) : null;
  const rustBinary = target ? await resolveCandidateBinary(target, options.binary, profile) : null;

  if (certifyJvm) {
    const selected = selectScenarios('live', { caseId: options.case, tag: options.tag, includeMixedOnly: false });
    console.log(`Certifying live Master<->Worker oracle (${selected.length} scenarios) against Celeborn 0.7.0 JVM...`);
    await runSuite(selected, { subjectKind: 'jvm', target: source, binary: 'java', source, classpath, timeoutMs });
  }

  if (target && rustBinary) {
    const selected = selectScenarios('live', { caseId: options.case, tag: options.tag, includeMixedOnly: true });
    console.log(`Qualifying Rust Worker (${rustBinary}) against live Celeborn 0.7.0 JVM Master/Worker (${selected.length} scenarios)...`);
    await runSuite(selected, { subjectKind: 'rust', target, binary: rustBinary, source, classpath, timeoutMs });
  }
}

async function runQualifyHdfs(options: CliOptions): Promise<void> {
  const certifyJvm = Boolean(options['certify-jvm']);
  const hasTarget = Boolean(options.target || options.binary);
  if (!certifyJvm && !hasTarget) {
    throw new SetupError('qualify-hdfs requires --certify-jvm --source <celeborn-0.7.0-dir> and/or --target <rust-dir>');
  }
  const timeoutMs = parseTimeout(options.timeout);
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
  const listeners = await allocateListenerSet(HDFS_LISTENER_NAMES);

  let masters: MockMastersHandle | null = null;
  let hdfs: HdfsBackend | null = null;
  try {
    masters = await startMockMasters(masterSpecsFromListeners(listeners, false));
    hdfs = await startHdfsBackend({
      preferredRuntime: options['container-runtime'],
      image: options['hdfs-image'],
      hdfsUri: options['hdfs-uri'],
      webHdfsUri: options['webhdfs-uri'],
      timeoutMs: Math.max(timeoutMs, 90000),
    });

    if (source && classpath) {
      console.log(`Certifying HDFS oracle (${selected.length} scenarios) against Celeborn 0.7.0 JVM Worker (${hdfs.baseDir})...`);
      await runSuite(selected, {
        subjectKind: 'jvm',
        target: source,
        binary: 'java',
        source,
        classpath,
        listeners,
        masters,
        hdfs,
        timeoutMs,
        workerLauncher: createJvmWorkerLauncher(classpath, { HADOOP_USER_NAME: 'celeborn' }),
      });
    }

    if (target && rustBinary) {
      console.log(`Qualifying Rust Worker (${rustBinary}) against HDFS (${hdfs.baseDir})...`);
      await runSuite(selected, {
        subjectKind: 'rust',
        target,
        binary: rustBinary,
        listeners,
        masters,
        hdfs,
        timeoutMs,
        workerLauncher: createDirectBinaryLauncher(rustBinary, { HADOOP_USER_NAME: 'celeborn' }),
      });
    }
  } finally {
    if (hdfs) await hdfs.close();
    if (masters) await masters.close();
  }
}

async function runQualifyS3(options: CliOptions): Promise<void> {
  const certifyJvm = Boolean(options['certify-jvm']);
  const hasTarget = Boolean(options.target || options.binary);
  if (!certifyJvm && !hasTarget) {
    throw new SetupError('qualify-s3 requires --certify-jvm --source <celeborn-0.7.0-dir> and/or --target <rust-dir>');
  }
  const timeoutMs = parseTimeout(options.timeout);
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
  const listeners = await allocateListenerSet(HDFS_LISTENER_NAMES);

  let masters: MockMastersHandle | null = null;
  let s3: S3Backend | null = null;
  try {
    masters = await startMockMasters(masterSpecsFromListeners(listeners, false));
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
      await runSuite(selected, {
        subjectKind: 'jvm',
        target: source,
        binary: 'java',
        source,
        classpath,
        listeners,
        masters,
        s3,
        timeoutMs,
        workerLauncher: createJvmWorkerLauncher(classpath),
      });
    }

    if (target && rustBinary) {
      console.log(`Qualifying Rust Worker (${rustBinary}) against Garage S3 (${s3.endpoint})...`);
      await runSuite(selected, {
        subjectKind: 'rust',
        target,
        binary: rustBinary,
        listeners,
        masters,
        s3,
        timeoutMs,
        workerLauncher: createDirectBinaryLauncher(rustBinary),
      });
    }
  } finally {
    if (s3) await s3.close();
    if (masters) await masters.close();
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
          : CORE_SCENARIO_IDS;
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
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode =
    error instanceof Error && 'exitCode' in error && typeof error.exitCode === 'number' ? error.exitCode : 2;
}
