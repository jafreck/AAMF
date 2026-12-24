import { mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { schema } from '../../src/configuration.ts';
import { materialize } from '../../src/agents/roles.ts';
import { loadRecordingSuite, writeRecordingSuite } from './harness/recordings.ts';
import { accounting, env, pass, work } from '../shared/agent.ts';

async function tempSuite() {
  const dir = await mkdtemp(resolve('.recording-suite-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

it('defaults to strict promptHash matching and rejects changed prompts', async () => {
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

it('supports opt-in semantic matching per suite', async () => {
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
    matching: 'semantic',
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
