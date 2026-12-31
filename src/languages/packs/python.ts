import { parse } from 'smol-toml';
import { z } from 'zod';
import { preservesPosixMode } from '../../platform.ts';
import type { DependencyEntry } from '../contract.ts';
import { attributes, defineAdapter, nonEmpty } from './shared.ts';

const pythonBin = preservesPosixMode() ? 'python3' : 'python';

function parsePyproject(text: string) {
  const toml = parse(text);
  const project = attributes.parse(toml.project ?? {});
  const depGroups = attributes.parse(toml['dependency-groups'] ?? {});
  const groupSpecs = Object.values(depGroups).flatMap(entries =>
    Array.isArray(entries) ? entries.filter((item): item is string => typeof item === 'string' && item.length > 0) : [],
  );
  const specs = [
    ...z.array(nonEmpty).parse(project.dependencies ?? []),
    ...Object.values(z.record(nonEmpty, z.array(nonEmpty)).parse(project['optional-dependencies'] ?? {})).flat(),
    ...z.array(nonEmpty).parse(attributes.parse(toml['build-system'] ?? {}).requires ?? []),
    ...groupSpecs,
  ];
  const dependencies: DependencyEntry[] = specs.map(item => ({
    name: nonEmpty.parse(/^[\w][\w.-]*/.exec(item)?.[0]),
  }));
  const tool = attributes.parse(toml.tool ?? {});
  const poetry = attributes.parse(tool.poetry ?? {});
  const addPoetrySpec = (dep: string, val: unknown) => {
    if (typeof val === 'string') {
      nonEmpty.parse(val);
      dependencies.push({ name: dep });
      return;
    }
    const entry = attributes.parse(val);
    const local = nonEmpty.optional().parse(entry.path);
    dependencies.push(local ? { name: dep, local } : { name: dep });
  };
  const collectPoetryDeps = (table: unknown) => {
    if (table === undefined) return;
    for (const [dep, val] of Object.entries(attributes.parse(table))) {
      if (dep.toLowerCase() === 'python') continue;
      if (Array.isArray(val)) {
        for (const item of val) addPoetrySpec(dep, item);
      } else {
        addPoetrySpec(dep, val);
      }
    }
  };
  collectPoetryDeps(poetry.dependencies);
  collectPoetryDeps(poetry['dev-dependencies']);
  const poetryGroups = z.record(nonEmpty, attributes).parse(poetry.group ?? {});
  for (const group of Object.values(poetryGroups)) {
    collectPoetryDeps(group.dependencies);
  }
  const name = nonEmpty.optional().parse(project.name) ?? nonEmpty.optional().parse(poetry.name);
  return { name, dependencies };
}

export const pythonAdapter = defineAdapter({
  id: 'python',
  extensions: 'py pyi pyw',
  aliases: 'py python3',
  ignorePatterns: ['__pycache__/', '.pytest_cache/', '*.pyc', '.mypy_cache/', '.ruff_cache/'],
  build: {
    workspace: `${pythonBin} -m compileall -q .`,
    unit: `${pythonBin} -m compileall -q "{unitPath}"`,
  },
  test: {
    workspace: `${pythonBin} -m pytest`,
    unit: `${pythonBin} -m pytest "{unitPath}"`,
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
    sharedCache: { PIP_CACHE_DIR: 'pip' },
    offline: { PIP_NO_INDEX: '1' },
    localBinDirs: preservesPosixMode() ? ['.venv/bin', 'venv/bin'] : ['.venv/Scripts', 'venv/Scripts'],
  },
});
