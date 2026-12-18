/**
 * Sandboxed golden/differential oracle runner, frozen baseline integrity
 * verification, optional mutation validation, and assurance
 * level classification.
 * @module verification/oracle
 */

import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { isShellSafePackageName } from '../languages/unit-manifest.js';
import type { AssuranceLevel, GateFinding, GateResult, SandboxExecutor, SandboxExecResult } from '../spec/contracts.js';
import type { OracleSpec } from '../spec/schema.js';
import { atomicWrite, ensureDir, isPathInsideRoot, readJson } from '../util/fs.js';
import type { ExcludeMatcher, WorkspaceGitRepo } from '../workspace/git-repo.js';
import type { ClosureReport } from './obligation-ledger.js';
import { readStructuredGateFindings } from './structured-findings.js';

export const BASELINE_MANIFEST_FILENAME = '.aamf-baseline-manifest.json';

export function isOracleGateName(name: string): boolean {
  return name === 'oracle-verify' || name === 'oracle' || name.endsWith('-oracle');
}

export interface BaselineManifest {
  readonly version: 1;
  readonly sourceRoot: string;
  readonly sourceFingerprint: string;
  readonly capturedAt: string;
  readonly files: Readonly<Record<string, string>>;
  readonly manifestHash: string;
}

export interface CaptureBaselineOptions {
  readonly sourceFingerprint: string;
  readonly agentWritableRoots?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly allowEmptyBaseline?: boolean;
}

export interface BaselineCaptureResult {
  readonly passed: boolean;
  readonly baselineDir: string;
  readonly manifestPath: string;
  readonly manifest?: BaselineManifest;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

export interface BaselineIntegrityResult {
  readonly valid: boolean;
  readonly manifestHash?: string;
  readonly sourceRoot?: string;
  readonly sourceFingerprint?: string;
  readonly fileCount: number;
  readonly reasons: readonly string[];
}

export interface VerifyTargetOptions {
  readonly treeOid: string;
  readonly mode?: 'full' | 'unit' | 'slice';
  readonly unitId?: string;
  readonly sourceRoot?: string;
  readonly sourceFingerprint?: string;
  readonly mutationWorkspace?: {
    readonly leaseRoot: string;
    readonly gitRepo: Pick<WorkspaceGitRepo, 'materializeTreeToDir' | 'writeTreeFromDir'>;
    readonly excludeMatcher: ExcludeMatcher;
  };
  readonly includePolicy?: boolean;
  readonly requireBaselineManifest?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly writableRoots?: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onCommandComplete?: (label: string) => Promise<void>;
}

const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const computeManifestHash = ({ sourceRoot, sourceFingerprint, files }: Pick<BaselineManifest, 'sourceRoot' | 'sourceFingerprint' | 'files'>): string =>
  sha256Hex(JSON.stringify([sourceRoot, sourceFingerprint, Object.keys(files).sort().map((key) => [key, files[key]])]));
const summarizeOutput = (stdout: string, stderr: string, maxChars = 1500): string => {
  const text = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n') || '(no output)';
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n... (truncated)` : text;
};

async function hashDirectoryFiles(rootDir: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      const rel = relative(rootDir, fullPath).replaceAll('\\', '/');
      if (rel === BASELINE_MANIFEST_FILENAME) continue;
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.isFile()) result[rel] = sha256Hex(await readFile(fullPath));
    }
  };
  await walk(rootDir);
  return result;
}

/** Verify frozen baseline manifest SHA-256 integrity (no modified, missing, or injected files). */
export async function verifyBaselineIntegrity(
  baselineDir: string,
  expectedSource?: { readonly sourceRoot?: string; readonly sourceFingerprint?: string },
): Promise<BaselineIntegrityResult> {
  const resolved = resolve(baselineDir);
  const manifestPath = join(resolved, BASELINE_MANIFEST_FILENAME);
  let manifest: BaselineManifest;
  try {
    manifest = await readJson<BaselineManifest>(manifestPath);
  } catch (err) {
    return { valid: false, fileCount: 0, reasons: [`missing or unreadable baseline manifest '${manifestPath}': ${err instanceof Error ? err.message : String(err)}`] };
  }
  if (manifest.version !== 1 || !manifest.files || typeof manifest.files !== 'object'
    || typeof manifest.sourceRoot !== 'string' || !manifest.sourceRoot
    || typeof manifest.sourceFingerprint !== 'string' || !manifest.sourceFingerprint) {
    return { valid: false, fileCount: 0, reasons: ['invalid baseline manifest structure'] };
  }
  const reasons: string[] = [];
  if (expectedSource && (!expectedSource.sourceRoot || manifest.sourceRoot !== resolve(expectedSource.sourceRoot)
    || manifest.sourceFingerprint !== expectedSource.sourceFingerprint)) {
    reasons.push('Golden baseline does not match the indexed source; recapture it before verification');
  }
  if (manifest.manifestHash !== computeManifestHash(manifest)) {
    reasons.push('baseline manifest hash mismatch (manifest tampered)');
  }
  let actualFiles: Record<string, string>;
  try {
    actualFiles = await hashDirectoryFiles(resolved);
  } catch (err) {
    return { valid: false, fileCount: 0, reasons: [`failed reading baseline directory: ${err instanceof Error ? err.message : String(err)}`] };
  }
  for (const [relPath, expectedHash] of Object.entries(manifest.files)) {
    const actualHash = actualFiles[relPath];
    if (actualHash === undefined) reasons.push(`baseline file missing: '${relPath}'`);
    else if (actualHash !== expectedHash) reasons.push(`baseline file tampered: '${relPath}'`);
  }
  for (const relPath of Object.keys(actualFiles)) {
    if (!(relPath in manifest.files)) reasons.push(`unexpected file injected into frozen baseline: '${relPath}'`);
  }
  return {
    valid: reasons.length === 0,
    manifestHash: manifest.manifestHash,
    sourceRoot: manifest.sourceRoot,
    sourceFingerprint: manifest.sourceFingerprint,
    fileCount: Object.keys(manifest.files).length,
    reasons,
  };
}

const SCRIPT_TOKEN_RE = /(?:^|\s)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/g;

function extractOracleReadablePaths(command: string, cwd: string, env: Readonly<Record<string, string | undefined>>): string[] {
  const expanded = command.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (match, name: string) => env[name] ?? match);
  const paths = new Set<string>();
  for (const m of expanded.matchAll(SCRIPT_TOKEN_RE)) {
    const token = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!token || token.startsWith('-') || !token.includes('/')) continue;
    if (/\.(?:m?js|cjs|ts|sh|py|rb|pl|tcl)$/i.test(token)) {
      paths.add(resolve(cwd, token));
    }
  }
  return [...paths];
}

/** Sandboxed golden & differential oracle runner (`profile: 'offline-verify'`). */
export class OracleRunner {
  private readonly sandbox: SandboxExecutor;
  private readonly oracle: OracleSpec;
  private readonly defaultTimeoutMs: number;

  constructor(sandbox: SandboxExecutor, oracle: OracleSpec, defaultTimeoutMs = 300_000) {
    this.sandbox = sandbox;
    this.oracle = oracle;
    this.defaultTimeoutMs = oracle.timeoutMs ?? defaultTimeoutMs;
  }

  async captureGoldenBaseline(sourceRoot: string, baselineDir: string, opts: CaptureBaselineOptions): Promise<BaselineCaptureResult> {
    const start = Date.now();
    const resolvedSource = resolve(sourceRoot);
    const resolvedBaseline = resolve(baselineDir);
    const manifestPath = join(resolvedBaseline, BASELINE_MANIFEST_FILENAME);
    const fail = (error: string, stdout = '', stderr = '', durationMs = Date.now() - start): BaselineCaptureResult =>
      ({ passed: false, baselineDir: resolvedBaseline, manifestPath, durationMs, stdout, stderr, error });

    if (!this.oracle.captureCommand) return fail('oracle.captureCommand is not configured');

    if (!opts.sourceFingerprint) return fail('Golden baseline requires a source fingerprint');
    for (const parent of [resolvedSource, ...(opts.agentWritableRoots ?? []).map((p) => resolve(p))]) {
      if (isPathInsideRoot(parent, resolvedBaseline) || isPathInsideRoot(resolvedBaseline, parent)) {
        return fail(`golden baseline directory '${resolvedBaseline}' must be isolated outside '${parent}'`);
      }
    }

    await ensureDir(resolvedBaseline);
    const captureEnv = { ...opts.env, AAMF_SOURCE_PATH: resolvedSource, AAMF_ORACLE_DIR: resolvedBaseline };
    const scriptReads = extractOracleReadablePaths(this.oracle.captureCommand, resolvedSource, captureEnv);
    const res = await this.sandbox.exec({
      command: this.oracle.captureCommand,
      shell: true,
      cwd: resolvedSource,
      profile: 'offline-verify',
      writableRoots: [resolvedBaseline],
      readableRoots: [resolvedSource, ...scriptReads],
      env: captureEnv,
      timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
      signal: opts.signal,
    });
    if (res.exitCode !== 0 || res.timedOut || res.cancelled) {
      return fail(res.timedOut ? `oracle capture timed out after ${res.durationMs}ms` : `oracle capture failed (exit code ${res.exitCode}): ${summarizeOutput(res.stdout, res.stderr)}`, res.stdout, res.stderr, res.durationMs);
    }

    const files = await hashDirectoryFiles(resolvedBaseline);
    if (Object.keys(files).length === 0 && !opts.allowEmptyBaseline) {
      return fail('oracle capture produced zero baseline artifact files', res.stdout, res.stderr);
    }

    const contents = { sourceRoot: resolvedSource, sourceFingerprint: opts.sourceFingerprint, files };
    const manifest: BaselineManifest = { version: 1, ...contents, capturedAt: new Date().toISOString(), manifestHash: computeManifestHash(contents) };
    await atomicWrite(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    return { passed: true, baselineDir: resolvedBaseline, manifestPath, manifest, durationMs: Date.now() - start, stdout: res.stdout, stderr: res.stderr };
  }

  async verifyTarget(targetDir: string, baselineDir: string, opts: VerifyTargetOptions): Promise<GateResult> {
    const start = Date.now();
    const resolvedTarget = resolve(targetDir);
    const resolvedBaseline = resolve(baselineDir);
    const mode = opts.mode ?? 'full';
    const tier = mode === 'unit' || mode === 'slice' ? 2 : 3;
    const gateName =
      mode === 'slice'
        ? `oracle-slice:${opts.unitId ?? 'default'}`
        : mode === 'unit'
          ? `oracle-unit:${opts.unitId ?? 'default'}`
          : 'oracle-verify';

    let baselineManifestHash: string | undefined;
    if (this.oracle.captureCommand || (opts.requireBaselineManifest ?? true)) {
      const integrity = await verifyBaselineIntegrity(resolvedBaseline, opts);
      if (!integrity.valid) {
        return {
          gateName,
          tier,
          passed: false,
          treeOid: opts.treeOid,
          durationMs: Date.now() - start,
          findings: integrity.reasons.map((message, idx) => ({ id: `${gateName}:baseline-tampered:${idx}`, severity: 'critical' as const, category: 'baseline-tampered', message })),
          evidence: { gateKind: 'oracle', mode, baselineIntegrityValid: false },
        };
      }
      baselineManifestHash = integrity.manifestHash;
    }

    const commands: Array<{ label: string; command: string }> = [];
    if (mode === 'slice') {
      const sliceCmd = opts.unitId ? this.oracle.sliceCommands?.[opts.unitId] : undefined;
      if (sliceCmd) {
        if (opts.unitId && !isShellSafePackageName(opts.unitId)) {
          return { gateName, tier, passed: false, treeOid: opts.treeOid, durationMs: Date.now() - start, findings: [{ id: `${gateName}:unsafe-unit-id`, severity: 'critical', category: 'oracle-config-error', message: `Unsafe unitId '${opts.unitId}' for oracle slice command` }] };
        }
        commands.push({ label: 'slice', command: sliceCmd.replaceAll('{unit}', opts.unitId!) });
      }
    } else if (mode === 'unit') {
      if (this.oracle.unitCommand) {
        if (opts.unitId && !isShellSafePackageName(opts.unitId)) {
          return { gateName, tier, passed: false, treeOid: opts.treeOid, durationMs: Date.now() - start, findings: [{ id: `${gateName}:unsafe-unit-id`, severity: 'critical', category: 'oracle-config-error', message: `Unsafe unitId '${opts.unitId}' for oracle unit command` }] };
        }
        commands.push({ label: 'unit', command: opts.unitId ? this.oracle.unitCommand.replaceAll('{unit}', opts.unitId) : this.oracle.unitCommand });
      }
    } else {
      if (opts.includePolicy !== false && this.oracle.policyCommand) commands.push({ label: 'policy', command: this.oracle.policyCommand });
      if (this.oracle.verifyCommand) commands.push({ label: 'verify', command: this.oracle.verifyCommand });
      if (this.oracle.differentialCommand) commands.push({ label: 'differential', command: this.oracle.differentialCommand });
    }

    if (commands.length === 0) {
      return { gateName, tier, passed: false, treeOid: opts.treeOid, durationMs: Date.now() - start, findings: [{ id: `${gateName}:no-command`, severity: 'critical', category: 'oracle-unconfigured', message: `No oracle verification command configured for mode '${mode}'` }], evidence: { gateKind: 'oracle', mode, commandsRun: [] } };
    }

    const findings: GateFinding[] = [];
    let opaqueFailure = false;
    const outputs: Record<string, { effectiveCommand: string; exitCode: number; stdout: string; stderr: string }> = {};
    const execute = async (command: string, cwd: string): Promise<SandboxExecResult> => {
      const candidate = cwd === resolvedTarget;
      const cmdEnv = {
        ...(candidate ? opts.env : {}),
        ...(opts.sourceRoot ? { AAMF_SOURCE_PATH: resolve(opts.sourceRoot) } : {}),
        AAMF_TARGET_PATH: cwd,
        AAMF_ORACLE_DIR: resolvedBaseline,
        ...(opts.unitId ? { AAMF_UNIT_ID: opts.unitId } : {}),
      };
      return this.sandbox.exec({
        command,
        shell: true,
        cwd,
        profile: 'offline-verify',
        writableRoots: candidate ? [...new Set([cwd, ...(opts.writableRoots ?? []).map((p) => resolve(p))])] : [cwd],
        readableRoots: [resolvedBaseline, cwd, ...(opts.sourceRoot ? [resolve(opts.sourceRoot)] : []),
          ...extractOracleReadablePaths(command, cwd, cmdEnv)],
        env: cmdEnv,
        timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
        signal: opts.signal,
      });
    };

    for (const item of commands) {
      const res = await execute(item.command, resolvedTarget);
      outputs[item.label] = { effectiveCommand: item.command, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
      try {
        await opts.onCommandComplete?.(item.label);
      } catch (cause) {
        findings.push({
          id: `${gateName}:${item.label}-workspace-mutated`,
          severity: 'critical',
          category: 'oracle-workspace-mutated',
          message: `Oracle '${item.label}' changed the verified deliverable tree: ${cause instanceof Error ? cause.message : String(cause)}`,
        });
        break;
      }
      const reported = res.timedOut || res.cancelled || res.signal ? []
        : readStructuredGateFindings(res.stdout, 'AAMF_ORACLE_FINDINGS_V1', `${gateName}:${item.label}`);
      findings.push(...reported);
      if (res.timedOut || res.cancelled || res.signal || (res.exitCode !== 0 && !reported.some((f) => f.severity === 'critical' || f.severity === 'major'))) {
        opaqueFailure ||= res.exitCode !== 0 && !res.timedOut && !res.cancelled && !res.signal;
        findings.push({
          id: `${gateName}:${item.label}-failed`,
          severity: 'critical',
          category: res.timedOut && !res.cancelled ? 'oracle-command-timeout' : `oracle-${item.label}-failure`,
          message: res.timedOut ? `Oracle '${item.label}' timed out (${res.durationMs}ms)` : `Oracle '${item.label}' failed (exit ${res.exitCode}): ${summarizeOutput(res.stdout, res.stderr)}`,
        });
      }
    }

    const mutationCommand = mode === 'full' ? this.oracle.mutationCommand : undefined;
    if (mutationCommand && findings.every((f) => f.severity === 'minor') && !opts.signal?.aborted) {
      const checks = commands.filter(({ label }) => label === 'verify' || label === 'differential');
      const error = await this.checkMutation(opts, mutationCommand, checks, execute).catch((cause: unknown) => {
        if (opts.signal?.aborted) throw cause;
        return `Mutation workspace failed: ${cause instanceof Error ? cause.message : String(cause)}`;
      });
      if (error) {
        findings.push({ id: `${gateName}:mutation`, severity: 'critical', category: 'oracle-mutation-invalid', message: error });
      }
    }

    return {
      gateName,
      tier,
      passed: findings.every((f) => f.severity === 'minor') && !opts.signal?.aborted,
      treeOid: opts.treeOid,
      durationMs: Date.now() - start,
      findings,
      evidence: {
        gateKind: 'oracle', mode, baselineManifestHash, commandsRun: commands.map((c) => c.label), outputs, opaqueFailure,
      },
    };
  }

  private async checkMutation(
    opts: VerifyTargetOptions,
    mutationCommand: string,
    checks: readonly { label: string; command: string }[],
    execute: (command: string, cwd: string) => Promise<SandboxExecResult>,
  ): Promise<string | undefined> {
    if (!opts.mutationWorkspace || !checks.length) return 'Mutation validation requires a disposable workspace and a behavioral check';
    const { leaseRoot, gitRepo, excludeMatcher } = opts.mutationWorkspace;
    const interrupted = (res: SandboxExecResult) => res.cancelled || res.timedOut || res.signal || opts.signal?.aborted;
    const clean = await mkdtemp(join(leaseRoot, 'oracle-clean-'));
    try {
      await gitRepo.materializeTreeToDir(opts.treeOid, clean);
      // A clean copy must pass without the candidate's build cache before a failure can be evidence.
      for (const check of checks) {
        const res = await execute(check.command, clean);
        if (interrupted(res) || res.exitCode !== 0) {
          return `Oracle '${check.label}' failed on the unmodified control: ${summarizeOutput(res.stdout, res.stderr)}`;
        }
      }
      if (await gitRepo.writeTreeFromDir(clean, excludeMatcher) !== opts.treeOid) {
        return 'Oracle modified the unmutated control tree';
      }
    } finally {
      await rm(clean, { recursive: true, force: true });
    }
    // Do not carry even excluded build outputs from the positive control.
    const dir = await mkdtemp(join(leaseRoot, 'oracle-mutation-'));
    try {
      await gitRepo.materializeTreeToDir(opts.treeOid, dir);
      const mutation = await execute(mutationCommand, dir);
      if (interrupted(mutation) || mutation.exitCode !== 0) {
        return `Mutation command failed (exit ${mutation.exitCode}): ${summarizeOutput(mutation.stdout, mutation.stderr)}`;
      }
      if (await gitRepo.writeTreeFromDir(dir, excludeMatcher) === opts.treeOid) {
        return 'Mutation command made no change to the deliverable tree';
      }
      let rejected = false;
      for (const check of checks) {
        const res = await execute(check.command, dir);
        if (interrupted(res) || (res.exitCode !== 0 && res.exitCode !== 1)) {
          return `Oracle '${check.label}' could not evaluate the mutation (exit ${res.exitCode}): ${summarizeOutput(res.stdout, res.stderr)}`;
        }
        if (res.exitCode === 1) rejected = true;
      }
      return rejected ? undefined : 'Behavioral oracle accepted the deliberately mutated target';
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

// ─── Assurance Level Classification ──────────────────────────────────────────

export interface AssuranceLevelInput {
  readonly verificationProfileId: string;
  readonly finalTreeOid: string;
  readonly gateResults: readonly GateResult[];
  readonly obligationClosure: ClosureReport;
  readonly operatorOraclePassed?: boolean;
  /** Number of provisional units with unwaived open audit debt. */
  readonly openAuditDebtUnits?: readonly string[];
  /** Settled audit-debt obligation IDs; each explicitly supersedes the audit finding whose ID it ends with. */
  readonly settledAuditDebtIds?: readonly string[];
}

export interface AssuranceLevelExplanation {
  readonly level: AssuranceLevel;
  readonly reasons: readonly string[];
}

export function isPassingBehavioralOracle(
  row: Pick<GateResult, 'passed' | 'deferred' | 'evidence'>,
): boolean {
  const evidence = row.evidence;
  const commands = evidence?.['commandsRun'];
  return row.passed && !row.deferred && evidence?.['runPassed'] !== false
    && evidence?.['gateKind'] === 'oracle'
    && evidence['mode'] === 'full' && Array.isArray(commands)
    && (commands.includes('verify') || commands.includes('differential'));
}

const auditShardId = (r: GateResult): unknown => r.evidence?.['shardId'];

function failedAuditShardIds(r: GateResult): readonly string[] {
  const shards = r.evidence?.['shards'];
  if (!Array.isArray(shards)) return [];
  return shards.flatMap((s: unknown) => {
    const shard = s as { readonly id?: unknown; readonly passed?: unknown };
    return shard.passed === false && typeof shard.id === 'string' ? [shard.id] : [];
  });
}

function passedAuditShardIds(r: GateResult): ReadonlySet<string> {
  const shards = r.evidence?.['shards'];
  if (!Array.isArray(shards)) return new Set();
  return new Set(shards.flatMap((s: unknown) => {
    const shard = s as { readonly id?: unknown; readonly passed?: unknown };
    return shard.passed === true && typeof shard.id === 'string' ? [shard.id] : [];
  }));
}

/** A later passing audit supersedes a failure only for the same gate, shard, and audit scope. */
function supersedesAuditFailure(failed: GateResult, later: GateResult): boolean {
  if (!later.passed || later.deferred || later.evidence?.['gateKind'] !== 'semantic-audit') return false;
  if (later.gateName !== failed.gateName) return false;
  if (later.evidence['auditScope'] !== failed.evidence?.['auditScope']) return false;
  if (auditShardId(later) !== auditShardId(failed)) return false;
  const passedShards = passedAuditShardIds(later);
  return failedAuditShardIds(failed).every((id) => passedShards.has(id));
}

/** Every blocking finding of the failure was routed into audit-debt for the same subject that is now settled. */
function settledByAuditDebt(failed: GateResult, settledIds: readonly string[]): boolean {
  const blocking = failed.findings.filter((f) => f.severity !== 'minor');
  if (blocking.length === 0) return false;
  const [kind, subject] = failed.gateName.split(':');
  const covers = (id: string, findingId: string): boolean => {
    if (kind === 'task-audit') return id.startsWith('audit-debt:') && id.endsWith(`:task:${subject}:${findingId}`);
    if (kind === 'unit-audit') {
      return id === `audit-debt:${subject}:${findingId}`
        || (id.startsWith('routed-audit:') && id.endsWith(`:${findingId}`));
    }
    return false;
  };
  return blocking.every((f) => settledIds.some((id) => covers(id, f.id)));
}

export function formatObligationClosureReason(closure: ClosureReport): string {
  const parts: string[] = [];
  if (closure.openIds.length > 0) {
    const preview = closure.openIds.slice(0, 5).join(', ');
    parts.push(`${closure.open} open: ${preview}${closure.openIds.length > 5 ? `, +${closure.openIds.length - 5} more` : ''}`);
  } else {
    parts.push(`${closure.open} open`);
  }
  if (closure.mismatchedTreeIds.length > 0) {
    const preview = closure.mismatchedTreeIds.slice(0, 5).join(', ');
    parts.push(
      `${closure.mismatchedTreeIds.length} stale/mismatched tree evidence: ${preview}${closure.mismatchedTreeIds.length > 5 ? `, +${closure.mismatchedTreeIds.length - 5} more` : ''}`,
    );
  }
  return `obligation ledger is not closed (${parts.join('; ')})`;
}

export function explainAssuranceLevel(input: AssuranceLevelInput): AssuranceLevelExplanation {
  const reasons: string[] = [];
  if (!input.finalTreeOid.trim()) return { level: 'unverified', reasons: ['missing finalTreeOid'] };
  if (!input.obligationClosure.closed) reasons.push(formatObligationClosureReason(input.obligationClosure));
  if (input.obligationClosure.unverified > 0) reasons.push(`${input.obligationClosure.unverified} obligation(s) remain explicitly unverified`);

  const finalResults = input.gateResults.filter((r) => r.treeOid === input.finalTreeOid);
  const isCompleteAudit = (r: GateResult): boolean =>
    r.evidence?.['gateKind'] === 'semantic-audit' && r.evidence['auditScope'] === undefined;
  const isCurrentProfile = (r: GateResult): boolean => r.evidence?.['verificationProfileId'] === input.verificationProfileId;
  const hasPassingTest = finalResults.some((r) =>
    r.passed && !r.deferred && r.evidence?.['gateKind'] === 'test' && isCurrentProfile(r));
  const hasPassingAudit = finalResults.some((r) => r.passed && !r.deferred && isCompleteAudit(r));
  const lastPassingOracle = finalResults.findLastIndex((r) => isPassingBehavioralOracle(r) && isCurrentProfile(r));
  const operatorOracleOnFinal = input.operatorOraclePassed !== false && lastPassingOracle >= 0;

  const debtUnits = input.openAuditDebtUnits ?? [];
  const debtSettled = debtUnits.length === 0;

  // The ledger is chronological. Only a later pass for the same audit scope supersedes a rejection.
  const failedOnFinal = finalResults.filter((r, index) => {
    if (r.passed || (r.deferred && r.findings.length === 0 && r.gateName.startsWith('task-audit:')
      && r.evidence?.['gateKind'] === 'semantic-audit' && r.evidence['status'] === 'deferred')) return false;
    if (index < lastPassingOracle && r.evidence?.['gateKind'] === 'oracle'
      && r.findings.length && r.findings.every((f) => f.category === 'oracle-mutation-invalid')
      && r.evidence['verificationProfileId'] === finalResults[lastPassingOracle]?.evidence?.['verificationProfileId']) return false;
    if (r.evidence?.['gateKind'] === 'semantic-audit'
      && (finalResults.slice(index + 1).some((later) => supersedesAuditFailure(r, later))
        || settledByAuditDebt(r, input.settledAuditDebtIds ?? []))) return false;
    return true;
  });
  if (failedOnFinal.length > 0) reasons.push(`failed gate(s) on final tree: ${failedOnFinal.map((g) => g.gateName).join(', ')}`);

  if (!hasPassingTest) reasons.push('no passing executable test gate bound to finalTreeOid for the current verification profile');
  if (!hasPassingAudit) reasons.push('no passing semantic audit gate bound to finalTreeOid');

  if (!debtSettled) {
    reasons.push(
      `${debtUnits.length} provisional unit(s) carry unwaived open audit debt: ${debtUnits.join(', ')}`,
    );
  }

  if (reasons.length > 0) return { level: 'unverified', reasons };

  if (operatorOracleOnFinal) return { level: 'differentially-verified', reasons: ['behavioral oracle, tests, and semantic audit passed on exact final tree'] };
  return { level: 'built-and-audited', reasons: ['tests and semantic audit passed on exact final tree (no differential oracle)'] };
}

export function computeAssuranceLevel(input: AssuranceLevelInput): AssuranceLevel {
  return explainAssuranceLevel(input).level;
}
