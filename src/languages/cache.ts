import { join } from 'node:path';
import { path } from '../contracts.ts';
import type { LanguageAdapter } from './contract.ts';

export function cacheEnvironment(adapter: LanguageAdapter, scratch: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(adapter.env.cache).map(([name, dir]) => [name, join(scratch, path.parse(dir))]),
  );
}

export function sharedCacheEnvironment(adapter: LanguageAdapter, root: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(adapter.env.sharedCache).map(([name, dir]) => [name, join(root, path.parse(dir))]),
  );
}
