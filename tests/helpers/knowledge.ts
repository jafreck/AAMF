import { join } from 'node:path';
import { proposal, type Source } from '../../src/contracts.ts';
import { schema } from '../../src/spec.ts';

export function config(dir = '.') {
  return schema.parse({
    projectName: 'fixture',
    source: { path: dir, language: 'ts', exclude: ['ignored.ts'] },
    target: { outputPath: join(dir, 'output'), language: 'go' },
    pipeline: { stateDir: join(dir, 'state'), maxLinesPerTask: 2 },
  });
}

export const source: Source = {
  fingerprint: 'fixture', root: '.', files: ['lib/a.ts', 'b.ts'], overview: '', async context() { return ''; },
};

export function plan() {
  return proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'], documentation: ['docs/usage.md'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    units: [{
      id: 'pkg', root: 'pkg', contract: 'library API', mode: 'serial',
      tasks: [
        { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a'], description: 'library' },
        { id: 'b', sources: ['b.ts'], paths: ['pkg/b.go'], description: 'API', obligations: ['compute'] },
      ],
    }],
  });
}
