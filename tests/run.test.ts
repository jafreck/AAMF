import './helpers/migration.ts';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { database, migrate, retrySettings } from '../src/run.ts';
import { schema } from '../src/spec.ts';
import { accepted } from '../src/state/facts.ts';
import { runIdentity } from '../src/state/operator.ts';
import { open } from '../src/state/schema.ts';

function setup() {
  const spec = schema.parse({
    projectName: 'test', source: { language: 'typescript', path: resolve('source') },
    target: { language: 'javascript', outputPath: resolve('target') }, pipeline: { stateDir: resolve('state') },
  });
  const adapters = { index: async () => ({
    fingerprint: 'source', root: spec.source.path, overview: 'main', files: ['main.ts'], context: async () => 'main',
  }) };
  return { spec, file: database(spec), adapters, signal: new AbortController().signal };
}

it('cancels before acceptance, releases ownership and resumes with no invented decisions', async () => {
  const { spec, adapters, file, signal } = setup();
  const stop = new AbortController();
  await expect(migrate(spec, 'run', 'init', stop.signal, { ...adapters, index: async () => {
    stop.abort();
    return adapters.index();
  } })).rejects.toThrow();
  {
    using db = open(file, true);
    expect(runIdentity(db)?.owner).toBeNull();
    expect(db.prepare('SELECT outcome FROM sessions').get()?.outcome).toBe('cancelled');
    expect(accepted(db, 'init')).toBeUndefined();
  }
  const init = await migrate(spec, 'resume', 'init', signal, adapters);
  expect(init.name).toBe('init');
  expect((await migrate(spec, { rewind: 'init' }, 'init', signal, adapters)).id).toBe(init.id);
});

it('overrides model routing and appends guidance for the retry session only', () => {
  const original = setup().spec;
  original.agents.byRole.implementer = { model: 'old' };
  original.agents.retryEscalation = { model: 'old-escalation', onAttempt: 2 };
  original.guidance.push('first');
  const next = retrySettings(original, { retry: 'port', model: 'new', guidance: ['second'] });
  expect(next.agents.byRole.implementer?.model).toBe('new');
  expect(next.agents.retryEscalation?.model).toBe('new');
  expect(next.agents.tiers.balanced?.model).toBe('new');
  expect(next.guidance).toEqual(['first', 'second']);
  expect(original.agents.byRole.implementer.model).toBe('old');
  expect(original.guidance).toEqual(['first']);
});
