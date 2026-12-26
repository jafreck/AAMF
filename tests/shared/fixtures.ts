import { parseConfig, type Spec } from '../../src/config.ts';
import { digest, type Plan, type Source } from '../../src/contracts.ts';

export function makeSpec(root: string, overrides: Record<string, unknown> = {}): Spec {
  return parseConfig({
    name: 'sample',
    stateDir: `${root}/state`,
    source: {
      path: `${root}/source`,
      languages: ['typescript'],
    },
    target: {
      path: `${root}/target`,
      language: 'javascript',
    },
    ...overrides,
  }, root);
}

export function makeSource(root: string, files: Record<string, string>): Source {
  const names = Object.keys(files).sort();
  return {
    fingerprint: digest('fake-source', files),
    root: `${root}/source`,
    files: names,
    overview: JSON.stringify({
      files: Object.fromEntries(names.map(name => [name, files[name].split('\n').length])),
      entryPoints: [],
      declarations: {},
      modules: [],
      cycles: [],
      seams: [],
      unresolved: [],
    }),
    async context(requested) {
      return JSON.stringify(requested.map(file => ({ file, text: files[file] ?? '' })));
    },
  };
}

export function makeMultiUnitPlan(): Plan {
  return {
    architecture: 'Two independent leaf units (alpha, beta) feeding a top-level app unit.',
    skippedSources: [],
    units: [
      {
        id: 'alpha',
        root: 'src/alpha',
        contract: 'Provides alpha utilities',
        dependsOn: [],
        tasks: [
          {
            id: 'alpha-a',
            description: 'Implement alpha part A',
            sources: ['a.ts'],
            paths: ['src/alpha/a.js'],
            dependsOn: [],
          },
          {
            id: 'alpha-b',
            description: 'Implement alpha part B',
            sources: ['b.ts'],
            paths: ['src/alpha/b.js'],
            dependsOn: [],
          },
        ],
      },
      {
        id: 'beta',
        root: 'src/beta',
        contract: 'Provides beta utilities',
        dependsOn: [],
        tasks: [
          {
            id: 'beta-c',
            description: 'Implement beta part C',
            sources: ['c.ts'],
            paths: ['src/beta/c.js'],
            dependsOn: [],
          },
        ],
      },
      {
        id: 'app',
        root: 'src/app',
        contract: 'Wires alpha and beta together',
        dependsOn: ['alpha', 'beta'],
        tasks: [
          {
            id: 'app-main',
            description: 'Implement app entry',
            sources: ['main.ts'],
            paths: ['src/app/main.js'],
            dependsOn: [],
          },
        ],
      },
    ],
  };
}
