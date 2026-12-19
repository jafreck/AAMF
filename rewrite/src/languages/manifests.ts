import { readFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { SaxesParser } from 'saxes';
import { parse } from 'smol-toml';
import { z } from 'zod';
import type { Pack } from './index.ts';

interface Declaration {
  name: string;
  local?: string;
}
export interface Manifest {
  name?: string;
  dependencies: Declaration[];
}
interface Provider {
  pattern: RegExp;
  inspect(text: string): Manifest;
}
const name = z.string().min(1);
const attributes = z.record(z.string(), z.unknown());

const npm: Provider = {
  pattern: /(^|\/)package\.json$/,
  inspect(text) {
    const json = attributes.parse(JSON.parse(text));
    const dependencies = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'].flatMap(key => {
      const versions = z.record(name, name).parse(json[key] ?? {});
      return Object.entries(versions).flatMap(([dep, version]) => {
        const alias = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(version);
        if (alias) return [{ name: dep }, { name: alias[1] }];
        return [{ name: dep, local: version.startsWith('file:') ? version.slice(5) : undefined }];
      });
    });
    return { name: name.optional().parse(json.name), dependencies };
  },
};

const cargo: Provider = {
  pattern: /(^|\/)Cargo\.toml$/,
  inspect(text) {
    const toml = parse(text);
    const pkg = attributes.optional().parse(toml.package);
    const workspace = attributes.optional().parse(toml.workspace);
    if (!pkg && !workspace) throw new Error('Cargo manifest missing package or workspace');
    const targets = z.record(name, attributes).parse(toml.target ?? {});
    const dependencies: Declaration[] = [];
    for (const section of [toml, workspace, ...Object.values(targets)]) {
      if (!section) continue;
      for (const key of ['dependencies', 'dev-dependencies', 'build-dependencies']) {
        for (const [dep, value] of Object.entries(attributes.parse(section[key] ?? {}))) {
          const table = typeof value === 'string' ? {} : attributes.parse(value);
          const source = name.parse(table.package ?? dep);
          dependencies.push({ name: source, local: name.optional().parse(table.path) });
        }
      }
    }
    return { name: pkg && name.parse(pkg.name), dependencies };
  },
};

const python: Provider = {
  pattern: /(^|\/)(pyproject\.toml|requirements[^/]*\.txt)$/,
  inspect(text) {
    const toml = /^\s*\[/m.test(text) ? parse(text) : undefined;
    const project = attributes.parse(toml?.project ?? {});
    const specs = toml ? [
      ...z.array(name).parse(project.dependencies ?? []),
      ...Object.values(z.record(name, z.array(name)).parse(project['optional-dependencies'] ?? {})).flat(),
      ...z.array(name).parse(attributes.parse(toml['build-system'] ?? {}).requires ?? []),
    ] : text.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    const dependencies = specs.map(item => ({ name: name.parse(/^[\w][\w.-]*/.exec(item)?.[0]) }));
    return { name: name.optional().parse(project.name), dependencies };
  },
};

const go: Provider = {
  pattern: /(^|\/)go\.mod$/,
  inspect(text) {
    const dependencies: Declaration[] = [];
    let block = false;
    for (const raw of text.split('\n')) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      if (!line) continue;
      if (/^require\s+\($/.test(line)) block = true;
      else if (line === ')') block = false;
      else if (block || /^require\s+/.test(line)) {
        const mod = line.replace(/^require\s+/, '').split(/\s/)[0].replaceAll('"', '');
        dependencies.push({ name: name.parse(mod) });
      }
    }
    return { name: name.parse(/^module\s+(\S+)/m.exec(text)?.[1]), dependencies };
  },
};

function xml(text: string) {
  const parser = new SaxesParser({ xmlns: false });
  const dependencies: Declaration[] = [];
  let tag = '', dependency = false;
  parser.on('opentag', ({ name: element, attributes: a }) => {
    tag = element;
    if (tag === 'PackageReference') dependencies.push({ name: name.parse(a.Include ?? a.Update) });
    if (tag === 'dependency') dependency = true;
  });
  parser.on('text', value => {
    if (dependency && tag === 'artifactId') dependencies.push({ name: name.parse(value.trim()) });
  });
  parser.on('closetag', node => {
    tag = '';
    if (node.name === 'dependency') dependency = false;
  });
  parser.write(text).close();
  return { dependencies };
}

const providers: Record<NonNullable<Pack['manifest']>, Provider> = {
  npm, cargo, python, go, dotnet: { pattern: /\.csproj$/, inspect: xml }, maven: { pattern: /(^|\/)pom\.xml$/, inspect: xml },
};

export async function manifests(pack: Pack, cwd: string, paths: readonly string[]) {
  const result = new Map<string, Manifest>();
  if (!pack.manifest) return result;
  const provider = providers[pack.manifest];
  for (const path of paths.filter(path => provider.pattern.test(path))) {
    try {
      result.set(path, provider.inspect(await readFile(join(cwd, path), 'utf8')));
    } catch (error) {
      throw new Error(`Invalid manifest ${path}: ${String(error)}`, { cause: error });
    }
  }
  return result;
}

export function localDependency(decl: Declaration, manifest: string, all: Map<string, Manifest>) {
  if (!decl.local) return false;
  const target = normalize(join(dirname(manifest), decl.local));
  return !decl.local.startsWith('/') && [...all.keys()].some(path => dirname(path) === target);
}
