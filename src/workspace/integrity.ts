import { createHash } from 'node:crypto';
import type { Revision } from '../contracts.ts';
import type { Run } from './trees.ts';

export function retention(run: Run, prefix: string, format: string) {
  const zero = '0'.repeat(format === 'sha256' ? 64 : 40);
  const valid = new RegExp(`^[a-f0-9]{${zero.length}}$`);
  function oid(value: string) {
    if (!valid.test(value)) throw new Error(`Invalid Git object id: ${value}`);
    return value;
  }
  const text = async (...args: string[]) => (await run(args)).toString().trimEnd();
  async function direct(ref: string) {
    try {
      await run(['symbolic-ref', '--no-recurse', '--quiet', ref]);
    } catch (error) {
      if ((error as { code?: number }).code === 1) return;
      throw error;
    }
    throw new Error(`Refusing symbolic Git ref: ${ref}`);
  }
  async function batch(ids: string[]) {
    const objects = await run(['cat-file', '--batch'], ids.join('\n') + '\n');
    let offset = 0;
    return ids.map(hash => {
      const end = objects.indexOf(10, offset);
      const [actual, type, bytes] = objects.toString('ascii', offset, end).split(' ');
      const size = Number(bytes);
      const body = objects.subarray(end + 1, end + 1 + size);
      if (actual !== hash || !Number.isSafeInteger(size) || body.length !== size ||
        createHash(format).update(`${type} ${bytes}\0`).update(body).digest('hex') !== hash) {
        throw new Error(`Missing or corrupt Git object: ${hash}`);
      }
      offset = end + 2 + size;
      return { type, body };
    });
  }
  async function verify(rev: Revision) {
    const [object] = await batch([oid(rev.commit)]);
    const headers = object.body.toString().split('\n\n', 1)[0].split('\n');
    if (object.type !== 'commit' || headers[0] !== `tree ${oid(rev.tree)}`) {
      throw new Error(`Invalid commit or tree for ${rev.commit}`);
    }
    return headers.filter(header => header.startsWith('parent ')).map(header => oid(header.slice(7)));
  }
  // Object names alone do not prove that a loose or packed object's bytes are
  // intact. Walk the union of live histories once and independently rehash it.
  async function integrity(commits: readonly string[], shallow = false) {
    if (!commits.length) return;
    const data = await run(['rev-list', '--objects', '--no-object-names', '--missing=error',
      ...(shallow ? ['--no-walk'] : []), '--stdin'], commits.map(oid).join('\n') + '\n');
    const ids = data.toString().trim().split('\n');
    for (let start = 0; start < ids.length; start += 256) {
      await batch(ids.slice(start, start + 256));
    }
  }
  async function pins() {
    const data = await text('for-each-ref', '--format=%(refname) %(objectname) %(tree) %(symref)', prefix);
    const refs = new Map<string, Revision>();
    for (const line of data.split('\n')) {
      const [ref, commit, tree, symbolic] = line.split(' ');
      if (ref.startsWith(prefix) && valid.test(ref.slice(prefix.length)) && !symbolic) {
        refs.set(ref.slice(prefix.length), { commit: oid(commit), tree: oid(tree) });
      }
    }
    return refs;
  }
  const checked = new Set<string>();
  async function checkAll(revs: readonly Revision[]) {
    const refs = await pins();
    for (const rev of revs) {
      const actual = refs.get(oid(rev.commit));
      if (actual?.commit !== rev.commit || actual.tree !== oid(rev.tree)) {
        throw new Error(`Invalid pin or tree for ${rev.commit}`);
      }
    }
    await integrity(revs.map(rev => rev.commit));
    for (const rev of revs) checked.add(rev.commit);
  }
  async function assertPin(rev: Revision) {
    const ref = prefix + oid(rev.commit);
    const actual = await text('for-each-ref', '--format=%(refname) %(objectname) %(tree) %(symref)', ref);
    if (actual !== `${ref} ${rev.commit} ${oid(rev.tree)}`) throw new Error(`Invalid pin or tree for ${rev.commit}`);
  }
  async function check(rev: Revision) {
    await assertPin(rev);
    await integrity([rev.commit]);
    checked.add(rev.commit);
  }
  async function pin(rev: Revision) {
    const ref = prefix + oid(rev.commit);
    const parents = await verify(rev);
    // Already validated ancestors need not be walked on every new pin.
    await Promise.all([direct(ref), integrity([rev.commit], parents.every(parent => checked.has(parent)))]);
    try {
      await run(['update-ref', '--no-deref', ref, rev.commit, zero]);
    } catch (error) {
      // A concurrent or repeated pin is safe only for the identical direct ref.
      await assertPin(rev).catch(() => { throw error; });
    }
    checked.add(rev.commit);
  }
  async function sweep(retained: readonly string[]) {
    const keep = new Set(retained.map(oid));
    const refs = await pins();
    for (const hash of keep) {
      if (refs.get(hash)?.commit !== hash) throw new Error(`Invalid pin for ${hash}`);
    }
    const deletes = [];
    for (const [name, rev] of refs) {
      if (!keep.has(name) && name === rev.commit) deletes.push(`delete ${prefix}${name} ${name}\n`);
    }
    if (deletes.length) {
      await integrity(retained);
      await run(['update-ref', '--no-deref', '--stdin'], deletes.join(''));
      for (const hash of checked) if (!keep.has(hash)) checked.delete(hash);
    }
  }
  async function observeRef(ref: string) {
    if (!/^refs\/(heads|tags)\//.test(ref)) throw new Error(`Invalid export ref: ${ref}`);
    await run(['check-ref-format', ref]);
    await direct(ref);
    const worktrees = await text('worktree', 'list', '--porcelain', '-z');
    if (worktrees.split('\0').some(line => line.toLowerCase() === `branch ${ref}`.toLowerCase())) {
      throw new Error(`Cannot export to checked-out branch ${ref}`);
    }
    const current = await text('for-each-ref', '--format=%(refname) %(objectname)', ref);
    const record = current.split('\n').find(line => line.startsWith(`${ref} `));
    return record ? oid(record.slice(ref.length + 1)) : zero;
  }
  async function exportRef(rev: Revision, ref: string, expected?: string) {
    await check(rev);
    const old = await observeRef(ref);
    if (expected !== undefined && oid(expected) !== old) throw new Error(`Export compare-and-swap failed for ${ref}`);
    await run(['update-ref', '--no-deref', ref, rev.commit, old]);
  }
  async function readBlob(hash: string) {
    const [object] = await batch([oid(hash)]);
    if (object.type !== 'blob') throw new Error(`Not a Git blob: ${hash}`);
    return object.body;
  }
  return { oid, verify, checkAll, check, pin, sweep, observeRef, exportRef, readBlob };
}
