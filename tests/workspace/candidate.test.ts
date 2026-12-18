import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  CandidateWorkspace,
  GitWorkspaceRepo,
  MergeQueue,
  RunLedger,
  WorktreePool,
  assertVerifiedCandidate,
  certifyCandidate,
  isEditableManifestPath,
  isVerifiedCandidate,
  publishCandidate,
  snapshotWithManifestAwareLockfiles,
  type AuthoredCandidate,
  type PublishedCandidate,
  type UnitBranchMergeCandidate,
  type VerifiedCandidate,
  type VerifiedUnitBranchMergeCandidate,
  type WiredCandidate,
} from '../../src/workspace/index.js';
import { asCommitOid, asTreeOid, type GateResult } from '../../src/spec/index.js';
import { overlayScopedDelta } from '../../src/workspace/paths.js';
import { GateRunner, withVerificationTree } from '../../src/verification/gate-runner.js';

const dirs: string[] = [];
const rust = { manifestNames: ['Cargo.toml', 'Cargo.lock'], manifestExtensions: [] };

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'aamf-candidate-'));
  dirs.push(root);
  const path = join(root, 'work');
  await mkdir(path);
  const git = new GitWorkspaceRepo({ targetRoot: join(root, 'git'), stateDir: join(root, 'state'), runId: 'candidate' });
  const candidate = new CandidateWorkspace(git, path);
  const set = async (rel: string, content: string) => {
    const abs = join(path, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  };
  return { path, git, candidate, set };
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('CandidateWorkspace', () => {
  it('keeps pure snapshots immutable through mutations and wired verification, and restores either explicit view', async () => {
    const { path, candidate, set } = await setup();
    await set('src/lib.rs', 'authored');
    const pure = await candidate.snapshot();
    await set('src/lib.rs', 'uncommitted');
    expect(await candidate.read('src/lib.rs')).toBe('authored');
    const wired = await candidate.snapshotVerificationView(async () => {
      await set('src/lib.rs', 'wired');
      await set('src/root.rs', 'temporary');
    });

    expect(wired.applied).toBe(true);
    expect(wired.treeOid).not.toBe(pure);
    expect(await candidate.read('src/lib.rs', 'pure')).toBe('authored');
    expect(await candidate.read('src/lib.rs', 'wired')).toBe('wired');
    expect(await candidate.read('src/root.rs', 'pure', { optional: true })).toBeUndefined();
    expect((await candidate.diff(pure, 'wired')).map((d) => d.path)).toEqual(['src/lib.rs', 'src/root.rs']);
    await set('src/lib.rs', 'build mutation');
    expect(await candidate.read('src/lib.rs', 'wired')).toBe('wired');
    await candidate.restore('wired');
    expect(await readFile(join(path, 'src/lib.rs'), 'utf8')).toBe('wired');
    await candidate.restore();
    expect(await readFile(join(path, 'src/lib.rs'), 'utf8')).toBe('authored');
    expect(await candidate.read('src/root.rs', 'wired')).toBe('temporary');
    await expect(candidate.read('src/root.rs')).rejects.toThrow('Missing required candidate file');
  });

  it('wires a freshly snapshotted worktree without deleting excluded dependencies', async () => {
    const { git, path, set } = await setup();
    const candidate = new CandidateWorkspace(git, path, (entry) => entry === 'node_modules');
    await set('src/index.ts', 'authored');
    await set('node_modules/dependency/index.js', 'installed');
    await candidate.snapshot();
    await candidate.snapshotVerificationView(async () => {
      expect(await readFile(join(path, 'node_modules/dependency/index.js'), 'utf8')).toBe('installed');
      await set('src/wiring.ts', 'temporary');
    }, { worktreeIsPure: true });
    expect(await candidate.read('src/wiring.ts', 'wired')).toBe('temporary');
    expect((await candidate.entries('wired')).has('node_modules/dependency/index.js')).toBe(false);
  });

  it('projects cumulative resolver edits onto the pure base and rejects changes to owned temporary wiring', async () => {
    const { git, candidate: base, path, set } = await setup();
    await set('src/lib.rs', 'pure');
    await set('src/remove.rs', 'old');
    await base.snapshot();
    await base.snapshotVerificationView(() => set('src/lib.rs', 'wired'));
    await set('src/leaf.rs', 'first round');
    await rm(join(path, 'src/remove.rs'));
    const edit = new CandidateWorkspace(git, path);
    const first = await edit.snapshotScoped('core', base, ['src'], rust);
    expect(first.violation).toBeUndefined();
    expect(await edit.read('src/lib.rs', 'wired')).toBe('wired');
    expect(await edit.read('src/lib.rs')).toBe('pure');
    expect((await edit.entries()).has('src/remove.rs')).toBe(false);

    await set('src/lib.rs', 'edited wiring');
    expect((await edit.snapshotScoped('core', base, ['src'], rust)).violation).toMatch(/temporary verification wiring/);
    await git.materializeTreeToDir(first.treeOid, path);
    expect(await readFile(join(path, 'src/leaf.rs'), 'utf8')).toBe('first round');
    expect(await readFile(join(path, 'src/lib.rs'), 'utf8')).toBe('pure');
  });

  it('rejects symlink replacement and unowned deletions before overlay', async () => {
    const { candidate, path, set } = await setup();
    await set('src/other.rs', 'base');
    await symlink('other.rs', join(path, 'src/link.rs'));
    const base = await candidate.snapshot();
    await rm(join(path, 'src/link.rs'));
    await set('src/link.rs', 'new');
    expect((await candidate.snapshotScoped('core', base, ['src'], rust)).violation).toMatch(/Symlinks.*src\/link.rs/);
    const regular = await candidate.snapshot();
    await rm(join(path, 'src/other.rs'));
    expect((await candidate.snapshotScoped('core', regular, ['src/link.rs'], rust)).violation).toMatch(/outside allowed paths.*src\/other.rs/);
  });

  it('distinguishes authored replacement characters from invalid UTF-8 bytes', async () => {
    const { candidate, path, set } = await setup();
    const source = '// \uFFFD\nfn main() {}\n';
    await set('source.rs', source);
    await writeFile(join(path, 'invalid.bin'), Buffer.from([0xff]));
    await candidate.snapshot();
    expect(await candidate.read('source.rs')).toBe(source);
    expect(await candidate.read('invalid.bin', 'pure', { skipBinary: true })).toBeUndefined();
  });

  it('overlays only scoped pure edits onto a fresh base and never overlays a wired tree', async () => {
    const { git, candidate, set } = await setup();
    await set('src/lib.rs', 'base');
    await set('src/old.rs', 'remove');
    await set('other.rs', 'base');
    const base = await candidate.snapshot();
    await set('src/lib.rs', 'authored');
    await rm(join(candidate.worktreePath, 'src/old.rs'));
    await set('other.rs', 'unowned');
    const pure = await candidate.snapshot();
    await candidate.snapshotVerificationView(async () => { await set('src/temporary.rs', 'wire'); });
    await candidate.restore();
    await set('other.rs', 'new upstream');
    await set('upstream.rs', 'fresh');
    const onto = await git.writeTreeFromDir(candidate.worktreePath);
    const overlaid = await overlayScopedDelta(git, base, candidate.pureTreeOid, onto, ['src']);
    const entries = await git.readTreeEntries(overlaid);
    expect(entries.has('src/old.rs')).toBe(false);
    expect(entries.has('src/temporary.rs')).toBe(false);
    expect(await git.readBlob(entries.get('src/lib.rs')!.oid)).toBe('authored');
    expect(await git.readBlob(entries.get('other.rs')!.oid)).toBe('new upstream');
    expect(entries.has('upstream.rs')).toBe(true);
    expect(candidate.pureTreeOid).toBe(pure);
  });

  it('fails explicitly for required absent or unreadable manifests and only skips deliberately optional binary/absence', async () => {
    const { git, candidate, set } = await setup();
    await set('crates/a/Cargo.toml', 'manifest');
    await set('crates/a/asset.bin', 'binary\0bytes');
    await candidate.snapshot();
    await rm(join(candidate.worktreePath, 'crates/a/Cargo.toml'));
    expect(await candidate.read('crates/a/Cargo.toml')).toBe('manifest');
    await expect(candidate.read('crates/a/missing.rs')).rejects.toThrow('Missing required candidate file crates/a/missing.rs');
    expect(await candidate.read('crates/a/missing.rs', 'pure', { optional: true })).toBeUndefined();
    await expect(candidate.read('crates/a/asset.bin')).rejects.toThrow('Cannot read binary candidate file');
    expect(await candidate.read('crates/a/asset.bin', 'pure', { skipBinary: true })).toBeUndefined();
    vi.spyOn(git, 'readBlobBytes').mockRejectedValueOnce(new Error('blob unavailable'));
    await expect(candidate.readManifests(rust)).rejects.toThrow('Cannot read required candidate file crates/a/Cargo.toml');
    await expect(candidate.read('../escape')).rejects.toThrow('Invalid candidate path');
  });

  it('reads literal Git filenames without falling back to another blob', async () => {
    const { candidate, set } = await setup();
    await set(' api.rs', 'leading space');
    await set('api.rs', 'plain');
    await set('unit/api.rs ', 'trailing space');
    await candidate.snapshot();
    expect(await candidate.read(' api.rs')).toBe('leading space');
    expect(await candidate.read('api.rs')).toBe('plain');
    expect(await candidate.readUnitFile('unit', 'api.rs ')).toBe('trailing space');
    expect(await candidate.readUnitFile('unit', 'api.rs')).toBeUndefined();
  });

  it('restores a pure candidate when wiring fails without hiding the wiring error', async () => {
    const { path, candidate, set } = await setup();
    await set('src/lib.rs', 'authored');
    await candidate.snapshot();
    await candidate.snapshotVerificationView(async () => { await set('src/lib.rs', 'previous wiring'); });
    await expect(candidate.snapshotVerificationView(async () => {
      await set('src/lib.rs', 'partial wiring');
      throw new Error('wiring failed');
    })).rejects.toThrow('wiring failed');
    expect(await readFile(join(path, 'src/lib.rs'), 'utf8')).toBe('authored');
    expect(await candidate.read('src/lib.rs', 'wired')).toBe('authored');
    expect(candidate.wiredTreeOid).toBe(candidate.pureTreeOid);
  });

  it('reports both errors when wiring and restoration fail', async () => {
    const { git, candidate, set } = await setup();
    await set('src/lib.rs', 'authored');
    await candidate.snapshot();
    vi.spyOn(git, 'materializeTreeToDir').mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('restore failed'));
    const wiringError = new Error('wiring failed');
    await expect(candidate.snapshotVerificationView(() => { throw wiringError; })).rejects.toMatchObject({
      message: expect.stringContaining('wiring failed'),
      cause: wiringError,
      errors: [wiringError, expect.objectContaining({ message: 'restore failed' })],
    });
  });

  it('allows an initial snapshot with lockfile options and uses that snapshot as the default base thereafter', async () => {
    const { candidate, set } = await setup();
    await set('Cargo.lock', 'initial');
    const first = await candidate.snapshot({ manifestPack: rust, lockfiles: {} });
    await set('Cargo.lock', 'incidental');
    const second = await candidate.snapshot({ manifestPack: rust, lockfiles: {} });
    expect(second).toBe(first);
    expect(await candidate.read('Cargo.lock')).toBe('initial');
  });

  it('reads tracked manifest symlinks from the selected tree, not the working directory', async () => {
    const { path, candidate, set } = await setup();
    await set('manifest.txt', 'pure content');
    await set('unit/.keep', '');
    await symlink('../manifest.txt', join(path, 'unit', 'manifest-link'));
    await symlink('manifest-link', join(path, 'unit', 'Cargo.toml'));
    await candidate.snapshot();
    await candidate.snapshotVerificationView(() => set('manifest.txt', 'wired content'));
    await set('manifest.txt', 'dirty content');
    expect(await candidate.readManifests(rust)).toEqual([{ path: 'unit/Cargo.toml', content: 'pure content' }]);
    expect(await candidate.readUnitFile('unit', 'Cargo.toml', 'wired')).toBe('wired content');
    expect(await candidate.read('unit/Cargo.toml', 'pure', { skipBinary: true })).toBeUndefined();
  });

  it.each([
    ['../outside.toml', 'escapes tree'],
    ['/outside.toml', 'Invalid candidate symlink target'],
    ['Cargo.toml', 'Too many candidate symlinks'],
    ['missing.toml', 'Missing required candidate file'],
  ])('fails closed when a manifest link targets %s', async (target, error) => {
    const { path, candidate } = await setup();
    await symlink(target, join(path, 'Cargo.toml'));
    await candidate.snapshot();
    await expect(candidate.readManifests(rust)).rejects.toThrow(error);
  });

  it('loads one index for concurrent and batched reads of the same tree', async () => {
    const { git, candidate, set } = await setup();
    await set('src/a.rs', 'a');
    await set('src/b.rs', 'b');
    await candidate.snapshot();
    const readEntries = vi.spyOn(git, 'readTreeEntries');
    expect(await Promise.all([candidate.read('src/a.rs'), candidate.read('src/b.rs')])).toEqual(['a', 'b']);
    expect(await candidate.readFiles(['src/b.rs', 'src/a.rs'])).toEqual([
      { path: 'src/b.rs', content: 'b' }, { path: 'src/a.rs', content: 'a' },
    ]);
    expect(readEntries).toHaveBeenCalledTimes(1);
  });

  it('reads and overlays literal Git paths without aliasing whitespace', async () => {
    const { candidate, git, set } = await setup();
    await set('unit/source.rs', 'original');
    const base = await candidate.snapshot();
    await set('unit/source.rs ', 'different file');
    await candidate.snapshot();
    expect(await candidate.read('unit/source.rs ')).toBe('different file');
    const overlay = await overlayScopedDelta(git, base, candidate.pureTreeOid, base, ['unit/source.rs']);
    expect(await git.diffTrees(base, overlay)).toEqual([]);
  });

  it('preserves targeted owned lockfiles, reverts incidental and unowned locks, and keeps manifest coupling', async () => {
    const { git, path, candidate, set } = await setup();
    await set('Cargo.lock', 'root base');
    await set('crates/a/Cargo.lock', 'nested base');
    await set('crates/a/Cargo.toml', '[package]\nname="a"');
    const base = await candidate.snapshot();
    await set('Cargo.lock', 'root incidental');
    await set('crates/a/Cargo.lock', 'nested targeted');
    const targeted = await snapshotWithManifestAwareLockfiles({ gitRepo: git, languagePack: rust }, base, path, {
      ownedPaths: ['crates/a'],
      expectedPaths: ['crates/a/Cargo.lock'],
    });
    expect(targeted.revertedLockfiles).toEqual(['Cargo.lock']);
    expect(await readFile(join(path, 'Cargo.lock'), 'utf8')).toBe('root base');
    const targetedEntries = await git.readTreeEntries(targeted.treeOid);
    expect(await git.readBlob(targetedEntries.get('crates/a/Cargo.lock')!.oid)).toBe('nested targeted');

    await set('Cargo.lock', 'root targeted');
    const root = await snapshotWithManifestAwareLockfiles({ gitRepo: git, languagePack: rust }, base, path, {
      findings: [{ id: 'lock', severity: 'critical', category: 'lock', message: 'Regenerate Cargo.lock', filePath: 'Cargo.lock' }],
    });
    expect(root.revertedLockfiles).toEqual(['crates/a/Cargo.lock']);
    expect((await git.readTreeEntries(root.treeOid)).get('Cargo.lock')).toBeDefined();
    expect(await readFile(join(path, 'crates/a/Cargo.lock'), 'utf8')).toBe('nested base');

    await set('crates/a/Cargo.toml', '[package]\nname="changed"');
    await set('crates/a/Cargo.lock', 'coupled');
    await set('Cargo.lock', 'unowned even with manifest');
    const coupled = await snapshotWithManifestAwareLockfiles({ gitRepo: git, languagePack: rust }, base, path, { ownedPaths: ['crates/a'] });
    expect(coupled.changedManifestPaths).toEqual(['crates/a/Cargo.toml']);
    expect(coupled.revertedLockfiles).toEqual(['Cargo.lock']);
    expect(await readFile(join(path, 'crates/a/Cargo.lock'), 'utf8')).toBe('coupled');
    expect(isEditableManifestPath('Cargo.lock', rust)).toBe(false);
  });

  it('couples only matching ancestor lockfiles and permits basename findings only inside explicit ownership', async () => {
    const { git, path, candidate, set } = await setup();
    await set('Cargo.lock', 'root base');
    await set('crates/a/Cargo.toml', '[package]\nname="a"');
    await set('crates/b/Cargo.lock', 'nested base');
    await set('crates/b/Cargo.toml', '[package]\nname="b"');
    const base = await candidate.snapshot();
    await set('crates/a/Cargo.toml', '[package]\nname="changed"');
    await set('Cargo.lock', 'workspace refresh');
    await set('crates/b/Cargo.lock', 'unrelated nested refresh');
    const coupled = await snapshotWithManifestAwareLockfiles({ gitRepo: git, languagePack: rust }, base, path);
    expect(coupled.revertedLockfiles).toEqual(['crates/b/Cargo.lock']);
    expect(await readFile(join(path, 'Cargo.lock'), 'utf8')).toBe('workspace refresh');
    expect(await readFile(join(path, 'crates/b/Cargo.lock'), 'utf8')).toBe('nested base');

    await set('crates/b/Cargo.toml', '[package]\nname="changed"');
    await set('crates/b/Cargo.lock', 'nested refresh');
    await set('crates/a/Cargo.lock', 'new local lock');
    const nearest = await snapshotWithManifestAwareLockfiles({ gitRepo: git, languagePack: rust }, base, path);
    expect(nearest.revertedLockfiles).toEqual(['Cargo.lock']);
    expect(await readFile(join(path, 'Cargo.lock'), 'utf8')).toBe('root base');
    expect(await readFile(join(path, 'crates/b/Cargo.lock'), 'utf8')).toBe('nested refresh');

    const finding = { id: 'lock', severity: 'critical' as const, category: 'lock', message: 'Regenerate Cargo.lock' };
    await set('Cargo.lock', 'explicit root refresh');
    const unscoped = await snapshotWithManifestAwareLockfiles({ gitRepo: git, languagePack: rust }, base, path, { findings: [finding] });
    expect(unscoped.revertedLockfiles).toEqual(['Cargo.lock']);
    expect(await readFile(join(path, 'Cargo.lock'), 'utf8')).toBe('root base');
    await set('Cargo.lock', 'outside the lease');
    await set('crates/a/Cargo.lock', 'explicitly owned');
    const scoped = await snapshotWithManifestAwareLockfiles({ gitRepo: git, languagePack: rust }, base, path, {
      ownedPaths: ['crates/a'], findings: [{ ...finding, repairPaths: ['crates/a/Cargo.lock'] }],
    });
    expect(scoped.revertedLockfiles).toEqual(['Cargo.lock', 'crates/b/Cargo.lock']);
    expect(await readFile(join(path, 'crates/a/Cargo.lock'), 'utf8')).toBe('explicitly owned');
  });

  it('keeps only generated locks coupled to an edited manifest declared by a new pack', async () => {
    const { git, path, candidate, set } = await setup();
    const pack = {
      manifestNames: ['project.toy'],
      manifestExtensions: [],
      manifestFormats: [{ name: 'project.toy', generatedLockfiles: ['resolved.toy'] }],
    };
    await set('project.toy', 'base manifest');
    await set('resolved.toy', 'base lock');
    await set('plugin/project.toy', 'plugin manifest');
    await set('plugin/resolved.toy', 'plugin lock');
    const base = await candidate.snapshot();
    await set('project.toy', 'edited manifest');
    await set('resolved.toy', 'coupled lock');
    await set('plugin/resolved.toy', 'incidental lock');

    expect(await snapshotWithManifestAwareLockfiles({ gitRepo: git, languagePack: pack }, base, path)).toMatchObject({
      changedManifestPaths: ['project.toy'], revertedLockfiles: ['plugin/resolved.toy'],
    });
    expect(await readFile(join(path, 'resolved.toy'), 'utf8')).toBe('coupled lock');
    expect(await readFile(join(path, 'plugin/resolved.toy'), 'utf8')).toBe('plugin lock');
  });

  it('records wired provenance without replacing the subject or weakening GateRunner exact-tree enforcement', async () => {
    const { candidate, set } = await setup();
    await set('src/lib.rs', 'pure');
    const pure = await candidate.snapshot();
    const wired = await candidate.snapshotVerificationView(async () => { await set('src/lib.rs', 'wired'); });
    const base = { gateName: 'build', tier: 1 as const, passed: true, treeOid: pure, durationMs: 1, findings: [], evidence: { gateKind: 'build', exitCode: 0 } };
    const runner = new GateRunner();
    const result = await runner.runAll(pure, [{ name: 'build', tier: 1, gateKind: 'build', run: async () => withVerificationTree(base, wired.treeOid) }]);
    expect(result.passed).toBe(true);
    expect(result.results[0]?.treeOid).toBe(pure);
    expect(result.results[0]?.evidence).toEqual({ gateKind: 'build', exitCode: 0, verificationTreeOid: wired.treeOid });
    expect(withVerificationTree(base, pure)).toBe(base);
    const mismatch = await runner.runAll(pure, [{ name: 'build', tier: 1, gateKind: 'build', run: async () => ({ ...base, treeOid: wired.treeOid }) }]);
    expect(mismatch.failedResults[0]?.findings[0]?.category).toBe('tree-oid-mismatch');
  });

  it('enforces Authored -> Wired -> Verified -> Published candidate typestate transitions and rejects invalid promotions', async () => {
    const { candidate, set } = await setup();
    await set('src/lib.rs', 'base');
    const baseTree = await candidate.snapshot();
    await set('src/lib.rs', 'authored');
    const pureTree = await candidate.snapshot({ baseTreeOid: baseTree });

    const authored = candidate.authoredCandidate();
    expect(authored).toEqual({ kind: 'authored', pureTreeOid: pureTree, baseTreeOid: baseTree });

    const view = await candidate.snapshotVerificationView(async () => {
      await set('src/lib.rs', 'wired');
      await set('src/temp.rs', 'temporary');
    });
    expect(view.wired).toEqual({ kind: 'wired', pureTreeOid: pureTree, wiredTreeOid: view.treeOid });

    // Compile-time guarantees: WiredCandidate is never assignable to AuthoredCandidate or VerifiedCandidate,
    // and publication boundaries reject WiredCandidate at compile time.
    expectTypeOf<WiredCandidate>().not.toExtend<AuthoredCandidate>();
    expectTypeOf<WiredCandidate>().not.toExtend<VerifiedCandidate>();
    expectTypeOf<WiredCandidate>().not.toExtend<Parameters<typeof publishCandidate>[0]>();
    expectTypeOf<WiredCandidate>().not.toExtend<VerifiedUnitBranchMergeCandidate['candidate']>();
    expectTypeOf<WiredCandidate>().not.toExtend<Extract<UnitBranchMergeCandidate, { candidate: VerifiedCandidate }>['candidate']>();

    const passingGate: GateResult = withVerificationTree(
      { gateName: 'unit-build', tier: 1, passed: true, treeOid: pureTree, durationMs: 10, findings: [], evidence: { gateKind: 'build', exitCode: 0 } },
      view.treeOid,
    );
    const failingGate: GateResult = {
      gateName: 'unit-test', tier: 1, passed: false, treeOid: pureTree, durationMs: 10,
      findings: [{ id: 'f1', severity: 'critical', category: 'test', message: 'assertion failed' }],
    };

    // Failing or empty gates cannot construct a VerifiedCandidate.
    expect(() => candidate.certify([])).toThrow('at least one passing gate is required');
    expect(() => candidate.certify([passingGate, failingGate])).toThrow('failing gate(s): unit-test');

    // A WiredCandidate or wired tree cannot be certified as promotable pureTreeOid.
    expect(() => certifyCandidate(view.wired as unknown as AuthoredCandidate, [passingGate])).toThrow('WiredCandidate cannot be certified');
    expect(() => certifyCandidate({ kind: 'authored', pureTreeOid: view.treeOid }, [passingGate])).toThrow('Cannot certify wired tree');
    const otherTreeGate: GateResult = { ...passingGate, treeOid: baseTree, evidence: { gateKind: 'build' } };
    expect(() => certifyCandidate(authored, [otherTreeGate])).toThrow(`attested tree ${baseTree}`);

    // Unsealed / forged VerifiedCandidate objects are rejected at runtime.
    const forged = {
      kind: 'verified' as const,
      pureTreeOid: pureTree,
      verificationTreeOid: view.treeOid,
      gates: [passingGate],
      verifiedAt: '2026-12-17T00:00:00.000Z',
    };
    expect(isVerifiedCandidate(forged)).toBe(false);
    expect(isVerifiedCandidate(view.wired)).toBe(false);
    expect(isVerifiedCandidate(null)).toBe(false);
    expect(() => assertVerifiedCandidate(view.wired)).toThrow('kind: wired');
    expect(() => assertVerifiedCandidate('not-an-object')).toThrow('kind: string');
    expect(() => publishCandidate(view.wired as unknown as VerifiedCandidate, asCommitOid('commit-1'))).toThrow('non-verified candidate');

    // Valid certification and publication succeed cleanly.
    const verified = candidate.certify([passingGate], { verifiedAt: '2026-12-17T00:00:00.000Z' });
    expect(isVerifiedCandidate(verified)).toBe(true);
    expect(verified).toEqual({
      kind: 'verified',
      pureTreeOid: pureTree,
      verificationTreeOid: view.treeOid,
      gates: [passingGate],
      verifiedAt: '2026-12-17T00:00:00.000Z',
    });

    const published = publishCandidate(verified, asCommitOid('commit-abc'));
    expectTypeOf(published).toEqualTypeOf<PublishedCandidate>();
    expect(published).toEqual({ kind: 'published', pureTreeOid: pureTree, commitOid: asCommitOid('commit-abc') });

    // Provisional mode allows failed semantic-audit gates while still rejecting
    // failed deterministic gates or audit-only gate sets.
    const failedAuditGate: GateResult = {
      gateName: 'unit-audit:core',
      tier: 2,
      passed: false,
      treeOid: pureTree,
      durationMs: 12,
      findings: [{ id: 'debt-1', severity: 'major', category: 'parity', message: 'open semantic debt' }],
      evidence: { gateKind: 'semantic-audit', status: 'failed' },
    };
    expect(() => candidate.certify([passingGate, failedAuditGate])).toThrow('failing gate(s): unit-audit:core');
    expect(() => candidate.certify([failedAuditGate], { allowProvisionalAuditDebt: true })).toThrow(
      'at least one passing deterministic gate is required',
    );
    expect(() => candidate.certify([passingGate, failingGate, failedAuditGate], { allowProvisionalAuditDebt: true })).toThrow(
      'failing deterministic gate(s): unit-test',
    );
    const provisional = candidate.certify([passingGate, failedAuditGate], {
      allowProvisionalAuditDebt: true,
      verifiedAt: '2026-12-17T00:00:00.000Z',
    });
    expect(isVerifiedCandidate(provisional)).toBe(true);
    expect(provisional.gates).toEqual([passingGate, failedAuditGate]);
  });

  it('publishes VerifiedCandidate through MergeQueue and blocks WiredCandidate / wired trees at runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-candidate-mq-'));
    dirs.push(root);
    const targetRoot = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(targetRoot, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await mkdir(join(targetRoot, 'crates', 'core'), { recursive: true });
    await writeFile(join(targetRoot, 'crates', 'core', 'lib.rs'), 'pub fn init() {}\n');

    const git = new GitWorkspaceRepo({ targetRoot, stateDir, runId: 'run-cand-mq' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const init = await git.initRun(ledger, { planHash: 'plan-1' });
      const gitDir = await git.getGitDir();
      const worktreePool = new WorktreePool({ gitDir, stateDir, runId: 'run-cand-mq' });
      const queue = new MergeQueue({ gitRepo: git, ledger, worktreePool });

      const lease = await worktreePool.acquire(init.commitOid);
      let pureTree: ReturnType<typeof asTreeOid>;
      let wiredView: Awaited<ReturnType<CandidateWorkspace['snapshotVerificationView']>>;
      let passingGate: GateResult;
      let verified: VerifiedCandidate;
      try {
        const cw = new CandidateWorkspace(git, lease.path);
        await mkdir(join(lease.path, 'crates', 'core'), { recursive: true });
        await writeFile(join(lease.path, 'crates', 'core', 'lib.rs'), 'pub fn pure_fn() {}\n');
        pureTree = await cw.snapshot({ baseTreeOid: init.treeOid });
        wiredView = await cw.snapshotVerificationView(async () => {
          await writeFile(join(lease.path, 'crates', 'core', 'temp_wire.rs'), '// temp\n');
        });
        passingGate = withVerificationTree(
          { gateName: 'unit-build', tier: 1, passed: true, treeOid: pureTree, durationMs: 5, findings: [], evidence: { gateKind: 'build' } },
          wiredView.treeOid,
        );
        verified = cw.certify([passingGate]);
      } finally {
        await lease.release();
      }

      const common = {
        generation: 0,
        planHash: 'plan-1',
        unitId: 'core',
        unitVersion: 1,
        baseCommit: init.commitOid,
        ownedUnitPaths: ['crates/core'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
      };

      // Runtime guards reject WiredCandidate, wired treeOid, and missing treeOid.
      await expect(
        queue.submitVerifiedCandidate({
          ...common,
          candidate: wiredView.wired as unknown as VerifiedCandidate,
        }),
      ).rejects.toThrow('non-verified candidate');

      await expect(
        queue.submitUnitBranch({
          ...common,
          ...wiredView.wired,
        } as unknown as UnitBranchMergeCandidate),
      ).rejects.toThrow('Cannot publish a WiredCandidate');

      await expect(
        queue.submitUnitBranch({
          ...common,
          pureTreeOid: wiredView.treeOid,
          initialGateResults: [passingGate],
        }),
      ).rejects.toThrow('Cannot publish temporary wired tree');

      await expect(
        queue.submitUnitBranch(common as unknown as UnitBranchMergeCandidate),
      ).rejects.toThrow('missing pureTreeOid / verified candidate');

      // Submitting the VerifiedCandidate promotes the pure tree (never the wired tree).
      const merged = await queue.submitVerifiedCandidate({ ...common, candidate: verified });
      expect(merged.status).toBe('merged');
      if (merged.status === 'merged') {
        expect(merged.published).toEqual({
          kind: 'published',
          pureTreeOid: merged.treeOid,
          commitOid: merged.commitOid,
        });
        const entries = await git.readTreeEntries(merged.treeOid);
        expect(entries.has('crates/core/temp_wire.rs')).toBe(false);
        expect(await git.readBlob(entries.get('crates/core/lib.rs')!.oid)).toBe('pub fn pure_fn() {}\n');
      }
    } finally {
      ledger.close();
    }
  });
});
