/**
 * Composable Tier 0–3 Verification Gate engine (`GateRunner`), positive-evidence
 * enforcement, sandboxed command-gate factory, and public boundary witness gate.
 * @module verification/gate-runner
 */

import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { NODE_TEST_EVIDENCE_MARKER } from '../languages/node-test-reporter.js';
import type { GateFinding, GateResult, GateTier, SandboxExecutor, VerificationGate } from '../spec/contracts.js';
import type { OperatorWaiver } from '../spec/schema.js';

export type VerificationGateKind = 'static' | 'build' | 'lint' | 'test' | 'semantic-audit' | 'oracle' | 'contract-witness';

export interface PositiveEvidencePolicy {
  readonly expectedTreeOid: string;
  readonly gateKind?: VerificationGateKind;
  readonly waivers?: readonly OperatorWaiver[];
  readonly waiverScope?: string;
  readonly waiverScopes?: readonly string[];
  /** Optional list of assigned shard/task files that a passing semantic audit must cover in `checkedFiles`. */
  readonly expectedCheckedFiles?: readonly string[];
}

/** Preserve the candidate subject; a wired tree is provenance, never the subject of a gate. */
export function withVerificationTree(result: GateResult, verificationTreeOid: string | undefined): GateResult {
  if (!verificationTreeOid || verificationTreeOid === result.treeOid) return result;
  return { ...result, evidence: { ...result.evidence, verificationTreeOid } };
}

function hasZeroTestWaiver(waivers: readonly OperatorWaiver[] | undefined, gateName: string, scope?: string, scopes: readonly string[] = []): boolean {
  if (!waivers || waivers.length === 0) return false;
  const accepted = new Set<string>(['*', 'zero-tests:*', `zero-tests:${gateName}`]);
  for (const candidate of [scope, ...scopes]) {
    if (candidate) {
      accepted.add(candidate);
      accepted.add(`zero-tests:${candidate}`);
    }
  }
  return waivers.some((w) => accepted.has(w.scope));
}

const isNonEmptyStrings = (v: unknown): boolean =>
  Array.isArray(v) && v.some((item) => typeof item === 'string' && item.trim().length > 0);

/** Reject passing `GateResult`s lacking tree binding, positive test counts, or non-empty audit coverage. */
export function enforcePositiveEvidence(result: GateResult, policy: PositiveEvidencePolicy): GateResult {
  const added: GateFinding[] = [];
  const ev = result.evidence ?? {};
  const kind = policy.gateKind ?? (ev['gateKind'] as VerificationGateKind | undefined);

  if (!result.treeOid || result.treeOid !== policy.expectedTreeOid) {
    added.push({ id: `positive-evidence:tree-mismatch:${result.gateName}`, severity: 'critical', category: 'tree-oid-mismatch', message: `Gate '${result.gateName}' reported treeOid '${result.treeOid}', expected '${policy.expectedTreeOid}'` });
  }
  if (result.passed && kind === 'test' && !hasZeroTestWaiver(policy.waivers, result.gateName, policy.waiverScope, policy.waiverScopes)) {
    const discovered = ev['testsDiscovered'];
    const passed = ev['testsPassed'];
    if (typeof discovered !== 'number' || !Number.isFinite(discovered) || discovered <= 0) {
      added.push({ id: `positive-evidence:zero-tests-discovered:${result.gateName}`, severity: 'critical', category: 'zero-tests-discovered', message: `Executable test gate '${result.gateName}' claimed pass with testsDiscovered=${String(discovered)}` });
    }
    if (typeof passed !== 'number' || !Number.isFinite(passed) || passed <= 0) {
      added.push({ id: `positive-evidence:zero-tests-passed:${result.gateName}`, severity: 'critical', category: 'zero-tests-passed', message: `Executable test gate '${result.gateName}' claimed pass with testsPassed=${String(passed)}` });
    }
  }
  if (result.passed && kind === 'semantic-audit' && !result.deferred) {
    if (ev['status'] === 'not-checked') {
      added.push({ id: `positive-evidence:audit-not-checked:${result.gateName}`, severity: 'critical', category: 'semantic-audit-not-checked', message: `Semantic audit gate '${result.gateName}' claimed pass with status 'not-checked'` });
    } else if (!isNonEmptyStrings(ev['checkedFiles']) && !isNonEmptyStrings(ev['checkedSymbols'])) {
      added.push({ id: `positive-evidence:audit-empty-coverage:${result.gateName}`, severity: 'critical', category: 'semantic-audit-empty-coverage', message: `Semantic audit gate '${result.gateName}' claimed pass with empty checkedFiles and checkedSymbols` });
    } else if (policy.expectedCheckedFiles && policy.expectedCheckedFiles.length > 0) {
      const norm = (p: string): string => p.replaceAll('\\', '/').replace(/^\.\//, '');
      const checked = Array.isArray(ev['checkedFiles'])
        ? (ev['checkedFiles'] as unknown[])
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((p) => norm(p.trim()))
        : [];
      const missing = policy.expectedCheckedFiles
        .map(norm)
        .filter(
          (exp) =>
            !checked.some(
              (c) => c === exp || c.endsWith(`/${exp}`) || exp.endsWith(`/${c}`),
            ),
        );
      if (missing.length > 0) {
        added.push({
          id: `positive-evidence:audit-incomplete-shard-coverage:${result.gateName}`,
          severity: 'critical',
          category: 'semantic-audit-incomplete-coverage',
          message: `Semantic audit gate '${result.gateName}' claimed pass without covering assigned shard file(s): ${missing.join(', ')}`,
        });
      }
    }
  }

  const findings = [...result.findings, ...added];
  if (added.length === 0 && (!result.passed || !findings.some((f) => f.severity === 'critical'))) {
    return result;
  }
  return { ...result, passed: false, findings };
}

// ─── Composable Gate Runner ──────────────────────────────────────────────────

export interface BoundGateStep {
  readonly name: string;
  readonly tier: GateTier;
  readonly gateKind?: VerificationGateKind;
  readonly waiverScope?: string;
  readonly waiverScopes?: readonly string[];
  readonly expectedCheckedFiles?: readonly string[];
  run(): Promise<GateResult>;
}

export interface BindGateOptions {
  readonly gateKind?: VerificationGateKind;
  readonly waiverScope?: string;
  readonly waiverScopes?: readonly string[];
  readonly expectedCheckedFiles?: readonly string[];
}

export function bindGate<TInput>(gate: VerificationGate<TInput>, input: TInput, options?: BindGateOptions): BoundGateStep {
  return {
    name: gate.name,
    tier: gate.tier,
    ...(options?.gateKind ? { gateKind: options.gateKind } : {}),
    ...(options?.waiverScope ? { waiverScope: options.waiverScope } : {}),
    ...(options?.waiverScopes?.length ? { waiverScopes: [...options.waiverScopes] } : {}),
    ...(options?.expectedCheckedFiles ? { expectedCheckedFiles: options.expectedCheckedFiles } : {}),
    run: () => gate.run(input),
  };
}

export interface GateRunnerOptions {
  readonly onGateResult?: (result: GateResult) => void | Promise<void>;
  readonly assertTreeUnchanged?: (afterGate?: string) => Promise<void>;
  readonly failFast?: boolean;
  readonly waivers?: readonly OperatorWaiver[];
}

export interface GateRunSummary {
  readonly passed: boolean;
  readonly treeOid: string;
  readonly results: readonly GateResult[];
  readonly failedResults: readonly GateResult[];
  readonly totalDurationMs: number;
}

export class GateRunner {
  private readonly options: GateRunnerOptions;

  constructor(options?: GateRunnerOptions) {
    this.options = options ?? {};
  }

  async runAll(expectedTreeOid: string, steps: readonly BoundGateStep[]): Promise<GateRunSummary> {
    const startAll = Date.now();
    const failFast = this.options.failFast ?? true;
    const ordered = steps.map((step, index) => ({ step, index })).sort((a, b) => a.step.tier - b.step.tier || a.index - b.index);
    const results: GateResult[] = [];
    const failedResults: GateResult[] = [];

    await this.options.assertTreeUnchanged?.();
    for (const { step } of ordered) {
      const stepStart = Date.now();
      let raw: GateResult;
      try {
        raw = await step.run();
      } catch (err) {
        raw = {
          gateName: step.name,
          tier: step.tier,
          passed: false,
          treeOid: expectedTreeOid,
          durationMs: Date.now() - stepStart,
          findings: [{ id: `gate-error:${step.name}`, severity: 'critical', category: 'gate-exception', message: `Gate '${step.name}' threw an unhandled error: ${err instanceof Error ? err.message : String(err)}` }],
          ...(step.gateKind ? { evidence: { gateKind: step.gateKind } } : {}),
        };
      }
      await this.options.assertTreeUnchanged?.(step.name);
      const enforced = enforcePositiveEvidence(raw, {
        expectedTreeOid,
        gateKind: step.gateKind,
        waivers: this.options.waivers,
        waiverScope: step.waiverScope,
        waiverScopes: step.waiverScopes,
        ...(step.expectedCheckedFiles ? { expectedCheckedFiles: step.expectedCheckedFiles } : {}),
      });
      results.push(enforced);
      if (this.options.onGateResult) await this.options.onGateResult(enforced);
      if (!enforced.passed) {
        failedResults.push(enforced);
        if (failFast) break;
      }
    }
    return { passed: failedResults.length === 0, treeOid: expectedTreeOid, results, failedResults, totalDurationMs: Date.now() - startAll };
  }
}

// ─── Test Runner Output Parsing ──────────────────────────────────────────────

export type TestRunnerKind = 'auto' | 'cargo' | 'vitest' | 'jest' | 'pytest' | 'go' | 'dotnet' | 'node';

export interface ParsedTestCounts {
  readonly runner: Exclude<TestRunnerKind, 'auto'> | 'unknown';
  readonly testsDiscovered: number;
  readonly testsPassed: number;
  readonly testsFailed: number;
  readonly testsSkipped: number;
}

const makeCounts = (runner: ParsedTestCounts['runner'], passed: number, failed: number, skipped: number, discovered = passed + failed + skipped): ParsedTestCounts => ({
  runner,
  testsDiscovered: discovered,
  testsPassed: passed,
  testsFailed: failed,
  testsSkipped: skipped,
});

const TEST_PARSERS: Readonly<Record<Exclude<TestRunnerKind, 'auto'>, (out: string) => ParsedTestCounts | undefined>> = {
  node(out) {
    let matched = false;
    let discovered = 0, passed = 0, failed = 0, skipped = 0;
    const summary = new RegExp(`^${NODE_TEST_EVIDENCE_MARKER} (\\d+) (\\d+) (\\d+) (\\d+)\\r?$`, 'gm');
    for (const match of out.matchAll(summary)) {
      const [tests, ok, errors, ignored] = match.slice(1).map(Number) as [number, number, number, number];
      if (![tests, ok, errors, ignored].every(Number.isSafeInteger) || tests !== ok + errors + ignored) continue;
      matched = true;
      discovered += tests;
      passed += ok;
      failed += errors;
      skipped += ignored;
    }
    if (matched) return makeCounts('node', passed, failed, skipped, discovered);
    // Native aggregate counters can credit files that never registered a test.
    return /^TAP version 13\r?$/m.test(out)
      || /^\u2139 tests \d+\r?\n\u2139 suites \d+\r?\n\u2139 pass \d+\r?\n\u2139 fail \d+\r?\n\u2139 cancelled \d+\r?\n\u2139 skipped \d+\r?\n\u2139 todo \d+\r?$/m.test(out)
      ? makeCounts('node', 0, 0, 0) : undefined;
  },
  cargo(out) {
    let matched = false;
    let passed = 0, failed = 0, skipped = 0;
    for (const m of out.matchAll(/test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored;/gi)) {
      matched = true;
      passed += Number(m[1]);
      failed += Number(m[2]);
      skipped += Number(m[3]);
    }
    return matched ? makeCounts('cargo', passed, failed, skipped) : undefined;
  },
  dotnet(out) {
    let matched = false;
    let passed = 0, failed = 0, skipped = 0, total = 0;
    for (const m of out.matchAll(/(?:Passed!|Failed!)\s*-\s*Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+)/gi)) {
      matched = true;
      failed += Number(m[1]);
      passed += Number(m[2]);
      skipped += Number(m[3]);
      total += Number(m[4]);
    }
    if (matched) return makeCounts('dotnet', passed, failed, skipped, total);
    const totalMatch = /Total tests:\s*(\d+)/i.exec(out);
    if (!totalMatch) return undefined;
    return makeCounts('dotnet', Number(/^\s*Passed:\s*(\d+)/im.exec(out)?.[1] ?? 0), Number(/^\s*Failed:\s*(\d+)/im.exec(out)?.[1] ?? 0), Number(/^\s*Skipped:\s*(\d+)/im.exec(out)?.[1] ?? 0), Number(totalMatch[1]));
  },
  vitest(out) {
    let last: string | undefined;
    for (const m of out.matchAll(/^\s*Tests\s+(.+)$/gm)) {
      if (/\(\d+\)/.test(m[1]!) && /(?:passed|failed|skipped|todo)/.test(m[1]!)) last = m[1];
    }
    if (!last) return undefined;
    const passed = Number(/(\d+)\s+passed/.exec(last)?.[1] ?? 0);
    const failed = Number(/(\d+)\s+failed/.exec(last)?.[1] ?? 0);
    const skipped = Number(/(\d+)\s+(?:skipped|todo)/.exec(last)?.[1] ?? 0);
    return makeCounts('vitest', passed, failed, skipped, Number(/\((\d+)\)/.exec(last)?.[1] ?? passed + failed + skipped));
  },
  jest(out) {
    let last: RegExpExecArray | undefined;
    for (const m of out.matchAll(/^\s*Tests:\s+(.+?,\s*(\d+)\s+total)\s*$/gm)) last = m;
    if (!last) return undefined;
    const s = last[1]!;
    return makeCounts('jest', Number(/(\d+)\s+passed/.exec(s)?.[1] ?? 0), Number(/(\d+)\s+failed/.exec(s)?.[1] ?? 0), Number(/(\d+)\s+(?:skipped|pending|todo)/.exec(s)?.[1] ?? 0), Number(last[2]));
  },
  pytest(out) {
    if (/\bno tests ran\b/i.test(out) || /\bcollected\s+0\s+items\b/i.test(out)) return makeCounts('pytest', 0, 0, 0, 0);
    let last: string | undefined;
    for (const m of out.matchAll(/=+\s*([^=\n]+?\b(?:passed|failed|error|skipped|xfailed|xpassed)\b[^=\n]*?)\s+in\s+[0-9.]+s\s*=+/gi)) last = m[1];
    if (!last) return undefined;
    return makeCounts('pytest', Number(/(\d+)\s+passed/.exec(last)?.[1] ?? 0), Number(/(\d+)\s+failed/.exec(last)?.[1] ?? 0) + Number(/(\d+)\s+errors?/.exec(last)?.[1] ?? 0), Number(/(\d+)\s+skipped/.exec(last)?.[1] ?? 0));
  },
  go(out) {
    const pass = out.match(/^---\s+PASS:\s+/gm)?.length ?? 0;
    const fail = out.match(/^---\s+FAIL:\s+/gm)?.length ?? 0;
    const skip = out.match(/^---\s+SKIP:\s+/gm)?.length ?? 0;
    if (pass + fail + skip > 0) return makeCounts('go', pass, fail, skip);
    let okPkgs = 0, failPkgs = 0, saw = false;
    for (const line of out.split(/\r?\n/)) {
      if (/^\?\s+\S+\s+\[no test files\]/.test(line)) saw = true;
      else if (/^ok[ \t]*\t\S+\t/.test(line)) { saw = true; if (!/\[no tests to run\]/.test(line)) okPkgs++; }
      else if (/^FAIL[ \t]*\t\S+/.test(line)) { saw = true; failPkgs++; }
    }
    return saw ? makeCounts('go', okPkgs, failPkgs, 0) : undefined;
  },
};

export function parseTestCounts(stdout: string, stderr: string, runner: TestRunnerKind = 'auto'): ParsedTestCounts {
  const combined = stripVTControlCharacters(`${stdout}\n${stderr}`);
  if (runner !== 'auto') return TEST_PARSERS[runner](combined) ?? makeCounts(runner, 0, 0, 0, 0);
  for (const key of ['node', 'cargo', 'dotnet', 'vitest', 'jest', 'pytest', 'go'] as const) {
    const parsed = TEST_PARSERS[key](combined);
    if (parsed) return parsed;
  }
  return makeCounts('unknown', 0, 0, 0, 0);
}

// ─── Command-Based Executable Gate & Contract Witness Gate ───────────────────

export interface CommandGateConfig {
  readonly name: string;
  readonly tier: GateTier;
  readonly kind: 'build' | 'lint' | 'test';
  readonly command: string;
  readonly cwd: string;
  readonly sandbox: SandboxExecutor;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly writableRoots?: readonly string[];
  readonly readableRoots?: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly testRunner?: TestRunnerKind;
}

export function extractDiagnosticPaths(stdout: string, stderr: string): string[] {
  const paths = new Set<string>();
  for (const text of [stderr, stdout]) {
    for (const line of text.split(/\r?\n/)) {
      const match = /(?:-->\s*|(?:^|\s)(?:at\s+)?)([A-Za-z0-9_./\\-]+\.(?:rs|ts|tsx|js|go|py|cs|java|c|h|cpp|hpp)):(\d+)(?::\d+)?/.exec(line);
      if (match?.[1]) paths.add(match[1]!.replaceAll('\\', '/').replace(/^\.\//, ''));
    }
  }
  return [...paths].sort();
}

export interface CommandGateInput {
  readonly treeOid: string;
}

function buildExcerpt(stdout: string, stderr: string, maxChars = 3000): string {
  const text = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n') || '(no output)';
  if (text.length <= maxChars) return text;
  // Preserve both leading compiler context and trailing test failure / panic details
  // (e.g. Cargo's `failures:` summary sits at the end of stdout after `test ... ok` lines).
  const headLen = Math.floor(maxChars * 0.25);
  const tailLen = maxChars - headLen;
  return `${text.slice(0, headLen)}\n... (truncated ${text.length - maxChars} chars) ...\n${text.slice(-tailLen)}`;
}

/** Create a build/lint/test gate executing exclusively through `SandboxExecutor` (`offline-verify`). */
export function createCommandGate(config: CommandGateConfig): VerificationGate<CommandGateInput> {
  return {
    name: config.name,
    tier: config.tier,
    async run(input: CommandGateInput): Promise<GateResult> {
      const res = await config.sandbox.exec({
        command: config.command,
        shell: true,
        cwd: config.cwd,
        profile: 'offline-verify',
        env: config.env,
        writableRoots: config.writableRoots,
        readableRoots: config.readableRoots,
        timeoutMs: config.timeoutMs,
        signal: config.signal,
      });

      const ok = res.exitCode === 0 && !res.timedOut && !res.cancelled;
      const findings: GateFinding[] = ok ? [] : [{
        id: `${config.name}:command-failed`,
        severity: 'critical',
        category: `${config.kind}-failure`,
        message: `${res.timedOut ? `${config.kind} timed out (${res.durationMs}ms)` : res.cancelled ? `${config.kind} cancelled` : `${config.kind} exited ${res.exitCode}`}: ${buildExcerpt(res.stdout, res.stderr)}`,
      }];

      const evidence: Record<string, unknown> = { gateKind: config.kind, effectiveCommand: config.command, exitCode: res.exitCode, timedOut: res.timedOut, stdout: res.stdout, stderr: res.stderr };
      const diagnosticPaths = extractDiagnosticPaths(res.stdout, res.stderr);
      if (diagnosticPaths.length > 0) evidence['diagnosticPaths'] = diagnosticPaths;
      if (diagnosticPaths.length > 0 && findings[0]) {
        findings[0] = { ...findings[0], filePath: diagnosticPaths[0], repairPaths: diagnosticPaths };
      }
      if (config.kind === 'test') {
        const counts = parseTestCounts(res.stdout, res.stderr, config.testRunner ?? 'auto');
        Object.assign(evidence, { testRunner: counts.runner, testsDiscovered: counts.testsDiscovered, testsPassed: counts.testsPassed, testsFailed: counts.testsFailed, testsSkipped: counts.testsSkipped });
        if (counts.runner === 'cargo') {
          const outcomes = [...res.stdout.matchAll(/^test\s+(\S+)\s+\.\.\.\s+(ok|FAILED|ignored)(?=\s|$)/gm)];
          const seen = new Set<string>();
          const passing = new Set<string>();
          for (const [, name, outcome] of outcomes) {
            if (!name) continue;
            if (seen.has(name)) passing.delete(name);
            else if (outcome === 'ok') passing.add(name);
            seen.add(name);
          }
          if (passing.size > 0) evidence['passedTestNames'] = [...passing];
        }
      }
      return { gateName: config.name, tier: config.tier, passed: ok, treeOid: input.treeOid, durationMs: res.durationMs, findings, evidence };
    },
  };
}

export interface ContractWitnessGateConfig {
  readonly name?: string;
  readonly tier?: GateTier;
  readonly boundaryId: string;
  readonly cwd: string;
  readonly witnessCommand: string;
  readonly sandbox: SandboxExecutor;
  readonly contractPaths?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly writableRoots?: readonly string[];
  readonly readableRoots?: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Verify a public boundary contract via downstream consumer / compiler witness inside `SandboxExecutor`. */
export function createContractWitnessGate(config: ContractWitnessGateConfig): VerificationGate<CommandGateInput> {
  const gateName = config.name ?? `contract-witness:${config.boundaryId}`;
  const tier = config.tier ?? 2;

  return {
    name: gateName,
    tier,
    async run(input: CommandGateInput): Promise<GateResult> {
      const start = Date.now();
      const missing: GateFinding[] = [];
      for (const rel of config.contractPaths ?? []) {
        try {
          await access(resolve(config.cwd, rel));
        } catch {
          missing.push({ id: `${gateName}:missing-contract:${rel}`, severity: 'critical', category: 'missing-boundary-contract', message: `Declared public boundary contract file '${rel}' does not exist`, filePath: rel });
        }
      }
      if (missing.length > 0) {
        return { gateName, tier, passed: false, treeOid: input.treeOid, durationMs: Date.now() - start, findings: missing, evidence: { gateKind: 'contract-witness', boundaryId: config.boundaryId, witnessCommand: config.witnessCommand, checkedContracts: config.contractPaths ?? [] } };
      }

      const res = await config.sandbox.exec({
        command: config.witnessCommand,
        shell: true,
        cwd: config.cwd,
        profile: 'offline-verify',
        env: config.env,
        writableRoots: config.writableRoots,
        readableRoots: config.readableRoots,
        timeoutMs: config.timeoutMs,
        signal: config.signal,
      });

      const passed = res.exitCode === 0 && !res.timedOut && !res.cancelled;
      const diagnosticPaths = extractDiagnosticPaths(res.stdout, res.stderr);
      const findings: GateFinding[] = passed ? [] : [{
        id: `${gateName}:witness-failed`,
        severity: 'critical',
        category: 'contract-witness-failure',
        message: `Public boundary witness '${config.boundaryId}' failed (exit ${res.exitCode}): ${buildExcerpt(res.stdout, res.stderr)}`,
        ...(diagnosticPaths.length > 0 ? { filePath: diagnosticPaths[0], repairPaths: diagnosticPaths } : {}),
      }];
      return { gateName, tier, passed, treeOid: input.treeOid, durationMs: res.durationMs, findings, evidence: { gateKind: 'contract-witness', boundaryId: config.boundaryId, witnessCommand: config.witnessCommand, exitCode: res.exitCode, timedOut: res.timedOut, checkedContracts: config.contractPaths ?? [], stdout: res.stdout, stderr: res.stderr, ...(diagnosticPaths.length > 0 ? { diagnosticPaths } : {}) } };
    },
  };
}
