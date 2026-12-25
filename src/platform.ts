import { accessSync, constants, statSync } from 'node:fs';
import { chmod, lstat, readdir } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve, sep } from 'node:path';

export function nullDevice(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null';
}

export function preservesPosixMode(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32';
}

export function defaultShell(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return platform === 'win32' ? env.ComSpec || env.COMSPEC || 'cmd.exe' : '/bin/sh';
}

export function executableExtensions(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'win32') return [''];
  const configured = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map(ext => ext.trim())
    .filter(Boolean);
  return [...configured, ''];
}

export function resolveExecutable(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const hasExt = platform === 'win32' && extname(name) !== '';
  const exts = hasExt ? ['', ...executableExtensions(env, platform)] : executableExtensions(env, platform);
  const bases = isAbsolute(name)
    ? [name]
    : (env.PATH ?? '').split(pathDelimiter).filter(isAbsolute).map(dir => join(dir, name));
  const mode = platform === 'win32' ? constants.R_OK : constants.X_OK;
  for (const base of bases) {
    for (const ext of exts) {
      const candidate = `${base}${ext}`;
      try {
        accessSync(candidate, mode);
        if (statSync(candidate).isFile()) return candidate;
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
  }
  return null;
}

export function stripExecutableExtension(name: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return name;
  return name.replace(/\.(?:exe|cmd|bat|com)$/i, '');
}

export function toPosixPath(value: string): string {
  return value.split(sep).join('/').replaceAll('\\', '/');
}

export function normalizeComparablePath(value: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = resolve(value);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return normalizeComparablePath(a, platform) === normalizeComparablePath(b, platform);
}

export function containsPath(parent: string, child: string, platform: NodeJS.Platform = process.platform): boolean {
  const root = normalizeComparablePath(parent, platform);
  const target = normalizeComparablePath(child, platform);
  return root === target || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

export async function makeWritableRecursive(root: string): Promise<void> {
  const info = await lstat(root).catch(() => undefined);
  if (!info || info.isSymbolicLink()) return;
  if (!info.isDirectory()) {
    if (info.isFile() && (info.mode & 0o200) === 0) {
      await chmod(root, info.mode | 0o200).catch(() => undefined);
    }
    return;
  }
  await chmod(root, 0o700).catch(() => undefined);
  for (const name of await readdir(root).catch(() => [])) {
    await makeWritableRecursive(join(root, name));
  }
}
