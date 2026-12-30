import { chmod, link, mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError } from '../errors.ts';
import { serializeCreateSpec } from '../fixtures.ts';
import type { CreateEntrySpec, CreateSpec, InspectOptions, ProducedArchive, ZipWireExpectation } from '../types.ts';
import { asBuffer, asUtf8, assertZipWireMetadata, createMulberry32, mustExec, sha256, snapshotDirectory } from '../util.ts';
import {
  type Scenario,
  normalizeInspectResult,
  readRequiredOutput,
  runProbeInspect,
  stripVolatileFields,
} from './helpers.ts';

interface CliFormatCase {
  label: string;
  format: string;
  filterFlags?: readonly string[];
  options?: readonly string[];
  passphrase?: string;
  wrongPassphrase?: string;
  tree: 'portable' | 'rich' | 'ustar' | 'ar';
  deterministic?: boolean;
  crossExtract?: boolean;
  skipData?: boolean;
  inspectOptions?: readonly string[];
  zipWire?: ZipWireExpectation;
}

const CLI_FORMAT_MATRIX: readonly CliFormatCase[] = [
  { label: 'pax', format: 'pax', tree: 'rich', crossExtract: true },
  { label: 'paxr', format: 'paxr', tree: 'rich' },
  { label: 'ustar', format: 'ustar', tree: 'ustar', deterministic: true, crossExtract: true },
  { label: 'gnutar', format: 'gnutar', tree: 'rich', deterministic: true, crossExtract: true },
  { label: 'v7tar', format: 'v7tar', tree: 'portable', deterministic: true },
  { label: 'pax-gzip', format: 'pax', filterFlags: ['--gzip'], options: ['gzip:compression-level=6', 'gzip:!timestamp'], tree: 'rich', crossExtract: true },
  { label: 'pax-bzip2', format: 'pax', filterFlags: ['--bzip2'], options: ['bzip2:compression-level=5'], tree: 'rich' },
  { label: 'pax-xz', format: 'pax', filterFlags: ['--xz'], tree: 'rich', crossExtract: true },
  { label: 'pax-lzma', format: 'pax', filterFlags: ['--lzma'], tree: 'portable' },
  { label: 'pax-zstd', format: 'pax', filterFlags: ['--zstd'], tree: 'rich', crossExtract: true },
  { label: 'pax-lz4', format: 'pax', filterFlags: ['--lz4'], tree: 'rich' },
  { label: 'pax-lzip', format: 'pax', filterFlags: ['--lzip'], tree: 'portable' },
  { label: 'pax-lzop', format: 'pax', filterFlags: ['--lzop'], tree: 'portable' },
  { label: 'ustar-compress', format: 'ustar', filterFlags: ['-Z'], tree: 'portable', deterministic: true },
  { label: 'pax-gzip-uuencode', format: 'pax', filterFlags: ['--gzip', '--uuencode'], options: ['gzip:!timestamp'], tree: 'portable' },
  { label: 'pax-gzip-b64encode', format: 'pax', filterFlags: ['--gzip', '--b64encode'], options: ['gzip:!timestamp'], tree: 'portable' },
  { label: 'cpio-odc', format: 'odc', tree: 'rich', deterministic: true },
  { label: 'cpio-newc', format: 'newc', tree: 'rich', deterministic: true, crossExtract: true },
  { label: 'cpio-bin', format: 'bin', tree: 'portable', deterministic: true },
  { label: 'cpio-pwb', format: 'pwb', tree: 'portable', deterministic: true },
  { label: 'zip-deflate', format: 'zip', options: ['zip:compression=deflate'], tree: 'rich', crossExtract: true },
  { label: 'zip-store-zip64', format: 'zip', options: ['zip:compression=store', 'zip:zip64'], tree: 'rich', zipWire: { requireZip64: true, expectedMethod: 0 } },
  { label: 'zip-bzip2', format: 'zip', options: ['zip:compression=bzip2'], tree: 'portable', zipWire: { expectedMethod: 12 } },
  { label: 'zip-lzma', format: 'zip', options: ['zip:compression=lzma'], tree: 'portable', zipWire: { expectedMethod: 14 } },
  { label: 'zip-zstd', format: 'zip', options: ['zip:compression=zstd'], tree: 'portable', zipWire: { expectedMethod: 93 } },
  { label: 'zip-zipcrypt', format: 'zip', options: ['zip:encryption=zipcrypt'], passphrase: 'correct-horse-battery-staple', wrongPassphrase: 'wrong-passphrase', tree: 'portable' },
  { label: 'zip-aes128', format: 'zip', options: ['zip:encryption=aes128'], passphrase: 'correct-horse-battery-staple', wrongPassphrase: 'wrong-passphrase', tree: 'portable', zipWire: { expectedAesStrength: 1 } },
  { label: 'zip-aes256', format: 'zip', options: ['zip:encryption=aes256'], passphrase: 'correct-horse-battery-staple', wrongPassphrase: 'wrong-passphrase', tree: 'rich', zipWire: { expectedAesStrength: 3 } },
  { label: '7zip-store', format: '7zip', options: ['7zip:compression=store'], tree: 'portable', deterministic: true },
  { label: '7zip-deflate', format: '7zip', options: ['7zip:compression=deflate'], tree: 'portable', deterministic: true },
  { label: '7zip-bzip2', format: '7zip', options: ['7zip:compression=bzip2'], tree: 'portable', deterministic: true },
  { label: '7zip-lzma1', format: '7zip', options: ['7zip:compression=lzma1'], tree: 'portable', deterministic: true },
  { label: '7zip-lzma2', format: '7zip', options: ['7zip:compression=lzma2'], tree: 'rich', crossExtract: true },
  { label: '7zip-ppmd', format: '7zip', options: ['7zip:compression=ppmd'], tree: 'portable', deterministic: true },
  { label: 'arbsd', format: 'arbsd', tree: 'ar', deterministic: true },
  { label: 'iso9660-rr-joliet', format: 'iso9660', options: ['iso9660:rockridge', 'iso9660:joliet'], tree: 'rich' },
  { label: 'mtree', format: 'mtree', tree: 'portable', deterministic: true, skipData: true, inspectOptions: ['mtree:!checkfs'] },
  { label: 'xar', format: 'xar', tree: 'rich' },
  { label: 'warc', format: 'warc', tree: 'portable' },
];

async function prepareCliTrees(workDir: string, seed: number): Promise<Record<CliFormatCase['tree'], { root: string; members: string[] }>> {
  const rng = createMulberry32(seed);
  const randBytes = (len: number): Buffer => {
    const buf = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) buf[i] = Math.floor(rng() * 256);
    return buf;
  };
  const touch = async (filePath: string, mode: number, sec: number): Promise<void> => {
    await chmod(filePath, mode);
    await utimes(filePath, sec, sec);
  };

  const portableRoot = join(workDir, 'tree-portable');
  await mkdir(portableRoot, { recursive: true });
  await writeFile(join(portableRoot, 'one.txt'), 'first portable entry payload\n');
  await touch(join(portableRoot, 'one.txt'), 0o644, 1700000100);
  await writeFile(join(portableRoot, 'two.bin'), Buffer.concat([Buffer.from([0, 1, 2, 255, 254, 128]), randBytes(513)]));
  await touch(join(portableRoot, 'two.bin'), 0o755, 1700000200);

  const richRoot = join(workDir, 'tree-rich');
  await mkdir(join(richRoot, 'dir'), { recursive: true });
  await writeFile(join(richRoot, 'dir', 'hello.txt'), 'hello libarchive rust migration\n'.repeat(16));
  await touch(join(richRoot, 'dir', 'hello.txt'), 0o644, 1700000100);
  await writeFile(join(richRoot, 'dir', 'empty.txt'), '');
  await touch(join(richRoot, 'dir', 'empty.txt'), 0o600, 1700000200);
  await writeFile(join(richRoot, 'dir', 'café-🦀.bin'), randBytes(4097));
  await touch(join(richRoot, 'dir', 'café-🦀.bin'), 0o640, 1700000250);
  await symlink('hello.txt', join(richRoot, 'dir', 'link.txt'));
  await link(join(richRoot, 'dir', 'hello.txt'), join(richRoot, 'dir', 'hard.txt'));
  await touch(join(richRoot, 'dir'), 0o755, 1700000000);

  const ustarRoot = join(workDir, 'tree-ustar');
  const ustarPrefixDir = join(ustarRoot, 'ustar_prefix_segment_alpha', 'ustar_prefix_segment_beta', 'ustar_prefix_segment_gamma', 'ustar_prefix_segment_delta');
  await mkdir(ustarPrefixDir, { recursive: true });
  await writeFile(join(ustarRoot, 'short.txt'), 'short-ustar-entry\n');
  await touch(join(ustarRoot, 'short.txt'), 0o644, 1700000100);
  await writeFile(join(ustarPrefixDir, 'leaf_split_over_100_chars.txt'), 'ustar-prefix-split-payload\n');
  await touch(join(ustarPrefixDir, 'leaf_split_over_100_chars.txt'), 0o644, 1700000200);
  await symlink('short.txt', join(ustarRoot, 'ustar-link.txt'));

  const arRoot = join(workDir, 'tree-ar');
  await mkdir(arRoot, { recursive: true });
  await writeFile(join(arRoot, 'short.o'), 'object-code-1');
  await touch(join(arRoot, 'short.o'), 0o644, 1700000100);
  await writeFile(join(arRoot, 'very_long_member_filename_exceeding_16_chars.o'), 'object-code-2-even');
  await touch(join(arRoot, 'very_long_member_filename_exceeding_16_chars.o'), 0o644, 1700000200);

  return {
    portable: { root: portableRoot, members: ['one.txt', 'two.bin'] },
    rich: { root: richRoot, members: ['dir'] },
    ustar: { root: ustarRoot, members: ['short.txt', 'ustar_prefix_segment_alpha', 'ustar-link.txt'] },
    ar: { root: arRoot, members: ['short.o', 'very_long_member_filename_exceeding_16_chars.o'] },
  };
}

const LONG_PATH_260 = `${'segment_long_directory_name/'.repeat(9)}leaf_file_beyond_255_chars.txt`;
const LONG_LINK_130 = `${'nested/'.repeat(17)}symlink_target_beyond_100_bytes.txt`;

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

const SIMPLE_ENTRIES: readonly CreateEntrySpec[] = [
  { pathname: 'one.txt', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000100, dataB64: b64('first portable entry payload\n') },
  { pathname: 'two.bin', filetype: 'file', mode: 0o755, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000200, dataB64: Buffer.from([0, 1, 2, 3, 255, 254, 253, 128]).toString('base64') },
];

const LIBRARY_METADATA_SPECS: Readonly<Record<string, CreateSpec>> = {
  'pax-extended-metadata': {
    format: 'pax',
    filters: [],
    entries: [
      {
        pathname: LONG_PATH_260,
        filetype: 'file',
        mode: 0o640,
        uid: 3000000,
        gid: 3000001,
        uname: 'longuser',
        gname: 'longgroup',
        mtime: 2500000000,
        mtimeNsec: 123456789,
        atime: 1700000111,
        atimeNsec: 222333444,
        ctime: 1700000222,
        ctimeNsec: 555666777,
        fflags: 'nodump',
        acl: 'user::rw-,user:bob:r--,group::r--,mask::r--,other::---',
        xattrs: [
          ['user.first', Buffer.from('value-one').toString('hex')],
          ['user.binary', Buffer.from([0x00, 0x01, 0xfe, 0xff]).toString('hex')],
        ],
        sparse: [
          [4096, 8],
          [16384, 8],
        ],
        size: 32768,
        dataB64: Buffer.concat([
          Buffer.alloc(4096),
          Buffer.from('BLK1DATA'),
          Buffer.alloc(12280),
          Buffer.from('BLK2DATA'),
          Buffer.alloc(16376),
        ]).toString('base64'),
      },
      {
        pathname: 'meta/dir/',
        filetype: 'dir',
        mode: 0o755,
        uid: 1000,
        gid: 1000,
        uname: 'alice',
        gname: 'devs',
        mtime: 1700000100,
        acl: 'user::rwx,group::r-x,other::r-x',
        aclDefault: 'user::rwx,group::r-x,other::---',
      },
      {
        pathname: 'unicode/café-日本語-🦀.txt',
        filetype: 'file',
        mode: 0o644,
        uid: 1000,
        gid: 1000,
        uname: 'alice',
        gname: 'devs',
        mtime: -86400,
        mtimeNsec: 500000000,
        dataB64: b64('pre-1970-negative-timestamp-and-utf8-path\n'),
      },
      {
        pathname: 'long-symlink',
        filetype: 'symlink',
        mode: 0o777,
        uid: 1000,
        gid: 1000,
        uname: 'alice',
        gname: 'devs',
        mtime: 1700000400,
        symlink: LONG_LINK_130,
      },
    ],
  },
  'ustar-special-devices': {
    format: 'ustar',
    filters: [],
    entries: [
      { pathname: 'dev/null-meta', filetype: 'char', mode: 0o666, uid: 0, gid: 0, uname: 'root', gname: 'wheel', mtime: 1700000500, rdev: [1, 3] },
      { pathname: 'dev/disk-meta', filetype: 'block', mode: 0o660, uid: 0, gid: 0, uname: 'root', gname: 'wheel', mtime: 1700000550, rdev: [8, 0] },
      { pathname: 'dev/pipe-meta', filetype: 'fifo', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000600 },
    ],
  },
  'gnutar-long-and-base256': {
    format: 'gnutar',
    filters: [],
    entries: [
      { pathname: LONG_PATH_260, filetype: 'file', mode: 0o644, uid: 3000000, gid: 3000001, uname: 'gnuuser', gname: 'gnugroup', mtime: 1700000700, dataB64: b64('gnu-longname-and-base256-uid\n') },
      { pathname: 'gnu-long-link', filetype: 'symlink', mode: 0o777, uid: 1000, gid: 1000, uname: 'gnuuser', gname: 'gnugroup', mtime: 1700000750, symlink: LONG_LINK_130 },
    ],
  },
  'stacked-gzip-bzip2': {
    format: 'pax',
    filters: ['gzip', 'bzip2'],
    options: ['gzip:!timestamp'],
    entries: SIMPLE_ENTRIES,
  },
  'stacked-xz-zstd': {
    format: 'pax',
    filters: ['xz', 'zstd'],
    entries: SIMPLE_ENTRIES,
  },
  'gzip-cve-2025-64031-long-filename': {
    format: 'pax',
    filters: ['gzip'],
    options: ['gzip:!timestamp', `gzip:original-filename=${'long_gzip_name_'.repeat(80)}.tar`],
    entries: SIMPLE_ENTRIES,
  },
  'argnu-string-table': {
    format: 'argnu',
    filters: [],
    entries: [
      { pathname: '//', filetype: 'file', mode: 0o644, uid: 0, gid: 0, mtime: 1700000100, dataB64: b64('very_long_gnu_member_name.o/\n') },
      { pathname: 'short.o', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, mtime: 1700000100, dataB64: b64('object-code-gnu-1') },
      { pathname: 'very_long_gnu_member_name.o', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, mtime: 1700000200, dataB64: b64('object-code-gnu-2') },
    ],
  },
  'ustar-block-sizing': {
    format: 'ustar',
    filters: [],
    bytesPerBlock: 5120,
    bytesInLastBlock: 5120,
    entries: SIMPLE_ENTRIES,
  },
  'zip-deflate-deterministic': {
    format: 'zip',
    filters: [],
    options: ['zip:compression=deflate'],
    entries: SIMPLE_ENTRIES,
  },
};

export const FORMAT_SCENARIOS: readonly Scenario[] = [
  {
    id: 'formats-cli-roundtrip',
    category: 'formats-and-filters',
    unit: 'formats',
    async run({ binaries, workDir, exec, seed }) {
      const caseId = 'formats-cli-roundtrip';
      const trees = await prepareCliTrees(workDir, seed);
      const results: Record<string, unknown> = {};
      const producedArchives: ProducedArchive[] = [];

      for (const item of CLI_FORMAT_MATRIX) {
        const tree = trees[item.tree];
        const baseArgs = [
          '--format',
          item.format,
          ...(item.filterFlags ?? []),
          ...(item.options?.length ? ['--options', item.options.join(',')] : []),
          ...(item.passphrase ? ['--passphrase', item.passphrase] : []),
          '--numeric-owner',
          '--uid',
          '1000',
          '--gid',
          '1000',
          '--mtime',
          '@1700000000',
          '-C',
          tree.root,
          ...tree.members,
        ];
        const out1 = join(workDir, `${item.label}-1.arc`);
        mustExec(exec, binaries.bsdtar, ['-cf', out1, ...baseArgs], {
          label: `bsdtar -cf (${item.label})`,
          caseId,
          phaseId: `create-${item.label}`,
        });
        const bytes1 = await readRequiredOutput(out1, `bsdtar -cf (${item.label})`, caseId, `create-${item.label}`);
        if (item.deterministic) {
          const out2 = join(workDir, `${item.label}-2.arc`);
          mustExec(exec, binaries.bsdtar, ['-cf', out2, ...baseArgs], {
            label: `bsdtar -cf determinism (${item.label})`,
            caseId,
            phaseId: `determinism-${item.label}`,
          });
          const bytes2 = await readRequiredOutput(out2, `bsdtar -cf (${item.label})`, caseId, `determinism-${item.label}`);
          if (!bytes1.equals(bytes2)) {
            throw new MismatchError(`Non-deterministic archive output for ${item.label}`, {
              caseId,
              phaseId: `determinism-${item.label}`,
            });
          }
        }
        if (item.zipWire) assertZipWireMetadata(bytes1, item.zipWire, caseId, `wire-${item.label}`);
        if (item.wrongPassphrase) {
          const denied = runProbeInspect(
            binaries['libarchive-probe'],
            out1,
            { passphrases: [item.wrongPassphrase] },
            exec,
            caseId,
            `wrong-pass-${item.label}`,
          );
          if (denied.result.status === 0 && denied.parsed.status === 'ok') {
            throw new MismatchError(`Encrypted archive ${item.label} accepted wrong passphrase`, {
              caseId,
              phaseId: `wrong-pass-${item.label}`,
            });
          }
        }
        const inspectOpts: InspectOptions = {
          passphrases: item.passphrase ? [item.passphrase] : [],
          skipData: Boolean(item.skipData),
          options: [...(item.inspectOptions ?? [])],
        };
        const inspected = runProbeInspect(binaries['libarchive-probe'], out1, inspectOpts, exec, caseId, `inspect-${item.label}`);
        if (inspected.result.status !== 0 || inspected.parsed.status !== 'ok') {
          throw new MismatchError(
            `inspect failed on ${item.label}: ${inspected.parsed.error ?? asUtf8(inspected.result.stderr)}`,
            { caseId, phaseId: `inspect-${item.label}` },
          );
        }
        const normalized = normalizeInspectResult(inspected.parsed);
        results[item.label] = stripVolatileFields(normalized, { format: item.format, stripDiskTimes: true });
        producedArchives.push({
          label: item.label,
          path: out1,
          format: item.format,
          inspectOpts,
          selfInspected: normalized,
          passphrase: item.passphrase,
          wrongPassphrase: item.wrongPassphrase,
          crossExtract: Boolean(item.crossExtract),
          stripDiskTimes: true,
        });
        if (item.format === 'iso9660') {
          const jolietOpts: InspectOptions = { options: ['iso9660:!rockridge'] };
          const jolietInspected = runProbeInspect(
            binaries['libarchive-probe'],
            out1,
            jolietOpts,
            exec,
            caseId,
            `inspect-${item.label}-joliet`,
          );
          if (jolietInspected.result.status !== 0 || jolietInspected.parsed.status !== 'ok') {
            throw new MismatchError(
              `ISO-9660 Joliet inspect (--option iso9660:!rockridge) failed: ${jolietInspected.parsed.error ?? asUtf8(jolietInspected.result.stderr)}`,
              { caseId, phaseId: `inspect-${item.label}-joliet` },
            );
          }
          const jolietNorm = normalizeInspectResult(jolietInspected.parsed);
          results[`${item.label}:joliet`] = stripVolatileFields(jolietNorm, { format: 'iso9660', stripDiskTimes: true });
          producedArchives.push({
            label: `${item.label}-joliet`,
            path: out1,
            format: 'iso9660',
            inspectOpts: jolietOpts,
            selfInspected: jolietNorm,
            stripDiskTimes: true,
          });
        }
      }
      const streamZipRes = mustExec(
        exec,
        binaries.bsdtar,
        [
          '-cf',
          '-',
          '--format',
          'zip',
          '--numeric-owner',
          '--uid',
          '1000',
          '--gid',
          '1000',
          '--mtime',
          '@1700000000',
          '-C',
          trees.portable.root,
          ...trees.portable.members,
        ],
        { label: 'bsdtar -cf - --format zip', caseId, phaseId: 'create-zip-stream-stdout', options: { encoding: null } },
      );
      const streamZipPath = join(workDir, 'zip-stream-stdout.zip');
      await writeFile(streamZipPath, asBuffer(streamZipRes.stdout));
      const streamZipInspect = runProbeInspect(
        binaries['libarchive-probe'],
        streamZipPath,
        { noSeek: true },
        exec,
        caseId,
        'inspect-zip-stream-stdout',
      );
      if (streamZipInspect.result.status !== 0 || streamZipInspect.parsed.status !== 'ok') {
        throw new MismatchError(
          `inspect failed on zip-stream-stdout: ${streamZipInspect.parsed.error ?? asUtf8(streamZipInspect.result.stderr)}`,
          { caseId, phaseId: 'inspect-zip-stream-stdout' },
        );
      }
      const streamZipNorm = normalizeInspectResult(streamZipInspect.parsed);
      results['zip-stream-stdout'] = stripVolatileFields(streamZipNorm, { format: 'zip', stripDiskTimes: true });
      producedArchives.push({
        label: 'zip-stream-stdout',
        path: streamZipPath,
        format: 'zip',
        inspectOpts: { noSeek: true },
        selfInspected: streamZipNorm,
        stripDiskTimes: true,
      });

      return { result: results, producedArchives };
    },
  },
  {
    id: 'format-shar-and-shardump-write',
    category: 'formats-and-filters',
    unit: 'formats',
    async run({ binaries, workDir, exec }) {
      const caseId = 'format-shar-and-shardump-write';
      const srcDir = join(workDir, 'shar-src');
      await mkdir(srcDir, { recursive: true });
      const files: ReadonlyArray<{ name: string; data: Buffer }> = [
        { name: 'notes.txt', data: Buffer.from('plain text shar content\n', 'utf8') },
        { name: 'two.bin', data: Buffer.from([0, 1, 2, 3, 255, 254, 253, 128, 64, 32, 16, 8]) },
      ];
      for (const file of files) {
        const p = join(srcDir, file.name);
        await writeFile(p, file.data);
        await chmod(p, 0o644);
        await utimes(p, 1700000100, 1700000100);
      }

      const results: Record<string, unknown> = {};
      for (const [format, members] of [
        ['shar', ['notes.txt']],
        ['shardump', ['notes.txt', 'two.bin']],
      ] as const) {
        const out1 = join(workDir, `${format}-1.sh`);
        const out2 = join(workDir, `${format}-2.sh`);
        const args = ['--format', format, '--numeric-owner', '--uid', '1000', '--gid', '1000', '-C', srcDir, ...members];
        mustExec(exec, binaries.bsdtar, ['-cf', out1, ...args], { label: `bsdtar --format ${format}`, caseId, phaseId: `create-${format}` });
        mustExec(exec, binaries.bsdtar, ['-cf', out2, ...args], { label: `bsdtar --format ${format} (2)`, caseId, phaseId: `determinism-${format}` });
        const b1 = await readRequiredOutput(out1, `bsdtar --format ${format}`, caseId, `create-${format}`);
        const b2 = await readRequiredOutput(out2, `bsdtar --format ${format}`, caseId, `determinism-${format}`);
        if (!b1.equals(b2)) {
          throw new MismatchError(`Non-deterministic ${format} output`, { caseId, phaseId: `determinism-${format}` });
        }
        const unpackDir = join(workDir, `unpack-${format}`);
        await mkdir(unpackDir, { recursive: true });
        mustExec(exec, '/bin/sh', [out1], { label: `/bin/sh ${format} unpack`, caseId, phaseId: `unpack-${format}`, options: { cwd: unpackDir } });
        const unpackedTree = await snapshotDirectory(unpackDir);
        const byPath = new Map(unpackedTree.map(e => [e.path, e]));
        for (const member of members) {
          const expected = files.find(f => f.name === member)!;
          const got = byPath.get(member);
          if (!got || got.type !== 'file' || got.size !== expected.data.length || got.sha256 !== sha256(expected.data)) {
            throw new MismatchError(`Executing ${format} script produced wrong payload for ${member}`, { caseId, phaseId: `unpack-${format}` });
          }
        }
        results[format] = { deterministic: true, unpackedTree };
      }
      return { result: results, producedArchives: [] };
    },
  },
  {
    id: 'formats-library-metadata-and-stacked-filters',
    category: 'formats-and-filters',
    unit: 'core-entry',
    async run({ binaries, workDir, exec }) {
      const caseId = 'formats-library-metadata-and-stacked-filters';
      const results: Record<string, unknown> = {};
      const producedArchives: ProducedArchive[] = [];

      for (const [label, spec] of Object.entries(LIBRARY_METADATA_SPECS)) {
        const specPath = join(workDir, `${label}.spec`);
        const outPath = join(workDir, `${label}.arc`);
        const outPath2 = join(workDir, `${label}-det.arc`);
        await writeFile(specPath, serializeCreateSpec(spec), 'utf8');
        mustExec(exec, binaries['libarchive-probe'], ['create', '--spec', specPath, '--output', outPath], {
          label: `libarchive-probe create (${label})`,
          caseId,
          phaseId: `create-${label}`,
        });
        mustExec(exec, binaries['libarchive-probe'], ['create', '--spec', specPath, '--output', outPath2], {
          label: `libarchive-probe create determinism (${label})`,
          caseId,
          phaseId: `determinism-${label}`,
        });
        const outBytes = await readRequiredOutput(outPath, `libarchive-probe create (${label})`, caseId, `create-${label}`);
        const outBytes2 = await readRequiredOutput(outPath2, `libarchive-probe create determinism (${label})`, caseId, `determinism-${label}`);
        if (!outBytes.equals(outBytes2)) {
          throw new MismatchError(`Non-deterministic archive output for ${label}`, {
            caseId,
            phaseId: `determinism-${label}`,
          });
        }
        if (spec.bytesPerBlock !== undefined && spec.bytesInLastBlock !== undefined && outBytes.length % spec.bytesInLastBlock !== 0) {
          throw new MismatchError(
            `${label} output length ${outBytes.length} is not aligned to bytes_in_last_block=${spec.bytesInLastBlock}`,
            { caseId, phaseId: `block-align-${label}` },
          );
        }
        const inspected = runProbeInspect(binaries['libarchive-probe'], outPath, {}, exec, caseId, `inspect-${label}`);
        if (inspected.result.status !== 0 || inspected.parsed.status !== 'ok') {
          throw new MismatchError(
            `inspect failed on ${label}: ${inspected.parsed.error ?? asUtf8(inspected.result.stderr)}`,
            { caseId, phaseId: `inspect-${label}` },
          );
        }
        const normalized = normalizeInspectResult(inspected.parsed);
        results[label] = stripVolatileFields(normalized, { format: spec.format });
        producedArchives.push({
          label,
          path: outPath,
          format: spec.format,
          inspectOpts: {},
          selfInspected: normalized,
        });
      }
      return { result: results, producedArchives };
    },
  },
];
