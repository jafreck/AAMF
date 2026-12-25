import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { path } from '../contracts.ts';
import type { LanguagePack } from './contract.ts';

export function cacheEnvironment(pack: LanguagePack, scratch: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(pack.environment.cacheEnv).map(([name, dir]) => [name, join(scratch, path.parse(dir))]),
  );
}

export function sharedCacheEnvironment(pack: LanguagePack, root: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(pack.environment.sharedCacheEnv).map(([name, dir]) => [name, join(root, path.parse(dir))]),
  );
}

export async function seedCache(pack: LanguagePack, cwd: string, scratch: string): Promise<void> {
  async function copy(file: string) {
    const source = join(cwd, file);
    const stat = await lstat(source);
    if (stat.isDirectory()) {
      for (const name of await readdir(source)) await copy(path.parse(`${file}/${name}`));
    } else if (stat.isFile()) {
      const dest = join(scratch, file);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(source, dest, constants.COPYFILE_EXCL);
    } else throw new Error(`Unsupported cache entry: ${file}`);
  }
  for (const file of pack.environment.cacheSeed) {
    let source = cwd;
    for (const part of path.parse(file).split('/')) {
      source = join(source, part);
      if ((await lstat(source)).isSymbolicLink()) throw new Error(`Cache seed through symlink: ${file}`);
    }
    await copy(file);
  }
}
