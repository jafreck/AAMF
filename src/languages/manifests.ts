import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { SaxesParser } from 'saxes';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { path as relativePath } from '../contracts.ts';
import type { Pack } from './model.ts';

interface Declaration {
  name: string;
  alias?: string;
  local?: string;
}
export interface Manifest {
  name?: string;
  dependencies: Declaration[];
}
interface Provider {
  pattern: RegExp;
  inspect(text: string, file: string): Manifest;
}
const name = z.string().min(1);
const attributes = z.record(z.string(), z.unknown());

const npm: Provider = {
  pattern: /(^|\/)package\.json$/,
  inspect(text) {
    const json = attributes.parse(JSON.parse(text));
    const dependencies = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'].flatMap(key => {
      const versions = z.record(name, name).parse(json[key] ?? {});
      return Object.entries(versions).map(([dep, version]) => {
        const alias = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(version);
        if (alias) return { name: alias[1], alias: dep };
        return { name: dep, local: version.startsWith('file:') ? name.parse(version.slice(5)) : undefined };
      });
    });
    return { name: name.optional().parse(json.name), dependencies };
  },
};

const composer: Provider = {
  pattern: /(^|\/)composer\.json$/,
  inspect(text) {
    const json = attributes.parse(JSON.parse(text));
    const dependencies = ['require', 'require-dev'].flatMap(key =>
      Object.keys(z.record(name, name).parse(json[key] ?? {})).filter(dep => dep.includes('/')).map(dep => ({ name: dep })));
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
          dependencies.push({ name: source, alias: source === dep ? undefined : dep, local: name.optional().parse(table.path) });
        }
      }
    }
    return { name: pkg && name.parse(pkg.name), dependencies };
  },
};

const python: Provider = {
  pattern: /(^|\/)(pyproject\.toml|requirements[^/]*\.txt)$/,
  inspect(text, file) {
    const toml = file.endsWith('pyproject.toml') ? parse(text) : undefined;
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
    if (block) throw new Error('Unclosed require block');
    return { name: name.parse(/^\s*module\s+(\S+)/m.exec(text)?.[1]).replaceAll('"', ''), dependencies };
  },
};

function xml(text: string, file: string) {
  const parser = new SaxesParser({ xmlns: false });
  const dependencies: Declaration[] = [];
  const dotnet = file.endsWith('.csproj');
  const stack: string[] = [];
  let project: string | undefined;
  let content = '';
  parser.on('doctype', () => { throw new Error('Unsupported manifest doctype'); });
  parser.on('opentag', ({ name: element, attributes: a }) => {
    if (!stack.length && element !== (dotnet ? 'Project' : 'project')) throw new Error('Invalid project root');
    stack.push(element);
    content = '';
    if (element === 'PackageReference') dependencies.push({ name: name.parse(a.Include ?? a.Update) });
  });
  parser.on('text', value => { content += value; });
  parser.on('cdata', value => { content += value; });
  parser.on('closetag', () => {
    const element = stack.pop();
    if (element === 'artifactId' && stack.at(-1) === 'dependency') dependencies.push({ name: name.parse(content.trim()) });
    if ((dotnet && element === 'AssemblyName') || (!dotnet && element === 'artifactId' && stack.length === 1)) {
      project = name.parse(content.trim());
    }
    content = '';
  });
  parser.write(text).close();
  return { name: project, dependencies };
}

const providers: Record<NonNullable<Pack['manifest']>, Provider> = {
  npm, cargo, python, go, composer, dotnet: { pattern: /\.csproj$/, inspect: xml }, maven: { pattern: /(^|\/)pom\.xml$/, inspect: xml },
};

export function manifestPath(pack: Pack, file: string): boolean {
  return Boolean(pack.manifest && providers[pack.manifest].pattern.test(file));
}

export async function manifests(pack: Pack, cwd: string, paths: readonly string[]) {
  const result = new Map<string, Manifest>();
  if (!pack.manifest) return result;
  const provider = providers[pack.manifest];
  for (const path of paths.filter(path => provider.pattern.test(path))) {
    try {
      result.set(path, provider.inspect(await readFile(join(cwd, relativePath.parse(path)), 'utf8'), path));
    } catch (error) {
      throw new Error(`Invalid manifest ${path}: ${String(error)}`, { cause: error });
    }
  }
  return result;
}

export function localDependency(decl: Declaration, manifest: string, all: Map<string, Manifest>) {
  if (!decl.local) return false;
  const target = posix.normalize(posix.join(posix.dirname(manifest), decl.local));
  return !decl.local.startsWith('/') && [...all.keys()].some(path => posix.dirname(path) === target);
}
