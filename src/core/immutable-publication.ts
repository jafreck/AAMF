import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PreparedGitPublication, TargetChangeSetManager, TransactionJournalEntry } from './target-change-set.js';

type Git = (args: string[], index?: string) => Promise<string>;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const readIndex = async (path: string) => fs.readFile(path).catch(error => { if (!absent(error)) throw error; return null; });
const checksum = (bytes: Buffer | null) => bytes && digest(bytes);

function validateId(id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid publication operation ID.');
}

interface IndexLease { owner: string; generation: string }
async function holdsIndexLock(owner: string, lock: string): Promise<boolean> {
  const token = await fs.lstat(owner).catch(error => { if (!absent(error)) throw error; });
  const held = await fs.lstat(lock).catch(error => { if (!absent(error)) throw error; });
  return Boolean(token?.isFile() && held?.isFile() && held.dev === token.dev && held.ino === token.ino);
}

/** Never relink an earlier acquisition's inode. The native lock identifies its
 * private token even after a crash before that generation was armed in the WAL. */
async function ownIndexLock(dir: string, lock: string, id: string): Promise<IndexLease> {
  const generation = randomUUID(), owner = join(dir, `lease-${generation}`);
  await fs.writeFile(owner, `${id}:${generation}`, { flag: 'wx', mode: 0o600 });
  try { await fs.link(owner, lock); return { owner, generation }; }
  catch (error) {
    await fs.unlink(owner);
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const held = await fs.lstat(lock);
    if (held.isFile() && held.size === 73) {
      const token = await fs.readFile(lock, 'utf8');
      const nonce = token.slice(37), prior = join(dir, `lease-${nonce}`);
      if (token.slice(0, 37) === `${id}:` && /^[a-f0-9-]{36}$/.test(nonce) && await holdsIndexLock(prior, lock)) return { owner: prior, generation: nonce };
    }
    // The old operation-wide token cannot prove uninterrupted ownership. Drop
    // only its proven hard link; even a post-ref retry gets a fresh generation.
    if (await holdsIndexLock(join(dir, 'owner'), lock)) {
      await fs.unlink(lock);
      return ownIndexLock(dir, lock, id);
    }
    throw new Error(`Another Git operation owns ${lock}. Wait for it to finish.`);
  }
}

async function releaseIndexLock(lease: IndexLease, lock: string, retire: () => Promise<void>): Promise<void> {
  if (!await holdsIndexLock(lease.owner, lock)) throw new Error('Lost Git index acquisition; retaining the WAL.');
  // Revoke while still holding the native lock, even on failure. A crash
  // between retirement and unlink leaves ownership, but no install right.
  await retire();
  if (!await holdsIndexLock(lease.owner, lock)) throw new Error('Git index lock ownership changed during release; preserving the external lock and WAL.');
  await fs.unlink(lock);
  await fs.unlink(lease.owner);
}

async function prepare(options: PublicationOptions, index: string, dir: string, id: string): Promise<PreparedGitPublication> {
  const { changes, entry, paths, git, message, allowEmpty } = options;
  const baseline = await changes.captureGitMetadataFingerprint();
  const recorded = entry.gitFingerprint;
  if (!baseline.isGitRepo || !baseline.headFile || (recorded?.isGitRepo && (baseline.headFile !== recorded.headFile ||
      baseline.headSha !== recorded.headSha || baseline.refsSha256 !== recorded.refsSha256))) throw new Error('Target HEAD or refs no longer match accepted Git state.');
  if (!await changes.matchesSnapshotTree(entry.candidateTree!)) throw new Error('Target working tree differs from the accepted candidate.');
  const parent = baseline.headSha ?? null;
  const bytes = await readIndex(index);
  const preparedIndex = join(dir, 'result.index');
  if (bytes) await fs.writeFile(preparedIndex, bytes, { flag: 'wx', mode: 0o600 });
  else await git(['read-tree', '--empty'], preparedIndex);
  const indexBeforeLogicalV1 = await changes.logicalIndexIdentity(preparedIndex);
  if (entry.publication?.acceptedIndexEntriesV1 !== undefined && entry.publication.acceptedIndexEntriesV1 !== indexBeforeLogicalV1) {
    throw new Error(`Staged/index image differs from durable acceptance of ${entry.scopeId}. Preserve staged edits and restore the accepted index.`);
  }
  await changes.verifyPublicationIndex(entry, [], preparedIndex);
  const tree = await changes.projectPublicationIndex(entry, paths, preparedIndex, parent);
  const parentTree = parent ? (await git(['rev-parse', `${parent}^{tree}`])).trim() : null;
  const empty = tree === parentTree || (!parent && !(await git(['ls-tree', '-z', tree])));
  let commit: string | null = null;
  if (!empty || allowEmpty) {
    const args = ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message];
    const signing = await git(['config', '--type=bool', '--default=false', 'commit.gpgSign']);
    if (signing.trim() === 'true') args.push('-S');
    commit = (await git(args)).trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error('Git did not return an immutable commit OID.');
  }
  const plan = { id, headFile: baseline.headFile, parent, tree, commit, priorRefs: baseline.refsSha256 ?? null,
    indexBefore: checksum(bytes), indexBeforeLogicalV1, indexAfter: digest(await fs.readFile(preparedIndex)) };
  await changes.accept(entry.scopeId, { preparedPublication: plan, publish: { commitMessage: message, allowEmpty } });
  return plan;
}

interface PublicationOptions {
  changes: TargetChangeSetManager;
  entry: TransactionJournalEntry;
  paths: string[];
  message: string;
  allowEmpty: boolean;
  git: Git;
}

/** Publish a pinned commit via an explicit ref CAS. Never commit or reset the shared index. */
export async function publishImmutable(options: PublicationOptions): Promise<string | undefined> {
  const { changes, entry, git } = options;
  const index = (await git(['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
  if (!index) throw new Error('Cannot locate target Git index.');
  const indexStat = await fs.lstat(index).catch(error => { if (!absent(error)) throw error; });
  if (indexStat && !indexStat.isFile()) throw new Error('Refusing to replace a symlinked or non-regular Git index.');
  let plan = entry.publication?.prepared;
  if (plan && entry.publishedGitFingerprint && entry.publishedGitFingerprint.headSha === (plan.commit ?? plan.parent) &&
      await changes.matchesSnapshotTree(entry.candidateTree!)) {
    await changes.markPublished(entry.scopeId, plan.commit ?? undefined, entry.publishedGitFingerprint);
    return plan.commit ?? undefined;
  }
  const id = plan?.id ?? randomUUID();
  validateId(id);
  const dir = join(dirname(index), `aamf-publication-${id}`);
  if (!plan) {
    await fs.mkdir(dir, { mode: 0o700 });
    try { plan = await prepare(options, index, dir, id); }
    catch (error) {
      if (!(await changes.getJournalEntry(entry.scopeId))?.publication?.prepared) await fs.rm(dir, { recursive: true, force: true });
      throw error;
    }
  }
  const { commit, parent, headFile, tree } = plan;
  const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  if (!oid.test(tree) || (parent !== null && !oid.test(parent)) || (commit !== null && !oid.test(commit)) ||
      (!headFile.startsWith('ref: refs/') && headFile !== parent)) throw new Error('Invalid Git object or ref in prepared publication intent.');
  const ref = headFile.startsWith('ref: refs/') ? headFile.slice(5) : 'HEAD';
  const lock = `${index}.lock`, resultIndex = join(dir, 'result.index');
  const lease = await ownIndexLock(dir, lock, id);
  let armed = plan.installation?.lockGeneration === lease.generation ? plan.installation : undefined;
  let proof;
  try {
    if (digest(await fs.readFile(resultIndex)) !== plan.indexAfter || (await git(['write-tree'], resultIndex)).trim() !== tree) throw new Error('Prepared Git index does not match its immutable publication tree.');
    if (commit) {
      const record = (await git(['show', '-s', '--format=%T%n%P', commit])).trimEnd().split('\n');
      if (record[0] !== tree || (record[1] || null) !== parent) throw new Error('Prepared Git commit does not match its tree and parent.');
    }
    const current = await changes.captureGitMetadataFingerprint();
    const published = Boolean(commit && current.headSha === commit);
    if (current.headFile !== (ref === 'HEAD' && published ? commit : headFile) || (!published && (current.headSha !== parent || current.refsSha256 !== plan.priorRefs))) {
      throw new Error('Target Git branch/HEAD/refs changed; refusing immutable publication.');
    }
    if (!await changes.matchesSnapshotTree(entry.candidateTree!)) throw new Error('Target working tree differs from the accepted candidate; preserve your edits and restore the accepted tree.');
    const publicBytes = await readIndex(index);
    const currentIndex = checksum(publicBytes);
    const handoff = plan.installation ?? { before: plan.indexBefore, after: plan.indexAfter };
    if (!/^[a-f0-9]{64}$/.test(handoff.after)) throw new Error('Invalid prepared index handoff.');
    let source = handoff.after !== plan.indexAfter ? join(dir, `projection-${handoff.after}.index`) : resultIndex;
    let after = handoff.after;
    if (plan.installation && digest(await fs.readFile(source)) !== after) throw new Error('Refreshed publication index no longer matches its pinned handoff.');
    let install = currentIndex !== after;
    // Owning a lock is not authorization. Only the exact generation armed on
    // the parent, still excluding Git writers, can finish a post-ref handoff.
    if (install && (currentIndex !== handoff.before || (published && !armed))) {
      const probe = join(dir, `inspect-${randomUUID()}`);
      try {
        if (publicBytes) await fs.writeFile(probe, publicBytes, { flag: 'wx' });
        const actual = await changes.logicalIndexIdentity(probe);
        const result = await changes.logicalIndexIdentity(resultIndex);
        if (actual === result) {
          // Keep the operator's own semantically complete representation.
          install = false;
        } else if (!published && plan.indexBeforeLogicalV1 === actual) {
          await changes.reprojectPinnedIndex(probe, tree);
          if (await changes.logicalIndexIdentity(probe) !== result) throw new Error('Refreshed index did not reproduce the pinned staging evidence.');
          after = digest(await fs.readFile(probe));
          source = join(dir, `projection-${after}.index`);
          await fs.rename(probe, source);
        } else {
          throw new Error(`Operator Git index changed${!plan.indexBeforeLogicalV1 ? ' or legacy pre-publication staging cannot be proven' : ''}. ` +
            `No index was replaced. Back up your staged work, then stage the exact accepted tree ${tree} before resuming.`);
        }
      } finally { await fs.rm(probe, { force: true }); }
    }
    if (commit && !published) {
      const handoff = { before: currentIndex, after, ...(install ? { lockGeneration: lease.generation } : {}) };
      await changes.accept(entry.scopeId, { indexProjection: { publicationId: id, ...handoff } });
      armed = install ? handoff : undefined;
      if (!await holdsIndexLock(lease.owner, lock)) throw new Error('Lost Git index acquisition before ref CAS; retaining the WAL.');
      await git(['update-ref', '--no-deref', '-m', options.message, ref, commit, parent ?? '0'.repeat(commit.length)]);
    }
    const advanced = await changes.captureGitMetadataFingerprint();
    const installedHead = ref === 'HEAD' ? (commit ?? parent) : headFile;
    if (advanced.headFile !== installedHead || advanced.headSha !== (commit ?? parent)) throw new Error('Target HEAD diverged during publication; preserving the index.');
    // Check all refs, not just the intended advance. Detached HEAD has no refs change.
    if (ref === 'HEAD' || !commit) {
      if (advanced.refsSha256 !== plan.priorRefs) throw new Error('Unexpected target Git refs change.');
    } else {
      const lines = (await git(['show-ref'])).trimEnd().split('\n');
      const old = lines.flatMap(line => line === `${commit} ${ref}` ? parent ? [`${parent} ${ref}`] : [] : [line]);
      if ((old.length ? digest(Buffer.from(old.join('\n') + '\n')) : null) !== plan.priorRefs) throw new Error('Unexpected target Git refs change.');
    }
    if (install) {
      const replacement = join(dir, `install-${randomUUID()}`);
      await fs.copyFile(source, replacement);
      if (!await holdsIndexLock(lease.owner, lock)) throw new Error('Lost Git index acquisition; preserving staged edits.');
      await fs.rename(replacement, index);
    }
    proof = await changes.captureGitMetadataFingerprint();
    if (proof.headFile !== installedHead || proof.headSha !== (commit ?? parent) || proof.refsSha256 !== advanced.refsSha256 ||
        proof.indexSha256 !== (install ? after : currentIndex) || !await changes.matchesSnapshotTree(entry.candidateTree!)) {
      throw new Error('Target changed at publication acknowledgement; retaining immutable WAL.');
    }
  } finally {
    await releaseIndexLock(lease, lock, async () => {
      if (armed) await changes.accept(entry.scopeId, { indexProjection: { publicationId: id, before: armed.before, after: armed.after } });
    });
  }
  // No further index writes. Detect operator changes after unlocking, and
  // pin the verified fingerprint rather than certifying a later observation.
  await changes.markPublished(entry.scopeId, commit ?? undefined, proof);
  await fs.rm(dir, { recursive: true, force: true });
  return commit ?? undefined;
}
