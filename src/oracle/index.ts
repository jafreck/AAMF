import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  isAutoOracle,
  resolveOracleDir,
  type OracleConfinement,
  type Spec,
} from '../config.ts';
import { sourceOverview, type SourceOverview } from '../contracts.ts';
import { trimOutput } from '../verification/index.ts';
import type { ResolvedRuntimeOracle } from '../verification/oracle-manifest.ts';
import { runInSandbox } from '../verification/sandbox.ts';
import { appendCliFlags, certifyOracle, parseOracleRunRecords } from './certify.ts';
import {
  manifestFilePath,
  oracleDigest,
  readOracleManifest,
  summarizeOracleManifest,
  targetContractGuidance,
  type OracleCertificationStatus,
  type OracleManifest,
  type OracleRunRecord,
  type OracleSummarySnapshot,
  type OracleUnbuiltGroup,
} from './contract.ts';
import {
  generateOracle,
  OracleGenerationError,
  type OracleGeneratorDeps,
} from './generator.ts';
import { computeSourceTreeFingerprint } from './probe.ts';

export {
  computeLoreTraceability,
  manifestFilePath,
  oracleDigest,
  oracleManifestSchema,
  oraclePlanSchema,
  readOracleManifest,
  summarizeOracleManifest,
  targetContractGuidance,
  writeOracleManifest,
  type OracleArchetype,
  type OracleCertificationStatus,
  type OracleManifest,
  type OraclePlan,
  type OracleProvenance,
  type OracleRunRecord,
  type OracleScenario,
  type OracleStubProbe,
  type OracleSummarySnapshot,
  type OracleTargetContract,
  type OracleTraceability,
} from './contract.ts';
export {
  classifyBuildOutput,
  computeSourceTreeFingerprint,
  probeOracleSource,
  type OracleSourceProbe,
  type ProbeOptions,
  type SourceRunnability,
} from './probe.ts';
export {
  appendCliFlags,
  certifyOracle,
  parseOracleRunRecords,
  type CertifyOptions,
  type CertifyReport,
  type GateIssue,
} from './certify.ts';
export {
  generateOracle,
  OracleGenerationError,
  refineOracle,
  type GenerateOracleOptions,
  type OracleAttemptKind,
  type OracleAttemptTelemetry,
  type OracleGenerateReport,
  type OracleGenerationErrorCode,
  type OracleGeneratorDeps,
  type OracleTelemetry,
  type RefineOracleOptions,
} from './generator.ts';

export interface OracleInspectOptions {
  readonly oracleDir?: string;
}

export interface OracleInspectReport {
  readonly oracleDir: string;
  readonly exists: boolean;
  readonly stale: {
    readonly oracleEdited: boolean;
    readonly sourceChanged: boolean;
    readonly currentOracleDigest: string | null;
    readonly recordedOracleDigest: string | null;
    readonly currentSourceFingerprint: string;
    readonly recordedSourceFingerprint: string | null;
  };
  readonly summary: OracleSummarySnapshot | null;
  readonly manifest: OracleManifest | null;
}

export interface OracleVerifyOptions {
  readonly oracleDir?: string;
  readonly targetDir?: string;
  readonly cases?: readonly string[];
  readonly groups?: readonly string[];
  readonly noFailFast?: boolean;
  readonly json?: boolean;
  readonly confinement?: OracleConfinement;
}

export interface OracleVerifyReport {
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly output: string;
  readonly records: readonly OracleRunRecord[];
  readonly oracleDir: string;
  readonly targetDir: string;
}

export async function inspectOracle(
  spec: Spec,
  options: OracleInspectOptions = {},
): Promise<OracleInspectReport> {
  const oracleDir = options.oracleDir ? resolve(options.oracleDir) : resolveOracleDir(spec);
  const currentSourceFingerprint = await computeSourceTreeFingerprint(spec);
  if (!existsSync(manifestFilePath(oracleDir))) {
    return {
      oracleDir,
      exists: false,
      stale: {
        oracleEdited: false,
        sourceChanged: false,
        currentOracleDigest: null,
        recordedOracleDigest: null,
        currentSourceFingerprint,
        recordedSourceFingerprint: null,
      },
      summary: null,
      manifest: null,
    };
  }
  const manifest = await readOracleManifest(oracleDir);
  const currentOracleDigest = await oracleDigest(oracleDir);
  const recordedOracleDigest = manifest.provenance?.oracleDigest ?? null;
  const recordedSourceFingerprint = manifest.provenance?.sourceFingerprint ?? null;
  return {
    oracleDir,
    exists: true,
    stale: {
      oracleEdited: recordedOracleDigest !== null && recordedOracleDigest !== currentOracleDigest,
      sourceChanged: recordedSourceFingerprint !== null && recordedSourceFingerprint !== currentSourceFingerprint,
      currentOracleDigest,
      recordedOracleDigest,
      currentSourceFingerprint,
      recordedSourceFingerprint,
    },
    summary: summarizeOracleManifest(manifest),
    manifest,
  };
}

export async function verifyOracle(
  spec: Spec,
  signal: AbortSignal,
  options: OracleVerifyOptions = {},
): Promise<OracleVerifyReport> {
  signal.throwIfAborted();
  const oracleDir = options.oracleDir ? resolve(options.oracleDir) : resolveOracleDir(spec);
  const targetDir = options.targetDir ? resolve(options.targetDir) : spec.target.path;
  const manifest = await readOracleManifest(oracleDir);
  const auto = isAutoOracle(spec.target.oracle) ? spec.target.oracle : undefined;
  const confinementOverride = options.confinement ?? auto?.confinement;
  const harnessDir = join(oracleDir, 'harness');
  const runtimeOracle: ResolvedRuntimeOracle = {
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
  const command = appendCliFlags(manifest.verify.command, {
    cases: options.cases,
    groups: options.groups,
    noFailFast: options.noFailFast,
    json: options.json,
  });
  const start = performance.now();
  const result = await runInSandbox(
    spec,
    { cwd: targetDir, sourceRoot: spec.source.path, signal },
    job => job.exec(command, undefined, { oracle: true }),
    runtimeOracle,
  );
  const durationMs = Math.round(performance.now() - start);
  const passed = !result.timedOut && !result.cancelled && !result.signal && result.exitCode === 0;
  const prefix = result.timedOut
    ? 'Timed out'
    : result.cancelled
      ? 'Cancelled'
      : result.signal
        ? `Signal ${result.signal}`
        : passed
          ? undefined
          : `Exit ${result.exitCode}`;
  return {
    passed,
    exitCode: result.exitCode,
    durationMs,
    output: trimOutput(result.stdout, result.stderr, prefix),
    records: parseOracleRunRecords(result.stdout),
    oracleDir,
    targetDir,
  };
}

export interface EnsureOracleResult {
  readonly oracleDir: string;
  readonly action: 'generated' | 'recertified' | 'reused';
  readonly status: OracleCertificationStatus;
  readonly digest: string;
  readonly manifest: OracleManifest;
  readonly summary: OracleSummarySnapshot;
  readonly guidance: readonly string[];
  readonly unbuiltGroups: readonly OracleUnbuiltGroup[];
}

export async function ensureOracle(
  spec: Spec,
  signal: AbortSignal,
  deps: OracleGeneratorDeps,
): Promise<EnsureOracleResult | null> {
  signal.throwIfAborted();
  if (!isAutoOracle(spec.target.oracle)) return null;
  const auto = spec.target.oracle;
  const oracleDir = resolveOracleDir(spec);
  const manifestPath = manifestFilePath(oracleDir);

  if (!existsSync(manifestPath)) {
    const generated = await generateOracle(spec, signal, deps, { oracleDir });
    const digestValue = generated.manifest.provenance?.oracleDigest ?? await oracleDigest(oracleDir);
    return {
      oracleDir,
      action: 'generated',
      status: generated.status,
      digest: digestValue,
      manifest: generated.manifest,
      summary: summarizeOracleManifest(generated.manifest),
      guidance: targetContractGuidance(generated.manifest),
      unbuiltGroups: generated.unbuiltGroups,
    };
  }

  let manifest = await readOracleManifest(oracleDir);
  const currentDigest = await oracleDigest(oracleDir);
  const recordedDigest = manifest.provenance?.oracleDigest ?? null;
  const certStatus = manifest.provenance?.certification.status;
  const stale = recordedDigest !== currentDigest || !certStatus || certStatus === 'failed' || certStatus === 'unverified';

  if (stale) {
    if (!auto.certifyOnStale) {
      throw new OracleGenerationError(
        'CERTIFY_FAILED',
        `Oracle at ${oracleDir} was modified or is uncertified and certifyOnStale is disabled; run "raa oracle certify" first`,
      );
    }
    const certifyFn = deps.certify ?? certifyOracle;
    const sourceFingerprint = deps.source?.fingerprint ?? await computeSourceTreeFingerprint(spec);
    let overview: SourceOverview | null = null;
    if (deps.source) {
      try {
        overview = sourceOverview.parse(JSON.parse(deps.source.overview));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    const start = performance.now();
    const report = await certifyFn(spec, signal, {
      oracleDir,
      capture: false,
      certificationMode: auto.certification,
      confinement: auto.confinement,
      sourceBuild: auto.sourceBuild ?? null,
      sourceFingerprint,
      overview,
      unbuiltGroups: manifest.provenance?.certification.unbuiltGroups ?? [],
      skipNegativeControl: false,
      writeProvenance: true,
    });
    deps.telemetry?.recordAttempt({
      kind: 'oracle-certify',
      role: null,
      workId: 'oracle-certify',
      status: report.ok ? 'passed' : 'failed',
      summary: report.ok
        ? `Re-certified ${report.provenance.certification.passedScenarios}/${report.provenance.certification.totalScenarios} scenarios`
        : report.hardIssues.map(i => i.message).join('; '),
      diagnostics: report.ok ? null : report.hardIssues.map(i => i.message).join('\n'),
      durationMs: Math.round(performance.now() - start),
    });
    if (!report.ok) {
      throw new OracleGenerationError(
        'CERTIFY_FAILED',
        `Oracle re-certification failed: ${report.hardIssues.map(i => i.message).join('; ')}`,
      );
    }
    manifest = report.manifest;
    const refreshedDigest = manifest.provenance?.oracleDigest ?? await oracleDigest(oracleDir);
    return {
      oracleDir,
      action: 'recertified',
      status: manifest.provenance?.certification.status ?? 'certified',
      digest: refreshedDigest,
      manifest,
      summary: summarizeOracleManifest(manifest),
      guidance: targetContractGuidance(manifest),
      unbuiltGroups: manifest.provenance?.certification.unbuiltGroups ?? [],
    };
  }

  return {
    oracleDir,
    action: 'reused',
    status: certStatus,
    digest: currentDigest,
    manifest,
    summary: summarizeOracleManifest(manifest),
    guidance: targetContractGuidance(manifest),
    unbuiltGroups: manifest.provenance?.certification.unbuiltGroups ?? [],
  };
}

