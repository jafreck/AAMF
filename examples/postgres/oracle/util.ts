import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { MismatchError, SetupError } from './errors.ts';
import {
  REQUIRED_CANDIDATE_BINARIES,
  REQUIRED_REFERENCE_BINARIES,
  type CandidateBinarySet,
  type CargoProfile,
  type ExecOptions,
  type ExecResult,
  type ReferenceBinarySet,
} from './types.ts';

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function md5Hex(value: string | Uint8Array): string {
  return createHash('md5').update(value).digest('hex');
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function asUtf8(value: string | Buffer): string {
  return Buffer.isBuffer(value) ? value.toString('utf8') : value;
}

export function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function executableExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export function defaultExec(command: string, args: string[], options: ExecOptions = {}): ExecResult {
  const defaultTimeout = options.isSetup ? 600_000 : 120_000;
  const result =
    options.encoding === null
      ? spawnSync(command, args, {
          input: options.input,
          cwd: options.cwd,
          env: options.env ?? process.env,
          timeout: options.timeoutMs ?? defaultTimeout,
          maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
        })
      : spawnSync(command, args, {
          encoding: options.encoding ?? 'utf8',
          input: options.input,
          cwd: options.cwd,
          env: options.env ?? process.env,
          timeout: options.timeoutMs ?? defaultTimeout,
          maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
        });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new SetupError(`Executable not found: ${command}`);
    if (code === 'ETIMEDOUT') {
      if (options.isSetup) throw new SetupError(`Setup command timed out: ${command} ${args.join(' ')}`);
      throw new MismatchError(`Command timed out: ${command} ${args.join(' ')}`);
    }
    throw new SetupError(`Failed to execute ${command}: ${result.error.message}`);
  }
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? (options.encoding === null ? Buffer.alloc(0) : ''),
    stderr: result.stderr ?? (options.encoding === null ? Buffer.alloc(0) : ''),
  };
}

export async function makeWritableRecursive(root: string): Promise<void> {
  let info;
  try {
    info = await lstat(root);
  } catch {
    return;
  }
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    try {
      await chmod(root, 0o700);
    } catch {
      return;
    }
    const entries = await readdir(root);
    for (const entry of entries) {
      await makeWritableRecursive(join(root, entry));
    }
  } else if (info.isFile()) {
    try {
      await chmod(root, 0o600);
    } catch {
      return;
    }
  }
}

export function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(err => {
        if (err) rejectPort(err);
        else if (port > 0) resolvePort(port);
        else rejectPort(new SetupError('Failed to allocate ephemeral loopback port'));
      });
    });
  });
}

export async function resolveCandidateBinaries(
  target: string,
  env: NodeJS.ProcessEnv = process.env,
  profile: CargoProfile | null = null,
): Promise<CandidateBinarySet> {
  const profiles: CargoProfile[] = profile ? [profile] : ['debug', 'release'];
  const searchDirs: string[] = [];
  if (env.RAA_POSTGRES_CANDIDATE_BIN) searchDirs.push(resolve(env.RAA_POSTGRES_CANDIDATE_BIN));
  for (const variable of ['CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR']) {
    const dir = env[variable];
    if (!dir) continue;
    for (const prof of profiles) {
      searchDirs.push(resolve(dir, prof));
      searchDirs.push(resolve(target, dir, prof));
    }
  }
  for (const prof of profiles) {
    searchDirs.push(join(target, 'target', prof));
    searchDirs.push(join(target, prof));
  }

  for (const dir of searchDirs) {
    const found: Partial<CandidateBinarySet> = {};
    let allFound = true;
    for (const name of REQUIRED_CANDIDATE_BINARIES) {
      const candidate = join(dir, name);
      if (await executableExists(candidate)) {
        found[name] = candidate;
      } else {
        allFound = false;
        break;
      }
    }
    if (allFound) return found as CandidateBinarySet;
  }
  throw new SetupError(
    `Missing candidate Rust PostgreSQL binaries (${REQUIRED_CANDIDATE_BINARIES.join(', ')}); searched ${searchDirs.join(', ')}`,
  );
}

export async function resolveReferenceBinariesFromDir(dir: string): Promise<ReferenceBinarySet> {
  const resolvedDir = resolve(dir);
  const candidates = [resolvedDir, join(resolvedDir, 'bin')];
  for (const base of candidates) {
    const found: Partial<ReferenceBinarySet> = {};
    let allFound = true;
    for (const name of REQUIRED_REFERENCE_BINARIES) {
      const full = join(base, name);
      if (await executableExists(full)) {
        found[name] = full;
      } else {
        allFound = false;
        break;
      }
    }
    if (allFound) return found as ReferenceBinarySet;
  }
  throw new SetupError(
    `Missing reference C PostgreSQL 19.0 binaries (${REQUIRED_REFERENCE_BINARIES.join(', ')}) under ${resolvedDir}`,
  );
}
