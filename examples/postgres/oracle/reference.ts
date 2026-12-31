import { chmod, copyFile, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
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
  if (await fileExists(mesonBuild)) parts.push(sha256(await readFile(mesonBuild)));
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
  const cacheKey = sha256(`${await computeSourceFingerprint(resolvedSource, exec)}\0pg19-meson-v8`).slice(0, 16);
  const env = options.env ?? process.env;
  const cacheBase = options.cacheDir ?? env.RAA_POSTGRES_REF_CACHE;
  const cacheDir = cacheBase ? join(resolve(cacheBase), cacheKey) : join(here, '.ref-build', cacheKey);

  const cached = await loadCachedBinaries(cacheDir);
  if (cached) {
    return { binaries: cached, cached: true, cacheDir, cleanup: async () => {} };
  }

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
      '-Dllvm=auto',
      '-Dgssapi=auto',
      '-Dliburing=auto',
      '-Dplperl=auto',
      '-Dplpython=auto',
      '-Dpltcl=auto',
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

  const compiled = exec('ninja', ['-C', buildDir, 'install', 'testprep'], setupOpts);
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

  for (const [name, builtPath] of [
    ['pg_regress', join(buildDir, 'src', 'test', 'regress', 'pg_regress')],
    ['pg_isolation_regress', join(buildDir, 'src', 'test', 'isolation', 'pg_isolation_regress')],
    ['isolationtester', join(buildDir, 'src', 'test', 'isolation', 'isolationtester')],
  ] as const) {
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

  return { binaries: binaries as ReferenceBinarySet, cached: false, cacheDir, cleanup: async () => {} };
}

export function verifyReferenceIdentity(postgresBin: string, sourceDir: string | null, exec: ExecFn): string {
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
