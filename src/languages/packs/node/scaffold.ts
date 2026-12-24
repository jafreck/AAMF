import type { Scaffolder } from '../../contract.ts';

export const npmScaffolder: Scaffolder = {
  generate(context) {
    const files = new Map(context.baseFiles);
    const coupled = new Map<string, string>();
    if (files.has('package.json') && !files.has('package-lock.json') && !files.has('npm-shrinkwrap.json')
      && !files.has('pnpm-lock.yaml') && !files.has('yarn.lock')) {
      const pkg = JSON.parse(files.get('package.json')!);
      if (!['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'workspaces'].some(key => key in pkg)) {
        const root = { name: pkg.name, version: pkg.version };
        files.set('package-lock.json', `${JSON.stringify({ ...root, lockfileVersion: 3, requires: true, packages: { '': root } }, null, 2)}\n`);
        coupled.set('package-lock.json', 'package.json');
      }
    }
    return { files, coupled };
  },
};
