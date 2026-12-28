import { parse } from 'smol-toml';
import { z } from 'zod';
import { preservesPosixMode } from '../../platform.ts';
import { attributes, defineAdapter, envReference, nonEmpty } from './shared.ts';

const pythonBin = preservesPosixMode() ? 'python3' : 'python';

function parsePyproject(text: string) {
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

export const pythonAdapter = defineAdapter({
  id: 'python',
  extensions: 'py pyi pyw',
  aliases: 'py python3',
  ignorePatterns: ['__pycache__/', '.pytest_cache/', '*.pyc', '.mypy_cache/', '.ruff_cache/'],
  build: {
    workspace: `${pythonBin} -m compileall -q .`,
    unit: `${pythonBin} -m compileall -q "${envReference('RAA_UNIT_PATH')}"`,
  },
  test: {
    workspace: `${pythonBin} -m pytest`,
    unit: `${pythonBin} -m pytest "${envReference('RAA_UNIT_PATH')}"`,
  },
  scip: {
    command: 'scip-python',
    metadataFiles: ['pyproject.toml', 'setup.cfg', 'setup.py', 'pyrightconfig.json'],
  },
  lockfile: {
    files: ['poetry.lock', 'uv.lock', 'Pipfile.lock'],
  },
  dependencies: {
    matches: file => /(^|\/)(pyproject\.toml|requirements[^/]*\.txt)$/.test(file),
    normalizeName: name => name.toLowerCase().replace(/[-_.]+/g, '-'),
    parse(text, file) {
      if (file.endsWith('pyproject.toml')) return parsePyproject(text);
      const dependencies = text.split('\n')
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#') && !line.startsWith('-'))
        .flatMap(item => {
          const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(item);
          return match ? [{ name: match[1] }] : [];
        });
      return { dependencies };
    },
  },
  env: {
    cache: { PIP_CACHE_DIR: 'pip' },
    offline: { PIP_NO_INDEX: '1' },
    localBinDirs: preservesPosixMode() ? ['.venv/bin', 'venv/bin'] : ['.venv/Scripts', 'venv/Scripts'],
  },
});
