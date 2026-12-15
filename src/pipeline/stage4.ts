/**
 * Stage 4: Finalize & Certify (`safe/verified` → `safe/final`).
 *
 * Runs cold-cache full workspace build + strict lint + full test suite under
 * `offline-verify`, whole-repo oracle verification (or integrity-checked
 * synthesized oracle), bounded `resolver` recovery re-running ALL affected
 * gates, Obligation Ledger closure & cross-unit `auditor` (`safe/verified`),
 * then cross-unit `e2e-tester`, `doc-writer`, and optional `refactorer` — each
 * re-verifying build + tests + oracle on the exact final tree (`safe/final`) —
 * and emits final `AssuranceLevel` + `ReportGenerator` reports.
 *
 * @module pipeline/stage4
 */

import { createHash, randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { ReportGenerator } from '../observability/report.js';
import { countStage4VerifiedRounds } from '../observability/stage4-progress.js';
import type {
  GateResult,
  ObligationRecord,
  Stage4FindingRecord,
  UnitCertificate,
} from '../spec/contracts.js';
import { resolveSourceAssetRole } from '../spec/schema.js';
import { ensureDir } from '../util/fs.js';
import {
  GateRunner,
  buildDiagnosticPack,
  computeFindingId,
  explainAssuranceLevel,
  findMatchingObligationWaiver,
  normalizeDiagnosticMessage,
  validateSynthesizedOracle,
  type BoundGateStep,
} from '../verification/index.js';
import {
  createStage4CrossUnitAuditState,
  runShardedCrossUnitAudit,
  snapshotStage4CrossUnitAuditState,
  type Stage4CrossUnitAuditState,
} from './stage4-audit.js';
import {
  applyStage4DispositionsToQueue,
  formatExhaustedStage4FindingsError,
  formatOwnershipHandoffPromptSection,
  formatStage4EscalationPromptSection,
  reconcileStage4FindingQueue,
  type Stage4AttemptedBatch,
} from './stage4-queue.js';
import {
  areDeterministicGatesPassing,
  buildStage4DeterministicGateSteps,
  buildStage4FailureManifestJson,
  extractGateRawStreams,
  formatStage4FailureSummaryMarkdown,
  isPureTimeoutOracleFailure,
  normalizeStage4DiagnosticText,
  partitionStage4FailureClusters,
  runStage4ParallelWave,
  validateStage4ResolverDispositions,
} from './stage4-waves.js';
import {
  buildStage4WorkspaceUnitPrefix,
  materializeDeclaredAssets,
  parseStopBoundary,
  runWithSpan,
  type PipelineContext,
  type Stage4Output,
} from './types.js';

export { normalizeStage4DiagnosticText } from './stage4-waves.js';

function resolveStage4CacheKey(ctx: PipelineContext): string {
  return ctx.cacheKey ?? 'stage4-verify';
}

const MAX_INLINE_AUDIT_DEBT_ITEMS = 25;
const MAX_INLINE_AUDIT_DEBT_CHARS = 4_000;

export interface Stage4FailureSignature {
  readonly failedGateCount: number;
  readonly totalUniqueFindings: number;
  readonly signature: string;
}

/**
 * Compute a deterministic fingerprint of Stage 4 verification failures across
 * rounds so the convergence loop can distinguish genuine incremental progress
 * from stalls.
 */
export function computeStage4FailureSignature(
  results: readonly GateResult[],
): Stage4FailureSignature {
  const failed = results.filter((r) => !r.passed);
  const uniqueFindings = new Set<string>();
  const gateParts = failed
    .map((r) => {
      const rawStreams = extractGateRawStreams(r)
        .map(
          (s) =>
            `${s.label}\0${normalizeStage4DiagnosticText(s.stderr)}\0${normalizeStage4DiagnosticText(s.stdout)}`,
        )
        .join('\0');
      const normalizedFindings = r.findings
        .map((f) => `${f.category}:${f.id}:${normalizeStage4DiagnosticText(f.message)}`)
        .sort();
      if (normalizedFindings.length === 0) {
        uniqueFindings.add(`${r.gateName}:<no-findings>`);
      } else {
        for (const item of normalizedFindings) uniqueFindings.add(`${r.gateName}:${item}`);
      }
      const outputHash = createHash('sha256')
        .update(`${normalizedFindings.join('\n')}\0${rawStreams}`)
        .digest('hex')
        .slice(0, 12);
      return `${r.gateName}#${r.findings.length}#${outputHash}`;
    })
    .sort();
  const signature = createHash('sha256').update(gateParts.join('\n')).digest('hex').slice(0, 16);
  return {
    failedGateCount: failed.length,
    totalUniqueFindings: uniqueFindings.size,
    signature,
  };
}

function formatFullStage4Diagnostics(results: readonly GateResult[]): string {
  const failed = results.filter((r) => !r.passed);
  const sections: string[] = [];
  for (const gate of failed) {
    const lines: string[] = [
      `=== Gate: ${gate.gateName} (tier ${gate.tier}, ${gate.findings.length} finding(s)) ===`,
    ];
    if (gate.findings.length > 0) {
      lines.push('--- Findings ---');
      for (const f of gate.findings) {
        const loc = f.filePath
          ? f.line !== undefined
            ? ` (${f.filePath}:${f.line})`
            : ` (${f.filePath})`
          : '';
        lines.push(
          `[${f.severity.toUpperCase()}/${f.category}] ${f.id}${loc}: ${stripVTControlCharacters(f.message)}`,
        );
        if (f.suggestedFix) {
          lines.push(`  Suggested fix: ${stripVTControlCharacters(f.suggestedFix)}`);
        }
      }
    }
    for (const stream of extractGateRawStreams(gate)) {
      if (stream.stderr) {
        lines.push(`--- ${stream.label} stderr ---`, stream.stderr);
      }
      if (stream.stdout) {
        lines.push(`--- ${stream.label} stdout ---`, stream.stdout);
      }
    }
    sections.push(lines.join('\n'));
  }
  return `${sections.join('\n\n')}\n`;
}

function formatOpenAuditDebtSummary(
  obligations: readonly ObligationRecord[],
  fullDebtPath: string,
): { readonly inline: string; readonly full: string; readonly truncated: boolean } {
  const byUnit = new Map<string, ObligationRecord[]>();
  for (const ob of obligations) {
    const key = ob.unitId ?? 'workspace';
    const list = byUnit.get(key);
    if (list) list.push(ob);
    else byUnit.set(key, [ob]);
  }
  const unitKeys = [...byUnit.keys()].sort((a, b) => a.localeCompare(b));
  const fullLines: string[] = [];
  const inlineLines: string[] = [];
  let inlineItems = 0;
  let inlineChars = 0;
  let truncated = false;

  for (const unitKey of unitKeys) {
    const items = byUnit.get(unitKey)!.sort((a, b) => a.id.localeCompare(b.id));
    const header = `#### Unit \`${unitKey}\` (${items.length} open)`;
    fullLines.push(header);
    let headerAdded = false;
    for (const ob of items) {
      const line = `- \`${ob.id}\`: ${ob.subject}`;
      fullLines.push(line);
      if (!truncated) {
        const nextChars = inlineChars + line.length + (headerAdded ? 1 : header.length + 2);
        if (inlineItems < MAX_INLINE_AUDIT_DEBT_ITEMS && nextChars <= MAX_INLINE_AUDIT_DEBT_CHARS) {
          if (!headerAdded) {
            inlineLines.push(header);
            headerAdded = true;
          }
          inlineLines.push(line);
          inlineItems += 1;
          inlineChars = nextChars;
        } else {
          truncated = true;
        }
      }
    }
  }

  if (truncated) {
    const remaining = obligations.length - inlineItems;
    inlineLines.push(
      `... (${remaining} additional open audit-debt obligation(s) omitted; inspect the full list at \`${fullDebtPath}\`)`,
    );
  }

  return {
    inline: inlineLines.join('\n'),
    full: `${fullLines.join('\n')}\n`,
    truncated,
  };
}

interface FullVerifyOutcome {
  readonly passed: boolean;
  readonly results: readonly GateResult[];
  readonly operatorOraclePassed: boolean;
  readonly synthesizedOracleVerified: boolean;
}

function recordStage4Gates(
  ctx: PipelineContext,
  generation: number,
  scopeId: string,
  results: readonly GateResult[],
): void {
  for (const r of results) {
    ctx.ledger.recordGateResult(generation, {
      id: `stage4:${scopeId}:${r.gateName}:${randomUUID().slice(0, 8)}`,
      scopeKind: 'stage',
      scopeId,
      gateName: r.gateName,
      treeOid: r.treeOid,
      passed: r.passed,
      findings: r.findings,
      evidence: r.evidence,
      deferred: r.deferred,
      deferralReason: r.deferralReason,
      durationMs: r.durationMs,
      sessionId: ctx.sessionId,
    });
  }
  ctx.progress.notify();
}

/**
 * Execute ALL workspace verification gates (build, strict lint, full tests,
 * and oracle) under `offline-verify` confinement.
 *
 * When `options.warmCache` is true and the target language pack defines a
 * `cacheSeed`, acquires a CoW-warmed worktree and promotes updated build
 * artifacts back to the Stage 4 seed after a passing build. Cold passes
 * explicitly omit `cacheSeed`/`cacheKey` for clean certification.
 */
async function runFullVerification(
  ctx: PipelineContext,
  commitOid: string,
  treeOid: string,
  scopeLabel: string,
  options?: { readonly warmCache?: boolean; readonly parentSpanId?: string },
): Promise<FullVerifyOutcome> {
  const warmCache = options?.warmCache === true && ctx.languagePack.cacheSeed !== undefined;
  return runWithSpan(
    ctx,
    {
      stage: 4,
      kind: 'stage4-verify',
      ...(options?.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
      label: `${warmCache ? 'Warm' : 'Cold'} full verification (${scopeLabel})`,
      meta: { scopeLabel, warmCache },
    },
    () => runFullVerificationImpl(ctx, commitOid, treeOid, scopeLabel, warmCache),
  );
}

async function runFullVerificationImpl(
  ctx: PipelineContext,
  commitOid: string,
  treeOid: string,
  scopeLabel: string,
  warmCache: boolean,
): Promise<FullVerifyOutcome> {
  const stage4CacheKey = resolveStage4CacheKey(ctx);
  const lease = await ctx.worktreePool.acquire(commitOid, {
    leaseId: `stage4-${scopeLabel}-${warmCache ? 'warm' : 'cold'}-${randomUUID().slice(0, 8)}`,
    ...(warmCache
      ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: stage4CacheKey }
      : {}),
  });

  try {
    const writableRoots = [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])];
    const gateEnv = warmCache && Object.keys(lease.env).length > 0 ? lease.env : undefined;
    const steps: BoundGateStep[] = buildStage4DeterministicGateSteps(
      ctx,
      lease,
      treeOid,
      scopeLabel,
      gateEnv,
    );

    const hasOperatorOracle = Boolean(
      ctx.spec.oracle.verifyCommand
      || ctx.spec.oracle.differentialCommand
      || ctx.spec.oracle.policyCommand,
    );
    let operatorOraclePassed = false;
    let synthesizedOracleVerified = false;

    if (hasOperatorOracle) {
      const baselineDir = ctx.oracleBaselineDir ?? join(ctx.stateDir, 'oracle-baseline');
      const oracleTimeoutMs = ctx.spec.oracle.timeoutMs ?? ctx.spec.verification.commandTimeoutMs;
      steps.push({
        name: `${scopeLabel}-oracle`,
        tier: 3,
        gateKind: 'oracle',
        run: async () => {
          const runOracle = () =>
            ctx.oracleRunner.verifyTarget(lease.path, baselineDir, {
              treeOid,
              mode: 'full',
              sourceRoot: ctx.spec.source.path,
              requireBaselineManifest: ctx.hasCapturedBaseline ?? false,
              ...(gateEnv ? { env: gateEnv } : {}),
              ...(lease.cacheDir ? { writableRoots } : {}),
              signal: ctx.signal,
            });
          const first = await runOracle();
          if (
            !first.passed
            && !ctx.signal?.aborted
            && isPureTimeoutOracleFailure(first)
            && first.durationMs < oracleTimeoutMs * 0.5
          ) {
            ctx.logger.warn(
              `Stage 4 oracle (${scopeLabel}) failed solely due to wall-clock timeout(s); retrying once to rule out transient host contention`,
            );
            const retried = await runOracle();
            return {
              ...retried,
              evidence: {
                ...(retried.evidence ?? {}),
                timeoutRetried: true,
              },
            };
          }
          return first;
        },
      });
    } else if (ctx.spec.oracle.synthesize && ctx.synthesizedOracleConfig && ctx.oracleBaselineDir) {
      const synCfg = ctx.synthesizedOracleConfig;
      const baselineDir = ctx.oracleBaselineDir;
      steps.push({
        name: `${scopeLabel}-synthesized-oracle`,
        tier: 3,
        gateKind: 'oracle',
        run: async (): Promise<GateResult> => {
          const start = Date.now();
          const val = await validateSynthesizedOracle({
            sandbox: ctx.sandbox,
            sourceRoot: ctx.spec.source.path,
            baselineDir,
            agentWritableRoots: [ctx.worktreePool.runWorktreesDir],
            verifyCommand: synCfg.verifyCommand,
            mutatedTargetDir: synCfg.mutatedTargetDir,
            sourceCommitOid: synCfg.sourceCommitOid,
            capturedFromCommitOid: synCfg.capturedFromCommitOid,
            signal: ctx.signal,
          });
          if (!val.valid) {
            return {
              gateName: `${scopeLabel}-synthesized-oracle`,
              tier: 3,
              passed: false,
              treeOid,
              durationMs: Date.now() - start,
              findings: val.reasons.map((msg, i) => ({
                id: `synthesized-oracle:${i}`,
                severity: 'critical' as const,
                category: 'synthesized-oracle-invalid',
                message: msg,
              })),
              evidence: { gateKind: 'oracle', oracleSource: 'synthesized', valid: false },
            };
          }
          const runRes = await ctx.sandbox.exec({
            command: synCfg.verifyCommand,
            shell: true,
            cwd: lease.path,
            profile: 'offline-verify',
            writableRoots,
            readableRoots: [baselineDir, lease.path, ctx.spec.source.path],
            env: {
              ...(gateEnv ?? {}),
              AAMF_SOURCE_PATH: ctx.spec.source.path,
              AAMF_TARGET_PATH: lease.path,
              AAMF_ORACLE_DIR: baselineDir,
            },
            timeoutMs: ctx.spec.verification.commandTimeoutMs,
            signal: ctx.signal,
          });
          const passed = runRes.exitCode === 0 && !runRes.timedOut && !runRes.cancelled;
          return {
            gateName: `${scopeLabel}-synthesized-oracle`,
            tier: 3,
            passed,
            treeOid,
            durationMs: Date.now() - start,
            findings: passed
              ? []
              : [
                  {
                    id: 'synthesized-oracle:exec-failed',
                    severity: 'critical',
                    category: 'oracle-failure',
                    message: `Synthesized oracle failed (exit ${runRes.exitCode})`,
                  },
                ],
            evidence: {
              gateKind: 'oracle',
              oracleSource: 'synthesized',
              valid: true,
              exitCode: runRes.exitCode,
              stdout: runRes.stdout,
              stderr: runRes.stderr,
            },
          };
        },
      });
    }

    const runner = new GateRunner({
      failFast: false,
      waivers: ctx.spec.policy.waivers,
    });
    const summary = await runner.runAll(treeOid, steps);
    recordStage4Gates(ctx, ctx.getGeneration(), scopeLabel, summary.results);

    if (warmCache && lease.cacheDir && ctx.languagePack.cacheSeed) {
      const buildGate = summary.results.find((r) => r.evidence?.['gateKind'] === 'build');
      if (!buildGate || buildGate.passed) {
        await ctx.worktreePool
          .promoteSeed(lease.cacheDir, stage4CacheKey, ctx.languagePack.cacheSeed)
          .catch(() => undefined);
      }
    }

    if (summary.passed) {
      if (hasOperatorOracle) {
        operatorOraclePassed = summary.results.some(
          (r) => r.passed && r.evidence?.['gateKind'] === 'oracle' && r.evidence?.['oracleSource'] !== 'synthesized',
        );
      } else if (ctx.spec.oracle.synthesize && ctx.synthesizedOracleConfig) {
        synthesizedOracleVerified = summary.results.some(
          (r) => r.passed && r.evidence?.['gateKind'] === 'oracle' && r.evidence?.['oracleSource'] === 'synthesized',
        );
      }
    }

    return {
      passed: summary.passed,
      results: summary.results,
      operatorOraclePassed,
      synthesizedOracleVerified,
    };
  } finally {
    await lease.release();
  }
}

async function runCrossUnitAudit(
  ctx: PipelineContext,
  commitOid: string,
  treeOid: string,
  scopeLabel: string,
  options: {
    readonly auditState: Stage4CrossUnitAuditState;
    readonly operatorOraclePassed: boolean;
    readonly parentSpanId?: string;
    readonly attempt?: number;
    readonly disputedFindings?: readonly Stage4FindingRecord[];
    readonly disputeOnlyReaudit?: boolean;
  },
): Promise<GateResult> {
  const attempt = options.attempt ?? 1;
  return runWithSpan(
    ctx,
    {
      stage: 4,
      kind: 'stage4-audit',
      ...(options.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
      label: `Cross-unit audit (${scopeLabel})`,
      meta: {
        scopeLabel,
        attempt,
        shardCount: options.auditState.shards.length,
        freezeAfterSweeps: options.auditState.freezeAfterSweeps,
        ...(options.disputedFindings && options.disputedFindings.length > 0
          ? { disputedCount: options.disputedFindings.length }
          : {}),
      },
    },
    async (auditSpanId) => {
      const result = await runShardedCrossUnitAudit({
        ctx,
        commitOid,
        treeOid,
        scopeLabel,
        auditState: options.auditState,
        operatorOraclePassed: options.operatorOraclePassed,
        attempt,
        ...(auditSpanId ? { auditSpanId } : {}),
        ...(options.disputedFindings && options.disputedFindings.length > 0
          ? { disputedFindings: options.disputedFindings }
          : {}),
        ...(options.disputeOnlyReaudit ? { disputeOnlyReaudit: true } : {}),
      });
      const generation = ctx.getGeneration();
      recordStage4Gates(ctx, generation, scopeLabel, [result]);
      ctx.ledger.saveStage4AuditShards(
        generation,
        snapshotStage4CrossUnitAuditState(scopeLabel, options.auditState),
      );
      return result;
    },
  );
}

function settleRemainingObligations(
  ctx: PipelineContext,
  verifiedTreeOid: string,
  operatorOraclePassed: boolean,
): void {
  const generation = ctx.getGeneration();
  const profileByName = new Map(ctx.spec.source.buildProfiles.map((p) => [p.name, p]));

  for (const ob of ctx.obligationLedger.list({ status: 'open' })) {
    if (ob.kind === 'audit-debt') {
      if (operatorOraclePassed) {
        const updated = ctx.obligationLedger.discharge(
          ob.id,
          verifiedTreeOid,
          'Discharged empirically by passing Stage 4 differential/golden oracle',
        );
        ctx.ledger.upsertObligation(generation, updated);
        continue;
      }
      // Attempt explicit operator waiver matching spec.policy.waivers
      const matchingWaiver = findMatchingObligationWaiver(ctx.spec.policy.waivers, ob);
      if (matchingWaiver) {
        const updated = ctx.obligationLedger.waive(ob.id, matchingWaiver);
        ctx.ledger.upsertObligation(generation, updated);
      }
      continue;
    }

    if (ob.kind === 'build-profile') {
      const profile = profileByName.get(ob.subject);
      if (profile?.platform && profile.platform !== process.platform) {
        const updated = ctx.obligationLedger.markUnverified(
          ob.id,
          `Build profile "${ob.subject}" targets platform "${profile.platform}", unavailable on host "${process.platform}"`,
        );
        ctx.ledger.upsertObligation(generation, updated);
        continue;
      }
      const updated = ctx.obligationLedger.discharge(
        ob.id,
        verifiedTreeOid,
        `Verified on host platform "${process.platform}"`,
      );
      ctx.ledger.upsertObligation(generation, updated);
      continue;
    }

    if (ob.kind === 'entry-point' || ob.kind === 'non-code-asset' || ob.kind === 'boundary-contract') {
      const updated = ctx.obligationLedger.discharge(
        ob.id,
        verifiedTreeOid,
        `Verified during Stage 4 full verification`,
      );
      ctx.ledger.upsertObligation(generation, updated);
    }
  }
}

interface Stage4ConvergenceOptions {
  readonly ctx: PipelineContext;
  readonly scopeLabel: string;
  readonly initialCommit: string;
  readonly initialTree: string;
  readonly maxAttempts: number;
  readonly priorRounds?: number;
  readonly parentSpanId?: string;
  readonly emitRoundSpans?: boolean;
  readonly includeCrossUnitAudit: boolean;
  readonly initialVerifyOutcome?: FullVerifyOutcome;
  readonly initialVerifiedTree?: string;
  readonly verifyFailurePrefix: string;
  readonly auditFailurePrefix: string;
  readonly stallPrefix: string;
  readonly repairSubjectPrefix: string;
  readonly includeOpenAuditDebt?: boolean;
}

interface Stage4ConvergenceResult {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly verifyOutcome: FullVerifyOutcome;
  readonly auditResult?: GateResult;
}

/**
 * Standard Stage 4 bounded verification + cross-unit audit + resolver
 * convergence loop (cold round 1 -> warm incremental rounds 2..N + mandatory
 * cold certification -> cross-unit audit -> parallel wave or serial resolver).
 */
async function runStage4ConvergenceLoop(
  options: Stage4ConvergenceOptions,
): Promise<Stage4ConvergenceResult> {
  const {
    ctx,
    scopeLabel,
    maxAttempts,
    parentSpanId,
    emitRoundSpans = false,
    includeCrossUnitAudit,
    verifyFailurePrefix,
    auditFailurePrefix,
    stallPrefix,
    repairSubjectPrefix,
    includeOpenAuditDebt = false,
  } = options;

  const priorRounds = options.priorRounds ?? 0;
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const stage4DiagRoot = join(ctx.stateDir, 'stage4-diagnostics', randomUUID().slice(0, 8));
  const stage4CacheKey = resolveStage4CacheKey(ctx);
  const maxAuditConvergenceRounds = ctx.spec.verification.stage4MaxAuditConvergenceRounds;
  const maxAttemptsPerFinding = ctx.spec.verification.stage4MaxAttemptsPerFinding;
  const maxConsecutiveZeroEditRounds = ctx.spec.verification.stage4MaxConsecutiveZeroEditRounds;
  const maxSameFailureRounds = ctx.spec.verification.stage4MaxSameFailureRounds;

  let activeCommit = options.initialCommit;
  let activeTree = options.initialTree;
  let verifyOutcome: FullVerifyOutcome | undefined = options.initialVerifyOutcome;
  let lastVerifiedTree: string | undefined = options.initialVerifiedTree;
  let lastColdCertifiedTree: string | undefined = options.initialVerifyOutcome
    ? options.initialVerifiedTree
    : undefined;
  let auditResult: GateResult | undefined;
  let lastAuditedTree: string | undefined;

  let findingQueue: Stage4FindingRecord[] = ctx.ledger.listStage4Findings(generation, scopeLabel);
  const dismissedFindingIds = new Set(
    findingQueue
      .filter((r) => r.status === 'dismissed')
      .flatMap((r) => [r.findingId, ...(r.rawFindingId ? [r.rawFindingId] : [])]),
  );
  const persistedAuditShards = includeCrossUnitAudit
    ? ctx.ledger.listStage4AuditShards(generation, scopeLabel)
    : [];

  const auditState: Stage4CrossUnitAuditState | undefined = includeCrossUnitAudit
    ? createStage4CrossUnitAuditState({
        plan: ctx.frozenPlan,
        spec: ctx.spec,
        routedAuditObs: ctx.obligationLedger
          .list({ kind: 'audit-debt', status: 'open' })
          .filter((o) => o.id.startsWith('routed-audit:')),
        persistedShards: persistedAuditShards,
        dismissedFindingIds,
      })
    : undefined;

  if (persistedAuditShards.length > 0) {
    const resumedSweeps = persistedAuditShards.filter((s) => s.sweepsRun > 0).length;
    const resumedFrozen = persistedAuditShards.reduce((sum, s) => sum + s.frozenFindings.length, 0);
    ctx.logger.info(
      `Stage 4 (${scopeLabel}): restored ${resumedSweeps}/${persistedAuditShards.length} durable audit shard state(s) (${resumedFrozen} frozen finding(s)) across resume`,
    );
  }
  const restoredActiveCount = findingQueue.filter(
    (r) => r.status === 'open' || r.status === 'rerouted' || r.status === 'disputed',
  ).length;
  if (restoredActiveCount > 0) {
    ctx.logger.info(
      `Stage 4 (${scopeLabel}): restored ${restoredActiveCount} active durable finding(s) from RunLedger`,
    );
  }

  let previousFailureSig: Stage4FailureSignature | undefined;
  let consecutiveZeroEditRounds = 0;
  let consecutiveSameFailureWithEdits = 0;
  let auditConvergenceRounds = 0;
  let previousStallReminder: string | undefined;
  let forceSerialNextRound = false;
  let lastAttemptedBatches: readonly Stage4AttemptedBatch[] = [];

  const hasOperatorOracle = Boolean(
    ctx.spec.oracle.verifyCommand
    || ctx.spec.oracle.differentialCommand
    || ctx.spec.oracle.policyCommand,
  );

  try {
    for (let sessionAttempt = 1; sessionAttempt <= maxAttempts; sessionAttempt++) {
      const globalRound = priorRounds + sessionAttempt;
      const roundLabel =
        priorRounds > 0
          ? `round ${globalRound} (session ${sessionAttempt}/${maxAttempts})`
          : `round ${globalRound}/${maxAttempts}`;

      const executeRound = async (roundSpanId: string | undefined): Promise<'passed' | 'continue'> => {
        activeCommit = await ctx.gitRepo.getTipCommit();
        activeTree = await ctx.gitRepo.getCommitTree(activeCommit);

        let evaluatedThisRound = false;
        let wasDisputeOnlyReaudit = false;

        if (!verifyOutcome || lastVerifiedTree !== activeTree) {
          evaluatedThisRound = true;
          const useWarmVerify = sessionAttempt > 1 && ctx.languagePack.cacheSeed !== undefined;
          verifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
            warmCache: useWarmVerify,
            ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
          });
          lastVerifiedTree = activeTree;
          if (!useWarmVerify && verifyOutcome.passed) {
            lastColdCertifiedTree = activeTree;
          }
          auditResult = undefined;
          lastAuditedTree = undefined;
          await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

          if (ctx.signal?.aborted) {
            throw new Error(`Stage 4 verification (${scopeLabel}) cancelled (${roundLabel})`);
          }
        }

        if (verifyOutcome.passed) {
          if (includeCrossUnitAudit) {
            const pendingDisputes = findingQueue.filter((r) => r.status === 'disputed');
            const needsDisputeReaudit = pendingDisputes.length > 0;
            if (!auditResult || lastAuditedTree !== activeTree || needsDisputeReaudit) {
              wasDisputeOnlyReaudit = Boolean(
                auditResult && lastAuditedTree === activeTree && needsDisputeReaudit,
              );
              evaluatedThisRound = true;
              if (wasDisputeOnlyReaudit) {
                ctx.logger.info(
                  `Stage 4 ${roundLabel} (${scopeLabel}): forcing targeted re-audit for ${pendingDisputes.length} disputed finding(s) on unchanged tree ${activeTree.slice(0, 12)}`,
                );
              }
              auditResult = await runCrossUnitAudit(ctx, activeCommit, activeTree, scopeLabel, {
                auditState: auditState!,
                operatorOraclePassed: verifyOutcome.operatorOraclePassed,
                ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
                attempt: globalRound,
                ...(needsDisputeReaudit ? { disputedFindings: pendingDisputes } : {}),
                ...(wasDisputeOnlyReaudit ? { disputeOnlyReaudit: true } : {}),
              });
              lastAuditedTree = activeTree;
              await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

              if (ctx.signal?.aborted) {
                throw new Error(`Stage 4 cross-unit audit (${scopeLabel}) cancelled (${roundLabel})`);
              }
            }
            if (auditResult.evidence?.['auditorInvocationFailed'] === true) {
              const actionableAuditFindings = auditResult.findings.filter(
                (f) => f.category !== 'audit-error',
              );
              if (actionableAuditFindings.length === 0) {
                const auditErrPack = buildDiagnosticPack([auditResult]);
                throw new Error(`${auditFailurePrefix}: ${auditErrPack.summary}`);
              }
              const erroredShardCount = auditResult.findings.length - actionableAuditFindings.length;
              ctx.logger.warn(
                `Stage 4 cross-unit audit (${scopeLabel}) had ${erroredShardCount} failed shard(s) alongside ${actionableAuditFindings.length} actionable finding(s) from healthy shards; repairing healthy findings now and re-running failed shard(s) on the next round`,
              );
            }
          }

          if (!includeCrossUnitAudit || auditResult?.passed) {
            // Defer mandatory cold-cache certification until BOTH warm verification
            // and cross-unit audit pass so intermediate audit rounds avoid wasted cold rebuilds.
            if (ctx.languagePack.cacheSeed !== undefined && lastColdCertifiedTree !== activeTree) {
              evaluatedThisRound = true;
              ctx.logger.info(
                `Stage 4 ${roundLabel} warm verification (${scopeLabel}) passed; running mandatory cold-cache final certification`,
              );
              verifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
                warmCache: false,
                ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
              });
              await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

              if (ctx.signal?.aborted) {
                throw new Error(`Stage 4 cold-cache verification (${scopeLabel}) cancelled (${roundLabel})`);
              }

              if (verifyOutcome.passed) {
                lastColdCertifiedTree = activeTree;
                ctx.ledger.clearStage4ScopeState(generation, scopeLabel);
                findingQueue = [];
                return 'passed';
              }

              auditResult = undefined;
              lastAuditedTree = undefined;
              ctx.logger.warn(
                `Stage 4 cold-cache final certification (${scopeLabel}) failed after warm pass (${roundLabel}); continuing convergence loop`,
              );
            } else {
              ctx.ledger.clearStage4ScopeState(generation, scopeLabel);
              findingQueue = [];
              return 'passed';
            }
          }
        }

        const isAuditOnlyFailure =
          verifyOutcome.passed && auditResult !== undefined && !auditResult.passed;
        const actionableAuditResult: GateResult | undefined =
          isAuditOnlyFailure && auditResult!.evidence?.['auditorInvocationFailed'] === true
            ? {
                ...auditResult!,
                findings: auditResult!.findings.filter((f) => f.category !== 'audit-error'),
              }
            : auditResult;
        const rawRoundResults: readonly GateResult[] = isAuditOnlyFailure
          ? [...verifyOutcome.results, actionableAuditResult!]
          : verifyOutcome.results;

        const allOpenAuditDebt = includeOpenAuditDebt
          ? ctx.obligationLedger.list({ kind: 'audit-debt', status: 'open' })
          : [];
        const relevantOpenAuditDebt = verifyOutcome.operatorOraclePassed
          ? allOpenAuditDebt.filter((o) => o.id.startsWith('routed-audit:'))
          : allOpenAuditDebt;
        // Never let non-blocking historical Stage 3 audit-debt inflate parallel wave
        // clustering while deterministic or operator-oracle gates are failing (when an
        // operator oracle is configured, non-routed audit-debt is discharged empirically
        // once the oracle passes).
        const clusterOpenAuditDebt = hasOperatorOracle
          ? (isAuditOnlyFailure ? allOpenAuditDebt.filter((o) => o.id.startsWith('routed-audit:')) : [])
          : (isAuditOnlyFailure ? allOpenAuditDebt : []);

        const reconciled = reconcileStage4FindingQueue({
          scopeLabel,
          generation,
          round: globalRound,
          existingRecords: findingQueue,
          roundResults: rawRoundResults,
          units: ctx.frozenPlan?.units,
          openAuditDebt: isAuditOnlyFailure ? clusterOpenAuditDebt : undefined,
          attemptedBatches: lastAttemptedBatches,
          evaluatedThisRound,
          maxAttemptsPerFinding,
        });
        findingQueue = [...reconciled.records];
        if (findingQueue.length > 0) {
          ctx.ledger.upsertStage4Findings(generation, findingQueue);
        }
        lastAttemptedBatches = [];
        const roundResults = reconciled.enrichedResults;

        if (reconciled.clearedRecords.length > 0) {
          const dismissedCount = reconciled.clearedRecords.filter((r) => r.status === 'dismissed').length;
          const resolvedCount = reconciled.clearedRecords.length - dismissedCount;
          ctx.logger.info(
            `Stage 4 ${roundLabel} (${scopeLabel}): finding queue cleared ${resolvedCount} resolved and ${dismissedCount} auditor-dismissed finding(s)`,
          );
        }

        if (evaluatedThisRound) {
          const currentSig = computeStage4FailureSignature(roundResults);
          if (previousFailureSig) {
            if (currentSig.signature === previousFailureSig.signature) {
              if (!wasDisputeOnlyReaudit) {
                consecutiveSameFailureWithEdits += 1;
                ctx.logger.warn(
                  `Stage 4 ${roundLabel} (${scopeLabel}) produced identical failure signature after edits (${currentSig.signature}; ${currentSig.failedGateCount} failed gate(s), ${currentSig.totalUniqueFindings} finding(s)) — unchanged-failure ${consecutiveSameFailureWithEdits}/${maxSameFailureRounds}`,
                );
                if (consecutiveSameFailureWithEdits >= maxSameFailureRounds) {
                  const stallPack = buildDiagnosticPack(roundResults);
                  throw new Error(
                    `${stallPrefix} after ${consecutiveSameFailureWithEdits} consecutive edit round(s) with identical failure signature (${roundLabel}): ${stallPack.summary}`,
                  );
                }
              }
            } else {
              ctx.logger.info(
                `Stage 4 ${roundLabel} (${scopeLabel}) progressed: ${previousFailureSig.failedGateCount} -> ${currentSig.failedGateCount} failed gate(s), ${previousFailureSig.totalUniqueFindings} -> ${currentSig.totalUniqueFindings} finding(s)`,
              );
              consecutiveSameFailureWithEdits = 0;
            }
          }
          previousFailureSig = currentSig;
        }

        const pack = buildDiagnosticPack(roundResults);

        if (reconciled.exhaustedRecords.length > 0) {
          const failurePrefix = isAuditOnlyFailure ? auditFailurePrefix : verifyFailurePrefix;
          throw new Error(
            formatExhaustedStage4FindingsError(
              failurePrefix,
              roundLabel,
              maxAttemptsPerFinding,
              reconciled.exhaustedRecords,
            ),
          );
        }

        if (isAuditOnlyFailure && evaluatedThisRound && !wasDisputeOnlyReaudit) {
          auditConvergenceRounds += 1;
          if (auditConvergenceRounds >= maxAuditConvergenceRounds) {
            throw new Error(
              `${auditFailurePrefix}: exhausted stage4MaxAuditConvergenceRounds (${maxAuditConvergenceRounds}) (${roundLabel}): ${pack.summary}`,
            );
          }
        }

        if (sessionAttempt >= maxAttempts) {
          const failurePrefix = isAuditOnlyFailure ? auditFailurePrefix : verifyFailurePrefix;
          throw new Error(
            priorRounds > 0
              ? `${failurePrefix} after ${maxAttempts} attempt(s) (${roundLabel}): ${pack.summary}`
              : `${failurePrefix} after ${maxAttempts} attempt(s): ${pack.summary}`,
          );
        }

        // Persist full untruncated verification/oracle/audit diagnostics AND a grouped failure summary
        // in a read-only scratch directory outside the worktree so `writeTreeFromDir` can never
        // commit scratch logs into the target repo.
        const roundDiagDir = join(stage4DiagRoot, `round-${globalRound}`);
        await ensureDir(roundDiagDir);
        const diagLogPath = join(roundDiagDir, 'verification-output.log');
        const failureSummaryPath = join(roundDiagDir, 'failure-summary.md');
        const failureManifestPath = join(roundDiagDir, 'failure-clusters.json');

        const effectiveWaveWidth = Math.min(
          ctx.spec.verification.stage4ParallelWidth,
          ctx.spec.agents.concurrency,
        );
        const deterministicGatesPassed = areDeterministicGatesPassing(roundResults);
        const failurePartition = partitionStage4FailureClusters({
          results: roundResults,
          maxClusters: effectiveWaveWidth,
          units: ctx.frozenPlan?.units,
          openAuditDebt: clusterOpenAuditDebt,
          repairPathOverrides: reconciled.repairPathOverrides,
        });

        await Promise.all([
          writeFile(diagLogPath, formatFullStage4Diagnostics(roundResults), 'utf-8'),
          writeFile(
            failureSummaryPath,
            formatStage4FailureSummaryMarkdown(failurePartition, roundResults),
            'utf-8',
          ),
          writeFile(
            failureManifestPath,
            `${JSON.stringify(buildStage4FailureManifestJson(failurePartition, roundResults), null, 2)}\n`,
            'utf-8',
          ),
        ]);

        let openAuditDebtInline: string | undefined;
        if (relevantOpenAuditDebt.length > 0) {
          const debtLogPath = join(roundDiagDir, 'open-audit-debt.md');
          const formattedDebt = formatOpenAuditDebtSummary(relevantOpenAuditDebt, debtLogPath);
          if (formattedDebt.truncated) {
            await writeFile(debtLogPath, formattedDebt.full, 'utf-8');
          }
          openAuditDebtInline = formattedDebt.inline;
        }

        const fullPack = pack.truncatedFindings > 0
          ? buildDiagnosticPack(roundResults, { maxFindings: Number.MAX_SAFE_INTEGER })
          : pack;

        const hasForcedSerialFindings = reconciled.escalatedSerialRecords.length > 0;
        const activeOwnershipRecords = reconciled.activeRecords.filter(
          (r) => r.lastBlockedReason === 'ownership',
        );
        const canRunParallelWave =
          !forceSerialNextRound
          && !hasForcedSerialFindings
          && effectiveWaveWidth >= 2
          && deterministicGatesPassed
          && failurePartition.clusters.length >= 2;

        if (canRunParallelWave) {
          const wavePack =
            pack.truncatedFindings > 0
              ? buildDiagnosticPack(roundResults, {
                  maxFindings: Math.max(pack.findings.length, pack.deduplicatedCount),
                })
              : pack;

          await runWithSpan(
            ctx,
            {
              stage: 4,
              kind: 'stage4-wave',
              ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
              label: `Stage 4 parallel wave round ${globalRound} (${failurePartition.clusters.length} clusters)`,
              meta: {
                round: globalRound,
                attempt: globalRound,
                sessionAttempt,
                maxAttempts,
                scopeLabel,
                clusterCount: failurePartition.clusters.length,
                verifiedTree: activeTree,
                clusters: failurePartition.clusters.map((c) => ({
                  clusterId: c.clusterId,
                  clusterIndex: c.clusterIndex,
                  label: c.label,
                  families: c.families,
                  itemCount: c.items.length,
                  targetUnits: c.targetUnits,
                })),
              },
            },
            async (waveSpanId) => {
              const waveRes = await runStage4ParallelWave({
                ctx,
                attempt: globalRound,
                sessionAttempt,
                maxAttempts,
                roundLabel,
                verifiedCommit: activeCommit,
                verifiedTree: activeTree,
                clusters: failurePartition.clusters,
                pack: wavePack,
                allFindings: wavePack.findings,
                roundDiagDir,
                diagLogPath,
                failureSummaryPath,
                failureManifestPath,
                stage4CacheKey,
                openAuditDebt: clusterOpenAuditDebt,
                activeQueueRecords: reconciled.activeRecords,
                ...(waveSpanId ? { parentSpanId: waveSpanId } : {}),
              });
              await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

              if (waveRes.promotedCount > 0) {
                activeCommit = waveRes.mergedCommit;
                activeTree = waveRes.mergedTree;
                consecutiveZeroEditRounds = 0;
                forceSerialNextRound = false;
              }

              const dispApplied = applyStage4DispositionsToQueue({
                records: findingQueue,
                blockedFindings: waveRes.blockedFindings,
                disputedFindings: waveRes.disputedFindings,
                scopeLabel,
                generation,
                round: globalRound,
                units: ctx.frozenPlan?.units,
                maxAttemptsPerFinding,
              });
              if (dispApplied.changedRecords.length > 0) {
                findingQueue = [...dispApplied.records];
                ctx.ledger.upsertStage4Findings(generation, dispApplied.changedRecords);
              }
              if (dispApplied.reroutedFindingIds.size > 0) {
                ctx.logger.info(
                  `Stage 4 ${roundLabel} (${scopeLabel}): updated durable repairPaths for ownership-blocked finding(s) (${dispApplied.anyForcedSerial ? 'escalated to serial full-workspace follow-up' : 're-routed for owning cluster'})`,
                );
              }
              if (dispApplied.disputedFindingIds.size > 0) {
                ctx.logger.info(
                  `Stage 4 ${roundLabel} (${scopeLabel}): queued ${waveRes.disputedFindings.length} disputed finding(s) for targeted auditor adjudication`,
                );
              }

              lastAttemptedBatches = waveRes.attemptedBatches
                .map((batch): Stage4AttemptedBatch => {
                  const filteredAssigned = new Set<string>();
                  for (const id of batch.assignedFindingIds) {
                    if (!dispApplied.reroutedFindingIds.has(id) && !dispApplied.disputedFindingIds.has(id)) {
                      filteredAssigned.add(id);
                    }
                  }
                  const filteredClaimed = batch.claimedResolvedIds
                    ? new Set(
                        [...batch.claimedResolvedIds].filter(
                          (id) => !dispApplied.reroutedFindingIds.has(id) && !dispApplied.disputedFindingIds.has(id),
                        ),
                      )
                    : undefined;
                  return {
                    assignedFindingIds: filteredAssigned,
                    ...(filteredClaimed && filteredClaimed.size > 0
                      ? { claimedResolvedIds: filteredClaimed }
                      : {}),
                  };
                })
                .filter((batch) => batch.assignedFindingIds.size > 0);

              if (waveRes.promotedCount === 0) {
                if (dispApplied.disputedFindingIds.size > 0) {
                  // Do not count a zero-edit wave as a hard stall while auditor dispute adjudication is pending.
                  forceSerialNextRound = dispApplied.anyForcedSerial;
                } else {
                  consecutiveZeroEditRounds += 1;
                  forceSerialNextRound = true;
                  previousStallReminder =
                    waveRes.blockedFindings.length > 0
                      ? 'The previous parallel convergence wave produced zero promotions because cluster workers reported blocked findings requiring edits outside their assigned paths. Apply the cross-boundary fixes serially with full-workspace access.'
                      : 'The previous parallel convergence wave promoted zero candidates (workers made no edits, conflicted on 3-way merge, or regressed build/lint/test). Apply concrete compiling fixes serially in this worktree.';
                  if (consecutiveZeroEditRounds >= maxConsecutiveZeroEditRounds) {
                    throw new Error(
                      `${stallPrefix} after ${consecutiveZeroEditRounds} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
                    );
                  }
                }
              }
            },
          );
          return 'continue';
        }

        forceSerialNextRound = false;
        const failureKindLabel = isAuditOnlyFailure
          ? `cross-unit audit (${scopeLabel})`
          : `verification (${scopeLabel})`;
        const hasActiveOwnershipHandoff = activeOwnershipRecords.length > 0;
        ctx.logger.warn(
          hasActiveOwnershipHandoff
            ? `Stage 4 ${failureKindLabel} has ${activeOwnershipRecords.length} pending ownership-blocked finding(s) (${roundLabel}); invoking full-workspace serial resolver on merged tree ${activeTree.slice(0, 12)}`
            : hasForcedSerialFindings
              ? `Stage 4 ${failureKindLabel} escalated ${reconciled.escalatedSerialRecords.length} finding(s) to full-workspace serial resolver (${roundLabel})`
              : `Stage 4 ${failureKindLabel} failed (${roundLabel}); invoking full-workspace resolver`,
        );

        await runWithSpan(
          ctx,
          {
            stage: 4,
            kind: 'stage4-resolver',
            ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
            label: `Stage 4 resolver round ${globalRound}`,
            meta: {
              round: globalRound,
              attempt: globalRound,
              sessionAttempt,
              maxAttempts,
              scopeLabel,
              ...(hasActiveOwnershipHandoff
                ? { ownershipHandoffCount: activeOwnershipRecords.length }
                : {}),
              ...(hasForcedSerialFindings
                ? { escalatedSerialCount: reconciled.escalatedSerialRecords.length }
                : {}),
            },
          },
          async () => {
            const extraSections: Record<string, string> = {
              'Stage 4 Full-Workspace Repair Contract': [
                'You have write access to **ALL compilation units and packages** in this Stage 4 workspace.',
                '**There is NO `ApiEvolutionCoordinator` in Stage 4 — DO NOT emit `apiChangeRequest`!** Edit upstream and downstream units directly.',
                'For multi-subsystem repairs, land clean compiling incremental progress and note remaining work in `summary` for the next round.',
                'Prefer fast targeted repro commands (single test / filtered case) while iterating before running the full test suite.',
              ].join('\n'),
              'Full Untruncated Verification Log & Failure Map': [
                `- Grouped failure summary: \`${failureSummaryPath}\` (structured JSON: \`${failureManifestPath}\`). Start here to see all distinct failing families.`,
                `- Read-only full verification/oracle/audit output: \`${diagLogPath}\`. Inspect it directly if the summary below is truncated.`,
              ].join('\n'),
            };

            if (hasActiveOwnershipHandoff) {
              extraSections['Ownership-Blocked Findings From Prior Parallel Wave'] =
                formatOwnershipHandoffPromptSection(activeOwnershipRecords);
            }

            const escalationSection = formatStage4EscalationPromptSection(
              reconciled.activeRecords,
              maxAttemptsPerFinding,
            );
            if (escalationSection) {
              extraSections['Escalated & Blocked Findings'] = escalationSection;
            }

            if (openAuditDebtInline) {
              extraSections['Open Audit-Debt Obligations'] = openAuditDebtInline;
            }

            if (previousStallReminder) {
              extraSections['Previous Round Stall Reminder'] = previousStallReminder;
              previousStallReminder = undefined;
            }

            let serialFindings = pack.findings;
            const priorityRecords = reconciled.activeRecords.filter(
              (r) => r.forceSerial || r.lastBlockedReason !== undefined,
            );
            if (priorityRecords.length > 0) {
              const priorityIdSet = new Set<string>();
              for (const r of priorityRecords) {
                priorityIdSet.add(r.findingId);
                if (r.rawFindingId) priorityIdSet.add(r.rawFindingId);
              }
              const prioritized = fullPack.findings.filter(
                (f) =>
                  priorityIdSet.has(f.id)
                  || (f.rawId !== undefined && priorityIdSet.has(f.rawId)),
              );
              const prioritizedIds = new Set(prioritized.map((f) => f.id));
              const remainder = pack.findings.filter((f) => !prioritizedIds.has(f.id));
              serialFindings = [...prioritized, ...remainder].slice(
                0,
                Math.max(pack.findings.length, prioritized.length),
              );
            }

            const repairLease = await ctx.worktreePool.acquire(activeCommit, {
              leaseId: `stage4-resolver-${scopeLabel}-a${globalRound}-${randomUUID().slice(0, 6)}`,
              ...(ctx.languagePack.cacheSeed
                ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey: stage4CacheKey }
                : {}),
            });

            try {
              const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
              const prompt = await ctx.promptAssembler.assemble({
                role: 'resolver',
                ...(workspaceUnit ? { unit: workspaceUnit } : {}),
                taskContext: {
                  extraSections,
                },
                diagnosticPack: {
                  attempt: globalRound,
                  reason: isAuditOnlyFailure
                    ? `Stage 4 cross-unit audit (${scopeLabel}) failed (${roundLabel})`
                    : `Stage 4 full verification / oracle (${scopeLabel}) failed (${roundLabel})`,
                  commandOutput: pack.commandOutput ?? pack.summary,
                  findings: serialFindings.map((f) => ({
                    id: f.id,
                    severity: f.severity,
                    category: f.category,
                    message: f.message,
                    ...(f.filePath ? { filePath: f.filePath } : {}),
                    ...(f.line !== undefined ? { line: f.line } : {}),
                    ...(f.repairPaths && f.repairPaths.length > 0 ? { repairPaths: [...f.repairPaths] } : {}),
                    ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
                  })),
                },
              });
              ctx.progress.notify();
              const resolved = await ctx.launcher.launch({
                role: 'resolver',
                stage: 'stage4',
                generation,
                prompt,
                cwd: repairLease.path,
                writableDirs: [repairLease.path, ...(repairLease.cacheDir ? [repairLease.cacheDir] : [])],
                readOnlyDirs: [ctx.spec.source.path, roundDiagDir],
                attempt: globalRound,
                mcpServers: ctx.getMcpServers(),
                signal: ctx.signal,
                extraEnv: repairLease.env,
              });
              if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
                throw new Error(`Stage 4 resolver cancelled on attempt ${globalRound}: ${resolved.error}`);
              }
              const canPreservePartial =
                !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
              if (!resolved.ok && !canPreservePartial) {
                throw new Error(`Stage 4 resolver failed on attempt ${globalRound}: ${resolved.error}`);
              }

              const resolverOut = resolved.ok ? resolved.output : resolved.output!;
              const existingDisputeCounts = new Map<string, number>();
              for (const rec of findingQueue) {
                if (rec.disputeCount <= 0) continue;
                existingDisputeCounts.set(rec.findingId, rec.disputeCount);
                if (rec.rawFindingId) existingDisputeCounts.set(rec.rawFindingId, rec.disputeCount);
                const diagId = computeFindingId(
                  rec.gateName,
                  rec.finding.category,
                  rec.finding.filePath,
                  normalizeDiagnosticMessage(rec.finding.message),
                );
                existingDisputeCounts.set(diagId, rec.disputeCount);
              }
              const serialDispositions = validateStage4ResolverDispositions({
                output: resolverOut,
                assignedFindings: fullPack.findings,
                existingDisputeCounts,
              });
              if (serialDispositions.rejectedReasons.length > 0) {
                ctx.logger.warn(
                  `Stage 4 serial resolver ${roundLabel} ignored ${serialDispositions.rejectedReasons.length} invalid disposition(s): ${serialDispositions.rejectedReasons.join('; ')}`,
                );
              }
              const dispApplied = applyStage4DispositionsToQueue({
                records: findingQueue,
                blockedFindings: serialDispositions.blockedFindings,
                disputedFindings: serialDispositions.disputedFindings,
                scopeLabel,
                generation,
                round: globalRound,
                units: ctx.frozenPlan?.units,
                maxAttemptsPerFinding,
              });
              if (dispApplied.changedRecords.length > 0) {
                findingQueue = [...dispApplied.records];
                ctx.ledger.upsertStage4Findings(generation, dispApplied.changedRecords);
              }

              const nextAttempted = new Set<string>();
              for (const f of serialFindings) {
                if (!dispApplied.disputedFindingIds.has(f.id) && !(f.rawId && dispApplied.disputedFindingIds.has(f.rawId))) {
                  nextAttempted.add(f.id);
                  if (f.rawId) nextAttempted.add(f.rawId);
                }
              }
              const claimedResolved = new Set(
                (resolverOut.resolvedFindingIds ?? []).filter(
                  (id) => !dispApplied.disputedFindingIds.has(id),
                ),
              );
              lastAttemptedBatches =
                nextAttempted.size > 0
                  ? [
                      {
                        assignedFindingIds: nextAttempted,
                        ...(claimedResolved.size > 0 ? { claimedResolvedIds: claimedResolved } : {}),
                      },
                    ]
                  : [];

              const emittedApiReq = Boolean(resolverOut.apiChangeRequest);
              const repairedTree = await ctx.gitRepo.writeTreeFromDir(
                repairLease.path,
                ctx.excludeMatcher,
              );
              if (repairedTree !== activeTree) {
                consecutiveZeroEditRounds = 0;
                const diffs = await ctx.gitRepo.diffTrees(activeTree, repairedTree);
                const promoted = await ctx.gitRepo.promote(ctx.ledger, {
                  generation,
                  planHash: runPlanHash,
                  kind: 'repair',
                  expectedParentCommit: activeCommit,
                  resultTreeOid: repairedTree,
                  authoredDelta: {
                    added: diffs.filter((d) => d.status === 'A').map((d) => d.path),
                    modified: diffs.filter((d) => d.status === 'M' || d.status === 'T').map((d) => d.path),
                    deleted: diffs.filter((d) => d.status === 'D').map((d) => d.path),
                  },
                  subject: `${repairSubjectPrefix} attempt ${globalRound}`,
                });
                activeCommit = promoted.commitOid;
                activeTree = promoted.treeOid;
                if (emittedApiReq) {
                  ctx.logger.warn(
                    `Stage 4 resolver ${roundLabel} emitted apiChangeRequest (unsupported in Stage 4); ignoring request and promoting ${diffs.length} workspace file edit(s)`,
                  );
                  previousStallReminder =
                    'Your previous round emitted `apiChangeRequest`, which is ignored in Stage 4. Edit upstream and downstream units directly in this worktree.';
                } else if (!resolved.ok) {
                  ctx.logger.info(
                    `Stage 4 resolver ${roundLabel} reported partial progress (status=${resolverOut.status}); promoted ${diffs.length} workspace file edit(s) for next convergence round`,
                  );
                }
              } else if (dispApplied.disputedFindingIds.size > 0) {
                ctx.logger.info(
                  `Stage 4 resolver ${roundLabel} submitted ${serialDispositions.disputedFindings.length} disputed finding(s) with zero file edits; scheduling targeted auditor adjudication`,
                );
              } else {
                consecutiveZeroEditRounds += 1;
                const rejectedRepeatDispute = serialDispositions.rejectedReasons.some((r) =>
                  r.includes('dispute cap'),
                );
                ctx.logger.warn(
                  emittedApiReq
                    ? `Stage 4 resolver ${roundLabel} emitted apiChangeRequest (unsupported in Stage 4) with zero file edits — stall ${consecutiveZeroEditRounds}/${maxConsecutiveZeroEditRounds}`
                    : `Stage 4 resolver ${roundLabel} produced zero file edits — stall ${consecutiveZeroEditRounds}/${maxConsecutiveZeroEditRounds}`,
                );
                previousStallReminder = emittedApiReq
                  ? 'Your previous round emitted `apiChangeRequest` with zero file edits. There is NO ApiEvolutionCoordinator in Stage 4 — edit all required units directly in this worktree.'
                  : rejectedRepeatDispute
                    ? 'Your previous round attempted to re-dispute a finding already reaffirmed by the auditor. Do NOT re-dispute reaffirmed findings; apply concrete compiling fixes directly.'
                    : 'Your previous round produced zero file edits. Apply concrete compiling fixes directly across the workspace.';
                if (consecutiveZeroEditRounds >= maxConsecutiveZeroEditRounds) {
                  throw new Error(
                    `${stallPrefix} after ${consecutiveZeroEditRounds} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
                  );
                }
              }
            } finally {
              await repairLease.release();
              await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
            }
          },
        );

        return 'continue';
      };

      const roundStatus = emitRoundSpans
        ? await runWithSpan(
            ctx,
            {
              stage: 4,
              kind: 'stage4-round',
              ...(parentSpanId ? { parentSpanId } : {}),
              label: `Stage 4 ${roundLabel}`,
              meta: { round: globalRound, attempt: globalRound, sessionAttempt, maxAttempts },
            },
            (roundSpanId) => executeRound(roundSpanId),
          )
        : await executeRound(parentSpanId);

      if (roundStatus === 'passed') {
        return {
          commitOid: activeCommit,
          treeOid: activeTree,
          verifyOutcome: verifyOutcome!,
          ...(auditResult ? { auditResult } : {}),
        };
      }
    }
  } finally {
    await rm(stage4DiagRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  throw new Error(`${verifyFailurePrefix} after ${maxAttempts} attempt(s)`);
}

/**
 * Promote an append-only rollback commit restoring `baseTree` on `integration`
 * when post-`safe/verified` finalization convergence fails or is cancelled,
 * keeping `integration` pinned to a verified tree.
 */
async function rollbackIntegrationToTree(
  ctx: PipelineContext,
  baseTree: string,
  scopeLabel: string,
): Promise<void> {
  try {
    ctx.ledger.clearStage4ScopeState(ctx.getGeneration(), scopeLabel);
    const currentCommit = await ctx.gitRepo.getTipCommit();
    const currentTree = await ctx.gitRepo.getCommitTree(currentCommit);
    if (currentTree === baseTree) return;
    const diffs = await ctx.gitRepo.diffTrees(currentTree, baseTree);
    await ctx.gitRepo.promote(ctx.ledger, {
      generation: ctx.getGeneration(),
      planHash: ctx.getRunPlanHash(),
      kind: 'repair',
      expectedParentCommit: currentCommit,
      resultTreeOid: baseTree,
      authoredDelta: {
        added: diffs.filter((d) => d.status === 'A').map((d) => d.path),
        modified: diffs.filter((d) => d.status === 'M' || d.status === 'T').map((d) => d.path),
        deleted: diffs.filter((d) => d.status === 'D').map((d) => d.path),
      },
      subject: `aamf: rollback failed stage4 ${scopeLabel}`,
    });
    ctx.logger.warn(
      `Stage 4 rolled back unverified ${scopeLabel} edits on integration to prior verified tree ${baseTree.slice(0, 12)}`,
    );
  } catch (rollbackErr) {
    ctx.logger.warn(
      `Stage 4 failed to roll back unverified ${scopeLabel} edits: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
    );
  }
}

async function runFinalizationRole(
  ctx: PipelineContext,
  role: 'e2e-tester' | 'doc-writer' | 'refactorer',
  description: string,
  parentSpanId?: string,
): Promise<{
  readonly commitOid: string;
  readonly treeOid: string;
  readonly verifyOutcome: FullVerifyOutcome;
}> {
  const kind =
    role === 'e2e-tester'
      ? 'stage4-e2e'
      : role === 'doc-writer'
        ? 'stage4-docs'
        : 'stage4-polish';
  return runWithSpan(
    ctx,
    {
      stage: 4,
      kind,
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Stage 4 ${role}`,
    },
    (roleSpanId) => runFinalizationRoleImpl(ctx, role, description, roleSpanId),
  );
}

async function runFinalizationRoleImpl(
  ctx: PipelineContext,
  role: 'e2e-tester' | 'doc-writer' | 'refactorer',
  description: string,
  roleSpanId: string,
): Promise<{
  readonly commitOid: string;
  readonly treeOid: string;
  readonly verifyOutcome: FullVerifyOutcome;
}> {
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const maxRoleAttempts = Math.max(1, 1 + ctx.spec.verification.maxFinalRetries);
  const baseCommit = await ctx.gitRepo.getTipCommit();
  const baseTree = await ctx.gitRepo.getCommitTree(baseCommit);

  let activeCommit = baseCommit;
  let activeTree = baseTree;
  let previousRoleError: string | undefined;

  for (let roleAttempt = 1; roleAttempt <= maxRoleAttempts; roleAttempt++) {
    const lease = await ctx.worktreePool.acquire(baseCommit, {
      leaseId: `stage4-${role}-a${roleAttempt}-${randomUUID().slice(0, 8)}`,
    });

    try {
      const extraSections: Record<string, string> = {
        'Finalization Scope': description,
      };
      if (previousRoleError) {
        extraSections['Previous Attempt Feedback'] =
          `Attempt ${roleAttempt - 1} failed (${previousRoleError}). Complete the task cleanly and return a valid \`aamf-json\` block.`;
      }
      const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
      const prompt = await ctx.promptAssembler.assemble({
        role,
        ...(workspaceUnit ? { unit: workspaceUnit } : {}),
        taskContext: { extraSections },
      });

      ctx.progress.notify();
      const launched = await ctx.launcher.launch({
        role,
        stage: 'stage4',
        generation,
        prompt,
        cwd: lease.path,
        writableDirs: [lease.path],
        readOnlyDirs: [ctx.spec.source.path],
        attempt: roleAttempt,
        mcpServers: ctx.getMcpServers(),
        signal: ctx.signal,
      });

      if (!launched.ok) {
        if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
          throw new Error(`Stage 4 ${role} cancelled: ${launched.error}`);
        }
        previousRoleError = launched.error;
        if (roleAttempt >= maxRoleAttempts) {
          throw new Error(
            `Stage 4 ${role} failed after ${maxRoleAttempts} attempt(s): ${launched.error}`,
          );
        }
        ctx.logger.warn(
          `Stage 4 ${role} failed on attempt ${roleAttempt}/${maxRoleAttempts} (${launched.error}); retrying`,
        );
        continue;
      }

      const nextTree = await ctx.gitRepo.writeTreeFromDir(lease.path, ctx.excludeMatcher);

      if (nextTree !== baseTree) {
        const diffs = await ctx.gitRepo.diffTrees(baseTree, nextTree);
        const promoted = await ctx.gitRepo.promote(ctx.ledger, {
          generation,
          planHash: runPlanHash,
          kind: 'stage',
          expectedParentCommit: baseCommit,
          resultTreeOid: nextTree,
          authoredDelta: {
            added: diffs.filter((d) => d.status === 'A').map((d) => d.path),
            modified: diffs.filter((d) => d.status === 'M' || d.status === 'T').map((d) => d.path),
            deleted: diffs.filter((d) => d.status === 'D').map((d) => d.path),
          },
          subject: `aamf: stage4 ${role}`,
        });
        activeCommit = promoted.commitOid;
        activeTree = promoted.treeOid;
      }
      break;
    } finally {
      await lease.release();
    }
  }

  // Re-verify ALL build, lint, test, and oracle gates cold on the exact resulting tree
  // with bounded Stage 4 resolver recovery if the finalization role introduced a regression.
  // If recovery fails or is cancelled, restore `integration` to `baseTree` so unverified
  // role/repair commits are never left at the tip.
  try {
    const converged = await runStage4ConvergenceLoop({
      ctx,
      scopeLabel: `final-${role}`,
      initialCommit: activeCommit,
      initialTree: activeTree,
      maxAttempts: maxRoleAttempts,
      parentSpanId: roleSpanId,
      emitRoundSpans: false,
      includeCrossUnitAudit: false,
      verifyFailurePrefix: `Stage 4 post-${role} verification failed`,
      auditFailurePrefix: `Stage 4 post-${role} cross-unit audit failed`,
      stallPrefix: `Stage 4 post-${role} verification failed (convergence stalled)`,
      repairSubjectPrefix: `aamf: stage4 post-${role} repair`,
      includeOpenAuditDebt: false,
    });

    return {
      commitOid: converged.commitOid,
      treeOid: converged.treeOid,
      verifyOutcome: converged.verifyOutcome,
    };
  } catch (err) {
    await rollbackIntegrationToTree(ctx, baseTree, `final-${role}`);
    throw err;
  }
}

/**
 * Execute Stage 4: Finalize & Certify (`safe/verified` → `safe/final`).
 */
export async function runStage4(ctx: PipelineContext): Promise<Stage4Output> {
  return runWithSpan(
    ctx,
    { stage: 4, kind: 'stage', label: 'Stage 4: Finalize & Certify' },
    (stageSpanId) => runStage4Impl(ctx, stageSpanId),
  );
}

async function runStage4Impl(ctx: PipelineContext, stageSpanId: string): Promise<Stage4Output> {
  ctx.progress.setStage(4, 'Stage 4: Finalize & Certify');
  await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
  ctx.logger.info('Starting Stage 4: Cold-cache full verification, oracle certification, and finalization');

  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const maxAttempts = ctx.spec.verification.maxStage4Rounds;
  const boundary = parseStopBoundary(ctx.until);

  let verifiedCommit = await ctx.gitRepo.getTipCommit();
  let verifiedTree = await ctx.gitRepo.getCommitTree(verifiedCommit);
  let verifyOutcome: FullVerifyOutcome | undefined;

  // Ensure any declared deliverable assets with targetPath are materialized
  // (never materializes fixture/schema/reference assets).
  const targetAssets = ctx.spec.source.assets.filter(
    (a) => resolveSourceAssetRole(a) === 'deliverable' && Boolean(a.targetPath),
  );
  if (targetAssets.length > 0) {
    const existingEntries = await ctx.gitRepo.readTreeEntries(verifiedTree);
    const hasMissingAsset = targetAssets.some((a) => {
      const norm = a.targetPath!.replaceAll('\\', '/').replace(/^\.\//, '');
      return !existingEntries.has(norm);
    });
    if (hasMissingAsset) {
      const assetLease = await ctx.worktreePool.acquire(verifiedCommit, {
        leaseId: `stage4-assets-${randomUUID().slice(0, 8)}`,
      });
      try {
        const copied = await materializeDeclaredAssets(
          ctx.spec.source.path,
          targetAssets,
          assetLease.path,
          ctx.logger,
        );
        if (copied.length > 0) {
          const nextTree = await ctx.gitRepo.writeTreeFromDir(assetLease.path, ctx.excludeMatcher);
          if (nextTree !== verifiedTree) {
            const diffs = await ctx.gitRepo.diffTrees(verifiedTree, nextTree);
            const promoted = await ctx.gitRepo.promote(ctx.ledger, {
              generation,
              planHash: runPlanHash,
              kind: 'stage',
              expectedParentCommit: verifiedCommit,
              resultTreeOid: nextTree,
              authoredDelta: {
                added: diffs.filter((d) => d.status === 'A').map((d) => d.path),
                modified: diffs.filter((d) => d.status === 'M' || d.status === 'T').map((d) => d.path),
                deleted: diffs.filter((d) => d.status === 'D').map((d) => d.path),
              },
              subject: 'aamf: materialize declared source assets',
            });
            verifiedCommit = promoted.commitOid;
            verifiedTree = promoted.treeOid;
            ctx.logger.info(
              `Stage 4 materialized ${copied.length} missing declared source asset(s): ${copied.join(', ')}`,
            );
          }
        }
      } finally {
        await assetLease.release();
      }
    }
  }

  // 1. Round 1 cold full verification -> warm incremental convergence rounds -> mandatory cold-cache certification
  const priorGateRounds = countStage4VerifiedRounds(
    ctx.ledger.listGateResults({ generation, scopeId: 'verified' }),
  );
  const priorStage4Spans = ctx.ledger
    .listSpans({ generation, stage: 4 })
    .filter((span) => span.spanId !== stageSpanId);
  let maxPriorStage4RoundSpan = 0;
  let maxPriorVerifiedResolverSpan = 0;
  for (const span of priorStage4Spans) {
    if (span.kind === 'stage4-round') {
      const rawRound = span.meta?.['round'] ?? span.meta?.['attempt'];
      if (typeof rawRound === 'number' && Number.isFinite(rawRound) && rawRound > maxPriorStage4RoundSpan) {
        maxPriorStage4RoundSpan = Math.floor(rawRound);
      }
    } else if (
      (span.kind === 'stage4-resolver' || span.kind === 'stage4-wave')
      && (span.meta?.['scopeLabel'] === undefined || span.meta?.['scopeLabel'] === 'verified')
    ) {
      const rawAttempt = span.meta?.['round'] ?? span.meta?.['attempt'];
      if (typeof rawAttempt === 'number' && Number.isFinite(rawAttempt) && rawAttempt > maxPriorVerifiedResolverSpan) {
        maxPriorVerifiedResolverSpan = Math.floor(rawAttempt);
      }
    }
  }
  let maxPriorStage4ResolverAttempt = maxPriorVerifiedResolverSpan;
  // Legacy fallback when no prior Stage 4 activity spans exist in run.db
  if (priorStage4Spans.length === 0) {
    for (const inv of ctx.ledger.listInvocations()) {
      if (inv.generation !== generation || inv.stage !== 4 || inv.role !== 'resolver') continue;
      if (Number.isFinite(inv.attempt) && inv.attempt > maxPriorStage4ResolverAttempt) {
        maxPriorStage4ResolverAttempt = Math.floor(inv.attempt);
      }
    }
  }
  const priorVerifiedRounds = Math.max(
    priorGateRounds,
    maxPriorStage4RoundSpan,
    maxPriorStage4ResolverAttempt,
  );
  if (priorVerifiedRounds > 0) {
    ctx.logger.info(
      `Stage 4 resuming after ${priorVerifiedRounds} prior round(s); per-invocation budget is ${maxAttempts} round(s)`,
    );
  }
  const verifiedConvergence = await runStage4ConvergenceLoop({
    ctx,
    scopeLabel: 'verified',
    initialCommit: verifiedCommit,
    initialTree: verifiedTree,
    maxAttempts,
    priorRounds: priorVerifiedRounds,
    parentSpanId: stageSpanId,
    emitRoundSpans: true,
    includeCrossUnitAudit: true,
    verifyFailurePrefix: 'Stage 4 cold-cache verification failed',
    auditFailurePrefix: 'Stage 4 cross-unit audit failed before safe/verified',
    stallPrefix: 'Stage 4 convergence stalled',
    repairSubjectPrefix: 'aamf: stage4 repair',
    includeOpenAuditDebt: true,
  });
  verifiedCommit = verifiedConvergence.commitOid;
  verifiedTree = verifiedConvergence.treeOid;
  verifyOutcome = verifiedConvergence.verifyOutcome;

  // 2. Obligation Ledger closure -> safe/verified
  //    Cross-unit audit has passed on exact `verifiedTree`, so routed out-of-unit
  //    findings (`routed-audit:*`) are verified and discharged, while provisional
  //    unit `audit-debt:<unitId>:*` remains gated on differential oracle or waiver.
  for (const ob of ctx.obligationLedger.list({ kind: 'audit-debt', status: 'open' })) {
    if (!ob.id.startsWith('routed-audit:')) continue;
    const updated = ctx.obligationLedger.discharge(
      ob.id,
      verifiedTree,
      'Verified and resolved during Stage 4 cross-unit audit',
    );
    ctx.ledger.upsertObligation(generation, updated);
  }

  settleRemainingObligations(ctx, verifiedTree, verifyOutcome?.operatorOraclePassed ?? false);
  const closure = ctx.obligationLedger.assertClosed();
  if (!closure.closed) {
    throw new Error(
      `Stage 4 Obligation Ledger not closed before safe/verified: ${closure.open} open (${closure.openIds.join(', ')})`,
    );
  }

  const unitCerts: UnitCertificate[] = ctx.ledger
    .listUnits()
    .map((u) => u.cert)
    .filter((c): c is UnitCertificate => c !== undefined);

  const auditDebtObligations = ctx.obligationLedger.list({ kind: 'audit-debt' });
  const settledDebtUnits = new Set(
    unitCerts
      .filter((c) => {
        const unitObs = auditDebtObligations.filter((o) => o.unitId === c.unitId);
        return unitObs.length > 0 && unitObs.every((o) => o.status === 'waived' || o.status === 'discharged');
      })
      .map((c) => c.unitId),
  );
  const openAuditDebtUnits = [
    ...new Set([
      ...unitCerts
        .filter(
          (c) =>
            c.status === 'provisional'
            && (c.openAuditDebt?.length ?? 0) > 0
            && !settledDebtUnits.has(c.unitId),
        )
        .map((c) => c.unitId),
      ...auditDebtObligations
        .filter((o) => o.status === 'open' && o.unitId)
        .map((o) => o.unitId!),
    ]),
  ].sort();

  if (openAuditDebtUnits.length > 0 && !(verifyOutcome?.operatorOraclePassed ?? false)) {
    throw new Error(
      `Stage 4 cannot certify safe/verified while provisional unit(s) carry unwaived open audit debt without a passing differential oracle: ${openAuditDebtUnits.join(', ')}`,
    );
  }

  const verifiedSp = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
    generation,
    name: 'verified',
    kind: 'stage',
    commitOid: verifiedCommit,
    treeOid: verifiedTree,
    unitCerts,
  });
  ctx.progress.onSafePointRecorded(verifiedSp.name, verifiedSp.kind);
  await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

  let finalCommit = verifiedCommit;
  let finalTree = verifiedTree;
  let finalVerifyOutcome = verifyOutcome!;
  const stoppedAtVerified = boundary.kind === 'verified';

  // 3. Finalization: e2e-tester -> doc-writer -> optional refactorer -> safe/final
  if (!stoppedAtVerified) {
    const e2eRes = await runFinalizationRole(
      ctx,
      'e2e-tester',
      'Author and execute cross-unit end-to-end integration tests.',
      stageSpanId,
    );
    finalCommit = e2eRes.commitOid;
    finalTree = e2eRes.treeOid;
    finalVerifyOutcome = e2eRes.verifyOutcome;

    const docRes = await runFinalizationRole(
      ctx,
      'doc-writer',
      'Generate migration documentation, architecture overview, and usage notes.',
      stageSpanId,
    );
    finalCommit = docRes.commitOid;
    finalTree = docRes.treeOid;
    finalVerifyOutcome = docRes.verifyOutcome;

    if (ctx.spec.pipeline.polish.enabled) {
      const polishRes = await runFinalizationRole(
        ctx,
        'refactorer',
        'Perform idiomatic refactoring pass preserving all tests and oracle behavior.',
        stageSpanId,
      );
      finalCommit = polishRes.commitOid;
      finalTree = polishRes.treeOid;
      finalVerifyOutcome = polishRes.verifyOutcome;
    }

    // Bind cross-unit audit + cold-cache verification evidence to exact finalTree
    // if finalization mutated the tree, using bounded Stage 4 convergence on failure.
    if (finalTree !== verifiedTree) {
      const preFinalAuditTree = finalTree;
      try {
        const finalConvergence = await runStage4ConvergenceLoop({
          ctx,
          scopeLabel: 'final',
          initialCommit: finalCommit,
          initialTree: finalTree,
          maxAttempts: Math.max(1, 1 + ctx.spec.verification.maxFinalRetries),
          parentSpanId: stageSpanId,
          emitRoundSpans: false,
          includeCrossUnitAudit: true,
          initialVerifyOutcome: finalVerifyOutcome,
          initialVerifiedTree: finalTree,
          verifyFailurePrefix: 'Stage 4 final verification failed',
          auditFailurePrefix: 'Stage 4 final cross-unit audit failed',
          stallPrefix: 'Stage 4 final cross-unit audit failed (convergence stalled)',
          repairSubjectPrefix: 'aamf: stage4 final repair',
          includeOpenAuditDebt: false,
        });
        finalCommit = finalConvergence.commitOid;
        finalTree = finalConvergence.treeOid;
        finalVerifyOutcome = finalConvergence.verifyOutcome;
      } catch (err) {
        await rollbackIntegrationToTree(ctx, preFinalAuditTree, 'final');
        throw err;
      }
    }

    const finalSp = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
      generation,
      name: 'final',
      kind: 'stage',
      commitOid: finalCommit,
      treeOid: finalTree,
      unitCerts,
    });
    ctx.progress.onSafePointRecorded(finalSp.name, finalSp.kind);
  }

  // 4. Compute final AssuranceLevel & write ReportGenerator reports
  const reportGenerator = new ReportGenerator();
  const reportsDir = join(ctx.stateDir, 'reports');
  const mergeMetrics = ctx.mergeQueue.getMetrics();
  const progressSnap = ctx.progress.getSnapshot();

  const written = await reportGenerator.writeReports(reportsDir, {
    projectName: ctx.spec.projectName,
    ledger: ctx.ledger,
    obligationLedger: ctx.obligationLedger,
    gitRepo: ctx.gitRepo,
    finalTreeOid: finalTree,
    wallTimeMs: progressSnap.wallTimeMs,
    mergeQueueMetrics: mergeMetrics,
    effectiveParallelWidth: ctx.frozenPlan?.effectiveParallelWidth ?? 0,
    serializationRatio: ctx.frozenPlan?.serializationRatio ?? 0,
    operatorOraclePassed: finalVerifyOutcome.operatorOraclePassed,
    synthesizedOracleVerified: finalVerifyOutcome.synthesizedOracleVerified,
  });

  const gateRows = ctx.ledger.listGateResults({ generation });
  const assurance = explainAssuranceLevel({
    finalTreeOid: finalTree,
    gateResults: gateRows.map((row) => ({
      gateName: row.gateName,
      tier: 3,
      passed: row.passed,
      treeOid: row.treeOid,
      durationMs: row.durationMs,
      findings: row.findings,
      ...(row.evidence !== undefined ? { evidence: row.evidence } : {}),
      ...(row.deferred ? { deferred: true } : {}),
    })),
    obligationClosure: ctx.obligationLedger.assertClosed(),
    operatorOraclePassed: finalVerifyOutcome.operatorOraclePassed,
    synthesizedOracleVerified: finalVerifyOutcome.synthesizedOracleVerified,
    openAuditDebtUnits,
  });

  ctx.ledger.updateRunStatus(generation, 'completed');
  await ctx.progress.writeSnapshot(ctx.stateDir);

  const output: Stage4Output = {
    verifiedCommit,
    verifiedTree,
    finalCommit,
    finalTree,
    assuranceLevel: assurance.level,
    assuranceReasons: assurance.reasons,
    report: written.report,
    reportJsonPath: written.jsonPath,
    reportMarkdownPath: written.markdownPath,
    stoppedAtVerified,
  };
  ctx.stage4 = output;
  return output;
}
