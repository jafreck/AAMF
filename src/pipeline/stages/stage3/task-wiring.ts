import { resolveModuleCandidatesForPack, type LanguagePack } from '../../../languages/index.js';
import type { Logger } from '../../../logging/logger.js';
import type { DeclarativeWiringDelta, GateFinding, GateResult } from '../../../spec/index.js';
import type { GateRunner } from '../../../verification/index.js';
import { runRecordedGateExecution, taskVerificationScope } from '../../../verification/workspace/ledger.js';
import { verificationService } from '../../../verification/workspace/gates.js';
import { effectiveRepairPaths, isPathInsidePrefix } from '../../../workspace/paths.js';
import { normPath, withCandidateVerificationTree } from './shared.js';
import type { RunTaskOnBranchInput } from './task-context.js';

export interface SanitizeStepBLeafWiringInput {
  readonly delta: DeclarativeWiringDelta | undefined;
  readonly unitTargetPath: string;
  readonly allowedWritePaths: readonly string[];
  readonly existingFiles: ReadonlySet<string>;
  readonly pack: LanguagePack;
  readonly logger?: Logger;
  readonly taskId?: string;
}

function moduleMapsToOwnedExistingFile(
  rawModule: string,
  unitTargetPath: string,
  allowedWritePaths: readonly string[],
  existingFiles: ReadonlySet<string>,
  pack: LanguagePack,
): boolean {
  const nu = normPath(unitTargetPath);
  const prefixBases: string[] = [];
  if (pack.usesSrcSubdir) {
    prefixBases.push(nu && nu !== '.' ? `${nu}/src` : 'src');
  }
  prefixBases.push(nu && nu !== '.' ? nu : '');

  const candidates = resolveModuleCandidatesForPack(pack, rawModule, prefixBases);
  if (!candidates) return false;

  const exactCandidates = new Set(candidates.exact.map(normPath));
  const dirCandidates = candidates.dirs.map(normPath);

  for (const rawFile of existingFiles) {
    const file = normPath(rawFile);
    if (!isPathInsidePrefix(file, unitTargetPath)) continue;
    if (!allowedWritePaths.some((p) => isPathInsidePrefix(file, p))) continue;
    if (exactCandidates.has(file)) return true;
    if (dirCandidates.some((d) => file.startsWith(`${d}/`))) return true;
  }
  return false;
}

/**
 * Pure sanitizer enforcing Wide-Unit Step B leaf invariants on newly authored
 * `wiringDelta` payloads.
 */
export function sanitizeStepBLeafWiringDelta(
  input: SanitizeStepBLeafWiringInput,
): DeclarativeWiringDelta | undefined {
  const { delta, unitTargetPath, allowedWritePaths, existingFiles, pack, logger, taskId } = input;
  if (!delta) return undefined;

  const tag = taskId ? `task "${taskId}"` : 'Step B leaf';

  if (delta.exports && delta.exports.length > 0) {
    logger?.debug(
      `Dropping ${delta.exports.length} Step B wiringDelta.exports entry(s) from ${tag} (public root barrel exports belong to Step A/C)`,
    );
  }

  let keptModules: string[] | undefined;
  if (delta.modules && delta.modules.length > 0) {
    if (pack.dropLeafWiringModules) {
      logger?.debug(
        `Dropping ${delta.modules.length} Step B wiringDelta.modules entry(s) from ${tag} for pack "${pack.id}" (dropLeafWiringModules capability)`,
      );
    } else {
      const filtered: string[] = [];
      for (const mod of delta.modules) {
        if (moduleMapsToOwnedExistingFile(mod, unitTargetPath, allowedWritePaths, existingFiles, pack)) {
          filtered.push(mod);
        } else {
          logger?.debug(
            `Dropping unowned or missing Step B wiringDelta.modules entry "${mod}" from ${tag}`,
          );
        }
      }
      if (filtered.length > 0) keptModules = filtered;
    }
  }

  const keptManifestDeps =
    delta.manifestDeps && Object.keys(delta.manifestDeps).length > 0
      ? { ...delta.manifestDeps }
      : undefined;
  const keptManifestEntries =
    delta.manifestEntries && Object.keys(delta.manifestEntries).length > 0
      ? { ...delta.manifestEntries }
      : undefined;

  if (!keptModules && !keptManifestDeps && !keptManifestEntries) {
    return undefined;
  }

  return {
    ...(keptModules ? { modules: keptModules } : {}),
    ...(keptManifestDeps ? { manifestDeps: keptManifestDeps } : {}),
    ...(keptManifestEntries ? { manifestEntries: keptManifestEntries } : {}),
  };
}

export function extractGateCommandOutput(result: GateResult | undefined): string {
  if (!result?.evidence) return '';
  return ['stderr', 'stdout']
    .map((k) => (typeof result.evidence?.[k] === 'string' ? (result.evidence[k] as string).trim() : ''))
    .filter(Boolean)
    .join('\n');
}

export function diagnosticPaths(result: GateResult): string[] {
  return result.findings.flatMap(effectiveRepairPaths);
}

function diagnosticIdentity(finding: GateFinding): string | undefined {
  if (!finding.filePath) return undefined;
  return JSON.stringify([finding.filePath, finding.line ?? null, finding.category, finding.message]);
}

/** A failure is pre-existing only when every blocking diagnostic has an exact structured baseline counterpart. */
export function matchesBaselineFailure(failure: GateResult, baseline: GateResult): boolean {
  if (failure.passed || baseline.passed) return false;
  const blocking = failure.findings.filter((finding) => finding.severity !== 'minor');
  if (blocking.length === 0) return false;
  const baselineIdentities = new Set(baseline.findings.flatMap((finding) => {
    const identity = finding.severity === 'minor' ? undefined : diagnosticIdentity(finding);
    return identity === undefined ? [] : [identity];
  }));
  return blocking.every((finding) => {
    const identity = diagnosticIdentity(finding);
    return identity !== undefined && baselineIdentities.has(identity);
  });
}

const baselineProbes = new WeakMap<object, Map<string, Promise<GateResult>>>();
export const baselineRepairs = new WeakMap<object, Map<string, Promise<string | undefined>>>();

export function probeUnitBaseline(ctx: object, key: string, run: () => Promise<GateResult>): Promise<GateResult> {
  let probes = baselineProbes.get(ctx);
  if (!probes) { probes = new Map(); baselineProbes.set(ctx, probes); }
  let promise = probes.get(key);
  if (!promise) {
    promise = run().catch((error: unknown) => { probes!.delete(key); throw error; });
    probes.set(key, promise);
  }
  return promise;
}

export async function probeFailedTaskTest(params: {
  readonly ctx: RunTaskOnBranchInput['ctx'];
  readonly unit: RunTaskOnBranchInput['unit'];
  readonly task: RunTaskOnBranchInput['task'];
  readonly allowedWritePaths: readonly string[];
  readonly ownsFullUnit: boolean;
  readonly failedResult: GateResult;
  readonly summaryFailedResults: readonly GateResult[];
  readonly candidateTreeOid: string;
  readonly verificationTreeOid: string;
  readonly runner: GateRunner;
  readonly common: {
    readonly scope: { readonly kind: 'task'; readonly unit: RunTaskOnBranchInput['unit']; readonly taskId: string };
    readonly tier: 1;
    readonly treeOid: string;
    readonly worktreePath: string;
    readonly env: Readonly<Record<string, string>>;
    readonly cacheDir?: string;
    readonly packageName?: string;
  };
}): Promise<{ readonly result: GateResult; readonly deferredParallelTestRaceNote?: string }> {
  const {
    ctx,
    unit,
    task,
    allowedWritePaths,
    ownsFullUnit,
    failedResult,
    summaryFailedResults,
    candidateTreeOid,
    verificationTreeOid,
    runner,
    common,
  } = params;
  const verification = verificationService(ctx);
  const isZeroTests =
    failedResult.evidence?.['exitCode'] === 0
    && failedResult.findings.some((f) => f.category === 'zero-tests-discovered' || f.category === 'zero-tests-passed');
  const serial = !isZeroTests && !ctx.signal?.aborted && !failedResult.evidence?.['timedOut']
    ? verification.command({ ...common, kind: 'test', name: `serial-test-probe:${task.id}`, testProbe: { kind: 'serial' } })
    : undefined;
  if (!serial) return { result: failedResult };
  const serialCmd = serial.command;

  const generation = ctx.getGeneration();
  const recordedScope = { ...taskVerificationScope(ctx, unit.id, task.id), treeOid: candidateTreeOid, verificationTreeOid };
  const serialSummary = await runRecordedGateExecution(ctx, generation, recordedScope, () => runner.runAll(candidateTreeOid, [
    withCandidateVerificationTree(serial, verificationTreeOid),
  ]));
  const serialRes = serialSummary.results[0];
  if (!serialSummary.passed || ctx.signal?.aborted || serialRes?.evidence?.['timedOut']) {
    const serialOutput = extractGateCommandOutput(serialRes);
    if (!serialOutput) return { result: failedResult };
    const prevStdout = typeof failedResult.evidence?.['stdout'] === 'string' ? failedResult.evidence['stdout'] : '';
    const excerpt = serialOutput.length > 2000 ? `${serialOutput.slice(0, 2000)}...` : serialOutput;
    return {
      result: {
        ...failedResult,
        findings: [
          ...failedResult.findings,
          { id: `task-test:${task.id}:serial-probe-failed`, severity: 'critical', category: 'test-failure', message: `Deterministic serial test probe (${serialCmd}) also failed:\n${excerpt}` },
        ],
        evidence: {
          ...failedResult.evidence,
          serialProbePassed: false,
          stdout: [prevStdout.trim(), `--- serial-test-probe (${serialCmd}) ---\n${serialOutput}`].filter(Boolean).join('\n\n'),
        },
      },
    };
  }

  const annotateRace = (message: string, extraEvidence?: Record<string, unknown>, extraStderr?: string): GateResult => {
    const prevStderr = typeof failedResult.evidence?.['stderr'] === 'string' ? failedResult.evidence['stderr'] : '';
    return {
      ...failedResult,
      findings: [
        { id: `task-test:${task.id}:parallel-test-race`, severity: 'critical', category: 'parallel-test-race', message },
        ...failedResult.findings,
      ],
      evidence: {
        ...failedResult.evidence,
        serialProbePassed: true,
        ...extraEvidence,
        stderr: [message, extraStderr ?? '', prevStderr.trim()].filter(Boolean).join('\n\n'),
      },
    };
  };

  if (ownsFullUnit) {
    return {
      result: annotateRace(
        `Parallel test-isolation race in unit "${unit.id}": \`task-test\` failed under parallel execution while passing serially (\`${serialCmd}\`). Locate and serialize shared process-global test state (e.g. via a \`Mutex\` guard) across this unit's tests (including root/spine tests) so full parallel unit tests pass deterministically.`,
      ),
    };
  }
  if (summaryFailedResults.length !== 1 || summaryFailedResults[0]!.gateName !== `task-test:${task.id}`) {
    return { result: failedResult };
  }

  const scoped = verification.command({
    ...common, kind: 'test', name: `leaf-parallel-test-probe:${task.id}`,
    testProbe: { kind: 'scoped', allowedWritePaths },
  });
  if (!scoped) {
    return {
      result: annotateRace(
        `Parallel test-isolation race: \`task-test\` failed under parallel execution while serial execution (\`${serialCmd}\`) passed, and leaf-scoped test filtering was unavailable for \`${allowedWritePaths.join(', ')}\`. Serialize shared process-global test state (e.g. via a \`Mutex\` guard) so parallel tests pass deterministically.`,
      ),
    };
  }
  const scopedCmd = scoped.command;
  const leafSummary = await runRecordedGateExecution(ctx, generation, recordedScope, () => runner.runAll(candidateTreeOid, [
    withCandidateVerificationTree(scoped, verificationTreeOid),
  ]));
  const leafRes = leafSummary.results[0]!;
  const leafFailed = typeof leafRes.evidence?.['testsFailed'] === 'number' ? (leafRes.evidence['testsFailed'] as number) : 0;
  if (!leafRes.passed || leafFailed !== 0 || ctx.signal?.aborted || leafRes.evidence?.['timedOut']) {
    const leafOut = extractGateCommandOutput(leafRes);
    return {
      result: annotateRace(
        `Parallel test-isolation race inside leaf "${task.id}": full parallel \`task-test\` failed AND leaf-scoped parallel tests (\`${scopedCmd}\`) also failed while serial execution (\`${serialCmd}\`) passed. Serialize shared process-global state inside your leaf's tests (e.g. via a \`Mutex\` guard) so parallel tests pass deterministically.`,
        { leafScopedParallelPassed: false },
        leafOut ? `--- leaf-parallel-test-probe (${scopedCmd}) ---\n${leafOut}` : undefined,
      ),
    };
  }

  ctx.logger.warn(`Step B leaf "${task.id}" deferred task-test to Step C: confirmed cross-module parallel test race (serial probe and leaf-scoped parallel probe both passed)`);
  const orig = failedResult.findings[0]?.message ?? 'parallel unit test failure';
  const compactOrig = orig.length > 300 ? `${orig.slice(0, 300).trimEnd()}...` : orig;
  const deferredParallelTestRaceNote = `Step B leaf \`${task.id}\` (\`${allowedWritePaths.join('`, `')}\`) hit a cross-module parallel \`task-test\` race (serial \`${serialCmd}\` and leaf-scoped parallel \`${scopedCmd}\` both passed; full parallel failure: ${compactOrig}). Serialize shared process-global state mutations in this unit's tests (including root/spine and sibling tests).`;
  return {
    deferredParallelTestRaceNote,
    result: {
      ...failedResult,
      passed: true,
      deferred: true,
      deferralReason: 'Cross-module parallel test race (serial probe and leaf-scoped parallel probe passed); deferred to Step C',
      findings: [],
      evidence: {
        ...failedResult.evidence,
        parallelRaceDeferred: true,
        serialProbeReceiptId: serialRes?.gateReceiptId,
        leafProbeReceiptId: leafRes.gateReceiptId,
        ...(typeof serialRes?.evidence?.['testsPassed'] === 'number' ? { testsPassed: serialRes.evidence['testsPassed'] } : {}),
        ...(typeof serialRes?.evidence?.['testsDiscovered'] === 'number' ? { testsDiscovered: serialRes.evidence['testsDiscovered'] } : {}),
      },
    },
  };
}
