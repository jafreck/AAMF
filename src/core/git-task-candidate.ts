import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { MigrationFlowContext } from '../flow/context.js';
import type { CompilationUnit, MigrationTask } from '../agents/types.js';
import type { SavedTask } from './native-git-run.js';
import type { TargetChangeSetManager } from './target-change-set.js';
import { resolveKbIndexInputs } from '../flow/steps/kb-fingerprint.js';

export function nativeTaskGraphDigest(fingerprint: string | undefined, tasks: MigrationTask[], compilationUnits: CompilationUnit[]): string {
  return createHash('sha256').update(JSON.stringify(['aamf-task-graph-v1', fingerprint, { tasks, compilationUnits }])).digest('hex');
}

/** Generation is reusable work, never parity evidence. Bind it to the inputs that produced it. */
export async function generationContext(ctx: MigrationFlowContext, tasks: readonly MigrationTask[]): Promise<string> {
  const inputs = await resolveKbIndexInputs(ctx);
  const hash = createHash('sha256').update(JSON.stringify(['aamf-generation-v1', tasks, ctx.config,
    inputs.currentFingerprint, ctx.checkpoint.getState().phase0Fingerprint, ctx.phase4TaskGraph?.compilationUnits, ctx.migratorPromptSha]));
  async function add(path: string): Promise<void> {
    const stat = await lstat(path).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
      return undefined;
    });
    const name = relative(ctx.paths.root, path);
    if (!stat) { hash.update(JSON.stringify([name, null])); return; }
    if (stat.isDirectory()) {
      for (const child of (await readdir(path)).sort()) await add(join(path, child));
    } else {
      if (!stat.isFile()) throw new Error(`Unsupported generation input at ${path}: expected a regular file`);
      hash.update(JSON.stringify([name, createHash('sha256').update(await readFile(path)).digest('hex')]));
    }
  }
  for (const dir of [ctx.paths.artifactsPlanningDir, ctx.paths.artifactsAdjudicationDir, ctx.paths.knowledgeBaseDir]) await add(dir);
  return hash.digest('hex');
}

type OwnedTask = Pick<MigrationTask, 'id' | 'targetFiles'>;

export async function checkedWorkerDelta(manager: TargetChangeSetManager, root: string, task: OwnedTask, from: string, to: string) {
  const paths = (await manager.diffTrees(from, to)).allChanged;
  const owned = new Set(task.targetFiles.map(p => relative(root, resolve(root, p)).replaceAll('\\', '/')));
  const unexpected = paths.filter(p => !owned.has(p));
  if (unexpected.length) throw new Error(`Cannot save ${task.id}: changes outside declared ownership: ${unexpected.join(', ')}`);
  return paths;
}

/** Reuse only the saved delta; never restore a stale whole-tree snapshot over sibling integrations. */
export async function reusableCandidateTree(
  manager: TargetChangeSetManager, root: string, task: OwnedTask, saved: SavedTask, currentTree: string,
): Promise<string | undefined> {
  const paths = await checkedWorkerDelta(manager, root, task, saved.baseTree, saved.tree);
  if (saved.baseTree === currentTree) return saved.tree;
  const drift = (await manager.diffTrees(saved.baseTree, currentTree)).allChanged;
  const overlaps = (p: string, q: string) => q === p || q.startsWith(`${p}/`) || p.startsWith(`${q}/`);
  // A no-op on an owned file is also a preimage, not permission to accept a sibling's rewrite.
  const owned = task.targetFiles.map(p => relative(root, resolve(root, p)).replaceAll('\\', '/'));
  if (owned.some(p => drift.some(q => overlaps(p, q)))) return undefined;
  const current = await manager.getTreeEntries(currentTree), candidate = await manager.getTreeEntries(saved.tree);
  for (const path of paths) {
    const entry = candidate.get(path);
    if (entry) current.set(path, entry); else current.delete(path);
  }
  return manager.writeTreeFromEntries(current);
}
