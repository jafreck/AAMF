import { posix } from 'node:path';
import { stringify } from 'smol-toml';
import { path } from '../../../contracts.ts';
import { packageIdentifier, templateScaffold, type Scaffolder } from '../../contract.ts';

const rustLints = {
  rust: { unsafe_code: 'forbid' },
  clippy: { todo: 'deny', unimplemented: 'deny', allow_attributes: 'deny' },
};

export const rustScaffolder: Scaffolder = {
  generate(context) {
    if (context.customFiles) return templateScaffold(context);
    const files = new Map(context.baseFiles);
    const coupled = new Map<string, string>();
    const units = [...context.units].sort((a, b) => a.root < b.root ? -1 : a.root > b.root ? 1 : 0);
    const members = units.filter(unit => unit.root !== '.').map(unit => path.parse(unit.root));
    if (!units.some(unit => unit.root === '.')) files.delete('src/lib.rs');
    const packages = units.map(unit => ({ name: packageIdentifier(unit.id), version: '0.1.0' }));
    if (new Set(packages.map(pkg => pkg.name)).size !== packages.length) throw new Error('Duplicate Cargo package names');
    const workspace = { members, resolver: '3', lints: rustLints };
    files.set('Cargo.toml', stringify({ workspace }));
    for (const [i, unit] of units.entries()) {
      const pkg = { ...packages[i], edition: '2024' };
      const root = unit.root;
      files.set(posix.join(root, 'Cargo.toml'), stringify(
        root === '.'
          ? { workspace, package: pkg, lints: { workspace: true } }
          : { package: pkg, lints: { workspace: true } },
      ));
      files.set(posix.join(root, 'src/lib.rs'), '#![forbid(unsafe_code)]\n//! Public library API.\n');
    }
    files.set('Cargo.lock', stringify({ version: 4, package: packages }));
    coupled.set('Cargo.lock', 'Cargo.toml');
    return { files, coupled };
  },
};
