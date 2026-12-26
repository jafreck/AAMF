import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { inScope, type Revision } from '../../src/contracts.ts';
import { language } from '../../src/languages/index.ts';
import type { Spec } from '../../src/spec.ts';
import { files, snapshot } from '../../src/verification/tree.ts';
import type { Git, MergeConflict } from '../../src/workspace/index.ts';
import { assertNoDirectoryConflict, compose, differences, entry, planMerge, type Tree } from '../../src/workspace/trees.ts';

function splitLines(text: string): string[] {
  if (!text) return [];
  const parts = text.match(/[^\n]*\n|[^\n]+/g);
  return parts ?? [];
}

interface Hunk {
  start: number;
  end: number;
  lines: string[];
}

function diffHunks(base: readonly string[], target: readonly string[]): Hunk[] {
  const n = base.length;
  const m = target.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => 0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = base[i] === target[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === target[j]) {
      i++;
      j++;
      continue;
    }
    const start = i;
    const lines: string[] = [];
    while ((i < n || j < m) && !(i < n && j < m && base[i] === target[j])) {
      if (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1])) i++;
      else lines.push(target[j++]);
    }
    hunks.push({ start, end: i, lines });
  }
  return hunks;
}

function sameLines(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((line, idx) => line === b[idx]);
}

function threeWayMerge(baseBuf: Buffer, oursBuf: Buffer, theirsBuf: Buffer): { conflict: false; merged: Buffer } | { conflict: true; markers: string } {
  const base = splitLines(baseBuf.toString('utf8'));
  const ours = splitLines(oursBuf.toString('utf8'));
  const theirs = splitLines(theirsBuf.toString('utf8'));
  const left = diffHunks(base, ours);
  const right = diffHunks(base, theirs);
  const applied: Hunk[] = [];
  for (const l of left) applied.push(l);
  for (const r of right) {
    const overlapping = left.filter(l => {
      if (l.start === l.end && r.start === r.end) return l.start === r.start;
      return l.start < r.end && r.start < l.end;
    });
    if (overlapping.length) {
      if (overlapping.length === 1 && overlapping[0].start === r.start && overlapping[0].end === r.end
        && sameLines(overlapping[0].lines, r.lines)) continue;
      return {
        conflict: true,
        markers: [
          '<<<<<<< current', oursBuf.toString('utf8').replace(/\n$/, ''),
          '||||||| base', baseBuf.toString('utf8').replace(/\n$/, ''),
          '=======', theirsBuf.toString('utf8').replace(/\n$/, ''),
          '>>>>>>> incoming',
        ].join('\n') + '\n',
      };
    }
    applied.push(r);
  }
  const merged = [...base];
  for (const hunk of applied.sort((a, b) => b.start - a.start)) {
    merged.splice(hunk.start, hunk.end - hunk.start, ...hunk.lines);
  }
  return { conflict: false, merged: Buffer.from(merged.join(''), 'utf8') };
}

function nativeOnly(): never {
  throw new Error('Use the native Git suite for adoption, bundles and export');
}

export function createKeyedFakeWorkspace(spec: Spec, store?: string) {
  const pack = language(spec, spec.target.language);
  const blobs = new Map<string, Buffer>();
  const revisions = new Map<string, { tree: string; files: Tree }>();
  const leases = new Map<string, Revision>();
  const pins = new Set<string>();
  type Saved = {
    pins: string[];
    blobs: [string, string][];
    revisions: [string, { tree: string; files: [string, string][] }][];
  };
  if (store && existsSync(store)) {
    const saved = JSON.parse(readFileSync(store, 'utf8')) as Saved;
    for (const pin of saved.pins) pins.add(pin);
    for (const [oid, data] of saved.blobs) blobs.set(oid, Buffer.from(data, 'base64'));
    for (const [commit, revision] of saved.revisions) revisions.set(commit, { tree: revision.tree, files: new Map(revision.files) });
  }
  if (store) rmSync(join(spec.pipeline.stateDir, 'workspaces'), { recursive: true, force: true });
  function persist() {
    if (!store) return;
    mkdirSync(dirname(store), { recursive: true });
    const saved: Saved = {
      pins: [...pins], blobs: [...blobs].map(([oid, data]) => [oid, data.toString('base64')]),
      revisions: [...revisions].map(([commit, revision]) => [commit, { tree: revision.tree, files: [...revision.files] }]),
    };
    const temporary = `${store}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(saved));
    renameSync(temporary, store);
  }

  function load(rev: Revision) {
    const saved = revisions.get(rev.commit);
    if (!saved || saved.tree !== rev.tree) throw new Error('Unknown revision');
    return saved.files;
  }

  async function materialize<T>(tree: Tree, body: (cwd: string) => Promise<T>) {
    const root = join(spec.pipeline.stateDir, 'workspaces');
    await mkdir(root, { recursive: true });
    const cwd = await mkdtemp(join(root, 'checkout-'));
    try {
      for (const [path, value] of tree) {
        const { mode, blob } = entry(value);
        const file = join(cwd, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, blobs.get(blob)!, { mode: mode === '100755' ? 0o755 : 0o644 });
      }
      return await body(cwd);
    } finally {
      leases.delete(cwd);
      await rm(cwd, { recursive: true, force: true });
    }
  }

  async function save(cwd: string, message: string, parent?: Revision, scope: readonly string[] = []) {
    const { tree, fingerprints } = await snapshot(cwd, await files(cwd), 'sha1');
    if (parent?.tree === tree) return parent;
    const next: Tree = new Map();
    for (const [name, fingerprint] of fingerprints) {
      const [mode, blob] = fingerprint.split(':');
      next.set(name, `${Number(mode) & 0o100 ? '100755' : '100644'} ${blob}`);
      if (!blobs.has(blob)) blobs.set(blob, await readFile(join(cwd, name)));
    }
    if (parent) {
      const base = load(parent);
      for (const path of differences(base, next)) {
        if (!inScope(scope, path)) throw new Error(`Changes outside scope: ${path}`);
      }
      compose(base, next, base, pack);
    }
    const commit = createHash('sha1').update(JSON.stringify([tree, parent?.commit, message])).digest('hex');
    revisions.set(commit, { tree, files: next });
    persist();
    return { tree, commit };
  }

  const git: Git = {
    format: 'sha1',
    async [Symbol.asyncDispose]() {},
    initial: () => materialize(new Map(), cwd => save(cwd, 'Empty target')),
    async pin(rev) {
      load(rev);
      pins.add(rev.commit);
      persist();
    },
    async check(rev) {
      load(rev);
      if (!pins.has(rev.commit)) throw new Error('Unpinned revision');
    },
    async checkAll(revs) {
      for (const rev of revs) await git.check(rev);
    },
    async sweep(retained) {
      for (const pin of pins) if (!retained.includes(pin)) pins.delete(pin);
      persist();
    },
    checkout: (rev, body) => materialize(load(rev), cwd => {
      leases.set(cwd, rev);
      return body(cwd);
    }),
    async snapshot(cwd, parent, scope, message) {
      const base = leases.get(cwd);
      if (base?.commit !== parent.commit || base.tree !== parent.tree) throw new Error('Wrong checkout base');
      return save(cwd, message, parent, scope);
    },
    async compose(base, delta, onto, message) {
      const merged = compose(load(base), load(delta), load(onto), pack);
      return materialize(merged, cwd => save(cwd, message, onto, ['.']));
    },
    async merge(base, delta, onto, message) {
      const before = load(base);
      const after = load(delta);
      const current = load(onto);
      const { merged, conflicts: conflictPaths } = planMerge(before, after, current, pack);
      const conflicts: MergeConflict[] = [];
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
        const bBuf = blobs.get(bEntry.blob)!;
        const dBuf = blobs.get(dEntry.blob)!;
        const oBuf = blobs.get(oEntry.blob)!;
        if (bBuf.includes(0) || dBuf.includes(0) || oBuf.includes(0)) {
          conflicts.push({ path: name, reason: 'binary' });
          continue;
        }
        const result = threeWayMerge(bBuf, oBuf, dBuf);
        if (result.conflict) {
          conflicts.push({ path: name, reason: 'content', markers: result.markers });
        } else {
          const oid = createHash('sha1').update(`blob ${result.merged.length}\0`).update(result.merged).digest('hex');
          blobs.set(oid, result.merged);
          merged.set(name, `${oEntry.mode} ${oid}`);
        }
      }
      assertNoDirectoryConflict(merged);
      const revision = await materialize(merged, cwd => save(cwd, message, onto, ['.']));
      return { revision, conflicts };
    },
    async changed(base, head) {
      return differences(load(base), load(head));
    },
    async entries(rev) {
      return new Map([...load(rev)].map(([name, value]) => [name, entry(value)]));
    },
    async readBlob(oid) {
      return Buffer.from(blobs.get(oid)!);
    },
    async delta(base, head) {
      const before = await git.entries(base);
      const after = await git.entries(head);
      return (await git.changed(base, head)).map(path => ({
        path, before: before.get(path) ?? null, after: after.get(path) ?? null,
      }));
    },
    async diff(base, head, paths) {
      const changes = await git.delta(base, head);
      return changes.filter(({ path }) => !paths || inScope(paths, path)).map(({ path, before, after }) => {
        const left = before && blobs.get(before.blob);
        const right = after && blobs.get(after.blob);
        const header = `diff --git a/${path} b/${path}\n`;
        if (left?.includes(0) || right?.includes(0)) return header + 'GIT binary patch\n';
        return header + (left ? `-${left.toString()}\n` : '') + (right ? `+${right.toString()}\n` : '');
      }).join('');
    },
    adopt: nativeOnly, bundle: nativeOnly, unbundle: nativeOnly, exportRef: nativeOnly, observeRef: nativeOnly,
  };
  return {
    git,
    show(this: void, commit: string, path: string) {
      const value = revisions.get(commit)?.files.get(path);
      if (!value) throw new Error(`Missing ${path} at ${commit}`);
      return blobs.get(entry(value).blob)!.toString();
    },
  };
}
