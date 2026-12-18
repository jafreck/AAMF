import type { GateResult } from '../../../spec/index.js';
import type { TreeEntry } from '../../../workspace/index.js';
import type { UnitAuditSweepContext } from '../../runtime/capabilities.js';

export function deferredTaskAuditPaths(
  ctx: Pick<UnitAuditSweepContext, 'ledger' | 'getGeneration'>,
  unitId: string,
): ReadonlySet<string> {
  const rows = ctx.ledger.listGateResults({ generation: ctx.getGeneration(), unitId, stage: 3, passed: false });
  return new Set(rows.flatMap(row => {
    if (row.decisionKind !== 'deferral' || !row.deferred || !row.gateName.startsWith('task-audit:')
      || row.evidence?.['gateKind'] !== 'semantic-audit' || row.evidence['status'] !== 'deferred') return [];
    const paths = row.evidence['requiredDownstreamFiles'];
    return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : [];
  }));
}

export function deferredAuditFileIdentity(entry: TreeEntry): string {
  return `${entry.mode}:${entry.oid}`;
}

export function uncoveredDeferredAuditPaths(
  generation: number,
  required: ReadonlySet<string>,
  currentEntries: ReadonlyMap<string, TreeEntry>,
  checks: readonly GateResult[],
): string[] {
  const proofs = checks.flatMap(check => {
    const coverage = check.evidence?.['deferredCoverage'];
    return check.passed && check.verificationId && check.gateReceiptId
      && check.gateName.startsWith('unit-audit:') && check.evidence?.['deferredCoverageGeneration'] === generation
      && coverage !== null && typeof coverage === 'object'
      ? [coverage] : [];
  });
  return [...required].filter(path => {
    const entry = currentEntries.get(path);
    return entry !== undefined && !proofs.some(proof =>
      Object.hasOwn(proof, path) && Reflect.get(proof, path) === deferredAuditFileIdentity(entry));
  });
}
