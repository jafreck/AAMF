import { parse } from 'smol-toml';
import { z } from 'zod';
import type { ManifestAdapter, ParsedManifest } from '../../contract.ts';
import { attributes, nonEmpty } from '../shared.ts';

function parsePyproject(text: string): ParsedManifest {
  const toml = parse(text);
  const project = attributes.parse(toml.project ?? {});
  const specs = [
    ...z.array(nonEmpty).parse(project.dependencies ?? []),
    ...Object.values(z.record(nonEmpty, z.array(nonEmpty)).parse(project['optional-dependencies'] ?? {})).flat(),
    ...z.array(nonEmpty).parse(attributes.parse(toml['build-system'] ?? {}).requires ?? []),
  ];
  const dependencies = specs.map(item => ({ name: nonEmpty.parse(/^[\w][\w.-]*/.exec(item)?.[0]) }));
  return { name: nonEmpty.optional().parse(project.name), dependencies };
}

export const pythonManifest: ManifestAdapter = {
  id: 'python',
  supportsWorkspaceDependencies: true,
  matches: file => /(^|\/)(pyproject\.toml|requirements[^/]*\.txt)$/.test(file),
  normalizeName: name => name.toLowerCase().replace(/[-_.]+/g, '-'),
  parse(text, file) {
    if (file.endsWith('pyproject.toml')) return parsePyproject(text);
    const dependencies = text.split('\n')
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#'))
      .map(item => ({ name: nonEmpty.parse(/^[\w][\w.-]*/.exec(item)?.[0]) }));
    return { dependencies };
  },
};
