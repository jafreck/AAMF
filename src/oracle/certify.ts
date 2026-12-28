import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  isAutoOracle,
  resolveOracleDir,
  type OracleCertificationMode,
  type OracleConfinement,
  type Spec,
} from '../config.ts';
import type { SourceOverview } from '../contracts.ts';
import { readLoreOverview } from '../knowledge/index.ts';
import { errorCode, preservesPosixMode, resolveExecutable } from '../platform.ts';
import { trimOutput } from '../verification/index.ts';
import type { ResolvedRuntimeOracle } from '../verification/oracle-manifest.ts';
import { directCommand, isShellBuiltin, runCertifyInSandbox, runInSandbox } from '../verification/sandbox.ts';
import {
  computeLoreTraceability,
  oracleDigest,
  oracleListItemSchema,
  oracleRunRecordSchema,
  readOracleManifest,
  writeOracleManifest,
  type OracleListItem,
  type OracleManifest,
  type OracleProvenance,
  type OracleRuntimeCoverage,
  type OracleRunRecord,
  type OracleStubProbe,
  type OracleTraceability,
  type OracleUnbuiltGroup,
} from './contract.ts';
import { computeSourceTreeFingerprint } from './probe.ts';

export interface CertifyOptions {
  readonly oracleDir?: string;
  readonly cases?: readonly string[];
  readonly groups?: readonly string[];
  readonly capture?: boolean;
  readonly certificationMode?: OracleCertificationMode;
  readonly confinement?: OracleConfinement;
  readonly sourceBuild?: string | null;
  readonly sourceFingerprint?: string;
  readonly overview?: SourceOverview | null;
  readonly unbuiltGroups?: readonly OracleUnbuiltGroup[];
  readonly skipNegativeControl?: boolean;
  readonly writeProvenance?: boolean;
}

export interface GateIssue {
  readonly gate: 'contract' | 'certify' | 'negative-control' | 'stub-probe';
  readonly message: string;
  readonly detail?: string;
}

export interface CertifyReport {
  readonly ok: boolean;
  readonly oracleDir: string;
  readonly manifest: OracleManifest;
  readonly listed: readonly OracleListItem[];
  readonly hardIssues: readonly GateIssue[];
  readonly warnings: readonly string[];
  readonly certifyExitCode: number | null;
  readonly certifyOutput: string;
  readonly records: readonly OracleRunRecord[];
  readonly capturedFiles: readonly string[];
  readonly determinism: {
    readonly checked: boolean;
    readonly consistent: boolean;
    readonly diffSummary?: string;
  };
  readonly absentTargetExitCode: number | null;
  readonly stubProbe: OracleStubProbe;
  readonly traceability: OracleTraceability;
  readonly provenance: OracleProvenance;
}

function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) return arg;
  return `"${arg.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function appendCliFlags(
  command: string,
  flags: {
    readonly cases?: readonly string[];
    readonly groups?: readonly string[];
    readonly capture?: boolean;
    readonly noFailFast?: boolean;
    readonly json?: boolean;
  },
): string {
  const extra: string[] = [];
  for (const item of flags.cases ?? []) {
    extra.push('--case', shellQuote(item));
  }
  for (const item of flags.groups ?? []) {
    extra.push('--group', shellQuote(item));
  }
  if (flags.capture) extra.push('--capture');
  if (flags.noFailFast) extra.push('--no-fail-fast');
  if (flags.json) extra.push('--json');
  return extra.length ? `${command} ${extra.join(' ')}` : command;
}

const v8CoverageSchema = z.object({
  result: z.array(z.object({
    url: z.string().optional(),
    functions: z.array(z.object({
      ranges: z.array(z.object({
        startOffset: z.number(),
        endOffset: z.number(),
        count: z.number(),
      })).optional(),
    })).optional(),
  })).optional(),
});

export function parseOracleRunRecords(stdout: string): OracleRunRecord[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const valid = z.array(oracleRunRecordSchema).safeParse(parsed);
      if (valid.success) return valid.data;
    }
    if (typeof parsed === 'object' && parsed !== null && 'scenarios' in parsed && Array.isArray(parsed.scenarios)) {
      const valid = z.array(oracleRunRecordSchema).safeParse(parsed.scenarios);
      if (valid.success) return valid.data;
    }
    if (typeof parsed === 'object' && parsed !== null && 'results' in parsed && Array.isArray(parsed.results)) {
      const valid = z.array(oracleRunRecordSchema).safeParse(parsed.results);
      if (valid.success) return valid.data;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const records: OracleRunRecord[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const candidate = line.trim();
    if (!candidate.startsWith('{') || !candidate.endsWith('}')) continue;
    try {
      const valid = oracleRunRecordSchema.safeParse(JSON.parse(candidate));
      if (valid.success) records.push(valid.data);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      continue;
    }
  }
  return records;
}

async function parseV8Coverage(dir: string, sourceRoot: string): Promise<OracleRuntimeCoverage | null> {
  if (!existsSync(dir)) return null;
  let files: string[];
  try {
    files = (await readdir(dir)).filter(name => name.endsWith('.json'));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  if (!files.length) return null;
  const coveredRanges = new Map<string, { covered: number; total: number }>();
  const prefix = `file://${sourceRoot}`;
  for (const file of files) {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(await readFile(join(dir, file), 'utf8'));
    } catch (error) {
      if (error instanceof SyntaxError || errorCode(error) === 'ENOENT') continue;
      throw error;
    }
    const parsed = v8CoverageSchema.safeParse(rawJson);
    if (!parsed.success) continue;
    for (const script of parsed.data.result ?? []) {
      if (!script.url?.startsWith(prefix)) continue;
      let total = 0;
      let covered = 0;
      for (const fn of script.functions ?? []) {
        for (const range of fn.ranges ?? []) {
          const span = Math.max(0, range.endOffset - range.startOffset);
          if (!span) continue;
          total += span;
          if (range.count > 0) covered += span;
        }
      }
      if (total > 0) {
        const prev = coveredRanges.get(script.url);
        if (!prev || covered > prev.covered) {
          coveredRanges.set(script.url, { covered, total });
        }
      }
    }
  }
  if (!coveredRanges.size) return null;
  let totalSpan = 0;
  let coveredSpan = 0;
  for (const entry of coveredRanges.values()) {
    totalSpan += entry.total;
    coveredSpan += entry.covered;
  }
  if (!totalSpan) return null;
  return {
    tool: 'node-v8',
    linePercent: Math.round((coveredSpan / totalSpan) * 1000) / 10,
  };
}

function checkCommandExecutable(command: string): string | null {
  const direct = directCommand(command);
  if (!direct) {
    const token = /^([a-zA-Z0-9_+.-]+)(?:\s|$)/.exec(command.trim())?.[1];
    if (!token || isShellBuiltin(token)) return null;
    if (!resolveExecutable(token)) return `Executable not found on PATH: ${token}`;
    return null;
  }
  if (!resolveExecutable(direct.command)) {
    return `Executable not found on PATH: ${direct.command}`;
  }
  return null;
}

function runtimeOracleFromManifest(
  manifest: OracleManifest,
  oracleDir: string,
  confinementOverride?: OracleConfinement,
): ResolvedRuntimeOracle {
  const harnessDir = join(oracleDir, 'harness');
  return {
    command: manifest.verify.command,
    timeoutMs: manifest.verify.timeoutMs,
    assetsPath: oracleDir,
    harnessPath: existsSync(harnessDir) ? harnessDir : undefined,
    network: manifest.verify.network,
    confinement: confinementOverride === 'none' ? 'none' : manifest.verify.confinement,
    loopbackListeners: manifest.verify.loopbackListeners.length
      ? manifest.verify.loopbackListeners
      : undefined,
  };
}

function isSimpleEntrypoint(entrypoint: string | null): entrypoint is string {
  return Boolean(
    entrypoint
    && /^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(entrypoint)
    && !entrypoint.includes('..')
    && !entrypoint.startsWith('/'),
  );
}

async function writeStubExecutable(dir: string, entrypoint: string, kind: 'garbage' | 'benign'): Promise<void> {
  const scriptPath = join(dir, entrypoint);
  await mkdir(dirname(scriptPath), { recursive: true });
  const body = preservesPosixMode()
    ? kind === 'garbage'
      ? '#!/bin/sh\necho "GARBAGE_STUB_OUTPUT_9f3c" >&2\nexit 1\n'
      : '#!/bin/sh\nexit 0\n'
    : kind === 'garbage'
      ? '@echo off\r\necho GARBAGE_STUB_OUTPUT_9f3c 1>&2\r\nexit /b 1\r\n'
      : '@echo off\r\nexit /b 0\r\n';
  await writeFile(scriptPath, body, 'utf8');
  if (preservesPosixMode()) await chmod(scriptPath, 0o755);
}

async function runVerifyAgainstDir(
  spec: Spec,
  targetDir: string,
  runtimeOracle: ResolvedRuntimeOracle,
  command: string,
  signal: AbortSignal,
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean; readonly signal?: string }> {
  return runInSandbox(
    spec,
    { cwd: targetDir, sourceRoot: spec.source.path, signal },
    async job => {
      const result = await job.exec(command, undefined, { oracle: true });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        signal: result.signal,
      };
    },
    runtimeOracle,
  );
}

export async function certifyOracle(
  spec: Spec,
  signal: AbortSignal,
  options: CertifyOptions = {},
): Promise<CertifyReport> {
  signal.throwIfAborted();
  const auto = isAutoOracle(spec.target.oracle) ? spec.target.oracle : undefined;
  const oracleDir = options.oracleDir ?? resolveOracleDir(spec);
  const certificationMode = options.certificationMode ?? auto?.certification ?? 'required';
  const confinementOverride = options.confinement ?? auto?.confinement;

  let manifest = await readOracleManifest(oracleDir);
  const hardIssues: GateIssue[] = [];
  const warnings: string[] = [];

  for (const [label, command] of [
    ['verify', manifest.verify.command],
    ['list', manifest.list.command],
  ] as const) {
    const missing = checkCommandExecutable(command);
    if (missing) {
      hardIssues.push({ gate: 'contract', message: `Invalid ${label} command: ${missing}` });
    }
  }

  let listed: OracleListItem[] = [];
  const listExec = await runCertifyInSandbox(
    spec,
    signal,
    {
      oracleAssets: oracleDir,
      confinement: confinementOverride === 'none' ? 'none' : 'confined',
      network: 'none',
      timeoutMs: Math.min(manifest.certify.timeoutMs ?? spec.checks.timeoutMs, 60_000),
    },
    job => job.exec(manifest.list.command),
  );
  if (listExec.timedOut || listExec.cancelled || listExec.signal || listExec.exitCode !== 0) {
    hardIssues.push({
      gate: 'contract',
      message: `Oracle list command failed (exit ${listExec.exitCode})`,
      detail: trimOutput(listExec.stdout, listExec.stderr),
    });
  } else {
    try {
      const parsed = z.array(oracleListItemSchema).min(1).parse(JSON.parse(listExec.stdout));
      const seen = new Set<string>();
      for (const item of parsed) {
        if (seen.has(item.id)) {
          hardIssues.push({ gate: 'contract', message: `Duplicate scenario id from list --json: ${item.id}` });
        }
        seen.add(item.id);
      }
      listed = parsed;
    } catch (error) {
      hardIssues.push({
        gate: 'contract',
        message: `Invalid list --json output: ${error instanceof Error ? error.message : String(error)}`,
        detail: trimOutput(listExec.stdout, listExec.stderr),
      });
    }
  }

  if (listed.length) {
    const listedIds = new Set(listed.map(item => item.id));
    const listedGroups = new Set(listed.map(item => item.group));
    for (const c of options.cases ?? []) {
      if (!listedIds.has(c)) hardIssues.push({ gate: 'contract', message: `Unknown --case id: ${c}` });
    }
    for (const g of options.groups ?? []) {
      if (!listedGroups.has(g)) hardIssues.push({ gate: 'contract', message: `Unknown --group id: ${g}` });
    }
  }

  const effectiveScenarios = listed.length ? listed : manifest.scenarios;
  const effectiveConfinement = confinementOverride === 'none' ? 'none' : manifest.certify.confinement;
  const sourceBuild = options.sourceBuild !== undefined
    ? options.sourceBuild
    : (auto?.sourceBuild ?? manifest.certify.sourceBuild ?? null);

  let certifyExitCode: number | null = null;
  let certifyOutput = '';
  let records: OracleRunRecord[] = [];
  let capturedFiles: string[] = [];
  let runtimeCoverage: OracleRuntimeCoverage | null | undefined;
  let determinism: { checked: boolean; consistent: boolean; diffSummary?: string } = {
    checked: false,
    consistent: true,
  };

  if (certificationMode !== 'skip' && hardIssues.length === 0) {
    const captureDestDir = options.capture ? join(oracleDir, 'fixtures') : undefined;
    const certifyCmd = appendCliFlags(manifest.certify.command, {
      cases: options.cases,
      groups: options.groups,
      capture: options.capture,
    });
    const covBase = join(spec.stateDir, 'checks');
    await mkdir(covBase, { recursive: true, mode: 0o700 });
    const covDir = await mkdtemp(join(covBase, 'v8cov-'));
    try {
      const outcome = await runCertifyInSandbox(
        spec,
        signal,
        {
          oracleAssets: oracleDir,
          captureDestDir,
          network: manifest.certify.network,
          confinement: effectiveConfinement,
          loopbackListeners: manifest.certify.loopbackListeners.length
            ? manifest.certify.loopbackListeners
            : undefined,
          timeoutMs: manifest.certify.timeoutMs,
          extraEnv: { NODE_V8_COVERAGE: covDir },
        },
        async job => {
          if (sourceBuild) {
            const buildRes = await job.exec(sourceBuild, { cwd: job.sourceRoot });
            if (buildRes.timedOut || buildRes.cancelled || buildRes.signal || buildRes.exitCode !== 0) {
              return {
                buildFailed: true as const,
                result: buildRes,
                copied: [] as readonly string[],
              };
            }
          }
          const runRes = await job.exec(certifyCmd);
          const copied = runRes.exitCode === 0 && !runRes.timedOut && !runRes.cancelled && !runRes.signal
            ? await job.commitCapture()
            : [];
          return {
            buildFailed: false as const,
            result: runRes,
            copied,
          };
        },
      );

      certifyExitCode = outcome.result.exitCode;
      certifyOutput = trimOutput(
        outcome.result.stdout,
        outcome.result.stderr,
        outcome.buildFailed ? `sourceBuild exited ${outcome.result.exitCode}` : undefined,
      );
      records = parseOracleRunRecords(outcome.result.stdout);
      capturedFiles = [...outcome.copied];

      const passed = !outcome.buildFailed
        && !outcome.result.timedOut
        && !outcome.result.cancelled
        && !outcome.result.signal
        && outcome.result.exitCode === 0;

      if (!passed) {
        if (certificationMode === 'required') {
          hardIssues.push({
            gate: 'certify',
            message: outcome.buildFailed
              ? `Source build failed during certification (exit ${outcome.result.exitCode})`
              : `Oracle certify failed against source (exit ${outcome.result.exitCode})`,
            detail: certifyOutput,
          });
        } else {
          warnings.push(`Best-effort certification did not pass (exit ${outcome.result.exitCode})`);
        }
      } else {
        runtimeCoverage = await parseV8Coverage(covDir, spec.source.path);
        if (options.capture && capturedFiles.length > 0) {
          const reverifyCmd = appendCliFlags(manifest.certify.command, {
            cases: options.cases,
            groups: options.groups,
          });
          const reverify = await runCertifyInSandbox(
            spec,
            signal,
            {
              oracleAssets: oracleDir,
              network: manifest.certify.network,
              confinement: effectiveConfinement,
              loopbackListeners: manifest.certify.loopbackListeners.length
                ? manifest.certify.loopbackListeners
                : undefined,
              timeoutMs: manifest.certify.timeoutMs,
            },
            job => job.exec(reverifyCmd),
          );
          const consistent = !reverify.timedOut && !reverify.cancelled && !reverify.signal && reverify.exitCode === 0;
          determinism = {
            checked: true,
            consistent,
            ...(consistent ? {} : { diffSummary: trimOutput(reverify.stdout, reverify.stderr) }),
          };
          if (!consistent) {
            warnings.push('Capture determinism re-verify detected non-deterministic output');
          }
        }
      }
    } finally {
      await rm(covDir, { recursive: true, force: true });
    }
  }

  let absentTargetExitCode: number | null = null;
  let negativeControlWarning: string | undefined;
  let stubProbe: OracleStubProbe = {
    applicable: false,
    garbageStubFailedIds: [],
    garbageStubPassedIds: [],
    benignStubFailedIds: [],
    benignStubPassedIds: [],
  };

  if (!options.skipNegativeControl && hardIssues.length === 0) {
    const runtimeOracle = runtimeOracleFromManifest(manifest, oracleDir, confinementOverride);
    const probeBase = join(spec.stateDir, 'checks');
    await mkdir(probeBase, { recursive: true, mode: 0o700 });
    const probeRoot = await mkdtemp(join(probeBase, 'negctrl-'));
    try {
      const emptyDir = join(probeRoot, 'empty');
      await mkdir(emptyDir, { mode: 0o700 });
      const absentCmd = appendCliFlags(manifest.verify.command, {
        cases: options.cases,
        groups: options.groups,
      });
      const absentResult = await runVerifyAgainstDir(spec, emptyDir, runtimeOracle, absentCmd, signal);
      absentTargetExitCode = absentResult.exitCode;
      if (absentResult.timedOut || absentResult.signal) {
        hardIssues.push({
          gate: 'negative-control',
          message: 'Absent-target negative control timed out or crashed with a signal',
          detail: trimOutput(absentResult.stdout, absentResult.stderr),
        });
      } else if (absentResult.exitCode === 0) {
        hardIssues.push({
          gate: 'negative-control',
          message: 'Oracle passed against an empty target directory (exit 0)',
          detail: trimOutput(absentResult.stdout, absentResult.stderr),
        });
      } else if (absentResult.exitCode !== 1 && absentResult.exitCode !== 2) {
        hardIssues.push({
          gate: 'negative-control',
          message: `Oracle exited with internal error code ${absentResult.exitCode} on empty target (expected 1 or 2)`,
          detail: trimOutput(absentResult.stdout, absentResult.stderr),
        });
      } else if (absentResult.exitCode === 1) {
        negativeControlWarning = 'Absent-target check exited 1 instead of setup-error code 2';
        warnings.push(negativeControlWarning);
      }

      const stubApplicable = (
        manifest.archetype === 'cli'
        || manifest.archetype === 'service'
        || (manifest.archetype === 'library' && manifest.targetContract.boundaryMode === 'driver')
      ) && isSimpleEntrypoint(manifest.targetContract.entrypoint);

      if (stubApplicable && manifest.targetContract.entrypoint) {
        const garbageDir = join(probeRoot, 'stub-garbage');
        const benignDir = join(probeRoot, 'stub-benign');
        await writeStubExecutable(garbageDir, manifest.targetContract.entrypoint, 'garbage');
        await writeStubExecutable(benignDir, manifest.targetContract.entrypoint, 'benign');
        const probeCmd = appendCliFlags(manifest.verify.command, {
          cases: options.cases,
          groups: options.groups,
          noFailFast: true,
          json: true,
        });
        const [garbageRes, benignRes] = await Promise.all([
          runVerifyAgainstDir(spec, garbageDir, runtimeOracle, probeCmd, signal),
          runVerifyAgainstDir(spec, benignDir, runtimeOracle, probeCmd, signal),
        ]);
        const garbageRecords = parseOracleRunRecords(garbageRes.stdout);
        const benignRecords = parseOracleRunRecords(benignRes.stdout);
        const garbageStubFailedIds = garbageRecords.filter(r => r.status !== 'pass').map(r => r.id);
        const garbageStubPassedIds = garbageRecords.filter(r => r.status === 'pass').map(r => r.id);
        const benignStubFailedIds = benignRecords.filter(r => r.status !== 'pass').map(r => r.id);
        const benignStubPassedIds = benignRecords.filter(r => r.status === 'pass').map(r => r.id);
        stubProbe = {
          applicable: true,
          garbageStubFailedIds,
          garbageStubPassedIds,
          benignStubFailedIds,
          benignStubPassedIds,
        };
        const positiveIds = new Set(
          effectiveScenarios.filter(s => s.polarity !== 'negative').map(s => s.id),
        );
        if (positiveIds.size > 0) {
          const garbageFailedPositive = garbageStubFailedIds.some(id => positiveIds.has(id));
          const benignFailedPositive = benignStubFailedIds.some(id => positiveIds.has(id));
          const hadStructured = garbageRecords.length > 0 || benignRecords.length > 0;
          const vacuous = hadStructured
            ? !garbageFailedPositive && !benignFailedPositive
            : garbageRes.exitCode === 0 && benignRes.exitCode === 0;
          if (vacuous) {
            hardIssues.push({
              gate: 'stub-probe',
              message: 'No positive scenario failed against either garbage or benign stubs (oracle is vacuously green)',
            });
          }
        }
      }
    } finally {
      await rm(probeRoot, { recursive: true, force: true });
    }
  }

  let overview = options.overview ?? null;
  if (!overview) {
    const lorePath = join(spec.stateDir, 'lore.db');
    if (existsSync(lorePath)) {
      try {
        overview = readLoreOverview(lorePath, spec.source.entryPoints);
      } catch (error) {
        process.emitWarning(`Failed to read Lore overview during certification: ${error instanceof Error ? error.message : String(error)}`);
        overview = null;
      }
    }
  }

  const traceability = computeLoreTraceability(overview, effectiveScenarios, runtimeCoverage);
  const sourceFingerprint = options.sourceFingerprint ?? await computeSourceTreeFingerprint(spec);
  const unbuiltGroups = [...(options.unbuiltGroups ?? [])];
  const ok = hardIssues.length === 0;
  const passedScenarios = ok
    ? (records.length ? records.filter(r => r.status === 'pass').length : effectiveScenarios.length)
    : records.filter(r => r.status === 'pass').length;
  const status = !ok
    ? 'failed'
    : certificationMode === 'skip'
      ? 'unverified'
      : certificationMode === 'best-effort' && certifyExitCode !== 0
        ? 'static-grounded'
        : unbuiltGroups.length > 0
          ? 'partial'
          : 'certified';

  const updatedWithoutProvenance: OracleManifest = {
    ...manifest,
    scenarios: effectiveScenarios,
    traceability,
  };
  if (options.writeProvenance !== false) {
    await writeOracleManifest(oracleDir, updatedWithoutProvenance);
  }
  const digestValue = await oracleDigest(oracleDir);
  const provenance: OracleProvenance = {
    sourceFingerprint,
    oracleDigest: digestValue,
    certification: {
      status,
      certifiedAt: new Date().toISOString(),
      passedScenarios,
      totalScenarios: effectiveScenarios.length,
      unbuiltGroups,
      determinism,
      negativeControl: {
        absentTargetExitCode,
        ...(negativeControlWarning ? { warning: negativeControlWarning } : {}),
        stubProbe,
      },
    },
  };
  manifest = { ...updatedWithoutProvenance, provenance };
  if (options.writeProvenance !== false) {
    await writeOracleManifest(oracleDir, manifest);
  }

  return {
    ok,
    oracleDir,
    manifest,
    listed,
    hardIssues,
    warnings,
    certifyExitCode,
    certifyOutput,
    records,
    capturedFiles,
    determinism,
    absentTargetExitCode,
    stubProbe,
    traceability,
    provenance,
  };
}
