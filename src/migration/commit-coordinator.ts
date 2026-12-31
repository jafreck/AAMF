import { randomBytes } from 'node:crypto';
import type { Revision } from '../contracts.ts';
import { write, type RunStatus, type Writer } from '../state/schema.ts';
import {
  finishAttempt,
  getRun,
  listCheckpoints,
  listUnits,
  recordCheckpoint,
  resetUnitAndTasks,
  setRunHead,
  updateUnit,
  type CheckpointRecord,
} from '../state/store.ts';
import type { Statements } from '../state/transaction.ts';
import type { Git } from '../workspace/index.ts';

export interface CommitContext {
  readonly writer: Writer;
  readonly git: Git;
}

export function headRef(runPrefix: string): string {
  return `${runPrefix}/head`;
}

export function checkpointRef(runPrefix: string, name: string): string {
  const suffix = name.startsWith('unit:') ? `unit/${name.slice(5)}` : name;
  return `${runPrefix}/checkpoints/${suffix}`;
}

export function unitRef(runPrefix: string, unitId: string): string {
  return `${runPrefix}/units/${unitId}`;
}

export function archiveRefName(runPrefix: string, label: string): string {
  return `${runPrefix}/archive/${label}-${Date.now()}-${randomBytes(3).toString('hex')}`;
}

export async function archiveGitRef(git: Git, sourceRef: string, label: string): Promise<string | null> {
  const targetRef = archiveRefName(git.runPrefix, label);
  const archived = await git.archiveRef(sourceRef, targetRef);
  return archived ? targetRef : null;
}

export async function recordHeadCheckpoint(
  s: CommitContext,
  input: {
    readonly name: string;
    readonly stage: number;
    readonly revision: Revision;
    readonly unitId?: string | null;
    readonly runStatus?: RunStatus;
    readonly updateHead?: boolean;
  },
): Promise<CheckpointRecord> {
  const updateHead = input.updateHead ?? true;
  if (updateHead) {
    await s.git.setRef(headRef(s.git.runPrefix), input.revision);
  }
  await s.git.setRef(checkpointRef(s.git.runPrefix, input.name), input.revision);
  if (updateHead) {
    setRunHead(s.writer, input.revision, input.runStatus);
  }
  return recordCheckpoint(s.writer, {
    name: input.name,
    stage: input.stage,
    revision: input.revision,
    unitId: input.unitId,
  });
}

export async function recordUnitBranch(
  s: CommitContext,
  unitId: string,
  branch: Revision,
  patch: Omit<Parameters<typeof updateUnit>[2], 'branch'> = {},
): Promise<void> {
  await s.git.setRef(unitRef(s.git.runPrefix, unitId), branch);
  updateUnit(s.writer, unitId, { ...patch, branch });
}

export async function recordMergedUnit(
  s: CommitContext,
  input: {
    readonly unitId: string;
    readonly mergeAttemptId: number;
    readonly baseHead: Revision;
    readonly finalRev: Revision;
  },
): Promise<void> {
  await recordHeadCheckpoint(s, {
    name: `unit:${input.unitId}`,
    stage: 3,
    revision: input.finalRev,
    unitId: input.unitId,
    runStatus: 'running',
  });
  updateUnit(s.writer, input.unitId, {
    status: 'done',
    mergedCommit: input.finalRev.tree === input.baseHead.tree ? null : input.finalRev.commit,
    needsReverify: false,
  });
  finishAttempt(s.writer, input.mergeAttemptId, {
    status: 'passed',
    resultCommit: input.finalRev.commit,
    summary: `Merged unit ${input.unitId}`,
  });
}

export async function resetHeadToCommit(
  s: CommitContext,
  revision: Revision,
  status?: RunStatus,
): Promise<void> {
  await s.git.setRef(headRef(s.git.runPrefix), revision);
  setRunHead(s.writer, revision, status);
}

export async function syncUnitRefsAfterRecovery(
  s: CommitContext,
  options: {
    readonly resetUnits?: readonly string[];
    readonly deleteUnitRefs?: readonly string[];
    readonly deleteCheckpoints?: readonly string[];
    readonly clearAllPlanState?: boolean;
  },
): Promise<string[]> {
  const resetUnits = options.resetUnits ?? [];
  const deleteUnitRefs = options.deleteUnitRefs ?? [];
  const deleteCheckpoints = options.deleteCheckpoints ?? [];
  const resetTaskIds: string[] = [];

  for (const unitId of resetUnits) {
    resetTaskIds.push(...resetUnitAndTasks(s.writer, unitId));
  }

  if (deleteCheckpoints.length || options.clearAllPlanState) {
    write(s.writer, tx => {
      for (const name of deleteCheckpoints) {
        tx.prepare('DELETE FROM checkpoints WHERE name = ?').run(name);
      }
      if (options.clearAllPlanState) {
        tx.prepare('DELETE FROM task_deps').run();
        tx.prepare('DELETE FROM tasks').run();
        tx.prepare('DELETE FROM unit_deps').run();
        tx.prepare('DELETE FROM units').run();
        tx.prepare("DELETE FROM guidance WHERE scope IN ('unit', 'task')").run();
        tx.prepare("UPDATE runs SET architecture = NULL, skipped_sources_json = '[]' WHERE id = ?").run(s.writer.runId);
      }
    });
  }

  for (const unitId of new Set([...resetUnits, ...deleteUnitRefs])) {
    await s.git.deleteRef(unitRef(s.git.runPrefix, unitId));
  }
  for (const name of new Set(deleteCheckpoints)) {
    await s.git.deleteRef(checkpointRef(s.git.runPrefix, name));
  }
  return resetTaskIds;
}

export async function reconcileGitRefs(db: Statements, git: Git): Promise<void> {
  const run = getRun(db);
  if (!run) return;
  const existing = await git.listRefs(git.runPrefix);
  const desired = new Map<string, string>();
  if (run.headCommit) {
    desired.set(headRef(git.runPrefix), run.headCommit);
  }
  for (const cp of listCheckpoints(db)) {
    desired.set(checkpointRef(git.runPrefix, cp.name), cp.commit);
  }
  for (const unit of listUnits(db)) {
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
