import pLimit from 'p-limit';
import type { GateResult } from '../spec/contracts.js';
import { assertVerifiedCandidate, type VerifiedCandidate } from './candidate.js';
import type { PromoteRequest, PromoteResult } from './git/receipts.js';
import type { WorkspaceGitRepo } from './git-repo.js';
import type { RunLedger } from './run-ledger.js';

type PublicationRepo = Pick<WorkspaceGitRepo, 'promote'>;
type Request<K extends PromoteRequest['kind']> = Omit<PromoteRequest, 'kind'> & { readonly kind: K };

export type PublicationOperation =
  | {
      readonly type: 'verified';
      readonly request: Omit<Request<'repair' | 'adopt' | 'stage'>, 'gateEvidence'>;
      readonly verification: { readonly treeOid: string; readonly passed: boolean; readonly results: readonly GateResult[] };
    }
  | {
      readonly type: 'verified-unit';
      readonly request: Request<'unit-publish' | 'api-evolution'>;
      readonly candidate: VerifiedCandidate;
    }
  | {
      // These are intermediate pipeline inputs or history operations, not certification.
      readonly type: 'administrative';
      readonly purpose: 'stage-input' | 'repair-input' | 'rollback' | 'rewind' | 'retained-task';
      readonly request: Omit<Request<'stage' | 'repair' | 'rewind' | 'task'>, 'gateEvidence'>;
    };

type Publish = (operation: PublicationOperation) => Promise<PromoteResult>;
const writers = new WeakMap<PublicationRepo, ReturnType<typeof pLimit>>();

function assertOperation(operation: PublicationOperation): void {
  const { request } = operation;
  if (operation.type === 'verified-unit') {
    assertVerifiedCandidate(operation.candidate);
    if (operation.candidate.pureTreeOid !== request.resultTreeOid) {
      throw new Error(`Unit verification is not bound to publication tree ${request.resultTreeOid}`);
    }
    return;
  }
  if (operation.type === 'administrative') {
    const kinds = { 'stage-input': 'stage', 'repair-input': 'repair', rollback: 'repair', rewind: 'rewind', 'retained-task': 'task' } as const;
    if (kinds[operation.purpose] !== request.kind || 'gateEvidence' in request) {
      throw new Error(`Invalid administrative publication: ${operation.purpose}/${request.kind}`);
    }
    return;
  }
  const { verification } = operation;
  if (!verification.passed || verification.treeOid !== request.resultTreeOid
    || verification.results.length === 0
    || verification.results.some(gate => gate.treeOid !== request.resultTreeOid
      || (gate.evidence?.['verificationTreeOid'] ?? gate.treeOid) !== request.resultTreeOid
      || !gate.passed)) {
    throw new Error(`Cannot publish ${request.kind}: verification did not pass on exact tree ${request.resultTreeOid}`);
  }
}

/** Serialize the tip check, version allocation and intent/CAS on the same writer. */
export function withPublicationWriter<T>(
  repo: PublicationRepo,
  ledger: RunLedger,
  action: (publish: Publish) => Promise<T>,
): Promise<T> {
  let writer = writers.get(repo);
  if (!writer) {
    writer = pLimit(1);
    writers.set(repo, writer);
  }
  return writer(async () => {
    let active = true;
    let pending: Promise<PromoteResult> | undefined;
    try {
      return await action((operation) => {
        if (!active || pending) throw new Error('Publication writer can publish only once per lock acquisition');
        assertOperation(operation);
        pending = repo.promote(ledger, operation.type === 'verified'
          ? { ...operation.request, gateEvidence: operation.verification.results }
          : operation.request);
        return pending;
      });
    } finally {
      active = false;
      await pending?.catch(() => undefined);
    }
  });
}

export function publish(
  repo: PublicationRepo,
  ledger: RunLedger,
  operation: PublicationOperation,
): Promise<PromoteResult> {
  return withPublicationWriter(repo, ledger, writer => writer(operation));
}
