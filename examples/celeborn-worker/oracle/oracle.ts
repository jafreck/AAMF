#!/usr/bin/env node
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { MismatchError, SetupError } from './client/session.ts';
import { tailLog } from './harness/assert.ts';
import {
  type ClientKind,
  type ClientMode,
  type OracleContext,
  type ProcessLogSnapshot,
  type SubjectKind,
  VALID_CLIENT_MODES,
  buildCelebornJvmClasspath,
  createClusterHarness,
  createDirectBinaryLauncher,
  createJvmWorkerLauncher,
  resolveCandidateBinary,
  verifyPinnedCelebornSource,
} from './harness/cluster.ts';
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
  client: { type: 'string', default: 'jvm' },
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
  client?: string;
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

interface ScenarioRunItem {
  readonly scenario: Scenario;
  readonly runId: string;
  readonly clientKind: ClientKind;
}

interface ScenarioOutcome {
  id: string;
  suite: ScenarioSuite;
  client?: ClientKind;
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
    'oracle.ts <verify|certify-jvm|list> [options]',
    '  verify [--target <rust-dir>] --source <celeborn-0.7.0-dir> [--suite <core|hdfs|s3>] [--case <id>] [--tag <tag>] [--client <jvm|wire|both>] [--binary <path>] [--profile <debug|release>] [--concurrency <n>] [--log-dir <dir>] [--skip-build] [--container-runtime <docker|podman|nerdctl|colima>] [--hdfs-image <image>] [--hdfs-uri <uri>] [--webhdfs-uri <uri>] [--garage-image <image>] [--s3-endpoint <url>] [--s3-bucket <name>] [--s3-region <region>] [--s3-access-key <key>] [--s3-secret-key <secret>] [--timeout <ms>]',
    '  certify-jvm --source <celeborn-0.7.0-dir> [--suite <core|hdfs|s3>] [--case <id>] [--tag <tag>] [--client <jvm|wire|both>] [--concurrency <n>] [--log-dir <dir>] [--skip-build] [--container-runtime <docker|podman|nerdctl|colima>] [--hdfs-image <image>] [--hdfs-uri <uri>] [--webhdfs-uri <uri>] [--garage-image <image>] [--s3-endpoint <url>] [--s3-bucket <name>] [--s3-region <region>] [--s3-access-key <key>] [--s3-secret-key <secret>] [--timeout <ms>]',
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

function parseClientMode(raw: string | undefined): ClientMode {
  const mode = raw ?? 'jvm';
  if ((VALID_CLIENT_MODES as readonly string[]).includes(mode)) return mode as ClientMode;
  throw new SetupError(`Invalid --client: ${mode} (expected one of: ${VALID_CLIENT_MODES.join(', ')})`);
}

function expandScenarioRuns(scenarios: readonly Scenario[], clientMode: ClientMode): ScenarioRunItem[] {
  const items: ScenarioRunItem[] = [];
  for (const scenario of scenarios) {
    if (!scenario.dualClient) {
      items.push({ scenario, runId: scenario.id, clientKind: 'wire' });
      continue;
    }
    const kinds: readonly ClientKind[] = clientMode === 'both' ? ['jvm', 'wire'] : [clientMode];
    for (const clientKind of kinds) {
      const runId = clientMode === 'both' ? `${scenario.id}:${clientKind}` : scenario.id;
      items.push({ scenario, runId, clientKind });
    }
  }
  return items;
}

function resolveLogDir(raw: string | undefined): string | undefined {
  const value = raw ?? process.env.RAA_ORACLE_LOG_DIR;
  return value ? resolve(value) : undefined;
}

function sanitizeLogName(raw: string, fallback: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || fallback;
}

function parseCaseFilter(raw: string | undefined): { readonly caseId?: string; readonly clientOverride?: ClientKind } {
  if (raw === undefined) return {};
  if (raw.endsWith(':jvm')) return { caseId: raw.slice(0, -4), clientOverride: 'jvm' };
  if (raw.endsWith(':wire')) return { caseId: raw.slice(0, -5), clientOverride: 'wire' };
  return { caseId: raw };
}

async function persistProcessLogs(
  logDir: string,
  scenarioId: string,
  logs: readonly ProcessLogSnapshot[],
): Promise<string | null> {
  const nonEmpty = logs.filter(entry => entry.output.trim().length > 0);
  if (nonEmpty.length === 0) return null;
  const scenarioDir = join(logDir, sanitizeLogName(scenarioId, 'scenario'));
  await mkdir(scenarioDir, { recursive: true });
  const counts = new Map<string, number>();
  for (const entry of nonEmpty) {
    const safe = sanitizeLogName(entry.label, 'process');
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
  item: ScenarioRunItem,
  baseCtx: OracleContext,
  logDir: string | undefined,
): Promise<ScenarioOutcome> {
  const { scenario, runId, clientKind } = item;
  const scenarioDirName = sanitizeLogName(runId, 'scenario');
  const scenarioLogDir = logDir ? join(logDir, scenarioDirName) : undefined;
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
      clientKind,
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
    console.log(`PASS [${runId}] (${elapsedMs}ms): ${detail}`);
    return { id: runId, suite: scenario.suite, client: clientKind, tags: scenario.tags, ok: true, detail, elapsedMs };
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
        savedDir = (await persistProcessLogs(logDir!, scenarioDirName, capturedLogs)) ?? undefined;
      }
      if (savedDir) displayMessage = `${rawMessage}\nProcess logs: ${savedDir}`;
    } else if (capturedLogs.length > 0) {
      const snippet = formatLogSnippet(capturedLogs, rawMessage);
      if (snippet) displayMessage = `${rawMessage}\n${snippet}`;
    }
    console.error(`FAIL [${runId}] (${elapsedMs}ms): ${displayMessage}`);
    return {
      id: runId,
      suite: scenario.suite,
      client: clientKind,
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
  items: readonly ScenarioRunItem[],
  baseCtx: OracleContext,
  concurrency: number,
  logDir: string | undefined,
  outcomes: ScenarioOutcome[],
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const item = items[cursor++];
        outcomes.push(await runSingleScenario(item, baseCtx, logDir));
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
): { readonly suite?: ScenarioSuite; readonly caseId?: string; readonly clientOverride?: ClientKind } {
  const explicitSuite = parseSuite(suiteRaw);
  if (explicitSuite !== undefined || caseRaw !== undefined) {
    return { suite: explicitSuite, ...parseCaseFilter(caseRaw) };
  }
  const envFilter = process.env.RAA_ORACLE_FILTER?.trim();
  if (!envFilter) return {};
  if ((VALID_SUITES as readonly string[]).includes(envFilter)) {
    return { suite: envFilter as ScenarioSuite };
  }
  return parseCaseFilter(envFilter);
}

async function executeOracle(subjectKind: SubjectKind, options: CliOptions): Promise<void> {
  const timeoutMs = parseTimeout(options.timeout);
  const parsedClientMode = parseClientMode(options.client);
  const { suite, caseId, clientOverride } = resolveFilterSelection(options.suite, options.case);
  const clientMode = clientOverride ?? parsedClientMode;
  const logDir = resolveLogDir(options['log-dir']);
  const selected = selectScenarios({
    suite,
    caseId,
    tag: options.tag,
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

    const sharedMaster = await sharedCluster.startMaster();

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
    let rest = expandScenarioRuns(selected, clientMode);
    const totalRuns = rest.length;
    if (rest.length > 0 && rest[0].scenario.gate) {
      const gateResult = await runSingleScenario(rest[0], baseCtx, logDir);
      outcomes.push(gateResult);
      rest = rest.slice(1);
      if (!gateResult.ok && rest.length > 0) {
        console.error(
          `Gate scenario [${selected[0].id}] failed; skipping remaining ${rest.length} run(s) until startup and registration succeeds.`,
        );
        rest = [];
      }
    }

    const parallelScenarios = rest.filter(item => item.scenario.suite === 'core' && !item.scenario.serialized);
    const serializedScenarios = rest.filter(item => item.scenario.suite !== 'core' || item.scenario.serialized);
    await runBatch(parallelScenarios, baseCtx, concurrency, logDir, outcomes);
    await runBatch(serializedScenarios, baseCtx, 1, logDir, outcomes);

    const passedCount = outcomes.filter(item => item.ok).length;
    const failed = outcomes.filter(item => !item.ok);
    if (logDir) {
      const reportPath = await persistReport(logDir, outcomes, totalRuns);
      console.log(`Oracle report: ${reportPath}`);
    }
    console.log(`\nOracle summary: ${passedCount} passed, ${failed.length} failed (of ${totalRuns} runs)`);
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
    const { suite, caseId } = resolveFilterSelection(values.suite, values.case);
    const scenarios = selectScenarios({
      suite,
      caseId,
      tag: values.tag,
      includeMixedOnly: true,
    });
    console.log(scenarios.map(s => s.id).join('\n'));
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
