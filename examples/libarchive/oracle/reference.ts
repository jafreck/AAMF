import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SetupError } from './errors.ts';
import {
  REQUIRED_BINARIES,
  type BinarySet,
  type ExecFn,
  type ProbeVersionResult,
  type ReferenceBuildHandle,
} from './types.ts';
import { asUtf8, executableExists, fileExists, isNonEmptyString, sha256 } from './util.ts';

const here = dirname(fileURLToPath(import.meta.url));

export const PINNED_REFERENCE = Object.freeze({
  project: 'libarchive',
  version: '3.8.12',
  commit: '68acf70c1fb6e490e45bbd0c29590945c29a069d',
});

export const REQUIRED_REFERENCE_LIBS: readonly string[] = Object.freeze([
  'zlib',
  'bz2lib',
  'liblzma',
  'libzstd',
  'liblz4',
]);

async function locateExecutable(root: string, name: string): Promise<string | null> {
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop() ?? '';
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.name === name && (await executableExists(full))) return full;
    }
  }
  return null;
}

function cmakeEscape(value: string): string {
  return value.replace(/\\/g, '/').replace(/"/g, '\\"');
}

async function loadCachedBinaries(cacheDir: string): Promise<BinarySet | null> {
  const indexPath = join(cacheDir, 'bins.json');
  if (!(await fileExists(indexPath))) return null;
  try {
    const parsed = JSON.parse(await readFile(indexPath, 'utf8')) as Record<string, unknown>;
    const binaries: Partial<BinarySet> = {};
    for (const name of REQUIRED_BINARIES) {
      const binPath = parsed[name];
      if (!isNonEmptyString(binPath) || !(await executableExists(binPath))) return null;
      binaries[name] = binPath;
    }
    return binaries as BinarySet;
  } catch {
    return null;
  }
}

export async function buildReferenceBinaries(
  sourceDir: string,
  exec: ExecFn,
  options: { cacheDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ReferenceBuildHandle> {
  const probeSrc = join(here, 'c', 'probe.c');
  const probeBytes = await readFile(probeSrc);
  const resolvedSource = resolve(sourceDir);
  const cmakeLists = [
    'cmake_minimum_required(VERSION 3.16)',
    'project(libarchive_oracle_ref C)',
    'set(CMAKE_C_STANDARD 99)',
    'list(APPEND CMAKE_PREFIX_PATH /opt/homebrew /usr/local)',
    'set(ENABLE_TEST OFF CACHE BOOL "" FORCE)',
    'set(ENABLE_WERROR OFF CACHE BOOL "" FORCE)',
    'set(ENABLE_INSTALL OFF CACHE BOOL "" FORCE)',
    'set(ENABLE_ACL OFF CACHE BOOL "" FORCE)',
    'set(ENABLE_LZO ON CACHE BOOL "" FORCE)',
    'set(ENABLE_TAR ON CACHE BOOL "" FORCE)',
    'set(ENABLE_TAR_SHARED OFF CACHE BOOL "" FORCE)',
    'set(ENABLE_CPIO ON CACHE BOOL "" FORCE)',
    'set(ENABLE_CPIO_SHARED OFF CACHE BOOL "" FORCE)',
    'set(ENABLE_CAT ON CACHE BOOL "" FORCE)',
    'set(ENABLE_CAT_SHARED OFF CACHE BOOL "" FORCE)',
    'set(ENABLE_UNZIP ON CACHE BOOL "" FORCE)',
    'set(ENABLE_UNZIP_SHARED OFF CACHE BOOL "" FORCE)',
    `add_subdirectory("${cmakeEscape(resolvedSource)}" libarchive_sub)`,
    `add_executable(libarchive-probe "${cmakeEscape(probeSrc)}")`,
    'target_compile_definitions(libarchive-probe PRIVATE _POSIX_C_SOURCE=200809L _DARWIN_C_SOURCE _DEFAULT_SOURCE)',
    `target_include_directories(libarchive-probe PRIVATE "${cmakeEscape(join(resolvedSource, 'libarchive'))}" "\${CMAKE_BINARY_DIR}/libarchive_sub")`,
    'target_link_libraries(libarchive-probe PRIVATE archive_static)',
    '',
  ].join('\n');
  const cacheKey = sha256(`${resolvedSource}\0${sha256(probeBytes)}\0${sha256(cmakeLists)}`).slice(0, 16);
  const env = options.env ?? process.env;
  const explicitCacheBase = options.cacheDir ?? env.RAA_LIBARCHIVE_REF_CACHE ?? env.AAMF_LIBARCHIVE_REF_CACHE;
  const defaultRepoCache = join(here, '.ref-build', cacheKey);
  const tmpFallbackCache = join(tmpdir(), `libarchive-ref-cache-${cacheKey}`);
  const readCandidates = explicitCacheBase
    ? [join(resolve(explicitCacheBase), cacheKey)]
    : [defaultRepoCache, tmpFallbackCache];

  for (const candidateDir of readCandidates) {
    const cached = await loadCachedBinaries(candidateDir);
    if (cached) {
      return {
        binaries: cached,
        cached: true,
        cleanup: async () => {},
      };
    }
  }

  let cacheDir = explicitCacheBase ? join(resolve(explicitCacheBase), cacheKey) : defaultRepoCache;
  if (!explicitCacheBase) {
    try {
      await mkdir(join(cacheDir, 'wrapper'), { recursive: true });
    } catch {
      cacheDir = tmpFallbackCache;
    }
  }

  const wrapperSrc = join(cacheDir, 'wrapper');
  const cmakeBuild = join(cacheDir, 'build');
  await mkdir(wrapperSrc, { recursive: true });
  await writeFile(join(wrapperSrc, 'CMakeLists.txt'), cmakeLists, 'utf8');

  const setupOpts = { isSetup: true, timeoutMs: 600_000 };
  const configure = exec('cmake', ['-S', wrapperSrc, '-B', cmakeBuild, '-DCMAKE_BUILD_TYPE=Release'], setupOpts);
  if (configure.status !== 0) {
    await rm(cacheDir, { recursive: true, force: true });
    throw new SetupError(
      `CMake configure failed for reference libarchive:\n${asUtf8(configure.stderr)}\n${asUtf8(configure.stdout)}`,
    );
  }
  const built = exec(
    'cmake',
    ['--build', cmakeBuild, '--target', 'bsdtar', 'bsdcpio', 'bsdcat', 'bsdunzip', 'libarchive-probe', '--parallel'],
    setupOpts,
  );
  if (built.status !== 0) {
    await rm(cacheDir, { recursive: true, force: true });
    throw new SetupError(
      `CMake build failed for reference libarchive:\n${asUtf8(built.stderr)}\n${asUtf8(built.stdout)}`,
    );
  }
  const binaries: Partial<BinarySet> = {};
  for (const name of REQUIRED_BINARIES) {
    const found = await locateExecutable(cmakeBuild, name);
    if (!found) {
      await rm(cacheDir, { recursive: true, force: true });
      throw new SetupError(`Reference CMake build did not produce ${name} under ${cmakeBuild}`);
    }
    binaries[name] = found;
  }
  const tmpIndex = join(cacheDir, `bins-${process.pid}.json`);
  await writeFile(tmpIndex, `${JSON.stringify(binaries, null, 2)}\n`, 'utf8');
  await rename(tmpIndex, join(cacheDir, 'bins.json'));
  return {
    binaries: binaries as BinarySet,
    cached: false,
    cleanup: async () => {},
  };
}

export function verifyReferenceIdentity(
  versionParsed: ProbeVersionResult,
  sourceDir: string | null,
  exec: ExecFn,
): void {
  const versionText = String(versionParsed.version ?? '');
  if (!versionText.includes(PINNED_REFERENCE.version)) {
    throw new SetupError(
      `Reference libarchive version mismatch: expected ${PINNED_REFERENCE.version}, got ${JSON.stringify(versionText)}`,
    );
  }
  if (!isNonEmptyString(versionParsed.details)) {
    throw new SetupError('Reference C libarchive probe did not report version details');
  }
  const lower = versionParsed.details.toLowerCase();
  const missing = REQUIRED_REFERENCE_LIBS.filter(lib => !lower.includes(lib));
  if (missing.length > 0) {
    throw new SetupError(
      `Reference C libarchive build is missing required native libraries (${missing.join(', ')}): ${versionParsed.details}`,
    );
  }
  if (sourceDir) {
    const head = exec('git', ['-C', sourceDir, 'rev-parse', 'HEAD'], { isSetup: true });
    if (head.status === 0) {
      const actual = asUtf8(head.stdout).trim();
      if (actual && actual !== PINNED_REFERENCE.commit) {
        throw new SetupError(`Reference source commit mismatch: expected ${PINNED_REFERENCE.commit}, got ${actual}`);
      }
    }
  }
}
