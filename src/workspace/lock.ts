import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { acquireAdvisoryLock } from '../advisory-lock.ts';
import { isManagedOracle, type Spec } from '../config.ts';
import { errorCode, preservesPosixMode } from '../platform.ts';
import { repository } from './repository.ts';

export const workspaceDirectory = (spec: Spec) => resolve(spec.stateDir, 'workspaces');

export interface LockDirectoryOptions {
  readonly homeDir?: string;
  readonly localAppData?: string;
  readonly tempDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly uid?: number;
}

function defaultHomeDir(): string | undefined {
  try {
    return homedir() || undefined;
  } catch (error) {
    if (errorCode(error) === 'ERR_SYSTEM_ERROR') return undefined;
    throw error;
  }
}

function isUnwritableDirectoryError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOENT';
}

function candidateLockDirectories(options: LockDirectoryOptions): readonly string[] {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? defaultHomeDir();
  const temp = options.tempDir ?? tmpdir();
  const uid = options.uid ?? process.getuid?.();
  const dirs: string[] = [];
  if (platform === 'win32') {
    const localAppData = (options.localAppData ?? process.env.LOCALAPPDATA)?.trim();
    if (localAppData) dirs.push(join(localAppData, 'raa', 'locks'));
    if (home) dirs.push(join(home, '.raa', 'locks'));
    dirs.push(join(temp, 'raa-locks'));
  } else {
    if (home) dirs.push(join(home, '.raa', 'locks'));
    dirs.push(join(temp, uid === undefined ? 'raa-locks' : `raa-locks-${uid}`));
  }
  return dirs;
}

async function ensurePrivateDirectory(rawDir: string, uid: number | undefined): Promise<string> {
  const parent = dirname(rawDir);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = join(await realpath(parent), basename(rawDir));
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  }
  const info = await lstat(dir);
  if (
    !info.isDirectory()
    || (uid !== undefined && info.uid !== uid)
    || (preservesPosixMode() && (info.mode & 0o077) !== 0)
  ) {
    throw new Error(`Invalid workspace lock directory: ${dir}`);
  }
  return dir;
}

export async function targetLockDirectory(options: LockDirectoryOptions = {}): Promise<string> {
  const uid = options.uid ?? process.getuid?.();
  const candidates = candidateLockDirectories(options);
  let lastError: unknown;
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await ensurePrivateDirectory(candidates[i]!, uid);
    } catch (error) {
      if (i < candidates.length - 1 && isUnwritableDirectoryError(error)) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error('Unable to resolve workspace lock directory');
}

export async function lock(spec: Spec, options: { session?: boolean } = {}): Promise<() => Promise<void>> {
  const releases: (() => void)[] = [];
  const release = async () => {
    while (releases.length) releases.pop()!();
  };
  try {
    await mkdir(spec.stateDir, { recursive: true });
    releases.push(acquireAdvisoryLock(join(spec.stateDir, 'run.lock'), 'Workspace'));
    if (options.session) {
      releases.push(acquireAdvisoryLock(join(spec.stateDir, 'session.lock'), 'Migration session'));
    }
    await mkdir(spec.target.path, { recursive: true });
    const { common } = await repository(spec);
    const key = createHash('sha256').update(common).digest('hex');
    const lockDir = await targetLockDirectory();
    releases.push(acquireAdvisoryLock(join(lockDir, `${key}.lock`), 'Workspace'));
    if (isManagedOracle(spec.target.oracle)) {
      await mkdir(spec.target.oracle.dir, { recursive: true });
      const oracleRepo = await repository(spec, spec.target.oracle.dir);
      const oracleKey = createHash('sha256').update(oracleRepo.common).digest('hex');
      if (oracleKey !== key) {
        releases.push(acquireAdvisoryLock(join(lockDir, `${oracleKey}.lock`), 'Oracle workspace'));
      }
    }
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}
