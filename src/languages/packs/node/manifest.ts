import { z } from 'zod';
import type { ManifestAdapter } from '../../contract.ts';
import { attributes, nonEmpty } from '../shared.ts';

export const npmManifest: ManifestAdapter = {
  id: 'npm',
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
};
