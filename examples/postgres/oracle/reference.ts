import { chmod, copyFile, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SetupError } from './errors.ts';
import {
  REQUIRED_REFERENCE_BINARIES,
  type ExecFn,
  type ReferenceBinarySet,
  type ReferenceBuildHandle,
} from './types.ts';
import { asUtf8, executableExists, fileExists, isNonEmptyString, sha256 } from './util.ts';

const here = dirname(fileURLToPath(import.meta.url));

export const PINNED_REFERENCE = Object.freeze({
  project: 'PostgreSQL',
  version: '19.0',
  branch: 'REL_19_0',
  commit: '5c839a2a08b9b87a349be97371fac6c5a2873b10',
  pgMajorVersion: '19',
  pgControlVersion: 1905,
  catalogVersionNo: 202610061,
  xlogPageMagic: 0xd122,
});

export const UPSTREAM_SLT_CORPUS = Object.freeze({
  repoUrl: 'https://github.com/gregrahn/sqllogictest.git',
  commit: '6160208106200b9272d096d07798501641517545',
  paths: [
    'test/select1.test',
    'test/select2.test',
    'test/select3.test',
    'test/select4.test',
    'test/select5.test',
    'test/evidence/in1.test',
    'test/evidence/in2.test',
    'test/evidence/slt_lang_aggfunc.test',
    'test/evidence/slt_lang_createtrigger.test',
    'test/evidence/slt_lang_createview.test',
    'test/evidence/slt_lang_dropindex.test',
    'test/evidence/slt_lang_droptable.test',
    'test/evidence/slt_lang_droptrigger.test',
    'test/evidence/slt_lang_dropview.test',
    'test/evidence/slt_lang_reindex.test',
    'test/evidence/slt_lang_replace.test',
    'test/evidence/slt_lang_update.test',
  ],
});

async function loadCachedBinaries(cacheDir: string): Promise<ReferenceBinarySet | null> {
  const indexPath = join(cacheDir, 'bins.json');
  if (!(await fileExists(indexPath))) return null;
  try {
    const parsed = JSON.parse(await readFile(indexPath, 'utf8')) as Record<string, unknown>;
    const binaries: Partial<ReferenceBinarySet> = {};
    for (const name of REQUIRED_REFERENCE_BINARIES) {
      const binPath = parsed[name];
      if (!isNonEmptyString(binPath) || !(await executableExists(binPath))) return null;
      binaries[name] = binPath;
    }
    return binaries as ReferenceBinarySet;
  } catch {
    return null;
  }
}

async function computeSourceFingerprint(sourceDir: string, exec: ExecFn): Promise<string> {
  const realSource = await realpath(sourceDir);
  const parts: string[] = [realSource];
  const mesonBuild = join(realSource, 'meson.build');
  if (await fileExists(mesonBuild)) {
    parts.push(sha256(await readFile(mesonBuild)));
  }
  const head = exec('git', ['-C', realSource, 'rev-parse', 'HEAD'], { isSetup: true });
  if (head.status === 0) {
    const rev = asUtf8(head.stdout).trim();
    if (rev) parts.push(rev);
  }
  return sha256(parts.join('\0'));
}

export async function buildReferenceBinaries(
  sourceDir: string,
  exec: ExecFn,
  options: { cacheDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ReferenceBuildHandle> {
  const resolvedSource = await realpath(resolve(sourceDir));
  if (!(await fileExists(join(resolvedSource, 'meson.build')))) {
    throw new SetupError(`Missing PostgreSQL meson.build under ${resolvedSource}`);
  }
  const sourceFingerprint = await computeSourceFingerprint(resolvedSource, exec);
  const cacheKey = sha256(`${sourceFingerprint}\0pg19-meson-v4`).slice(0, 16);
  const env = options.env ?? process.env;
  const explicitCacheBase = options.cacheDir ?? env.RAA_POSTGRES_REF_CACHE;
  const defaultRepoCache = join(here, '.ref-build', cacheKey);
  const readCandidates = explicitCacheBase
    ? [join(resolve(explicitCacheBase), cacheKey)]
    : [defaultRepoCache];

  for (const candidateDir of readCandidates) {
    const cached = await loadCachedBinaries(candidateDir);
    if (cached) {
      return {
        binaries: cached,
        cached: true,
        cacheDir: candidateDir,
        cleanup: async () => {},
      };
    }
  }

  const cacheDir = explicitCacheBase ? join(resolve(explicitCacheBase), cacheKey) : defaultRepoCache;
  try {
    await mkdir(cacheDir, { recursive: true });
  } catch (error) {
    throw new SetupError(
      `Reference PostgreSQL 19.0 cache is missing at ${cacheDir} and directory is not writable (${error instanceof Error ? error.message : String(error)}); pre-build it on the host with npm run build:postgres-ref`,
    );
  }

  const buildDir = join(cacheDir, 'build');
  const installDir = join(cacheDir, 'install');
  const binDir = join(installDir, 'bin');
  const regressLibDir = join(installDir, 'lib', 'pgregress');
  await mkdir(buildDir, { recursive: true });

  const setupOpts = { isSetup: true, timeoutMs: 1_800_000, env };
  const configure = exec(
    'meson',
    [
      'setup',
      buildDir,
      resolvedSource,
      `--prefix=${installDir}`,
      '--buildtype=release',
      '-Dcassert=false',
      '-Dnls=disabled',
      '-Dreadline=disabled',
      '-Dssl=openssl',
      '-Dicu=enabled',
      '-Dlibxml=enabled',
      '-Dzlib=enabled',
      '-Dlz4=enabled',
      '-Dzstd=enabled',
      '-Dtap_tests=enabled',
    ],
    setupOpts,
  );
  if (configure.status !== 0) {
    await rm(cacheDir, { recursive: true, force: true });
    throw new SetupError(
      `Meson configure failed for reference PostgreSQL 19.0:\n${asUtf8(configure.stderr)}\n${asUtf8(configure.stdout)}`,
    );
  }

  const compiled = exec('ninja', ['-C', buildDir, 'install'], setupOpts);
  if (compiled.status !== 0) {
    await rm(cacheDir, { recursive: true, force: true });
    throw new SetupError(
      `Ninja build/install failed for reference PostgreSQL 19.0:\n${asUtf8(compiled.stderr)}\n${asUtf8(compiled.stdout)}`,
    );
  }

  await mkdir(regressLibDir, { recursive: true });
  const shlibSuffix = process.platform === 'darwin' ? '.dylib' : '.so';
  for (const shlib of [
    join(buildDir, 'src', 'test', 'regress', `regress${shlibSuffix}`),
    join(buildDir, 'contrib', 'spi', `autoinc${shlibSuffix}`),
    join(buildDir, 'contrib', 'spi', `refint${shlibSuffix}`),
  ]) {
    if (await fileExists(shlib)) {
      const dest = join(regressLibDir, shlib.split('/').pop()!);
      await copyFile(shlib, dest);
      await chmod(dest, 0o755);
    }
  }

  const testBins: ReadonlyArray<readonly [string, string]> = [
    ['pg_regress', join(buildDir, 'src', 'test', 'regress', 'pg_regress')],
    ['pg_isolation_regress', join(buildDir, 'src', 'test', 'isolation', 'pg_isolation_regress')],
    ['isolationtester', join(buildDir, 'src', 'test', 'isolation', 'isolationtester')],
  ];
  for (const [name, builtPath] of testBins) {
    if (!(await executableExists(builtPath))) {
      await rm(cacheDir, { recursive: true, force: true });
      throw new SetupError(`Reference PostgreSQL 19.0 build did not produce test runner ${name} at ${builtPath}`);
    }
    const dest = join(binDir, name);
    await copyFile(builtPath, dest);
    await chmod(dest, 0o755);
  }

  const binaries: Partial<ReferenceBinarySet> = {};
  for (const name of REQUIRED_REFERENCE_BINARIES) {
    const full = join(binDir, name);
    if (!(await executableExists(full))) {
      await rm(cacheDir, { recursive: true, force: true });
      throw new SetupError(`Reference PostgreSQL 19.0 build did not produce ${name} under ${binDir}`);
    }
    binaries[name] = full;
  }

  const tmpIndex = join(cacheDir, `bins-${process.pid}.json`);
  await writeFile(tmpIndex, `${JSON.stringify(binaries, null, 2)}\n`, 'utf8');
  await rename(tmpIndex, join(cacheDir, 'bins.json'));
  await rm(buildDir, { recursive: true, force: true });

  return {
    binaries: binaries as ReferenceBinarySet,
    cached: false,
    cacheDir,
    cleanup: async () => {},
  };
}

export async function fetchUpstreamSqllogictest(
  exec: ExecFn,
  destDir = join(here, '.slt-corpus'),
): Promise<{ dir: string; files: string[] }> {
  const resolvedDest = resolve(destDir);
  const manifestPath = join(resolvedDest, 'manifest.json');
  if (await fileExists(manifestPath)) {
    const existing = JSON.parse(await readFile(manifestPath, 'utf8')) as { commit?: string; files?: string[] };
    if (existing.commit === UPSTREAM_SLT_CORPUS.commit && Array.isArray(existing.files) && existing.files.length > 0) {
      return { dir: resolvedDest, files: existing.files };
    }
  }
  const cloneDir = join(tmpdir(), `raa-pg-slt-${process.pid}`);
  await rm(cloneDir, { recursive: true, force: true });
  try {
    const cloned = exec('git', ['clone', '--filter=blob:none', '--no-checkout', UPSTREAM_SLT_CORPUS.repoUrl, cloneDir], {
      isSetup: true,
      timeoutMs: 300_000,
    });
    if (cloned.status !== 0) {
      throw new SetupError(`Failed to clone sqllogictest corpus: ${asUtf8(cloned.stderr)}`);
    }
    const checkedOut = exec(
      'git',
      ['-C', cloneDir, 'checkout', UPSTREAM_SLT_CORPUS.commit, '--', ...UPSTREAM_SLT_CORPUS.paths],
      { isSetup: true, timeoutMs: 300_000 },
    );
    if (checkedOut.status !== 0) {
      throw new SetupError(`Failed to checkout pinned sqllogictest files: ${asUtf8(checkedOut.stderr)}`);
    }
    await rm(resolvedDest, { recursive: true, force: true });
    await mkdir(resolvedDest, { recursive: true });
    const copied: string[] = [];
    const hashes: Record<string, string> = {};
    for (const rel of UPSTREAM_SLT_CORPUS.paths) {
      const src = join(cloneDir, rel);
      if (!(await fileExists(src))) continue;
      const dest = join(resolvedDest, rel);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(src, dest);
      hashes[rel] = sha256(await readFile(dest));
      copied.push(rel);
    }
    await writeFile(
      manifestPath,
      `${JSON.stringify({ repoUrl: UPSTREAM_SLT_CORPUS.repoUrl, commit: UPSTREAM_SLT_CORPUS.commit, files: copied, hashes }, null, 2)}\n`,
      'utf8',
    );
    return { dir: resolvedDest, files: copied };
  } finally {
    await rm(cloneDir, { recursive: true, force: true });
  }
}

export function verifyReferenceIdentity(
  postgresBin: string,
  sourceDir: string | null,
  exec: ExecFn,
): string {
  const versionRes = exec(postgresBin, ['--version'], { isSetup: true });
  if (versionRes.status !== 0) {
    throw new SetupError(`Reference postgres --version failed (exit ${versionRes.status}): ${asUtf8(versionRes.stderr)}`);
  }
  const details = asUtf8(versionRes.stdout).trim();
  if (!details.includes(PINNED_REFERENCE.version)) {
    throw new SetupError(
      `Reference PostgreSQL version mismatch: expected ${PINNED_REFERENCE.version}, got ${JSON.stringify(details)}`,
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
  return details;
}
