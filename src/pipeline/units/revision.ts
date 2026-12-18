import type { UnitAuditWip, UnitRevision, UnitWipState, UnitWork } from '../../spec/contracts.js';
import type { WorkspaceGitRepo } from '../../workspace/git-repo.js';

type SaveRevision = (input: Omit<Parameters<WorkspaceGitRepo['saveUnitWip']>[0], 'ledger'>) => Promise<UnitRevision>;
type Fork = Pick<UnitWipState, 'forkCommit' | 'forkTreeOid' | 'dependencyVersions'>;

export function unitProgress(work: UnitRevision['work'], zeroSpine: boolean) {
  const tasks = work.filter(item => item.kind === 'task');
  return {
    tasks: new Set(tasks.map(item => item.taskId)),
    spineDone: zeroSpine || work.some(item => item.kind === 'spine'),
    integrateDone: work.some(item => item.kind === 'integrate'),
    wiringDeltas: tasks.flatMap(item => item.wiringDelta ? [item.wiringDelta] : []),
    parallelTestRaceNotes: [...new Set(tasks.flatMap(item => item.deferredParallelTestRaceNote ? [item.deferredParallelTestRaceNote] : []))],
    auditedFileBlobs: Object.fromEntries(tasks.flatMap(item => Object.entries(item.auditedFileBlobs ?? {}))),
  };
}

/** The checkout and local merge queue are disposable. Only advance after SQLite accepts the pinned revision. */
export class UnitRevisions {
  private base?: UnitWipState;

  constructor(
    private readonly save: SaveRevision,
    private readonly zeroSpine: boolean,
    private revision?: UnitRevision,
  ) {}

  start(state: UnitWipState): void {
    if (this.base || this.revision) throw new Error(`Unit ${state.unitId} already started`);
    this.base = state;
  }

  get state(): UnitWipState {
    const state = this.revision?.state ?? this.base;
    if (!state) throw new Error('Unit fork not initialized');
    return state;
  }

  get commit(): string | undefined { return this.revision?.commitOid; }
  get treeOid(): string { return this.revision?.treeOid ?? this.state.forkTreeOid; }
  get progress() { return unitProgress(this.revision?.work ?? [], this.zeroSpine); }

  accept(treeOid: string, subject: string, work: UnitWork): Promise<string> {
    return this.advance(treeOid, subject, this.state, work);
  }

  rebase(treeOid: string, subject: string, fork: Fork): Promise<string> {
    return this.advance(treeOid, subject, { ...this.state, ...fork });
  }

  repair(treeOid: string, subject: string, auditWip?: UnitAuditWip): Promise<string> {
    return this.advance(treeOid, subject, auditWip ? { ...this.state, auditWip } : this.state);
  }

  private async advance(treeOid: string, subject: string, state: UnitWipState, accepted?: UnitWork): Promise<string> {
    this.revision = await this.save({
      state: { ...state, updatedAt: new Date().toISOString() },
      treeOid, expectedOldCommit: this.commit ?? '', subject, accepted,
    });
    return this.revision.commitOid;
  }
}
