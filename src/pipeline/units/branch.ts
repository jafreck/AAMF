import type { UnitWipState } from '../../spec/contracts.js';
import type { WorkspaceGitRepo } from '../../workspace/git-repo.js';

export type UnitCheckpointOverrides = Partial<{ [K in keyof Pick<UnitWipState,
  'forkCommit' | 'forkTreeOid' | 'completedTaskIds' | 'spineDone' | 'integrateDone' |
  'wiringDeltas' | 'dischargedObligationIds' | 'auditedFileBlobs' | 'parallelTestRaceNotes' | 'auditWip'
>]: Readonly<UnitWipState[K]> }>;

function withCheckpointOverrides(state: UnitWipState, overrides?: UnitCheckpointOverrides): UnitWipState {
  return {
    ...state,
    ...(overrides?.forkCommit !== undefined ? { forkCommit: overrides.forkCommit } : {}),
    ...(overrides?.forkTreeOid !== undefined ? { forkTreeOid: overrides.forkTreeOid } : {}),
    ...(overrides?.spineDone !== undefined ? { spineDone: overrides.spineDone } : {}),
    ...(overrides?.integrateDone !== undefined ? { integrateDone: overrides.integrateDone } : {}),
    ...(overrides?.auditWip !== undefined ? { auditWip: overrides.auditWip } : {}),
    ...(overrides?.completedTaskIds ? { completedTaskIds: [...overrides.completedTaskIds] } : {}),
    ...(overrides?.wiringDeltas ? { wiringDeltas: [...overrides.wiringDeltas] } : {}),
    ...(overrides?.dischargedObligationIds ? { dischargedObligationIds: [...overrides.dischargedObligationIds] } : {}),
    ...(overrides?.auditedFileBlobs ? { auditedFileBlobs: { ...overrides.auditedFileBlobs } } : {}),
    ...(overrides?.parallelTestRaceNotes ? { parallelTestRaceNotes: [...overrides.parallelTestRaceNotes] } : {}),
  };
}

/** Per-unit execution state, independent of stage orchestration and merge publication. */
export class UnitBranch {
  readonly checkpoint: UnitBranchCheckpoint;
  readonly completedTaskIds: Set<string>;
  readonly wiringEntries: UnitWipState['wiringDeltas'];
  readonly dischargedObligations: Set<string>;
  readonly auditedFileBlobs: Record<string, string>;
  readonly parallelTestRaceNotes: string[];
  private state: UnitWipState;

  constructor(gitRepo: Pick<WorkspaceGitRepo, 'saveUnitWip'>, readonly unitId: string, readonly mode: UnitWipState['mode'], loaded?: { readonly commitOid: string; readonly state: UnitWipState }, initial?: Pick<UnitWipState, 'runId' | 'generation' | 'planHash' | 'forkCommit' | 'forkTreeOid' | 'spineDone'>) {
    if (!loaded && !initial) throw new Error(`Unit branch ${unitId} requires initial WIP identity`);
    this.checkpoint = new UnitBranchCheckpoint(gitRepo, loaded?.commitOid);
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
    return withCheckpointOverrides(state, overrides);
  }

  async save(treeOid: string, subject: string, overrides?: UnitCheckpointOverrides): Promise<string> {
    const state = this.snapshot(overrides);
    const commit = await this.checkpoint.save(treeOid, subject, state);
    this.state = state;
    this.completedTaskIds.clear();
    for (const taskId of state.completedTaskIds) this.completedTaskIds.add(taskId);
    this.wiringEntries.splice(0, this.wiringEntries.length, ...state.wiringDeltas);
    this.dischargedObligations.clear();
    for (const id of state.dischargedObligationIds) this.dischargedObligations.add(id);
    for (const path of Object.keys(this.auditedFileBlobs)) delete this.auditedFileBlobs[path];
    Object.assign(this.auditedFileBlobs, state.auditedFileBlobs);
    this.parallelTestRaceNotes.splice(0, this.parallelTestRaceNotes.length, ...(state.parallelTestRaceNotes ?? []));
    return commit;
  }

  async saveTask(treeOid: string, subject: string, input: {
    readonly taskId?: string;
    readonly wiring?: UnitWipState['wiringDeltas'][number];
    readonly discharged?: readonly string[];
    readonly auditedBlobs?: Readonly<Record<string, string>>;
    readonly raceNote?: string;
    readonly spineDone?: boolean;
    readonly integrateDone?: boolean;
  }): Promise<string> {
    const completed = new Set(this.completedTaskIds);
    if (input.taskId) completed.add(input.taskId);
    const wiring = [...this.wiringEntries];
    if (input.wiring) {
      const index = wiring.findIndex((entry) => entry.taskId === input.wiring!.taskId);
      if (index >= 0) wiring[index] = input.wiring;
      else wiring.push(input.wiring);
    }
    const discharged = new Set([...this.dischargedObligations, ...(input.discharged ?? [])]);
    const raceNotes = [...this.parallelTestRaceNotes];
    if (input.raceNote && !raceNotes.includes(input.raceNote)) raceNotes.push(input.raceNote);
    const commit = await this.save(treeOid, subject, {
      completedTaskIds: [...completed],
      wiringDeltas: wiring,
      dischargedObligationIds: [...discharged],
      auditedFileBlobs: { ...this.auditedFileBlobs, ...input.auditedBlobs },
      parallelTestRaceNotes: raceNotes,
      ...(input.spineDone !== undefined ? { spineDone: input.spineDone } : {}),
      ...(input.integrateDone !== undefined ? { integrateDone: input.integrateDone } : {}),
    });
    return commit;
  }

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
    const merged: UnitWipState = withCheckpointOverrides({
      ...state,
      updatedAt: new Date().toISOString(),
    }, overrides);
    const saved = await this.gitRepo.saveUnitWip({
      state: merged, treeOid, expectedOldCommit: this.refCommit ?? '', subject,
    });
    this.refCommit = saved.commitOid;
    return saved.commitOid;
  }
}
