#!/usr/bin/env node
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { MismatchError, SetupError } from './client.ts';
import { startMockMasters } from './mock-master.ts';
import { startMockS3 } from './mock-s3.ts';
import { startHdfsBackend, type HdfsBackend } from './hdfs-container.ts';
import { HDFS_SCENARIOS, HDFS_SCENARIO_IDS } from './hdfs-scenarios.ts';
import { LIVE_SCENARIOS, LIVE_SCENARIO_IDS } from './live-scenarios.ts';
import { SCENARIOS, SCENARIO_IDS, allocateFreePort } from './scenarios.ts';

const PINNED_COMMIT = '90d79ff96ed26d3ce9ccac0b0d4f653601d73c23';

const FLAGS = {
  target: { type: 'string' },
  source: { type: 'string' },
  binary: { type: 'string' },
  profile: { type: 'string', default: 'debug' },
  case: { type: 'string' },
  timeout: { type: 'string', default: '30000' },
  'skip-build': { type: 'boolean', default: false },
  'certify-jvm': { type: 'boolean', default: false },
  'hdfs-uri': { type: 'string' },
  'webhdfs-uri': { type: 'string' },
  'hdfs-image': { type: 'string' },
  'container-runtime': { type: 'string' },
  hdfs: { type: 'boolean', default: false },
  live: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
} as const;

interface CliOptions {
  target?: string;
  source?: string;
  binary?: string;
  profile?: string;
  case?: string;
  timeout?: string;
  'skip-build'?: boolean;
  'certify-jvm'?: boolean;
  'hdfs-uri'?: string;
  'webhdfs-uri'?: string;
  'hdfs-image'?: string;
  'container-runtime'?: string;
}

interface InheritedListeners {
  count: number;
  names: string[];
  ports: Record<string, number>;
}

interface MasterSpec {
  name: string;
  masterId: string;
  fd?: number;
  port: number;
}

interface WorkerLaunchSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  stdio: ['ignore', 'pipe', 'pipe'];
}

type WorkerLauncher = (workerArgs: string[], env: NodeJS.ProcessEnv) => WorkerLaunchSpec;

interface RunnableScenario<C> {
  id: string;
  gate?: boolean;
  run(ctx: C): Promise<string>;
}

function isResettable(value: unknown): value is { reset(): void } {
  return typeof value === 'object' && value !== null && 'reset' in value && typeof value.reset === 'function';
}

function usage(): string {
  return [
    'oracle.mjs <verify|certify-jvm|qualify-live|qualify-hdfs|list> [options]',
    '  verify --target <dir> [--case <id>] [--binary <path>] [--profile <debug|release>] [--timeout <ms>]',
    '  certify-jvm --source <celeborn-0.7.0-dir> [--case <id>] [--skip-build] [--timeout <ms>]',
    '  qualify-live --source <celeborn-0.7.0-dir> [--certify-jvm] [--target <rust-dir>] [--binary <path>] [--profile <debug|release>] [--case <id>] [--skip-build] [--timeout <ms>]',
    '  qualify-hdfs [--certify-jvm --source <celeborn-0.7.0-dir>] [--target <rust-dir>] [--binary <path>] [--profile <debug|release>] [--case <id>] [--container-runtime <docker|podman|nerdctl|colima>] [--hdfs-image <image>] [--hdfs-uri <uri>] [--webhdfs-uri <uri>] [--skip-build] [--timeout <ms>]',
    '  list [--hdfs | --live]',
  ].join('\n');
}

function requireOption(value: string | undefined, name: string): string {
  if (!value) throw new SetupError(`Missing required option: --${name}`);
  return value;
}

function readInheritedListeners(): InheritedListeners {
  const count = Number(process.env.LISTEN_FDS ?? 0);
  const names = (process.env.LISTEN_FDNAMES ?? '').split(':').filter(Boolean);
  if (!Number.isInteger(count) || count < 1 || names.length !== count) {
    throw new SetupError('Oracle requires inherited loopback listeners via LISTEN_FDS and LISTEN_FDNAMES');
  }
  let rawPorts: unknown;
  try {
    rawPorts = JSON.parse(process.env.CADRE_LOOPBACK_PORTS ?? '');
  } catch {
    throw new SetupError('Missing or invalid CADRE_LOOPBACK_PORTS');
  }
  if (!rawPorts || typeof rawPorts !== 'object' || Array.isArray(rawPorts)) {
    throw new SetupError('Invalid CADRE_LOOPBACK_PORTS object');
  }
  const portEntries = new Map<string, unknown>(Object.entries(rawPorts));
  const ports: Record<string, number> = {};
  for (const name of names) {
    const port = portEntries.get(name);
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new SetupError(`Missing valid loopback port for listener ${name}`);
    }
    ports[name] = port;
  }
  return { count, names, ports };
}

async function resolveCandidateBinary(
  target: string,
  override: string | undefined,
  profile: string = 'debug',
): Promise<string> {
  const candidates: string[] = [];
  if (override) candidates.push(resolve(override));
  for (const envName of ['CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR']) {
    const dir = process.env[envName];
    if (!dir) continue;
    candidates.push(resolve(dir, profile, 'celeborn-worker'));
    candidates.push(resolve(target, dir, profile, 'celeborn-worker'));
  }
  candidates.push(join(target, 'target', profile, 'celeborn-worker'));
  candidates.push(join(target, profile, 'celeborn-worker'));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  throw new SetupError(`Missing Celeborn Worker executable (${profile}); tried: ${candidates.join(', ')}`);
}

function selectScenarios(caseId: string | undefined) {
  if (!caseId) return SCENARIOS;
  const found = SCENARIOS.find(item => item.id === caseId);
  if (!found) throw new SetupError(`Unknown oracle case: ${caseId}. Valid cases: ${SCENARIO_IDS.join(', ')}`);
  return [found];
}

function masterSpecsFromListeners(listeners: InheritedListeners): MasterSpec[] {
  const mapping: ReadonlyArray<readonly [string, string]> = [
    ['master-rpc', 'master'],
    ['master-internal-rpc', 'master'],
    ['master1-rpc', 'master1'],
    ['master2-rpc', 'master2'],
  ];
  const specs: MasterSpec[] = [];
  for (const [name, masterId] of mapping) {
    const index = listeners.names.indexOf(name);
    if (index < 0) continue;
    const port = listeners.ports[name];
    if (port === undefined) continue;
    specs.push({ name, masterId, fd: 3 + index, port });
  }
  if (specs.length === 0) throw new SetupError('Oracle requires at least one master loopback listener');
  return specs;
}

async function runSuite<C extends object>(
  scenarios: readonly RunnableScenario<C>[],
  ctx: C,
): Promise<void> {
  const passed: Array<{ id: string; detail: string; elapsed: number }> = [];
  const failed: Array<{ id: string; message: string; elapsed: number; setup: boolean }> = [];
  for (const scenario of scenarios) {
    if ('masters' in ctx && isResettable(ctx.masters)) ctx.masters.reset();
    if ('mockS3' in ctx && isResettable(ctx.mockS3)) ctx.mockS3.reset();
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
        console.error(`Gate scenario [${scenario.id}] failed; skipping remaining ${scenarios.length - 1} scenarios until inherited listener handoff succeeds.`);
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
  const timeoutMs = Number(options.timeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new SetupError(`Invalid --timeout: ${options.timeout}`);
  const profile = options.profile ?? 'debug';
  if (profile !== 'debug' && profile !== 'release') {
    throw new SetupError(`Invalid --profile: ${profile} (expected debug or release)`);
  }
  const listeners = readInheritedListeners();
  const binary = await resolveCandidateBinary(target, options.binary, profile);
  const selected = selectScenarios(options.case);

  let masters: Awaited<ReturnType<typeof startMockMasters>> | null = null;
  let mockS3: Awaited<ReturnType<typeof startMockS3>> | null = null;
  try {
    masters = await startMockMasters(masterSpecsFromListeners(listeners));
    const s3Index = listeners.names.indexOf('remote-storage');
    mockS3 =
      s3Index >= 0 ? await startMockS3({ fd: 3 + s3Index, port: listeners.ports['remote-storage'] }) : null;
    await runSuite(selected, { target, binary, listeners, masters, mockS3, timeoutMs });
  } finally {
    if (mockS3) await mockS3.close();
    if (masters) await masters.close();
  }
}

function verifyPinnedCelebornSource(source: string): void {
  const rev = spawnSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (rev.status !== 0 || rev.stdout.trim() !== PINNED_COMMIT) {
    throw new SetupError(`Celeborn source at ${source} must be at pinned commit ${PINNED_COMMIT} (found ${rev.stdout.trim()})`);
  }
  const status = spawnSync('git', ['-C', source, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' });
  if (status.status !== 0 || status.stdout.trim() !== '') {
    throw new SetupError(`Celeborn source at ${source} has tracked modifications`);
  }
}

function buildCelebornJvmClasspath(source: string, skipBuild: boolean | undefined): string {
  if (!skipBuild) {
    const build = spawnSync('mvn', ['-q', '-DskipTests', '-pl', 'worker,master', '-am', 'package'], {
      cwd: source,
      stdio: 'inherit',
    });
    if (build.status !== 0) throw new SetupError('Maven build of pinned Celeborn 0.7.0 failed');
  }
  return [
    join(source, 'worker/target/classes'),
    join(source, 'master/target/classes'),
    join(source, 'common/target/classes'),
    join(source, 'service/target/classes'),
    join(source, 'spi/target/classes'),
    join(source, 'multipart-uploader/multipart-uploader-s3/target/classes'),
    join(source, 'multipart-uploader/multipart-uploader-oss/target/classes'),
    join(source, 'worker/target/scala-2.12/jars/*'),
  ].join(':');
}

const JVM_FLAGS: string[] = [
  '-Xmx2g',
  '--add-opens=java.base/java.nio=ALL-UNNAMED',
  '--add-opens=java.base/java.lang=ALL-UNNAMED',
  '--add-opens=java.base/java.util=ALL-UNNAMED',
  '--add-exports=java.base/jdk.internal.misc=ALL-UNNAMED',
  '--add-opens=java.base/jdk.internal.misc=ALL-UNNAMED',
  '--add-exports=java.base/sun.nio.ch=ALL-UNNAMED',
  '--add-opens=java.base/sun.nio.ch=ALL-UNNAMED',
];

async function runCertifyJvm(options: CliOptions): Promise<void> {
  const source = resolve(requireOption(options.source, 'source'));
  const timeoutMs = Number(options.timeout);
  verifyPinnedCelebornSource(source);
  const classpath = buildCelebornJvmClasspath(source, options['skip-build']);

  const allListenerNames = [
    'master-rpc',
    'master-internal-rpc',
    'master1-rpc',
    'master2-rpc',
    'remote-storage',
    'worker-rpc',
    'worker-push',
    'worker-fetch',
    'worker-replicate',
    'worker-http',
    'worker-internal',
    'worker1-rpc',
    'worker1-push',
    'worker1-fetch',
    'worker1-replicate',
    'worker1-http',
    'worker2-rpc',
    'worker2-push',
    'worker2-fetch',
    'worker2-replicate',
    'worker2-http',
  ];
  const ports: Record<string, number> = {};
  for (const name of allListenerNames) ports[name] = await allocateFreePort();
  const listeners: InheritedListeners = { count: allListenerNames.length, names: allListenerNames, ports };

  const selected = selectScenarios(options.case).filter(s => s.id !== 'settings-validation');
  const workerLauncher: WorkerLauncher = (workerArgs, env) => ({
    command: 'java',
    args: [...JVM_FLAGS, '-cp', classpath, 'org.apache.celeborn.service.deploy.worker.Worker', ...workerArgs],
    env: { ...env, CELEBORN_LOCAL_HOSTNAME: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let masters: Awaited<ReturnType<typeof startMockMasters>> | null = null;
  let mockS3: Awaited<ReturnType<typeof startMockS3>> | null = null;
  try {
    masters = await startMockMasters([
      { name: 'master-rpc', masterId: 'master', port: ports['master-rpc'] },
      { name: 'master-internal-rpc', masterId: 'master', port: ports['master-internal-rpc'] },
      { name: 'master1-rpc', masterId: 'master1', port: ports['master1-rpc'] },
      { name: 'master2-rpc', masterId: 'master2', port: ports['master2-rpc'] },
    ]);
    mockS3 = await startMockS3({ port: ports['remote-storage'] });
    await runSuite(selected, { target: source, binary: 'java', listeners, masters, mockS3, timeoutMs, workerLauncher });
  } finally {
    if (mockS3) await mockS3.close();
    if (masters) await masters.close();
  }
}

function selectLiveScenarios(caseId: string | undefined, includeMixed: boolean) {
  if (!caseId) return LIVE_SCENARIOS.filter(item => includeMixed || !item.mixedOnly);
  const found = LIVE_SCENARIOS.find(item => item.id === caseId);
  if (!found) throw new SetupError(`Unknown live oracle case: ${caseId}. Valid cases: ${LIVE_SCENARIO_IDS.join(', ')}`);
  if (found.mixedOnly && !includeMixed) {
    throw new SetupError(`Live oracle case ${caseId} requires --target <rust-dir>`);
  }
  return [found];
}

async function runQualifyLive(options: CliOptions): Promise<void> {
  const source = resolve(requireOption(options.source, 'source'));
  const certifyJvm = Boolean(options['certify-jvm']);
  const hasTarget = Boolean(options.target || options.binary);
  if (!certifyJvm && !hasTarget) {
    throw new SetupError('qualify-live requires --certify-jvm and/or --target <rust-dir>');
  }
  const timeoutMs = Number(options.timeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new SetupError(`Invalid --timeout: ${options.timeout}`);
  const profile = options.profile ?? 'release';
  if (profile !== 'debug' && profile !== 'release') {
    throw new SetupError(`Invalid --profile: ${profile} (expected debug or release)`);
  }
  verifyPinnedCelebornSource(source);
  const classpath = buildCelebornJvmClasspath(source, options['skip-build']);

  let target: string | null = null;
  let rustBinary: string | null = null;
  if (hasTarget) {
    target = resolve(requireOption(options.target, 'target'));
    rustBinary = await resolveCandidateBinary(target, options.binary, profile);
  }

  if (certifyJvm) {
    const selected = selectLiveScenarios(options.case, false);
    console.log(`Certifying live Master<->Worker oracle (${selected.length} scenarios) against Celeborn 0.7.0 JVM...`);
    await runSuite(selected, {
      source,
      classpath,
      jvmFlags: JVM_FLAGS,
      subjectKind: 'jvm',
      timeoutMs,
    });
  }

  if (target !== null && rustBinary !== null) {
    const selected = selectLiveScenarios(options.case, true);
    console.log(`Qualifying Rust Worker (${rustBinary}) against live Celeborn 0.7.0 JVM Master/Worker (${selected.length} scenarios)...`);
    await runSuite(selected, {
      source,
      target,
      classpath,
      rustBinary,
      jvmFlags: JVM_FLAGS,
      subjectKind: 'rust',
      timeoutMs,
    });
  }
}

function selectHdfsScenarios(caseId: string | undefined) {
  if (!caseId) return HDFS_SCENARIOS;
  const found = HDFS_SCENARIOS.find(item => item.id === caseId);
  if (!found) throw new SetupError(`Unknown HDFS oracle case: ${caseId}. Valid cases: ${HDFS_SCENARIO_IDS.join(', ')}`);
  return [found];
}

function stripInheritedListenerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  delete cleaned.LISTEN_FDS;
  delete cleaned.LISTEN_FDNAMES;
  delete cleaned.LISTEN_PID;
  delete cleaned.CADRE_LOOPBACK_PORTS;
  return cleaned;
}

async function runQualifyHdfs(options: CliOptions): Promise<void> {
  const certifyJvm = Boolean(options['certify-jvm']);
  const hasTarget = Boolean(options.target || options.binary);
  if (!certifyJvm && !hasTarget) {
    throw new SetupError('qualify-hdfs requires --certify-jvm --source <celeborn-0.7.0-dir> and/or --target <rust-dir>');
  }
  const timeoutMs = Number(options.timeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new SetupError(`Invalid --timeout: ${options.timeout}`);
  const profile = options.profile ?? 'release';
  if (profile !== 'debug' && profile !== 'release') {
    throw new SetupError(`Invalid --profile: ${profile} (expected debug or release)`);
  }
  const selected = selectHdfsScenarios(options.case);

  let source: string | null = null;
  let classpath: string | null = null;
  if (certifyJvm) {
    source = resolve(requireOption(options.source, 'source'));
    verifyPinnedCelebornSource(source);
    classpath = buildCelebornJvmClasspath(source, options['skip-build']);
  }

  let target: string | null = null;
  let rustBinary: string | null = null;
  if (hasTarget) {
    target = resolve(requireOption(options.target, 'target'));
    rustBinary = await resolveCandidateBinary(target, options.binary, profile);
  }

  const listenerNames = [
    'master-rpc',
    'master-internal-rpc',
    'worker-rpc',
    'worker-push',
    'worker-fetch',
    'worker-replicate',
    'worker-http',
  ];
  const ports: Record<string, number> = {};
  for (const name of listenerNames) ports[name] = await allocateFreePort();
  const listeners: InheritedListeners = { count: listenerNames.length, names: listenerNames, ports };

  let masters: Awaited<ReturnType<typeof startMockMasters>> | null = null;
  let hdfs: HdfsBackend | null = null;
  try {
    masters = await startMockMasters([
      { name: 'master-rpc', masterId: 'master', port: ports['master-rpc'] },
      { name: 'master-internal-rpc', masterId: 'master', port: ports['master-internal-rpc'] },
    ]);
    hdfs = await startHdfsBackend({
      preferredRuntime: options['container-runtime'],
      image: options['hdfs-image'],
      hdfsUri: options['hdfs-uri'],
      webHdfsUri: options['webhdfs-uri'],
      timeoutMs: Math.max(timeoutMs, 90000),
    });

    if (source !== null && classpath !== null) {
      console.log(`Certifying HDFS oracle (${selected.length} scenarios) against Celeborn 0.7.0 JVM Worker (${hdfs.baseDir})...`);
      const jvmLauncher: WorkerLauncher = (workerArgs, env) => ({
        command: 'java',
        args: [...JVM_FLAGS, '-cp', classpath, 'org.apache.celeborn.service.deploy.worker.Worker', ...workerArgs],
        env: { ...stripInheritedListenerEnv(env), CELEBORN_LOCAL_HOSTNAME: '127.0.0.1', HADOOP_USER_NAME: 'celeborn' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await runSuite(selected, {
        target: source,
        binary: 'java',
        listeners,
        masters,
        hdfs,
        timeoutMs,
        workerLauncher: jvmLauncher,
      });
    }

    if (target !== null && rustBinary !== null) {
      console.log(`Qualifying Rust Worker (${rustBinary}) against HDFS (${hdfs.baseDir})...`);
      const rustLauncher: WorkerLauncher = (workerArgs, env) => ({
        command: rustBinary,
        args: workerArgs,
        env: { ...stripInheritedListenerEnv(env), HADOOP_USER_NAME: 'celeborn' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await runSuite(selected, {
        target,
        binary: rustBinary,
        listeners,
        masters,
        hdfs,
        timeoutMs,
        workerLauncher: rustLauncher,
      });
    }
  } finally {
    if (hdfs) await hdfs.close();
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
    console.log((values.hdfs ? HDFS_SCENARIO_IDS : values.live ? LIVE_SCENARIO_IDS : SCENARIO_IDS).join('\n'));
    return;
  }
  if (command === 'verify') {
    await runVerify(values);
    return;
  }
  if (command === 'certify-jvm') {
    await runCertifyJvm(values);
    return;
  }
  if (command === 'qualify-live') {
    await runQualifyLive(values);
    return;
  }
  if (command === 'qualify-hdfs') {
    await runQualifyHdfs(values);
    return;
  }
  throw new SetupError(`Unknown oracle command: ${command}\n${usage()}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode =
    error instanceof Error && 'exitCode' in error && typeof error.exitCode === 'number' ? error.exitCode : 2;
}
