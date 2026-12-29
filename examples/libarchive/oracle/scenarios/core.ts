import { chmod, link, mkdir, open, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError } from '../errors.ts';
import { serializeMatchSpec } from '../fixtures.ts';
import type { MatchSpec, ProbeLinkResolverResult, ProbeMatchResult, ProbeReadDiskEntry } from '../types.ts';
import { assertNoCrash, fileExists, mustExec, sha256, snapshotDirectory } from '../util.ts';
import { type Scenario, normalizeReadDiskEntries, parseJsonOutput } from './helpers.ts';

export const CORE_SCENARIOS: readonly Scenario[] = [
  {
    id: 'extract-disk-workflow',
    category: 'core-library-and-extraction',
    unit: 'core-entry',
    async run({ binaries, fixturesDir, workDir, exec }) {
      const caseId = 'extract-disk-workflow';
      const dest = join(workDir, 'normal-extract');
      await mkdir(dest, { recursive: true });
      const fixturePath = join(fixturesDir, 'extract-normal-rich.tar');

      mustExec(exec, binaries.bsdtar, ['-xpf', fixturePath, '-C', dest], {
        label: 'bsdtar -xpf normal extract',
        caseId,
        phaseId: 'extract-normal',
      });
      const extractedTree = await snapshotDirectory(dest, { includeMtime: true, checkSparse: true });

      const unlockDirs = async () => {
        for (const p of [join(dest, 'ro-dir'), join(dest, 'ro-dir', 'ro-sub')]) {
          if (await fileExists(p)) await chmod(p, 0o755);
        }
      };
      await unlockDirs();

      const execFile = join(dest, 'exec.sh');
      if (!(await fileExists(execFile))) {
        throw new MismatchError('Normal extraction did not materialize exec.sh', { caseId, phaseId: 'extract-normal' });
      }

      await writeFile(execFile, 'sentinel-keep-existing\n');
      const noOver = exec(binaries.bsdtar, ['-xkf', fixturePath, '-C', dest]);
      assertNoCrash(noOver, 'bsdtar -xkf no-overwrite', caseId, 'no-overwrite');
      await unlockDirs();
      if ((await readFile(execFile, 'utf8')) !== 'sentinel-keep-existing\n') {
        throw new MismatchError('bsdtar -k overwrote existing file', { caseId, phaseId: 'no-overwrite' });
      }

      mustExec(exec, binaries.bsdtar, ['-xUpf', fixturePath, '-C', dest], {
        label: 'bsdtar -xUpf unlink',
        caseId,
        phaseId: 'unlink',
      });
      await unlockDirs();
      const replacedText = await readFile(execFile, 'utf8');
      if (replacedText === 'sentinel-keep-existing\n') {
        throw new MismatchError('bsdtar -U did not replace existing file', { caseId, phaseId: 'unlink' });
      }

      await writeFile(execFile, 'newer-sentinel-preserve\n');
      await utimes(execFile, 1700000900, 1700000900);
      const emptyFile = join(dest, 'empty.bin');
      await writeFile(emptyFile, 'older-sentinel-replace\n');
      await utimes(emptyFile, 1600000000, 1600000000);
      const keepNewer = exec(binaries.bsdtar, ['-xpf', fixturePath, '--keep-newer-files', '-C', dest]);
      assertNoCrash(keepNewer, 'bsdtar --keep-newer-files', caseId, 'no-overwrite-newer');
      await unlockDirs();
      if ((await readFile(execFile, 'utf8')) !== 'newer-sentinel-preserve\n') {
        throw new MismatchError('bsdtar --keep-newer-files overwrote a newer existing file', {
          caseId,
          phaseId: 'no-overwrite-newer',
        });
      }
      if ((await readFile(emptyFile)).length !== 0) {
        throw new MismatchError('bsdtar --keep-newer-files failed to overwrite an older existing file', {
          caseId,
          phaseId: 'no-overwrite-newer',
        });
      }

      const defaultDest = join(workDir, 'default-extract');
      await mkdir(defaultDest, { recursive: true });
      mustExec(exec, binaries.bsdtar, ['-xf', fixturePath, '-C', defaultDest, 'suid-strip.sh'], {
        label: 'bsdtar -xf default suid strip',
        caseId,
        phaseId: 'default-suid-strip',
      });
      const defaultTree = await snapshotDirectory(defaultDest);
      const suidEntry = defaultTree.find(entry => entry.path === 'suid-strip.sh');
      if (!suidEntry || ((suidEntry.mode ?? 0) & 0o4000) !== 0) {
        throw new MismatchError(
          `Default bsdtar -xf did not strip setuid bit from suid-strip.sh (mode=${suidEntry?.mode?.toString(8)})`,
          { caseId, phaseId: 'default-suid-strip' },
        );
      }

      return {
        result: {
          tree: extractedTree,
          defaultSuidStripped: true,
          noOverwritePreserved: true,
          noOverwriteNewerVerified: true,
          unlinkReplacedSha256: sha256(replacedText),
        },
        producedArchives: [],
      };
    },
  },
  {
    id: 'core-match-linkresolver-readdisk',
    category: 'core-library-and-extraction',
    unit: 'core-entry',
    async run({ binaries, fixturesDir, workDir, exec }) {
      const caseId = 'core-match-linkresolver-readdisk';
      const matchSpecs: Readonly<Record<string, MatchSpec>> = {
        patternsAndTime: {
          includePatterns: ['dir/*.txt', 'missing-pattern.txt'],
          excludePatterns: ['*alpha*'],
          includeMtimeNewer: 1600000000,
        },
        ownerAndTimeBounds: {
          includeMtimeNewer: 1690000000,
          includeMtimeOlder: 1700001000,
          includeUid: 2000,
          includeGid: 2000,
          includeUname: 'bob',
          includeGname: 'ops',
        },
      };
      const matchResults: Record<string, ProbeMatchResult> = {};
      for (const [key, spec] of Object.entries(matchSpecs)) {
        const specPath = join(workDir, `match-${key}.tsv`);
        await writeFile(specPath, serializeMatchSpec(spec), 'utf8');
        const res = mustExec(
          exec,
          binaries['libarchive-probe'],
          ['match', '--spec', specPath, '--input', join(fixturesDir, 'sample-base.tar')],
          { label: `probe match (${key})`, caseId, phaseId: `match-${key}` },
        );
        matchResults[key] = parseJsonOutput<ProbeMatchResult>(res, `probe match (${key})`, caseId, `match-${key}`);
      }

      const linkSpecPath = join(workDir, 'links.tsv');
      await writeFile(
        linkSpecPath,
        [
          'a.txt\t1\t100\t2\t12',
          'b.txt\t1\t100\t2\t12',
          'other-dev.txt\t2\t100\t2\t9',
          'tri-1.txt\t1\t300\t3\t20',
          'tri-2.txt\t1\t300\t3\t20',
          'tri-3.txt\t1\t300\t3\t20',
          'partial-eof.txt\t1\t400\t2\t7',
          'solo.txt\t1\t200\t1\t5',
          '',
        ].join('\n'),
        'utf8',
      );
      const tarLinks = parseJsonOutput<ProbeLinkResolverResult>(
        mustExec(exec, binaries['libarchive-probe'], ['linkresolver', '--format', 'tar', '--spec', linkSpecPath], {
          label: 'linkresolver tar',
          caseId,
          phaseId: 'linkresolver-tar',
        }),
        'linkresolver tar',
        caseId,
        'linkresolver-tar',
      );
      const newcLinks = parseJsonOutput<ProbeLinkResolverResult>(
        mustExec(exec, binaries['libarchive-probe'], ['linkresolver', '--format', 'newc', '--spec', linkSpecPath], {
          label: 'linkresolver newc',
          caseId,
          phaseId: 'linkresolver-newc',
        }),
        'linkresolver newc',
        caseId,
        'linkresolver-newc',
      );
      const odcLinks = parseJsonOutput<ProbeLinkResolverResult>(
        mustExec(exec, binaries['libarchive-probe'], ['linkresolver', '--format', 'odc', '--spec', linkSpecPath], {
          label: 'linkresolver odc',
          caseId,
          phaseId: 'linkresolver-odc',
        }),
        'linkresolver odc',
        caseId,
        'linkresolver-odc',
      );

      const diskTree = join(workDir, 'disk-tree');
      await mkdir(join(diskTree, 'sub'), { recursive: true });
      await writeFile(join(diskTree, 'orig.txt'), 'disk-file-body\n');
      await chmod(join(diskTree, 'orig.txt'), 0o640);
      await utimes(join(diskTree, 'orig.txt'), 1700000100, 1700000100);
      if (process.platform === 'darwin') {
        try {
          exec('xattr', ['-w', 'user.oracle.test', 'xattr-disk-value', join(diskTree, 'orig.txt')]);
        } catch {
          void 0;
        }
      } else if (process.platform === 'linux') {
        try {
          exec('setfattr', ['-n', 'user.oracle.test', '-v', 'xattr-disk-value', join(diskTree, 'orig.txt')]);
        } catch {
          void 0;
        }
      }
      await link(join(diskTree, 'orig.txt'), join(diskTree, 'hard.txt'));
      await symlink('orig.txt', join(diskTree, 'sym.txt'));
      await writeFile(join(diskTree, 'sub', 'child.txt'), 'child-body\n');
      await chmod(join(diskTree, 'sub', 'child.txt'), 0o755);
      await utimes(join(diskTree, 'sub', 'child.txt'), 1700000200, 1700000200);
      const sparseDiskPath = join(diskTree, 'sparse-disk.bin');
      const sparseHandle = await open(sparseDiskPath, 'w');
      try {
        await sparseHandle.truncate(524288);
        await sparseHandle.write(Buffer.from('DISK-SPARSE-DATA', 'ascii'), 0, 16, 262144);
      } finally {
        await sparseHandle.close();
      }
      await chmod(sparseDiskPath, 0o644);
      await utimes(sparseDiskPath, 1700000300, 1700000300);
      const fifoPath = join(diskTree, 'pipe.fifo');
      const mkfifoRes = exec('mkfifo', [fifoPath]);
      if (mkfifoRes.status === 0 && (await fileExists(fifoPath))) {
        await chmod(fifoPath, 0o644);
        await utimes(fifoPath, 1700000350, 1700000350);
      }

      const physParsed = parseJsonOutput<{ entries?: ProbeReadDiskEntry[] }>(
        mustExec(exec, binaries['libarchive-probe'], ['read-disk', '--physical', '--path', diskTree], {
          label: 'read-disk physical',
          caseId,
          phaseId: 'read-disk-physical',
        }),
        'read-disk physical',
        caseId,
        'read-disk-physical',
      );
      const logParsed = parseJsonOutput<{ entries?: ProbeReadDiskEntry[] }>(
        mustExec(exec, binaries['libarchive-probe'], ['read-disk', '--logical', '--path', diskTree], {
          label: 'read-disk logical',
          caseId,
          phaseId: 'read-disk-logical',
        }),
        'read-disk logical',
        caseId,
        'read-disk-logical',
      );

      return {
        result: {
          matchResults,
          tarLinks: tarLinks.entries,
          newcLinks: newcLinks.entries,
          odcLinks: odcLinks.entries,
          diskPhysical: normalizeReadDiskEntries(physParsed.entries),
          diskLogical: normalizeReadDiskEntries(logParsed.entries),
        },
        producedArchives: [],
      };
    },
  },
];
