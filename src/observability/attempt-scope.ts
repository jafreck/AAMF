import type { CheckResult } from '../contracts.ts';
import type { AttemptRecord, AttemptScope, CheckpointRecord } from '../state/store.ts';

function hasWorkspaceOnlyCheck(checks: readonly CheckResult[]): boolean {
  return checks.some(c => c.name === 'oracle' || c.name === 'test' || c.name === 'lint' || c.name === 'format');
}

export function classifyAttemptScopes(
  attempts: readonly AttemptRecord[],
  checkpoints: readonly CheckpointRecord[],
): Record<number, AttemptScope> {
  const skeletonCp = checkpoints.find(cp => cp.name === 'skeleton');
  const scopes: Record<number, AttemptScope> = {};
  let inScaffold = false;

  for (const attempt of attempts) {
    if (attempt.scope !== null) {
      inScaffold = attempt.scope === 'setup' && attempt.kind === 'scaffold';
      scopes[attempt.id] = attempt.scope;
      continue;
    }
    if (attempt.unitId !== null) {
      inScaffold = false;
      scopes[attempt.id] = 'unit';
      continue;
    }
    if (attempt.kind === 'plan') {
      inScaffold = false;
      scopes[attempt.id] = 'setup';
      continue;
    }
    if (attempt.kind === 'scaffold') {
      inScaffold = true;
      scopes[attempt.id] = 'setup';
      continue;
    }
    if (attempt.kind === 'review' || attempt.kind === 'finalize' || attempt.kind === 'conflict') {
      inScaffold = false;
      scopes[attempt.id] = 'finalization';
      continue;
    }
    if (attempt.kind === 'check' || attempt.kind === 'repair') {
      if (hasWorkspaceOnlyCheck(attempt.checks)) {
        inScaffold = false;
        scopes[attempt.id] = 'finalization';
        continue;
      }
      if (inScaffold && skeletonCp && attempt.startedAt > skeletonCp.createdAt) {
        inScaffold = false;
      }
      scopes[attempt.id] = inScaffold ? 'setup' : 'finalization';
      continue;
    }
    scopes[attempt.id] = 'setup';
  }

  return scopes;
}
