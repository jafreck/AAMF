import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { z } from 'zod';
import { path as relativePath } from '../../../contracts.ts';
import { MissingLockfileError, type ManifestAdapter, type ParsedManifest, type ToolJob } from '../../contract.ts';
import { attributes, nonEmpty } from '../shared.ts';

const packageName = z.string().regex(/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/);
const declarations = z.record(packageName, nonEmpty).optional();
const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

async function resolveNpmLocked(job: ToolJob, check: (dep: string) => void, all: Map<string, ParsedManifest>) {
  if (!job.paths.includes('package-lock.json')) throw new MissingLockfileError();
  const lock = JSON.parse(await readFile(join(job.cwd, 'package-lock.json'), 'utf8'));
  const packages = z.record(z.union([z.literal(''), relativePath]), z.object({
    name: nonEmpty.optional(),
    version: nonEmpty.optional(),
    link: z.boolean().optional(),
    resolved: nonEmpty.optional(),
    dependencies: declarations,
    devDependencies: declarations,
    peerDependencies: declarations,
    optionalDependencies: declarations,
    peerDependenciesMeta: z.record(nonEmpty, z.object({ optional: z.boolean().optional() })).optional(),
  })).parse(lock.packages);
  if (!Object.hasOwn(packages, '')) throw new Error('Missing package-lock.json root');
  for (const [file, pkg] of Object.entries(packages)) {
    if (!file.includes('node_modules/')) continue;
    const name = packageName.parse(file.split('node_modules/').at(-1));
    if (pkg.link) {
      if (!pkg.resolved || !all.has(`${pkg.resolved}/package.json`)) throw new Error(`Invalid local link: ${file}`);
    } else {
      nonEmpty.parse(pkg.version);
      check(name);
      if (pkg.name) check(pkg.name);
    }
  }
  for (const [file, manifest] of all) {
    const key = file === 'package.json' ? '' : posix.dirname(file);
    const pkg = packages[key];
    if (!pkg || (pkg.name && pkg.name !== manifest.name)) throw new Error(`Missing locked manifest: ${file}`);
    const json = JSON.parse(await readFile(join(job.cwd, file), 'utf8'));
    for (const section of sections) {
      const actual = pkg[section] ?? {};
      const requested = declarations.parse(json[section]) ?? {};
      if (Object.keys(actual).length !== Object.keys(requested).length
        || Object.keys(requested).some(name => actual[name] !== requested[name])) {
        throw new Error(`Stale package-lock.json: ${file} ${section}`);
      }
    }
  }
  for (const [file, pkg] of Object.entries(packages)) {
    for (const section of sections) {
      for (const [name, version] of Object.entries(pkg[section] ?? {})) {
        let base = file;
        let target = packages[posix.join(base, 'node_modules', name)];
        while (!target && base) {
          const parent = posix.dirname(base);
          base = parent === '.' ? '' : parent;
          target = packages[posix.join(base, 'node_modules', name)];
        }
        if (!target) {
          if (section === 'peerDependencies' && pkg.peerDependenciesMeta?.[name]?.optional) continue;
          throw new Error(`Missing locked dependency: ${file || '.'} -> ${name}`);
        }
        const alias = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(version)?.[1];
        if ((alias && target.name !== alias) || (version.startsWith('file:') &&
          (!target.link || target.resolved !== posix.join(file, version.slice(5))))) {
          throw new Error(`Locked dependency does not match ${name}`);
        }
      }
    }
  }
}

export const npmManifest: ManifestAdapter = {
  id: 'npm',
  requiresLockfileForExternal: false,
  supportsWorkspaceDependencies: true,
  matches: file => /(^|\/)package\.json$/.test(file),
  parse(text) {
    const json = attributes.parse(JSON.parse(text));
    const dependencies = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'].flatMap(key => {
      const versions = z.record(nonEmpty, nonEmpty).parse(json[key] ?? {});
      return Object.entries(versions).map(([dep, version]) => {
        const alias = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(version);
        if (alias) return { name: alias[1], alias: dep };
        return { name: dep, local: version.startsWith('file:') ? nonEmpty.parse(version.slice(5)) : undefined };
      });
    });
    return { name: nonEmpty.optional().parse(json.name), dependencies };
  },
  resolveLocked: resolveNpmLocked,
};
