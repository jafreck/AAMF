import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  absolute,
  isManagedOracle,
  type OracleConfinement,
  type OracleNetwork,
  type Spec,
} from '../config.ts';
import type {
  CheckName,
  CheckProgressEvent,
  CheckRequest,
  CheckResult,
  CheckRunner,
  CommunityGraphResult,
} from '../contracts.ts';
import { containsPath, errorCode, removeTree } from '../platform.ts';
import { trimOutput } from '../verification/index.ts';
import { openExclusiveLogStream, runCertifyInSandbox } from '../verification/sandbox.ts';
import {
  computeCommunityTraceability,
  computeOracleDigest,
  OracleMetadataError,
  readOracleMetadata,
  sourceBuildCacheDir,
  writeOracleMetadata,
  type OracleMetadata,
  type OracleTraceability,
} from './contract.ts';

const MAX_CERTIFY_SUMMARY_BYTES = 4 * 1024;
const SOURCE_BUILD_MARKER = '.raa-source-build.json';

function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function readBuildMarker(dir: string): Promise<{ sourceFingerprint: string; commandHash: string } | undefined> {
  try {
    const raw = await readFile(join(dir, SOURCE_BUILD_MARKER), 'utf8');
    const parsed = JSON.parse(raw) as { sourceFingerprint?: unknown; commandHash?: unknown };
    if (typeof parsed.sourceFingerprint === 'string' && typeof parsed.commandHash === 'string') {
      return { sourceFingerprint: parsed.sourceFingerprint, commandHash: parsed.commandHash };
    }
    return undefined;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

export async function ensureSourceBuild(
  spec: Spec,
  sourceBuildCommand: string,
  sourceFingerprint: string,
  options: {
    readonly confinement?: OracleConfinement;
    readonly network?: OracleNetwork;
    readonly readablePaths?: readonly string[];
    readonly timeoutMs?: number;
  },
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const commandHash = sha256Text(sourceBuildCommand);
  const cacheDir = sourceBuildCacheDir(spec.stateDir, sourceFingerprint);
  const existing = await readBuildMarker(cacheDir);
  if (existing && existing.sourceFingerprint === sourceFingerprint && existing.commandHash === commandHash) {
    return cacheDir;
  }

  const base = join(resolve(spec.stateDir), 'oracle-source-build');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const staging = join(base, `.staging-${randomUUID()}`);
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    const execResult = await runCertifyInSandbox(
      spec,
      signal,
      {
        confinement: options.confinement,
        network: options.network,
        readableRoots: options.readablePaths,
        extraWritableRoots: [staging],
        timeoutMs: options.timeoutMs,
        extraEnv: {
          RAA_SOURCE_BUILD_DIR: staging,
        },
      },
      job => job.exec(sourceBuildCommand, {
        cwd: staging,
        vars: { RAA_SOURCE_BUILD_DIR: staging },
      }),
    );
    signal.throwIfAborted();
    if (execResult.timedOut) {
      throw new Error(`Oracle sourceBuild timed out:\n${trimOutput(execResult.stdout, execResult.stderr)}`);
    }
    if (execResult.cancelled) {
      throw new Error('Oracle sourceBuild cancelled');
    }
    if (execResult.signal || execResult.exitCode !== 0) {
      throw new Error(
        `Oracle sourceBuild failed (${execResult.signal ? `signal ${execResult.signal}` : `exit ${execResult.exitCode}`}):\n${trimOutput(execResult.stdout, execResult.stderr)}`,
      );
    }
    await writeFile(
      join(staging, SOURCE_BUILD_MARKER),
      `${JSON.stringify({ sourceFingerprint, commandHash }, null, 2)}\n`,
      'utf8',
    );
    if (existsSync(cacheDir)) {
      const winner = await readBuildMarker(cacheDir);
      if (winner && winner.sourceFingerprint === sourceFingerprint && winner.commandHash === commandHash) {
        return cacheDir;
      }
      await removeTree(cacheDir);
    }
    try {
      await rename(staging, cacheDir);
    } catch (error) {
      const winner = await readBuildMarker(cacheDir);
      if (winner && winner.sourceFingerprint === sourceFingerprint && winner.commandHash === commandHash) {
        return cacheDir;
      }
      throw error;
    }
    return cacheDir;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export interface CertifyOracleOptions {
  readonly oracleDir: string;
  readonly filter?: string;
  readonly confinement?: OracleConfinement;
  readonly sourceFingerprint?: string;
  readonly graph?: CommunityGraphResult;
  readonly writeProvenance?: boolean;
  readonly checkDeterminism?: boolean;
  readonly onCheck?: (event: CheckProgressEvent) => void;
}

export interface CertifyOracleResult {
  readonly passed: boolean;
  readonly oracleDigest: string | null;
  readonly negativeControlExitCode: number | null;
  readonly traceability?: OracleTraceability;
  readonly checks: readonly CheckResult[];
  readonly metadata?: OracleMetadata;
}

function formatOracleSummary(
  stdout: string,
  stderr: string,
  prefix: string | undefined,
  logDir: string | undefined,
): string {
  const summary = trimOutput(stdout, stderr, prefix, logDir ? MAX_CERTIFY_SUMMARY_BYTES : undefined);
  return logDir ? `${summary}\nFull logs: ${logDir}` : summary;
}

export async function certifyOracle(
  spec: Spec,
  options: CertifyOracleOptions,
  signal: AbortSignal,
): Promise<CertifyOracleResult> {
  signal.throwIfAborted();
  const results: CheckResult[] = [];
  const emitCheck = (phase: 'start' | 'finish', name: CheckName) => {
    options.onCheck?.({ phase, name, results: [...results] });
  };

  const oracleDir = resolve(options.oracleDir);
  const metaStart = performance.now();
  let metadata: OracleMetadata;
  let oracleDigest: string;
  try {
    metadata = await readOracleMetadata(oracleDir);
    oracleDigest = await computeOracleDigest(oracleDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failedCheck: CheckResult = {
      name: 'oracle',
      passed: false,
      severity: 'hard',
      exitCode: 1,
      durationMs: Math.round(performance.now() - metaStart),
      output: message,
    };
    emitCheck('start', 'oracle');
    results.push(failedCheck);
    emitCheck('finish', 'oracle');
    return {
      passed: false,
      oracleDigest: null,
      negativeControlExitCode: null,
      checks: results,
    };
  }

  const managed = isManagedOracle(spec.target.oracle) ? spec.target.oracle : undefined;
  const confinement: OracleConfinement = options.confinement ?? managed?.confinement ?? metadata.confinement;
  const network = managed?.network ?? metadata.network;
  const timeoutMs = managed?.timeoutMs ?? metadata.timeoutMs ?? spec.checks.timeoutMs;
  const services = managed?.services ?? metadata.services;
  const oracleLanguage = managed?.language ?? 'typescript';
  const sourceBuildCmd = managed?.sourceBuild ?? metadata.sourceBuild;

  const metaReadable = (metadata.readablePaths ?? []).map(entry => absolute(oracleDir, entry));
  for (const entry of metaReadable) {
    if (containsPath(spec.stateDir, entry) || containsPath(entry, spec.stateDir)) {
      throw new OracleMetadataError(`Oracle metadata readablePaths cannot overlap stateDir: ${entry}`);
    }
  }
  const readableRoots = [...new Set([oracleDir, ...(managed?.readablePaths ?? []), ...metaReadable])];

  let sourceBuildDir: string | undefined;
  if (sourceBuildCmd) {
    const buildFingerprint = options.sourceFingerprint ?? metadata.provenance?.sourceFingerprint ?? 'uncached';
    emitCheck('start', 'build');
    const buildStart = performance.now();
    try {
      sourceBuildDir = await ensureSourceBuild(
        spec,
        sourceBuildCmd,
        buildFingerprint,
        { confinement, network, readablePaths: readableRoots, timeoutMs },
        signal,
      );
      results.push({
        name: 'build',
        passed: true,
        severity: 'hard',
        exitCode: 0,
        durationMs: Math.round(performance.now() - buildStart),
        output: `Source build ready at ${sourceBuildDir}`,
      });
      emitCheck('finish', 'build');
    } catch (error) {
      results.push({
        name: 'build',
        passed: false,
        severity: 'hard',
        exitCode: 1,
        durationMs: Math.round(performance.now() - buildStart),
        output: error instanceof Error ? error.message : String(error),
      });
      emitCheck('finish', 'build');
      return {
        passed: false,
        oracleDigest,
        negativeControlExitCode: null,
        checks: results,
        metadata,
      };
    }
  }

  const oracleLogsBase = join(resolve(spec.stateDir), 'oracle-logs');
  await mkdir(oracleLogsBase, { recursive: true, mode: 0o700 });
  const oracleLogDir = await mkdtemp(join(oracleLogsBase, 'certify-'));
  let stdoutLog = await openExclusiveLogStream(join(oracleLogDir, 'oracle.stdout.log'));
  let stderrLog = await openExclusiveLogStream(join(oracleLogDir, 'oracle.stderr.log'));
  let keepLogs = false;

  let selfParityPassed = false;
  let negativeControlPassed = false;
  let negativeControlExitCode: number | null = null;
  let determinismPassed = true;
  const oracleStart = performance.now();
  emitCheck('start', 'oracle');
  let outputSections: string[] = [];
  let finalExitCode: number | null = 0;

  try {
    await runCertifyInSandbox(
      spec,
      signal,
      {
        confinement,
        network,
        services,
        oracleFilter: options.filter,
        readableRoots,
        managedReadableRoots: [
          oracleLogDir,
          ...(sourceBuildDir ? [sourceBuildDir] : []),
        ],
        extraWritableRoots: [oracleLogDir],
        languages: [oracleLanguage],
        timeoutMs,
        extraEnv: {
          RAA_ORACLE_DIR: oracleDir,
          RAA_ORACLE_LOG_DIR: oracleLogDir,
          ...(sourceBuildDir ? { RAA_SOURCE_BUILD_DIR: sourceBuildDir } : {}),
          ...(options.filter ? { RAA_ORACLE_FILTER: options.filter } : {}),
        },
      },
      async job => {
        const selfResult = await job.exec(metadata.command, {
          cwd: job.workDir,
          vars: {
            RAA_ORACLE_MODE: 'certify',
            RAA_TARGET_PATH: job.workDir,
            ...(options.filter ? { RAA_ORACLE_FILTER: options.filter } : {}),
          },
          onOutput: (chunk, stream) => {
            if (stream === 'stdout') stdoutLog.write(chunk);
            else stderrLog.write(chunk);
          },
        });
        if (selfResult.timedOut) {
          finalExitCode = selfResult.exitCode;
          outputSections.push(`Self-parity timed out:\n${formatOracleSummary(selfResult.stdout, selfResult.stderr, 'Timed out', oracleLogDir)}`);
          return;
        }
        if (selfResult.cancelled) {
          finalExitCode = selfResult.exitCode;
          outputSections.push('Self-parity cancelled');
          return;
        }
        if (selfResult.signal || selfResult.exitCode !== 0) {
          finalExitCode = selfResult.exitCode;
          const prefix = selfResult.signal ? `Signal ${selfResult.signal}` : `Exit ${selfResult.exitCode}`;
          outputSections.push(`Self-parity failed (${prefix}):\n${formatOracleSummary(selfResult.stdout, selfResult.stderr, prefix, oracleLogDir)}`);
          return;
        }
        selfParityPassed = true;

        const emptyTarget = join(job.scratch, 'empty-target');
        await mkdir(emptyTarget, { recursive: true });
        const negResult = await job.exec(metadata.command, {
          cwd: emptyTarget,
          vars: {
            RAA_ORACLE_MODE: 'verify',
            RAA_TARGET_PATH: emptyTarget,
            ...(options.filter ? { RAA_ORACLE_FILTER: options.filter } : {}),
          },
        });
        negativeControlExitCode = negResult.exitCode;
        if (negResult.timedOut) {
          finalExitCode = negResult.exitCode ?? 1;
          outputSections.push(`Negative control timed out against empty target:\n${trimOutput(negResult.stdout, negResult.stderr, 'Timed out')}`);
          return;
        }
        if (negResult.cancelled) {
          finalExitCode = negResult.exitCode ?? 1;
          outputSections.push('Negative control cancelled');
          return;
        }
        if (negResult.signal) {
          finalExitCode = negResult.exitCode ?? 1;
          outputSections.push(`Negative control terminated by signal ${negResult.signal} against empty target`);
          return;
        }
        if (negResult.exitCode === 0 || negResult.exitCode === null) {
          finalExitCode = 1;
          outputSections.push(
            `Negative control failed: oracle exited 0 against empty target directory (vacuously green):\n${trimOutput(negResult.stdout, negResult.stderr)}`,
          );
          return;
        }
        negativeControlPassed = true;

        if (options.checkDeterminism) {
          const repeatDir = join(job.scratch, 'repeat-work');
          await mkdir(repeatDir, { recursive: true });
          const repeatResult = await job.exec(metadata.command, {
            cwd: repeatDir,
            vars: {
              RAA_ORACLE_MODE: 'certify',
              RAA_TARGET_PATH: repeatDir,
              ...(options.filter ? { RAA_ORACLE_FILTER: options.filter } : {}),
            },
          });
          if (repeatResult.timedOut || repeatResult.cancelled || repeatResult.signal || repeatResult.exitCode !== 0) {
            determinismPassed = false;
            finalExitCode = repeatResult.exitCode ?? 1;
            outputSections.push(
              `Determinism repeat run failed:\n${trimOutput(repeatResult.stdout, repeatResult.stderr)}`,
            );
            return;
          }
        }
      },
    );
  } finally {
    await Promise.allSettled([stdoutLog.close(), stderrLog.close()]);
    keepLogs = !(selfParityPassed && negativeControlPassed && determinismPassed) && !signal.aborted;
    if (!keepLogs) {
      try {
        await removeTree(oracleLogDir);
      } catch (error) {
        process.emitWarning(
          `Failed to remove oracle certification log directory ${oracleLogDir}: ${error instanceof Error ? error.message : String(error)}`,
          { code: 'RAA_ORACLE_CLEANUP' },
        );
      }
    }
  }

  const passed = selfParityPassed && negativeControlPassed && determinismPassed;
  const oracleCheck: CheckResult = {
    name: 'oracle',
    passed,
    severity: 'hard',
    exitCode: passed ? 0 : finalExitCode,
    durationMs: Math.round(performance.now() - oracleStart),
    output: passed
      ? `Certified (self-parity passed; empty-target negative control exited ${negativeControlExitCode})`
      : outputSections.join('\n\n'),
    ...(keepLogs ? { logDir: oracleLogDir } : {}),
  };
  results.push(oracleCheck);
  emitCheck('finish', 'oracle');

  const traceability = options.graph
    ? computeCommunityTraceability(options.graph, metadata.suites, spec.source.entryPoints)
    : metadata.provenance?.traceability ?? {
        mappedCommunities: 0,
        totalCommunities: 0,
        mappedEntryPoints: 0,
        totalEntryPoints: spec.source.entryPoints.length,
        unmappedCommunities: [],
      };

  let updatedMetadata = metadata;
  if (options.writeProvenance && passed && options.sourceFingerprint) {
    updatedMetadata = {
      ...metadata,
      provenance: {
        sourceFingerprint: options.sourceFingerprint,
        oracleDigest,
        certifiedAt: new Date().toISOString(),
        status: 'certified',
        negativeControlExitCode,
        traceability,
      },
    };
    await writeOracleMetadata(oracleDir, updatedMetadata);
  }

  return {
    passed,
    oracleDigest,
    negativeControlExitCode,
    traceability,
    checks: results,
    metadata: updatedMetadata,
  };
}

export function createOracleCertifier(
  spec: Spec,
  options: {
    readonly sourceFingerprint?: string;
    readonly graph?: CommunityGraphResult;
    readonly smokeSuiteId?: () => string | undefined;
  } = {},
): CheckRunner {
  return async (request: CheckRequest): Promise<CheckResult[]> => {
    const filter = request.oracleFilter
      ?? (request.scope === 'unit'
        ? request.unit?.id
        : request.scope === 'scaffold'
          ? options.smokeSuiteId?.()
          : undefined);
    const result = await certifyOracle(
      spec,
      {
        oracleDir: request.cwd,
        filter,
        sourceFingerprint: options.sourceFingerprint,
        graph: request.scope === 'workspace' ? options.graph : undefined,
        writeProvenance: false,
        onCheck: request.onCheck,
      },
      request.signal,
    );
    return [...result.checks];
  };
}
