import { PrivateWorktreePool, type PrivateWorktree } from '@cadre-dev/framework/workspace';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { id, path, type Revision } from '../contracts.ts';
import { language } from '../languages/index.ts';
import type { Spec } from '../spec.ts';
import { retention } from './integrity.ts';
import { workspaceDirectory } from './lock.ts';
import { mergeFile, repository, runner } from './repository.ts';
import { assertNoDirectoryConflict, compose, differences, entries, entry, planMerge, snapshot, type Delta, type Entry, type Tree } from './trees.ts';

export { lock } from './lock.ts';
export { PreimageConflictError } from './trees.ts';
export type { Entry, Delta } from './trees.ts';

export interface MergeConflict {
  readonly path: string;
  readonly reason: 'content' | 'modify-delete' | 'mode' | 'binary' | 'symlink';
  readonly markers?: string;
}

export interface MergeResult {
  readonly revision: Revision;
  readonly conflicts: readonly MergeConflict[];
}

export function blobId(format: Git['format'], data: string | Buffer): string {
  return createHash(format).update(`blob ${Buffer.byteLength(data)}\0`).update(data).digest('hex');
}

type Adoption = { commit: string } | { patch: string } | { diff: string };
export interface Git extends AsyncDisposable {
  format: 'sha1' | 'sha256';
  initial(): Promise<Revision>;
  pin(rev: Revision): Promise<void>;
  check(rev: Revision): Promise<void>;
  checkAll(revs: readonly Revision[]): Promise<void>;
  sweep(retained: readonly string[]): Promise<void>;
  checkout<T>(rev: Revision, fn: (cwd: string) => Promise<T>): Promise<T>;
  snapshot(cwd: string, parent: Revision, scope: readonly string[], message: string): Promise<Revision>;
  compose(base: Revision, delta: Revision, onto: Revision, message: string): Promise<Revision>;
  merge(base: Revision, delta: Revision, onto: Revision, message: string): Promise<MergeResult>;
  changed(base: Revision, head: Revision): Promise<string[]>;
  entries(rev: Revision): Promise<Map<string, Entry>>;
  readBlob(oid: string): Promise<Buffer>;
  delta(base: Revision, head: Revision): Promise<Delta[]>;
  diff(base: Revision, head: Revision, paths?: readonly string[]): Promise<string>;
  adopt(base: Revision, source: Adoption, scope: readonly string[]): Promise<Revision>;
  observeRef(ref: string): Promise<string>;
  exportRef(rev: Revision, ref: string, expected?: string): Promise<void>;
  bundle(file: string, revisions: readonly Revision[]): Promise<void>;
  unbundle(file: string, revisions: readonly Revision[]): Promise<void>;
}

export async function openGit(spec: Spec, runId: string, restoreFormat?: Git['format']): Promise<Git> {
  const pack = language(spec, spec.target.language);
  const run = runner(spec);
  const text = async (...args: string[]) => (await run(args)).toString().trimEnd();
  const prefix = `refs/aamf/runs/${id.parse(runId)}/pins/`;
  await mkdir(spec.target.outputPath, { recursive: true });
  const { common, exists } = await repository(spec);
  if (!exists) {
    if (!spec.target.git.autoInit && !restoreFormat) {
      throw new Error(`No Git repository at ${spec.target.outputPath} and autoInit is disabled`);
    }
    await run(['init', '--quiet', '--template=', '--initial-branch=main', `--object-format=${restoreFormat ?? 'sha1'}`]);
  }
  for (const name of ['objects/info/alternates', 'info/grafts']) {
    const marker = await lstat(join(common, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (marker) throw new Error(`Target Git history must be self-contained: ${name}`);
  }
  const packs = await readdir(join(common, 'objects/pack')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  if (packs.some(name => name.endsWith('.promisor'))) throw new Error('Partial target Git repository');
  await run(['check-ref-format', prefix + 'pin']);
  const format = await text('rev-parse', '--show-object-format');
  if (format !== 'sha1' && format !== 'sha256') throw new Error(`Unsupported Git format: ${format}`);
  if (await text('rev-parse', '--is-shallow-repository') !== 'false') throw new Error('Shallow target Git repository');
  const { oid, verify, ...refs } = retention(run, prefix, format);
  const pool = await PrivateWorktreePool.open({
    gitDir: common, stateDir: join(workspaceDirectory(spec), id.parse(runId)), checkoutStrategy: 'auto',
  });
  const preimages = new Map<string, { base: Revision; files: Tree; lease: PrivateWorktree }>();
  async function commit(tree: string, message: string, parent?: Revision): Promise<Revision> {
    if (parent?.tree === tree) return parent;
    const args = ['commit-tree', oid(tree), ...(parent ? ['-p', oid(parent.commit)] : [])];
    const hash = await run(args, message + '\n');
    return { commit: oid(hash.toString().trim()), tree };
  }
  async function save(files: Tree, parent: Revision, message: string) {
    const root = await mkdtemp(join(tmpdir(), 'aamf-index-'));
    try {
      const index = join(root, 'index');
      const data = [...files].map(([name, value]) => `${value}\t${name}\0`).join('');
      await run(['update-index', '-z', '--index-info'], data, index);
      const tree = await run(['write-tree'], undefined, index);
      return commit(tree.toString().trim(), message, parent);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  async function load(rev: Revision) {
    await verify(rev);
    return entries(run, rev.tree);
  }
  async function checkout<T>(rev: Revision, fn: (cwd: string) => Promise<T>) {
    const files = await load(rev);
    return pool.checkout(rev, async lease => {
      preimages.set(lease.path, { base: { ...rev }, files, lease });
      try {
        return await fn(lease.path);
      } finally {
        preimages.delete(lease.path);
      }
    });
  }
  async function capture(cwd: string, parent: Revision, scope: readonly string[], message: string) {
    const subject = preimages.get(cwd);
    if (!subject || subject.base.commit !== parent.commit || subject.base.tree !== parent.tree) {
      throw new Error('Workspace does not belong to the requested base revision');
    }
    await subject.lease.validate();
    const base = subject.files;
    const files = await snapshot(run, cwd, base, { scope, pack });
    return files === base ? parent : save(files, parent, message);
  }
  async function diff(base: Revision, head: Revision, paths?: readonly string[]) {
    await Promise.all([verify(base), verify(head)]);
    if (paths?.length === 0) return '';
    const scoped = paths?.includes('.') ? [] : (paths ?? []).map(name => path.parse(name));
    return (await run(['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--no-color', '--src-prefix=a/', '--dst-prefix=b/', base.tree, head.tree,
      ...(scoped.length ? ['--', ...scoped] : [])])).toString();
  }
  const revision = async (hash: string) => ({ commit: oid(hash), tree: oid(await text('rev-parse', `${hash}^{tree}`)) });
  return {
    [Symbol.asyncDispose]: () => pool.dispose(),
    format, ...refs, checkout, snapshot: capture, diff,
    async initial() {
      let head: string;
      try {
        head = await text('rev-parse', '--verify', '--quiet', 'HEAD');
      } catch (error) {
        if ((error as { code?: number }).code !== 1) throw error;
        await run(['symbolic-ref', 'HEAD']);
        return commit(await text('mktree'), 'Empty target');
      }
      const initial = await revision(head);
      await load(initial);
      return initial;
    },
    async compose(base, delta, onto, message) {
      const start = load(base);
      const [before, after, current] = await Promise.all([start, load(delta),
        base.commit === onto.commit && base.tree === onto.tree ? start : load(onto)]);
      return save(compose(before, after, current, pack), onto, message);
    },
    async merge(base, delta, onto, message) {
      const start = load(base);
      const [before, after, current] = await Promise.all([start, load(delta),
        base.commit === onto.commit && base.tree === onto.tree ? start : load(onto)]);
      const { merged, conflicts: conflictPaths } = planMerge(before, after, current, pack);
      const conflicts: MergeConflict[] = [];
      if (conflictPaths.length) {
        const dir = await mkdtemp(join(tmpdir(), 'aamf-merge-'));
        try {
          for (const name of conflictPaths) {
            const bVal = before.get(name);
            const dVal = after.get(name);
            const oVal = current.get(name);
            if (!bVal || !dVal || !oVal) {
              conflicts.push({ path: name, reason: 'modify-delete' });
              continue;
            }
            const bEntry = entry(bVal);
            const dEntry = entry(dVal);
            const oEntry = entry(oVal);
            if (bEntry.mode === '120000' || dEntry.mode === '120000' || oEntry.mode === '120000') {
              conflicts.push({ path: name, reason: 'symlink' });
              continue;
            }
            if (bEntry.mode !== dEntry.mode || bEntry.mode !== oEntry.mode) {
              conflicts.push({ path: name, reason: 'mode' });
              continue;
            }
            const [bBuf, dBuf, oBuf] = await Promise.all([
              refs.readBlob(bEntry.blob), refs.readBlob(dEntry.blob), refs.readBlob(oEntry.blob),
            ]);
            if (bBuf.includes(0) || dBuf.includes(0) || oBuf.includes(0)) {
              conflicts.push({ path: name, reason: 'binary' });
              continue;
            }
            const oFile = join(dir, 'current');
            const bFile = join(dir, 'base');
            const dFile = join(dir, 'incoming');
            await Promise.all([writeFile(oFile, oBuf), writeFile(bFile, bBuf), writeFile(dFile, dBuf)]);
            const result = await mergeFile(spec, oFile, bFile, dFile);
            if (result.exitCode === 0) {
              const oid = (await run(['hash-object', '-w', '--stdin'], result.stdout)).toString().trim();
              merged.set(name, `${oEntry.mode} ${oid}`);
            } else {
              conflicts.push({ path: name, reason: 'content', markers: result.stdout.toString('utf8') });
            }
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
      assertNoDirectoryConflict(merged);
      return { revision: await save(merged, onto, message), conflicts };
    },
    async changed(base, head) {
      return differences(await load(base), await load(head));
    },
    async entries(rev) {
      return new Map([...(await load(rev))].map(([name, value]) => [name, entry(value)]));
    },
    async delta(base, head) {
      const [before, after] = await Promise.all([load(base), load(head)]);
      return differences(before, after).map(name => ({
        path: name, before: before.has(name) ? entry(before.get(name)!) : null,
        after: after.has(name) ? entry(after.get(name)!) : null,
      }));
    },
    async adopt(base, source, scope) {
      let patch: Buffer;
      if ('commit' in source) {
        const name = source.commit;
        if (name.startsWith('refs/') && !/^refs\/(heads|tags)\//.test(name)) throw new Error('Invalid adoption ref');
        await run(['check-ref-format', '--allow-onelevel', name]);
        const hash = oid(await text('rev-parse', '--verify', '--end-of-options', `${name}^{commit}`));
        const parents = (await text('rev-list', '--parents', '-1', hash)).split(' ').slice(1);
        if (parents.length !== 1) throw new Error('Adoption requires a single-parent commit');
        patch = await run(['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv',
          '--no-renames', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', oid(parents[0]), hash, '--']);
      } else if ('patch' in source) {
        if (!isAbsolute(source.patch)) throw new Error('Adoption requires an absolute patch path');
        patch = await readFile(source.patch);
      } else patch = Buffer.from(source.diff);
      return checkout(base, async cwd => {
        await runner(spec, cwd)(['apply', '--index', '--whitespace=nowarn', '-'], patch);
        const result = await capture(cwd, base, scope, 'Adopt operator change');
        if (result.tree === base.tree) throw new Error('Empty adoption');
        return result;
      });
    },
    async bundle(file, revisions) {
      if (!revisions.length || !isAbsolute(file)) throw new Error('Backup requires retained revisions and an absolute path');
      await refs.checkAll(revisions);
      await run(['bundle', 'create', '--version=3', file, '--stdin'],
        revisions.map(rev => prefix + rev.commit + '\n').join(''));
    },
    async unbundle(file, revisions) {
      if (!revisions.length || !isAbsolute(file)) throw new Error('Invalid Git backup');
      await run(['bundle', 'verify', file]);
      const contents = (await text('bundle', 'list-heads', file)).split(/\r?\n/).sort();
      const expected = revisions.map(rev => `${oid(rev.commit)} ${prefix}${rev.commit}`).sort();
      if (contents.join('\n') !== expected.join('\n')) throw new Error('Backup pins do not match retained revisions');
      await run(['bundle', 'unbundle', file]);
      await run(['update-ref', '--no-deref', '--stdin'],
        revisions.map(rev => `create ${prefix}${rev.commit} ${rev.commit}\n`).join(''));
      await refs.checkAll(revisions);
    },
  };
}
