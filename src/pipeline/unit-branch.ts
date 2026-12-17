import type { UnitWipState } from '../spec/contracts.js';
import type { WorkspaceGitRepo } from '../workspace/git-repo.js';

export type UnitCheckpointOverrides = Partial<{ [K in keyof Pick<UnitWipState,
  'forkCommit' | 'forkTreeOid' | 'completedTaskIds' | 'spineDone' | 'integrateDone' |
  'wiringDeltas' | 'dischargedObligationIds' | 'auditedFileBlobs' | 'parallelTestRaceNotes' | 'auditWip'
>]: Readonly<UnitWipState[K]> }>;

/** Per-unit execution state, independent of stage orchestration and merge publication. */
export class UnitBranch {
  readonly checkpoint: UnitBranchCheckpoint;
  readonly completedTaskIds: Set<string>;

  constructor(gitRepo: Pick<WorkspaceGitRepo, 'saveUnitWip'>, readonly unitId: string, readonly mode: UnitWipState['mode'], loaded?: { readonly commitOid: string; readonly state: UnitWipState }) {
    this.checkpoint = new UnitBranchCheckpoint(gitRepo, loaded?.commitOid);
    this.completedTaskIds = new Set(loaded?.state.completedTaskIds ?? []);
  }

  get commit(): string | undefined { return this.checkpoint.commit; }
  completeTask(taskId: string): void { this.completedTaskIds.add(taskId); }

  static resolveMode(scheduled: UnitWipState['mode'], loaded?: UnitWipState['mode']): UnitWipState['mode'] {
    return loaded ?? scheduled;
  }
}

/** Serializes unit WIP and fences each checkpoint against the previous Git ref. */
export class UnitBranchCheckpoint {
  private refCommit?: string;

  constructor(private readonly gitRepo: Pick<WorkspaceGitRepo, 'saveUnitWip'>, initialCommit?: string) {
    this.refCommit = initialCommit;
  }

  get commit(): string | undefined { return this.refCommit; }

  async save(treeOid: string, subject: string, state: UnitWipState, overrides?: UnitCheckpointOverrides): Promise<string> {
    const merged: UnitWipState = {
      ...state,
      updatedAt: new Date().toISOString(),
    };
    if (overrides?.forkCommit !== undefined) merged.forkCommit = overrides.forkCommit;
    if (overrides?.forkTreeOid !== undefined) merged.forkTreeOid = overrides.forkTreeOid;
    if (overrides?.spineDone !== undefined) merged.spineDone = overrides.spineDone;
    if (overrides?.integrateDone !== undefined) merged.integrateDone = overrides.integrateDone;
    if (overrides?.auditWip !== undefined) merged.auditWip = overrides.auditWip;
    if (overrides?.completedTaskIds) merged.completedTaskIds = [...overrides.completedTaskIds];
    if (overrides?.wiringDeltas) merged.wiringDeltas = [...overrides.wiringDeltas];
    if (overrides?.dischargedObligationIds) merged.dischargedObligationIds = [...overrides.dischargedObligationIds];
    if (overrides?.parallelTestRaceNotes) merged.parallelTestRaceNotes = [...overrides.parallelTestRaceNotes];
    if (overrides?.auditedFileBlobs) merged.auditedFileBlobs = { ...overrides.auditedFileBlobs };
    const saved = await this.gitRepo.saveUnitWip({
      state: merged, treeOid, expectedOldCommit: this.refCommit ?? '', subject,
    });
    this.refCommit = saved.commitOid;
    return saved.commitOid;
  }
}
