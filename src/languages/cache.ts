import { join } from 'node:path';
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
