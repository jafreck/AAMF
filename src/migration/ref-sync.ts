import { randomBytes } from 'node:crypto';
import type { Revision } from '../contracts.ts';
import type { Writer } from '../state/schema.ts';
import {
  applyRecoveryState,
  getRun,
  listCheckpoints,
  listUnits,
  recordCheckpoint,
  recordHeadAndCheckpoint,
  recordMergedUnitState,
  setRunHead,
  updateUnit,
  type CheckpointRecord,
  type CheckpointRepo,
  type RunStatus,
  type WorkStage,
} from '../state/store.ts';
import type { Statements } from '../state/transaction.ts';
import type { Git } from '../workspace/index.ts';

interface RefSyncContext {
  readonly writer: Writer;
  readonly git: Git;
}

export function headRef(runPrefix: string): string {
  return `${runPrefix}/head`;
}

export function checkpointRef(runPrefix: string, name: string): string {
  const suffix = name.includes(':') ? name.replaceAll(':', '/') : name;
  return `${runPrefix}/checkpoints/${suffix}`;
}

export function unitRef(runPrefix: string, unitId: string): string {
  return `${runPrefix}/units/${unitId}`;
}

function archiveRefName(runPrefix: string, label: string): string {
  return `${runPrefix}/archive/${label}-${Date.now()}-${randomBytes(3).toString('hex')}`;
}

export async function archiveGitRef(git: Git, sourceRef: string, label: string): Promise<string | null> {
  const targetRef = archiveRefName(git.runPrefix, label);
  const archived = await git.archiveRef(sourceRef, targetRef);
  return archived ? targetRef : null;
}

export async function recordCheckpointRef(
  s: RefSyncContext,
  input: {
    readonly name: string;
    readonly stage: number;
    readonly revision: Revision;
    readonly unitId?: string | null;
    readonly repo?: CheckpointRepo;
  },
): Promise<CheckpointRecord> {
  await s.git.setRef(checkpointRef(s.git.runPrefix, input.name), input.revision);
  return recordCheckpoint(s.writer, input);
}

export async function advanceHeadCheckpoint(
  s: RefSyncContext,
  input: {
    readonly name: string;
    readonly stage: number;
    readonly revision: Revision;
    readonly unitId?: string | null;
    readonly repo?: CheckpointRepo;
    readonly runStatus?: RunStatus;
  },
): Promise<CheckpointRecord> {
  await s.git.setRef(headRef(s.git.runPrefix), input.revision);
  await s.git.setRef(checkpointRef(s.git.runPrefix, input.name), input.revision);
  return recordHeadAndCheckpoint(s.writer, input);
}

export async function recordUnitBranch(
  s: RefSyncContext,
  unitId: string,
  branch: Revision,
  patch: Omit<Parameters<typeof updateUnit>[2], 'branch'> = {},
): Promise<void> {
  await s.git.setRef(unitRef(s.git.runPrefix, unitId), branch);
  updateUnit(s.writer, unitId, { ...patch, branch });
}

export async function recordMergedUnit(
  s: RefSyncContext,
  input: {
    readonly unitId: string;
    readonly mergeAttemptId: number;
    readonly baseHead: Revision;
    readonly finalRev: Revision;
    readonly stage?: WorkStage;
    readonly checkpointName?: string;
    readonly checkpointStage?: number;
  },
): Promise<void> {
  const stage: WorkStage = input.stage ?? 'migration';
  const checkpointName = input.checkpointName ?? (stage === 'oracle' ? `oracle:unit:${input.unitId}` : `unit:${input.unitId}`);
  await s.git.setRef(headRef(s.git.runPrefix), input.finalRev);
  await s.git.setRef(checkpointRef(s.git.runPrefix, checkpointName), input.finalRev);
  recordMergedUnitState(s.writer, { ...input, stage, checkpointName });
}

export async function setHeadRef(
  s: RefSyncContext,
  revision: Revision,
  status?: RunStatus,
): Promise<void> {
  await s.git.setRef(headRef(s.git.runPrefix), revision);
  setRunHead(s.writer, revision, status);
}

export async function deleteGitRefs(
  git: Git,
  refs: { readonly units?: readonly string[]; readonly checkpoints?: readonly string[] },
): Promise<void> {
  for (const unitId of new Set(refs.units ?? [])) {
    await git.deleteRef(unitRef(git.runPrefix, unitId));
  }
  for (const name of new Set(refs.checkpoints ?? [])) {
    await git.deleteRef(checkpointRef(git.runPrefix, name));
  }
}

export async function applyRecovery(
  s: RefSyncContext,
  options: {
    readonly resetUnits?: readonly string[];
    readonly deleteUnitRefs?: readonly string[];
    readonly deleteCheckpoints?: readonly string[];
    readonly clearAllPlanState?: boolean;
    readonly clearMigrationPlanState?: boolean;
    readonly head?: { readonly revision: Revision; readonly status?: RunStatus };
  },
): Promise<string[]> {
  if (options.head) {
    await s.git.setRef(headRef(s.git.runPrefix), options.head.revision);
  }
  const resetTaskIds = applyRecoveryState(s.writer, options);
  await deleteGitRefs(s.git, {
    units: [...(options.resetUnits ?? []), ...(options.deleteUnitRefs ?? [])],
    checkpoints: options.deleteCheckpoints,
  });
  return resetTaskIds;
}

export async function reconcileGitRefs(db: Statements, git: Git, stage: WorkStage = 'migration'): Promise<void> {
  const run = getRun(db);
  if (!run) return;
  const existing = await git.listRefs(git.runPrefix);
  const desired = new Map<string, string>();
  const expectedRepo: CheckpointRepo = stage === 'oracle' ? 'oracle' : 'target';
  const headCommit = stage === 'oracle' ? run.oracleHeadCommit : run.headCommit;
  if (headCommit) {
    desired.set(headRef(git.runPrefix), headCommit);
  }
  for (const cp of listCheckpoints(db)) {
    if (cp.repo !== expectedRepo) continue;
    desired.set(checkpointRef(git.runPrefix, cp.name), cp.commit);
  }
  for (const unit of listUnits(db, stage)) {
    if (unit.branchCommit) {
      desired.set(unitRef(git.runPrefix, unit.id), unit.branchCommit);
    }
  }
  const resolved = new Map<string, Revision>();
  for (const [ref, commit] of desired) {
    if (existing.get(ref) === commit) continue;
    let rev = resolved.get(commit);
    if (!rev) {
      rev = await git.resolveCommit(commit);
      resolved.set(commit, rev);
    }
    await git.setRef(ref, rev);
  }
  const unitsPrefix = `${git.runPrefix}/units/`;
  const checkpointsPrefix = `${git.runPrefix}/checkpoints/`;
  for (const ref of existing.keys()) {
    if ((ref.startsWith(unitsPrefix) || ref.startsWith(checkpointsPrefix)) && !desired.has(ref)) {
      await git.deleteRef(ref);
    }
  }
}
