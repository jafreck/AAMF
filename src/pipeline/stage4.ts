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
import { applyOfflineVerifyFlag } from '../languages/registry.js';
import { ReportGenerator } from '../observability/report.js';
import type { GateResult, ObligationRecord, UnitCertificate } from '../spec/contracts.js';
import { resolveSourceAssetRole } from '../spec/schema.js';
import { ensureDir } from '../util/fs.js';
import {
  GateRunner,
  bindGate,
  buildDiagnosticPack,
  createCommandGate,
  explainAssuranceLevel,
  findMatchingObligationWaiver,
  validateSynthesizedOracle,
  type BoundGateStep,
} from '../verification/index.js';
import {
  auditorOutputToGateResult,
  materializeDeclaredAssets,
  parseStopBoundary,
  runWithSpan,
  type PipelineContext,
  type Stage4Output,
} from './types.js';

const MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS = 2;
const MAX_STAGE4_SAME_FAILURE_WITH_EDITS = 4;
const MAX_INLINE_AUDIT_DEBT_ITEMS = 25;
const MAX_INLINE_AUDIT_DEBT_CHARS = 4_000;

export interface Stage4FailureSignature {
  readonly failedGateCount: number;
  readonly totalUniqueFindings: number;
  readonly signature: string;
}

/**
 * Strip volatile per-run noise (worktree/lease/scratch paths, PIDs, durations,
 * and timestamps) before hashing Stage 4 failure signatures so identical
 * failures across different lease directories compare equal.
 */
export function normalizeStage4DiagnosticText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n/g, '\n')
    // Normalize lease/worktree/diagnostics paths while preserving trailing relative paths
    .replace(/(?:[A-Za-z]:)?(?:[/\\][^\s:'"`)\]]*)?[/\\](?:worktrees|leases)[/\\][^/\\\s:'"`)\]]+/g, '<WORKTREE>')
    .replace(/(?:[A-Za-z]:)?(?:[/\\][^\s:'"`)\]]*)?[/\\]stage4-diagnostics[/\\][^/\\\s:'"`)\]]+[/\\]round-\d+/g, '<DIAG_DIR>')
    .replace(/\/var\/folders\/[^\s:'"`)\]]+\/T\/[^/\s:'"`)\]]+/g, '<TMP_DIR>')
    .replace(/\/(?:private\/)?tmp\/[^/\s:'"`)\]]+/g, '<TMP_DIR>')
    .replace(/\bstage4-(?:verify|resolver|audit)-[A-Za-z0-9._-]+/g, '<LEASE_ID>')
    // Normalize PIDs
    .replace(/\b(?:pid|process(?:\s+id)?)\s*[:=#]\s*\d+\b/gi, 'pid=<PID>')
    .replace(/\(\s*pid\s+\d+\s*\)/gi, '(pid <PID>)')
    // Normalize timestamps (ISO-8601 and HH:MM:SS(.fff))
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<TIMESTAMP>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?\b/g, '<TIME>')
    // Normalize elapsed durations (e.g. `in 1.45s`, `12.3ms`, `Duration 2.10s`, `1m 04s`)
    .replace(/\b(?:duration|elapsed|time)\s*[:=]?\s*\d+(?:\.\d+)?\s*(?:ms|s|m)\b/gi, '<DUR>')
    .replace(/\bin\s+\d+(?:\.\d+)?\s*(?:ms|s|m|us|µs|ns)\b/gi, 'in <DUR>')
    .replace(/\b\d+m\s*\d+(?:\.\d+)?s\b/g, '<DUR>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|us|µs|ns)\b/g, '<DUR>')
    .trim();
}

function extractGateRawStreams(
  gate: GateResult,
): readonly { readonly label: string; readonly stderr: string; readonly stdout: string }[] {
  const streams: Array<{ label: string; stderr: string; stdout: string }> = [];
  const topStderr =
    typeof gate.evidence?.['stderr'] === 'string'
      ? stripVTControlCharacters(gate.evidence['stderr']).trim()
      : '';
  const topStdout =
    typeof gate.evidence?.['stdout'] === 'string'
      ? stripVTControlCharacters(gate.evidence['stdout']).trim()
      : '';
  if (topStderr || topStdout) {
    streams.push({ label: gate.gateName, stderr: topStderr, stdout: topStdout });
  }
  const outputs = gate.evidence?.['outputs'];
  if (outputs && typeof outputs === 'object' && !Array.isArray(outputs)) {
    for (const key of Object.keys(outputs as Record<string, unknown>).sort()) {
      const entry = (outputs as Record<string, unknown>)[key];
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const stderr =
        typeof rec['stderr'] === 'string' ? stripVTControlCharacters(rec['stderr']).trim() : '';
      const stdout =
        typeof rec['stdout'] === 'string' ? stripVTControlCharacters(rec['stdout']).trim() : '';
      if (stderr || stdout) {
        streams.push({ label: `${gate.gateName}:${key}`, stderr, stdout });
      }
    }
  }
  return streams;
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
 * and oracle) in a cold-cache worktree under `offline-verify` confinement.
 */
async function runColdFullVerification(
  ctx: PipelineContext,
  commitOid: string,
  treeOid: string,
  scopeLabel: string,
  parentSpanId?: string,
): Promise<FullVerifyOutcome> {
  return runWithSpan(
    ctx,
    {
      stage: 4,
      kind: 'stage4-verify',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Cold full verification (${scopeLabel})`,
      meta: { scopeLabel },
    },
    () => runColdFullVerificationImpl(ctx, commitOid, treeOid, scopeLabel),
  );
}

async function runColdFullVerificationImpl(
  ctx: PipelineContext,
  commitOid: string,
  treeOid: string,
  scopeLabel: string,
): Promise<FullVerifyOutcome> {
  // Cold-cache worktree: explicitly omit cacheSeed and cacheKey!
  const lease = await ctx.worktreePool.acquire(commitOid, {
    leaseId: `stage4-${scopeLabel}-${randomUUID().slice(0, 8)}`,
  });

  try {
    const steps: BoundGateStep[] = [];
    const offline = ctx.spec.verification.offlineVerify;

    if (ctx.spec.target.commands.build) {
      steps.push(
        bindGate(
          createCommandGate({
            name: `${scopeLabel}-build`,
            tier: 3,
            kind: 'build',
            command: applyOfflineVerifyFlag(
              ctx.spec.target.language,
              ctx.spec.target.commands.build,
              offline,
              ctx.spec.languages,
            ),
            cwd: lease.path,
            sandbox: ctx.sandbox,
            writableRoots: [lease.path],
            timeoutMs: ctx.spec.verification.commandTimeoutMs,
            signal: ctx.signal,
            targetLanguage: ctx.spec.target.language,
            customPacks: ctx.spec.languages,
          }),
          { treeOid },
          { gateKind: 'build' },
        ),
      );
    }

    if (ctx.spec.target.commands.lint) {
      steps.push(
        bindGate(
          createCommandGate({
            name: `${scopeLabel}-lint`,
            tier: 3,
            kind: 'lint',
            command: applyOfflineVerifyFlag(
              ctx.spec.target.language,
              ctx.spec.target.commands.lint,
              offline,
              ctx.spec.languages,
            ),
            cwd: lease.path,
            sandbox: ctx.sandbox,
            writableRoots: [lease.path],
            timeoutMs: ctx.spec.verification.commandTimeoutMs,
            signal: ctx.signal,
            targetLanguage: ctx.spec.target.language,
            customPacks: ctx.spec.languages,
            relaxDeadCode: false,
          }),
          { treeOid },
          { gateKind: 'lint' },
        ),
      );
    }

    if (ctx.spec.target.commands.test) {
      steps.push(
        bindGate(
          createCommandGate({
            name: `${scopeLabel}-test`,
            tier: 3,
            kind: 'test',
            command: applyOfflineVerifyFlag(
              ctx.spec.target.language,
              ctx.spec.target.commands.test,
              offline,
              ctx.spec.languages,
            ),
            cwd: lease.path,
            sandbox: ctx.sandbox,
            writableRoots: [lease.path],
            timeoutMs: ctx.spec.verification.commandTimeoutMs,
            signal: ctx.signal,
            targetLanguage: ctx.spec.target.language,
            customPacks: ctx.spec.languages,
          }),
          { treeOid },
          { gateKind: 'test', waiverScope: 'stage4' },
        ),
      );
    }

    const hasOperatorOracle = Boolean(
      ctx.spec.oracle.verifyCommand
      || ctx.spec.oracle.differentialCommand
      || ctx.spec.oracle.policyCommand,
    );
    let operatorOraclePassed = false;
    let synthesizedOracleVerified = false;

    if (hasOperatorOracle) {
      const baselineDir = ctx.oracleBaselineDir ?? join(ctx.stateDir, 'oracle-baseline');
      steps.push({
        name: `${scopeLabel}-oracle`,
        tier: 3,
        gateKind: 'oracle',
        run: () =>
          ctx.oracleRunner.verifyTarget(lease.path, baselineDir, {
            treeOid,
            mode: 'full',
            sourceRoot: ctx.spec.source.path,
            requireBaselineManifest: ctx.hasCapturedBaseline ?? false,
            signal: ctx.signal,
          }),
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
            writableRoots: [lease.path],
            readableRoots: [baselineDir, lease.path, ctx.spec.source.path],
            env: {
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
  parentSpanId?: string,
): Promise<GateResult> {
  return runWithSpan(
    ctx,
    {
      stage: 4,
      kind: 'stage4-audit',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Cross-unit audit (${scopeLabel})`,
      meta: { scopeLabel },
    },
    () => runCrossUnitAuditImpl(ctx, commitOid, treeOid, scopeLabel),
  );
}

async function runCrossUnitAuditImpl(
  ctx: PipelineContext,
  commitOid: string,
  treeOid: string,
  scopeLabel: string,
): Promise<GateResult> {
  const generation = ctx.getGeneration();
  const lease = await ctx.worktreePool.acquire(commitOid, {
    leaseId: `stage4-audit-${scopeLabel}-${randomUUID().slice(0, 8)}`,
  });
  try {
    const start = Date.now();
    const routedAuditObs = ctx.obligationLedger
      .list({ kind: 'audit-debt', status: 'open' })
      .filter((o) => o.id.startsWith('routed-audit:'));
    const extraSections: Record<string, string> = {
      'Cross-Unit Final Audit Scope': `Audit cross-unit boundaries, build profiles, assets, and end-to-end parity on exact tree ${treeOid}`,
    };
    if (routedAuditObs.length > 0) {
      extraSections['Routed Out-of-Unit Findings Requiring Verification'] = routedAuditObs
        .map((o) => `- \`${o.id}\`${o.unitId ? ` (unit: ${o.unitId})` : ''}: ${o.subject}`)
        .join('\n');
    }
    const prompt = await ctx.promptAssembler.assemble({
      role: 'auditor',
      taskContext: {
        obligations: ctx.obligationLedger.list(),
        extraSections,
      },
    });
    ctx.progress.notify();
    const launched = await ctx.launcher.launch({
      role: 'auditor',
      stage: 'stage4',
      generation,
      prompt,
      cwd: lease.path,
      readOnlyDirs: [lease.path, ctx.spec.source.path],
      attempt: 1,
      mcpServers: ctx.getMcpServers(),
      signal: ctx.signal,
    });

    const rawResult: GateResult = launched.ok
      ? auditorOutputToGateResult(
          `${scopeLabel}-cross-unit-audit`,
          3,
          treeOid,
          Date.now() - start,
          launched.output,
        )
      : {
          gateName: `${scopeLabel}-cross-unit-audit`,
          tier: 3,
          passed: false,
          treeOid,
          durationMs: Date.now() - start,
          findings: [
            {
              id: `${scopeLabel}-cross-unit-audit:error`,
              severity: 'critical',
              category: 'audit-error',
              message: launched.error,
            },
          ],
          evidence: { gateKind: 'semantic-audit', status: 'failed' },
        };

    const runner = new GateRunner({ waivers: ctx.spec.policy.waivers });
    const enforced = await runner.runAll(treeOid, [
      {
        name: rawResult.gateName,
        tier: 3,
        gateKind: 'semantic-audit',
        run: async () => rawResult,
      },
    ]);
    recordStage4Gates(ctx, generation, scopeLabel, enforced.results);
    return enforced.results[0]!;
  } finally {
    await lease.release();
  }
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
  const baseCommit = await ctx.gitRepo.getTipCommit();
  const baseTree = await ctx.gitRepo.getCommitTree(baseCommit);

  const lease = await ctx.worktreePool.acquire(baseCommit, {
    leaseId: `stage4-${role}-${randomUUID().slice(0, 8)}`,
  });

  try {
    const prompt = await ctx.promptAssembler.assemble({
      role,
      taskContext: {
        extraSections: {
          'Finalization Scope': description,
        },
      },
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
      attempt: 1,
      mcpServers: ctx.getMcpServers(),
      signal: ctx.signal,
    });

    if (!launched.ok) {
      throw new Error(`Stage 4 ${role} failed: ${launched.error}`);
    }

    const nextTree = await ctx.gitRepo.writeTreeFromDir(lease.path, ctx.excludeMatcher);
    let activeCommit = baseCommit;
    let activeTree = baseTree;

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

    // Re-verify ALL build, lint, test, and oracle gates on the exact resulting tree
    const verifyOutcome = await runColdFullVerification(
      ctx,
      activeCommit,
      activeTree,
      `final-${role}`,
      roleSpanId,
    );
    if (!verifyOutcome.passed) {
      const pack = buildDiagnosticPack(verifyOutcome.results);
      throw new Error(`Stage 4 post-${role} verification failed: ${pack.summary}`);
    }

    return { commitOid: activeCommit, treeOid: activeTree, verifyOutcome };
  } finally {
    await lease.release();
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

  // 1. Cold-cache full verification + iterative full-workspace convergence loop (re-running ALL gates!)
  const stage4DiagRoot = join(ctx.stateDir, 'stage4-diagnostics', randomUUID().slice(0, 8));
  let lastVerifiedTree: string | undefined;
  let previousFailureSig: Stage4FailureSignature | undefined;
  let consecutiveZeroEditRounds = 0;
  let consecutiveSameFailureWithEdits = 0;
  let previousStallReminder: string | undefined;

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const roundStatus = await runWithSpan(
        ctx,
        {
          stage: 4,
          kind: 'stage4-round',
          ...(stageSpanId ? { parentSpanId: stageSpanId } : {}),
          label: `Stage 4 round ${attempt}/${maxAttempts}`,
          meta: { attempt, maxAttempts },
        },
        async (roundSpanId): Promise<'passed' | 'continue'> => {
          verifiedCommit = await ctx.gitRepo.getTipCommit();
          verifiedTree = await ctx.gitRepo.getCommitTree(verifiedCommit);

          if (!verifyOutcome || lastVerifiedTree !== verifiedTree) {
            verifyOutcome = await runColdFullVerification(
              ctx,
              verifiedCommit,
              verifiedTree,
              'verified',
              roundSpanId,
            );
            lastVerifiedTree = verifiedTree;
            await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
            if (verifyOutcome.passed) return 'passed';

            const currentSig = computeStage4FailureSignature(verifyOutcome.results);
            if (previousFailureSig) {
              if (currentSig.signature === previousFailureSig.signature) {
                consecutiveSameFailureWithEdits += 1;
                ctx.logger.warn(
                  `Stage 4 round ${attempt}/${maxAttempts} produced identical failure signature after edits (${currentSig.signature}; ${currentSig.failedGateCount} failed gate(s), ${currentSig.totalUniqueFindings} finding(s)) — unchanged-failure ${consecutiveSameFailureWithEdits}/${MAX_STAGE4_SAME_FAILURE_WITH_EDITS}`,
                );
                if (consecutiveSameFailureWithEdits >= MAX_STAGE4_SAME_FAILURE_WITH_EDITS) {
                  const stallPack = buildDiagnosticPack(verifyOutcome.results);
                  throw new Error(
                    `Stage 4 convergence stalled after ${consecutiveSameFailureWithEdits} consecutive edit round(s) with identical failure signature (round ${attempt}/${maxAttempts}): ${stallPack.summary}`,
                  );
                }
              } else {
                ctx.logger.info(
                  `Stage 4 round ${attempt}/${maxAttempts} progressed: ${previousFailureSig.failedGateCount} -> ${currentSig.failedGateCount} failed gate(s), ${previousFailureSig.totalUniqueFindings} -> ${currentSig.totalUniqueFindings} finding(s)`,
                );
                consecutiveSameFailureWithEdits = 0;
              }
            }
            previousFailureSig = currentSig;
          }

          const pack = buildDiagnosticPack(verifyOutcome.results);
          if (attempt >= maxAttempts) {
            throw new Error(
              `Stage 4 cold-cache verification failed after ${maxAttempts} attempt(s): ${pack.summary}`,
            );
          }

          ctx.logger.warn(
            `Stage 4 verification failed (round ${attempt}/${maxAttempts}); invoking full-workspace resolver`,
          );

          await runWithSpan(
            ctx,
            {
              stage: 4,
              kind: 'stage4-resolver',
              ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
              label: `Stage 4 resolver round ${attempt}`,
              meta: { attempt },
            },
            async () => {
              // Persist full untruncated verification/oracle diagnostics in a read-only scratch directory
              // outside the worktree so `writeTreeFromDir` can never commit scratch logs into the target repo.
              const roundDiagDir = join(stage4DiagRoot, `round-${attempt}`);
              await ensureDir(roundDiagDir);
              const diagLogPath = join(roundDiagDir, 'verification-output.log');
              await writeFile(diagLogPath, formatFullStage4Diagnostics(verifyOutcome!.results), 'utf-8');

              const extraSections: Record<string, string> = {
                'Stage 4 Full-Workspace Repair Contract': [
                  'You have write access to **ALL compilation units and packages** in this Stage 4 workspace.',
                  '**There is NO `ApiEvolutionCoordinator` in Stage 4 — DO NOT emit `apiChangeRequest`!** Edit upstream and downstream units directly.',
                  'For multi-subsystem repairs, land clean compiling incremental progress and note remaining work in `summary` for the next round.',
                ].join('\n'),
                'Full Untruncated Verification Log': `Read-only full verification/oracle output: \`${diagLogPath}\`. Inspect it directly if the summary below is truncated.`,
              };

              const openAuditDebt = ctx.obligationLedger.list({ kind: 'audit-debt', status: 'open' });
              if (openAuditDebt.length > 0) {
                const debtLogPath = join(roundDiagDir, 'open-audit-debt.md');
                const formattedDebt = formatOpenAuditDebtSummary(openAuditDebt, debtLogPath);
                if (formattedDebt.truncated) {
                  await writeFile(debtLogPath, formattedDebt.full, 'utf-8');
                }
                extraSections['Open Audit-Debt Obligations'] = formattedDebt.inline;
              }

              if (previousStallReminder) {
                extraSections['Previous Round Stall Reminder'] = previousStallReminder;
                previousStallReminder = undefined;
              }

              const repairLease = await ctx.worktreePool.acquire(verifiedCommit, {
                leaseId: `stage4-resolver-a${attempt}-${randomUUID().slice(0, 6)}`,
                cacheSeed: ctx.languagePack.cacheSeed,
                cacheKey: ctx.cacheKey,
              });
              if (repairLease.cacheDir) {
                await ensureDir(repairLease.cacheDir);
              }

              try {
                const prompt = await ctx.promptAssembler.assemble({
                  role: 'resolver',
                  taskContext: {
                    extraSections,
                  },
                  diagnosticPack: {
                    attempt,
                    reason: `Stage 4 full verification / oracle failed (round ${attempt}/${maxAttempts})`,
                    commandOutput: pack.commandOutput ?? pack.summary,
                    findings: pack.findings.map((f) => ({
                      id: f.id,
                      severity: f.severity,
                      category: f.category,
                      message: f.message,
                      ...(f.filePath ? { filePath: f.filePath } : {}),
                      ...(f.line !== undefined ? { line: f.line } : {}),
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
                  attempt,
                  mcpServers: ctx.getMcpServers(),
                  signal: ctx.signal,
                  extraEnv: repairLease.env,
                });
                if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
                  throw new Error(`Stage 4 resolver cancelled on attempt ${attempt}: ${resolved.error}`);
                }
                const canPreservePartial =
                  !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
                if (!resolved.ok && !canPreservePartial) {
                  throw new Error(`Stage 4 resolver failed on attempt ${attempt}: ${resolved.error}`);
                }

                const resolverOut = resolved.ok ? resolved.output : resolved.output!;
                const emittedApiReq = Boolean(resolverOut.apiChangeRequest);
                const repairedTree = await ctx.gitRepo.writeTreeFromDir(
                  repairLease.path,
                  ctx.excludeMatcher,
                );
                if (repairedTree !== verifiedTree) {
                  consecutiveZeroEditRounds = 0;
                  const diffs = await ctx.gitRepo.diffTrees(verifiedTree, repairedTree);
                  const promoted = await ctx.gitRepo.promote(ctx.ledger, {
                    generation,
                    planHash: runPlanHash,
                    kind: 'repair',
                    expectedParentCommit: verifiedCommit,
                    resultTreeOid: repairedTree,
                    authoredDelta: {
                      added: diffs.filter((d) => d.status === 'A').map((d) => d.path),
                      modified: diffs.filter((d) => d.status === 'M' || d.status === 'T').map((d) => d.path),
                      deleted: diffs.filter((d) => d.status === 'D').map((d) => d.path),
                    },
                    subject: `aamf: stage4 repair attempt ${attempt}`,
                  });
                  verifiedCommit = promoted.commitOid;
                  verifiedTree = promoted.treeOid;
                  if (emittedApiReq) {
                    ctx.logger.warn(
                      `Stage 4 resolver round ${attempt} emitted apiChangeRequest (unsupported in Stage 4); ignoring request and promoting ${diffs.length} workspace file edit(s)`,
                    );
                    previousStallReminder =
                      'Your previous round emitted `apiChangeRequest`, which is ignored in Stage 4. Edit upstream and downstream units directly in this worktree.';
                  } else if (!resolved.ok) {
                    ctx.logger.info(
                      `Stage 4 resolver round ${attempt} reported partial progress (status=${resolverOut.status}); promoted ${diffs.length} workspace file edit(s) for next convergence round`,
                    );
                  }
                } else {
                  consecutiveZeroEditRounds += 1;
                  ctx.logger.warn(
                    emittedApiReq
                      ? `Stage 4 resolver round ${attempt} emitted apiChangeRequest (unsupported in Stage 4) with zero file edits — stall ${consecutiveZeroEditRounds}/${MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS}`
                      : `Stage 4 resolver round ${attempt} produced zero file edits — stall ${consecutiveZeroEditRounds}/${MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS}`,
                  );
                  previousStallReminder = emittedApiReq
                    ? 'Your previous round emitted `apiChangeRequest` with zero file edits. There is NO ApiEvolutionCoordinator in Stage 4 — edit all required units directly in this worktree.'
                    : 'Your previous round produced zero file edits. Apply concrete compiling fixes directly across the workspace.';
                  if (consecutiveZeroEditRounds >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
                    throw new Error(
                      `Stage 4 convergence stalled after ${consecutiveZeroEditRounds} consecutive zero-edit round(s) (round ${attempt}/${maxAttempts}): ${pack.summary}`,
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
        },
      );
      if (roundStatus === 'passed') break;
    }
  } finally {
    await rm(stage4DiagRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  // 2. Cross-unit auditor + Obligation Ledger closure -> safe/verified
  //    Run cross-unit audit FIRST so routed out-of-unit findings (`routed-audit:*`)
  //    are verified and discharged when Stage 4's cross-unit audit passes (Issue 7),
  //    while provisional unit `audit-debt:<unitId>:*` remains gated on differential oracle or waiver.
  const verifiedAudit = await runCrossUnitAudit(
    ctx,
    verifiedCommit,
    verifiedTree,
    'verified',
    stageSpanId,
  );
  if (!verifiedAudit.passed) {
    const pack = buildDiagnosticPack([verifiedAudit]);
    throw new Error(`Stage 4 cross-unit audit failed before safe/verified: ${pack.summary}`);
  }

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

    // Bind cross-unit audit evidence to exact finalTree if finalization mutated the tree
    if (finalTree !== verifiedTree) {
      const finalAudit = await runCrossUnitAudit(ctx, finalCommit, finalTree, 'final', stageSpanId);
      if (!finalAudit.passed) {
        const pack = buildDiagnosticPack([finalAudit]);
        throw new Error(`Stage 4 final cross-unit audit failed: ${pack.summary}`);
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
