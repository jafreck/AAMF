import { SaxesParser } from 'saxes';
import { z } from 'zod';
import { preservesPosixMode } from '../../platform.ts';
import type {
  DependencyCapability,
  DependencyEntry,
  FormatCapability,
  LanguageAdapter,
  LanguageEnv,
  LockfileCapability,
  ParsedPackageManifest,
  ScipCapability,
  ScopedCommand,
} from '../contract.ts';

export const nonEmpty = z.string().min(1);
export const attributes = z.record(z.string(), z.unknown());

export const envReference = (name: string) => (preservesPosixMode() ? `$${name}` : `%${name}%`);

export const defaultEnv = (overrides: Partial<LanguageEnv> = {}): LanguageEnv => ({
  cache: { XDG_CACHE_HOME: 'cache', ...overrides.cache },
  sharedCache: overrides.sharedCache ?? {},
  offline: overrides.offline ?? {},
  localBinDirs: overrides.localBinDirs ?? [],
  ...(overrides.resolveHostPaths ? { resolveHostPaths: overrides.resolveHostPaths } : {}),
});

export interface AdapterOptions {
  readonly id: string;
  readonly extensions: string;
  readonly aliases?: string;
  readonly ignorePatterns?: readonly string[];
  readonly build?: ScopedCommand | string;
  readonly test?: ScopedCommand | string;
  readonly lint?: ScopedCommand | string;
  readonly format?: FormatCapability;
  readonly scip?: ScipCapability;
  readonly lockfile?: LockfileCapability;
  readonly dependencies?: DependencyCapability;
  readonly env?: Partial<LanguageEnv>;
}

function normalizeScoped(value: ScopedCommand | string | undefined): ScopedCommand | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? { workspace: value } : value;
}

export function defineAdapter(options: AdapterOptions): LanguageAdapter {
  return {
    id: options.id,
    aliases: (options.aliases ?? '').split(' ').filter(Boolean),
    extensions: options.extensions.split(' ').filter(Boolean).map(ext => (ext.startsWith('.') ? ext : `.${ext}`)),
    ignorePatterns: options.ignorePatterns ?? [],
    build: normalizeScoped(options.build),
    test: normalizeScoped(options.test),
    lint: normalizeScoped(options.lint),
    format: options.format,
    scip: options.scip,
    lockfile: options.lockfile,
    dependencies: options.dependencies,
    env: defaultEnv(options.env),
  };
}

export function parseProjectXml(text: string, dotnet: boolean): ParsedPackageManifest {
  const parser = new SaxesParser({ xmlns: false });
  const dependencies: DependencyEntry[] = [];
  const stack: string[] = [];
  let project: string | undefined;
  let content = '';
  parser.on('doctype', () => { throw new Error('Unsupported manifest doctype'); });
  parser.on('opentag', ({ name: element, attributes: attrs }) => {
    if (!stack.length && element !== (dotnet ? 'Project' : 'project')) throw new Error('Invalid project root');
    stack.push(element);
    content = '';
    if (element === 'PackageReference') {
      const target = attrs.Include ?? attrs.Update;
      if (typeof target === 'string' && target.trim()) dependencies.push({ name: target.trim() });
    }
  });
  parser.on('text', value => { content += value; });
  parser.on('cdata', value => { content += value; });
  parser.on('closetag', () => {
    const element = stack.pop();
    if (element === 'artifactId' && stack.at(-1) === 'dependency' && content.trim()) {
      dependencies.push({ name: content.trim() });
    }
    if (((dotnet && element === 'AssemblyName') || (!dotnet && element === 'artifactId' && stack.length === 1)) && content.trim()) {
      project = content.trim();
    }
    content = '';
  });
  parser.write(text).close();
  return { name: project, dependencies };
}
