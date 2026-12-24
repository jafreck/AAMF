import '../shared/migration.ts';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { createBackend } from '../../src/backend.ts';
import * as knowledge from '../../src/knowledge/index.ts';
import * as preflight from '../../src/preflight.ts';
import { database, migrate, retrySettings } from '../../src/run.ts';
import { schema } from '../../src/spec.ts';
import { accepted } from '../../src/state/identity.ts';
import { runIdentity } from '../../src/state/operator.ts';
import { open } from '../../src/state/schema.ts';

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

it('overrides model routing without folding retry guidance into planning guidance', () => {
  const original = setup().spec;
  original.agents.byRole.implementer = { model: 'old' };
  original.agents.retryEscalation = { model: 'old-escalation', onAttempt: 2 };
  original.guidance.push('first');
  const next = retrySettings(original, { retry: 'port', model: 'new', guidance: ['second'] });
  expect(next.agents.byRole.implementer?.model).toBe('new');
  expect(next.agents.retryEscalation?.model).toBe('new');
  expect(next.agents.tiers.balanced?.model).toBe('new');
  expect(next.guidance).toEqual(['first']);
  expect(original.agents.byRole.implementer.model).toBe('old');
  expect(original.guidance).toEqual(['first']);
});

it('previews an existing run explicitly without claiming a session or initializing a missing ledger', async () => {
  const { spec, adapters, file, signal } = setup();
  vi.spyOn(preflight, 'checkPaths').mockResolvedValue({
    source: { existing: spec.source.path, path: spec.source.path },
    target: { existing: spec.target.outputPath, path: spec.target.outputPath },
    state: { existing: spec.pipeline.stateDir, path: spec.pipeline.stateDir },
  });
  vi.spyOn(knowledge, 'probeSource').mockResolvedValue({ files: ['main.ts'], indexers: [] });
  const backend = createBackend().open(spec);
  expect(await backend.run({ dryRun: true })).toMatchObject({ mode: 'Dry-run', executed: false });
  expect(existsSync(file)).toBe(false);
  await migrate(spec, 'run', 'init', signal, adapters);
  {
    using db = open(file, true);
    const before = runIdentity(db);
    expect(before?.owner).toBeNull();
    const preview = await backend.run({ plan: true });
    expectTypeOf(preview.revision).toEqualTypeOf<number | undefined>();
    expect(preview).toMatchObject({ mode: 'Dry-run', executed: false, revision: before?.revision, head: { name: 'init' } });
    expect(runIdentity(db)).toEqual(before);
    expect(db.prepare('SELECT count(*) n FROM sessions').get()?.n).toBe(1);
  }
});
