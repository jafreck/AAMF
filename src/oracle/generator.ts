import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, chmod, copyFile, lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  isAutoOracle,
  resolveOracleDir,
  type OracleArchetypeChoice,
  type OracleCertificationMode,
  type OracleConfinement,
  type Spec,
} from '../config.ts';
import {
  blockingFinding,
  SemanticCorrection,
  sourceOverview,
  type Accounting,
  type AgentAssignment,
  type AgentResult,
  type Dispatch,
  type InvocationDiagnostics,
  type Issue,
  type OraclePlan,
  type Role,
  type Source,
  type SourceOverview,
  type SourceRetrieval,
  type Usage,
} from '../contracts.ts';
import { indexSource, releaseSource, sourceRetrieval } from '../knowledge/index.ts';
import { errorCode, makeWritableRecursive, preservesPosixMode } from '../platform.ts';
import { certifyOracle, type CertifyReport } from './certify.ts';
import {
  manifestFilePath,
  readOracleManifest,
  summarizeOracleManifest,
  type OracleCertificationStatus,
  type OracleManifest,
  type OracleUnbuiltGroup,
} from './contract.ts';
import { probeOracleSource, type OracleSourceProbe } from './probe.ts';

export type OracleGenerationErrorCode =
  | 'SOURCE_UNRUNNABLE'
  | 'PLAN_FAILED'
  | 'SPINE_FAILED'
  | 'CERTIFY_FAILED'
  | 'REVIEW_FAILED'
  | 'MISSING_ORACLE';

export class OracleGenerationError extends Error {
  readonly code: OracleGenerationErrorCode;
  readonly detail?: string;

  constructor(code: OracleGenerationErrorCode, message: string, detail?: string) {
    super(message);
    this.name = 'OracleGenerationError';
    this.code = code;
    this.detail = detail;
  }
}

export type OracleAttemptKind = 'oracle-plan' | 'oracle-work' | 'oracle-certify' | 'oracle-review';

export interface OracleAttemptTelemetry {
  readonly kind: OracleAttemptKind;
  readonly role: Role | null;
  readonly workId: string;
  readonly model?: string | null;
  readonly promptHash?: string | null;
  readonly status: 'passed' | 'failed';
  readonly summary?: string | null;
  readonly diagnostics?: string | null;
  readonly findings?: readonly Issue[];
  readonly usage?: Usage;
  readonly durationMs: number;
}

export interface OracleTelemetry {
  recordAttempt(entry: OracleAttemptTelemetry): void;
}

export interface OracleGeneratorDeps {
  readonly dispatch: Dispatch;
  readonly probe?: typeof probeOracleSource;
  readonly certify?: typeof certifyOracle;
  readonly index?: typeof indexSource;
  readonly source?: Source;
  readonly telemetry?: OracleTelemetry;
}

export interface GenerateOracleOptions {
  readonly oracleDir?: string;
  readonly archetype?: OracleArchetypeChoice;
  readonly confinement?: OracleConfinement;
  readonly certificationMode?: OracleCertificationMode;
  readonly sourceBuild?: string | null;
  readonly sourceRun?: string | null;
  readonly guidance?: readonly string[];
  readonly review?: boolean;
  readonly maxSpineAttempts?: number;
  readonly maxGroupAttempts?: number;
  readonly maxReviewRounds?: number;
  readonly skipIndex?: boolean;
}

export interface RefineOracleOptions {
  readonly oracleDir?: string;
  readonly guidance: readonly string[];
  readonly focus?: string;
  readonly confinement?: OracleConfinement;
  readonly certificationMode?: OracleCertificationMode;
  readonly review?: boolean;
  readonly maxGroupAttempts?: number;
  readonly maxReviewRounds?: number;
  readonly skipIndex?: boolean;
}

export interface OracleGenerateReport {
  readonly oracleDir: string;
  readonly status: OracleCertificationStatus;
  readonly manifest: OracleManifest;
  readonly certify: CertifyReport;
  readonly plan?: OraclePlan;
  readonly unbuiltGroups: readonly OracleUnbuiltGroup[];
  readonly backupDir: string | null;
  readonly reviewRounds: number;
  readonly attempts: number;
}

function createStandaloneTelemetry(stateDir: string): {
  readonly telemetry: OracleTelemetry;
  flush(): Promise<void>;
} {
  const session = randomUUID();
  const logDir = join(stateDir, 'oracle-logs');
  const file = join(logDir, `${session}.jsonl`);
  const pending: string[] = [];

  return {
    telemetry: {
      recordAttempt(entry) {
        pending.push(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
      },
    },
    async flush() {
      if (!pending.length) return;
      const lines = pending.splice(0, pending.length);
      await mkdir(logDir, { recursive: true, mode: 0o700 });
      await appendFile(file, `${lines.join('\n')}\n`, { mode: 0o600 });
    },
  };
}

function mergeUsage(total: Usage, next: Usage): Usage {
  const sum = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  return {
    input: sum(total.input, next.input),
    output: sum(total.output, next.output),
    cacheRead: sum(total.cacheRead, next.cacheRead),
    cacheWrite: sum(total.cacheWrite, next.cacheWrite),
    cost: sum(total.cost, next.cost),
    coverage: next.coverage ?? total.coverage,
    observedModel: next.observedModel ?? total.observedModel,
    costSource: next.costSource ?? total.costSource,
  };
}

async function dispatchOracleJob(
  dispatch: Dispatch,
  assignment: AgentAssignment,
  env: {
    readonly cwd: string;
    readonly sourceRoot: string;
    readonly signal: AbortSignal;
    readonly retrieval?: SourceRetrieval;
    readonly validateResponse?: (response: AgentResult) => void;
  },
  telemetry: OracleTelemetry,
): Promise<AgentResult> {
  const start = performance.now();
  let lastModel: string | null = null;
  let lastPromptHash: string | null = null;
  let aggregatedUsage: Usage = {};
  let lastError: string | undefined;

  const accounting: Accounting = {
    start(model, promptHash) {
      lastModel = model;
      lastPromptHash = promptHash;
      return randomUUID();
    },
    finish(_id, usage, error, _diagnostics?: InvocationDiagnostics) {
      aggregatedUsage = mergeUsage(aggregatedUsage, usage);
      if (error) lastError = error;
    },
  };

  const kind: OracleAttemptKind = assignment.job === 'oracle-plan'
    ? 'oracle-plan'
    : assignment.job === 'oracle-review'
      ? 'oracle-review'
      : 'oracle-work';

  try {
    const result = await dispatch(assignment, env, accounting);
    telemetry.recordAttempt({
      kind,
      role: assignment.role,
      workId: assignment.workId,
      model: lastModel,
      promptHash: lastPromptHash,
      status: result.status === 'pass' ? 'passed' : 'failed',
      summary: result.summary,
      findings: result.findings,
      usage: aggregatedUsage,
      durationMs: Math.round(performance.now() - start),
    });
    return result;
  } catch (error) {
    telemetry.recordAttempt({
      kind,
      role: assignment.role,
      workId: assignment.workId,
      model: lastModel,
      promptHash: lastPromptHash,
      status: 'failed',
      diagnostics: lastError ?? (error instanceof Error ? error.message : String(error)),
      usage: aggregatedUsage,
      durationMs: Math.round(performance.now() - start),
    });
    throw error;
  }
}

function validateOraclePlan(plan: OraclePlan): OraclePlan {
  const scenarioIds = new Set<string>([plan.smokeScenario.id]);
  const groupIds = new Set<string>([plan.smokeScenario.group]);
  for (const group of plan.scenarioGroups) {
    if (groupIds.has(group.id)) {
      throw new SemanticCorrection(`Duplicate scenario group id in oracle plan: ${group.id}`, plan);
    }
    groupIds.add(group.id);
    for (const scenario of group.scenarios) {
      if (scenarioIds.has(scenario.id)) {
        throw new SemanticCorrection(`Duplicate scenario id in oracle plan: ${scenario.id}`, plan);
      }
      scenarioIds.add(scenario.id);
    }
  }
  return plan;
}

async function copyTree(src: string, dest: string, signal: AbortSignal): Promise<void> {
  await mkdir(dest, { recursive: true, mode: 0o700 });
  async function walk(fromDir: string, toDir: string): Promise<void> {
    for (const entry of await readdir(fromDir, { withFileTypes: true })) {
      signal.throwIfAborted();
      const from = join(fromDir, entry.name);
      const to = join(toDir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Refusing to copy symlink in oracle directory: ${from}`);
      }
      if (entry.isDirectory()) {
        await mkdir(to, { recursive: true, mode: 0o700 });
        await walk(from, to);
      } else if (entry.isFile()) {
        await copyFile(from, to);
        if (preservesPosixMode()) {
          const info = await stat(from);
          await chmod(to, info.mode & 0o777);
        }
      }
    }
  }
  await walk(src, dest);
}

async function replaceTree(src: string, dest: string, signal: AbortSignal): Promise<void> {
  await makeWritableRecursive(dest);
  await rm(dest, { recursive: true, force: true });
  await copyTree(src, dest, signal);
}

async function backupOracleDir(oracleDir: string, stateDir: string, signal: AbortSignal): Promise<string | null> {
  if (!existsSync(manifestFilePath(oracleDir))) return null;
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const backupDir = join(stateDir, 'oracle-backups', `${stamp}-${randomUUID().slice(0, 8)}`);
  await copyTree(oracleDir, backupDir, signal);
  return backupDir;
}

async function moveDirectory(src: string, dest: string, signal: AbortSignal): Promise<void> {
  try {
    await rename(src, dest);
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error;
    const sibling = `${dest}.stage-${randomUUID().slice(0, 8)}`;
    try {
      await copyTree(src, sibling, signal);
      await rename(sibling, dest);
      await makeWritableRecursive(src);
      await rm(src, { recursive: true, force: true });
    } catch (copyError) {
      await rm(sibling, { recursive: true, force: true });
      throw copyError;
    }
  }
}

async function promoteStagingDir(stagingDir: string, targetDir: string, signal: AbortSignal): Promise<void> {
  await mkdir(dirname(targetDir), { recursive: true });
  const existing = await lstat(targetDir).then(() => true, error => {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  });
  if (!existing) {
    await moveDirectory(stagingDir, targetDir, signal);
    return;
  }
  const previousSwap = `${targetDir}.old-${randomUUID().slice(0, 8)}`;
  await rename(targetDir, previousSwap);
  try {
    await moveDirectory(stagingDir, targetDir, signal);
  } catch (error) {
    await rename(previousSwap, targetDir);
    throw error;
  }
  await makeWritableRecursive(previousSwap);
  await rm(previousSwap, { recursive: true, force: true });
}

function formatCertifyDiagnostics(report: CertifyReport): string {
  const parts: string[] = [];
  for (const issue of report.hardIssues) {
    parts.push(`[${issue.gate}] ${issue.message}${issue.detail ? `\n${issue.detail}` : ''}`);
  }
  if (report.determinism.checked && !report.determinism.consistent) {
    parts.push(`[determinism] Capture re-verify failed; normalize only unstable fields:\n${report.determinism.diffSummary ?? ''}`);
  }
  if (report.warnings.length) {
    parts.push(`Warnings:\n${report.warnings.map(w => `- ${w}`).join('\n')}`);
  }
  if (!parts.length && report.certifyOutput) {
    parts.push(report.certifyOutput);
  }
  return parts.join('\n\n');
}

function compactProbeSummary(probe: OracleSourceProbe) {
  return {
    sourceRoot: probe.sourceRoot,
    loreAvailable: probe.loreAvailable,
    testFiles: probe.testFiles.slice(0, 80),
    fixtureFiles: probe.fixtureFiles.slice(0, 80),
    idlFiles: probe.idlFiles.slice(0, 50),
    installedTools: probe.installedTools,
    runnability: probe.runnability,
  };
}

async function resolveSourceContext(
  spec: Spec,
  signal: AbortSignal,
  deps: OracleGeneratorDeps,
  skipIndex: boolean,
): Promise<{
  readonly source: Source | null;
  readonly ownedSource: boolean;
  readonly overview: SourceOverview | null;
  readonly overviewText: string | undefined;
  readonly retrieval: SourceRetrieval | undefined;
  readonly sourceFingerprint: string | undefined;
}> {
  if (deps.source) {
    let overview: SourceOverview | null = null;
    try {
      overview = sourceOverview.parse(JSON.parse(deps.source.overview));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return {
      source: deps.source,
      ownedSource: false,
      overview,
      overviewText: deps.source.overview,
      retrieval: sourceRetrieval(deps.source),
      sourceFingerprint: deps.source.fingerprint,
    };
  }
  const lorePath = join(spec.stateDir, 'lore.db');
  if (!skipIndex && !existsSync(lorePath)) {
    const indexer = deps.index ?? indexSource;
    try {
      const indexed = await indexer(spec, signal);
      return {
        source: indexed,
        ownedSource: true,
        overview: sourceOverview.parse(JSON.parse(indexed.overview)),
        overviewText: indexed.overview,
        retrieval: sourceRetrieval(indexed),
        sourceFingerprint: indexed.fingerprint,
      };
    } catch (error) {
      process.emitWarning(
        `Proceeding without fresh Lore SCIP index for oracle generation: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return {
    source: null,
    ownedSource: false,
    overview: null,
    overviewText: undefined,
    retrieval: undefined,
    sourceFingerprint: undefined,
  };
}

async function runStage4AndStage5(params: {
  readonly spec: Spec;
  readonly signal: AbortSignal;
  readonly stagingDir: string;
  readonly sourceRoot: string;
  readonly overview: SourceOverview | null;
  readonly overviewText: string | undefined;
  readonly retrieval: SourceRetrieval | undefined;
  readonly sourceFingerprint: string;
  readonly guidance: readonly string[];
  readonly certificationMode: OracleCertificationMode;
  readonly confinement: OracleConfinement;
  readonly sourceBuild: string | null;
  readonly unbuiltGroups: readonly OracleUnbuiltGroup[];
  readonly reviewEnabled: boolean;
  readonly maxRepairAttempts: number;
  readonly maxReviewRounds: number;
  readonly certifyFn: typeof certifyOracle;
  readonly dispatch: Dispatch;
  readonly telemetry: OracleTelemetry;
  readonly incrementAttempts: () => void;
}): Promise<{ readonly certify: CertifyReport; readonly reviewRounds: number }> {
  const {
    spec,
    signal,
    stagingDir,
    sourceRoot,
    overview,
    overviewText,
    retrieval,
    sourceFingerprint,
    guidance,
    certificationMode,
    confinement,
    sourceBuild,
    unbuiltGroups,
    reviewEnabled,
    maxRepairAttempts,
    maxReviewRounds,
    certifyFn,
    dispatch,
    telemetry,
    incrementAttempts,
  } = params;

  const runFullCertify = async (): Promise<CertifyReport> => {
    const start = performance.now();
    const report = await certifyFn(spec, signal, {
      oracleDir: stagingDir,
      capture: false,
      certificationMode,
      confinement,
      sourceBuild,
      sourceFingerprint,
      overview,
      unbuiltGroups,
      skipNegativeControl: false,
      writeProvenance: true,
    });
    telemetry.recordAttempt({
      kind: 'oracle-certify',
      role: null,
      workId: 'oracle-certify',
      status: report.ok ? 'passed' : 'failed',
      summary: report.ok
        ? `Certified ${report.provenance.certification.passedScenarios}/${report.provenance.certification.totalScenarios} scenarios`
        : report.hardIssues.map(i => i.message).join('; '),
      diagnostics: report.ok ? null : formatCertifyDiagnostics(report),
      durationMs: Math.round(performance.now() - start),
    });
    return report;
  };

  let certifyReport = await runFullCertify();
  let repairRound = 0;
  while (!certifyReport.ok && repairRound < maxRepairAttempts) {
    repairRound += 1;
    incrementAttempts();
    const work = await dispatchOracleJob(
      dispatch,
      {
        role: 'worker',
        job: 'oracle-work',
        workId: 'oracle-repair',
        attempt: repairRound,
        architecture: '',
        scope: ['.'],
        guidance,
        diagnostics: formatCertifyDiagnostics(certifyReport),
        details: {
          phase: 'repair',
          hardIssues: certifyReport.hardIssues,
          warnings: certifyReport.warnings,
          stubProbe: certifyReport.stubProbe,
          determinism: certifyReport.determinism,
        },
      },
      { cwd: stagingDir, sourceRoot, signal, retrieval },
      telemetry,
    );
    if (work.status !== 'pass') {
      throw new OracleGenerationError(
        'CERTIFY_FAILED',
        `Oracle repair failed: ${work.summary || 'worker returned failed'}`,
        formatCertifyDiagnostics(certifyReport),
      );
    }
    certifyReport = await runFullCertify();
  }

  if (!certifyReport.ok) {
    throw new OracleGenerationError(
      'CERTIFY_FAILED',
      `Oracle certification failed: ${certifyReport.hardIssues.map(i => i.message).join('; ')}`,
      formatCertifyDiagnostics(certifyReport),
    );
  }

  let reviewRounds = 0;
  if (reviewEnabled && maxReviewRounds > 0) {
    let blockingFindings: Issue[] = [];
    for (let round = 1; round <= maxReviewRounds; round++) {
      reviewRounds = round;
      incrementAttempts();
      const reviewRes = await dispatchOracleJob(
        dispatch,
        {
          role: 'reviewer',
          job: 'oracle-review',
          workId: 'oracle-review',
          attempt: round,
          architecture: '',
          scope: ['.'],
          guidance,
          sourceContext: overviewText,
          details: {
            phase: 'review',
            manifestSummary: summarizeOracleManifest(certifyReport.manifest),
            targetContract: certifyReport.manifest.targetContract,
            stubProbe: certifyReport.stubProbe,
            traceability: certifyReport.traceability,
            determinism: certifyReport.determinism,
            warnings: certifyReport.warnings,
            unbuiltGroups,
          },
        },
        { cwd: stagingDir, sourceRoot, signal, retrieval },
        telemetry,
      );
      blockingFindings = reviewRes.findings.filter(blockingFinding);
      if (reviewRes.status === 'pass' && blockingFindings.length === 0) {
        return { certify: certifyReport, reviewRounds };
      }
      if (!blockingFindings.length) {
        blockingFindings = [{
          id: `review-round-${round}`,
          message: reviewRes.summary || 'Oracle review returned failed status without findings',
          paths: ['.'],
          severity: 'major',
        }];
      }
      if (round >= maxReviewRounds) {
        throw new OracleGenerationError(
          'REVIEW_FAILED',
          `Oracle review failed after ${round} round(s): ${blockingFindings.map(f => f.message).join('; ')}`,
        );
      }
      incrementAttempts();
      const fixRes = await dispatchOracleJob(
        dispatch,
        {
          role: 'worker',
          job: 'oracle-work',
          workId: 'oracle-review-repair',
          attempt: round,
          architecture: '',
          scope: ['.'],
          guidance,
          findings: blockingFindings,
          details: {
            phase: 'review-repair',
            stubProbe: certifyReport.stubProbe,
            traceability: certifyReport.traceability,
          },
        },
        { cwd: stagingDir, sourceRoot, signal, retrieval },
        telemetry,
      );
      if (fixRes.status !== 'pass') {
        throw new OracleGenerationError(
          'REVIEW_FAILED',
          `Oracle review repair failed: ${fixRes.summary || 'worker returned failed'}`,
        );
      }
      certifyReport = await runFullCertify();
      if (!certifyReport.ok) {
        throw new OracleGenerationError(
          'CERTIFY_FAILED',
          `Oracle re-certification failed after review repair: ${certifyReport.hardIssues.map(i => i.message).join('; ')}`,
          formatCertifyDiagnostics(certifyReport),
        );
      }
    }
  }

  return { certify: certifyReport, reviewRounds };
}

export async function generateOracle(
  spec: Spec,
  signal: AbortSignal,
  deps: OracleGeneratorDeps,
  options: GenerateOracleOptions = {},
): Promise<OracleGenerateReport> {
  signal.throwIfAborted();
  const auto = isAutoOracle(spec.target.oracle) ? spec.target.oracle : undefined;
  const oracleDir = options.oracleDir ? resolve(options.oracleDir) : resolveOracleDir(spec);
  const archetypePref = options.archetype ?? auto?.archetype ?? 'auto';
  const confinement = options.confinement ?? auto?.confinement ?? 'confined';
  const certificationMode = options.certificationMode ?? auto?.certification ?? 'required';
  const sourceBuild = options.sourceBuild !== undefined ? options.sourceBuild : (auto?.sourceBuild ?? null);
  const sourceRun = options.sourceRun !== undefined ? options.sourceRun : (auto?.sourceRun ?? null);
  const reviewEnabled = options.review ?? auto?.review ?? true;
  const maxSpineAttempts = options.maxSpineAttempts ?? auto?.maxSpineAttempts ?? 3;
  const maxGroupAttempts = options.maxGroupAttempts ?? auto?.maxGroupAttempts ?? 2;
  const maxReviewRounds = options.maxReviewRounds ?? auto?.maxReviewRounds ?? 2;
  const guidance = [...spec.guidance, ...(auto?.guidance ?? []), ...(options.guidance ?? [])];

  const probeFn = deps.probe ?? probeOracleSource;
  const certifyFn = deps.certify ?? certifyOracle;
  const standalone = deps.telemetry ? null : createStandaloneTelemetry(spec.stateDir);
  const telemetry = deps.telemetry ?? standalone!.telemetry;

  const sourceCtx = await resolveSourceContext(spec, signal, deps, Boolean(options.skipIndex));
  const stagingRoot = join(spec.stateDir, `oracle-staging-${randomUUID()}`);
  const stagingDir = join(stagingRoot, 'oracle');
  const snapshotDir = join(stagingRoot, 'snapshot');
  let attempts = 0;
  const incrementAttempts = () => { attempts += 1; };

  try {
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    const probe = await probeFn(spec, signal, {
      overview: sourceCtx.overview,
      sourceFingerprint: sourceCtx.sourceFingerprint,
      sourceBuild,
      sourceRun,
      confinement,
      checkBuild: Boolean(sourceBuild),
    });

    if (probe.runnability.status !== 'ok' && certificationMode === 'required') {
      throw new OracleGenerationError(
        'SOURCE_UNRUNNABLE',
        `Source is not runnable (${probe.runnability.status}): ${probe.runnability.detail}${probe.runnability.remediation ? ` — ${probe.runnability.remediation}` : ''}`,
        probe.runnability.detail,
      );
    }

    const overview = probe.overview ?? sourceCtx.overview;
    const overviewText = sourceCtx.overviewText ?? (overview ? JSON.stringify(overview) : undefined);

    let plan: OraclePlan | undefined;
    let planError: string | undefined;
    const maxPlanAttempts = Math.max(2, maxSpineAttempts);
    for (let attempt = 1; attempt <= maxPlanAttempts; attempt++) {
      signal.throwIfAborted();
      incrementAttempts();
      const planRes = await dispatchOracleJob(
        deps.dispatch,
        {
          role: 'planner',
          job: 'oracle-plan',
          workId: 'oracle-plan',
          attempt,
          architecture: '',
          scope: [],
          guidance,
          sourceContext: overviewText,
          previousError: planError,
          details: {
            archetypePreference: archetypePref,
            confinement,
            certificationMode,
            sourceBuild,
            sourceRun,
            probe: compactProbeSummary(probe),
            entryPoints: spec.source.entryPoints,
            sourceLanguages: spec.source.languages,
            targetLanguage: spec.target.language,
          },
        },
        {
          cwd: stagingDir,
          sourceRoot: probe.sourceRoot,
          signal,
          retrieval: sourceCtx.retrieval,
          validateResponse: response => {
            if (response.status === 'pass' && response.oraclePlan) {
              validateOraclePlan(response.oraclePlan);
            }
          },
        },
        telemetry,
      );
      if (planRes.status === 'pass' && planRes.oraclePlan) {
        plan = validateOraclePlan(planRes.oraclePlan);
        break;
      }
      planError = planRes.summary || 'Planner failed to return an oraclePlan';
    }
    if (!plan) {
      throw new OracleGenerationError('PLAN_FAILED', `Oracle planning failed: ${planError ?? 'unknown error'}`);
    }

    const effectiveSourceBuild = sourceBuild ?? plan.sourceBuild ?? null;
    const effectiveConfinement = confinement === 'none' ? 'none' : plan.confinement;

    let spineCertified = false;
    let spineDiagnostics: string | undefined;
    for (let attempt = 1; attempt <= maxSpineAttempts; attempt++) {
      signal.throwIfAborted();
      incrementAttempts();
      const spineWork = await dispatchOracleJob(
        deps.dispatch,
        {
          role: 'worker',
          job: 'oracle-work',
          workId: 'oracle-spine',
          attempt,
          architecture: '',
          scope: ['.'],
          guidance,
          diagnostics: spineDiagnostics,
          details: {
            phase: 'spine',
            plan,
            probe: compactProbeSummary(probe),
            captureDirEnv: 'RAA_ORACLE_CAPTURE_DIR',
          },
        },
        { cwd: stagingDir, sourceRoot: probe.sourceRoot, signal, retrieval: sourceCtx.retrieval },
        telemetry,
      );
      if (spineWork.status !== 'pass') {
        spineDiagnostics = spineWork.summary || 'Spine worker returned failed status';
        continue;
      }
      let smokeReport: CertifyReport;
      try {
        smokeReport = await certifyFn(spec, signal, {
          oracleDir: stagingDir,
          groups: [plan.smokeScenario.group],
          capture: true,
          certificationMode,
          confinement: effectiveConfinement,
          sourceBuild: effectiveSourceBuild,
          sourceFingerprint: probe.sourceFingerprint,
          overview,
          skipNegativeControl: true,
          writeProvenance: false,
        });
      } catch (error) {
        spineDiagnostics = error instanceof Error ? error.message : String(error);
        continue;
      }
      if (smokeReport.ok && (!smokeReport.determinism.checked || smokeReport.determinism.consistent)) {
        spineCertified = true;
        break;
      }
      spineDiagnostics = formatCertifyDiagnostics(smokeReport);
    }

    if (!spineCertified) {
      throw new OracleGenerationError(
        'SPINE_FAILED',
        `Smoke spine failed certification after ${maxSpineAttempts} attempt(s)`,
        spineDiagnostics,
      );
    }

    await replaceTree(stagingDir, snapshotDir, signal);
    const builtGroups: string[] = [plan.smokeScenario.group];
    const unbuiltGroups: OracleUnbuiltGroup[] = [];

    for (const group of plan.scenarioGroups) {
      let groupCertified = false;
      let groupDiagnostics: string | undefined;
      for (let attempt = 1; attempt <= maxGroupAttempts; attempt++) {
        signal.throwIfAborted();
        incrementAttempts();
        const groupWork = await dispatchOracleJob(
          deps.dispatch,
          {
            role: 'worker',
            job: 'oracle-work',
            workId: `oracle-group:${group.id}`,
            attempt,
            architecture: '',
            scope: ['.'],
            guidance,
            diagnostics: groupDiagnostics,
            details: {
              phase: 'group',
              group,
              builtGroups,
              plan,
              probe: compactProbeSummary(probe),
              captureDirEnv: 'RAA_ORACLE_CAPTURE_DIR',
            },
          },
          { cwd: stagingDir, sourceRoot: probe.sourceRoot, signal, retrieval: sourceCtx.retrieval },
          telemetry,
        );
        if (groupWork.status !== 'pass') {
          groupDiagnostics = groupWork.summary || `Group ${group.id} worker returned failed status`;
          continue;
        }
        let groupReport: CertifyReport;
        try {
          groupReport = await certifyFn(spec, signal, {
            oracleDir: stagingDir,
            groups: [group.id],
            capture: true,
            certificationMode,
            confinement: effectiveConfinement,
            sourceBuild: effectiveSourceBuild,
            sourceFingerprint: probe.sourceFingerprint,
            overview,
            skipNegativeControl: true,
            writeProvenance: false,
          });
        } catch (error) {
          groupDiagnostics = error instanceof Error ? error.message : String(error);
          continue;
        }
        if (groupReport.ok && (!groupReport.determinism.checked || groupReport.determinism.consistent)) {
          groupCertified = true;
          break;
        }
        groupDiagnostics = formatCertifyDiagnostics(groupReport);
      }

      if (groupCertified) {
        builtGroups.push(group.id);
        await replaceTree(stagingDir, snapshotDir, signal);
      } else {
        await replaceTree(snapshotDir, stagingDir, signal);
        unbuiltGroups.push({
          id: group.id,
          reason: (groupDiagnostics ?? 'Exhausted group attempt budget').slice(0, 500),
        });
      }
    }

    const { certify, reviewRounds } = await runStage4AndStage5({
      spec,
      signal,
      stagingDir,
      sourceRoot: probe.sourceRoot,
      overview,
      overviewText,
      retrieval: sourceCtx.retrieval,
      sourceFingerprint: probe.sourceFingerprint,
      guidance,
      certificationMode,
      confinement: effectiveConfinement,
      sourceBuild: effectiveSourceBuild,
      unbuiltGroups,
      reviewEnabled,
      maxRepairAttempts: maxGroupAttempts,
      maxReviewRounds,
      certifyFn,
      dispatch: deps.dispatch,
      telemetry,
      incrementAttempts,
    });

    const backupDir = await backupOracleDir(oracleDir, spec.stateDir, signal);
    await promoteStagingDir(stagingDir, oracleDir, signal);
    const finalManifest = await readOracleManifest(oracleDir);

    return {
      oracleDir,
      status: finalManifest.provenance?.certification.status ?? certify.provenance.certification.status,
      manifest: finalManifest,
      certify: { ...certify, oracleDir, manifest: finalManifest },
      plan,
      unbuiltGroups,
      backupDir,
      reviewRounds,
      attempts,
    };
  } finally {
    await standalone?.flush();
    if (sourceCtx.ownedSource && sourceCtx.source) {
      await releaseSource(sourceCtx.source);
    }
    await makeWritableRecursive(stagingRoot);
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

export async function refineOracle(
  spec: Spec,
  signal: AbortSignal,
  deps: OracleGeneratorDeps,
  options: RefineOracleOptions,
): Promise<OracleGenerateReport> {
  signal.throwIfAborted();
  const auto = isAutoOracle(spec.target.oracle) ? spec.target.oracle : undefined;
  const oracleDir = options.oracleDir ? resolve(options.oracleDir) : resolveOracleDir(spec);
  if (!existsSync(manifestFilePath(oracleDir))) {
    throw new OracleGenerationError(
      'MISSING_ORACLE',
      `No existing oracle manifest found at ${manifestFilePath(oracleDir)}; run "raa oracle generate" first`,
    );
  }
  const existingManifest = await readOracleManifest(oracleDir);
  const confinement = options.confinement ?? auto?.confinement ?? existingManifest.certify.confinement;
  const certificationMode = options.certificationMode ?? auto?.certification ?? 'required';
  const sourceBuild = auto?.sourceBuild ?? existingManifest.certify.sourceBuild ?? null;
  const reviewEnabled = options.review ?? auto?.review ?? true;
  const maxGroupAttempts = options.maxGroupAttempts ?? auto?.maxGroupAttempts ?? 2;
  const maxReviewRounds = options.maxReviewRounds ?? auto?.maxReviewRounds ?? 2;
  const guidance = [...spec.guidance, ...(auto?.guidance ?? []), ...options.guidance];

  const probeFn = deps.probe ?? probeOracleSource;
  const certifyFn = deps.certify ?? certifyOracle;
  const standalone = deps.telemetry ? null : createStandaloneTelemetry(spec.stateDir);
  const telemetry = deps.telemetry ?? standalone!.telemetry;

  const sourceCtx = await resolveSourceContext(spec, signal, deps, Boolean(options.skipIndex));
  const stagingRoot = join(spec.stateDir, `oracle-staging-${randomUUID()}`);
  const stagingDir = join(stagingRoot, 'oracle');
  let attempts = 0;
  const incrementAttempts = () => { attempts += 1; };

  try {
    await copyTree(oracleDir, stagingDir, signal);
    const probe = await probeFn(spec, signal, {
      overview: sourceCtx.overview,
      sourceFingerprint: sourceCtx.sourceFingerprint,
      sourceBuild,
      confinement,
      checkBuild: false,
    });
    const overview = probe.overview ?? sourceCtx.overview;
    const overviewText = sourceCtx.overviewText ?? (overview ? JSON.stringify(overview) : undefined);

    incrementAttempts();
    const refineWork = await dispatchOracleJob(
      deps.dispatch,
      {
        role: 'worker',
        job: 'oracle-work',
        workId: options.focus ? `oracle-refine:${options.focus}` : 'oracle-refine',
        attempt: 1,
        architecture: '',
        scope: ['.'],
        guidance,
        sourceContext: overviewText,
        details: {
          phase: 'refine',
          refineGuidance: options.guidance,
          focus: options.focus ?? null,
          existingSummary: summarizeOracleManifest(existingManifest),
          preserveUntouchedEdits: true,
        },
      },
      { cwd: stagingDir, sourceRoot: probe.sourceRoot, signal, retrieval: sourceCtx.retrieval },
      telemetry,
    );
    if (refineWork.status !== 'pass') {
      throw new OracleGenerationError(
        'CERTIFY_FAILED',
        `Oracle refine worker failed: ${refineWork.summary || 'worker returned failed status'}`,
      );
    }

    const { certify, reviewRounds } = await runStage4AndStage5({
      spec,
      signal,
      stagingDir,
      sourceRoot: probe.sourceRoot,
      overview,
      overviewText,
      retrieval: sourceCtx.retrieval,
      sourceFingerprint: probe.sourceFingerprint,
      guidance,
      certificationMode,
      confinement,
      sourceBuild,
      unbuiltGroups: [],
      reviewEnabled,
      maxRepairAttempts: maxGroupAttempts,
      maxReviewRounds,
      certifyFn,
      dispatch: deps.dispatch,
      telemetry,
      incrementAttempts,
    });

    const backupDir = await backupOracleDir(oracleDir, spec.stateDir, signal);
    await promoteStagingDir(stagingDir, oracleDir, signal);
    const finalManifest = await readOracleManifest(oracleDir);

    return {
      oracleDir,
      status: finalManifest.provenance?.certification.status ?? certify.provenance.certification.status,
      manifest: finalManifest,
      certify: { ...certify, oracleDir, manifest: finalManifest },
      unbuiltGroups: [],
      backupDir,
      reviewRounds,
      attempts,
    };
  } finally {
    await standalone?.flush();
    if (sourceCtx.ownedSource && sourceCtx.source) {
      await releaseSource(sourceCtx.source);
    }
    await makeWritableRecursive(stagingRoot);
    await rm(stagingRoot, { recursive: true, force: true });
  }
}
