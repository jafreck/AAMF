import { parse } from 'smol-toml';
import { z } from 'zod';
import type { ManifestAdapter, ManifestDeclaration } from '../../contract.ts';
import { attributes, nonEmpty } from '../shared.ts';

export const cargoManifest: ManifestAdapter = {
  id: 'cargo',
  supportsWorkspaceDependencies: true,
  matches: file => /(^|\/)Cargo\.toml$/.test(file),
  normalizeName: name => name.toLowerCase().replaceAll('_', '-'),
  parse(text) {
    const toml = parse(text);
    const pkg = attributes.optional().parse(toml.package);
    const workspace = attributes.optional().parse(toml.workspace);
    if (!pkg && !workspace) throw new Error('Cargo manifest missing package or workspace');
    const targets = z.record(nonEmpty, attributes).parse(toml.target ?? {});
    const dependencies: ManifestDeclaration[] = [];
    for (const section of [toml, workspace, ...Object.values(targets)]) {
      if (!section) continue;
      for (const key of ['dependencies', 'dev-dependencies', 'build-dependencies']) {
        for (const [dep, value] of Object.entries(attributes.parse(section[key] ?? {}))) {
          const table = typeof value === 'string' ? {} : attributes.parse(value);
          const source = nonEmpty.parse(table.package ?? dep);
          dependencies.push({ name: source, alias: source === dep ? undefined : dep, local: nonEmpty.optional().parse(table.path) });
        }
      }
    }
    return { name: pkg && nonEmpty.parse(pkg.name), dependencies };
  },
};
