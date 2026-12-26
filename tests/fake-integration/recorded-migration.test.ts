import '../shared/migration.ts';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { schema } from '../../src/configuration.ts';
import { database, migrate } from '../../src/run.ts';
import { latestCheckpoint } from '../../src/state/checkpoints.ts';
import { readFacts } from '../../src/state/read-model.ts';
import { open } from '../../src/state/schema.ts';
import { repository } from '../shared/migration.ts';
import { loadRecordingSuite } from './harness/recordings.ts';

it('runs a full end-to-end migration from a checked-in semantic recording suite', async () => {
  const realFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const sourceSuiteDir = resolve('tests/fake-integration/recordings/basic-module');
  const dir = await mkdtemp(resolve('.recorded-migration-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const suiteDir = join(dir, 'suite');
  await mkdir(join(suiteDir, 'steps'), { recursive: true });
  await writeFile(join(suiteDir, 'suite.json'), await realFs.readFile(join(sourceSuiteDir, 'suite.json'), 'utf8'));
  for (const name of await realFs.readdir(join(sourceSuiteDir, 'steps'))) {
    await writeFile(join(suiteDir, 'steps', name), await realFs.readFile(join(sourceSuiteDir, 'steps', name), 'utf8'));
  }
  const spec = schema.parse({
    projectName: 'convergence',
    source: { language: 'javascript', path: join(dir, 'source') },
    target: { language: 'javascript', outputPath: join(dir, 'target') },
    pipeline: { stateDir: join(dir, 'state') },
  });
  await mkdir(spec.source.path, { recursive: true });
  const suite = await loadRecordingSuite(suiteDir);
  const final = await migrate(spec, 'run', 'final', new AbortController().signal, {
    checkedDispatch: suite.dispatch(spec),
    index: async () => ({
      fingerprint: 'source',
      root: spec.source.path,
      overview: 'library',
      files: ['old.js'],
      context: async () => 'export const answer = 42;',
    }),
    verify: async subject => [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }],
  });
  using db = open(database(spec), true);
  expect(latestCheckpoint(db)).toEqual(final);
  expect(final.name).toBe('final');
  const facts = readFacts(db);
  expect(facts.checkpoints.map(c => c.name)).toEqual([
    'init', 'plan', 'skeleton', 'unit:lib', 'oracle', 'verified', 'final',
  ]);
  expect(facts.unitStates).toMatchObject([{ unitId: 'lib', phase: 'done' }]);
  expect(facts.taskStates).toMatchObject([{ unitId: 'lib', taskId: 'library', status: 'done' }]);
  expect(repository(spec).show(final.commit, 'src/index.js')).toBe('export const answer = 42;\n');
});
