import type { SandboxExecRequest, SandboxExecResult } from '../../src/spec/contracts.js';
import type { SourcePolicyReport, SourcePolicyRequest } from '../../src/verification/source-policy.js';

export const replaySourcePolicyCommand = 'replay-source-policy';
const replayFixtures = new WeakSet<object>();

export function registerReplaySourcePolicy<T extends object>(fixture: T): T {
  replayFixtures.add(fixture);
  return fixture;
}

export function hasReplaySourcePolicy(...fixtures: readonly (object | undefined)[]): boolean {
  return fixtures.some(fixture => fixture !== undefined && replayFixtures.has(fixture));
}

export function replaySourcePolicy(
  req: SandboxExecRequest,
  findings?: (request: SourcePolicyRequest, check: SourcePolicyRequest['checks'][number]) => SourcePolicyReport['checks'][number]['findings'],
): SandboxExecResult | undefined {
  if (req.command !== replaySourcePolicyCommand) return;
  const request = JSON.parse(req.stdin ?? '') as SourcePolicyRequest;
  const report: SourcePolicyReport = {
    version: request.version,
    treeOid: request.treeOid,
    profileId: request.profileId,
    requestId: request.requestId,
    analyzer: 'synthetic-source-policy-fixture',
    checks: request.checks.map(check => ({
      profile: check.profile, rule: check.rule, status: 'complete',
      coveredPaths: [...check.paths], findings: findings?.(request, check) ?? [],
    })),
  };
  return { exitCode: 0, stdout: JSON.stringify(report), stderr: '', durationMs: 1, timedOut: false };
}
