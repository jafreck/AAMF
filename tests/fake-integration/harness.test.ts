import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { schema } from '../../src/configuration.ts';
import { result } from '../../src/contracts.ts';
import { accounting, env, pass, work } from '../shared/agent.ts';
import { fixture } from '../shared/ledger.ts';
import { activeSlots, foreignKeyViolations, pendingConfirmations, repairExclusionCount, repairProbes } from '../shared/ledger-probes.ts';
import { createFakeAgent, loadRecordingSuite, writeRecordingSuite } from './harness/index.ts';

it('records configured model routes, prompts, and round-trippable semantic recordings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-fake-agent-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const spec = schema.parse({
    projectName: 'fake-agent-demo',
    source: { language: 'typescript', path: 'source' },
    target: { language: 'javascript', outputPath: 'target' },
    agents: { byRole: { implementer: { model: 'routed-model' } } },
  });
  const agent = createFakeAgent({ spec, handler: () => result.parse(pass) });
  await expect(agent.dispatch(work, env, accounting)).resolves.toMatchObject(pass);
  expect(agent.calls).toHaveLength(1);
  expect(agent.calls[0].model).toBe('routed-model');
  expect(agent.calls[0].request.work.role).toBe(work.role);

  await writeRecordingSuite(dir, {
    schemaVersion: 1,
    name: 'captured-demo',
    sourceLanguage: 'typescript',
    targetLanguage: 'javascript',
  }, agent.toRecordedSteps());
  const suite = await loadRecordingSuite(dir);
  await expect(suite.dispatch(spec)({ ...work, context: 'changed text' }, env, accounting)).resolves.toMatchObject(pass);
});

it('exposes typed probes for unprojected ledger tables', () => {
  const { db } = fixture();
  expect(pendingConfirmations(db)).toEqual([]);
  expect(repairProbes(db)).toEqual([]);
  expect(repairExclusionCount(db)).toBe(0);
  expect(activeSlots(db)).toEqual([{ name: 'init' }]);
  expect(foreignKeyViolations(db)).toEqual([]);
});
