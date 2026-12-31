import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import { addAbortSignal } from 'node:stream';
import { resolveExecutable } from '@jafreck/lore';
import { z } from 'zod';
import { DEFAULT_IO_CONCURRENCY, runBounded, traverseBounded } from '../concurrency.ts';
import { absolute, type Spec } from '../config.ts';
import { canonical, isGlobPath, path } from '../contracts.ts';
import {
  createFileReadStream,
  ensureDir,
  ensureDirectories,
  lstatIfPresent,
  lstatPath,
  openExclusiveWrite,
  promoteDir,
  readBytesFile,
  readDirectory,
  readdirIfPresent,
  realpathIfPresent,
  realpathPath,
  removeTree,
  statPath,
  writeFileExclusive,
} from '../fs.ts';
import { sourceAdapters } from '../languages/index.ts';
import { preservesPosixMode } from '../platform.ts';
import { deliverables } from './assets.ts';
import { indexerConfiguration } from './indexers.ts';
import { IGNORED_MIRROR_ENTRIES, matchesExcludedDir, nativeDatabase } from './project.ts';

export interface SourceBinding {
  readonly fingerprint: string;
  readonly manifest: string;
}

export class SourceIdentityChangedError extends Error {
  constructor() {
    super('Source identity changed');
    this.name = 'SourceIdentityChangedError';
  }
}

export interface ExpectedSnapshot {
  readonly inputs: ReadonlyMap<string, string>;
  readonly lines: ReadonlyMap<string, number>;
  readonly executable: ReadonlySet<string>;
}

export interface BoundFile {
  readonly bytes: Buffer;
  readonly executable: boolean;
}

export interface CapturedSnapshot {
  readonly lines: Map<string, number>;
  readonly digests: Map<string, string>;
  readonly executable: string[];
}

interface RegularFileInfo {
  readonly input: string;
  readonly size: number;
  readonly executable: boolean;
}

const STREAM_HASH_THRESHOLD_BYTES = 1_048_576;
const SNAPSHOTS_DIR = 'snapshots';
const SNAPSHOT_FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

const ignoredSourceDirs = new Set([
  ...IGNORED_MIRROR_ENTRIES,
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.mypy_cache',
  '.pytest_cache',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
]);

const manifestSchema = z.strictObject({
  files: z.array(z.string()),
  inputs: z.record(z.string(), z.string()),
  lines: z.record(z.string(), z.int().nonnegative()),
  executable: z.array(z.string()),
  structure: z.string(),
});

export type ManifestData = z.infer<typeof manifestSchema>;

export interface ParsedBinding extends ExpectedSnapshot {
  readonly data: ManifestData;
  readonly inputs: Map<string, string>;
  readonly lines: Map<string, number>;
  readonly executable: Set<string>;
}

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function regular(root: string, file: string): Promise<RegularFileInfo> {
  const input = join(root, path.parse(file));
  const metadata = await statPath(input);
  if (!metadata.isFile() || await realpathPath(input) !== input) {
    throw new Error(`Expected a regular, non-symlink source file: ${file}`);
  }
  return {
    input,
    size: metadata.size,
    executable: preservesPosixMode() && Boolean(metadata.mode & 0o111),
  };
}

function createRegularVerifier(rootDir: string) {
  const verifiedDirs = new Map<string, Promise<boolean>>();

  function verifyCanonicalDir(dir: string): Promise<boolean> {
    if (dir === rootDir) return Promise.resolve(true);
    let check = verifiedDirs.get(dir);
    if (!check) {
      check = realpathPath(dir).then(resolved => resolved === dir);
      verifiedDirs.set(dir, check);
    }
    return check;
  }

  return {
    async verifyWalked(file: string): Promise<RegularFileInfo> {
      const input = join(rootDir, path.parse(file));
      const parent = dirname(input);
      const [parentCanonical, metadata] = await Promise.all([verifyCanonicalDir(parent), lstatPath(input)]);
      if (!parentCanonical || metadata.isSymbolicLink() || !metadata.isFile()) {
        throw new Error(`Expected a regular, non-symlink source file: ${file}`);
      }
      return {
        input,
        size: metadata.size,
        executable: preservesPosixMode() && Boolean(metadata.mode & 0o111),
      };
    },
    verifyExplicit(file: string): Promise<RegularFileInfo> {
      return regular(rootDir, file);
    },
  };
}

function countNewlines(bytes: Buffer): number {
  let count = 0;
  let index = bytes.indexOf(0x0a);
  while (index !== -1) {
    count += 1;
    index = bytes.indexOf(0x0a, index + 1);
  }
  return count;
}

function validateAndCountLines(bytes: Buffer, label: string): number {
  if (!isUtf8(bytes)) {
    throw new TypeError(`Invalid UTF-8 source file: ${label}`);
  }
  return bytes.length === 0
    ? 0
    : countNewlines(bytes) + (bytes[bytes.length - 1] === 0x0a ? 0 : 1);
}

async function streamCaptureFile(
  src: string,
  dest: string,
  mode: number,
  countLines: boolean,
  signal: AbortSignal,
): Promise<{ readonly digest: string; readonly lines?: number }> {
  const hash = createHash('sha256');
  const decoder = countLines ? new TextDecoder('utf-8', { fatal: true }) : null;
  let totalBytes = 0;
  let newlineCount = 0;
  let endsWithNewline = false;
  const handle = await openExclusiveWrite(dest, mode);
  try {
    const stream = addAbortSignal(signal, createFileReadStream(src));
    for await (const rawChunk of stream) {
      signal.throwIfAborted();
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      hash.update(chunk);
      if (decoder && chunk.length > 0) {
        decoder.decode(chunk, { stream: true });
        totalBytes += chunk.length;
        newlineCount += countNewlines(chunk);
        endsWithNewline = chunk[chunk.length - 1] === 0x0a;
      }
      await handle.writeFile(chunk, { signal });
    }
  } finally {
    await handle.close();
  }
  if (decoder) decoder.decode();
  return {
    digest: hash.digest('hex'),
    ...(countLines ? { lines: totalBytes === 0 ? 0 : newlineCount + (endsWithNewline ? 0 : 1) } : {}),
  };
}

async function captureFile(params: {
  readonly src: string;
  readonly dest: string;
  readonly file: string;
  readonly size: number;
  readonly mode: number;
  readonly countLines: boolean;
  readonly expectedDigest?: string;
  readonly signal: AbortSignal;
}): Promise<{ readonly digest: string; readonly lines?: number }> {
  const { src, dest, file, size, mode, countLines, expectedDigest, signal } = params;
  signal.throwIfAborted();
  if (size <= STREAM_HASH_THRESHOLD_BYTES) {
    const bytes = await readBytesFile(src, { signal });
    const digest = sha256(bytes);
    if (expectedDigest !== undefined && digest !== expectedDigest) {
      throw new SourceIdentityChangedError();
    }
    const lineCount = countLines ? validateAndCountLines(bytes, file) : undefined;
    await writeFileExclusive(dest, bytes, { mode, signal });
    return { digest, ...(lineCount !== undefined ? { lines: lineCount } : {}) };
  }
  const inspected = await streamCaptureFile(src, dest, mode, countLines, signal);
  if (expectedDigest !== undefined && inspected.digest !== expectedDigest) {
    throw new SourceIdentityChangedError();
  }
  return inspected;
}

async function walkRepository(params: {
  readonly rootDir: string;
  readonly includeGlobs: readonly string[];
  readonly codeExcludeGlobs: readonly string[];
  readonly nestedSkips: readonly string[];
  readonly extToLang: ReadonlyMap<string, string>;
  readonly literalAssetSet: ReadonlySet<string>;
  readonly globAssets: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<{
  readonly codeEntries: Array<{ readonly file: string; readonly language: string }>;
  readonly globAssetFiles: string[];
}> {
  const {
    rootDir,
    includeGlobs,
    codeExcludeGlobs,
    nestedSkips,
    extToLang,
    literalAssetSet,
    globAssets,
    signal,
  } = params;
  const codeEntries: Array<{ readonly file: string; readonly language: string }> = [];
  const matchedGlobAssets = new Set<string>();
  const matchedPatterns = new Set<string>();
  const hasGlobAssets = globAssets.length > 0;

  await traverseBounded(
    [{ dir: '', codeExcluded: false }],
    DEFAULT_IO_CONCURRENCY,
    async ({ dir, codeExcluded }, enqueue, laneSignal) => {
      laneSignal.throwIfAborted();
      const entries = await readDirectory(join(rootDir, dir), { withFileTypes: true });
      for (const entry of entries) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (ignoredSourceDirs.has(entry.name)) continue;
          if (matchesExcludedDir(rel, nestedSkips)) continue;
          const childCodeExcluded = codeExcluded || matchesExcludedDir(rel, codeExcludeGlobs);
          if (!hasGlobAssets && childCodeExcluded) continue;
          enqueue({ dir: rel, codeExcluded: childCodeExcluded });
          continue;
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        if (nestedSkips.some(pattern => matchesGlob(rel, pattern))) continue;
        if (hasGlobAssets) {
          let matchedAsset = false;
          for (const pattern of globAssets) {
            if (matchesGlob(rel, pattern)) {
              matchedPatterns.add(pattern);
              matchedAsset = true;
            }
          }
          if (matchedAsset) {
            if (entry.isSymbolicLink()) {
              throw new Error(`Expected a regular, non-symlink source file: ${rel}`);
            }
            matchedGlobAssets.add(path.parse(rel));
            continue;
          }
        }
        if (codeExcluded || literalAssetSet.has(rel)) continue;
        if (codeExcludeGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
        if (!includeGlobs.some(pattern => matchesGlob(rel, pattern))) continue;
        const ext = extname(entry.name).toLowerCase();
        const lang = extToLang.get(ext);
        if (!lang) continue;
        if (entry.isSymbolicLink()) {
          throw new Error(`Expected a regular, non-symlink source file: ${rel}`);
        }
        codeEntries.push({ file: path.parse(rel), language: lang });
      }
    },
    signal,
  );

  for (const pattern of globAssets) {
    if (!matchedPatterns.has(pattern)) {
      throw new Error(`Asset glob matched no files: ${pattern}`);
    }
  }

  return { codeEntries, globAssetFiles: [...matchedGlobAssets].sort() };
}

export async function selection(spec: Spec, skipIndex: boolean, signal?: AbortSignal) {
  const { source } = spec;
  const rootDir = await realpathPath(source.path);
  const codeExcludeGlobs = [...source.exclude, ...source.indexing.exclude];
  const mirrorExclude = [...source.indexing.exclude];
  const nestedSkips: string[] = [];
  for (const dir of [spec.stateDir, spec.target.path]) {
    const resolvedDir = absolute(process.cwd(), dir);
    const nested = relative(rootDir, resolvedDir).split(sep).join('/');
    if (path.safeParse(nested).success) {
      codeExcludeGlobs.push(nested, `${nested}/**`);
      mirrorExclude.push(nested, `${nested}/**`);
      nestedSkips.push(nested, `${nested}/**`);
    }
  }
  const literalAssets: string[] = [];
  const globAssets: string[] = [];
  for (const asset of source.assets) {
    if (isGlobPath(asset.path)) globAssets.push(asset.path);
    else literalAssets.push(asset.path);
  }
  await runBounded(literalAssets, DEFAULT_IO_CONCURRENCY, async asset => {
    await regular(rootDir, asset);
  }, signal);
  const explicitAssets = new Set(literalAssets);
  const adapters = sourceAdapters(spec);
  const indexer = indexerConfiguration(spec);
  const extToLang = new Map<string, string>();
  for (const adapter of adapters) {
    if (!indexer.effective[adapter.id]?.command) throw new Error(`No SCIP indexer for ${adapter.id}`);
    for (const ext of adapter.extensions) {
      const key = ext.toLowerCase();
      if (!extToLang.has(key)) extToLang.set(key, adapter.id);
    }
  }
  const { codeEntries, globAssetFiles } = await walkRepository({
    rootDir,
    includeGlobs: source.include,
    codeExcludeGlobs,
    nestedSkips,
    extToLang,
    literalAssetSet: explicitAssets,
    globAssets,
    signal,
  });
  const assetFiles = [...new Set([...literalAssets, ...globAssetFiles])].sort();
  deliverables(spec, assetFiles);
  const excludeGlobs = [
    ...codeExcludeGlobs,
    ...globAssets,
    ...literalAssets.map(file => file.replace(/[\\*?[\]{}()!+@]/g, '\\$&')),
  ];
  const files = codeEntries.map(entry => entry.file).sort();
  if (!files.length) throw new Error('No source files selected for Lore SCIP indexing');
  const fileSet = new Set(files);
  for (const file of source.entryPoints) {
    if (!fileSet.has(file)) throw new Error(`Entry point not selected for indexing: ${file}`);
  }
  const languages = [...new Set(codeEntries.map(entry => entry.language))].sort();
  const commands = new Set<string>();
  for (const lang of languages) {
    const entry = indexer.effective[lang];
    const command = entry?.command;
    if (!command) throw new Error(`No SCIP indexer for ${lang}`);
    if (!skipIndex && !resolveExecutable(command, {
      ...(entry.cwd ? { cwd: resolve(rootDir, entry.cwd) } : {}),
      ...(entry.env ? { env: { ...process.env, ...entry.env } } : {}),
    })) {
      throw new Error(`Missing SCIP indexer for ${lang}: ${command}`);
    }
    commands.add(command);
  }
  return {
    rootDir,
    excludeGlobs,
    files,
    assetFiles,
    explicitAssets,
    languages,
    indexers: [...commands],
    mirrorExclude,
    indexerArgs: Object.fromEntries(languages.map(lang => [lang, indexer.effective[lang]!.args])),
    explicitIndexing: Object.keys(spec.source.indexing.indexers).length > 0,
  };
}

export type SelectedSource = Awaited<ReturnType<typeof selection>>;

export async function probeSource(spec: Spec, skipIndex = false, signal?: AbortSignal) {
  const { files, indexers, rootDir, languages, indexerArgs } = await selection(spec, skipIndex, signal);
  nativeDatabase(spec, rootDir, languages, files, indexerArgs);
  return { files, indexers };
}

export async function capture(
  selected: SelectedSource,
  root: string,
  signal: AbortSignal,
  expected?: ExpectedSnapshot,
): Promise<CapturedSnapshot> {
  const { rootDir, files, assetFiles, explicitAssets } = selected;
  const digests = new Map<string, string>();
  const lines = new Map<string, number>();
  const executableSet = new Set<string>();
  const code = new Set(files);
  const inputList = [...new Set([...files, ...assetFiles])].sort();
  const parentDirs = new Set<string>();
  for (const file of inputList) {
    parentDirs.add(dirname(join(root, file)));
  }
  await ensureDirectories(parentDirs, 0o700, signal);
  const verifier = createRegularVerifier(rootDir);
  const posixMode = preservesPosixMode();
  await runBounded(inputList, DEFAULT_IO_CONCURRENCY, async (file, laneSignal) => {
    const isCode = code.has(file);
    const original = explicitAssets.has(file)
      ? await verifier.verifyExplicit(file)
      : await verifier.verifyWalked(file);
    if (expected && original.executable !== expected.executable.has(file)) {
      throw new SourceIdentityChangedError();
    }
    const dest = join(root, file);
    const mode = posixMode ? (original.executable ? 0o500 : 0o400) : 0o600;
    const expectedDigest = expected?.inputs.get(file);
    const cachedLineCount = isCode ? expected?.lines.get(file) : undefined;
    const needLineCount = isCode && (expectedDigest === undefined || cachedLineCount === undefined);
    const inspected = await captureFile({
      src: original.input,
      dest,
      file,
      size: original.size,
      mode,
      countLines: needLineCount,
      expectedDigest,
      signal: laneSignal,
    });
    digests.set(file, inspected.digest);
    if (original.executable) executableSet.add(file);
    if (isCode) {
      const resolvedLines = needLineCount ? inspected.lines : cachedLineCount;
      if (resolvedLines === undefined) {
        throw new Error(`Missing line count for captured file: ${file}`);
      }
      lines.set(file, resolvedLines);
    }
  }, signal);
  return { lines, digests, executable: [...executableSet].sort() };
}

export async function readVerifiedFile(
  root: string,
  file: string,
  digests: ReadonlyMap<string, string>,
  executableFiles: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<BoundFile> {
  const expected = digests.get(file);
  if (!expected) throw new Error(`File not in source manifest: ${file}`);
  const { input, executable } = await regular(root, file);
  const bytes = await readBytesFile(input, { signal });
  if (sha256(bytes) !== expected || executable !== executableFiles.has(file)) {
    throw new Error(`Source snapshot changed: ${file}`);
  }
  return { bytes, executable };
}

export function parseExpectedBinding(binding: SourceBinding): ParsedBinding | null {
  if (sha256(binding.manifest) !== binding.fingerprint) return null;
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(binding.manifest);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = manifestSchema.safeParse(rawManifest);
  if (!parsed.success) return null;
  const data = parsed.data;
  return {
    data,
    inputs: new Map(Object.entries(data.inputs)),
    lines: new Map(Object.entries(data.lines)),
    executable: new Set(data.executable),
  };
}

export function snapshotPathFor(state: string, fingerprint: string): string | null {
  if (!SNAPSHOT_FINGERPRINT_PATTERN.test(fingerprint)) return null;
  return join(state, SNAPSHOTS_DIR, fingerprint);
}

export async function hasPersistedSnapshot(target: string): Promise<boolean> {
  const info = await lstatIfPresent(target);
  return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

export function assertSelectionMatchesExpected(
  selected: Pick<SelectedSource, 'files' | 'assetFiles'>,
  expected: Pick<ManifestData, 'files' | 'inputs'>,
): void {
  if (canonical(selected.files) !== canonical(expected.files)) {
    throw new SourceIdentityChangedError();
  }
  const expectedInputFiles = [...new Set([...selected.files, ...selected.assetFiles])].sort();
  if (canonical(expectedInputFiles) !== canonical(Object.keys(expected.inputs).sort())) {
    throw new SourceIdentityChangedError();
  }
}

export function promoteSnapshot(staged: string, persistedRoot: string): Promise<void> {
  return promoteDir(staged, persistedRoot);
}

export async function stageAndPromoteSnapshot<T>(params: {
  readonly state: string;
  readonly selected: SelectedSource;
  readonly signal: AbortSignal;
  readonly expected?: ExpectedSnapshot;
  readonly finalize: (context: {
    readonly runDir: string;
    readonly stagedRoot: string;
    readonly captured: CapturedSnapshot;
  }) => Promise<{ readonly persistedRoot: string; readonly value: T }> | { readonly persistedRoot: string; readonly value: T };
  readonly afterPromote?: (context: {
    readonly runDir: string;
    readonly persistedRoot: string;
    readonly captured: CapturedSnapshot;
    readonly value: T;
  }) => Promise<void>;
}): Promise<{
  readonly persistedRoot: string;
  readonly captured: CapturedSnapshot;
  readonly value: T;
}> {
  const runDir = join(params.state, `source-${randomUUID()}`);
  const stagedRoot = join(runDir, 'snapshot');
  try {
    await ensureDir(stagedRoot, 0o700);
    const captured = await capture(params.selected, stagedRoot, params.signal, params.expected);
    const { persistedRoot, value } = await params.finalize({ runDir, stagedRoot, captured });
    await promoteSnapshot(stagedRoot, persistedRoot);
    if (params.afterPromote) {
      await params.afterPromote({ runDir, persistedRoot, captured, value });
    }
    return { persistedRoot, captured, value };
  } finally {
    await removeTree(runDir);
  }
}

async function sweepEntries(dir: string, match: (name: string) => boolean): Promise<void> {
  const entries = await readdirIfPresent(dir);
  for (const name of entries) {
    if (!match(name)) continue;
    await removeTree(join(dir, name));
  }
}

export async function cleanupOrphans(stateDir: string, keepFingerprint?: string): Promise<void> {
  const root = await realpathIfPresent(resolve(stateDir));
  if (!root) return;
  await sweepEntries(
    root,
    name => name.startsWith('source-') || name.startsWith('raa-input-') || name.startsWith('raa-stage-'),
  );
  await sweepEntries(
    join(root, SNAPSHOTS_DIR),
    name => name !== keepFingerprint,
  );
  await sweepEntries(join(root, 'sandbox'), name => name.startsWith('agent-cache-'));
  await sweepEntries(join(root, 'checks'), () => true);
  await sweepEntries(join(root, 'oracle-logs'), () => true);
}
