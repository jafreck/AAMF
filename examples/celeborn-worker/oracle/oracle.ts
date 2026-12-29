#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { MismatchError, SetupError } from './client/session.ts';
import { tailLog } from './harness/assert.ts';
import {
  type OracleContext,
  type ProcessLogSnapshot,
  type SubjectKind,
  buildCelebornJvmClasspath,
  createClusterHarness,
  createDirectBinaryLauncher,
  createJvmWorkerLauncher,
  missingCelebornJvmOutputs,
  resolveCandidateBinary,
  verifyPinnedCelebornSource,
} from './harness/cluster.ts';
import { detectContainerRuntime } from './harness/container-runtime.ts';
import { type HdfsBackend, startHdfsBackend } from './harness/hdfs-container.ts';
import { type S3Backend, startGarageBackend } from './harness/s3-container.ts';
import {
  type Scenario,
  type ScenarioSuite,
  VALID_SUITES,
  selectScenarios,
} from './scenarios/index.ts';

const FLAGS = {
  target: { type: 'string' },
  source: { type: 'string' },
  binary: { type: 'string' },
  profile: { type: 'string', default: 'debug' },
  suite: { type: 'string' },
  case: { type: 'string' },
  tag: { type: 'string' },
  timeout: { type: 'string', default: '30000' },
  concurrency: { type: 'string' },
  'log-dir': { type: 'string' },
  'skip-build': { type: 'boolean', default: false },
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
  help: { type: 'boolean', default: false },
} as const;

interface CliOptions {
  target?: string;
  source?: string;
  binary?: string;
  profile?: string;
  suite?: string;
  case?: string;
  tag?: string;
  timeout?: string;
  concurrency?: string;
  'log-dir'?: string;
  'skip-build'?: boolean;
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

interface ScenarioOutcome {
  id: string;
  suite: ScenarioSuite;
  tags: readonly string[];
  ok: boolean;
  elapsedMs: number;
  detail?: string;
  message?: string;
  logDir?: string;
  setup?: boolean;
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
    'oracle.ts <verify|certify-jvm|preflight|list> [options]',
    '  verify [--target <rust-dir>] --source <celeborn-0.7.0-dir> [--suite <core|hdfs|s3>] [--case <id[,id...]>] [--tag <tag>] [--binary <path>] [--profile <debug|release>] [--concurrency <n>] [--log-dir <dir>] [--skip-build] [--container-runtime <docker|podman|nerdctl|colima>] [--hdfs-image <image>] [--hdfs-uri <uri>] [--webhdfs-uri <uri>] [--garage-image <image>] [--s3-endpoint <url>] [--s3-bucket <name>] [--s3-region <region>] [--s3-access-key <key>] [--s3-secret-key <secret>] [--timeout <ms>]',
    '  certify-jvm --source <celeborn-0.7.0-dir> [--suite <core|hdfs|s3>] [--case <id[,id...]>] [--tag <tag>] [--concurrency <n>] [--log-dir <dir>] [--skip-build] [--container-runtime <docker|podman|nerdctl|colima>] [--hdfs-image <image>] [--hdfs-uri <uri>] [--webhdfs-uri <uri>] [--garage-image <image>] [--s3-endpoint <url>] [--s3-bucket <name>] [--s3-region <region>] [--s3-access-key <key>] [--s3-secret-key <secret>] [--timeout <ms>]',
    '  preflight --source <celeborn-0.7.0-dir> [--container-runtime <docker|podman|nerdctl|colima>] [--hdfs-uri <uri>] [--s3-endpoint <url>]',
    '  list [--suite <core|hdfs|s3>] [--tag <tag>]',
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

function parseSuite(raw: string | undefined): ScenarioSuite | undefined {
  if (raw === undefined) return undefined;
  if ((VALID_SUITES as readonly string[]).includes(raw)) return raw as ScenarioSuite;
  throw new SetupError(`Invalid --suite: ${raw} (expected one of: ${VALID_SUITES.join(', ')})`);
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
  logDir: string | undefined,
): Promise<ScenarioOutcome> {
  const scenarioLogDir = logDir ? join(logDir, scenario.id) : undefined;
  const capturedLogs: ProcessLogSnapshot[] = [];
  const start = Date.now();
  try {
    const workerLauncher =
      scenario.suite === 'hdfs'
        ? baseCtx.subjectKind === 'jvm'
          ? createJvmWorkerLauncher(baseCtx.classpath!, { HADOOP_USER_NAME: 'celeborn' })
          : createDirectBinaryLauncher(baseCtx.binary, { HADOOP_USER_NAME: 'celeborn' })
        : baseCtx.workerLauncher;
    const scenarioCtx: OracleContext = {
      ...baseCtx,
      workerLauncher,
      scenarioLogDir,
      recordProcessLogs: logs => {
        capturedLogs.push(...logs);
      },
    };
    const detail = await scenario.run(scenarioCtx);
    if (scenarioLogDir) {
      await rm(scenarioLogDir, { recursive: true, force: true });
    }
    const elapsedMs = Date.now() - start;
    console.log(`PASS [${scenario.id}] (${elapsedMs}ms): ${detail}`);
    return { id: scenario.id, suite: scenario.suite, tags: scenario.tags, ok: true, detail, elapsedMs };
  } catch (error) {
    const elapsedMs = Date.now() - start;
    const rawMessage = error instanceof Error ? error.message : String(error);
    let savedDir: string | undefined;
    let displayMessage = rawMessage;
    if (scenarioLogDir) {
      const streamedFiles = await readdir(scenarioLogDir).catch(() => [] as string[]);
      if (streamedFiles.length > 0) {
        savedDir = scenarioLogDir;
      } else if (capturedLogs.length > 0) {
        savedDir = (await persistProcessLogs(logDir!, scenario.id, capturedLogs)) ?? undefined;
      }
      if (savedDir) displayMessage = `${rawMessage}\nProcess logs: ${savedDir}`;
    } else if (capturedLogs.length > 0) {
      const snippet = formatLogSnippet(capturedLogs, rawMessage);
      if (snippet) displayMessage = `${rawMessage}\n${snippet}`;
    }
    console.error(`FAIL [${scenario.id}] (${elapsedMs}ms): ${displayMessage}`);
    return {
      id: scenario.id,
      suite: scenario.suite,
      tags: scenario.tags,
      ok: false,
      message: rawMessage,
      logDir: savedDir,
      elapsedMs,
      setup: error instanceof SetupError,
    };
  }
}

async function runBatch(
  scenarios: readonly Scenario[],
  baseCtx: OracleContext,
  concurrency: number,
  logDir: string | undefined,
  outcomes: ScenarioOutcome[],
): Promise<void> {
  if (scenarios.length === 0) return;
  const workerCount = Math.min(Math.max(1, concurrency), scenarios.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < scenarios.length) {
        const scenario = scenarios[cursor++];
        outcomes.push(await runSingleScenario(scenario, baseCtx, logDir));
      }
    }),
  );
}

async function persistReport(logDir: string, outcomes: readonly ScenarioOutcome[], selectedCount: number): Promise<string> {
  await mkdir(logDir, { recursive: true });
  const reportPath = join(logDir, 'report.json');
  const passed = outcomes.filter(item => item.ok).length;
  const failed = outcomes.filter(item => !item.ok).length;
  await writeFile(
    reportPath,
    JSON.stringify(
      {
        summary: { selected: selectedCount, executed: outcomes.length, passed, failed },
        scenarios: outcomes,
      },
      null,
      2,
    ),
    'utf8',
  );
  return reportPath;
}

function resolveFilterSelection(
  suiteRaw: string | undefined,
  caseRaw: string | undefined,
  tagRaw: string | undefined,
): { readonly suite?: ScenarioSuite; readonly caseId?: string; readonly tag?: string } {
  const explicitSuite = parseSuite(suiteRaw);
  if (explicitSuite !== undefined || caseRaw !== undefined || tagRaw !== undefined) {
    return { suite: explicitSuite, caseId: caseRaw, tag: tagRaw };
  }
  const envFilter = process.env.RAA_ORACLE_FILTER?.trim();
  if (!envFilter) return {};
  if ((VALID_SUITES as readonly string[]).includes(envFilter)) {
    return { suite: envFilter as ScenarioSuite };
  }
  if (envFilter.startsWith('tag:')) {
    const tag = envFilter.slice(4).trim();
    if (!tag) throw new SetupError('Empty tag in RAA_ORACLE_FILTER');
    return { tag };
  }
  return { caseId: envFilter };
}

function checkRequiredTool(command: string, args: readonly string[], label: string): void {
  const res = spawnSync(command, args, { encoding: 'utf8', timeout: 10000 });
  if (res.error || res.status !== 0) {
    const detail = res.error ? res.error.message : (res.stderr || res.stdout || `exit ${res.status}`).trim();
    throw new SetupError(`Oracle preflight missing ${label} (${command}): ${detail}`);
  }
}

function runPreflight(options: CliOptions): void {
  const source = resolve(requireOption(options.source ?? process.env.RAA_SOURCE_PATH, 'source'));
  checkRequiredTool('java', ['-version'], 'Java runtime');
  checkRequiredTool('openssl', ['version'], 'OpenSSL CLI');
  verifyPinnedCelebornSource(source);
  const missingOutputs = missingCelebornJvmOutputs(source);
  if (missingOutputs.length > 0) {
    throw new SetupError(
      [
        `Pinned Celeborn 0.7.0 JVM outputs are not built in ${source}:`,
        ...missingOutputs.map(item => `  - ${item}`),
        'Pre-build them with: mvn -q -DskipTests -Paws -pl worker,master,client,multipart-uploader/multipart-uploader-s3 -am package dependency:copy-dependencies -DincludeScope=runtime -DoutputDirectory=target/jars',
      ].join('\n'),
    );
  }
  const hasExternalHdfs = Boolean(options['hdfs-uri'] ?? process.env.RAA_HDFS_URI);
  const hasExternalS3 = Boolean(options['s3-endpoint'] ?? process.env.RAA_S3_ENDPOINT);
  if (!hasExternalHdfs || !hasExternalS3) {
    detectContainerRuntime(options['container-runtime']);
  }
  console.log(`Oracle preflight OK (source=${source})`);
}

async function executeOracle(subjectKind: SubjectKind, options: CliOptions): Promise<void> {
  const timeoutMs = parseTimeout(options.timeout);
  const { suite, caseId, tag } = resolveFilterSelection(options.suite, options.case, options.tag);
  const logDir = resolveLogDir(options['log-dir']);
  const selected = selectScenarios({
    suite,
    caseId,
    tag,
    includeMixedOnly: subjectKind === 'rust',
  });

  const needsHdfs = selected.some(s => s.suite === 'hdfs');
  const needsS3 = selected.some(s => s.suite === 's3');

  let target: string;
  let binary: string;
  if (subjectKind === 'rust') {
    target = resolve(requireOption(options.target ?? process.env.RAA_TARGET_PATH, 'target'));
    const profile = parseProfile(options.profile, 'debug');
    binary = await resolveCandidateBinary(target, options.binary, profile);
  } else {
    target = resolve(requireOption(options.source ?? process.env.RAA_SOURCE_PATH, 'source'));
    binary = 'java';
  }

  const source = resolve(requireOption(options.source ?? process.env.RAA_SOURCE_PATH, 'source'));
  verifyPinnedCelebornSource(source);
  const classpath = buildCelebornJvmClasspath(source, options['skip-build']);

  const concurrency = parseConcurrency(options.concurrency, 4);
  let hdfs: HdfsBackend | null = null;
  let s3: S3Backend | null = null;
  const sharedCluster = createClusterHarness({
    subjectKind,
    target,
    binary,
    source,
    classpath,
    timeoutMs,
  });
  try {
    if (needsHdfs) {
      hdfs = await startHdfsBackend({
        preferredRuntime: options['container-runtime'],
        image: options['hdfs-image'],
        hdfsUri: options['hdfs-uri'] ?? process.env.RAA_HDFS_URI,
        webHdfsUri: options['webhdfs-uri'] ?? process.env.RAA_WEBHDFS_URI,
        timeoutMs: Math.max(timeoutMs, 90000),
      });
    }
    if (needsS3) {
      s3 = await startGarageBackend({
        preferredRuntime: options['container-runtime'],
        image: options['garage-image'],
        s3Endpoint: options['s3-endpoint'] ?? process.env.RAA_S3_ENDPOINT,
        bucket: options['s3-bucket'] ?? process.env.RAA_S3_BUCKET,
        region: options['s3-region'] ?? process.env.RAA_S3_REGION,
        accessKey: options['s3-access-key'] ?? process.env.RAA_S3_ACCESS_KEY,
        secretKey: options['s3-secret-key'] ?? process.env.RAA_S3_SECRET_KEY,
        timeoutMs: Math.max(timeoutMs, 60000),
      });
    }

    const sharedMaster = await sharedCluster.startMaster({
      extraProps: { 'celeborn.master.heartbeat.worker.timeout': '60000' },
    });

    const baseCtx: OracleContext = {
      subjectKind,
      target,
      binary,
      master: sharedMaster,
      source,
      classpath,
      hdfs: hdfs ?? undefined,
      s3: s3 ?? undefined,
      timeoutMs,
      workerLauncher: subjectKind === 'jvm' ? createJvmWorkerLauncher(classpath) : undefined,
    };

    const outcomes: ScenarioOutcome[] = [];
    let rest = selected;
    if (rest.length > 0 && rest[0].gate) {
      const gateResult = await runSingleScenario(rest[0], baseCtx, logDir);
      outcomes.push(gateResult);
      rest = rest.slice(1);
      if (!gateResult.ok && rest.length > 0) {
        console.error(
          `Gate scenario [${selected[0].id}] failed; skipping remaining ${rest.length} scenarios until startup and registration succeeds.`,
        );
        rest = [];
      }
    }

    const parallelScenarios = rest.filter(s => s.suite === 'core');
    const serializedScenarios = rest.filter(s => s.suite !== 'core');
    await runBatch(parallelScenarios, baseCtx, concurrency, logDir, outcomes);
    await runBatch(serializedScenarios, baseCtx, 1, logDir, outcomes);

    const passedCount = outcomes.filter(item => item.ok).length;
    const failed = outcomes.filter(item => !item.ok);
    if (logDir) {
      const reportPath = await persistReport(logDir, outcomes, selected.length);
      console.log(`Oracle report: ${reportPath}`);
    }
    console.log(`\nOracle summary: ${passedCount} passed, ${failed.length} failed (of ${selected.length} selected)`);
    if (failed.length > 0) {
      const anySetup = failed.some(item => item.setup);
      throw new ReportedSuiteError(`${failed.length} scenario(s) failed`, anySetup ? 2 : 1);
    }
  } finally {
    await sharedCluster.cleanup();
    if (s3) await s3.close();
    if (hdfs) await hdfs.close();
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
    const { suite, caseId, tag } = resolveFilterSelection(values.suite, values.case, values.tag);
    const scenarios = selectScenarios({
      suite,
      caseId,
      tag,
      includeMixedOnly: true,
    });
    console.log(scenarios.map(s => s.id).join('\n'));
    return;
  }
  if (command === 'preflight') {
    runPreflight(values);
    return;
  }
  if (command === 'verify') return executeOracle('rust', values);
  if (command === 'certify-jvm') return executeOracle('jvm', values);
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
