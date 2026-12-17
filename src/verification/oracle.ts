/**
 * Sandboxed golden/differential oracle runner, frozen baseline integrity
 * verification, synthesized-oracle mutation-rejection harness, and assurance
 * level classification.
 * @module verification/oracle
 */

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { isShellSafePackageName } from '../languages/unit-manifest.js';
import type { AssuranceLevel, GateFinding, GateResult, SandboxExecutor } from '../spec/contracts.js';
import type { OracleSpec } from '../spec/schema.js';
import { atomicWrite, ensureDir, isPathInsideRoot, readJson } from '../util/fs.js';
import type { ClosureReport } from './obligation-ledger.js';

export const BASELINE_MANIFEST_FILENAME = '.aamf-baseline-manifest.json';

export function isOracleGateName(name: string): boolean {
  return name === 'oracle-verify' || name === 'oracle' || name.endsWith('-oracle');
}

export interface BaselineManifest {
  readonly version: 1;
  readonly sourceRoot: string;
  readonly capturedAt: string;
  readonly files: Readonly<Record<string, string>>;
  readonly manifestHash: string;
}

export interface CaptureBaselineOptions {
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
  readonly fileCount: number;
  readonly reasons: readonly string[];
}

export interface VerifyTargetOptions {
  readonly treeOid: string;
  readonly mode?: 'full' | 'unit' | 'slice';
  readonly unitId?: string;
  readonly sourceRoot?: string;
  readonly includePolicy?: boolean;
  readonly requireBaselineManifest?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly writableRoots?: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const computeManifestHash = (files: Readonly<Record<string, string>>): string =>
  sha256Hex(Object.keys(files).sort().map((k) => `${k}:${files[k]!}`).join('\n'));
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
export async function verifyBaselineIntegrity(baselineDir: string): Promise<BaselineIntegrityResult> {
  const resolved = resolve(baselineDir);
  const manifestPath = join(resolved, BASELINE_MANIFEST_FILENAME);
  let manifest: BaselineManifest;
  try {
    manifest = await readJson<BaselineManifest>(manifestPath);
  } catch (err) {
    return { valid: false, fileCount: 0, reasons: [`missing or unreadable baseline manifest '${manifestPath}': ${err instanceof Error ? err.message : String(err)}`] };
  }
  if (manifest.version !== 1 || !manifest.files || typeof manifest.files !== 'object') {
    return { valid: false, fileCount: 0, reasons: ['invalid baseline manifest structure'] };
  }
  const reasons: string[] = [];
  if (manifest.manifestHash !== computeManifestHash(manifest.files)) {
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

  async captureGoldenBaseline(sourceRoot: string, baselineDir: string, opts?: CaptureBaselineOptions): Promise<BaselineCaptureResult> {
    const start = Date.now();
    const resolvedSource = resolve(sourceRoot);
    const resolvedBaseline = resolve(baselineDir);
    const manifestPath = join(resolvedBaseline, BASELINE_MANIFEST_FILENAME);
    const fail = (error: string, stdout = '', stderr = '', durationMs = Date.now() - start): BaselineCaptureResult =>
      ({ passed: false, baselineDir: resolvedBaseline, manifestPath, durationMs, stdout, stderr, error });

    if (!this.oracle.captureCommand) return fail('oracle.captureCommand is not configured');

    for (const parent of [resolvedSource, ...(opts?.agentWritableRoots ?? []).map((p) => resolve(p))]) {
      if (isPathInsideRoot(parent, resolvedBaseline) || isPathInsideRoot(resolvedBaseline, parent)) {
        return fail(`golden baseline directory '${resolvedBaseline}' must be isolated outside '${parent}'`);
      }
    }

    await ensureDir(resolvedBaseline);
    const captureEnv = { ...opts?.env, AAMF_SOURCE_PATH: resolvedSource, AAMF_ORACLE_DIR: resolvedBaseline };
    const scriptReads = extractOracleReadablePaths(this.oracle.captureCommand, resolvedSource, captureEnv);
    const res = await this.sandbox.exec({
      command: this.oracle.captureCommand,
      shell: true,
      cwd: resolvedSource,
      profile: 'offline-verify',
      writableRoots: [resolvedBaseline],
      readableRoots: [resolvedSource, ...scriptReads],
      env: captureEnv,
      timeoutMs: opts?.timeoutMs ?? this.defaultTimeoutMs,
      signal: opts?.signal,
    });
    if (res.exitCode !== 0 || res.timedOut || res.cancelled) {
      return fail(res.timedOut ? `oracle capture timed out after ${res.durationMs}ms` : `oracle capture failed (exit code ${res.exitCode}): ${summarizeOutput(res.stdout, res.stderr)}`, res.stdout, res.stderr, res.durationMs);
    }

    const files = await hashDirectoryFiles(resolvedBaseline);
    if (Object.keys(files).length === 0 && !opts?.allowEmptyBaseline) {
      return fail('oracle capture produced zero baseline artifact files', res.stdout, res.stderr);
    }

    const manifest: BaselineManifest = { version: 1, sourceRoot: resolvedSource, capturedAt: new Date().toISOString(), files, manifestHash: computeManifestHash(files) };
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
    if (opts.requireBaselineManifest ?? true) {
      const integrity = await verifyBaselineIntegrity(resolvedBaseline);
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
    const outputs: Record<string, { exitCode: number; stdout: string; stderr: string }> = {};
    const readableRoots = [resolvedBaseline, resolvedTarget, ...(opts.sourceRoot ? [resolve(opts.sourceRoot)] : [])];
    const writableRoots = [
      ...new Set([resolvedTarget, ...(opts.writableRoots ?? []).map((p) => resolve(p))]),
    ];

    for (const item of commands) {
      const cmdEnv = {
        ...opts.env,
        ...(opts.sourceRoot ? { AAMF_SOURCE_PATH: resolve(opts.sourceRoot) } : {}),
        AAMF_TARGET_PATH: resolvedTarget,
        AAMF_ORACLE_DIR: resolvedBaseline,
        ...(opts.unitId ? { AAMF_UNIT_ID: opts.unitId } : {}),
      };
      const scriptReads = extractOracleReadablePaths(item.command, resolvedTarget, cmdEnv);
      const res = await this.sandbox.exec({
        command: item.command,
        shell: true,
        cwd: resolvedTarget,
        profile: 'offline-verify',
        writableRoots,
        readableRoots: [...readableRoots, ...scriptReads],
        env: cmdEnv,
        timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
        signal: opts.signal,
      });
      outputs[item.label] = { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
      if (res.exitCode !== 0 || res.timedOut || res.cancelled) {
        findings.push({
          id: `${gateName}:${item.label}-failed`,
          severity: 'critical',
          category: `oracle-${item.label}-failure`,
          message: res.timedOut ? `Oracle '${item.label}' timed out (${res.durationMs}ms)` : `Oracle '${item.label}' failed (exit ${res.exitCode}): ${summarizeOutput(res.stdout, res.stderr)}`,
        });
      }
    }

    return {
      gateName,
      tier,
      passed: findings.length === 0,
      treeOid: opts.treeOid,
      durationMs: Date.now() - start,
      findings,
      evidence: { gateKind: 'oracle', mode, oracleSource: 'operator', baselineManifestHash, commandsRun: commands.map((c) => c.label), outputs },
    };
  }
}

// ─── Synthesized Oracle Integrity Harness ────────────────────────────────────

export interface SynthesizedOracleValidationInput {
  readonly sandbox: SandboxExecutor;
  readonly sourceRoot: string;
  readonly baselineDir: string;
  readonly agentWritableRoots: readonly string[];
  readonly verifyCommand: string;
  readonly mutatedTargetDir: string;
  readonly sourceCommitOid: string;
  readonly capturedFromCommitOid: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SynthesizedOracleValidationResult {
  readonly valid: boolean;
  readonly sourceProvenanceValid: boolean;
  readonly baselineFrozenAndIsolated: boolean;
  readonly mutationRejected: boolean;
  readonly reasons: readonly string[];
}

/** Validate synthesized oracle provenance, frozen baseline isolation, and known-wrong mutation rejection. */
export async function validateSynthesizedOracle(input: SynthesizedOracleValidationInput): Promise<SynthesizedOracleValidationResult> {
  const reasons: string[] = [];
  const sourceProvenanceValid = input.sourceCommitOid.trim().length > 0 && input.capturedFromCommitOid.trim() === input.sourceCommitOid.trim();
  if (!sourceProvenanceValid) {
    reasons.push(`synthesized oracle provenance mismatch: expected '${input.sourceCommitOid}', got '${input.capturedFromCommitOid}'`);
  }

  const resolvedBaseline = resolve(input.baselineDir);
  const resolvedMutated = resolve(input.mutatedTargetDir);
  let isolated = !isPathInsideRoot(resolvedMutated, resolvedBaseline);
  for (const grant of input.agentWritableRoots) {
    const resolvedGrant = resolve(grant);
    if (isPathInsideRoot(resolvedGrant, resolvedBaseline) || isPathInsideRoot(resolvedBaseline, resolvedGrant)) {
      isolated = false;
      reasons.push(`synthesized baseline '${resolvedBaseline}' overlaps agent writable root '${resolvedGrant}'`);
    }
  }
  const integrity = await verifyBaselineIntegrity(resolvedBaseline);
  if (!integrity.valid) reasons.push(...integrity.reasons);
  const baselineFrozenAndIsolated = isolated && integrity.valid;

  let mutationRejected = false;
  if (sourceProvenanceValid && baselineFrozenAndIsolated) {
    const res = await input.sandbox.exec({
      command: input.verifyCommand,
      shell: true,
      cwd: resolvedMutated,
      profile: 'offline-verify',
      writableRoots: [resolvedMutated],
      readableRoots: [resolvedBaseline, resolvedMutated, resolve(input.sourceRoot)],
      env: { ...input.env, AAMF_SOURCE_PATH: resolve(input.sourceRoot), AAMF_TARGET_PATH: resolvedMutated, AAMF_ORACLE_DIR: resolvedBaseline },
      timeoutMs: input.timeoutMs ?? 60_000,
      signal: input.signal,
    });
    if (res.timedOut || res.cancelled) reasons.push('synthesized oracle mutation check timed out or was cancelled');
    else if (res.exitCode === 0) reasons.push('tautological synthesized oracle rejected: passed against deliberately broken/mutated target');
    else mutationRejected = true;
  }

  return { valid: sourceProvenanceValid && baselineFrozenAndIsolated && mutationRejected && reasons.length === 0, sourceProvenanceValid, baselineFrozenAndIsolated, mutationRejected, reasons };
}

// ─── Assurance Level Classification ──────────────────────────────────────────

export interface AssuranceLevelInput {
  readonly finalTreeOid: string;
  readonly gateResults: readonly GateResult[];
  readonly obligationClosure: ClosureReport;
  readonly operatorOraclePassed?: boolean;
  readonly synthesizedOracleVerified?: boolean;
  /** Number of provisional units with unwaived open audit debt. */
  readonly openAuditDebtUnits?: readonly string[];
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
    && evidence?.['gateKind'] === 'oracle' && evidence['oracleSource'] === 'operator'
    && evidence['mode'] === 'full' && Array.isArray(commands)
    && (commands.includes('verify') || commands.includes('differential'));
}

export function explainAssuranceLevel(input: AssuranceLevelInput): AssuranceLevelExplanation {
  const reasons: string[] = [];
  if (!input.finalTreeOid.trim()) return { level: 'unverified', reasons: ['missing finalTreeOid'] };
  if (!input.obligationClosure.closed) reasons.push(`obligation ledger is not closed (${input.obligationClosure.open} open)`);
  if (input.obligationClosure.unverified > 0) reasons.push(`${input.obligationClosure.unverified} obligation(s) remain explicitly unverified`);

  const finalResults = input.gateResults.filter((r) => r.treeOid === input.finalTreeOid);
  const hasPassingKind = (kind: string): boolean =>
    finalResults.some((r) => r.passed && r.evidence?.['gateKind'] === kind && !r.deferred);
  const operatorOracleOnFinal = input.operatorOraclePassed !== false && finalResults.some(isPassingBehavioralOracle);

  const debtUnits = input.openAuditDebtUnits ?? [];
  const debtSettled = debtUnits.length === 0;

  // The ledger is chronological. An older pass cannot clear a newer rejection.
  const lastPassingAudit = finalResults.findLastIndex((r) =>
    r.passed && !r.deferred && r.evidence?.['gateKind'] === 'semantic-audit',
  );
  const failedOnFinal = finalResults.filter((r, index) => {
    if (r.passed) return false;
    if (
      r.evidence?.['gateKind'] === 'semantic-audit'
      && debtSettled
      && index < lastPassingAudit
    ) {
      return false;
    }
    return true;
  });
  if (failedOnFinal.length > 0) reasons.push(`failed gate(s) on final tree: ${failedOnFinal.map((g) => g.gateName).join(', ')}`);

  if (!hasPassingKind('test')) reasons.push('no passing executable test gate bound to finalTreeOid');
  if (!hasPassingKind('semantic-audit')) reasons.push('no passing semantic audit gate bound to finalTreeOid');

  if (!debtSettled) {
    reasons.push(
      `${debtUnits.length} provisional unit(s) carry unwaived open audit debt: ${debtUnits.join(', ')}`,
    );
  }

  if (reasons.length > 0) return { level: 'unverified', reasons };

  if (operatorOracleOnFinal) return { level: 'differentially-verified', reasons: ['operator differential/golden oracle, tests, and semantic audit passed on exact final tree'] };
  if (input.synthesizedOracleVerified === true) return { level: 'synthesized-oracle-verified', reasons: ['integrity-checked synthesized oracle, tests, and semantic audit passed on exact final tree'] };
  return { level: 'built-and-audited', reasons: ['tests and semantic audit passed on exact final tree (no differential oracle)'] };
}

export function computeAssuranceLevel(input: AssuranceLevelInput): AssuranceLevel {
  return explainAssuranceLevel(input).level;
}
