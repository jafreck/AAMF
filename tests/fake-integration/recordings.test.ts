import '../shared/migration.ts';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { schema } from '../../src/configuration.ts';
import { materialize } from '../../src/agents/roles.ts';
import { database, migrate } from '../../src/run.ts';
import { required } from '../../src/state/identity.ts';
import { readFacts } from '../../src/state/read-facts.ts';
import { open } from '../../src/state/schema.ts';
import { repository } from '../shared/migration.ts';
import { loadRecordingSuite, writeRecordingSuite } from './harness/recordings.ts';
import { accounting, env, pass, work } from '../shared/agent.ts';

async function tempSuite() {
  const dir = await mkdtemp(resolve('.recording-suite-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

it('defaults to semantic matching and tolerates changed prompt text', async () => {
  const dir = await tempSuite();
  const spec = schema.parse({
    projectName: 'demo',
    source: { language: 'typescript', path: 'source' },
    target: { language: 'javascript', outputPath: 'target' },
  });
  const promptHash = materialize(spec, work).promptHash;
  await writeRecordingSuite(dir, {
    schemaVersion: 1,
    name: 'semantic-demo',
    sourceLanguage: 'typescript',
    targetLanguage: 'javascript',
  }, [{
    schemaVersion: 1,
    id: 'step-1',
    match: { role: work.role, job: work.job, stage: work.stage, scope: [...work.scope], promptHash },
    result: pass,
    files: {},
    usage: {},
  }]);
  const suite = await loadRecordingSuite(dir);
  await expect(suite.dispatch(spec)({ ...work, context: 'edited prompt' }, env, accounting))
    .resolves.toMatchObject(pass);
});

it('supports opt-in strict promptHash matching per suite', async () => {
  const dir = await tempSuite();
  const spec = schema.parse({
    projectName: 'demo',
    source: { language: 'typescript', path: 'source' },
    target: { language: 'javascript', outputPath: 'target' },
  });
  const promptHash = materialize(spec, work).promptHash;
  await writeRecordingSuite(dir, {
    schemaVersion: 1,
    name: 'strict-demo',
    sourceLanguage: 'typescript',
    targetLanguage: 'javascript',
    matching: 'promptHash',
  }, [{
    schemaVersion: 1,
    id: 'step-1',
    match: { role: work.role, job: work.job, stage: work.stage, scope: [...work.scope], promptHash },
    result: pass,
    files: {},
    usage: { input: 10, output: 5 },
  }]);
  const suite = await loadRecordingSuite(dir);
  await expect(suite.dispatch(spec)(work, env, accounting)).resolves.toMatchObject(pass);
  await expect(suite.dispatch(spec)({ ...work, context: 'edited prompt' }, env, accounting))
    .rejects.toThrow(/Missing recorded step for promptHash/);
});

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
  expect(required(db)).toEqual(final);
  expect(final.name).toBe('final');
  expect(readFacts(db).witnesses.filter(item => item.acceptance === final.id).map(item => item.obligation))
    .toEqual(['behavior']);
  expect(repository(spec).show(final.commit, 'src/index.js')).toBe('export const answer = 42;\n');
});
