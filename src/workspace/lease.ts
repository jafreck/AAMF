import { WorktreePool } from '@cadre-dev/framework/workspace';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Revision } from '../contracts.ts';
import type { Spec } from '../spec.ts';
import { runner } from './repository.ts';
import { snapshot, type Run, type Tree } from './trees.ts';

type Lease = { base: Revision; pointer: Buffer; files: Tree };

async function validateLease(active: Map<string, Lease>, cwd: string, base: Revision) {
  const lease = active.get(cwd);
  if (!lease || lease.base.commit !== base.commit || lease.base.tree !== base.tree) {
    throw new Error('Workspace does not belong to the requested base revision');
  }
  const pointer = join(cwd, '.git');
  if (!(await lstat(cwd)).isDirectory() || !(await lstat(pointer)).isFile()
      || !(await readFile(pointer)).equals(lease.pointer)) throw new Error('Invalid Git lease metadata');
  return lease.files;
}

export function leases(spec: Spec, runId: string, run: Run, format: string) {
  const active = new Map<string, Lease>();
  return {
    validate: (cwd: string, base: Revision) => validateLease(active, cwd, base),
    async checkout<T>(root: string, base: Revision, files: Tree, fn: (cwd: string) => Promise<T>) {
      // Cadre inherits the process environment. Do not let it redirect the private
      // repository or its index, or install hooks, filters or alternate stores.
      for (const [name, value] of Object.entries(process.env)) {
        const harmless = /^(safe\.|credential\.interactive$)/i.test(value ?? '') ||
          (value?.toLowerCase() === 'core.fsmonitor' && /^(0|false|no|off)$/i.test(process.env[name.replace('_KEY_', '_VALUE_')] ?? ''));
        if (/^GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS|SHALLOW_FILE|NAMESPACE|REPLACE_REF_BASE)$/.test(name)
          || (/^GIT_CONFIG_KEY_\d+$/.test(name) && !harmless)) {
          throw new Error(`Git lease cannot inherit ${name}`);
        }
      }
      // Never attach writable worktrees to the operator's repository. Transfer
      // just the subject and its tree, not other refs, history or alternates.
      const gitDir = join(root, '.git');
      const local = runner(spec, root);
      await local(['init', '--bare', '--quiet', '--template=', `--object-format=${format}`, gitDir]);
      await mkdir(join(gitDir, 'info'), { recursive: true });
      await writeFile(join(gitDir, 'info/attributes'), '* -text -eol -filter -ident -working-tree-encoding\n');
      const ids = await run(['rev-list', '--objects', '--no-walk', '--no-object-names', '--missing=error', base.commit]);
      await run(['pack-objects', '--quiet', '--no-reuse-delta', join(gitDir, 'objects/pack/pack')], ids);
      await writeFile(join(gitDir, 'shallow'), `${base.commit}\n`);
      const pool = new WorktreePool({ gitDir, stateDir: root, runId, checkoutStrategy: 'git-worktree' });
      const lease = await pool.acquire(base.commit);
      try {
        const cwd = lease.path;
        const pointer = await readFile(join(cwd, '.git'));
        active.set(cwd, { base: { ...base }, pointer, files });
        const inspect = runner(spec, cwd);
        const [head, index] = await Promise.all([inspect(['rev-parse', 'HEAD']), inspect(['write-tree'])]);
        if (head.toString().trim() !== base.commit || index.toString().trim() !== base.tree) {
          throw new Error('Git lease HEAD or index does not match the requested revision');
        }
        await snapshot(run, cwd, files);
        const result = await fn(cwd);
        await validateLease(active, cwd, base);
        return result;
      } finally {
        active.delete(lease.path);
        await lease.release();
      }
    },
  };
}
