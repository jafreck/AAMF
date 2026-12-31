import { chmod, link, mkdir, open, readFile, readdir, realpath, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError } from '../errors.ts';
import { buildMinimalCpioNewc, buildMinimalZip } from '../fixtures.ts';
import type { ProducedArchive } from '../types.ts';
import { asBuffer, asUtf8, assertNoCrash, fileExists, mustExec, sha256, snapshotDirectory } from '../util.ts';
import { type Scenario, normalizeInspectResult, readRequiredOutput, runProbeInspect } from './helpers.ts';

const linesOf = (value: string | Buffer): string[] => asUtf8(value).split(/\r?\n/).filter(Boolean).sort();

export const CLI_SCENARIOS: readonly Scenario[] = [
  {
    id: 'cli-bsdtar',
    category: 'cli-tools',
    unit: 'cli-bsdtar',
    async run({ binaries, fixturesDir, workDir, exec }) {
      const caseId = 'cli-bsdtar';
      const producedArchives: ProducedArchive[] = [];
      const srcTree = join(workDir, 'src');
      await mkdir(join(srcTree, 'sub'), { recursive: true });
      await writeFile(join(srcTree, 'root.txt'), 'bsdtar-root-content\n');
      await writeFile(join(srcTree, 'sub', 'keep.txt'), 'bsdtar-keep-content\n');
      await writeFile(join(srcTree, 'sub', 'skip.tmp'), 'bsdtar-skip-content\n');
      await symlink('root.txt', join(srcTree, 'deref.lnk'));

      const fixedFlags = ['--format', 'pax', '--numeric-owner', '--uid', '1000', '--gid', '1000', '--mtime', '@1700000000'];
      const tarGz = join(workDir, 'out.tar.gz');
      mustExec(exec, binaries.bsdtar, ['-czf', tarGz, ...fixedFlags, '--exclude', '*.tmp', '-C', srcTree, 'root.txt', 'sub'], { label: 'bsdtar -czf', caseId, phaseId: 'create' });
      const tarGzBytes = await readRequiredOutput(tarGz, 'bsdtar -czf', caseId, 'create');

      const derefTar = join(workDir, 'deref.tar');
      mustExec(exec, binaries.bsdtar, ['-cLf', derefTar, ...fixedFlags, '-C', srcTree, 'deref.lnk'], { label: 'bsdtar -cLf', caseId, phaseId: 'deref' });
      const derefInspected = runProbeInspect(binaries['libarchive-probe'], derefTar, {}, exec, caseId, 'inspect-deref');
      if (derefInspected.result.status !== 0 || derefInspected.parsed.entries?.[0]?.filetype !== 'file') {
        throw new MismatchError('bsdtar -L did not dereference symlink to regular file', { caseId, phaseId: 'deref' });
      }

      const listed = linesOf(mustExec(exec, binaries.bsdtar, ['-tf', tarGz], { label: 'bsdtar -tf', caseId, phaseId: 'list' }).stdout);
      const verboseOut = asUtf8(mustExec(exec, binaries.bsdtar, ['-tvf', tarGz], { label: 'bsdtar -tvf', caseId, phaseId: 'verbose-list' }).stdout);
      const verboseLines = verboseOut.split(/\r?\n/).filter(Boolean);
      const rootVerbose = verboseLines.find(line => line.endsWith('root.txt'));
      if (!rootVerbose || !rootVerbose.startsWith('-rw')) {
        throw new MismatchError(`bsdtar -tvf unexpected verbose format: ${JSON.stringify(verboseLines)}`, {
          caseId,
          phaseId: 'verbose-list',
        });
      }

      const extractDir = join(workDir, 'extract-subst');
      await mkdir(extractDir, { recursive: true });
      mustExec(exec, binaries.bsdtar, ['-xf', tarGz, '-C', extractDir, '-s', '#^sub#rewritten#'], { label: 'bsdtar -xf -s', caseId, phaseId: 'extract-subst' });

      const stripDir = join(workDir, 'extract-strip');
      await mkdir(stripDir, { recursive: true });
      mustExec(exec, binaries.bsdtar, ['-xf', tarGz, '-C', stripDir, '--strip-components', '1', 'sub/keep.txt'], { label: 'bsdtar --strip-components', caseId, phaseId: 'strip-components' });

      const filesFrom = join(workDir, 'files-from.null');
      await writeFile(filesFrom, 'root.txt\0sub/keep.txt\0');
      const autoZst = join(workDir, 'auto.tar.zst');
      mustExec(exec, binaries.bsdtar, ['-caf', autoZst, '--null', '-T', filesFrom, '--numeric-owner', '--uid', '1000', '--gid', '1000', '--mtime', '@1700000000', '-C', srcTree], { label: 'bsdtar -caf -T', caseId, phaseId: 'files-from-auto' });

      const autoExtensions: Array<readonly [string, string]> = [
        ['bsdtar-auto-bz2', join(workDir, 'auto.tar.bz2')],
        ['bsdtar-auto-xz', join(workDir, 'auto.tar.xz')],
        ['bsdtar-auto-lz4', join(workDir, 'auto.tar.lz4')],
        ['bsdtar-auto-zip', join(workDir, 'auto.zip')],
      ];
      for (const [label, outPath] of autoExtensions) {
        mustExec(exec, binaries.bsdtar, ['-caf', outPath, '--numeric-owner', '--uid', '1000', '--gid', '1000', '--mtime', '@1700000000', '-C', srcTree, 'root.txt', 'sub/keep.txt'], {
          label: `bsdtar -caf (${label})`,
          caseId,
          phaseId: label,
        });
        await readRequiredOutput(outPath, `bsdtar -caf (${label})`, caseId, label);
      }

      const cmdlineDerefTar = join(workDir, 'cmdline-deref.tar');
      mustExec(exec, binaries.bsdtar, ['-cHf', cmdlineDerefTar, ...fixedFlags, '-C', srcTree, 'deref.lnk'], { label: 'bsdtar -cHf', caseId, phaseId: 'cmdline-deref' });
      const cmdlineDerefEntry = runProbeInspect(binaries['libarchive-probe'], cmdlineDerefTar, {}, exec, caseId, 'inspect-cmdline-deref').parsed.entries?.[0];
      if (cmdlineDerefEntry?.filetype !== 'file') {
        throw new MismatchError('bsdtar -H did not dereference command-line symlink', { caseId, phaseId: 'cmdline-deref' });
      }

      const blockTar = join(workDir, 'blocked.tar');
      mustExec(exec, binaries.bsdtar, ['-cf', blockTar, '-b', '20', '--format', 'ustar', '--numeric-owner', '--uid', '1000', '--gid', '1000', '--mtime', '@1700000000', '-C', srcTree, 'root.txt'], { label: 'bsdtar -b 20', caseId, phaseId: 'block-factor' });
      const blockTarBytes = await readRequiredOutput(blockTar, 'bsdtar -b 20', caseId, 'block-factor');
      if (blockTarBytes.length === 0 || blockTarBytes.length % 10240 !== 0) {
        throw new MismatchError(`bsdtar -b 20 output size ${blockTarBytes.length} not aligned to 10240 bytes`, { caseId, phaseId: 'block-factor' });
      }

      const mergedZip = join(workDir, 'merged.zip');
      mustExec(exec, binaries.bsdtar, ['-cf', mergedZip, '--format', 'zip', `@${tarGz}`], { label: 'bsdtar @archive', caseId, phaseId: 'at-archive-merge' });

      const stdoutRes = mustExec(exec, binaries.bsdtar, ['-xOf', tarGz, 'root.txt'], { label: 'bsdtar -xOf', caseId, phaseId: 'extract-stdout' });
      const stdinListed = linesOf(mustExec(exec, binaries.bsdtar, ['-tf', '-'], { label: 'bsdtar -tf -', caseId, phaseId: 'stdin-list', options: { input: tarGzBytes } }).stdout);

      const modeSrc = join(workDir, 'mode-src');
      await mkdir(join(modeSrc, 'mode-dir'), { recursive: true });
      await writeFile(join(modeSrc, 'mode-file.txt'), 'mode-change-test\n');
      await chmod(join(modeSrc, 'mode-file.txt'), 0o600);
      await chmod(join(modeSrc, 'mode-dir'), 0o777);
      const modeTar = join(workDir, 'mode.tar');
      mustExec(exec, binaries.bsdtar, ['-cf', modeTar, ...fixedFlags, '--mode', 'a+rX,go-w', '-C', modeSrc, 'mode-file.txt', 'mode-dir'], { label: 'bsdtar --mode', caseId, phaseId: 'mode-option' });
      const modeInspected = runProbeInspect(binaries['libarchive-probe'], modeTar, {}, exec, caseId, 'inspect-mode');
      const modeEntries = Object.fromEntries((modeInspected.parsed.entries ?? []).map(e => [(e.pathname ?? '').replace(/\/$/, ''), e.mode]));
      if (modeEntries['mode-file.txt'] !== 0o644 || modeEntries['mode-dir'] !== 0o755) {
        throw new MismatchError(`bsdtar --mode a+rX,go-w unexpected modes: ${JSON.stringify(modeEntries)}`, { caseId, phaseId: 'mode-option' });
      }
      const badMode = exec(binaries.bsdtar, ['-cf', join(workDir, 'badmode.tar'), '--mode', 'invalid=mode', '-C', srcTree, 'root.txt']);
      assertNoCrash(badMode, 'bsdtar --mode invalid', caseId, 'mode-invalid');
      if (badMode.status === 0) throw new MismatchError('bsdtar --mode accepted invalid mode', { caseId, phaseId: 'mode-invalid' });

      const appendTar = join(workDir, 'append.tar');
      mustExec(exec, binaries.bsdtar, ['-cf', appendTar, ...fixedFlags, '-C', srcTree, 'root.txt'], { label: 'bsdtar -cf append', caseId, phaseId: 'append-init' });
      mustExec(exec, binaries.bsdtar, ['-rf', appendTar, '--numeric-owner', '--uid', '1000', '--gid', '1000', '--mtime', '@1700000000', '-C', srcTree, 'sub/keep.txt'], { label: 'bsdtar -rf', caseId, phaseId: 'append-add' });
      const appendListed = linesOf(mustExec(exec, binaries.bsdtar, ['-tf', appendTar], { label: 'bsdtar -tf append', caseId, phaseId: 'append-list' }).stdout);
      const appendRead = mustExec(exec, binaries.bsdtar, ['-xOf', appendTar, 'sub/keep.txt'], { label: 'bsdtar -xOf append', caseId, phaseId: 'append-read' });

      const updateSrc = join(workDir, 'update-src');
      await mkdir(updateSrc, { recursive: true });
      const updateFile = join(updateSrc, 'item.txt');
      await writeFile(updateFile, 'update-v1\n');
      await utimes(updateFile, 1700000000, 1700000000);
      const updateTar = join(workDir, 'update.tar');
      mustExec(exec, binaries.bsdtar, ['-cf', updateTar, '--format', 'pax', '--numeric-owner', '--uid', '1000', '--gid', '1000', '-C', updateSrc, 'item.txt'], { label: 'bsdtar -cf update', caseId, phaseId: 'update-init' });
      mustExec(exec, binaries.bsdtar, ['-uf', updateTar, '--numeric-owner', '--uid', '1000', '--gid', '1000', '-C', updateSrc, 'item.txt'], { label: 'bsdtar -uf noop', caseId, phaseId: 'update-noop' });
      const updateCountBefore = linesOf(mustExec(exec, binaries.bsdtar, ['-tf', updateTar], { label: 'bsdtar -tf update1', caseId, phaseId: 'update-noop' }).stdout).length;
      await writeFile(updateFile, 'update-v2-newer\n');
      await utimes(updateFile, 1700000500, 1700000500);
      mustExec(exec, binaries.bsdtar, ['-uf', updateTar, '--numeric-owner', '--uid', '1000', '--gid', '1000', '-C', updateSrc, 'item.txt'], { label: 'bsdtar -uf newer', caseId, phaseId: 'update-newer' });
      const updateCountAfter = linesOf(mustExec(exec, binaries.bsdtar, ['-tf', updateTar], { label: 'bsdtar -tf update2', caseId, phaseId: 'update-newer' }).stdout).length;
      if (updateCountBefore !== 1 || updateCountAfter !== 2) {
        throw new MismatchError(`bsdtar -u counts unexpected: before=${updateCountBefore}, after=${updateCountAfter}`, { caseId, phaseId: 'update-newer' });
      }

      const excludeFile = join(workDir, 'exclude.patterns');
      await writeFile(excludeFile, '*.tmp\n');
      const exclFromTar = join(workDir, 'exclude-from.tar');
      mustExec(exec, binaries.bsdtar, ['-cf', exclFromTar, ...fixedFlags, '-X', excludeFile, '-C', srcTree, 'root.txt', 'sub'], { label: 'bsdtar -X', caseId, phaseId: 'exclude-from' });
      const exclFromList = linesOf(mustExec(exec, binaries.bsdtar, ['-tf', exclFromTar], { label: 'bsdtar -tf -X', caseId, phaseId: 'exclude-from' }).stdout);
      const includeListed = linesOf(mustExec(exec, binaries.bsdtar, ['-tf', tarGz, '--include', 'sub/*'], { label: 'bsdtar --include', caseId, phaseId: 'include' }).stdout);

      const fastReadDir = join(workDir, 'fast-read');
      await mkdir(fastReadDir, { recursive: true });
      mustExec(exec, binaries.bsdtar, ['-xqf', tarGz, '-C', fastReadDir, 'root.txt'], { label: 'bsdtar -xqf', caseId, phaseId: 'fast-read' });

      const noMtimeDir = join(workDir, 'no-mtime');
      await mkdir(noMtimeDir, { recursive: true });
      mustExec(exec, binaries.bsdtar, ['-xmf', tarGz, '-C', noMtimeDir, 'root.txt'], { label: 'bsdtar -xmf', caseId, phaseId: 'no-mtime' });
      if (Math.floor((await stat(join(noMtimeDir, 'root.txt'))).mtimeMs / 1000) <= 1700000000) {
        throw new MismatchError('bsdtar -m unexpectedly restored archived mtime', { caseId, phaseId: 'no-mtime' });
      }

      const unlinkDir = join(workDir, 'unlink');
      await mkdir(unlinkDir, { recursive: true });
      await writeFile(join(unlinkDir, 'root.txt'), 'old-hardlink-content\n');
      await link(join(unlinkDir, 'root.txt'), join(unlinkDir, 'partner.txt'));
      mustExec(exec, binaries.bsdtar, ['-xUf', tarGz, '-C', unlinkDir, 'root.txt'], { label: 'bsdtar -xUf', caseId, phaseId: 'unlink-first' });
      if ((await readFile(join(unlinkDir, 'partner.txt'), 'utf8')) !== 'old-hardlink-content\n') {
        throw new MismatchError('bsdtar -U mutated hardlink partner instead of unlinking', { caseId, phaseId: 'unlink-first' });
      }

      const sparseSrc = join(workDir, 'sparse-src');
      await mkdir(sparseSrc, { recursive: true });
      const sparseFile = join(sparseSrc, 'sparse-cli.bin');
      const fh = await open(sparseFile, 'w');
      try {
        await fh.truncate(524288);
        await fh.write(Buffer.from('CLI-SPARSE-ONE!!', 'ascii'), 0, 16, 65536);
        await fh.write(Buffer.from('CLI-SPARSE-TWO!!', 'ascii'), 0, 16, 327680);
      } finally {
        await fh.close();
      }
      await chmod(sparseFile, 0o644);
      await utimes(sparseFile, 1700000000, 1700000000);
      const sparseTar = join(workDir, 'sparse-cli.tar');
      mustExec(exec, binaries.bsdtar, ['-cSf', sparseTar, ...fixedFlags, '-C', sparseSrc, 'sparse-cli.bin'], { label: 'bsdtar -cSf', caseId, phaseId: 'sparse-create' });
      const sparseEntry = normalizeInspectResult(runProbeInspect(binaries['libarchive-probe'], sparseTar, {}, exec, caseId, 'inspect-sparse').parsed).entries[0];

      const pipeCreate = mustExec(exec, binaries.bsdtar, ['-czf', '-', ...fixedFlags, '-C', srcTree, 'root.txt', 'sub/keep.txt'], { label: 'bsdtar -czf -', caseId, phaseId: 'pipe-create', options: { encoding: null } });
      const pipeCat = mustExec(exec, binaries.bsdcat, ['-'], { label: 'bsdcat - pipe', caseId, phaseId: 'pipe-cat', options: { input: asBuffer(pipeCreate.stdout), encoding: null } });
      const pipeListed = linesOf(mustExec(exec, binaries.bsdtar, ['-tf', '-'], { label: 'bsdtar -tf - pipe', caseId, phaseId: 'pipe-list', options: { input: asBuffer(pipeCat.stdout) } }).stdout);

      const missingRes = exec(binaries.bsdtar, ['-tf', join(workDir, 'missing.tar')]);
      assertNoCrash(missingRes, 'bsdtar missing', caseId, 'missing');
      if (missingRes.status === 0 || asUtf8(missingRes.stderr).trim().length === 0) {
        throw new MismatchError('bsdtar missing archive must fail with non-zero exit and stderr diagnostic', { caseId, phaseId: 'missing' });
      }

      const unmatchedDir = join(workDir, 'unmatched');
      await mkdir(unmatchedDir, { recursive: true });
      const unmatchedRes = exec(binaries.bsdtar, ['-xf', tarGz, '-C', unmatchedDir, 'does-not-exist.txt']);
      assertNoCrash(unmatchedRes, 'bsdtar unmatched', caseId, 'unmatched');
      if (unmatchedRes.status === 0 || asUtf8(unmatchedRes.stderr).trim().length === 0) {
        throw new MismatchError('bsdtar -xf unmatched member must fail with non-zero exit and stderr diagnostic', { caseId, phaseId: 'unmatched' });
      }

      const corruptDir = join(workDir, 'corrupt');
      await mkdir(corruptDir, { recursive: true });
      const corruptRes = exec(binaries.bsdtar, ['-xf', join(fixturesDir, 'malformed-truncated-gzip.tar.gz'), '-C', corruptDir]);
      assertNoCrash(corruptRes, 'bsdtar corrupt', caseId, 'corrupt');
      if (corruptRes.status === 0 || asUtf8(corruptRes.stderr).trim().length === 0) {
        throw new MismatchError('bsdtar -xf truncated gzip must fail with non-zero exit and stderr diagnostic', { caseId, phaseId: 'corrupt' });
      }

      const chainedSubstArgs = ['-tf', tarGz];
      for (let i = 0; i < 8; i += 1) chainedSubstArgs.push('-s', '/./&&&&&&&&&&/g');
      const cveBackref = exec(binaries.bsdtar, chainedSubstArgs);
      assertNoCrash(cveBackref, 'bsdtar CVE-2025-60753 backref', caseId, 'cve-2025-60753');
      const cveZeroLen = exec(binaries.bsdtar, ['-tf', tarGz, '-s', '/x*/aaaaaaaaaa/g', '-s', '/x*/aaaaaaaaaa/g', '-s', '/x*/aaaaaaaaaa/g']);
      assertNoCrash(cveZeroLen, 'bsdtar CVE-2025-60753 zerolen', caseId, 'cve-2025-60753');

      for (const [label, path] of [
        ['bsdtar-targz', tarGz],
        ['bsdtar-deref', derefTar],
        ['bsdtar-cmdline-deref', cmdlineDerefTar],
        ['bsdtar-blocked', blockTar],
        ['bsdtar-merged-zip', mergedZip],
        ['bsdtar-auto-zst', autoZst],
        ...autoExtensions,
        ['bsdtar-mode-tar', modeTar],
        ['bsdtar-append-tar', appendTar],
        ['bsdtar-update-tar', updateTar],
        ['bsdtar-excl-from', exclFromTar],
        ['bsdtar-sparse-cli', sparseTar],
      ] as const) {
        producedArchives.push({ label, path, cliInterop: 'bsdtar' });
      }

      return {
        result: {
          listed,
          verboseLineCount: verboseOut.split(/\r?\n/).filter(Boolean).length,
          stdinListed,
          appendListed,
          appendReadSha256: sha256(asUtf8(appendRead.stdout)),
          modeEntries,
          updateCounts: [updateCountBefore, updateCountAfter],
          exclFromList,
          includeListed,
          fastReadTree: await snapshotDirectory(fastReadDir),
          sparseEntry: sparseEntry
            ? { pathname: sparseEntry.pathname, size: sparseEntry.size, sparse: sparseEntry.sparse, sha256: sparseEntry.sha256 }
            : null,
          pipeListed,
          cveStatuses: [cveBackref.status, cveZeroLen.status],
          extractedTree: await snapshotDirectory(extractDir),
          strippedTree: await snapshotDirectory(stripDir),
          stdoutSha256: sha256(asUtf8(stdoutRes.stdout)),
        },
        producedArchives,
      };
    },
  },
  {
    id: 'cli-bsdcpio',
    category: 'cli-tools',
    unit: 'cli-bsdcpio',
    async run({ binaries, fixturesDir, workDir, exec }) {
      const caseId = 'cli-bsdcpio';
      const producedArchives: ProducedArchive[] = [];
      const srcTree = join(workDir, 'src');
      await mkdir(join(srcTree, 'nested'), { recursive: true });
      await writeFile(join(srcTree, 'a.txt'), 'cpio-alpha\n');
      await writeFile(join(srcTree, 'nested', 'b.txt'), 'cpio-beta\n');
      await utimes(join(srcTree, 'a.txt'), 1700000100, 1700000100);
      await utimes(join(srcTree, 'nested', 'b.txt'), 1700000200, 1700000200);
      await link(join(srcTree, 'a.txt'), join(srcTree, 'a-hard.txt'));
      await symlink('a.txt', join(srcTree, 'sym.txt'));

      const cpioOut = join(workDir, 'out.cpio');
      const cpioBytes = asBuffer(
        mustExec(exec, binaries.bsdcpio, ['-o', '-0', '-H', 'newc', '--quiet'], {
          label: 'bsdcpio -o -0',
          caseId,
          phaseId: 'copy-out',
          options: { cwd: srcTree, input: 'a.txt\0nested/b.txt\0sym.txt\0', encoding: null },
        }).stdout,
      );
      await writeFile(cpioOut, cpioBytes);
      producedArchives.push({ label: 'bsdcpio-newc', path: cpioOut, cliInterop: 'bsdcpio' });

      const hlCpioOut = join(workDir, 'hardlink.cpio');
      const hlCpioBytes = asBuffer(
        mustExec(exec, binaries.bsdcpio, ['-o', '-0', '-H', 'newc', '--quiet'], {
          label: 'bsdcpio -o hardlinks',
          caseId,
          phaseId: 'copy-out-hardlinks',
          options: { cwd: srcTree, input: 'a.txt\0a-hard.txt\0', encoding: null },
        }).stdout,
      );
      await writeFile(hlCpioOut, hlCpioBytes);
      producedArchives.push({ label: 'bsdcpio-newc-hardlinks', path: hlCpioOut, cliInterop: 'bsdcpio' });
      const hlExtractDir = join(workDir, 'extract-hardlinks');
      await mkdir(hlExtractDir, { recursive: true });
      mustExec(exec, binaries.bsdcpio, ['-id', '--quiet'], {
        label: 'bsdcpio -id hardlinks',
        caseId,
        phaseId: 'copy-in-hardlinks',
        options: { cwd: hlExtractDir, input: hlCpioBytes },
      });

      const ustarOut = join(workDir, 'out-ustar.tar');
      const ustarBytes = asBuffer(
        mustExec(exec, binaries.bsdcpio, ['-o', '-H', 'ustar', '--quiet'], {
          label: 'bsdcpio -H ustar',
          caseId,
          phaseId: 'copy-out-ustar',
          options: { cwd: srcTree, input: 'a.txt\nnested/b.txt\n', encoding: null },
        }).stdout,
      );
      await writeFile(ustarOut, ustarBytes);
      producedArchives.push({ label: 'bsdcpio-ustar', path: ustarOut, cliInterop: 'bsdcpio' });

      const odcGzPath = join(workDir, 'out.odc.gz');
      const odcBytes = asBuffer(
        mustExec(exec, binaries.bsdcpio, ['-o', '-H', 'odc', '-z', '--quiet'], {
          label: 'bsdcpio -H odc -z',
          caseId,
          phaseId: 'copy-out-odc-gz',
          options: { cwd: srcTree, input: 'a.txt\n', encoding: null },
        }).stdout,
      );
      await writeFile(odcGzPath, odcBytes);
      producedArchives.push({ label: 'bsdcpio-odc-gz', path: odcGzPath, cliInterop: 'bsdcpio' });

      for (const [flag, filter] of [
        ['-j', 'bzip2'],
        ['-J', 'xz'],
        ['--zstd', 'zstd'],
        ['--lz4', 'lz4'],
      ] as const) {
        const fPath = join(workDir, `out.cpio.${filter}`);
        mustExec(exec, binaries.bsdcpio, ['-o', '-H', 'newc', flag, '-F', fPath, '--quiet'], {
          label: `bsdcpio ${flag}`,
          caseId,
          phaseId: `copy-out-${filter}`,
          options: { cwd: srcTree, input: 'a.txt\nnested/b.txt\n' },
        });
        await readRequiredOutput(fPath, `bsdcpio ${flag}`, caseId, `copy-out-${filter}`);
        producedArchives.push({ label: `bsdcpio-${filter}`, path: fPath, cliInterop: 'bsdcpio' });
      }

      const derefPath = join(workDir, 'deref.cpio');
      const derefBytes = asBuffer(
        mustExec(exec, binaries.bsdcpio, ['-o', '-L', '-H', 'newc', '--quiet'], {
          label: 'bsdcpio -o -L',
          caseId,
          phaseId: 'copy-out-deref',
          options: { cwd: srcTree, input: 'sym.txt\n', encoding: null },
        }).stdout,
      );
      await writeFile(derefPath, derefBytes);
      const derefInspected = runProbeInspect(binaries['libarchive-probe'], derefPath, {}, exec, caseId, 'inspect-deref');
      if (derefInspected.result.status !== 0 || derefInspected.parsed.entries?.[0]?.filetype !== 'file') {
        throw new MismatchError('bsdcpio -L did not dereference symlink', { caseId, phaseId: 'copy-out-deref' });
      }
      producedArchives.push({ label: 'bsdcpio-deref', path: derefPath, cliInterop: 'bsdcpio' });

      const listed = linesOf(mustExec(exec, binaries.bsdcpio, ['-it', '--quiet'], { label: 'bsdcpio -it', caseId, phaseId: 'list', options: { input: cpioBytes } }).stdout);
      const verboseOut = asUtf8(mustExec(exec, binaries.bsdcpio, ['-itv', '--quiet'], { label: 'bsdcpio -itv', caseId, phaseId: 'verbose-list', options: { input: cpioBytes } }).stdout);
      if (!verboseOut.includes('a.txt')) throw new MismatchError('bsdcpio -itv omitted a.txt', { caseId, phaseId: 'verbose-list' });

      const destDir = join(workDir, 'extract');
      await mkdir(destDir, { recursive: true });
      mustExec(exec, binaries.bsdcpio, ['-id', '-f', '--quiet', 'nested/*'], { label: 'bsdcpio -id -f', caseId, phaseId: 'copy-in-invert', options: { cwd: destDir, input: cpioBytes } });

      const posDir = join(workDir, 'extract-positive');
      await mkdir(posDir, { recursive: true });
      mustExec(exec, binaries.bsdcpio, ['-id', '--quiet', 'nested/*'], { label: 'bsdcpio -id pattern', caseId, phaseId: 'copy-in-positive', options: { cwd: posDir, input: cpioBytes } });

      const uncondDir = join(workDir, 'uncond');
      await mkdir(uncondDir, { recursive: true });
      const uncondFile = join(uncondDir, 'a.txt');
      await writeFile(uncondFile, 'newer-cpio-sentinel\n');
      await utimes(uncondFile, 1893456000, 1893456000);
      assertNoCrash(exec(binaries.bsdcpio, ['-id', '--quiet'], { cwd: uncondDir, input: cpioBytes }), 'bsdcpio keep newer', caseId, 'keep-newer');
      if ((await readFile(uncondFile, 'utf8')) !== 'newer-cpio-sentinel\n') {
        throw new MismatchError('bsdcpio -id overwrote newer file without -u', { caseId, phaseId: 'keep-newer' });
      }
      mustExec(exec, binaries.bsdcpio, ['-idu', '--quiet'], { label: 'bsdcpio -idu', caseId, phaseId: 'unconditional', options: { cwd: uncondDir, input: cpioBytes } });
      if ((await readFile(uncondFile, 'utf8')) !== 'cpio-alpha\n') {
        throw new MismatchError('bsdcpio -idu did not overwrite newer file', { caseId, phaseId: 'unconditional' });
      }

      const passDir = join(workDir, 'pass');
      await mkdir(passDir, { recursive: true });
      mustExec(exec, binaries.bsdcpio, ['-pdlm', '--quiet', await realpath(passDir)], { label: 'bsdcpio -pdlm', caseId, phaseId: 'copy-pass', options: { cwd: srcTree, input: 'a.txt\na-hard.txt\nnested/b.txt\nsym.txt\n' } });

      for (const secFixture of ['traversal-cpio-dotdot.cpio', 'traversal-cpio-symlink.cpio']) {
        const sandbox = join(workDir, `sec-${secFixture.replace(/[^a-z0-9]/gi, '_')}`);
        const secDest = join(sandbox, 'dest');
        await mkdir(secDest, { recursive: true });
        const secRes = exec(binaries.bsdcpio, ['-id', '--quiet'], { cwd: secDest, input: await readFile(join(fixturesDir, secFixture)) });
        assertNoCrash(secRes, `bsdcpio ${secFixture}`, caseId, `sec-${secFixture}`);
        const escaped = (await readdir(sandbox)).filter(n => n !== 'dest');
        if (escaped.length > 0 || secRes.status === 0) {
          throw new MismatchError(`bsdcpio -id failed traversal check on ${secFixture}`, { caseId, phaseId: `sec-${secFixture}` });
        }
      }

      const dynSandbox = join(workDir, 'sec-dyn');
      const dynDest = join(dynSandbox, 'dest');
      await mkdir(dynDest, { recursive: true });
      await symlink('..', join(dynDest, 'pre_sym'));
      const dynBytes = buildMinimalCpioNewc([
        { name: join(dynSandbox, 'cpio-dyn-abs.txt'), data: 'escape\n' },
        { name: 'pre_sym/cpio-dyn-sym.txt', data: 'escape\n' },
      ]);
      const dynRes = exec(binaries.bsdcpio, ['-id', '--quiet'], { cwd: dynDest, input: dynBytes });
      assertNoCrash(dynRes, 'bsdcpio dynamic escape', caseId, 'sec-dyn');
      if ((await readdir(dynSandbox)).some(n => n !== 'dest') || dynRes.status === 0) {
        throw new MismatchError('bsdcpio -id escaped sandbox via dynamic abs/symlink', { caseId, phaseId: 'sec-dyn' });
      }

      return {
        result: {
          listed,
          verboseLineCount: verboseOut.split(/\r?\n/).filter(Boolean).length,
          extractedInvertTree: await snapshotDirectory(destDir),
          extractedPositiveTree: await snapshotDirectory(posDir),
          extractedHardlinkTree: await snapshotDirectory(hlExtractDir),
          passTree: await snapshotDirectory(passDir),
        },
        producedArchives,
      };
    },
  },
  {
    id: 'cli-bsdcat',
    category: 'cli-tools',
    unit: 'cli-bsdcat',
    async run({ binaries, fixturesDir, workDir, exec }) {
      const caseId = 'cli-bsdcat';
      const producedArchives: ProducedArchive[] = [];
      const catHash = (args: string[], label: string, input?: Buffer) =>
        sha256(asBuffer(mustExec(exec, binaries.bsdcat, args, { label, caseId, phaseId: label, options: { encoding: null, input } }).stdout));

      const rawSrc = join(workDir, 'raw-src');
      await mkdir(rawSrc, { recursive: true });
      const filterStreams: Record<string, string> = {};
      for (const [filter, flag] of [
        ['bzip2', '--bzip2'],
        ['xz', '--xz'],
        ['lzma', '--lzma'],
        ['zstd', '--zstd'],
        ['lz4', '--lz4'],
        ['lzip', '--lzip'],
        ['lzop', '--lzop'],
        ['compress', '-Z'],
      ] as const) {
        const payloadPath = join(rawSrc, `${filter}.txt`);
        await writeFile(payloadPath, `bsdcat-${filter}-payload\n`);
        const outPath = join(workDir, `raw-${filter}.bin`);
        mustExec(exec, binaries.bsdtar, ['-cf', outPath, '--format', 'raw', flag, '-C', rawSrc, `${filter}.txt`], {
          label: `bsdtar raw ${filter}`,
          caseId,
          phaseId: `create-${filter}`,
        });
        filterStreams[filter] = catHash([outPath], `bsdcat-${filter}`);
        producedArchives.push({ label: `bsdcat-${filter}`, path: outPath, cliInterop: 'bsdcat' });
      }

      const bad = exec(binaries.bsdcat, [join(fixturesDir, 'malformed-truncated-gzip.tar.gz')], { encoding: null });
      assertNoCrash(bad, 'bsdcat corrupt', caseId, 'corrupt');
      if (bad.status === 0) throw new MismatchError('bsdcat succeeded on truncated gzip', { caseId, phaseId: 'corrupt' });

      const missing = exec(binaries.bsdcat, [join(workDir, 'nonexistent.gz')], { encoding: null });
      assertNoCrash(missing, 'bsdcat missing', caseId, 'missing');
      if (missing.status === 0) throw new MismatchError('bsdcat succeeded on missing file', { caseId, phaseId: 'missing' });

      return {
        result: {
          plain: catHash([join(fixturesDir, 'raw-plain.txt')], 'plain'),
          singleGz: catHash([join(fixturesDir, 'raw-compressed.gz')], 'single-gz'),
          concatGz: catHash([join(fixturesDir, 'raw-compressed.gz'), join(fixturesDir, 'raw-compressed-2.gz')], 'multi-file'),
          multiMemberGz: catHash([join(fixturesDir, 'raw-multimember.gz')], 'multi-gz'),
          stdinGz: catHash(['-'], 'stdin', await readFile(join(fixturesDir, 'raw-compressed.gz'))),
          stackedUu: catHash([join(fixturesDir, 'stacked.tar.gz.uu')], 'stacked-uu'),
          stackedB64: catHash([join(fixturesDir, 'stacked.tar.gz.b64')], 'stacked-b64'),
          filterStreams,
          corruptRejected: true,
          missingRejected: true,
        },
        producedArchives,
      };
    },
  },
  {
    id: 'cli-bsdunzip',
    category: 'cli-tools',
    unit: 'cli-bsdunzip',
    async run({ binaries, fixturesDir, workDir, exec }) {
      const caseId = 'cli-bsdunzip';
      const producedArchives: ProducedArchive[] = [];
      const sfxZip = join(fixturesDir, 'zip-sfx-prepended.zip');
      const ddZip = join(fixturesDir, 'zip-data-descriptor.zip');
      const z64Zip = join(fixturesDir, 'zip-zip64.zip');

      mustExec(exec, binaries.bsdunzip, ['-tq', sfxZip], { label: 'bsdunzip -tq sfx', caseId, phaseId: 'test-sfx' });
      mustExec(exec, binaries.bsdunzip, ['-tq', z64Zip], { label: 'bsdunzip -tq zip64', caseId, phaseId: 'test-zip64' });
      const listOut = asUtf8(mustExec(exec, binaries.bsdunzip, ['-l', ddZip], { label: 'bsdunzip -l', caseId, phaseId: 'list' }).stdout);
      const verboseOut = asUtf8(mustExec(exec, binaries.bsdunzip, ['-v', ddZip], { label: 'bsdunzip -v', caseId, phaseId: 'verbose' }).stdout);
      if (!listOut.includes('streamed/one.txt') || !verboseOut.includes('streamed/one.txt')) {
        throw new MismatchError('bsdunzip -l/-v missed streamed/one.txt', { caseId, phaseId: 'list' });
      }
      const zipinfoLines = linesOf(mustExec(exec, binaries.bsdunzip, ['-Z1', ddZip], { label: 'bsdunzip -Z1', caseId, phaseId: 'zipinfo' }).stdout);
      const pipeOut = mustExec(exec, binaries.bsdunzip, ['-p', sfxZip, 'sfx/hello.txt'], { label: 'bsdunzip -p', caseId, phaseId: 'pipe' });
      const ciOut = mustExec(exec, binaries.bsdunzip, ['-C', '-p', sfxZip, 'SFX/HELLO.TXT'], { label: 'bsdunzip -C -p', caseId, phaseId: 'case-insensitive' });
      const stdoutHeaders = asUtf8(mustExec(exec, binaries.bsdunzip, ['-c', sfxZip, 'sfx/hello.txt'], { label: 'bsdunzip -c', caseId, phaseId: 'stdout-headers' }).stdout)
        .replace(/^Archive:\s+.*$/m, 'Archive:  <zip>');

      const extractDir = join(workDir, 'extract');
      await mkdir(extractDir, { recursive: true });
      mustExec(exec, binaries.bsdunzip, ['-q', '-o', ddZip, '-d', extractDir, '-x', 'streamed/two.txt'], { label: 'bsdunzip -d -x', caseId, phaseId: 'extract-exclude' });
      await writeFile(join(extractDir, 'streamed', 'one.txt'), 'preserve-existing\n');
      assertNoCrash(exec(binaries.bsdunzip, ['-q', '-n', ddZip, 'streamed/one.txt', '-d', extractDir]), 'bsdunzip -n', caseId, 'never-overwrite');
      if ((await readFile(join(extractDir, 'streamed', 'one.txt'), 'utf8')) !== 'preserve-existing\n') {
        throw new MismatchError('bsdunzip -n overwrote existing file', { caseId, phaseId: 'never-overwrite' });
      }

      const junkDir = join(workDir, 'junk');
      await mkdir(junkDir, { recursive: true });
      mustExec(exec, binaries.bsdunzip, ['-q', '-j', sfxZip, '-d', junkDir], { label: 'bsdunzip -j', caseId, phaseId: 'junk' });

      const encSrc = join(workDir, 'enc-src');
      await mkdir(encSrc, { recursive: true });
      await writeFile(join(encSrc, 'locked.txt'), 'decrypted-by-bsdunzip\n');
      await writeFile(join(encSrc, 'zc-locked.txt'), 'decrypted-zipcrypt-by-bsdunzip\n');
      await utimes(join(encSrc, 'locked.txt'), 1700000000, 1700000000);
      await utimes(join(encSrc, 'zc-locked.txt'), 1700000000, 1700000000);
      const encZip = join(workDir, 'enc-aes256.zip');
      mustExec(exec, binaries.bsdtar, ['-cf', encZip, '--format', 'zip', '--options', 'zip:encryption=aes256', '--passphrase', 'unzip-secret-password', '-C', encSrc, 'locked.txt'], { label: 'create aes256 zip', caseId, phaseId: 'enc-create' });
      const encOk = mustExec(exec, binaries.bsdunzip, ['-P', 'unzip-secret-password', '-p', encZip, 'locked.txt'], { label: 'bsdunzip -P aes256', caseId, phaseId: 'enc-decrypt' });
      const encExtractDir = join(workDir, 'enc-extract-aes');
      await mkdir(encExtractDir, { recursive: true });
      mustExec(exec, binaries.bsdunzip, ['-q', '-o', '-P', 'unzip-secret-password', encZip, '-d', encExtractDir], { label: 'bsdunzip -P -d aes256', caseId, phaseId: 'enc-extract-aes' });
      const encBad = exec(binaries.bsdunzip, ['-P', 'wrong-password', '-tq', encZip]);
      assertNoCrash(encBad, 'bsdunzip -P bad', caseId, 'enc-wrong-pass');
      if (encBad.status === 0) throw new MismatchError('bsdunzip accepted wrong AES-256 password', { caseId, phaseId: 'enc-wrong-pass' });

      const zcZip = join(workDir, 'enc-zipcrypt.zip');
      mustExec(exec, binaries.bsdtar, ['-cf', zcZip, '--format', 'zip', '--options', 'zip:encryption=zipcrypt', '--passphrase', 'zipcrypt-secret-pass', '-C', encSrc, 'zc-locked.txt'], { label: 'create zipcrypt zip', caseId, phaseId: 'zc-create' });
      const zcOk = mustExec(exec, binaries.bsdunzip, ['-P', 'zipcrypt-secret-pass', '-p', zcZip, 'zc-locked.txt'], { label: 'bsdunzip -P zipcrypt', caseId, phaseId: 'zc-decrypt' });
      const zcExtractDir = join(workDir, 'enc-extract-zc');
      await mkdir(zcExtractDir, { recursive: true });
      mustExec(exec, binaries.bsdunzip, ['-q', '-o', '-P', 'zipcrypt-secret-pass', zcZip, '-d', zcExtractDir], { label: 'bsdunzip -P -d zipcrypt', caseId, phaseId: 'enc-extract-zc' });
      const zcBad = exec(binaries.bsdunzip, ['-P', 'wrong-password', '-tq', zcZip]);
      assertNoCrash(zcBad, 'bsdunzip -P zc bad', caseId, 'zc-wrong-pass');
      if (zcBad.status === 0) throw new MismatchError('bsdunzip accepted wrong ZipCrypto password', { caseId, phaseId: 'zc-wrong-pass' });

      const updateDir = join(workDir, 'update-freshen');
      await mkdir(join(updateDir, 'streamed'), { recursive: true });
      await writeFile(join(updateDir, 'streamed', 'one.txt'), 'old-freshen-target\n');
      await utimes(join(updateDir, 'streamed', 'one.txt'), 946684800, 946684800);
      mustExec(exec, binaries.bsdunzip, ['-q', '-f', ddZip, '-d', updateDir], { label: 'bsdunzip -f', caseId, phaseId: 'freshen' });
      const afterFreshen = await snapshotDirectory(updateDir);
      mustExec(exec, binaries.bsdunzip, ['-q', '-u', ddZip, '-d', updateDir], { label: 'bsdunzip -u', caseId, phaseId: 'update' });
      const afterUpdate = await snapshotDirectory(updateDir);

      const caseSrc = join(workDir, 'case-src');
      await mkdir(join(caseSrc, 'UPPER'), { recursive: true });
      await writeFile(join(caseSrc, 'UPPER', 'MIXED.TXT'), 'lowercase-test\n');
      await writeFile(join(caseSrc, 'target.txt'), 'zip-symlink-target\n');
      await symlink('target.txt', join(caseSrc, 'link.txt'));
      const caseZip = join(workDir, 'case-sym.zip');
      mustExec(exec, binaries.bsdtar, ['-cf', caseZip, '--format', 'zip', '-C', caseSrc, 'UPPER', 'target.txt', 'link.txt'], { label: 'create case-sym zip', caseId, phaseId: 'case-sym-create' });
      const lowerDir = join(workDir, 'lower-sym');
      await mkdir(lowerDir, { recursive: true });
      mustExec(exec, binaries.bsdunzip, ['-q', '-L', '-o', caseZip, '-d', lowerDir], { label: 'bsdunzip -L', caseId, phaseId: 'lowercase' });

      for (const [label, args] of [
        ['missing-zip', ['-tq', join(workDir, 'missing.zip')]],
        ['cve-2025-1632', ['-tq', join(fixturesDir, 'malformed-cve-2025-1632-empty.zip')]],
        ['bad-crc', ['-tq', join(fixturesDir, 'malformed-zip-bad-crc.zip')]],
      ] as const) {
        const res = exec(binaries.bsdunzip, [...args]);
        assertNoCrash(res, `bsdunzip ${label}`, caseId, label);
        if (res.status === 0) throw new MismatchError(`bsdunzip accepted ${label}`, { caseId, phaseId: label });
      }

      const secSandbox = join(workDir, 'sec-dotdot');
      const secDest = join(secSandbox, 'dest');
      await mkdir(secDest, { recursive: true });
      const secRes = exec(binaries.bsdunzip, ['-q', '-o', join(fixturesDir, 'traversal-zip-dotdot.zip'), '-d', secDest]);
      assertNoCrash(secRes, 'bsdunzip zip-slip', caseId, 'zip-slip');
      if ((await readdir(secSandbox)).some(n => n !== 'dest') || (await fileExists(join(secDest, 'zip-slip.txt')))) {
        throw new MismatchError('bsdunzip failed zip-slip check', { caseId, phaseId: 'zip-slip' });
      }

      const absSandbox = join(workDir, 'sec-abs');
      const absDest = join(absSandbox, 'dest');
      await mkdir(absDest, { recursive: true });
      const dynAbsZip = join(workDir, 'dyn-abs.zip');
      const dynAbsTarget = join(absSandbox, 'dyn-abs-escape.txt');
      await writeFile(dynAbsZip, buildMinimalZip([{ name: dynAbsTarget, data: 'escape\n' }, { name: 'safe.txt', data: 'ok\n' }]));
      const absRes = exec(binaries.bsdunzip, ['-q', '-o', dynAbsZip, '-d', absDest]);
      assertNoCrash(absRes, 'bsdunzip dyn-abs', caseId, 'zip-abs');
      if ((await readdir(absSandbox)).some(n => n !== 'dest') || (await fileExists(dynAbsTarget))) {
        throw new MismatchError('bsdunzip escaped dest via absolute path', { caseId, phaseId: 'zip-abs' });
      }

      const symSandbox = join(workDir, 'sec-sym');
      const symDest = join(symSandbox, 'dest');
      await mkdir(symDest, { recursive: true });
      assertNoCrash(exec(binaries.bsdunzip, ['-q', '-o', join(fixturesDir, 'traversal-zip-symlink.zip'), '-d', symDest]), 'bsdunzip zip-sym', caseId, 'zip-sym');
      if ((await readdir(symSandbox)).some(n => n !== 'dest')) {
        throw new MismatchError('bsdunzip escaped dest via zip symlink', { caseId, phaseId: 'zip-sym' });
      }

      producedArchives.push(
        { label: 'bsdunzip-aes256', path: encZip, inspectOpts: { passphrases: ['unzip-secret-password'] }, passphrase: 'unzip-secret-password', wrongPassphrase: 'wrong-password', cliInterop: 'bsdunzip', cliMember: 'locked.txt' },
        { label: 'bsdunzip-zipcrypt', path: zcZip, inspectOpts: { passphrases: ['zipcrypt-secret-pass'] }, passphrase: 'zipcrypt-secret-pass', wrongPassphrase: 'wrong-password', cliInterop: 'bsdunzip', cliMember: 'zc-locked.txt' },
      );

      return {
        result: {
          zipinfoLines,
          pipeSha256: sha256(asUtf8(pipeOut.stdout)),
          caseInsensitiveSha256: sha256(asUtf8(ciOut.stdout)),
          decryptedSha256: sha256(asUtf8(encOk.stdout)),
          zipcryptDecryptedSha256: sha256(asUtf8(zcOk.stdout)),
          stdoutHeadersSha256: sha256(stdoutHeaders),
          encExtractTree: await snapshotDirectory(encExtractDir),
          zcExtractTree: await snapshotDirectory(zcExtractDir),
          afterFreshen,
          afterUpdate,
          lowerSymTree: await snapshotDirectory(lowerDir),
          extractedTree: await snapshotDirectory(extractDir),
          junkTree: await snapshotDirectory(junkDir),
          secTree: await snapshotDirectory(secDest),
          absTree: await snapshotDirectory(absDest),
          symTree: await snapshotDirectory(symDest),
        },
        producedArchives,
      };
    },
  },
];
