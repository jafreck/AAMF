import type { UnitWipState } from '../../spec/contracts.js';
import type { WorkspaceGitRepo } from '../../workspace/git-repo.js';

type SaveUnitWip = (input: Omit<Parameters<WorkspaceGitRepo['saveUnitWip']>[0], 'ledger'>) => ReturnType<WorkspaceGitRepo['saveUnitWip']>;

export type UnitCheckpointOverrides = Partial<{ [K in keyof Pick<UnitWipState,
  'forkCommit' | 'forkTreeOid' | 'completedTaskIds' | 'spineDone' | 'integrateDone' |
  'wiringDeltas' | 'dischargedObligationIds' | 'auditedFileBlobs' | 'parallelTestRaceNotes' | 'auditWip'
>]: Readonly<UnitWipState[K]> }>;

/** Per-unit execution state, independent of stage orchestration and merge publication. */
export class UnitBranch {
  readonly checkpoint: UnitBranchCheckpoint;
  readonly completedTaskIds: Set<string>;
  readonly wiringEntries: UnitWipState['wiringDeltas'];
  readonly dischargedObligations: Set<string>;
  readonly auditedFileBlobs: Record<string, string>;
  readonly parallelTestRaceNotes: string[];
  private state: UnitWipState;

  constructor(store: { readonly saveUnitWip: SaveUnitWip }, readonly unitId: string, readonly mode: UnitWipState['mode'], loaded?: { readonly commitOid: string; readonly state: UnitWipState }, initial?: Pick<UnitWipState, 'runId' | 'generation' | 'planHash' | 'forkCommit' | 'forkTreeOid' | 'spineDone'>) {
    if (!loaded && !initial) throw new Error(`Unit branch ${unitId} requires initial WIP identity`);
    this.checkpoint = new UnitBranchCheckpoint(store, loaded?.commitOid);
    this.state = loaded ? { ...loaded.state } : {
      version: 1, unitId, mode, ...initial!, completedTaskIds: [], integrateDone: false, wiringDeltas: [],
      dischargedObligationIds: [], updatedAt: new Date().toISOString(),
    };
    this.completedTaskIds = new Set(this.state.completedTaskIds);
    this.wiringEntries = [...this.state.wiringDeltas];
    this.dischargedObligations = new Set(this.state.dischargedObligationIds);
    this.auditedFileBlobs = { ...(this.state.auditedFileBlobs ?? {}) };
    this.parallelTestRaceNotes = [...(this.state.parallelTestRaceNotes ?? [])];
  }

  get commit(): string | undefined { return this.checkpoint.commit; }
  get forkCommit(): string { return this.state.forkCommit; }
  get forkTreeOid(): string { return this.state.forkTreeOid; }
  get spineDone(): boolean { return this.state.spineDone; }
  get integrateDone(): boolean { return this.state.integrateDone; }
  get auditWip(): UnitWipState['auditWip'] { return this.state.auditWip; }
  completeTask(taskId: string): void { this.completedTaskIds.add(taskId); }
  setFork(commit: string, tree: string): void { this.state.forkCommit = commit; this.state.forkTreeOid = tree; }
  setForkCommit(commit: string): void { this.state.forkCommit = commit; }
  setForkTree(tree: string): void { this.state.forkTreeOid = tree; }
  setSpineDone(done: boolean): void { this.state.spineDone = done; }
  setIntegrateDone(done: boolean): void { this.state.integrateDone = done; }
  setAuditWip(wip: UnitWipState['auditWip']): void { if (wip) this.state.auditWip = wip; }
  addWiring(entry: UnitWipState['wiringDeltas'][number]): void {
    const existing = this.wiringEntries.findIndex((item) => item.taskId === entry.taskId);
    if (existing >= 0) this.wiringEntries[existing] = entry;
    else this.wiringEntries.push(entry);
  }
  discharge(id: string): void { this.dischargedObligations.add(id); }
  recordAuditedBlobs(blobs: Readonly<Record<string, string>>): void { Object.assign(this.auditedFileBlobs, blobs); }
  recordRaceNote(note: string): void { if (!this.parallelTestRaceNotes.includes(note)) this.parallelTestRaceNotes.push(note); }

  snapshot(overrides?: UnitCheckpointOverrides): UnitWipState {
    const state: UnitWipState = {
      ...this.state,
      completedTaskIds: [...this.completedTaskIds],
      wiringDeltas: [...this.wiringEntries],
      dischargedObligationIds: [...this.dischargedObligations],
      ...(Object.keys(this.auditedFileBlobs).length > 0 ? { auditedFileBlobs: { ...this.auditedFileBlobs } } : {}),
      ...(this.parallelTestRaceNotes.length > 0 ? { parallelTestRaceNotes: [...this.parallelTestRaceNotes] } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (overrides?.forkCommit !== undefined) state.forkCommit = overrides.forkCommit;
    if (overrides?.forkTreeOid !== undefined) state.forkTreeOid = overrides.forkTreeOid;
    if (overrides?.completedTaskIds) state.completedTaskIds = [...overrides.completedTaskIds];
    if (overrides?.spineDone !== undefined) state.spineDone = overrides.spineDone;
    if (overrides?.integrateDone !== undefined) state.integrateDone = overrides.integrateDone;
    if (overrides?.wiringDeltas) state.wiringDeltas = [...overrides.wiringDeltas];
    if (overrides?.dischargedObligationIds) state.dischargedObligationIds = [...overrides.dischargedObligationIds];
    if (overrides?.auditedFileBlobs) state.auditedFileBlobs = { ...overrides.auditedFileBlobs };
    if (overrides?.parallelTestRaceNotes) state.parallelTestRaceNotes = [...overrides.parallelTestRaceNotes];
    if (overrides?.auditWip) state.auditWip = overrides.auditWip;
    return state;
  }

  async save(treeOid: string, subject: string, overrides?: UnitCheckpointOverrides): Promise<string> {
    const state = this.snapshot(overrides);
    const commit = await this.checkpoint.save(treeOid, subject, state);
    this.state = state;
    for (const taskId of state.completedTaskIds) this.completedTaskIds.add(taskId);
    this.wiringEntries.splice(0, this.wiringEntries.length, ...state.wiringDeltas);
    for (const id of state.dischargedObligationIds) this.dischargedObligations.add(id);
    if (state.auditedFileBlobs) Object.assign(this.auditedFileBlobs, state.auditedFileBlobs);
    for (const note of state.parallelTestRaceNotes ?? []) this.recordRaceNote(note);
    return commit;
  }

  saveVerifiedTask(treeOid: string, subject: string, taskId: string, evidence: {
    readonly dischargedObligationIds: readonly string[];
    readonly auditedFileBlobs?: Readonly<Record<string, string>>;
    readonly wiringDelta?: UnitWipState['wiringDeltas'][number]['delta'];
    readonly deferredParallelTestRaceNote?: string;
  }): Promise<string> {
    const { wiringDelta, deferredParallelTestRaceNote } = evidence;
    return this.save(treeOid, subject, {
      completedTaskIds: [...new Set([...this.completedTaskIds, taskId])],
      dischargedObligationIds: [...new Set([...this.dischargedObligations, ...evidence.dischargedObligationIds])],
      auditedFileBlobs: { ...this.auditedFileBlobs, ...evidence.auditedFileBlobs },
      ...(wiringDelta ? { wiringDeltas: [...this.wiringEntries.filter(entry => entry.taskId !== taskId), { taskId, delta: wiringDelta }] } : {}),
      ...(deferredParallelTestRaceNote ? {
        parallelTestRaceNotes: [...new Set([...this.parallelTestRaceNotes, deferredParallelTestRaceNote])],
      } : {}),
    });
  }
}

/** Fences each checkpoint against the previous committed WIP row. */
export class UnitBranchCheckpoint {
  private refCommit?: string;

  constructor(private readonly store: { readonly saveUnitWip: SaveUnitWip }, initialCommit?: string) {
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
    const saved = await this.store.saveUnitWip({
      state: merged, treeOid, expectedOldCommit: this.refCommit ?? '', subject,
    });
    this.refCommit = saved.commitOid;
    return saved.commitOid;
  }
}
