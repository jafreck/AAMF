import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { id, type Revision } from '../contracts.ts';
import type { Spec } from '../spec.ts';
import { prepare } from './lock.ts';
import { compose, differences, entries, materialize, snapshot, type Run, type Tree } from './trees.ts';

export { lock } from './lock.ts';

export interface Git {
  initial(): Promise<Revision>;
  pin(rev: Revision): Promise<void>;
  check(rev: Revision): Promise<void>;
  sweep(retained: readonly string[]): Promise<void>;
  checkout<T>(rev: Revision, fn: (cwd: string) => Promise<T>): Promise<T>;
  snapshot(cwd: string, parent: Revision, scope: readonly string[], message: string): Promise<Revision>;
  compose(base: Revision, delta: Revision, onto: Revision, message: string): Promise<Revision>;
  changed(base: Revision, head: Revision): Promise<string[]>;
  exportRef(rev: Revision, ref: string, expected?: string): Promise<void>;
}

function runner(spec: Spec): Run {
  const cwd = spec.target.outputPath;
  const { authorName, authorEmail } = spec.target.git;
  const env = {
    PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_AUTHOR_NAME: authorName, GIT_AUTHOR_EMAIL: authorEmail, GIT_AUTHOR_DATE: '@946684800 +0000',
    GIT_COMMITTER_NAME: authorName, GIT_COMMITTER_EMAIL: authorEmail, GIT_COMMITTER_DATE: '@946684800 +0000',
  };
  const options = ['-c', 'core.fsync=all', '-c', 'core.fsyncMethod=fsync', '-c', 'core.hooksPath=/dev/null',
    '-c', 'gc.auto=0', '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false'];
  return (args, input, index) => new Promise((resolve, reject) => {
    const repo = args[0] === 'init' ? [] : ['--git-dir=.git'];
    const git = execFile('git', [...options, ...repo, ...args], {
      cwd, env: { ...env, GIT_INDEX_FILE: index },
      encoding: 'buffer', maxBuffer: 512 * 1024 * 1024,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    git.stdin!.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error);
    }).end(input);
  });
}

export async function openGit(spec: Spec, runId: string): Promise<Git> {
  const run = runner(spec);
  const text = async (...args: string[]) => (await run(args)).toString().trimEnd();
  const root = spec.target.outputPath;
  const directory = await prepare(spec);
  const prefix = `refs/aamf/${id.parse(runId)}/`;
  await mkdir(root, { recursive: true });
  try {
    await lstat(join(root, '.git'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!spec.target.git.autoInit) throw new Error(`No Git repository at ${root} and autoInit is disabled`);
    await run(['init', '--quiet', '--template=', '--initial-branch=main']);
  }
  await run(['check-ref-format', prefix + 'pin']);
  const width = (await text('rev-parse', '--show-object-format')) === 'sha256' ? 64 : 40;
  const zero = '0'.repeat(width);
  const valid = new RegExp(`^[a-f0-9]{${width}}$`);
  function oid(value: string) {
    if (!valid.test(value)) throw new Error(`Invalid Git object id: ${value}`);
    return value;
  }
  async function disposable<T>(fn: (cwd: string) => Promise<T>) {
    const cwd = await mkdtemp(join(directory, 'git-'));
    try {
      return await fn(cwd);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
  async function commit(tree: string, message: string, parent?: Revision): Promise<Revision> {
    if (parent?.tree === tree) return parent;
    const args = ['commit-tree', oid(tree), ...(parent ? ['-p', oid(parent.commit)] : [])];
    const hash = await run(args, message + '\n');
    return { commit: oid(hash.toString().trim()), tree };
  }
  async function save(files: Tree, parent: Revision, message: string) {
    return disposable(async cwd => {
      const index = join(cwd, 'index');
      const data = [...files].map(([name, value]) => `${value}\t${name}\0`).join('');
      await run(['update-index', '-z', '--index-info'], data, index);
      const tree = await run(['write-tree'], undefined, index);
      return commit(tree.toString().trim(), message, parent);
    });
  }
  const load = (rev: Revision) => entries(run, oid(rev.tree));
  async function check(rev: Revision) {
    const ref = prefix + oid(rev.commit);
    const actual = await text('for-each-ref', '--format=%(refname) %(objectname) %(tree) %(symref)', ref);
    if (actual !== `${ref} ${rev.commit} ${oid(rev.tree)}`) throw new Error(`Invalid pin or tree for ${rev.commit}`);
    await run(['rev-list', '--objects', '--no-walk', '--no-object-names', '--missing=error', rev.commit]);
  }
  return {
    async initial() {
      let head: string;
      try {
        head = await text('rev-parse', '--verify', '--quiet', 'HEAD');
      } catch (error) {
        if ((error as { code?: number }).code !== 1) throw error;
        await run(['symbolic-ref', 'HEAD']);
        return commit(await text('mktree'), 'Empty target');
      }
      return { commit: oid(head), tree: oid(await text('rev-parse', '--verify', `${head}^{tree}`)) };
    },
    async pin(rev) {
      const actual = await text('rev-parse', `${oid(rev.commit)}^{commit}`, `${rev.commit}^{tree}`);
      if (actual !== `${rev.commit}\n${oid(rev.tree)}`) {
        throw new Error(`Invalid commit or tree for ${rev.commit}`);
      }
      try {
        await run(['update-ref', '--no-deref', prefix + rev.commit, rev.commit, zero]);
      } catch (error) {
        // A concurrent or repeated pin is safe only for the identical direct ref.
        await check(rev).catch(() => { throw error; });
      }
    },
    check,
    async sweep(retained) {
      const keep = new Set(retained.map(oid));
      const refs = await text('for-each-ref', '--format=%(refname) %(objectname)', prefix);
      const deletes = [];
      for (const line of refs.split('\n')) {
        const [ref, hash] = line.split(' ');
        const name = ref.slice(prefix.length);
        if (valid.test(name) && !keep.has(name)) deletes.push(`delete ${ref} ${oid(hash)}\n`);
      }
      if (deletes.length) await run(['update-ref', '--no-deref', '--stdin'], deletes.join(''));
    },
    async checkout(rev, fn) {
      return disposable(async root => {
        const cwd = join(root, 'tree');
        await mkdir(cwd);
        // Stop implicit Git discovery if the state directory sits inside a repository.
        await writeFile(join(root, '.git'), 'gitdir: unavailable\n');
        await materialize(run, await load(rev), cwd);
        return fn(cwd);
      });
    },
    async snapshot(cwd, parent, scope, message) {
      const base = await load(parent);
      const files = await snapshot(run, cwd, base, scope);
      return files === base ? parent : save(files, parent, message);
    },
    async compose(base, delta, onto, message) {
      const [before, after, current] = await Promise.all([load(base), load(delta), load(onto)]);
      return save(compose(before, after, current), onto, message);
    },
    async changed(base, head) {
      return differences(await load(base), await load(head));
    },
    async exportRef(rev, ref, expected) {
      await check(rev);
      if (!/^refs\/(heads|tags)\//.test(ref)) throw new Error(`Invalid export ref: ${ref}`);
      await run(['check-ref-format', ref]);
      const worktrees = await text('worktree', 'list', '--porcelain', '-z');
      if (worktrees.split('\0').includes(`branch ${ref}`)) throw new Error(`Cannot export to checked-out branch ${ref}`);
      const current = await text('for-each-ref', '--format=%(refname) %(objectname) %(symref)', ref);
      if (current === `${ref} ${rev.commit}`) return;
      await run(['update-ref', '--no-deref', ref, rev.commit, expected === undefined ? zero : oid(expected)]);
    },
  };
}
