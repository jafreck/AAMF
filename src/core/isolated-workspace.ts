import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, rmdir, unlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { writeJson } from '../util/fs.js';
import type { TargetChangeSetManager } from './target-change-set.js';
import { directoryIdentity, safeDirectory, statOrMissing } from './native-git-worktrees.js';
import {
  WorkspaceIsolationError,
  rebasePayloadForWorkspace,
  rebaseTargetPathString,
  type IsolationEnforcementMode,
  type WorkspaceIsolationPolicy,
} from './workspace-isolation.js';

export interface IsolatedTaskWorkspace {
  readonly workspaceId: string;
  readonly taskId: string;
  readonly baseTreeOid: string;
  readonly rootDir: string;
  readonly targetDir: string;
  readonly artifactsDir: string;
  readonly canonicalTargetRoot: string;
  readonly readOnlySourceRoot: string;
  /** Capture the current managed tree of this private workspace into the shadow-Git store. */
  captureTree(): Promise<string>;
  /** Verify this private workspace matches `treeOid` without writing shadow-Git objects. */
  matchesTree(treeOid: string): Promise<boolean>;
  /**
   * Rebase an assembled agent context JSON file (paths, outputPath, inputFiles,
   * config.target.outputPath, payload) into this private workspace and write it
   * under `workspace.artifactsDir`.
   */
  rebaseContextFile(
    sourceContextPath: string,
    sourceOutputPath?: string,
  ): Promise<{ contextPath: string; outputPath: string }>;
  /** Build an enforced WorkspaceIsolationPolicy for launching an agent in this workspace. */
  createIsolationPolicy(options: {
    requiresShellExecution: boolean;
    enforcementMode?: IsolationEnforcementMode;
  }): WorkspaceIsolationPolicy;
  /** Remove this private workspace directory from disk. */
  cleanup(): Promise<void>;
}

/**
 * Manages disposable worker directories derived from pinned Git objects.
 * Native runs use registered detached worktrees; legacy runs use raw snapshots.
 */
export class IsolatedWorkspaceManager {
  private readonly workspacesRoot: string;

  constructor(
    private readonly targetChanges: TargetChangeSetManager,
    stateDir: string,
    private readonly canonicalTargetRoot: string,
    private readonly readOnlySourceRoot: string,
  ) {
    this.workspacesRoot = resolve(stateDir, 'workspaces');
  }

  /**
   * Materialize a new private target workspace from a pinned shadow-Git tree OID.
   */
  async createWorkspace(
    taskId: string,
    baseTreeOid: string,
    baseCommit?: string,
  ): Promise<IsolatedTaskWorkspace> {
    if (!(await this.targetChanges.hasTreeObject(baseTreeOid))) {
      throw new WorkspaceIsolationError(
        `Cannot materialize isolated workspace for task "${taskId}": pinned shadow-Git tree ${baseTreeOid} does not exist.`,
      );
    }

    const safeTaskSlug = taskId.replace(/[^a-zA-Z0-9._-]/g, '_');
    const workspaceId = `${safeTaskSlug}-${randomUUID().slice(0, 8)}`;
    const rootDir = join(this.workspacesRoot, workspaceId);
    const targetDir = join(rootDir, 'target');
    const artifactsDir = join(rootDir, 'artifacts');
    const native = this.targetChanges.nativeGit;
    if (native) {
      await safeDirectory(this.workspacesRoot, true);
      await mkdir(rootDir, { mode: 0o700 }); // never adopt an existing workspace container
    }

    await this.targetChanges.materializeTreeToDirectory(baseTreeOid, targetDir, baseCommit);
    await mkdir(artifactsDir, { recursive: !native, mode: 0o700 });
    const artifactsIdentity = native && await directoryIdentity(artifactsDir);
    const contextFiles = new Map<string, bigint>();

    const canonicalAbs = resolve(this.canonicalTargetRoot);
    const sourceAbs = resolve(this.readOnlySourceRoot);
    const targetChanges = this.targetChanges;

    return {
      workspaceId,
      taskId,
      baseTreeOid,
      rootDir,
      targetDir,
      artifactsDir,
      canonicalTargetRoot: canonicalAbs,
      readOnlySourceRoot: sourceAbs,

      async captureTree(): Promise<string> {
        return targetChanges.captureSnapshotTreeFrom(targetDir);
      },

      async matchesTree(treeOid: string): Promise<boolean> {
        return targetChanges.matchesSnapshotTreeFrom(targetDir, treeOid);
      },

      async rebaseContextFile(
        sourceContextPath: string,
        sourceOutputPath?: string,
      ): Promise<{ contextPath: string; outputPath: string }> {
        const raw = await readFile(sourceContextPath, 'utf-8');
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const rebased = rebasePayloadForWorkspace(parsed, canonicalAbs, targetDir);

        // Ensure config.target.outputPath explicitly points to the private workspace target
        if (
          rebased.config &&
          typeof rebased.config === 'object' &&
          (rebased.config as Record<string, unknown>).target &&
          typeof (rebased.config as Record<string, unknown>).target === 'object'
        ) {
          ((rebased.config as Record<string, unknown>).target as Record<string, unknown>).outputPath = targetDir;
        }

        // Rebase outputPath into private workspace (targetDir if inside canonical target, else artifactsDir)
        const originalOutput = typeof parsed.outputPath === 'string'
          ? parsed.outputPath
          : sourceOutputPath;
        let rebasedOutputPath = targetDir;
        if (originalOutput) {
          const maybeTargetRebased = rebaseTargetPathString(originalOutput, canonicalAbs, targetDir);
          if (maybeTargetRebased !== originalOutput) {
            rebasedOutputPath = maybeTargetRebased;
          } else {
            rebasedOutputPath = join(artifactsDir, basename(originalOutput));
          }
          if (typeof rebased.outputPath === 'string') {
            rebased.outputPath = rebasedOutputPath;
          }
        }

        await mkdir(artifactsDir, { recursive: true });
        const rebasedContextPath = join(artifactsDir, basename(sourceContextPath));
        await writeJson(rebasedContextPath, rebased);
        if (native) contextFiles.set(rebasedContextPath, (await statOrMissing(rebasedContextPath))!.ino);
        return {
          contextPath: rebasedContextPath,
          outputPath: rebasedOutputPath,
        };
      },

      createIsolationPolicy(options: {
        requiresShellExecution: boolean;
        enforcementMode?: IsolationEnforcementMode;
      }): WorkspaceIsolationPolicy {
        return {
          enforced: true,
          workspaceRoot: rootDir,
          workspaceTargetDir: targetDir,
          workspaceArtifactsDir: artifactsDir,
          canonicalTargetRoot: canonicalAbs,
          readOnlySourceRoot: sourceAbs,
          disableSharedTargetKb: true,
          requiresShellExecution: options.requiresShellExecution,
          ...(options.enforcementMode ? { enforcementMode: options.enforcementMode } : {}),
        };
      },

      async cleanup(): Promise<void> {
        if (!native) return rm(rootDir, { recursive: true, force: true });
        await targetChanges.disposePrivateDirectory(targetDir);
        // The target registration does not authorize deleting arbitrary siblings.
        if (await safeDirectory(artifactsDir) && await directoryIdentity(artifactsDir) === artifactsIdentity) {
          for (const [file, inode] of contextFiles) {
            if ((await statOrMissing(file))?.ino === inode) await unlink(file);
          }
          for (const dir of [artifactsDir, rootDir]) await rmdir(dir).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== 'ENOTEMPTY' && err.code !== 'EEXIST') throw err;
          });
        }
      },
    };
  }

  /** Remove all stale workspace directories under `state/workspaces`. */
  async cleanupAll(): Promise<void> {
    if (this.targetChanges.nativeGit) await this.targetChanges.nativeGit.cleanupStaleWorktrees();
    else await rm(this.workspacesRoot, { recursive: true, force: true });
  }
}
