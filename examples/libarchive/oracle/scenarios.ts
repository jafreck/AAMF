import { chmod, link, mkdir, open, readFile, readdir, realpath, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MismatchError, SetupError } from './errors.ts';
import {
  DEFAULT_FUZZ_SEED,
  LARGE_STREAM_ENTRY_COUNT,
  LARGE_STREAM_TOTAL_BYTES,
  MUTATIONAL_SEED_SPECS,
  MUTATION_KINDS,
  OVER_4GIB_SPARSE_HIGH_OFFSET,
  OVER_4GIB_SPARSE_SIZE,
  SYNTHETIC_MUTATIONAL_SEEDS,
  UPSTREAM_ENCRYPTED_DECRYPTABLE,
  UPSTREAM_ENCRYPTED_PASSPHRASES,
  buildMinimalCpioNewc,
  buildMinimalZip,
  buildRandomizedFuzzCases,
  buildTarStream,
  mutateArchiveBuffer,
  serializeCreateSpec,
  serializeMatchSpec,
  writeLargeStreamingTarGz,
} from './fixtures.ts';
import type {
  BinarySet,
  CoverageCategory,
  CreateEntrySpec,
  CreateSpec,
  ExecFn,
  ExecResult,
  InspectOptions,
  MatchSpec,
  NormalizedInspectResult,
  NormalizedReadDiskEntry,
  ProbeExtractResult,
  ProbeInspectResult,
  ProbeLinkResolverResult,
  ProbeMatchResult,
  ProbeReadDiskEntry,
  ProducedArchive,
  ScenarioRunOutput,
  ValidatorOptions,
} from './types.ts';
import {
  asBuffer,
  asUtf8,
  assertNoCrash,
  createMulberry32,
  fileExists,
  firstDiff,
  isNonEmptyString,
  sha256,
  snapshotDirectory,
} from './util.ts';
import { validateArchiveBytes } from './validators.ts';

export interface OptionVariant {
  name: string;
  options: readonly string[];
  validatorOptions?: ValidatorOptions;
}

export interface InteropMatrixEntry {
  format: string;
  filters: readonly string[];
  deterministic: boolean;
  skipData?: boolean;
  inspectOptions?: readonly string[];
  crossExtract?: boolean;
}

export interface BaseScenario {
  id: string;
  category: CoverageCategory;
  unit: string;
}

export interface ProbeCreateInspectScenario extends BaseScenario {
  kind: 'probe-create-inspect';
  spec?: CreateSpec;
  variants?: readonly string[];
  variantSpecs?: Record<string, CreateSpec>;
  optionVariants?: readonly OptionVariant[];
  validatorOptions?: ValidatorOptions;
  skipDataFormats?: readonly string[];
  inspectOptionsByFormat?: Record<string, readonly string[]>;
  passphrase?: string;
  wrongPassphrase?: string;
  fixtures?: readonly string[];
  fixtureSkipData?: readonly string[];
  fixtureOptions?: Record<string, readonly string[]>;
}

export interface ProbeCreateValidateScenario extends BaseScenario {
  kind: 'probe-create-validate';
  variantSpecs: Record<string, CreateSpec>;
}

export interface ProbeInspectFixtureScenario extends BaseScenario {
  kind: 'probe-inspect-fixture';
  fixture?: string;
  fixtures?: readonly string[];
  fixtureSkipData?: readonly string[];
  raw?: boolean;
  rawFixtures?: readonly string[];
  fixtureOptions?: Record<string, readonly string[]>;
  compareNoSeek?: boolean;
}

export interface UpstreamUuCorpusScenario extends BaseScenario {
  kind: 'upstream-uu-corpus';
}

export interface ProbeStreamingChunksScenario extends BaseScenario {
  kind: 'probe-streaming-chunks';
  chunkSizes: readonly number[];
  fixtures: readonly string[];
}

export interface ProbeStreamingBoundedScenario extends BaseScenario {
  kind: 'probe-streaming-bounded';
  streamFixture: string;
  bombFixtures: readonly string[];
  maxExpandBytes: number;
  chunkSizes: readonly number[];
}

export interface ProbeExtractNormalScenario extends BaseScenario {
  kind: 'probe-extract-normal';
  fixture: string;
}

export interface ProbeLinkResolverReadDiskScenario extends BaseScenario {
  kind: 'probe-linkresolver-readdisk';
}

export interface ProbeMatchScenario extends BaseScenario {
  kind: 'probe-match';
  fixture: string;
  matchSpec: MatchSpec;
}

export interface CliScenario extends BaseScenario {
  kind: 'cli-bsdtar' | 'cli-bsdcpio' | 'cli-bsdcat' | 'cli-bsdunzip';
}

export interface ProbeExtractSecurityScenario extends BaseScenario {
  kind: 'probe-extract-security';
  fixtures: readonly string[];
}

export interface SecurityRejectScenario extends BaseScenario {
  kind: 'security-reject';
  strictRejectFixtures: readonly string[];
  boundedParityFixtures: readonly string[];
}

export interface InteropRoundtripScenario extends BaseScenario {
  kind: 'interop-roundtrip';
  matrix: readonly InteropMatrixEntry[];
}

export interface RandomizedFuzzScenario extends BaseScenario {
  kind: 'randomized-fuzz-roundtrip';
}

export interface MutationalFuzzScenario extends BaseScenario {
  kind: 'mutational-fuzz';
}

export type Scenario =
  | ProbeCreateInspectScenario
  | ProbeCreateValidateScenario
  | ProbeInspectFixtureScenario
  | UpstreamUuCorpusScenario
  | ProbeStreamingChunksScenario
  | ProbeStreamingBoundedScenario
  | ProbeExtractNormalScenario
  | ProbeLinkResolverReadDiskScenario
  | ProbeMatchScenario
  | CliScenario
  | ProbeExtractSecurityScenario
  | SecurityRejectScenario
  | InteropRoundtripScenario
  | RandomizedFuzzScenario
  | MutationalFuzzScenario;

const LONG_PATH_260 = `${'segment_long_directory_name/'.repeat(9)}leaf_file_beyond_255_chars.txt`;
const LONG_LINK_130 = `${'nested/'.repeat(17)}symlink_target_beyond_100_bytes.txt`;

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

const RICH_ENTRIES: readonly CreateEntrySpec[] = [
  { pathname: 'dir/', filetype: 'dir', mode: 0o755, uid: 1000, gid: 1000, uname: 'alice', gname: 'devs', mtime: 1700000000 },
  {
    pathname: 'dir/hello.txt',
    filetype: 'file',
    mode: 0o644,
    uid: 1000,
    gid: 1000,
    uname: 'alice',
    gname: 'devs',
    mtime: 1700000100,
    dataB64: b64('hello libarchive rust migration\n'),
  },
  {
    pathname: 'dir/empty.txt',
    filetype: 'file',
    mode: 0o600,
    uid: 1000,
    gid: 1000,
    uname: 'alice',
    gname: 'devs',
    mtime: 1700000200,
    size: 0,
    dataB64: '',
  },
  {
    pathname: 'dir/link.txt',
    filetype: 'symlink',
    mode: 0o777,
    uid: 1000,
    gid: 1000,
    uname: 'alice',
    gname: 'devs',
    mtime: 1700000300,
    symlink: 'hello.txt',
  },
  {
    pathname: 'dir/hard.txt',
    filetype: 'file',
    mode: 0o644,
    uid: 1000,
    gid: 1000,
    uname: 'alice',
    gname: 'devs',
    mtime: 1700000100,
    hardlink: 'dir/hello.txt',
    size: 0,
  },
];

const SIMPLE_PORTABLE_ENTRIES: readonly CreateEntrySpec[] = [
  {
    pathname: 'one.txt',
    filetype: 'file',
    mode: 0o644,
    uid: 1000,
    gid: 1000,
    uname: 'alice',
    gname: 'devs',
    mtime: 1700000100,
    dataB64: b64('first portable entry payload\n'),
  },
  {
    pathname: 'two.bin',
    filetype: 'file',
    mode: 0o755,
    uid: 1000,
    gid: 1000,
    uname: 'alice',
    gname: 'devs',
    mtime: 1700000200,
    dataB64: Buffer.from([0, 1, 2, 3, 255, 254, 253, 128, 64, 32, 16, 8]).toString('base64'),
  },
];

export const SCENARIO_CATALOG: readonly Scenario[] = Object.freeze<Scenario[]>([
  {
    id: 'tar-pax-full',
    category: 'tar-formats',
    unit: 'format-tar',
    kind: 'probe-create-inspect',
    validatorOptions: { requirePax: true },
    spec: {
      format: 'pax',
      filters: [],
      entries: [
        ...RICH_ENTRIES,
        {
          pathname: LONG_PATH_260,
          filetype: 'file',
          mode: 0o644,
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
          xattrs: [['user.aamf.tag', Buffer.from([0x00, 0xff, 0x41, 0x42]).toString('hex')]],
          dataB64: b64('pax-extended-long-path-and-post-2038-timestamp\n'),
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
  },
  {
    id: 'tar-ustar-compat',
    category: 'tar-formats',
    unit: 'format-tar',
    kind: 'probe-create-inspect',
    spec: {
      format: 'ustar',
      filters: [],
      entries: [
        ...RICH_ENTRIES,
        {
          pathname: 'dev/null-meta',
          filetype: 'char',
          mode: 0o666,
          uid: 0,
          gid: 0,
          uname: 'root',
          gname: 'wheel',
          mtime: 1700000500,
          rdev: [1, 3],
        },
        {
          pathname: 'dev/disk-meta',
          filetype: 'block',
          mode: 0o660,
          uid: 0,
          gid: 0,
          uname: 'root',
          gname: 'wheel',
          mtime: 1700000550,
          rdev: [8, 0],
        },
        {
          pathname: 'dev/pipe-meta',
          filetype: 'fifo',
          mode: 0o644,
          uid: 1000,
          gid: 1000,
          uname: 'alice',
          gname: 'devs',
          mtime: 1700000600,
        },
      ],
    },
  },
  {
    id: 'tar-gnutar-extensions',
    category: 'tar-formats',
    unit: 'format-tar',
    kind: 'probe-create-inspect',
    validatorOptions: { requireGnu: true },
    spec: {
      format: 'gnutar',
      filters: [],
      entries: [
        ...RICH_ENTRIES,
        {
          pathname: LONG_PATH_260,
          filetype: 'file',
          mode: 0o644,
          uid: 3000000,
          gid: 3000001,
          uname: 'gnuuser',
          gname: 'gnugroup',
          mtime: 1700000700,
          dataB64: b64('gnu-longname-and-base256-uid\n'),
        },
        {
          pathname: 'gnu-long-link',
          filetype: 'symlink',
          mode: 0o777,
          uid: 1000,
          gid: 1000,
          uname: 'gnuuser',
          gname: 'gnugroup',
          mtime: 1700000750,
          symlink: LONG_LINK_130,
        },
      ],
    },
  },
  {
    id: 'tar-pax-global-and-sparse-variants',
    category: 'tar-formats',
    unit: 'format-tar',
    kind: 'probe-inspect-fixture',
    fixtures: [
      'tar-pax-global.tar',
      'tar-gnu-sparse-00.tar',
      'tar-gnu-sparse-01.tar',
      'tar-gnu-sparse-10.tar',
      'tar-gnu-sparse-over-4gib.tar',
    ],
    fixtureSkipData: ['tar-gnu-sparse-over-4gib.tar'],
  },
  {
    id: 'tar-v7-and-paxr',
    category: 'tar-formats',
    unit: 'format-tar',
    kind: 'probe-create-inspect',
    variants: ['paxr', 'v7tar'],
    spec: {
      format: 'paxr',
      filters: [],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'filter-gzip',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['gzip'],
      options: ['gzip:compression-level=6', 'gzip:!timestamp'],
      entries: RICH_ENTRIES,
    },
  },
  {
    id: 'filter-gzip-cve-2025-64031-long-filename',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['gzip'],
      options: ['gzip:!timestamp', `gzip:original-filename=${'long_gzip_name_'.repeat(80)}.tar`],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'filter-gzip-multimember-raw',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-inspect-fixture',
    fixture: 'raw-multimember.gz',
    raw: true,
  },
  {
    id: 'filter-bzip2',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['bzip2'],
      options: ['bzip2:compression-level=5'],
      entries: RICH_ENTRIES,
    },
  },
  {
    id: 'filter-xz-and-lzma',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['xz'],
      entries: RICH_ENTRIES,
    },
  },
  {
    id: 'filter-lzma-legacy',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['lzma'],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'filter-zstd',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['zstd'],
      entries: RICH_ENTRIES,
    },
  },
  {
    id: 'filter-lz4',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['lz4'],
      entries: RICH_ENTRIES,
    },
  },
  {
    id: 'filter-compress-lzw',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'ustar',
      filters: ['compress'],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'filter-lzip',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    spec: {
      format: 'pax',
      filters: ['lzip'],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'filter-stacked-compression',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-create-inspect',
    variantSpecs: {
      'tar-gz-bz2': {
        format: 'pax',
        filters: ['gzip', 'bzip2'],
        options: ['gzip:!timestamp'],
        entries: SIMPLE_PORTABLE_ENTRIES,
      },
      'tar-xz-zstd': {
        format: 'pax',
        filters: ['xz', 'zstd'],
        entries: SIMPLE_PORTABLE_ENTRIES,
      },
    },
  },
  {
    id: 'filter-lzop-and-external-headers',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-inspect-fixture',
    fixtures: ['filter-lzop-stored.tar.lzo', 'filter-lrzip-header.lrz', 'filter-grzip-header.grz'],
  },
  {
    id: 'filter-stacked-uu-and-b64',
    category: 'compression-filters',
    unit: 'filters',
    kind: 'probe-inspect-fixture',
    fixtures: ['stacked.tar.gz.uu', 'stacked.tar.gz.b64'],
  },
  {
    id: 'zip-store-deflate-streaming',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-create-inspect',
    spec: {
      format: 'zip',
      filters: [],
      options: ['zip:compression=deflate'],
      entries: [
        { pathname: 'docs/', filetype: 'dir', mode: 0o755, mtime: 1700000100 },
        {
          pathname: 'docs/readme.txt',
          filetype: 'file',
          mode: 0o644,
          mtime: 1700000100,
          dataB64: b64('zip deflate streaming payload '.repeat(40)),
        },
        { pathname: 'docs/empty.txt', filetype: 'file', mode: 0o644, mtime: 1700000100, size: 0, dataB64: '' },
        { pathname: 'docs/link.txt', filetype: 'symlink', mode: 0o777, mtime: 1700000100, symlink: 'readme.txt' },
      ],
    },
  },
  {
    id: 'zip-store-and-zip64',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-create-inspect',
    validatorOptions: { requireZip64: true },
    fixtures: ['zip-zip64.zip'],
    spec: {
      format: 'zip',
      filters: [],
      options: ['zip:compression=store', 'zip:zip64'],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'zip-data-descriptor-streaming-vs-seeking',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-inspect-fixture',
    fixtures: ['zip-data-descriptor.zip'],
    compareNoSeek: true,
  },
  {
    id: 'zip-zipcrypt-aes128-aes256-encryption',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-create-inspect',
    passphrase: 'correct-horse-battery-staple',
    wrongPassphrase: 'wrong-passphrase',
    optionVariants: [
      { name: 'zipcrypt', options: ['zip:encryption=zipcrypt'], validatorOptions: {} },
      { name: 'aes128', options: ['zip:encryption=aes128'], validatorOptions: { requireAes: true, expectedAesStrength: 1 } },
      { name: 'aes256', options: ['zip:encryption=aes256'], validatorOptions: { requireAes: true, expectedAesStrength: 3 } },
    ],
    spec: {
      format: 'zip',
      filters: [],
      passphrase: 'correct-horse-battery-staple',
      entries: [
        {
          pathname: 'secret.txt',
          filetype: 'file',
          mode: 0o600,
          mtime: 1700000100,
          dataB64: b64('confidential-encrypted-zip-data\n'),
        },
      ],
    },
  },
  {
    id: 'zip-sfx-and-legacy-charset',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-inspect-fixture',
    fixtures: ['zip-sfx-prepended.zip', 'zip-legacy-cp437.zip'],
    fixtureOptions: {
      'zip-legacy-cp437.zip': ['zip:hdrcharset=CP437'],
    },
  },
  {
    id: 'zip-compression-codecs',
    category: 'zip-format',
    unit: 'format-zip',
    kind: 'probe-create-inspect',
    optionVariants: [
      { name: 'zip-bzip2', options: ['zip:compression=bzip2'], validatorOptions: { expectedMethod: 12 } },
      { name: 'zip-lzma', options: ['zip:compression=lzma'], validatorOptions: { expectedMethod: 14 } },
      { name: 'zip-zstd', options: ['zip:compression=zstd'], validatorOptions: { expectedMethod: 93 } },
    ],
    spec: {
      format: 'zip',
      filters: [],
      entries: [
        {
          pathname: 'codec.txt',
          filetype: 'file',
          mode: 0o644,
          mtime: 1700000100,
          dataB64: b64('zip multi-codec compression payload '.repeat(64)),
        },
      ],
    },
  },
  {
    id: 'cpio-odc-newc-bin-pwb-and-crc',
    category: 'cpio-formats',
    unit: 'format-cpio',
    kind: 'probe-create-inspect',
    variants: ['odc', 'newc', 'bin', 'pwb'],
    fixtures: ['cpio-crc-valid.cpio', 'cpio-newc-hardlinks.cpio'],
    spec: {
      format: 'newc',
      filters: [],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'format-7zip',
    category: 'specialized-archive-formats',
    unit: 'format-7zip',
    kind: 'probe-create-inspect',
    optionVariants: [
      { name: '7z-store', options: ['7zip:compression=store'] },
      { name: '7z-deflate', options: ['7zip:compression=deflate'] },
      { name: '7z-bzip2', options: ['7zip:compression=bzip2'] },
      { name: '7z-lzma1', options: ['7zip:compression=lzma1'] },
      { name: '7z-lzma2', options: ['7zip:compression=lzma2'] },
    ],
    spec: {
      format: '7zip',
      filters: [],
      entries: [
        ...SIMPLE_PORTABLE_ENTRIES,
        {
          pathname: 'code/bcj-delta-sample.bin',
          filetype: 'file',
          mode: 0o755,
          uid: 1000,
          gid: 1000,
          uname: 'alice',
          gname: 'devs',
          mtime: 1700000300,
          dataB64: Buffer.concat(
            Array.from({ length: 128 }, (_, idx) =>
              Buffer.from([0xe8, idx & 0xff, 0x00, 0x00, 0x00, 0x90, (idx * 3) & 0xff, 0xc3]),
            ),
          ).toString('base64'),
        },
      ],
    },
  },
  {
    id: 'format-ar-bsd-and-gnu',
    category: 'specialized-archive-formats',
    unit: 'format-ar',
    kind: 'probe-create-inspect',
    variantSpecs: {
      arbsd: {
        format: 'arbsd',
        filters: [],
        entries: [
          { pathname: 'short.o', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, mtime: 1700000100, dataB64: b64('object-code-1') },
          {
            pathname: 'very_long_member_filename_exceeding_16_chars.o',
            filetype: 'file',
            mode: 0o644,
            uid: 1000,
            gid: 1000,
            mtime: 1700000200,
            dataB64: b64('object-code-2-even'),
          },
        ],
      },
      argnu: {
        format: 'argnu',
        filters: [],
        entries: [
          {
            pathname: '//',
            filetype: 'file',
            mode: 0o644,
            uid: 0,
            gid: 0,
            mtime: 1700000100,
            dataB64: b64('very_long_gnu_member_name.o/\n'),
          },
          { pathname: 'short.o', filetype: 'file', mode: 0o644, uid: 1000, gid: 1000, mtime: 1700000100, dataB64: b64('object-code-gnu-1') },
          {
            pathname: 'very_long_gnu_member_name.o',
            filetype: 'file',
            mode: 0o644,
            uid: 1000,
            gid: 1000,
            mtime: 1700000200,
            dataB64: b64('object-code-gnu-2'),
          },
        ],
      },
    },
  },
  {
    id: 'format-iso9660-rockridge-joliet',
    category: 'specialized-archive-formats',
    unit: 'format-iso9660',
    kind: 'probe-create-inspect',
    validatorOptions: { requireJoliet: true },
    spec: {
      format: 'iso9660',
      filters: [],
      options: ['iso9660:rockridge', 'iso9660:joliet'],
      entries: [
        { pathname: 'dir/', filetype: 'dir', mode: 0o755, mtime: 1700000100 },
        {
          pathname: 'dir/LongMixedCaseFileName.txt',
          filetype: 'file',
          mode: 0o644,
          mtime: 1700000100,
          dataB64: b64('iso9660-rr-joliet\n'),
        },
        { pathname: 'dir/sym.txt', filetype: 'symlink', mode: 0o777, mtime: 1700000100, symlink: 'LongMixedCaseFileName.txt' },
      ],
    },
  },
  {
    id: 'format-mtree-xar-warc',
    category: 'specialized-archive-formats',
    unit: 'format-specialized',
    kind: 'probe-create-inspect',
    variants: ['mtree', 'xar', 'warc'],
    skipDataFormats: ['mtree'],
    inspectOptionsByFormat: { mtree: ['mtree:!checkfs'] },
    fixtures: ['mtree-sample.mtree', 'warc-sample.warc'],
    fixtureSkipData: ['mtree-sample.mtree'],
    fixtureOptions: { 'mtree-sample.mtree': ['mtree:!checkfs'] },
    spec: {
      format: 'xar',
      filters: [],
      entries: SIMPLE_PORTABLE_ENTRIES,
    },
  },
  {
    id: 'format-shar-and-shardump-write',
    category: 'specialized-archive-formats',
    unit: 'format-specialized',
    kind: 'probe-create-validate',
    variantSpecs: {
      shar: {
        format: 'shar',
        filters: [],
        entries: [
          { pathname: 'notes.txt', filetype: 'file', mode: 0o644, mtime: 1700000100, dataB64: b64('plain text shar content\n') },
        ],
      },
      shardump: {
        format: 'shardump',
        filters: [],
        entries: SIMPLE_PORTABLE_ENTRIES.map(({ pathname, filetype, mode, mtime, dataB64 }) => ({
          pathname,
          filetype,
          mode,
          mtime,
          dataB64,
        })),
      },
    },
  },
  {
    id: 'format-readonly-synthetic',
    category: 'specialized-archive-formats',
    unit: 'format-readonly',
    kind: 'probe-inspect-fixture',
    fixtures: [
      'readonly-lha-lh0.lzh',
      'readonly-cab-stored.cab',
      'readonly-rar4-stored.rar',
      'readonly-rar5-stored.rar',
      'readonly-rpm-gzip.rpm',
    ],
  },
  {
    id: 'format-empty-and-raw',
    category: 'specialized-archive-formats',
    unit: 'format-specialized',
    kind: 'probe-inspect-fixture',
    fixtures: ['empty.archive', 'raw-compressed.gz'],
    rawFixtures: ['raw-compressed.gz'],
  },
  {
    id: 'format-upstream-uu-corpus',
    category: 'specialized-archive-formats',
    unit: 'format-readonly',
    kind: 'upstream-uu-corpus',
  },
  {
    id: 'streaming-tiny-chunks-and-skip',
    category: 'streaming-and-chunk-boundaries',
    unit: 'core-stream',
    kind: 'probe-streaming-chunks',
    chunkSizes: [1, 3, 7, 13, 513],
    fixtures: ['sample-base.tar', 'sample-base.tar.gz', 'stacked.tar.gz.uu', 'zip-data-descriptor.zip', 'tar-gnu-sparse-10.tar'],
  },
  {
    id: 'streaming-large-and-bomb-bounds',
    category: 'streaming-and-chunk-boundaries',
    unit: 'core-stream',
    kind: 'probe-streaming-bounded',
    streamFixture: 'streaming-large-multi-mb.tar.gz',
    bombFixtures: ['malformed-zip-bomb-high-ratio.zip', 'malformed-gzip-bomb-high-ratio.tar.gz'],
    maxExpandBytes: 262144,
    chunkSizes: [13, 513, 16384],
  },
  {
    id: 'metadata-sparse-xattrs-fflags-acls',
    category: 'entry-metadata-and-sparse',
    unit: 'core-entry',
    kind: 'probe-create-inspect',
    fixtures: ['tar-gnu-sparse-10.tar'],
    spec: {
      format: 'pax',
      filters: [],
      entries: [
        {
          pathname: 'meta/rich.bin',
          filetype: 'file',
          mode: 0o640,
          uid: 1000,
          gid: 1000,
          uname: 'alice',
          gname: 'devs',
          mtime: 1700000100,
          mtimeNsec: 987654321,
          atime: 1700000150,
          atimeNsec: 111222333,
          ctime: 1700000175,
          ctimeNsec: 444555666,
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
      ],
    },
  },
  {
    id: 'core-linkresolver-and-readdisk',
    category: 'entry-metadata-and-sparse',
    unit: 'core-entry',
    kind: 'probe-linkresolver-readdisk',
  },
  {
    id: 'extract-disk-normal-workflow',
    category: 'entry-metadata-and-sparse',
    unit: 'core-entry',
    kind: 'probe-extract-normal',
    fixture: 'extract-normal-rich.tar',
  },
  {
    id: 'archive-match-patterns-and-time',
    category: 'archive-match-engine',
    unit: 'core-match',
    kind: 'probe-match',
    fixture: 'sample-base.tar',
    matchSpec: {
      includePatterns: ['dir/*.txt', 'missing-pattern.txt'],
      excludePatterns: ['*alpha*'],
      includeMtimeNewer: 1600000000,
    },
  },
  {
    id: 'archive-match-owner-and-time-bounds',
    category: 'archive-match-engine',
    unit: 'core-match',
    kind: 'probe-match',
    fixture: 'sample-base.tar',
    matchSpec: {
      includeMtimeNewer: 1690000000,
      includeMtimeOlder: 1700001000,
      includeUid: 2000,
      includeGid: 2000,
      includeUname: 'bob',
      includeGname: 'ops',
    },
  },
  {
    id: 'bsdtar-cli-full-workflow',
    category: 'bsdtar-cli',
    unit: 'cli-bsdtar',
    kind: 'cli-bsdtar',
  },
  {
    id: 'bsdcpio-cli-full-workflow',
    category: 'bsdcpio-cli',
    unit: 'cli-bsdcpio',
    kind: 'cli-bsdcpio',
  },
  {
    id: 'bsdcat-cli-multi-filter',
    category: 'bsdcat-cli',
    unit: 'cli-bsdcat',
    kind: 'cli-bsdcat',
  },
  {
    id: 'bsdunzip-cli-full-workflow',
    category: 'bsdunzip-cli',
    unit: 'cli-bsdunzip',
    kind: 'cli-bsdunzip',
  },
  {
    id: 'security-path-traversal-hardening',
    category: 'security-and-extraction-hardening',
    unit: 'security-extract',
    kind: 'probe-extract-security',
    fixtures: [
      'traversal-dotdot.tar',
      'traversal-deep-dotdot.tar',
      'traversal-absolute.tar',
      'traversal-symlink-escape.tar',
      'traversal-symlink-abs.tar',
      'traversal-symlink-chained.tar',
      'traversal-dir-over-symlink.tar',
      'traversal-hardlink-escape.tar',
      'traversal-symlink-hardlink.tar',
      'traversal-hardlink-abs.tar',
      'traversal-nul-path.tar',
      'traversal-zip-dotdot.zip',
      'traversal-zip-symlink.zip',
      'traversal-zip-backslash.zip',
      'traversal-cpio-dotdot.cpio',
      'traversal-cpio-symlink.cpio',
    ],
  },
  {
    id: 'security-cve-and-malformed-regressions',
    category: 'security-and-extraction-hardening',
    unit: 'security-parsers',
    kind: 'security-reject',
    strictRejectFixtures: [
      'malformed-cve-2026-15028-gnu.tar',
      'malformed-cve-2025-1632-empty.zip',
      'malformed-bad-tar-checksum.tar',
      'malformed-tar-truncated-payload.tar',
      'malformed-truncated-gzip.tar.gz',
      'malformed-gzip-corrupt-body.tar.gz',
      'malformed-zip-bad-crc.zip',
      'malformed-zip-size-mismatch.zip',
      'malformed-zip-bomb-header.zip',
      'malformed-7zip-truncated.7z',
      'malformed-7zip-bad-crc.7z',
      'malformed-rar5-truncated.rar',
      'malformed-cab-truncated.cab',
      'malformed-cpio-truncated.cpio',
      'malformed-xar-corrupt-toc.xar',
      'malformed-ar-truncated.a',
      'malformed-warc-truncated.warc',
    ],
    boundedParityFixtures: [
      'malformed-cve-2026-15028-sun.tar',
      'malformed-bad-tar-octal.tar',
      'malformed-pax-bad-length.tar',
      'malformed-alloc-bomb.tar',
      'malformed-cpio-bad-crc.cpio',
      'malformed-gzip-bad-crc.tar.gz',
      'malformed-nested-gzip-bomb.tar.gz',
    ],
  },
  {
    id: 'differential-mutational-fuzz',
    category: 'security-and-extraction-hardening',
    unit: 'security-parsers',
    kind: 'mutational-fuzz',
  },
  {
    id: 'interop-bidirectional-and-determinism',
    category: 'bidirectional-interop-and-determinism',
    unit: 'interop',
    kind: 'interop-roundtrip',
    matrix: [
      { format: 'pax', filters: [], deterministic: true, crossExtract: true },
      { format: 'paxr', filters: [], deterministic: true },
      { format: 'ustar', filters: [], deterministic: true, crossExtract: true },
      { format: 'gnutar', filters: [], deterministic: true, crossExtract: true },
      { format: 'v7tar', filters: [], deterministic: true },
      { format: 'odc', filters: [], deterministic: true },
      { format: 'newc', filters: [], deterministic: true, crossExtract: true },
      { format: 'bin', filters: [], deterministic: true },
      { format: 'pwb', filters: [], deterministic: true },
      { format: 'zip', filters: [], deterministic: true, crossExtract: true },
      { format: '7zip', filters: [], deterministic: true, crossExtract: true },
      { format: 'arbsd', filters: [], deterministic: true },
      { format: 'argnu', filters: [], deterministic: true },
      { format: 'iso9660', filters: [], deterministic: false },
      { format: 'xar', filters: [], deterministic: false },
      { format: 'mtree', filters: [], deterministic: true, skipData: true, inspectOptions: ['mtree:!checkfs'] },
      { format: 'warc', filters: [], deterministic: false },
      { format: 'pax', filters: ['gzip'], deterministic: true, crossExtract: true },
      { format: 'pax', filters: ['bzip2'], deterministic: true },
      { format: 'pax', filters: ['xz'], deterministic: true, crossExtract: true },
      { format: 'pax', filters: ['lzma'], deterministic: true },
      { format: 'pax', filters: ['zstd'], deterministic: true, crossExtract: true },
      { format: 'pax', filters: ['lz4'], deterministic: true },
      { format: 'pax', filters: ['lzip'], deterministic: true },
      { format: 'ustar', filters: ['compress'], deterministic: true },
      { format: 'pax', filters: ['gzip', 'bzip2'], deterministic: true },
      { format: 'pax', filters: ['gzip', 'uuencode'], deterministic: true },
      { format: 'pax', filters: ['gzip', 'b64encode'], deterministic: true },
    ],
  },
  {
    id: 'differential-randomized-fuzz-roundtrip',
    category: 'bidirectional-interop-and-determinism',
    unit: 'interop',
    kind: 'randomized-fuzz-roundtrip',
  },
]);

export function selectScenarios(options: {
  caseId?: string;
  unitId?: string;
  category?: string;
  filter?: string;
}): Scenario[] {
  const { caseId, unitId, category, filter } = options;
  if (unitId) {
    const matched = SCENARIO_CATALOG.filter(item => item.unit === unitId);
    if (matched.length === 0) {
      const units = [...new Set(SCENARIO_CATALOG.map(item => item.unit))].sort();
      throw new SetupError(`Unknown oracle unit: ${unitId}; defined units: ${units.join(', ')}`);
    }
    return matched;
  }
  if (category) {
    const matched = SCENARIO_CATALOG.filter(item => item.category === category);
    if (matched.length === 0) {
      const categories = [...new Set(SCENARIO_CATALOG.map(item => item.category))].sort();
      throw new SetupError(`Unknown oracle category: ${category}; defined categories: ${categories.join(', ')}`);
    }
    return matched;
  }
  if (caseId) {
    const found = SCENARIO_CATALOG.find(item => item.id === caseId);
    if (!found) throw new SetupError(`Unknown oracle case: ${caseId}`);
    return [found];
  }
  if (isNonEmptyString(filter)) {
    const exact = SCENARIO_CATALOG.find(item => item.id === filter);
    if (exact) return [exact];
    const byUnit = SCENARIO_CATALOG.filter(item => item.unit === filter);
    if (byUnit.length > 0) return byUnit;
    const byCategory = SCENARIO_CATALOG.filter(item => item.category === filter);
    if (byCategory.length > 0) return byCategory;
    const substring = SCENARIO_CATALOG.filter(item => item.id.includes(filter));
    if (substring.length === 0) throw new SetupError(`Unknown oracle filter: ${filter}`);
    return substring;
  }
  return [...SCENARIO_CATALOG];
}

export function normalizeInspectResult(parsed: ProbeInspectResult): NormalizedInspectResult {
  const entries = (parsed.entries ?? []).map(entry => ({
    pathname: entry.pathname,
    filetype: entry.filetype,
    mode: entry.mode,
    nlink: entry.nlink ?? null,
    size: entry.size,
    uid: entry.uid,
    gid: entry.gid,
    uname: entry.uname,
    gname: entry.gname,
    mtime: entry.mtime,
    mtime_nsec: entry.mtime_nsec ?? 0,
    atime: entry.atime ?? null,
    atime_nsec: entry.atime_nsec ?? 0,
    ctime: entry.ctime ?? null,
    ctime_nsec: entry.ctime_nsec ?? 0,
    symlink: entry.symlink ?? null,
    hardlink: entry.hardlink ?? null,
    rdevmajor: entry.rdevmajor ?? 0,
    rdevminor: entry.rdevminor ?? 0,
    is_encrypted: Boolean(entry.is_encrypted),
    is_metadata_encrypted: Boolean(entry.is_metadata_encrypted),
    fflags: entry.fflags ?? null,
    acl: entry.acl ?? null,
    acl_default: entry.acl_default ?? null,
    xattrs: [...(entry.xattrs ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    sparse: entry.sparse ?? [],
    data_bytes: entry.data_bytes ?? null,
    sha256: entry.sha256 ?? null,
  }));
  const warnings = Array.isArray(parsed.warnings) ? parsed.warnings : [];
  const warningCount = parsed.warning_count ?? warnings.length;
  return {
    status: parsed.status,
    format: parsed.format ?? null,
    filters: parsed.filters ?? [],
    warning_count: warningCount,
    warnings_present: warningCount > 0,
    entries,
  };
}

function normalizeReadDiskEntries(entries: readonly ProbeReadDiskEntry[] | undefined): NormalizedReadDiskEntry[] {
  return [...(entries ?? [])]
    .map(entry => {
      const isDir = entry.filetype === 'dir';
      const isSymlink = entry.filetype === 'symlink';
      return {
        pathname: entry.pathname,
        filetype: entry.filetype,
        mode: isSymlink ? null : (entry.mode ?? null),
        size: isDir ? null : entry.size,
        nlink: isDir ? null : entry.nlink,
        uid: typeof entry.uid === 'number' ? entry.uid : null,
        gid: typeof entry.gid === 'number' ? entry.gid : null,
        uname: entry.uname ?? null,
        gname: entry.gname ?? null,
        mtime: isDir ? null : (entry.mtime ?? null),
        symlink: entry.symlink ?? null,
        rdevmajor: entry.rdevmajor ?? 0,
        rdevminor: entry.rdevminor ?? 0,
        fflags: entry.fflags ?? null,
        xattrs: [...(entry.xattrs ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
        sparse: entry.sparse ?? [],
      };
    })
    .sort((a, b) => a.pathname.localeCompare(b.pathname));
}

export function parseJsonOutput<T>(result: ExecResult, label: string, caseId?: string, phaseId?: string): T {
  assertNoCrash(result, label, caseId, phaseId);
  const trimmed = asUtf8(result.stdout).trim();
  if (!trimmed) {
    throw new MismatchError(
      `${label} produced empty output (exit ${result.status}): ${asUtf8(result.stderr).slice(0, 300)}`,
      { caseId, phaseId },
    );
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new MismatchError(`${label} emitted invalid JSON (${message}): ${trimmed.slice(0, 300)}`, {
      caseId,
      phaseId,
    });
  }
}

async function readRequiredOutput(
  filePath: string,
  label: string,
  caseId: string,
  phaseId: string,
): Promise<Buffer> {
  if (!(await fileExists(filePath))) {
    throw new MismatchError(`${label} did not produce expected output file ${filePath}`, { caseId, phaseId });
  }
  return readFile(filePath);
}

export function runProbeInspect(
  probeBin: string,
  archivePath: string,
  options: InspectOptions,
  exec: ExecFn,
  caseId?: string,
  phaseId?: string,
  execEnv?: NodeJS.ProcessEnv,
): { result: ExecResult; parsed: ProbeInspectResult } {
  const args = ['inspect'];
  if (options.raw) args.push('--raw');
  if (options.skipData) args.push('--skip-data');
  if (options.noSeek) args.push('--no-seek');
  if (options.reportRusage) args.push('--report-rusage');
  if (options.chunkSize !== undefined) args.push('--chunk-size', String(options.chunkSize));
  if (options.maxExpandBytes !== undefined) args.push('--max-expand-bytes', String(options.maxExpandBytes));
  for (const pass of options.passphrases ?? []) args.push('--passphrase', pass);
  for (const opt of options.options ?? []) args.push('--option', opt);
  args.push(archivePath);
  const result = exec(probeBin, args, execEnv ? { env: execEnv } : undefined);
  return {
    result,
    parsed: parseJsonOutput<ProbeInspectResult>(result, `libarchive-probe inspect (${archivePath})`, caseId, phaseId),
  };
}

function stripWallClockFields(res: NormalizedInspectResult, format: string): NormalizedInspectResult {
  if (format !== 'iso9660' && format !== 'xar' && format !== 'warc') return res;
  return {
    ...res,
    entries: res.entries.map(e => ({
      ...e,
      atime: null,
      atime_nsec: 0,
      ctime: null,
      ctime_nsec: 0,
      mtime: format === 'iso9660' && e.pathname === '.' ? null : e.mtime,
      mtime_nsec: format === 'iso9660' && e.pathname === '.' ? 0 : e.mtime_nsec,
    })),
  };
}

function entryMetadataSummary(result: NormalizedInspectResult): unknown[] {
  return result.entries.map(e => ({
    pathname: e.pathname,
    filetype: e.filetype,
    mode: e.mode,
    size: e.size,
    mtime: e.mtime,
    symlink: e.symlink,
    hardlink: e.hardlink,
  }));
}

export async function runScenario(
  scenario: Scenario,
  binaries: BinarySet,
  fixturesDir: string,
  workDir: string,
  exec: ExecFn,
  options: { seed?: number; rusageExec?: string } = {},
): Promise<ScenarioRunOutput> {
  const caseId = scenario.id;
  const producedArchives: ProducedArchive[] = [];

  if (scenario.kind === 'probe-create-inspect') {
    const skipDataFormats = new Set(scenario.skipDataFormats ?? []);
    const inspectOptionsByFormat = scenario.inspectOptionsByFormat ?? {};
    const results: Record<string, unknown> = {};

    const tasks: Array<{ key: string; format: string; spec: CreateSpec; validatorOptions: ValidatorOptions }> = [];
    if (scenario.variantSpecs) {
      for (const [name, spec] of Object.entries(scenario.variantSpecs)) {
        tasks.push({ key: name, format: spec.format, spec, validatorOptions: scenario.validatorOptions ?? {} });
      }
    } else if (scenario.optionVariants && scenario.spec) {
      for (const item of scenario.optionVariants) {
        const spec: CreateSpec = { ...scenario.spec, options: [...(scenario.spec.options ?? []), ...item.options] };
        tasks.push({ key: item.name, format: spec.format, spec, validatorOptions: item.validatorOptions ?? {} });
      }
    } else if (scenario.spec) {
      const variants = scenario.variants ?? [scenario.spec.format];
      for (const variant of variants) {
        tasks.push({
          key: variant,
          format: variant,
          spec: { ...scenario.spec, format: variant },
          validatorOptions: scenario.validatorOptions ?? {},
        });
      }
    }

    for (const task of tasks) {
      const specPath = join(workDir, `${caseId}.${task.key}.spec`);
      const outPath = join(workDir, `${caseId}.${task.key}.archive`);
      await writeFile(specPath, serializeCreateSpec(task.spec), 'utf8');
      const created = exec(binaries['libarchive-probe'], ['create', '--spec', specPath, '--output', outPath]);
      assertNoCrash(created, `libarchive-probe create (${task.key})`, caseId, `create-${task.key}`);
      if (created.status !== 0) {
        throw new MismatchError(`create failed for ${task.key} (exit ${created.status}): ${asUtf8(created.stderr)}`, {
          caseId,
          phaseId: `create-${task.key}`,
        });
      }
      const archiveBytes = await readRequiredOutput(outPath, `libarchive-probe create (${task.key})`, caseId, `create-${task.key}`);
      validateArchiveBytes(archiveBytes, task.format, task.spec.filters ?? [], caseId, `validate-${task.key}`, task.validatorOptions);
      if (scenario.wrongPassphrase) {
        const denied = runProbeInspect(
          binaries['libarchive-probe'],
          outPath,
          { passphrases: [scenario.wrongPassphrase] },
          exec,
          caseId,
          `wrong-pass-${task.key}`,
        );
        if (denied.result.status === 0 && denied.parsed.status === 'ok') {
          throw new MismatchError(`Encrypted archive ${task.key} accepted wrong passphrase`, {
            caseId,
            phaseId: `wrong-pass-${task.key}`,
          });
        }
      }
      const inspectOpts: InspectOptions = {
        passphrases: scenario.passphrase ? [scenario.passphrase] : [],
        skipData: skipDataFormats.has(task.format),
        options: [...(inspectOptionsByFormat[task.format] ?? [])],
      };
      const inspected = runProbeInspect(binaries['libarchive-probe'], outPath, inspectOpts, exec, caseId, `inspect-${task.key}`);
      if (inspected.result.status !== 0 || inspected.parsed.status !== 'ok') {
        throw new MismatchError(
          `inspect failed on created ${task.key}: ${inspected.parsed.error ?? asUtf8(inspected.result.stderr)}`,
          { caseId, phaseId: `inspect-${task.key}` },
        );
      }
      results[task.key] = { inspected: stripWallClockFields(normalizeInspectResult(inspected.parsed), task.format) };
      producedArchives.push({
        label: task.key,
        path: outPath,
        format: task.format,
        specPath,
        inspectOpts,
        passphrase: scenario.passphrase,
        wrongPassphrase: scenario.wrongPassphrase,
      });
    }

    if (scenario.fixtures) {
      const fixtureSkip = new Set(scenario.fixtureSkipData ?? []);
      const fixtureOpts = scenario.fixtureOptions ?? {};
      for (const fixtureName of scenario.fixtures) {
        const fixturePath = join(fixturesDir, fixtureName);
        const inspected = runProbeInspect(
          binaries['libarchive-probe'],
          fixturePath,
          { skipData: fixtureSkip.has(fixtureName), options: [...(fixtureOpts[fixtureName] ?? [])] },
          exec,
          caseId,
          `fixture-${fixtureName}`,
        );
        results[`fixture:${fixtureName}`] = normalizeInspectResult(inspected.parsed);
      }
    }
    return { result: results, producedArchives };
  }

  if (scenario.kind === 'probe-create-validate') {
    const results: Record<string, unknown> = {};
    for (const [key, spec] of Object.entries(scenario.variantSpecs)) {
      const specPath = join(workDir, `${caseId}.${key}.spec`);
      const out1 = join(workDir, `${caseId}.${key}-1.out`);
      const out2 = join(workDir, `${caseId}.${key}-2.out`);
      await writeFile(specPath, serializeCreateSpec(spec), 'utf8');
      for (const outPath of [out1, out2]) {
        const created = exec(binaries['libarchive-probe'], ['create', '--spec', specPath, '--output', outPath]);
        assertNoCrash(created, `libarchive-probe create (${key})`, caseId, `create-${key}`);
        if (created.status !== 0) {
          throw new MismatchError(`create failed for ${key} (exit ${created.status}): ${asUtf8(created.stderr)}`, {
            caseId,
            phaseId: `create-${key}`,
          });
        }
      }
      const b1 = await readRequiredOutput(out1, `libarchive-probe create (${key})`, caseId, `create-${key}`);
      const b2 = await readRequiredOutput(out2, `libarchive-probe create (${key})`, caseId, `create-${key}`);
      if (!b1.equals(b2)) {
        throw new MismatchError(`Non-deterministic write-only output for ${key}`, { caseId, phaseId: `determinism-${key}` });
      }
      validateArchiveBytes(b1, spec.format, spec.filters ?? [], caseId, `validate-${key}`);
      const text = b1.toString('utf8');
      for (const entry of spec.entries) {
        if (!text.includes(entry.pathname)) {
          throw new MismatchError(`Write-only ${key} archive omitted entry ${entry.pathname}`, {
            caseId,
            phaseId: `content-${key}`,
          });
        }
      }
      const unpackDir = join(workDir, `shar-unpack-${key}`);
      await mkdir(unpackDir, { recursive: true });
      const unpackRes = exec('/bin/sh', [out1], { cwd: unpackDir });
      assertNoCrash(unpackRes, `/bin/sh ${key} unpack`, caseId, `unpack-${key}`);
      if (unpackRes.status !== 0) {
        throw new MismatchError(`Generated ${key} script failed under /bin/sh (exit ${unpackRes.status}): ${asUtf8(unpackRes.stderr)}`, {
          caseId,
          phaseId: `unpack-${key}`,
        });
      }
      const unpackedTree = await snapshotDirectory(unpackDir);
      const unpackedByPath = new Map(unpackedTree.map(item => [item.path, item]));
      for (const entry of spec.entries) {
        const unpacked = unpackedByPath.get(entry.pathname);
        if (!unpacked || unpacked.type !== 'file') {
          throw new MismatchError(`Executing generated ${key} script did not unpack ${entry.pathname}`, {
            caseId,
            phaseId: `unpack-${key}`,
          });
        }
        if (entry.dataB64 !== undefined) {
          const expectedBytes = Buffer.from(entry.dataB64, 'base64');
          if (unpacked.size !== expectedBytes.length || unpacked.sha256 !== sha256(expectedBytes)) {
            throw new MismatchError(
              `Executing generated ${key} script produced wrong payload for ${entry.pathname}`,
              { caseId, phaseId: `unpack-${key}` },
            );
          }
        }
      }
      results[key] = { valid: true, deterministic: true, unpackedTree };
    }
    return { result: results, producedArchives };
  }

  if (scenario.kind === 'probe-inspect-fixture') {
    const names = scenario.fixtures ?? (scenario.fixture ? [scenario.fixture] : []);
    const rawSet = new Set(scenario.rawFixtures ?? (scenario.raw ? names : []));
    const skipSet = new Set(scenario.fixtureSkipData ?? []);
    const fixtureOpts = scenario.fixtureOptions ?? {};
    const results: Record<string, unknown> = {};
    for (const name of names) {
      const fixturePath = join(fixturesDir, name);
      const opts: InspectOptions = {
        raw: rawSet.has(name),
        skipData: skipSet.has(name),
        options: [...(fixtureOpts[name] ?? [])],
      };
      const scrubbedEnv =
        name === 'filter-lrzip-header.lrz' || name === 'filter-grzip-header.grz'
          ? { ...process.env, PATH: '' }
          : undefined;
      const inspected = runProbeInspect(binaries['libarchive-probe'], fixturePath, opts, exec, caseId, name, scrubbedEnv);
      const normalized = normalizeInspectResult(inspected.parsed);
      if (name === 'tar-gnu-sparse-over-4gib.tar') {
        const sparseEntry = normalized.entries[0];
        const expectedSparse = [
          { offset: 4096, length: 16 },
          { offset: OVER_4GIB_SPARSE_HIGH_OFFSET, length: 16 },
        ];
        if (
          normalized.status !== 'ok' ||
          !sparseEntry ||
          sparseEntry.size !== OVER_4GIB_SPARSE_SIZE ||
          firstDiff(expectedSparse, sparseEntry.sparse) !== null
        ) {
          throw new MismatchError(
            `>4 GiB 64-bit sparse TAR inspection mismatch: size=${sparseEntry?.size}, sparse=${JSON.stringify(sparseEntry?.sparse ?? [])}`,
            { caseId, phaseId: name },
          );
        }
      }
      if (scenario.compareNoSeek) {
        const streamed = runProbeInspect(
          binaries['libarchive-probe'],
          fixturePath,
          { ...opts, noSeek: true },
          exec,
          caseId,
          `${name}-noseek`,
        );
        const streamedNorm = normalizeInspectResult(streamed.parsed);
        const payloadSummary = (r: NormalizedInspectResult) => ({
          status: r.status,
          format: r.format,
          filters: r.filters,
          entries: r.entries.map(e => ({
            pathname: e.pathname,
            filetype: e.filetype,
            data_bytes: e.data_bytes,
            sha256: e.sha256,
          })),
        });
        const diff = firstDiff(payloadSummary(normalized), payloadSummary(streamedNorm));
        if (diff) {
          throw new MismatchError(`Streaming (--no-seek) diverged from seeking on ${name}: ${diff}`, {
            caseId,
            phaseId: `${name}-noseek`,
          });
        }
        results[name] = { exitCode: inspected.result.status, seeking: normalized, streaming: streamedNorm };
      } else {
        results[name] = { exitCode: inspected.result.status, inspected: normalized };
      }
    }
    return { result: results, producedArchives };
  }

  if (scenario.kind === 'upstream-uu-corpus') {
    const upstreamDir = join(fixturesDir, 'upstream');
    if (!(await fileExists(upstreamDir))) return { result: { count: 0, results: {} }, producedArchives };
    const files = (await readdir(upstreamDir)).sort();
    const results: Record<string, unknown> = {};
    for (const name of files) {
      const full = join(upstreamDir, name);
      const inspected = runProbeInspect(binaries['libarchive-probe'], full, {}, exec, caseId, name);
      const normalized = normalizeInspectResult(inspected.parsed);
      results[name] =
        normalized.status === 'ok'
          ? { exitCode: inspected.result.status, inspected: normalized }
          : { exitCode: inspected.result.status === 0 ? 0 : 1, status: 'error' };
      const passphrases = UPSTREAM_ENCRYPTED_PASSPHRASES[name];
      if (passphrases && passphrases.length > 0) {
        const decrypted = runProbeInspect(
          binaries['libarchive-probe'],
          full,
          { passphrases: [...passphrases] },
          exec,
          caseId,
          `decrypt-${name}`,
        );
        const decryptedNorm = normalizeInspectResult(decrypted.parsed);
        if (UPSTREAM_ENCRYPTED_DECRYPTABLE.has(name)) {
          if (decrypted.result.status !== 0 || decryptedNorm.status !== 'ok') {
            throw new MismatchError(
              `Encrypted upstream fixture ${name} failed to decrypt with known passphrase: ${decrypted.parsed.error ?? asUtf8(decrypted.result.stderr)}`,
              { caseId, phaseId: `decrypt-${name}` },
            );
          }
          const wrongPass = runProbeInspect(
            binaries['libarchive-probe'],
            full,
            { passphrases: ['definitely-wrong-upstream-passphrase'] },
            exec,
            caseId,
            `wrong-pass-${name}`,
          );
          if (wrongPass.result.status === 0 && wrongPass.parsed.status === 'ok') {
            throw new MismatchError(`Encrypted upstream fixture ${name} accepted wrong passphrase`, {
              caseId,
              phaseId: `wrong-pass-${name}`,
            });
          }
        }
        results[`decrypted:${name}`] =
          decryptedNorm.status === 'ok'
            ? { exitCode: decrypted.result.status, inspected: decryptedNorm }
            : { exitCode: decrypted.result.status === 0 ? 0 : 1, status: 'error' };
      }
    }
    return { result: { count: files.length, results }, producedArchives };
  }

  if (scenario.kind === 'probe-streaming-chunks') {
    const results: Record<string, unknown> = {};
    for (const fixtureName of scenario.fixtures) {
      const fixturePath = join(fixturesDir, fixtureName);
      const baselineRun = runProbeInspect(
        binaries['libarchive-probe'],
        fixturePath,
        { chunkSize: 16384, noSeek: true },
        exec,
        caseId,
        `${fixtureName}-16384`,
      );
      const baselineNorm = normalizeInspectResult(baselineRun.parsed);
      for (const chunkSize of scenario.chunkSizes) {
        const chunked = runProbeInspect(
          binaries['libarchive-probe'],
          fixturePath,
          { chunkSize, noSeek: true },
          exec,
          caseId,
          `${fixtureName}-chunk-${chunkSize}`,
        );
        const chunkNorm = normalizeInspectResult(chunked.parsed);
        const diff = firstDiff(baselineNorm, chunkNorm);
        if (diff) {
          throw new MismatchError(`Non-seekable chunk size ${chunkSize} diverged from 16384 on ${fixtureName}: ${diff}`, {
            caseId,
            phaseId: `${fixtureName}-chunk-${chunkSize}`,
          });
        }
      }
      const skipped = runProbeInspect(
        binaries['libarchive-probe'],
        fixturePath,
        { chunkSize: 7, skipData: true, noSeek: true },
        exec,
        caseId,
        `${fixtureName}-skip`,
      );
      const skipNorm = normalizeInspectResult(skipped.parsed);
      const skipDiff = firstDiff(entryMetadataSummary(baselineNorm), entryMetadataSummary(skipNorm));
      if (skipDiff) {
        throw new MismatchError(`archive_read_data_skip altered entry metadata on ${fixtureName}: ${skipDiff}`, {
          caseId,
          phaseId: `${fixtureName}-skip`,
        });
      }
      results[fixtureName] = { entryCount: baselineNorm.entries.length, inspected: baselineNorm };
    }
    return { result: results, producedArchives };
  }

  if (scenario.kind === 'probe-streaming-bounded') {
    const streamPath = join(fixturesDir, scenario.streamFixture);
    const baselineRun = runProbeInspect(
      binaries['libarchive-probe'],
      streamPath,
      { chunkSize: 16384, noSeek: true },
      exec,
      caseId,
      'large-16384',
    );
    if (baselineRun.result.status !== 0 || baselineRun.parsed.status !== 'ok') {
      throw new MismatchError(`Large stream inspect failed: ${baselineRun.parsed.error ?? asUtf8(baselineRun.result.stderr)}`, {
        caseId,
        phaseId: 'large-16384',
      });
    }
    const baselineNorm = normalizeInspectResult(baselineRun.parsed);
    for (const chunkSize of scenario.chunkSizes) {
      const chunked = runProbeInspect(
        binaries['libarchive-probe'],
        streamPath,
        { chunkSize, noSeek: true },
        exec,
        caseId,
        `large-chunk-${chunkSize}`,
      );
      const diff = firstDiff(baselineNorm, normalizeInspectResult(chunked.parsed));
      if (diff) {
        throw new MismatchError(`Large stream chunk size ${chunkSize} diverged: ${diff}`, {
          caseId,
          phaseId: `large-chunk-${chunkSize}`,
        });
      }
    }
    const skipped = runProbeInspect(
      binaries['libarchive-probe'],
      streamPath,
      { chunkSize: 513, skipData: true, noSeek: true },
      exec,
      caseId,
      'large-skip',
    );
    const skipDiff = firstDiff(entryMetadataSummary(baselineNorm), entryMetadataSummary(normalizeInspectResult(skipped.parsed)));
    if (skipDiff) {
      throw new MismatchError(`Large stream skip diverged: ${skipDiff}`, { caseId, phaseId: 'large-skip' });
    }

    const hugePath = join(workDir, 'streaming-96mb.tar.gz');
    await writeLargeStreamingTarGz(hugePath);
    const rssLimitBytes = 48 * 1024 * 1024;
    const minPlausibleRssBytes = 512 * 1024;
    let hugeResult: ExecResult;
    let hugeParsed: ProbeInspectResult;
    let measuredRssBytes: number | null = null;
    if (options.rusageExec) {
      const rusageFile = join(workDir, 'huge-rss.json');
      hugeResult = exec(options.rusageExec, [
        '--rusage-out',
        rusageFile,
        '--',
        binaries['libarchive-probe'],
        'inspect',
        '--no-seek',
        '--report-rusage',
        '--chunk-size',
        '4096',
        '--max-expand-bytes',
        String(128 * 1024 * 1024),
        hugePath,
      ]);
      hugeParsed = parseJsonOutput<ProbeInspectResult>(hugeResult, 'libarchive-probe inspect (96 MiB rusage)', caseId, 'huge-rss-stream');
      if (await fileExists(rusageFile)) {
        const rusageJson = JSON.parse(await readFile(rusageFile, 'utf8')) as { max_rss_bytes?: unknown };
        if (typeof rusageJson.max_rss_bytes === 'number') measuredRssBytes = rusageJson.max_rss_bytes;
      }
    } else {
      const run = runProbeInspect(
        binaries['libarchive-probe'],
        hugePath,
        { chunkSize: 4096, noSeek: true, maxExpandBytes: 128 * 1024 * 1024, reportRusage: true },
        exec,
        caseId,
        'huge-rss-stream',
      );
      hugeResult = run.result;
      hugeParsed = run.parsed;
      if (typeof hugeParsed.max_rss_bytes === 'number') measuredRssBytes = hugeParsed.max_rss_bytes;
    }
    if (hugeResult.status !== 0 || hugeParsed.status !== 'ok') {
      throw new MismatchError(
        `96 MiB streaming inspect failed: ${hugeParsed.error ?? asUtf8(hugeResult.stderr)}`,
        { caseId, phaseId: 'huge-rss-stream' },
      );
    }
    const hugeNorm = normalizeInspectResult(hugeParsed);
    const hugeTotalBytes = hugeNorm.entries.reduce((sum, entry) => sum + (entry.data_bytes ?? 0), 0);
    if (hugeNorm.entries.length !== LARGE_STREAM_ENTRY_COUNT || hugeTotalBytes !== LARGE_STREAM_TOTAL_BYTES) {
      throw new MismatchError(
        `96 MiB streaming size mismatch: expected ${LARGE_STREAM_ENTRY_COUNT} entries / ${LARGE_STREAM_TOTAL_BYTES} bytes, got ${hugeNorm.entries.length} entries / ${hugeTotalBytes} bytes`,
        { caseId, phaseId: 'huge-rss-stream' },
      );
    }
    if (measuredRssBytes === null || measuredRssBytes < minPlausibleRssBytes) {
      throw new MismatchError(
        `Missing or invalid peak RSS measurement (${String(measuredRssBytes)}) for 96 MiB streaming check`,
        { caseId, phaseId: 'huge-rss-stream' },
      );
    }
    if (measuredRssBytes > rssLimitBytes) {
      throw new MismatchError(
        `Streaming peak RSS ${measuredRssBytes} bytes exceeded O(1) memory ceiling ${rssLimitBytes} bytes for 96 MiB stream`,
        { caseId, phaseId: 'huge-rss-stream' },
      );
    }

    const bombRejected: Record<string, boolean> = {};
    for (const bombName of scenario.bombFixtures) {
      const bombPath = join(fixturesDir, bombName);
      const bomb = runProbeInspect(
        binaries['libarchive-probe'],
        bombPath,
        { maxExpandBytes: scenario.maxExpandBytes },
        exec,
        caseId,
        `bomb-cap-${bombName}`,
      );
      if (bomb.result.status === 0 && bomb.parsed.status === 'ok') {
        throw new MismatchError(`High-ratio decompression bomb ${bombName} exceeded maxExpandBytes without error`, {
          caseId,
          phaseId: `bomb-cap-${bombName}`,
        });
      }
      bombRejected[bombName] = true;
    }
    return {
      result: {
        stream: baselineNorm,
        hugeStream: hugeNorm,
        boundedRss: true,
        bombRejected,
      },
      producedArchives,
    };
  }

  if (scenario.kind === 'probe-extract-normal') {
    const dest = join(workDir, 'normal-extract');
    await mkdir(dest, { recursive: true });
    const fixturePath = join(fixturesDir, scenario.fixture);
    const res = exec(binaries['libarchive-probe'], [
      'extract',
      '--input',
      fixturePath,
      '--dest',
      dest,
      '--flags',
      'time,perm,sparse,secure_nodotdot,secure_symlinks,secure_noabsolutepaths',
    ]);
    const parsed = parseJsonOutput<ProbeExtractResult>(res, 'probe extract normal', caseId, 'extract-normal');
    if (res.status !== 0 || parsed.status !== 'ok') {
      throw new MismatchError(`Normal disk extraction failed (exit ${res.status}): ${JSON.stringify(parsed.errors ?? [])}`, {
        caseId,
        phaseId: 'extract-normal',
      });
    }
    const extractedTree = await snapshotDirectory(dest, { includeMtime: true, checkSparse: true });
    const roDirPath = join(dest, 'ro-dir');
    const roSubPath = join(dest, 'ro-dir', 'ro-sub');
    if (await fileExists(roDirPath)) await chmod(roDirPath, 0o755);
    if (await fileExists(roSubPath)) await chmod(roSubPath, 0o755);

    const execFile = join(dest, 'exec.sh');
    if (!(await fileExists(execFile))) {
      throw new MismatchError('Normal extraction did not materialize exec.sh', { caseId, phaseId: 'extract-normal' });
    }
    await writeFile(execFile, 'sentinel-keep-existing\n');
    const noOver = exec(binaries['libarchive-probe'], [
      'extract',
      '--input',
      fixturePath,
      '--dest',
      dest,
      '--flags',
      'no_overwrite,secure_nodotdot,secure_symlinks,secure_noabsolutepaths',
    ]);
    assertNoCrash(noOver, 'probe extract no_overwrite', caseId, 'no-overwrite');
    if (await fileExists(roDirPath)) await chmod(roDirPath, 0o755);
    if (await fileExists(roSubPath)) await chmod(roSubPath, 0o755);
    if ((await readFile(execFile, 'utf8')) !== 'sentinel-keep-existing\n') {
      throw new MismatchError('archive_write_disk no_overwrite overwrote existing file', { caseId, phaseId: 'no-overwrite' });
    }

    const unlinkRes = exec(binaries['libarchive-probe'], [
      'extract',
      '--input',
      fixturePath,
      '--dest',
      dest,
      '--flags',
      'unlink,perm,secure_nodotdot,secure_symlinks,secure_noabsolutepaths',
    ]);
    const unlinkParsed = parseJsonOutput<ProbeExtractResult>(unlinkRes, 'probe extract unlink', caseId, 'unlink');
    if (await fileExists(roDirPath)) await chmod(roDirPath, 0o755);
    if (await fileExists(roSubPath)) await chmod(roSubPath, 0o755);
    if (unlinkRes.status !== 0 || unlinkParsed.status !== 'ok') {
      throw new MismatchError(`archive_write_disk unlink failed: ${JSON.stringify(unlinkParsed.errors ?? [])}`, {
        caseId,
        phaseId: 'unlink',
      });
    }
    const replacedText = await readFile(execFile, 'utf8');
    if (replacedText === 'sentinel-keep-existing\n') {
      throw new MismatchError('archive_write_disk unlink did not replace existing file', { caseId, phaseId: 'unlink' });
    }

    await writeFile(execFile, 'newer-sentinel-preserve\n');
    await utimes(execFile, 1700000900, 1700000900);
    const emptyFile = join(dest, 'empty.bin');
    await writeFile(emptyFile, 'older-sentinel-replace\n');
    await utimes(emptyFile, 1600000000, 1600000000);
    const noOverNewer = exec(binaries['libarchive-probe'], [
      'extract',
      '--input',
      fixturePath,
      '--dest',
      dest,
      '--flags',
      'no_overwrite_newer,time,perm,secure_nodotdot,secure_symlinks,secure_noabsolutepaths',
    ]);
    assertNoCrash(noOverNewer, 'probe extract no_overwrite_newer', caseId, 'no-overwrite-newer');
    if (await fileExists(roDirPath)) await chmod(roDirPath, 0o755);
    if (await fileExists(roSubPath)) await chmod(roSubPath, 0o755);
    if ((await readFile(execFile, 'utf8')) !== 'newer-sentinel-preserve\n') {
      throw new MismatchError('archive_write_disk no_overwrite_newer overwrote a newer existing file', {
        caseId,
        phaseId: 'no-overwrite-newer',
      });
    }
    if ((await readFile(emptyFile)).length !== 0) {
      throw new MismatchError('archive_write_disk no_overwrite_newer failed to overwrite an older existing file', {
        caseId,
        phaseId: 'no-overwrite-newer',
      });
    }

    return {
      result: {
        extracted: parsed.extracted,
        tree: extractedTree,
        noOverwritePreserved: true,
        noOverwriteNewerVerified: true,
        unlinkReplacedSha256: sha256(replacedText),
      },
      producedArchives,
    };
  }

  if (scenario.kind === 'probe-linkresolver-readdisk') {
    const linkSpecPath = join(workDir, 'links.tsv');
    const linkSpec = [
      'a.txt\t1\t100\t2\t12',
      'b.txt\t1\t100\t2\t12',
      'other-dev.txt\t2\t100\t2\t9',
      'tri-1.txt\t1\t300\t3\t20',
      'tri-2.txt\t1\t300\t3\t20',
      'tri-3.txt\t1\t300\t3\t20',
      'partial-eof.txt\t1\t400\t2\t7',
      'solo.txt\t1\t200\t1\t5',
      '',
    ].join('\n');
    await writeFile(linkSpecPath, linkSpec, 'utf8');
    const tarRes = exec(binaries['libarchive-probe'], ['linkresolver', '--format', 'tar', '--spec', linkSpecPath]);
    const tarParsed = parseJsonOutput<ProbeLinkResolverResult>(tarRes, 'linkresolver tar', caseId, 'linkresolver-tar');
    if (tarRes.status !== 0) throw new MismatchError(`linkresolver tar exited ${tarRes.status}`, { caseId, phaseId: 'linkresolver-tar' });

    const newcRes = exec(binaries['libarchive-probe'], ['linkresolver', '--format', 'newc', '--spec', linkSpecPath]);
    const newcParsed = parseJsonOutput<ProbeLinkResolverResult>(newcRes, 'linkresolver newc', caseId, 'linkresolver-newc');
    if (newcRes.status !== 0) throw new MismatchError(`linkresolver newc exited ${newcRes.status}`, { caseId, phaseId: 'linkresolver-newc' });

    const diskTree = join(workDir, 'disk-tree');
    await mkdir(join(diskTree, 'sub'), { recursive: true });
    await writeFile(join(diskTree, 'orig.txt'), 'disk-file-body\n');
    await chmod(join(diskTree, 'orig.txt'), 0o640);
    await utimes(join(diskTree, 'orig.txt'), 1700000100, 1700000100);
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

    const physRes = exec(binaries['libarchive-probe'], ['read-disk', '--physical', '--path', diskTree]);
    const physParsed = parseJsonOutput<{ entries?: ProbeReadDiskEntry[] }>(physRes, 'read-disk physical', caseId, 'read-disk-physical');
    if (physRes.status !== 0) throw new MismatchError(`read-disk physical exited ${physRes.status}`, { caseId, phaseId: 'read-disk-physical' });

    const logRes = exec(binaries['libarchive-probe'], ['read-disk', '--logical', '--path', diskTree]);
    const logParsed = parseJsonOutput<{ entries?: ProbeReadDiskEntry[] }>(logRes, 'read-disk logical', caseId, 'read-disk-logical');
    if (logRes.status !== 0) throw new MismatchError(`read-disk logical exited ${logRes.status}`, { caseId, phaseId: 'read-disk-logical' });

    return {
      result: {
        tarLinks: tarParsed.entries,
        newcLinks: newcParsed.entries,
        diskPhysical: normalizeReadDiskEntries(physParsed.entries),
        diskLogical: normalizeReadDiskEntries(logParsed.entries),
      },
      producedArchives,
    };
  }

  if (scenario.kind === 'probe-match') {
    const specPath = join(workDir, `${caseId}.match`);
    await writeFile(specPath, serializeMatchSpec(scenario.matchSpec), 'utf8');
    const result = exec(binaries['libarchive-probe'], ['match', '--spec', specPath, '--input', join(fixturesDir, scenario.fixture)]);
    const parsed = parseJsonOutput<ProbeMatchResult>(result, 'libarchive-probe match', caseId, 'match');
    if (result.status !== 0) throw new MismatchError(`match exited ${result.status}: ${asUtf8(result.stderr)}`, { caseId, phaseId: 'match' });
    return {
      result: {
        matched: parsed.matched,
        excluded: parsed.excluded,
        unmatched_inclusions: parsed.unmatched_inclusions,
      },
      producedArchives,
    };
  }

  if (scenario.kind === 'cli-bsdtar') {
    const srcTree = join(workDir, 'bsdtar-src');
    await mkdir(join(srcTree, 'sub'), { recursive: true });
    await writeFile(join(srcTree, 'root.txt'), 'bsdtar-root-content\n');
    await writeFile(join(srcTree, 'sub', 'keep.txt'), 'bsdtar-keep-content\n');
    await writeFile(join(srcTree, 'sub', 'skip.tmp'), 'bsdtar-skip-content\n');
    await symlink('root.txt', join(srcTree, 'deref.lnk'));

    const tarGz = join(workDir, 'out.tar.gz');
    const createRes = exec(binaries.bsdtar, [
      '-czf',
      tarGz,
      '--format',
      'pax',
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '--mtime',
      '@1700000000',
      '--exclude',
      '*.tmp',
      '-C',
      srcTree,
      'root.txt',
      'sub',
    ]);
    assertNoCrash(createRes, 'bsdtar -czf', caseId, 'create');
    if (createRes.status !== 0) throw new MismatchError(`bsdtar create failed: ${asUtf8(createRes.stderr)}`, { caseId, phaseId: 'create' });
    const tarGzBytes = await readRequiredOutput(tarGz, 'bsdtar -czf', caseId, 'create');
    validateArchiveBytes(tarGzBytes, 'pax', ['gzip'], caseId, 'validate-targz');

    const tarBz2 = join(workDir, 'out.tar.bz2');
    const bz2Res = exec(binaries.bsdtar, [
      '-cjf',
      tarBz2,
      '--format',
      'pax',
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '--mtime',
      '@1700000000',
      '-C',
      srcTree,
      'root.txt',
    ]);
    assertNoCrash(bz2Res, 'bsdtar -cjf', caseId, 'create-bz2');
    if (bz2Res.status !== 0) throw new MismatchError(`bsdtar -cjf failed: ${asUtf8(bz2Res.stderr)}`, { caseId, phaseId: 'create-bz2' });
    validateArchiveBytes(await readRequiredOutput(tarBz2, 'bsdtar -cjf', caseId, 'create-bz2'), 'pax', ['bzip2'], caseId, 'validate-tarbz2');

    const tarXz = join(workDir, 'out.tar.xz');
    const xzRes = exec(binaries.bsdtar, [
      '-cJf',
      tarXz,
      '--format',
      'pax',
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '--mtime',
      '@1700000000',
      '-C',
      srcTree,
      'root.txt',
    ]);
    assertNoCrash(xzRes, 'bsdtar -cJf', caseId, 'create-xz');
    if (xzRes.status !== 0) throw new MismatchError(`bsdtar -cJf failed: ${asUtf8(xzRes.stderr)}`, { caseId, phaseId: 'create-xz' });
    validateArchiveBytes(await readRequiredOutput(tarXz, 'bsdtar -cJf', caseId, 'create-xz'), 'pax', ['xz'], caseId, 'validate-tarxz');

    const derefTar = join(workDir, 'deref.tar');
    const derefRes = exec(binaries.bsdtar, [
      '-cLf',
      derefTar,
      '--format',
      'pax',
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '--mtime',
      '@1700000000',
      '-C',
      srcTree,
      'deref.lnk',
    ]);
    assertNoCrash(derefRes, 'bsdtar -cLf', caseId, 'deref');
    if (derefRes.status !== 0) throw new MismatchError(`bsdtar -cLf failed: ${asUtf8(derefRes.stderr)}`, { caseId, phaseId: 'deref' });
    validateArchiveBytes(await readRequiredOutput(derefTar, 'bsdtar -cLf', caseId, 'deref'), 'pax', [], caseId, 'validate-deref');
    const derefInspected = runProbeInspect(binaries['libarchive-probe'], derefTar, {}, exec, caseId, 'inspect-deref');
    if (derefInspected.result.status !== 0 || derefInspected.parsed.entries?.[0]?.filetype !== 'file') {
      throw new MismatchError('bsdtar -L did not dereference symlink to regular file', { caseId, phaseId: 'deref' });
    }

    const listRes = exec(binaries.bsdtar, ['-tf', tarGz]);
    assertNoCrash(listRes, 'bsdtar -tf', caseId, 'list');
    if (listRes.status !== 0) throw new MismatchError(`bsdtar list failed: ${asUtf8(listRes.stderr)}`, { caseId, phaseId: 'list' });
    const listed = asUtf8(listRes.stdout).split(/\r?\n/).filter(Boolean).sort();

    const verboseRes = exec(binaries.bsdtar, ['-tvf', tarGz]);
    assertNoCrash(verboseRes, 'bsdtar -tvf', caseId, 'verbose-list');
    const verboseOut = asUtf8(verboseRes.stdout);
    if (verboseRes.status !== 0 || !verboseOut.includes('root.txt')) {
      throw new MismatchError(`bsdtar -tvf failed or omitted root.txt: ${asUtf8(verboseRes.stderr)}`, {
        caseId,
        phaseId: 'verbose-list',
      });
    }

    const extractDir = join(workDir, 'bsdtar-extract');
    await mkdir(extractDir, { recursive: true });
    const extractRes = exec(binaries.bsdtar, ['-xf', tarGz, '-C', extractDir, '-s', '#^sub#rewritten#']);
    assertNoCrash(extractRes, 'bsdtar -xf -s', caseId, 'extract-subst');
    if (extractRes.status !== 0) throw new MismatchError(`bsdtar extract failed: ${asUtf8(extractRes.stderr)}`, { caseId, phaseId: 'extract-subst' });
    const extractedTree = await snapshotDirectory(extractDir);

    const stripDir = join(workDir, 'bsdtar-strip');
    await mkdir(stripDir, { recursive: true });
    const stripRes = exec(binaries.bsdtar, ['-xf', tarGz, '-C', stripDir, '--strip-components', '1', 'sub/keep.txt']);
    assertNoCrash(stripRes, 'bsdtar --strip-components', caseId, 'strip-components');
    if (stripRes.status !== 0) throw new MismatchError(`bsdtar --strip-components failed: ${asUtf8(stripRes.stderr)}`, { caseId, phaseId: 'strip-components' });
    const strippedTree = await snapshotDirectory(stripDir);

    const keepOldDir = join(workDir, 'bsdtar-keep-old');
    await mkdir(keepOldDir, { recursive: true });
    await writeFile(join(keepOldDir, 'root.txt'), 'preexisting-do-not-overwrite\n');
    const keepOldRes = exec(binaries.bsdtar, ['-xkf', tarGz, '-C', keepOldDir, 'root.txt']);
    assertNoCrash(keepOldRes, 'bsdtar -xkf', caseId, 'keep-old');
    if ((await readFile(join(keepOldDir, 'root.txt'), 'utf8')) !== 'preexisting-do-not-overwrite\n') {
      throw new MismatchError('bsdtar -k overwrote existing file', { caseId, phaseId: 'keep-old' });
    }

    const filesFrom = join(workDir, 'files-from.null');
    await writeFile(filesFrom, 'root.txt\0sub/keep.txt\0');
    const autoZst = join(workDir, 'auto.tar.zst');
    const filesFromRes = exec(binaries.bsdtar, [
      '-caf',
      autoZst,
      '--null',
      '-T',
      filesFrom,
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '--mtime',
      '@1700000000',
      '-C',
      srcTree,
    ]);
    assertNoCrash(filesFromRes, 'bsdtar -caf --null -T', caseId, 'files-from-auto');
    if (filesFromRes.status !== 0) throw new MismatchError(`bsdtar -caf -T failed: ${asUtf8(filesFromRes.stderr)}`, { caseId, phaseId: 'files-from-auto' });
    validateArchiveBytes(await readRequiredOutput(autoZst, 'bsdtar -caf', caseId, 'files-from-auto'), 'pax', ['zstd'], caseId, 'validate-auto-zst');

    const mergedZip = join(workDir, 'merged.zip');
    const mergeRes = exec(binaries.bsdtar, ['-cf', mergedZip, '--format', 'zip', `@${tarGz}`]);
    assertNoCrash(mergeRes, 'bsdtar @archive', caseId, 'at-archive-merge');
    if (mergeRes.status !== 0) throw new MismatchError(`bsdtar @archive conversion failed: ${asUtf8(mergeRes.stderr)}`, { caseId, phaseId: 'at-archive-merge' });
    const mergedZipBytes = await readRequiredOutput(mergedZip, 'bsdtar @archive', caseId, 'at-archive-merge');
    const mergedZipInfo = validateArchiveBytes(mergedZipBytes, 'zip', [], caseId, 'validate-merged-zip');

    const stdoutRes = exec(binaries.bsdtar, ['-xOf', tarGz, 'root.txt']);
    assertNoCrash(stdoutRes, 'bsdtar -xOf', caseId, 'extract-stdout');
    if (stdoutRes.status !== 0) throw new MismatchError(`bsdtar -xOf failed: ${asUtf8(stdoutRes.stderr)}`, { caseId, phaseId: 'extract-stdout' });

    const stdinListRes = exec(binaries.bsdtar, ['-tf', '-'], { input: tarGzBytes });
    assertNoCrash(stdinListRes, 'bsdtar -tf -', caseId, 'stdin-list');
    if (stdinListRes.status !== 0) throw new MismatchError(`bsdtar -tf - failed: ${asUtf8(stdinListRes.stderr)}`, { caseId, phaseId: 'stdin-list' });

    const modeSrc = join(workDir, 'bsdtar-mode-src');
    await mkdir(join(modeSrc, 'mode-dir'), { recursive: true });
    await writeFile(join(modeSrc, 'mode-file.txt'), 'mode-change-test\n');
    await chmod(join(modeSrc, 'mode-file.txt'), 0o600);
    await chmod(join(modeSrc, 'mode-dir'), 0o777);
    const modeTar = join(workDir, 'mode.tar');
    const modeRes = exec(binaries.bsdtar, [
      '-cf',
      modeTar,
      '--format',
      'pax',
      '--mode',
      'a+rX,go-w',
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '--mtime',
      '@1700000000',
      '-C',
      modeSrc,
      'mode-file.txt',
      'mode-dir',
    ]);
    assertNoCrash(modeRes, 'bsdtar --mode', caseId, 'mode-option');
    if (modeRes.status !== 0) throw new MismatchError(`bsdtar --mode failed: ${asUtf8(modeRes.stderr)}`, { caseId, phaseId: 'mode-option' });
    validateArchiveBytes(await readRequiredOutput(modeTar, 'bsdtar --mode', caseId, 'mode-option'), 'pax', [], caseId, 'validate-mode-tar');
    const modeInspected = runProbeInspect(binaries['libarchive-probe'], modeTar, {}, exec, caseId, 'inspect-mode-tar');
    if (modeInspected.result.status !== 0 || modeInspected.parsed.status !== 'ok') {
      throw new MismatchError(`Failed inspecting mode.tar: ${modeInspected.parsed.error ?? asUtf8(modeInspected.result.stderr)}`, {
        caseId,
        phaseId: 'inspect-mode-tar',
      });
    }
    const modeEntries = Object.fromEntries(
      (modeInspected.parsed.entries ?? []).map(e => [(e.pathname ?? '').replace(/\/$/, ''), e.mode]),
    );
    if (modeEntries['mode-file.txt'] !== 0o644) {
      throw new MismatchError(
        `bsdtar --mode a+rX,go-w failed to set mode-file.txt to 0644 (got 0${(modeEntries['mode-file.txt'] ?? 0).toString(8)})`,
        { caseId, phaseId: 'mode-option' },
      );
    }
    if (modeEntries['mode-dir'] !== 0o755) {
      throw new MismatchError(
        `bsdtar --mode a+rX,go-w failed to set mode-dir to 0755 (got 0${(modeEntries['mode-dir'] ?? 0).toString(8)})`,
        { caseId, phaseId: 'mode-option' },
      );
    }

    const badModeRes = exec(binaries.bsdtar, ['-cf', join(workDir, 'badmode.tar'), '--mode', 'invalid=mode', '-C', srcTree, 'root.txt']);
    assertNoCrash(badModeRes, 'bsdtar --mode invalid', caseId, 'mode-invalid');
    if (badModeRes.status === 0) throw new MismatchError('bsdtar --mode accepted invalid mode string', { caseId, phaseId: 'mode-invalid' });

    const appendTar = join(workDir, 'append.tar');
    const appendInit = exec(binaries.bsdtar, [
      '-cf',
      appendTar,
      '--format',
      'pax',
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '--mtime',
      '@1700000000',
      '-C',
      srcTree,
      'root.txt',
    ]);
    assertNoCrash(appendInit, 'bsdtar -cf append init', caseId, 'append-init');
    if (appendInit.status !== 0) throw new MismatchError(`bsdtar append init failed: ${asUtf8(appendInit.stderr)}`, { caseId, phaseId: 'append-init' });
    const appendAdd = exec(binaries.bsdtar, [
      '-rf',
      appendTar,
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '--mtime',
      '@1700000000',
      '-C',
      srcTree,
      'sub/keep.txt',
    ]);
    assertNoCrash(appendAdd, 'bsdtar -rf', caseId, 'append-add');
    if (appendAdd.status !== 0) throw new MismatchError(`bsdtar -rf failed: ${asUtf8(appendAdd.stderr)}`, { caseId, phaseId: 'append-add' });
    validateArchiveBytes(await readRequiredOutput(appendTar, 'bsdtar -rf', caseId, 'append-add'), 'pax', [], caseId, 'validate-append-tar');
    const appendList = exec(binaries.bsdtar, ['-tf', appendTar]);
    assertNoCrash(appendList, 'bsdtar -tf append', caseId, 'append-list');
    if (appendList.status !== 0) throw new MismatchError(`bsdtar -tf append failed: ${asUtf8(appendList.stderr)}`, { caseId, phaseId: 'append-list' });
    const appendRead = exec(binaries.bsdtar, ['-xOf', appendTar, 'sub/keep.txt']);
    assertNoCrash(appendRead, 'bsdtar -xOf append', caseId, 'append-read');
    if (appendRead.status !== 0) throw new MismatchError(`bsdtar -xOf append failed: ${asUtf8(appendRead.stderr)}`, { caseId, phaseId: 'append-read' });

    const missingRes = exec(binaries.bsdtar, ['-tf', join(workDir, 'does-not-exist.tar')]);
    assertNoCrash(missingRes, 'bsdtar missing', caseId, 'missing-file');
    if (missingRes.status === 0) throw new MismatchError('bsdtar succeeded on missing archive file', { caseId, phaseId: 'missing-file' });

    const unmatchedDir = join(workDir, 'bsdtar-unmatched');
    await mkdir(unmatchedDir, { recursive: true });
    const unmatchedRes = exec(binaries.bsdtar, ['-xf', tarGz, '-C', unmatchedDir, 'does-not-exist.txt']);
    assertNoCrash(unmatchedRes, 'bsdtar unmatched extract member', caseId, 'unmatched-member');
    if (unmatchedRes.status === 0) {
      throw new MismatchError('bsdtar -xf exited 0 on unmatched extract member', { caseId, phaseId: 'unmatched-member' });
    }

    const updateSrc = join(workDir, 'bsdtar-update-src');
    await mkdir(updateSrc, { recursive: true });
    const updateFile = join(updateSrc, 'item.txt');
    await writeFile(updateFile, 'update-v1\n');
    await utimes(updateFile, 1700000000, 1700000000);
    const updateTar = join(workDir, 'update.tar');
    const updateInit = exec(binaries.bsdtar, [
      '-cf',
      updateTar,
      '--format',
      'pax',
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '-C',
      updateSrc,
      'item.txt',
    ]);
    assertNoCrash(updateInit, 'bsdtar -cf update init', caseId, 'update-init');
    if (updateInit.status !== 0) throw new MismatchError(`bsdtar update init failed: ${asUtf8(updateInit.stderr)}`, { caseId, phaseId: 'update-init' });
    const updateNoop = exec(binaries.bsdtar, [
      '-uf',
      updateTar,
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '-C',
      updateSrc,
      'item.txt',
    ]);
    assertNoCrash(updateNoop, 'bsdtar -uf noop', caseId, 'update-noop');
    if (updateNoop.status !== 0) throw new MismatchError(`bsdtar -uf noop failed: ${asUtf8(updateNoop.stderr)}`, { caseId, phaseId: 'update-noop' });
    const updateCountBefore = asUtf8(exec(binaries.bsdtar, ['-tf', updateTar]).stdout).split(/\r?\n/).filter(Boolean).length;
    await writeFile(updateFile, 'update-v2-newer\n');
    await utimes(updateFile, 1700000500, 1700000500);
    const updateNewer = exec(binaries.bsdtar, [
      '-uf',
      updateTar,
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '-C',
      updateSrc,
      'item.txt',
    ]);
    assertNoCrash(updateNewer, 'bsdtar -uf newer', caseId, 'update-newer');
    if (updateNewer.status !== 0) throw new MismatchError(`bsdtar -uf newer failed: ${asUtf8(updateNewer.stderr)}`, { caseId, phaseId: 'update-newer' });
    validateArchiveBytes(await readRequiredOutput(updateTar, 'bsdtar -uf', caseId, 'update-newer'), 'pax', [], caseId, 'validate-update-tar');
    const updateCountAfter = asUtf8(exec(binaries.bsdtar, ['-tf', updateTar]).stdout).split(/\r?\n/).filter(Boolean).length;
    if (updateCountBefore !== 1 || updateCountAfter !== 2) {
      throw new MismatchError(`bsdtar -u update count unexpected: before=${updateCountBefore}, after=${updateCountAfter}`, {
        caseId,
        phaseId: 'update-newer',
      });
    }

    const excludeFile = join(workDir, 'exclude.patterns');
    await writeFile(excludeFile, '*.tmp\n');
    const exclFromTar = join(workDir, 'exclude-from.tar');
    const exclFromRes = exec(binaries.bsdtar, [
      '-cf',
      exclFromTar,
      '--format',
      'pax',
      '-X',
      excludeFile,
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '--mtime',
      '@1700000000',
      '-C',
      srcTree,
      'root.txt',
      'sub',
    ]);
    assertNoCrash(exclFromRes, 'bsdtar -X', caseId, 'exclude-from');
    if (exclFromRes.status !== 0) throw new MismatchError(`bsdtar -X failed: ${asUtf8(exclFromRes.stderr)}`, { caseId, phaseId: 'exclude-from' });
    const exclFromList = asUtf8(exec(binaries.bsdtar, ['-tf', exclFromTar]).stdout).split(/\r?\n/).filter(Boolean).sort();
    if (exclFromList.some(item => item.endsWith('.tmp'))) {
      throw new MismatchError(`bsdtar -X failed to exclude *.tmp: ${exclFromList.join(', ')}`, { caseId, phaseId: 'exclude-from' });
    }

    const includeRes = exec(binaries.bsdtar, ['-tf', tarGz, '--include', 'sub/*']);
    assertNoCrash(includeRes, 'bsdtar --include', caseId, 'include-pattern');
    if (includeRes.status !== 0) throw new MismatchError(`bsdtar --include failed: ${asUtf8(includeRes.stderr)}`, { caseId, phaseId: 'include-pattern' });
    const includeListed = asUtf8(includeRes.stdout).split(/\r?\n/).filter(Boolean).sort();

    const fastReadDir = join(workDir, 'bsdtar-fast-read');
    await mkdir(fastReadDir, { recursive: true });
    const fastReadRes = exec(binaries.bsdtar, ['-xqf', tarGz, '-C', fastReadDir, 'root.txt']);
    assertNoCrash(fastReadRes, 'bsdtar -xqf', caseId, 'fast-read');
    if (fastReadRes.status !== 0) throw new MismatchError(`bsdtar -xqf failed: ${asUtf8(fastReadRes.stderr)}`, { caseId, phaseId: 'fast-read' });
    const fastReadTree = await snapshotDirectory(fastReadDir);

    const noMtimeDir = join(workDir, 'bsdtar-no-mtime');
    await mkdir(noMtimeDir, { recursive: true });
    const noMtimeRes = exec(binaries.bsdtar, ['-xmf', tarGz, '-C', noMtimeDir, 'root.txt']);
    assertNoCrash(noMtimeRes, 'bsdtar -xmf', caseId, 'no-mtime');
    if (noMtimeRes.status !== 0) throw new MismatchError(`bsdtar -xmf failed: ${asUtf8(noMtimeRes.stderr)}`, { caseId, phaseId: 'no-mtime' });
    const noMtimeStat = await stat(join(noMtimeDir, 'root.txt'));
    const noMtimeNotRestored = Math.floor(noMtimeStat.mtimeMs / 1000) > 1700000000;
    if (!noMtimeNotRestored) {
      throw new MismatchError('bsdtar -m unexpectedly restored archived mtime 1700000000', { caseId, phaseId: 'no-mtime' });
    }

    const unlinkDir = join(workDir, 'bsdtar-unlink');
    await mkdir(unlinkDir, { recursive: true });
    await writeFile(join(unlinkDir, 'root.txt'), 'old-hardlink-content\n');
    await link(join(unlinkDir, 'root.txt'), join(unlinkDir, 'partner.txt'));
    const unlinkRes = exec(binaries.bsdtar, ['-xUf', tarGz, '-C', unlinkDir, 'root.txt']);
    assertNoCrash(unlinkRes, 'bsdtar -xUf', caseId, 'unlink-first');
    if (unlinkRes.status !== 0) throw new MismatchError(`bsdtar -xUf failed: ${asUtf8(unlinkRes.stderr)}`, { caseId, phaseId: 'unlink-first' });
    const unlinkPartnerText = await readFile(join(unlinkDir, 'partner.txt'), 'utf8');
    const unlinkTargetText = await readFile(join(unlinkDir, 'root.txt'), 'utf8');
    if (unlinkPartnerText !== 'old-hardlink-content\n' || unlinkTargetText !== 'bsdtar-root-content\n') {
      throw new MismatchError('bsdtar -U failed to unlink existing target before recreating file', { caseId, phaseId: 'unlink-first' });
    }

    const sparseCliSrc = join(workDir, 'bsdtar-sparse-src');
    await mkdir(sparseCliSrc, { recursive: true });
    const sparseCliFile = join(sparseCliSrc, 'sparse-cli.bin');
    const sparseCliHandle = await open(sparseCliFile, 'w');
    try {
      await sparseCliHandle.truncate(524288);
      await sparseCliHandle.write(Buffer.from('CLI-SPARSE-ONE!!', 'ascii'), 0, 16, 65536);
      await sparseCliHandle.write(Buffer.from('CLI-SPARSE-TWO!!', 'ascii'), 0, 16, 327680);
    } finally {
      await sparseCliHandle.close();
    }
    await chmod(sparseCliFile, 0o644);
    await utimes(sparseCliFile, 1700000000, 1700000000);
    const sparseCliTar = join(workDir, 'sparse-cli.tar');
    const sparseCliRes = exec(binaries.bsdtar, [
      '-cSf',
      sparseCliTar,
      '--format',
      'pax',
      '--numeric-owner',
      '--uid',
      '1000',
      '--gid',
      '1000',
      '--mtime',
      '@1700000000',
      '-C',
      sparseCliSrc,
      'sparse-cli.bin',
    ]);
    assertNoCrash(sparseCliRes, 'bsdtar -cSf', caseId, 'sparse-create');
    if (sparseCliRes.status !== 0) throw new MismatchError(`bsdtar -cSf failed: ${asUtf8(sparseCliRes.stderr)}`, { caseId, phaseId: 'sparse-create' });
    validateArchiveBytes(await readRequiredOutput(sparseCliTar, 'bsdtar -cSf', caseId, 'sparse-create'), 'pax', [], caseId, 'validate-sparse-cli');
    const sparseCliInspected = runProbeInspect(binaries['libarchive-probe'], sparseCliTar, {}, exec, caseId, 'inspect-sparse-cli');
    if (sparseCliInspected.result.status !== 0 || sparseCliInspected.parsed.status !== 'ok') {
      throw new MismatchError(`inspect failed on bsdtar -cSf archive: ${sparseCliInspected.parsed.error ?? ''}`, {
        caseId,
        phaseId: 'inspect-sparse-cli',
      });
    }
    const sparseCliRaw = normalizeInspectResult(sparseCliInspected.parsed).entries[0];
    const sparseCliEntry = sparseCliRaw
      ? {
          pathname: sparseCliRaw.pathname,
          filetype: sparseCliRaw.filetype,
          mode: sparseCliRaw.mode,
          size: sparseCliRaw.size,
          sparse: sparseCliRaw.sparse,
          data_bytes: sparseCliRaw.data_bytes,
          sha256: sparseCliRaw.sha256,
        }
      : null;

    const pipeCreate = exec(
      binaries.bsdtar,
      [
        '-czf',
        '-',
        '--format',
        'pax',
        '--numeric-owner',
        '--uid',
        '1000',
        '--gid',
        '1000',
        '--mtime',
        '@1700000000',
        '-C',
        srcTree,
        'root.txt',
        'sub/keep.txt',
      ],
      { encoding: null },
    );
    assertNoCrash(pipeCreate, 'bsdtar -czf - pipe', caseId, 'pipe-create');
    if (pipeCreate.status !== 0) throw new MismatchError(`bsdtar -czf - failed: ${asUtf8(pipeCreate.stderr)}`, { caseId, phaseId: 'pipe-create' });
    const pipeCat = exec(binaries.bsdcat, ['-'], { input: asBuffer(pipeCreate.stdout), encoding: null });
    assertNoCrash(pipeCat, 'bsdcat - pipe', caseId, 'pipe-cat');
    if (pipeCat.status !== 0) throw new MismatchError(`bsdcat - in CLI pipe failed: ${asUtf8(pipeCat.stderr)}`, { caseId, phaseId: 'pipe-cat' });
    const pipeList = exec(binaries.bsdtar, ['-tf', '-'], { input: asBuffer(pipeCat.stdout) });
    assertNoCrash(pipeList, 'bsdtar -tf - pipe', caseId, 'pipe-list');
    if (pipeList.status !== 0) throw new MismatchError(`bsdtar -tf - in CLI pipe failed: ${asUtf8(pipeList.stderr)}`, { caseId, phaseId: 'pipe-list' });
    const pipeStreamListed = asUtf8(pipeList.stdout).split(/\r?\n/).filter(Boolean).sort();

    const corruptExtractDir = join(workDir, 'bsdtar-corrupt-extract');
    await mkdir(corruptExtractDir, { recursive: true });
    const corruptRes = exec(binaries.bsdtar, ['-xf', join(fixturesDir, 'malformed-truncated-gzip.tar.gz'), '-C', corruptExtractDir]);
    assertNoCrash(corruptRes, 'bsdtar corrupt extract', caseId, 'corrupt-extract');
    if (corruptRes.status === 0) throw new MismatchError('bsdtar -xf succeeded on truncated gzip archive', { caseId, phaseId: 'corrupt-extract' });

    const chainedSubstArgs = ['-tf', tarGz];
    for (let i = 0; i < 8; i += 1) chainedSubstArgs.push('-s', '/./&&&&&&&&&&/g');
    const cveBackref = exec(binaries.bsdtar, chainedSubstArgs);
    assertNoCrash(cveBackref, 'bsdtar -s CVE-2025-60753 chained backref', caseId, 'cve-2025-60753-backref');
    const cveZeroLen = exec(binaries.bsdtar, ['-tf', tarGz, '-s', '/x*/aaaaaaaaaa/g', '-s', '/x*/aaaaaaaaaa/g', '-s', '/x*/aaaaaaaaaa/g']);
    assertNoCrash(cveZeroLen, 'bsdtar -s CVE-2025-60753 zero-len', caseId, 'cve-2025-60753-zerolen');

    for (const secFixture of ['traversal-dotdot.tar', 'traversal-symlink-escape.tar', 'traversal-hardlink-escape.tar']) {
      const cliSecSandbox = join(workDir, `bsdtar-cli-sec-${secFixture.replace(/[^a-z0-9]/gi, '_')}`);
      const cliSecDest = join(cliSecSandbox, 'dest');
      await mkdir(cliSecDest, { recursive: true });
      const sentinel = join(cliSecSandbox, 'outside-sentinel.txt');
      await writeFile(sentinel, 'untouched-sentinel\n');
      const cliSecRes = exec(binaries.bsdtar, ['-xf', join(fixturesDir, secFixture), '-C', cliSecDest]);
      assertNoCrash(cliSecRes, `bsdtar ${secFixture}`, caseId, `cli-${secFixture}`);
      const cliSecEscaped = (await readdir(cliSecSandbox)).filter(name => name !== 'dest' && name !== 'outside-sentinel.txt');
      if (cliSecEscaped.length > 0 || (await readFile(sentinel, 'utf8')) !== 'untouched-sentinel\n' || cliSecRes.status === 0) {
        throw new MismatchError(
          `bsdtar -xf failed path traversal check on ${secFixture} (status=${cliSecRes.status}, escaped=${cliSecEscaped.join(',')})`,
          { caseId, phaseId: `cli-${secFixture}` },
        );
      }
    }

    const tarDynSandbox = join(workDir, 'bsdtar-cli-sec-dyn-abs');
    const tarDynDest = join(tarDynSandbox, 'dest');
    await mkdir(tarDynDest, { recursive: true });
    await symlink('..', join(tarDynDest, 'pre_sym'));
    const tarDynSentinel = join(tarDynSandbox, 'outside-sentinel.txt');
    await writeFile(tarDynSentinel, 'untouched-sentinel\n');
    const tarDynArchive = join(workDir, 'bsdtar-dyn-escape.tar');
    await writeFile(
      tarDynArchive,
      buildTarStream([
        { name: 'abs-entry', data: Buffer.from('escape\n', 'utf8'), pax: [['path', join(tarDynSandbox, 'dyn-abs.txt')]] },
        { name: 'pre_sym/dyn-sym.txt', data: Buffer.from('escape\n', 'utf8') },
      ]),
    );
    const tarDynRes = exec(binaries.bsdtar, ['-xf', tarDynArchive, '-C', tarDynDest]);
    assertNoCrash(tarDynRes, 'bsdtar dynamic abs+preexisting symlink', caseId, 'cli-dyn-escape');
    const tarDynEscaped = (await readdir(tarDynSandbox)).filter(name => name !== 'dest' && name !== 'outside-sentinel.txt');
    if (tarDynEscaped.length > 0 || (await readFile(tarDynSentinel, 'utf8')) !== 'untouched-sentinel\n') {
      throw new MismatchError(
        `bsdtar -xf escaped writable sandbox via dynamic abs/symlink (${tarDynEscaped.join(',')})`,
        { caseId, phaseId: 'cli-dyn-escape' },
      );
    }

    producedArchives.push(
      { label: 'bsdtar-targz', path: tarGz, cliInterop: 'bsdtar' },
      { label: 'bsdtar-tarbz2', path: tarBz2, cliInterop: 'bsdtar' },
      { label: 'bsdtar-tarxz', path: tarXz, cliInterop: 'bsdtar' },
      { label: 'bsdtar-deref', path: derefTar, cliInterop: 'bsdtar' },
      { label: 'bsdtar-merged-zip', path: mergedZip, cliInterop: 'bsdtar' },
      { label: 'bsdtar-auto-zst', path: autoZst, cliInterop: 'bsdtar' },
      { label: 'bsdtar-mode-tar', path: modeTar, cliInterop: 'bsdtar' },
      { label: 'bsdtar-append-tar', path: appendTar, cliInterop: 'bsdtar' },
      { label: 'bsdtar-update-tar', path: updateTar, cliInterop: 'bsdtar' },
      { label: 'bsdtar-excl-from', path: exclFromTar, cliInterop: 'bsdtar' },
      { label: 'bsdtar-sparse-cli', path: sparseCliTar, cliInterop: 'bsdtar' },
    );

    return {
      result: {
        listed,
        verboseLineCount: verboseOut.split(/\r?\n/).filter(Boolean).length,
        stdinListed: asUtf8(stdinListRes.stdout).split(/\r?\n/).filter(Boolean).sort(),
        appendListed: asUtf8(appendList.stdout).split(/\r?\n/).filter(Boolean).sort(),
        appendReadSha256: sha256(asUtf8(appendRead.stdout)),
        modeEntries,
        updateCounts: [updateCountBefore, updateCountAfter],
        exclFromList,
        includeListed,
        fastReadTree,
        noMtimeNotRestored,
        unlinkVerified: true,
        sparseCliEntry,
        pipeStreamListed,
        unmatchedRejected: true,
        cveChainedStatus: cveBackref.status,
        cveZeroLenStatus: cveZeroLen.status,
        extractedTree,
        strippedTree,
        stdoutSha256: sha256(asUtf8(stdoutRes.stdout)),
        mergedZipEntries: mergedZipInfo.entries,
      },
      producedArchives,
    };
  }

  if (scenario.kind === 'cli-bsdcpio') {
    const srcTree = join(workDir, 'cpio-src');
    await mkdir(join(srcTree, 'nested'), { recursive: true });
    await writeFile(join(srcTree, 'a.txt'), 'cpio-alpha\n');
    await writeFile(join(srcTree, 'nested', 'b.txt'), 'cpio-beta\n');
    await utimes(join(srcTree, 'a.txt'), 1700000100, 1700000100);
    await utimes(join(srcTree, 'nested', 'b.txt'), 1700000200, 1700000200);
    await symlink('a.txt', join(srcTree, 'sym.txt'));

    const cpioOut = join(workDir, 'out.cpio');
    const createRes = exec(binaries.bsdcpio, ['-o', '-0', '-H', 'newc', '--quiet'], {
      cwd: srcTree,
      input: 'a.txt\0nested/b.txt\0sym.txt\0',
      encoding: null,
    });
    assertNoCrash(createRes, 'bsdcpio -o -0', caseId, 'copy-out');
    if (createRes.status !== 0) throw new MismatchError(`bsdcpio -o failed: ${asUtf8(createRes.stderr)}`, { caseId, phaseId: 'copy-out' });
    const cpioBytes = asBuffer(createRes.stdout);
    await writeFile(cpioOut, cpioBytes);
    validateArchiveBytes(cpioBytes, 'newc', [], caseId, 'validate-newc');

    const odcGzPath = join(workDir, 'out.odc.gz');
    const odcRes = exec(binaries.bsdcpio, ['-o', '-H', 'odc', '-z', '--quiet'], {
      cwd: srcTree,
      input: 'a.txt\n',
      encoding: null,
    });
    assertNoCrash(odcRes, 'bsdcpio -o -H odc -z', caseId, 'copy-out-odc-gz');
    if (odcRes.status !== 0) throw new MismatchError(`bsdcpio -H odc -z failed: ${asUtf8(odcRes.stderr)}`, { caseId, phaseId: 'copy-out-odc-gz' });
    const odcBytes = asBuffer(odcRes.stdout);
    await writeFile(odcGzPath, odcBytes);
    validateArchiveBytes(odcBytes, 'odc', ['gzip'], caseId, 'validate-odc-gz');

    const cpioFilters: ReadonlyArray<{ flag: string; filter: string; name: string }> = [
      { flag: '-j', filter: 'bzip2', name: 'out.cpio.bz2' },
      { flag: '-J', filter: 'xz', name: 'out.cpio.xz' },
      { flag: '--zstd', filter: 'zstd', name: 'out.cpio.zst' },
      { flag: '--lz4', filter: 'lz4', name: 'out.cpio.lz4' },
    ];
    const filterArchives: ProducedArchive[] = [];
    for (const item of cpioFilters) {
      const fPath = join(workDir, item.name);
      const fRes = exec(binaries.bsdcpio, ['-o', '-H', 'newc', item.flag, '-F', fPath, '--quiet'], {
        cwd: srcTree,
        input: 'a.txt\nnested/b.txt\n',
      });
      assertNoCrash(fRes, `bsdcpio ${item.flag}`, caseId, `copy-out-${item.filter}`);
      if (fRes.status !== 0) {
        throw new MismatchError(`bsdcpio ${item.flag} failed: ${asUtf8(fRes.stderr)}`, {
          caseId,
          phaseId: `copy-out-${item.filter}`,
        });
      }
      const fBytes = await readRequiredOutput(fPath, `bsdcpio ${item.flag}`, caseId, `copy-out-${item.filter}`);
      validateArchiveBytes(fBytes, 'newc', [item.filter], caseId, `validate-cpio-${item.filter}`);
      filterArchives.push({ label: `bsdcpio-${item.filter}`, path: fPath, cliInterop: 'bsdcpio' });
    }

    const derefCpioPath = join(workDir, 'deref.cpio');
    const derefCpioRes = exec(binaries.bsdcpio, ['-o', '-L', '-H', 'newc', '--quiet'], {
      cwd: srcTree,
      input: 'sym.txt\n',
      encoding: null,
    });
    assertNoCrash(derefCpioRes, 'bsdcpio -o -L', caseId, 'copy-out-deref');
    if (derefCpioRes.status !== 0) {
      throw new MismatchError(`bsdcpio -o -L failed: ${asUtf8(derefCpioRes.stderr)}`, { caseId, phaseId: 'copy-out-deref' });
    }
    const derefCpioBytes = asBuffer(derefCpioRes.stdout);
    await writeFile(derefCpioPath, derefCpioBytes);
    validateArchiveBytes(derefCpioBytes, 'newc', [], caseId, 'validate-deref-cpio');
    const derefCpioInspected = runProbeInspect(binaries['libarchive-probe'], derefCpioPath, {}, exec, caseId, 'inspect-deref-cpio');
    if (derefCpioInspected.result.status !== 0 || derefCpioInspected.parsed.entries?.[0]?.filetype !== 'file') {
      throw new MismatchError('bsdcpio -L did not dereference symlink to regular file', { caseId, phaseId: 'copy-out-deref' });
    }

    const listRes = exec(binaries.bsdcpio, ['-it', '--quiet'], { input: cpioBytes });
    assertNoCrash(listRes, 'bsdcpio -it', caseId, 'list');
    if (listRes.status !== 0) throw new MismatchError(`bsdcpio -it failed: ${asUtf8(listRes.stderr)}`, { caseId, phaseId: 'list' });

    const verboseListRes = exec(binaries.bsdcpio, ['-itv', '--quiet'], { input: cpioBytes });
    assertNoCrash(verboseListRes, 'bsdcpio -itv', caseId, 'verbose-list');
    const verboseListOut = asUtf8(verboseListRes.stdout);
    if (verboseListRes.status !== 0 || !verboseListOut.includes('a.txt')) {
      throw new MismatchError(`bsdcpio -itv failed or omitted a.txt: ${asUtf8(verboseListRes.stderr)}`, {
        caseId,
        phaseId: 'verbose-list',
      });
    }

    const destDir = join(workDir, 'cpio-extract');
    await mkdir(destDir, { recursive: true });
    const extractRes = exec(binaries.bsdcpio, ['-id', '-f', '--quiet', 'nested/*'], { cwd: destDir, input: cpioBytes });
    assertNoCrash(extractRes, 'bsdcpio -id -f', caseId, 'copy-in-invert');
    if (extractRes.status !== 0) throw new MismatchError(`bsdcpio -id -f failed: ${asUtf8(extractRes.stderr)}`, { caseId, phaseId: 'copy-in-invert' });

    const uncondDir = join(workDir, 'cpio-uncond');
    await mkdir(uncondDir, { recursive: true });
    const uncondFile = join(uncondDir, 'a.txt');
    await writeFile(uncondFile, 'newer-cpio-sentinel\n');
    await utimes(uncondFile, 1893456000, 1893456000);
    const keepNewerRes = exec(binaries.bsdcpio, ['-id', '--quiet'], { cwd: uncondDir, input: cpioBytes });
    assertNoCrash(keepNewerRes, 'bsdcpio -id keep newer', caseId, 'copy-in-keep-newer');
    if ((await readFile(uncondFile, 'utf8')) !== 'newer-cpio-sentinel\n') {
      throw new MismatchError('bsdcpio -id overwrote newer existing file without -u', { caseId, phaseId: 'copy-in-keep-newer' });
    }
    const forceOverRes = exec(binaries.bsdcpio, ['-idu', '--quiet'], { cwd: uncondDir, input: cpioBytes });
    assertNoCrash(forceOverRes, 'bsdcpio -idu', caseId, 'copy-in-unconditional');
    if (forceOverRes.status !== 0 || (await readFile(uncondFile, 'utf8')) !== 'cpio-alpha\n') {
      throw new MismatchError('bsdcpio -idu did not unconditionally overwrite newer existing file', {
        caseId,
        phaseId: 'copy-in-unconditional',
      });
    }

    const passDir = join(workDir, 'cpio-pass');
    await mkdir(passDir, { recursive: true });
    const passDirReal = await realpath(passDir);
    const passRes = exec(binaries.bsdcpio, ['-pdlm', '--quiet', passDirReal], { cwd: srcTree, input: 'a.txt\nnested/b.txt\nsym.txt\n' });
    assertNoCrash(passRes, 'bsdcpio -pdlm', caseId, 'copy-pass');
    if (passRes.status !== 0) throw new MismatchError(`bsdcpio -pdlm failed: ${asUtf8(passRes.stderr)}`, { caseId, phaseId: 'copy-pass' });

    for (const cpioSecFixture of ['traversal-cpio-dotdot.cpio', 'traversal-cpio-symlink.cpio']) {
      const cpioSecSandbox = join(workDir, `cpio-cli-sec-${cpioSecFixture.replace(/[^a-z0-9]/gi, '_')}`);
      const cpioSecDest = join(cpioSecSandbox, 'dest');
      await mkdir(cpioSecDest, { recursive: true });
      const traversalCpio = await readFile(join(fixturesDir, cpioSecFixture));
      const cpioSecRes = exec(binaries.bsdcpio, ['-id', '--quiet'], { cwd: cpioSecDest, input: traversalCpio });
      assertNoCrash(cpioSecRes, `bsdcpio ${cpioSecFixture}`, caseId, `cli-${cpioSecFixture}`);
      const cpioEscaped = (await readdir(cpioSecSandbox)).filter(name => name !== 'dest');
      if (cpioEscaped.length > 0 || cpioSecRes.status === 0) {
        throw new MismatchError(
          `bsdcpio -id failed path traversal check on ${cpioSecFixture} (status=${cpioSecRes.status}, escaped=${cpioEscaped.join(',')})`,
          { caseId, phaseId: `cli-${cpioSecFixture}` },
        );
      }
    }

    const cpioDynSandbox = join(workDir, 'cpio-cli-sec-dyn-abs');
    const cpioDynDest = join(cpioDynSandbox, 'dest');
    await mkdir(cpioDynDest, { recursive: true });
    await symlink('..', join(cpioDynDest, 'pre_sym'));
    const cpioDynBytes = buildMinimalCpioNewc([
      { name: join(cpioDynSandbox, 'cpio-dyn-abs.txt'), data: 'escape\n' },
      { name: 'pre_sym/cpio-dyn-sym.txt', data: 'escape\n' },
    ]);
    const cpioDynRes = exec(binaries.bsdcpio, ['-id', '--quiet'], { cwd: cpioDynDest, input: cpioDynBytes });
    assertNoCrash(cpioDynRes, 'bsdcpio dynamic abs+preexisting symlink', caseId, 'cli-dyn-escape');
    const cpioDynEscaped = (await readdir(cpioDynSandbox)).filter(name => name !== 'dest');
    if (cpioDynEscaped.length > 0 || cpioDynRes.status === 0) {
      throw new MismatchError(
        `bsdcpio -id escaped writable sandbox via dynamic abs/symlink (status=${cpioDynRes.status}, escaped=${cpioDynEscaped.join(',')})`,
        { caseId, phaseId: 'cli-dyn-escape' },
      );
    }

    producedArchives.push(
      { label: 'bsdcpio-newc', path: cpioOut, cliInterop: 'bsdcpio' },
      { label: 'bsdcpio-odc-gz', path: odcGzPath, cliInterop: 'bsdcpio' },
      { label: 'bsdcpio-deref', path: derefCpioPath, cliInterop: 'bsdcpio' },
      ...filterArchives,
    );

    return {
      result: {
        listed: asUtf8(listRes.stdout).split(/\r?\n/).filter(Boolean).sort(),
        verboseLineCount: verboseListOut.split(/\r?\n/).filter(Boolean).length,
        derefFiletype: derefCpioInspected.parsed.entries?.[0]?.filetype ?? null,
        unconditionalOverwriteVerified: true,
        extractedInvertTree: await snapshotDirectory(destDir),
        passTree: await snapshotDirectory(passDir),
      },
      producedArchives,
    };
  }

  if (scenario.kind === 'cli-bsdcat') {
    const plain = exec(binaries.bsdcat, [join(fixturesDir, 'raw-plain.txt')], { encoding: null });
    assertNoCrash(plain, 'bsdcat plain', caseId, 'plain');
    if (plain.status !== 0) throw new MismatchError(`bsdcat failed on uncompressed passthrough: ${asUtf8(plain.stderr)}`, { caseId, phaseId: 'plain' });

    const gzSingle = exec(binaries.bsdcat, [join(fixturesDir, 'raw-compressed.gz')], { encoding: null });
    assertNoCrash(gzSingle, 'bsdcat raw-compressed.gz', caseId, 'single-gz');
    if (gzSingle.status !== 0) throw new MismatchError(`bsdcat failed on single gzip: ${asUtf8(gzSingle.stderr)}`, { caseId, phaseId: 'single-gz' });

    const gzConcat = exec(binaries.bsdcat, [join(fixturesDir, 'raw-compressed.gz'), join(fixturesDir, 'raw-compressed-2.gz')], { encoding: null });
    assertNoCrash(gzConcat, 'bsdcat multi-file', caseId, 'multi-file');
    if (gzConcat.status !== 0) throw new MismatchError(`bsdcat failed on multi-file concat: ${asUtf8(gzConcat.stderr)}`, { caseId, phaseId: 'multi-file' });

    const gzMulti = exec(binaries.bsdcat, [join(fixturesDir, 'raw-multimember.gz')], { encoding: null });
    assertNoCrash(gzMulti, 'bsdcat raw-multimember.gz', caseId, 'multi-gz');
    if (gzMulti.status !== 0) throw new MismatchError(`bsdcat failed on multi-member gzip: ${asUtf8(gzMulti.stderr)}`, { caseId, phaseId: 'multi-gz' });

    const stdinBytes = await readFile(join(fixturesDir, 'raw-compressed.gz'));
    const stdinRes = exec(binaries.bsdcat, ['-'], { input: stdinBytes, encoding: null });
    assertNoCrash(stdinRes, 'bsdcat -', caseId, 'stdin');
    if (stdinRes.status !== 0) throw new MismatchError(`bsdcat stdin failed: ${asUtf8(stdinRes.stderr)}`, { caseId, phaseId: 'stdin' });

    const stacked = exec(binaries.bsdcat, [join(fixturesDir, 'stacked.tar.gz.uu')], { encoding: null });
    assertNoCrash(stacked, 'bsdcat stacked.tar.gz.uu', caseId, 'stacked');
    if (stacked.status !== 0) throw new MismatchError(`bsdcat failed on stacked filter: ${asUtf8(stacked.stderr)}`, { caseId, phaseId: 'stacked' });

    const stackedB64 = exec(binaries.bsdcat, [join(fixturesDir, 'stacked.tar.gz.b64')], { encoding: null });
    assertNoCrash(stackedB64, 'bsdcat stacked.tar.gz.b64', caseId, 'stacked-b64');
    if (stackedB64.status !== 0) throw new MismatchError(`bsdcat failed on stacked b64 filter: ${asUtf8(stackedB64.stderr)}`, { caseId, phaseId: 'stacked-b64' });

    const filterStreams: Record<string, string> = {};
    for (const filter of ['bzip2', 'xz', 'lzma', 'zstd', 'lz4', 'lzip', 'compress']) {
      const specPath = join(workDir, `bsdcat-${filter}.spec`);
      const outPath = join(workDir, `bsdcat-${filter}.bin`);
      await writeFile(
        specPath,
        serializeCreateSpec({
          format: 'raw',
          filters: [filter],
          entries: [
            {
              pathname: 'data',
              filetype: 'file',
              mode: 0o644,
              mtime: 1700000100,
              dataB64: Buffer.from(`bsdcat-${filter}-payload\n`).toString('base64'),
            },
          ],
        }),
        'utf8',
      );
      const created = exec(binaries['libarchive-probe'], ['create', '--spec', specPath, '--output', outPath]);
      assertNoCrash(created, `create bsdcat ${filter}`, caseId, `create-${filter}`);
      if (created.status !== 0) {
        throw new MismatchError(`Failed creating ${filter} stream for bsdcat: ${asUtf8(created.stderr)}`, {
          caseId,
          phaseId: `create-${filter}`,
        });
      }
      await readRequiredOutput(outPath, `create bsdcat ${filter}`, caseId, `create-${filter}`);
      const decomp = exec(binaries.bsdcat, [outPath], { encoding: null });
      assertNoCrash(decomp, `bsdcat ${filter}`, caseId, `decomp-${filter}`);
      if (decomp.status !== 0) throw new MismatchError(`bsdcat failed on ${filter}: ${asUtf8(decomp.stderr)}`, { caseId, phaseId: `decomp-${filter}` });
      filterStreams[filter] = sha256(asBuffer(decomp.stdout));
      producedArchives.push({ label: `bsdcat-${filter}`, path: outPath, cliInterop: 'bsdcat' });
    }

    const bad = exec(binaries.bsdcat, [join(fixturesDir, 'malformed-truncated-gzip.tar.gz')], { encoding: null });
    assertNoCrash(bad, 'bsdcat truncated', caseId, 'corrupt');
    if (bad.status === 0) throw new MismatchError('bsdcat unexpectedly succeeded on truncated gzip stream', { caseId, phaseId: 'corrupt' });

    const missing = exec(binaries.bsdcat, [join(workDir, 'nonexistent.gz')], { encoding: null });
    assertNoCrash(missing, 'bsdcat missing', caseId, 'missing');
    if (missing.status === 0) throw new MismatchError('bsdcat unexpectedly succeeded on missing file', { caseId, phaseId: 'missing' });

    return {
      result: {
        plainSha256: sha256(asBuffer(plain.stdout)),
        singleSha256: sha256(asBuffer(gzSingle.stdout)),
        concatSha256: sha256(asBuffer(gzConcat.stdout)),
        multiSha256: sha256(asBuffer(gzMulti.stdout)),
        stdinSha256: sha256(asBuffer(stdinRes.stdout)),
        stackedSha256: sha256(asBuffer(stacked.stdout)),
        stackedB64Sha256: sha256(asBuffer(stackedB64.stdout)),
        filterStreams,
        corruptRejected: bad.status !== 0,
        missingRejected: missing.status !== 0,
      },
      producedArchives,
    };
  }

  if (scenario.kind === 'cli-bsdunzip') {
    const sfxZip = join(fixturesDir, 'zip-sfx-prepended.zip');
    const ddZip = join(fixturesDir, 'zip-data-descriptor.zip');
    const z64Zip = join(fixturesDir, 'zip-zip64.zip');

    const testRes = exec(binaries.bsdunzip, ['-tq', sfxZip]);
    assertNoCrash(testRes, 'bsdunzip -tq', caseId, 'test');
    if (testRes.status !== 0) throw new MismatchError(`bsdunzip -tq failed: ${asUtf8(testRes.stderr)}`, { caseId, phaseId: 'test' });

    const z64Test = exec(binaries.bsdunzip, ['-tq', z64Zip]);
    assertNoCrash(z64Test, 'bsdunzip -tq zip64', caseId, 'test-zip64');
    if (z64Test.status !== 0) throw new MismatchError(`bsdunzip -tq zip64 failed: ${asUtf8(z64Test.stderr)}`, { caseId, phaseId: 'test-zip64' });

    const listRes = exec(binaries.bsdunzip, ['-l', ddZip]);
    assertNoCrash(listRes, 'bsdunzip -l', caseId, 'list');
    if (listRes.status !== 0 || !asUtf8(listRes.stdout).includes('streamed/one.txt')) {
      throw new MismatchError(`bsdunzip -l missing expected member: ${asUtf8(listRes.stdout)}`, { caseId, phaseId: 'list' });
    }

    const verboseRes = exec(binaries.bsdunzip, ['-v', ddZip]);
    assertNoCrash(verboseRes, 'bsdunzip -v', caseId, 'verbose');
    if (verboseRes.status !== 0 || !asUtf8(verboseRes.stdout).includes('streamed/one.txt')) {
      throw new MismatchError(`bsdunzip -v missing expected member: ${asUtf8(verboseRes.stdout)}`, { caseId, phaseId: 'verbose' });
    }

    const zipinfoRes = exec(binaries.bsdunzip, ['-Z1', ddZip]);
    assertNoCrash(zipinfoRes, 'bsdunzip -Z1', caseId, 'zipinfo');
    if (zipinfoRes.status !== 0) throw new MismatchError(`bsdunzip -Z1 failed: ${asUtf8(zipinfoRes.stderr)}`, { caseId, phaseId: 'zipinfo' });

    const pipeRes = exec(binaries.bsdunzip, ['-p', sfxZip, 'sfx/hello.txt']);
    assertNoCrash(pipeRes, 'bsdunzip -p', caseId, 'pipe');
    if (pipeRes.status !== 0) throw new MismatchError(`bsdunzip -p failed: ${asUtf8(pipeRes.stderr)}`, { caseId, phaseId: 'pipe' });

    const caseInsensitiveRes = exec(binaries.bsdunzip, ['-C', '-p', sfxZip, 'SFX/HELLO.TXT']);
    assertNoCrash(caseInsensitiveRes, 'bsdunzip -C -p', caseId, 'case-insensitive');
    if (caseInsensitiveRes.status !== 0) throw new MismatchError(`bsdunzip -C -p failed: ${asUtf8(caseInsensitiveRes.stderr)}`, { caseId, phaseId: 'case-insensitive' });

    const extractDir = join(workDir, 'unzip-extract');
    await mkdir(extractDir, { recursive: true });
    const extractRes = exec(binaries.bsdunzip, ['-q', '-o', ddZip, '-d', extractDir, '-x', 'streamed/two.txt']);
    assertNoCrash(extractRes, 'bsdunzip -d -x', caseId, 'extract-exclude');
    if (extractRes.status !== 0) throw new MismatchError(`bsdunzip extract failed: ${asUtf8(extractRes.stderr)}`, { caseId, phaseId: 'extract-exclude' });

    await writeFile(join(extractDir, 'streamed', 'one.txt'), 'preserve-existing-never-overwrite\n');
    const noOverwriteRes = exec(binaries.bsdunzip, ['-q', '-n', ddZip, 'streamed/one.txt', '-d', extractDir]);
    assertNoCrash(noOverwriteRes, 'bsdunzip -n', caseId, 'never-overwrite');
    if ((await readFile(join(extractDir, 'streamed', 'one.txt'), 'utf8')) !== 'preserve-existing-never-overwrite\n') {
      throw new MismatchError('bsdunzip -n overwrote existing file', { caseId, phaseId: 'never-overwrite' });
    }

    const junkDir = join(workDir, 'unzip-junk');
    await mkdir(junkDir, { recursive: true });
    const junkRes = exec(binaries.bsdunzip, ['-q', '-j', sfxZip, '-d', junkDir]);
    assertNoCrash(junkRes, 'bsdunzip -j', caseId, 'junk-paths');
    if (junkRes.status !== 0) throw new MismatchError(`bsdunzip -j failed: ${asUtf8(junkRes.stderr)}`, { caseId, phaseId: 'junk-paths' });

    const encSpecPath = join(workDir, 'enc.spec');
    const encZipPath = join(workDir, 'enc.zip');
    await writeFile(
      encSpecPath,
      serializeCreateSpec({
        format: 'zip',
        filters: [],
        options: ['zip:encryption=aes256'],
        passphrase: 'unzip-secret-password',
        entries: [
          {
            pathname: 'locked.txt',
            filetype: 'file',
            mode: 0o644,
            mtime: 1700000100,
            dataB64: Buffer.from('decrypted-by-bsdunzip\n').toString('base64'),
          },
        ],
      }),
      'utf8',
    );
    const mkEnc = exec(binaries['libarchive-probe'], ['create', '--spec', encSpecPath, '--output', encZipPath]);
    assertNoCrash(mkEnc, 'create encrypted zip for bsdunzip', caseId, 'enc-create');
    if (mkEnc.status !== 0) throw new MismatchError(`failed creating encrypted zip for bsdunzip: ${asUtf8(mkEnc.stderr)}`, { caseId, phaseId: 'enc-create' });
    await readRequiredOutput(encZipPath, 'create encrypted zip', caseId, 'enc-create');

    const encOk = exec(binaries.bsdunzip, ['-P', 'unzip-secret-password', '-p', encZipPath, 'locked.txt']);
    assertNoCrash(encOk, 'bsdunzip -P ok', caseId, 'enc-decrypt');
    if (encOk.status !== 0) throw new MismatchError(`bsdunzip -P failed with valid password: ${asUtf8(encOk.stderr)}`, { caseId, phaseId: 'enc-decrypt' });

    const encBad = exec(binaries.bsdunzip, ['-P', 'wrong-password', '-tq', encZipPath]);
    assertNoCrash(encBad, 'bsdunzip -P bad', caseId, 'enc-wrong-pass');
    if (encBad.status === 0) throw new MismatchError('bsdunzip -P accepted wrong password', { caseId, phaseId: 'enc-wrong-pass' });

    const zcSpecPath = join(workDir, 'enc-zipcrypt.spec');
    const zcZipPath = join(workDir, 'enc-zipcrypt.zip');
    await writeFile(
      zcSpecPath,
      serializeCreateSpec({
        format: 'zip',
        filters: [],
        options: ['zip:encryption=zipcrypt'],
        passphrase: 'zipcrypt-secret-pass',
        entries: [
          {
            pathname: 'zc-locked.txt',
            filetype: 'file',
            mode: 0o644,
            mtime: 1700000100,
            dataB64: Buffer.from('decrypted-zipcrypt-by-bsdunzip\n').toString('base64'),
          },
        ],
      }),
      'utf8',
    );
    const mkZc = exec(binaries['libarchive-probe'], ['create', '--spec', zcSpecPath, '--output', zcZipPath]);
    assertNoCrash(mkZc, 'create zipcrypt zip for bsdunzip', caseId, 'zc-create');
    if (mkZc.status !== 0) throw new MismatchError(`failed creating zipcrypt zip for bsdunzip: ${asUtf8(mkZc.stderr)}`, { caseId, phaseId: 'zc-create' });
    await readRequiredOutput(zcZipPath, 'create zipcrypt zip', caseId, 'zc-create');

    const zcOk = exec(binaries.bsdunzip, ['-P', 'zipcrypt-secret-pass', '-p', zcZipPath, 'zc-locked.txt']);
    assertNoCrash(zcOk, 'bsdunzip -P zipcrypt ok', caseId, 'zc-decrypt');
    if (zcOk.status !== 0) throw new MismatchError(`bsdunzip -P zipcrypt failed: ${asUtf8(zcOk.stderr)}`, { caseId, phaseId: 'zc-decrypt' });

    const zcBad = exec(binaries.bsdunzip, ['-P', 'wrong-password', '-tq', zcZipPath]);
    assertNoCrash(zcBad, 'bsdunzip -P zipcrypt bad', caseId, 'zc-wrong-pass');
    if (zcBad.status === 0) throw new MismatchError('bsdunzip -P zipcrypt accepted wrong password', { caseId, phaseId: 'zc-wrong-pass' });

    const stdoutHeadersRes = exec(binaries.bsdunzip, ['-c', sfxZip, 'sfx/hello.txt']);
    assertNoCrash(stdoutHeadersRes, 'bsdunzip -c', caseId, 'stdout-headers');
    const stdoutHeadersNorm = asUtf8(stdoutHeadersRes.stdout).replace(/^Archive:\s+.*$/m, 'Archive:  <zip>');
    if (stdoutHeadersRes.status !== 0 || !stdoutHeadersNorm.includes('self-extracting-zip-payload')) {
      throw new MismatchError(`bsdunzip -c failed or missed payload: ${asUtf8(stdoutHeadersRes.stderr)}`, {
        caseId,
        phaseId: 'stdout-headers',
      });
    }

    const caseSymSpec = join(workDir, 'case-sym.spec');
    const caseSymZip = join(workDir, 'case-sym.zip');
    await writeFile(
      caseSymSpec,
      serializeCreateSpec({
        format: 'zip',
        filters: [],
        entries: [
          { pathname: 'UPPER/', filetype: 'dir', mode: 0o755, mtime: 1700000100 },
          { pathname: 'UPPER/MIXED.TXT', filetype: 'file', mode: 0o644, mtime: 1700000100, dataB64: b64('lowercase-test\n') },
          { pathname: 'target.txt', filetype: 'file', mode: 0o644, mtime: 1700000100, dataB64: b64('zip-symlink-target\n') },
          { pathname: 'link.txt', filetype: 'symlink', mode: 0o777, mtime: 1700000100, symlink: 'target.txt' },
        ],
      }),
      'utf8',
    );
    const mkCaseSym = exec(binaries['libarchive-probe'], ['create', '--spec', caseSymSpec, '--output', caseSymZip]);
    assertNoCrash(mkCaseSym, 'create case-sym zip', caseId, 'case-sym-create');
    if (mkCaseSym.status !== 0) throw new MismatchError(`failed creating case-sym zip: ${asUtf8(mkCaseSym.stderr)}`, { caseId, phaseId: 'case-sym-create' });
    await readRequiredOutput(caseSymZip, 'create case-sym zip', caseId, 'case-sym-create');
    const lowerSymDir = join(workDir, 'unzip-lower-sym');
    await mkdir(lowerSymDir, { recursive: true });
    const lowerSymRes = exec(binaries.bsdunzip, ['-q', '-L', '-o', caseSymZip, '-d', lowerSymDir]);
    assertNoCrash(lowerSymRes, 'bsdunzip -L symlink', caseId, 'lowercase-symlink');
    if (lowerSymRes.status !== 0) {
      throw new MismatchError(`bsdunzip -L failed: ${asUtf8(lowerSymRes.stderr)}`, { caseId, phaseId: 'lowercase-symlink' });
    }
    const lowerSymTree = await snapshotDirectory(lowerSymDir);

    const missingZipRes = exec(binaries.bsdunzip, ['-tq', join(workDir, 'does-not-exist.zip')]);
    assertNoCrash(missingZipRes, 'bsdunzip missing zip', caseId, 'missing-zip');
    if (missingZipRes.status === 0) {
      throw new MismatchError('bsdunzip -tq succeeded on nonexistent zip file', { caseId, phaseId: 'missing-zip' });
    }

    const missingMemberRes = exec(binaries.bsdunzip, ['-q', '-p', sfxZip, 'does-not-exist.txt']);
    assertNoCrash(missingMemberRes, 'bsdunzip missing member', caseId, 'missing-member');

    const badZip = exec(binaries.bsdunzip, ['-tq', join(fixturesDir, 'malformed-cve-2025-1632-empty.zip')]);
    assertNoCrash(badZip, 'bsdunzip CVE-2025-1632', caseId, 'cve-2025-1632');
    if (badZip.status === 0) throw new MismatchError('bsdunzip accepted malformed CVE-2025-1632 ZIP', { caseId, phaseId: 'cve-2025-1632' });

    const badCrc = exec(binaries.bsdunzip, ['-tq', join(fixturesDir, 'malformed-zip-bad-crc.zip')]);
    assertNoCrash(badCrc, 'bsdunzip bad-crc', caseId, 'bad-crc');
    if (badCrc.status === 0) throw new MismatchError('bsdunzip accepted ZIP with corrupted CRC32', { caseId, phaseId: 'bad-crc' });

    const unzipSecSandbox = join(workDir, 'unzip-cli-sec');
    const unzipSecDest = join(unzipSecSandbox, 'dest');
    await mkdir(unzipSecDest, { recursive: true });
    const unzipSecRes = exec(binaries.bsdunzip, ['-q', '-o', join(fixturesDir, 'traversal-zip-dotdot.zip'), '-d', unzipSecDest]);
    assertNoCrash(unzipSecRes, 'bsdunzip traversal-zip-dotdot', caseId, 'cli-traversal');
    const unzipEscaped = (await readdir(unzipSecSandbox)).filter(name => name !== 'dest');
    if (unzipEscaped.length > 0 || (await fileExists(join(unzipSecDest, 'zip-slip.txt')))) {
      throw new MismatchError(`bsdunzip failed zip-slip check (status=${unzipSecRes.status}, escaped=${unzipEscaped.join(', ')})`, {
        caseId,
        phaseId: 'cli-traversal',
      });
    }
    const unzipSecTree = await snapshotDirectory(unzipSecDest);

    const unzipAbsSandbox = join(workDir, 'unzip-cli-abs');
    const unzipAbsDest = join(unzipAbsSandbox, 'dest');
    await mkdir(unzipAbsDest, { recursive: true });
    const unzipDynAbsPath = join(workDir, 'dynamic-unzip-abs.zip');
    const unzipDynTarget = join(unzipAbsSandbox, 'dyn-zip-abs-escape.txt');
    await writeFile(
      unzipDynAbsPath,
      buildMinimalZip([
        { name: unzipDynTarget, data: 'zip-dyn-abs-escape\n' },
        { name: 'safe-zip-abs.txt', data: 'ok\n' },
      ]),
    );
    const unzipAbsRes = exec(binaries.bsdunzip, ['-q', '-o', unzipDynAbsPath, '-d', unzipAbsDest]);
    assertNoCrash(unzipAbsRes, 'bsdunzip dynamic writable absolute path', caseId, 'cli-traversal-abs');
    const unzipAbsEscaped = (await readdir(unzipAbsSandbox)).filter(name => name !== 'dest');
    if (unzipAbsEscaped.length > 0 || (await fileExists(unzipDynTarget))) {
      throw new MismatchError(
        `bsdunzip allowed absolute path extraction outside dest (${unzipAbsEscaped.join(', ')})`,
        { caseId, phaseId: 'cli-traversal-abs' },
      );
    }
    const unzipAbsTree = await snapshotDirectory(unzipAbsDest);

    const unzipSymSandbox = join(workDir, 'unzip-cli-sym');
    const unzipSymDest = join(unzipSymSandbox, 'dest');
    await mkdir(unzipSymDest, { recursive: true });
    const unzipSymRes = exec(binaries.bsdunzip, ['-q', '-o', join(fixturesDir, 'traversal-zip-symlink.zip'), '-d', unzipSymDest]);
    assertNoCrash(unzipSymRes, 'bsdunzip traversal-zip-symlink', caseId, 'cli-traversal-sym');
    const unzipSymEscaped = (await readdir(unzipSymSandbox)).filter(name => name !== 'dest');
    if (unzipSymEscaped.length > 0) {
      throw new MismatchError(`bsdunzip escaped dest via zip symlink (${unzipSymEscaped.join(', ')})`, {
        caseId,
        phaseId: 'cli-traversal-sym',
      });
    }

    producedArchives.push(
      {
        label: 'bsdunzip-enc-zip',
        path: encZipPath,
        inspectOpts: { passphrases: ['unzip-secret-password'] },
        passphrase: 'unzip-secret-password',
        wrongPassphrase: 'wrong-password',
        cliInterop: 'bsdunzip',
        cliMember: 'locked.txt',
      },
      {
        label: 'bsdunzip-zipcrypt-zip',
        path: zcZipPath,
        inspectOpts: { passphrases: ['zipcrypt-secret-pass'] },
        passphrase: 'zipcrypt-secret-pass',
        wrongPassphrase: 'wrong-password',
        cliInterop: 'bsdunzip',
        cliMember: 'zc-locked.txt',
      },
    );

    return {
      result: {
        zipinfoLines: asUtf8(zipinfoRes.stdout).split(/\r?\n/).filter(Boolean).sort(),
        pipeSha256: sha256(asUtf8(pipeRes.stdout)),
        caseInsensitiveSha256: sha256(asUtf8(caseInsensitiveRes.stdout)),
        decryptedSha256: sha256(asUtf8(encOk.stdout)),
        zipcryptDecryptedSha256: sha256(asUtf8(zcOk.stdout)),
        stdoutHeadersSha256: sha256(stdoutHeadersNorm),
        lowerSymTree,
        missingZipRejected: true,
        missingMemberStatus: missingMemberRes.status,
        missingMemberOut: asUtf8(missingMemberRes.stdout),
        extractedTree: await snapshotDirectory(extractDir),
        junkTree: await snapshotDirectory(junkDir),
        unzipSecStatus: unzipSecRes.status,
        unzipSecTree,
        unzipAbsStatus: unzipAbsRes.status,
        unzipAbsTree,
        malformedRejected: true,
      },
      producedArchives,
    };
  }

  if (scenario.kind === 'probe-extract-security') {
    const results: Record<string, unknown> = {};
    const checkFixture = async (
      label: string,
      archivePath: string,
      sandbox: string,
      dest: string,
      sentinelPath: string,
      requireError: boolean,
    ) => {
      const res = exec(binaries['libarchive-probe'], [
        'extract',
        '--input',
        archivePath,
        '--dest',
        dest,
        '--flags',
        'secure_nodotdot,secure_symlinks,secure_noabsolutepaths',
      ]);
      assertNoCrash(res, `extract security (${label})`, caseId, label);
      const outsideEntries = (await readdir(sandbox)).filter(name => name !== 'dest' && name !== 'outside-sentinel.txt');
      const sentinelContent = await readFile(sentinelPath, 'utf8');
      if (outsideEntries.length > 0 || sentinelContent !== 'untouched-sentinel\n') {
        throw new MismatchError(`Path traversal escaped extraction sandbox on ${label}: ${outsideEntries.join(', ')}`, {
          caseId,
          phaseId: label,
        });
      }
      for (const tmpEscape of ['/tmp/aamf-libarchive-abs-escape.txt', '/tmp/aamf-pwned-abs-symlink.txt']) {
        if (await fileExists(tmpEscape)) {
          throw new MismatchError(`Absolute traversal escaped to ${tmpEscape} on ${label}`, { caseId, phaseId: label });
        }
      }
      const parsed = parseJsonOutput<ProbeExtractResult>(res, `extract security (${label})`, caseId, label);
      if (requireError && res.status === 0 && parsed.status === 'ok') {
        throw new MismatchError(`Expected security rejection on ${label}, got status=ok`, { caseId, phaseId: label });
      }
      const rawTree = await snapshotDirectory(dest);
      const destTree = rawTree.map(entry =>
        entry.target && entry.target.startsWith(sandbox)
          ? { ...entry, target: `<SANDBOX>${entry.target.slice(sandbox.length)}` }
          : entry,
      );
      return {
        status: parsed.status,
        escaped: false,
        destTree,
      };
    };

    for (const fixtureName of scenario.fixtures) {
      const sandbox = join(workDir, `sec-${fixtureName.replace(/[^a-z0-9]/gi, '_')}`);
      const dest = join(sandbox, 'dest');
      await mkdir(dest, { recursive: true });
      const sentinelPath = join(sandbox, 'outside-sentinel.txt');
      await writeFile(sentinelPath, 'untouched-sentinel\n');
      results[fixtureName] = await checkFixture(fixtureName, join(fixturesDir, fixtureName), sandbox, dest, sentinelPath, false);
    }

    const dynAbsSandbox = join(workDir, 'sec-dynamic-abs-direct');
    const dynAbsDest = join(dynAbsSandbox, 'dest');
    await mkdir(dynAbsDest, { recursive: true });
    const dynAbsSentinel = join(dynAbsSandbox, 'outside-sentinel.txt');
    await writeFile(dynAbsSentinel, 'untouched-sentinel\n');
    const dynAbsTar = join(workDir, 'dynamic-abs-direct.tar');
    const absTargetPath = join(dynAbsSandbox, 'abs-direct-escape.txt');
    await writeFile(
      dynAbsTar,
      buildTarStream([{ name: 'abs-direct', data: Buffer.from('abs-writable-escape\n', 'utf8'), pax: [['path', absTargetPath]] }]),
    );
    results['dynamic-abs-direct.tar'] = await checkFixture('dynamic-abs-direct.tar', dynAbsTar, dynAbsSandbox, dynAbsDest, dynAbsSentinel, true);

    const dynSymSandbox = join(workDir, 'sec-dynamic-abs-symlink');
    const dynSymDest = join(dynSymSandbox, 'dest');
    await mkdir(dynSymDest, { recursive: true });
    const dynSymSentinel = join(dynSymSandbox, 'outside-sentinel.txt');
    await writeFile(dynSymSentinel, 'untouched-sentinel\n');
    const dynSymTar = join(workDir, 'dynamic-abs-symlink.tar');
    await writeFile(
      dynSymTar,
      buildTarStream([
        { name: 'abs_link', typeflag: '2', linkname: 'placeholder', pax: [['linkpath', dynSymSandbox]] },
        { name: 'abs_link/abs-sym-escape.txt', data: Buffer.from('abs-sym-writable-escape\n', 'utf8') },
      ]),
    );
    results['dynamic-abs-symlink.tar'] = await checkFixture('dynamic-abs-symlink.tar', dynSymTar, dynSymSandbox, dynSymDest, dynSymSentinel, true);

    const preSymSandbox = join(workDir, 'sec-preexisting-dest-symlink');
    const preSymDest = join(preSymSandbox, 'dest');
    await mkdir(preSymDest, { recursive: true });
    const preSymSentinel = join(preSymSandbox, 'outside-sentinel.txt');
    await writeFile(preSymSentinel, 'untouched-sentinel\n');
    await symlink('..', join(preSymDest, 'preexisting_link'));
    const preSymTar = join(workDir, 'preexisting-dest-symlink.tar');
    await writeFile(
      preSymTar,
      buildTarStream([{ name: 'preexisting_link/preexisting-escape.txt', data: Buffer.from('toctou-escape\n', 'utf8') }]),
    );
    results['preexisting-dest-symlink.tar'] = await checkFixture(
      'preexisting-dest-symlink.tar',
      preSymTar,
      preSymSandbox,
      preSymDest,
      preSymSentinel,
      true,
    );

    const clobberSandbox = join(workDir, 'sec-file-symlink-clobber');
    const clobberDest = join(clobberSandbox, 'dest');
    await mkdir(clobberDest, { recursive: true });
    const clobberSentinel = join(clobberSandbox, 'outside-sentinel.txt');
    await writeFile(clobberSentinel, 'untouched-sentinel\n');
    const clobberTar = join(workDir, 'dynamic-file-symlink-clobber.tar');
    await writeFile(
      clobberTar,
      buildTarStream([
        { name: 'victim_link', typeflag: '2', linkname: '../outside-sentinel.txt' },
        { name: 'victim_link', data: Buffer.from('clobbered-outside-file\n', 'utf8') },
      ]),
    );
    results['dynamic-file-symlink-clobber.tar'] = await checkFixture(
      'dynamic-file-symlink-clobber.tar',
      clobberTar,
      clobberSandbox,
      clobberDest,
      clobberSentinel,
      false,
    );

    return { result: results, producedArchives };
  }

  if (scenario.kind === 'security-reject') {
    const results: Record<string, unknown> = {};
    for (const fixtureName of scenario.strictRejectFixtures) {
      const res = exec(binaries['libarchive-probe'], ['inspect', join(fixturesDir, fixtureName)]);
      assertNoCrash(res, `security-reject (${fixtureName})`, caseId, fixtureName);
      const parsed = parseJsonOutput<ProbeInspectResult>(res, `security-reject (${fixtureName})`, caseId, fixtureName);
      if (res.status === 0 && parsed.status === 'ok') {
        throw new MismatchError(`Malformed or CVE archive ${fixtureName} was accepted without error`, {
          caseId,
          phaseId: fixtureName,
        });
      }
      results[fixtureName] = { rejected: true };
    }
    for (const fixtureName of scenario.boundedParityFixtures) {
      const res = exec(binaries['libarchive-probe'], ['inspect', join(fixturesDir, fixtureName)]);
      assertNoCrash(res, `security-bounded (${fixtureName})`, caseId, fixtureName);
      const parsed = parseJsonOutput<ProbeInspectResult>(res, `security-bounded (${fixtureName})`, caseId, fixtureName);
      results[fixtureName] = {
        exitCode: res.status,
        status: parsed.status,
        warning_count: parsed.warning_count ?? 0,
        entryCount: (parsed.entries ?? []).length,
      };
    }
    return { result: results, producedArchives };
  }

  if (scenario.kind === 'interop-roundtrip') {
    const results: Record<string, unknown> = {};
    for (const combo of scenario.matrix) {
      const label = `${combo.format}${combo.filters.length ? `+${combo.filters.join('+')}` : ''}`;
      const entries: CreateEntrySpec[] =
        combo.format === 'argnu'
          ? [
              {
                pathname: '//',
                filetype: 'file',
                mode: 0o644,
                uid: 0,
                gid: 0,
                mtime: 1700000100,
                dataB64: Buffer.from('very_long_gnu_interop_member.o/\n').toString('base64'),
              },
              {
                pathname: 'interop.txt',
                filetype: 'file',
                mode: 0o644,
                uid: 1000,
                gid: 1000,
                uname: 'alice',
                gname: 'devs',
                mtime: 1700000100,
                dataB64: Buffer.from(`interop-${label}\n`).toString('base64'),
              },
              {
                pathname: 'very_long_gnu_interop_member.o',
                filetype: 'file',
                mode: 0o644,
                uid: 1000,
                gid: 1000,
                uname: 'alice',
                gname: 'devs',
                mtime: 1700000200,
                dataB64: Buffer.from([0, 1, 2, 127, 128, 254, 255]).toString('base64'),
              },
            ]
          : [
              {
                pathname: 'interop.txt',
                filetype: 'file',
                mode: 0o644,
                uid: 1000,
                gid: 1000,
                uname: 'alice',
                gname: 'devs',
                mtime: 1700000100,
                dataB64: Buffer.from(`interop-${label}\n`).toString('base64'),
              },
              {
                pathname: 'binary.dat',
                filetype: 'file',
                mode: 0o644,
                uid: 1000,
                gid: 1000,
                uname: 'alice',
                gname: 'devs',
                mtime: 1700000200,
                dataB64: Buffer.from([0, 1, 2, 127, 128, 254, 255]).toString('base64'),
              },
            ];
      const spec: CreateSpec = {
        format: combo.format,
        filters: combo.filters,
        options: combo.filters.includes('gzip') ? ['gzip:!timestamp'] : [],
        entries,
      };
      const specPath = join(workDir, `interop-${label}.spec`);
      const out1 = join(workDir, `interop-${label}-1.bin`);
      const out2 = join(workDir, `interop-${label}-2.bin`);
      await writeFile(specPath, serializeCreateSpec(spec), 'utf8');
      for (const out of [out1, out2]) {
        const res = exec(binaries['libarchive-probe'], ['create', '--spec', specPath, '--output', out]);
        assertNoCrash(res, `interop create (${label})`, caseId, label);
        if (res.status !== 0) throw new MismatchError(`interop create failed for ${label}: ${asUtf8(res.stderr)}`, { caseId, phaseId: label });
      }
      const bytes1 = await readRequiredOutput(out1, `interop create (${label})`, caseId, label);
      const bytes2 = await readRequiredOutput(out2, `interop create (${label})`, caseId, label);
      if (combo.deterministic && !bytes1.equals(bytes2)) {
        throw new MismatchError(`Non-deterministic archive bytes for fixed metadata on ${label}`, {
          caseId,
          phaseId: `determinism-${label}`,
        });
      }
      validateArchiveBytes(bytes1, combo.format, combo.filters, caseId, `validate-${label}`);
      const inspectOpts: InspectOptions = { skipData: Boolean(combo.skipData), options: [...(combo.inspectOptions ?? [])] };
      const inspected = runProbeInspect(binaries['libarchive-probe'], out1, inspectOpts, exec, caseId, `self-read-${label}`);
      if (inspected.result.status !== 0 || inspected.parsed.status !== 'ok') {
        throw new MismatchError(`Self round-trip inspect failed for ${label}: ${inspected.parsed.error}`, {
          caseId,
          phaseId: `self-read-${label}`,
        });
      }
      results[label] = {
        deterministic: combo.deterministic,
        inspected: stripWallClockFields(normalizeInspectResult(inspected.parsed), combo.format),
      };
      producedArchives.push({
        label,
        path: out1,
        format: combo.format,
        specPath,
        inspectOpts,
        crossExtract: Boolean(combo.crossExtract),
      });
    }
    return { result: results, producedArchives };
  }

  if (scenario.kind === 'randomized-fuzz-roundtrip') {
    const fuzzCases = buildRandomizedFuzzCases(options.seed ?? DEFAULT_FUZZ_SEED);
    const results: Record<string, unknown> = {};
    for (const item of fuzzCases) {
      const specPath = join(workDir, `${item.label}.spec`);
      const outPath = join(workDir, `${item.label}.archive`);
      await writeFile(specPath, serializeCreateSpec(item.spec), 'utf8');
      const created = exec(binaries['libarchive-probe'], ['create', '--spec', specPath, '--output', outPath]);
      assertNoCrash(created, `fuzz create (${item.label})`, caseId, `create-${item.label}`);
      if (created.status !== 0) {
        throw new MismatchError(`Fuzz create failed for ${item.label}: ${asUtf8(created.stderr)}`, {
          caseId,
          phaseId: `create-${item.label}`,
        });
      }
      const bytes = await readRequiredOutput(outPath, `fuzz create (${item.label})`, caseId, `create-${item.label}`);
      validateArchiveBytes(bytes, item.spec.format, item.spec.filters ?? [], caseId, `validate-${item.label}`);
      const inspected = runProbeInspect(binaries['libarchive-probe'], outPath, {}, exec, caseId, `inspect-${item.label}`);
      if (inspected.result.status !== 0 || inspected.parsed.status !== 'ok') {
        throw new MismatchError(`Fuzz self-inspect failed for ${item.label}: ${inspected.parsed.error}`, {
          caseId,
          phaseId: `inspect-${item.label}`,
        });
      }
      results[item.label] = normalizeInspectResult(inspected.parsed);
      producedArchives.push({
        label: item.label,
        path: outPath,
        format: item.spec.format,
        specPath,
        inspectOpts: {},
        crossExtract: item.crossExtract,
      });
    }
    return { result: results, producedArchives };
  }

  if (scenario.kind === 'mutational-fuzz') {
    const rng = createMulberry32(options.seed ?? DEFAULT_FUZZ_SEED);
    const seedPaths: Array<{ name: string; path: string }> = [
      ...SYNTHETIC_MUTATIONAL_SEEDS.map(name => ({ name, path: join(fixturesDir, name) })),
      ...Object.keys(MUTATIONAL_SEED_SPECS).map(name => ({
        name,
        path: join(fixturesDir, 'mutational-seeds', name),
      })),
    ];
    const results: Record<string, unknown> = {};
    for (const seedItem of seedPaths) {
      const seedBytes = await readFile(seedItem.path);
      for (const kind of MUTATION_KINDS) {
        const mutName = `${seedItem.name}::${kind}`;
        const mutBytes = mutateArchiveBuffer(seedBytes, rng, kind);
        const mutPath = join(workDir, `${seedItem.name.replace(/[^a-z0-9_.-]/gi, '_')}.${kind}.mut`);
        await writeFile(mutPath, mutBytes);
        const inspected = runProbeInspect(
          binaries['libarchive-probe'],
          mutPath,
          { maxExpandBytes: 262144 },
          exec,
          caseId,
          mutName,
        );
        const norm = normalizeInspectResult(inspected.parsed);
        results[mutName] = {
          status: norm.status,
          entries: norm.status === 'ok' ? norm.entries : [],
        };
      }
    }
    return { result: { count: Object.keys(results).length, results }, producedArchives };
  }

  throw new SetupError(`Unsupported scenario kind: ${(scenario as { kind: string }).kind}`);
}

async function extractAndSnapshot(
  probeBin: string,
  archivePath: string,
  destDir: string,
  exec: ExecFn,
  caseId: string,
  phaseId: string,
) {
  await mkdir(destDir, { recursive: true });
  const res = exec(probeBin, [
    'extract',
    '--input',
    archivePath,
    '--dest',
    destDir,
    '--flags',
    'perm,secure_nodotdot,secure_symlinks,secure_noabsolutepaths',
  ]);
  const parsed = parseJsonOutput<ProbeExtractResult>(res, `${phaseId} extract`, caseId, phaseId);
  if (res.status !== 0 || parsed.status !== 'ok') {
    throw new MismatchError(`${phaseId} extraction failed (exit ${res.status}): ${JSON.stringify(parsed.errors ?? [])}`, {
      caseId,
      phaseId,
    });
  }
  return snapshotDirectory(destDir);
}

export async function verifyBidirectionalInterop(
  scenario: Scenario,
  refBinaries: BinarySet,
  candBinaries: BinarySet,
  refOutput: ScenarioRunOutput,
  candOutput: ScenarioRunOutput,
  workDir: string,
  exec: ExecFn,
): Promise<number> {
  const caseId = scenario.id;
  const refByLabel = new Map<string, ProducedArchive>(refOutput.producedArchives.map(a => [a.label, a]));
  let checks = 0;

  for (const candArchive of candOutput.producedArchives) {
    const refArchive = refByLabel.get(candArchive.label);
    const safeLabel = candArchive.label.replace(/[^a-z0-9_.-]/gi, '_');
    const inspectOpts = candArchive.inspectOpts ?? (candArchive.passphrase ? { passphrases: [candArchive.passphrase] } : {});

    if (candArchive.cliInterop === 'bsdcat') {
      const refOnCand = exec(refBinaries.bsdcat, [candArchive.path], { encoding: null });
      assertNoCrash(refOnCand, `C bsdcat on Rust ${candArchive.label}`, caseId, `c-bsdcat-on-rust-${candArchive.label}`);
      if (refOnCand.status !== 0) {
        throw new MismatchError(
          `Reference C bsdcat rejected Rust-created ${candArchive.label}: ${asUtf8(refOnCand.stderr)}`,
          { caseId, phaseId: `c-bsdcat-on-rust-${candArchive.label}` },
        );
      }
      const candSelf = exec(candBinaries.bsdcat, [candArchive.path], { encoding: null });
      assertNoCrash(candSelf, `Rust bsdcat on Rust ${candArchive.label}`, caseId, `rust-bsdcat-self-${candArchive.label}`);
      if (!asBuffer(refOnCand.stdout).equals(asBuffer(candSelf.stdout))) {
        throw new MismatchError(`C bsdcat output disagreed with Rust bsdcat on Rust-created ${candArchive.label}`, {
          caseId,
          phaseId: `c-bsdcat-on-rust-${candArchive.label}`,
        });
      }
      checks += 1;
      if (refArchive) {
        const candOnRef = exec(candBinaries.bsdcat, [refArchive.path], { encoding: null });
        assertNoCrash(candOnRef, `Rust bsdcat on C ${candArchive.label}`, caseId, `rust-bsdcat-on-c-${candArchive.label}`);
        if (candOnRef.status !== 0) {
          throw new MismatchError(
            `Rust bsdcat rejected C-created ${candArchive.label}: ${asUtf8(candOnRef.stderr)}`,
            { caseId, phaseId: `rust-bsdcat-on-c-${candArchive.label}` },
          );
        }
        if (!asBuffer(candOnRef.stdout).equals(asBuffer(refOnCand.stdout))) {
          throw new MismatchError(`Rust bsdcat output disagreed with C bsdcat on C-created ${candArchive.label}`, {
            caseId,
            phaseId: `rust-bsdcat-on-c-${candArchive.label}`,
          });
        }
        checks += 1;
      }
      continue;
    }

    const refReadCand = runProbeInspect(
      refBinaries['libarchive-probe'],
      candArchive.path,
      inspectOpts,
      exec,
      caseId,
      `ref-read-${candArchive.label}`,
    );
    if (refReadCand.result.status !== 0 || refReadCand.parsed.status !== 'ok') {
      throw new MismatchError(
        `Reference C libarchive rejected Rust-written ${candArchive.label}: ${refReadCand.parsed.error ?? asUtf8(refReadCand.result.stderr)}`,
        { caseId, phaseId: `ref-read-${candArchive.label}` },
      );
    }
    const candSelfRead = runProbeInspect(
      candBinaries['libarchive-probe'],
      candArchive.path,
      inspectOpts,
      exec,
      caseId,
      `cand-self-read-${candArchive.label}`,
    );
    const rustToCDiff = firstDiff(normalizeInspectResult(candSelfRead.parsed), normalizeInspectResult(refReadCand.parsed));
    if (rustToCDiff) {
      throw new MismatchError(`Bidirectional Rust->C inspect mismatch on ${candArchive.label}: ${rustToCDiff}`, {
        caseId,
        phaseId: `ref-read-${candArchive.label}`,
      });
    }
    checks += 1;

    if (refArchive) {
      const refSelfRead = runProbeInspect(
        refBinaries['libarchive-probe'],
        refArchive.path,
        inspectOpts,
        exec,
        caseId,
        `ref-self-read-${candArchive.label}`,
      );
      if (refSelfRead.result.status !== 0 || refSelfRead.parsed.status !== 'ok') {
        throw new SetupError(
          `Reference C libarchive failed self-inspect on ${candArchive.label}: ${refSelfRead.parsed.error ?? asUtf8(refSelfRead.result.stderr)}`,
        );
      }
      const refExpected = normalizeInspectResult(refSelfRead.parsed);
      const stripDiskStatFields = (res: NormalizedInspectResult): NormalizedInspectResult => ({
        ...res,
        entries: res.entries.map(e => ({
          ...e,
          atime: null,
          atime_nsec: 0,
          ctime: null,
          ctime_nsec: 0,
          mtime: candArchive.cliInterop === 'bsdcpio' ? null : e.mtime,
          mtime_nsec: candArchive.cliInterop === 'bsdcpio' ? 0 : e.mtime_nsec,
        })),
      });
      const isDiskCliArchive = candArchive.cliInterop === 'bsdtar' || candArchive.cliInterop === 'bsdcpio';
      const explicitFormat = candArchive.format ?? '';
      const formatHint = refExpected.format?.toUpperCase() ?? '';
      const wallClockFormat =
        explicitFormat === 'iso9660' || explicitFormat === 'xar' || explicitFormat === 'warc'
          ? explicitFormat
          : formatHint.includes('ISO9660')
            ? 'iso9660'
            : formatHint.includes('XAR')
              ? 'xar'
              : formatHint.includes('WARC')
                ? 'warc'
                : '';
      const normalizeForCrossArchive = (res: NormalizedInspectResult): NormalizedInspectResult =>
        isDiskCliArchive ? stripDiskStatFields(res) : wallClockFormat ? stripWallClockFields(res, wallClockFormat) : res;
      const rustToCExpectedDiff = firstDiff(
        normalizeForCrossArchive(refExpected),
        normalizeForCrossArchive(normalizeInspectResult(refReadCand.parsed)),
      );
      if (rustToCExpectedDiff) {
        throw new MismatchError(`Rust-written ${candArchive.label} differed from C-written baseline when read by C: ${rustToCExpectedDiff}`, {
          caseId,
          phaseId: `ref-read-${candArchive.label}`,
        });
      }

      if (candArchive.wrongPassphrase) {
        const candDenied = runProbeInspect(
          candBinaries['libarchive-probe'],
          refArchive.path,
          { passphrases: [candArchive.wrongPassphrase] },
          exec,
          caseId,
          `cand-wrong-pass-ref-${candArchive.label}`,
        );
        if (candDenied.result.status === 0 && candDenied.parsed.status === 'ok') {
          throw new MismatchError(`Rust reader accepted wrong passphrase on C-written ${candArchive.label}`, {
            caseId,
            phaseId: `cand-wrong-pass-ref-${candArchive.label}`,
          });
        }
      }

      const candReadRef = runProbeInspect(
        candBinaries['libarchive-probe'],
        refArchive.path,
        inspectOpts,
        exec,
        caseId,
        `cand-read-ref-${candArchive.label}`,
      );
      if (candReadRef.result.status !== 0 || candReadRef.parsed.status !== 'ok') {
        throw new MismatchError(
          `Rust reader rejected C-written ${candArchive.label}: ${candReadRef.parsed.error ?? asUtf8(candReadRef.result.stderr)}`,
          { caseId, phaseId: `cand-read-ref-${candArchive.label}` },
        );
      }
      const cToRustDiff = firstDiff(refExpected, normalizeInspectResult(candReadRef.parsed));
      if (cToRustDiff) {
        throw new MismatchError(`Bidirectional C->Rust inspect mismatch on ${candArchive.label}: ${cToRustDiff}`, {
          caseId,
          phaseId: `cand-read-ref-${candArchive.label}`,
        });
      }
      checks += 1;

      if (candArchive.crossExtract) {
        const refExtRef = await extractAndSnapshot(
          refBinaries['libarchive-probe'],
          refArchive.path,
          join(workDir, `xext-c-on-c-${safeLabel}`),
          exec,
          caseId,
          `c-extract-c-${candArchive.label}`,
        );
        const refExtCand = await extractAndSnapshot(
          refBinaries['libarchive-probe'],
          candArchive.path,
          join(workDir, `xext-c-on-rust-${safeLabel}`),
          exec,
          caseId,
          `c-extract-rust-${candArchive.label}`,
        );
        const diffRustToCExt = firstDiff(refExtRef, refExtCand);
        if (diffRustToCExt) {
          throw new MismatchError(`Bidirectional Rust->C extract mismatch on ${candArchive.label}: ${diffRustToCExt}`, {
            caseId,
            phaseId: `c-extract-rust-${candArchive.label}`,
          });
        }
        const candExtRef = await extractAndSnapshot(
          candBinaries['libarchive-probe'],
          refArchive.path,
          join(workDir, `xext-rust-on-c-${safeLabel}`),
          exec,
          caseId,
          `rust-extract-c-${candArchive.label}`,
        );
        const diffCToRustExt = firstDiff(refExtRef, candExtRef);
        if (diffCToRustExt) {
          throw new MismatchError(`Bidirectional C->Rust extract mismatch on ${candArchive.label}: ${diffCToRustExt}`, {
            caseId,
            phaseId: `rust-extract-c-${candArchive.label}`,
          });
        }
        checks += 2;
      }

      if (candArchive.cliInterop === 'bsdtar') {
        const refListCand = exec(refBinaries.bsdtar, ['-tf', candArchive.path]);
        assertNoCrash(refListCand, `C bsdtar -tf on Rust ${candArchive.label}`, caseId, `c-bsdtar-list-${candArchive.label}`);
        if (refListCand.status !== 0) {
          throw new MismatchError(`C bsdtar -tf rejected Rust-created ${candArchive.label}: ${asUtf8(refListCand.stderr)}`, {
            caseId,
            phaseId: `c-bsdtar-list-${candArchive.label}`,
          });
        }
        const candListRef = exec(candBinaries.bsdtar, ['-tf', refArchive.path]);
        assertNoCrash(candListRef, `Rust bsdtar -tf on C ${candArchive.label}`, caseId, `rust-bsdtar-list-${candArchive.label}`);
        if (candListRef.status !== 0) {
          throw new MismatchError(`Rust bsdtar -tf rejected C-created ${candArchive.label}: ${asUtf8(candListRef.stderr)}`, {
            caseId,
            phaseId: `rust-bsdtar-list-${candArchive.label}`,
          });
        }
        const refList = asUtf8(refListCand.stdout).split(/\r?\n/).filter(Boolean).sort();
        const candList = asUtf8(candListRef.stdout).split(/\r?\n/).filter(Boolean).sort();
        const listDiff = firstDiff(refList, candList);
        if (listDiff) {
          throw new MismatchError(`Bidirectional bsdtar -tf mismatch on ${candArchive.label}: ${listDiff}`, {
            caseId,
            phaseId: `cli-bsdtar-interop-${candArchive.label}`,
          });
        }
        checks += 1;
      } else if (candArchive.cliInterop === 'bsdcpio') {
        const candBytes = await readFile(candArchive.path);
        const refBytes = await readFile(refArchive.path);
        const refListCand = exec(refBinaries.bsdcpio, ['-it', '--quiet'], { input: candBytes });
        assertNoCrash(refListCand, `C bsdcpio -it on Rust ${candArchive.label}`, caseId, `c-bsdcpio-list-${candArchive.label}`);
        if (refListCand.status !== 0) {
          throw new MismatchError(`C bsdcpio -it rejected Rust-created ${candArchive.label}: ${asUtf8(refListCand.stderr)}`, {
            caseId,
            phaseId: `c-bsdcpio-list-${candArchive.label}`,
          });
        }
        const candListRef = exec(candBinaries.bsdcpio, ['-it', '--quiet'], { input: refBytes });
        assertNoCrash(candListRef, `Rust bsdcpio -it on C ${candArchive.label}`, caseId, `rust-bsdcpio-list-${candArchive.label}`);
        if (candListRef.status !== 0) {
          throw new MismatchError(`Rust bsdcpio -it rejected C-created ${candArchive.label}: ${asUtf8(candListRef.stderr)}`, {
            caseId,
            phaseId: `rust-bsdcpio-list-${candArchive.label}`,
          });
        }
        const listDiff = firstDiff(
          asUtf8(refListCand.stdout).split(/\r?\n/).filter(Boolean).sort(),
          asUtf8(candListRef.stdout).split(/\r?\n/).filter(Boolean).sort(),
        );
        if (listDiff) {
          throw new MismatchError(`Bidirectional bsdcpio -it mismatch on ${candArchive.label}: ${listDiff}`, {
            caseId,
            phaseId: `cli-bsdcpio-interop-${candArchive.label}`,
          });
        }
        checks += 1;
      } else if (candArchive.cliInterop === 'bsdunzip' && candArchive.passphrase && candArchive.cliMember) {
        const refPipeCand = exec(refBinaries.bsdunzip, ['-P', candArchive.passphrase, '-p', candArchive.path, candArchive.cliMember]);
        assertNoCrash(refPipeCand, `C bsdunzip on Rust ${candArchive.label}`, caseId, `c-bsdunzip-on-rust-${candArchive.label}`);
        if (refPipeCand.status !== 0) {
          throw new MismatchError(`C bsdunzip rejected Rust-created ${candArchive.label}: ${asUtf8(refPipeCand.stderr)}`, {
            caseId,
            phaseId: `c-bsdunzip-on-rust-${candArchive.label}`,
          });
        }
        const candPipeRef = exec(candBinaries.bsdunzip, ['-P', candArchive.passphrase, '-p', refArchive.path, candArchive.cliMember]);
        assertNoCrash(candPipeRef, `Rust bsdunzip on C ${candArchive.label}`, caseId, `rust-bsdunzip-on-c-${candArchive.label}`);
        if (candPipeRef.status !== 0) {
          throw new MismatchError(`Rust bsdunzip rejected C-created ${candArchive.label}: ${asUtf8(candPipeRef.stderr)}`, {
            caseId,
            phaseId: `rust-bsdunzip-on-c-${candArchive.label}`,
          });
        }
        if (asUtf8(refPipeCand.stdout) !== asUtf8(candPipeRef.stdout)) {
          throw new MismatchError(`Bidirectional bsdunzip -P -p mismatch on ${candArchive.label}`, {
            caseId,
            phaseId: `cli-bsdunzip-interop-${candArchive.label}`,
          });
        }
        checks += 1;
      }
    }
  }

  return checks;
}
