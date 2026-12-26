import { repository } from '../shared/migration.ts';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { createBackend } from '../../src/backend.ts';
import * as knowledge from '../../src/knowledge/index.ts';
import * as preflight from '../../src/preflight.ts';
import { database, migrate, retrySettings } from '../../src/run.ts';
import { schema } from '../../src/spec.ts';
import { checkpoint, recordCheckpoint, recordSource } from '../../src/state/checkpoints.ts';
import { completeStep, startStep } from '../../src/state/execution.ts';
import { runIdentity } from '../../src/state/operator.ts';
import { readFacts } from '../../src/state/read-model.ts';
import { claim, finish, open } from '../../src/state/schema.ts';

function setup() {
  const spec = schema.parse({
    projectName: 'test', source: { language: 'typescript', path: resolve('source') },
    target: { language: 'javascript', outputPath: resolve('target') }, pipeline: { stateDir: resolve('state') },
  });
  const adapters = {
    index: async () => ({
      fingerprint: 'source', root: spec.source.path, overview: 'main', files: ['main.ts'], context: async () => 'main',
    }),
  };
  return { spec, file: database(spec), adapters, signal: new AbortController().signal };
}

it('cancels before acceptance, releases ownership and resumes with no invented decisions', async () => {
  const { spec, adapters, file, signal } = setup();
  const stop = new AbortController();
  await expect(migrate(spec, 'run', 'init', stop.signal, {
    ...adapters,
    index: async () => {
      stop.abort();
      return adapters.index();
    },
  })).rejects.toThrow();
  {
    using db = open(file, true);
    expect(runIdentity(db)?.owner).toBeNull();
    expect(readFacts(db).sessions[0]?.outcome).toBe('cancelled');
    expect(checkpoint(db, 'init')).toBeUndefined();
  }
  const init = await migrate(spec, 'resume', 'init', signal, adapters);
  expect(init.name).toBe('init');
  expect((await migrate(spec, { rewind: 'init' }, 'init', signal, adapters)).name).toBe('init');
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
    expect(readFacts(db).sessions).toHaveLength(1);
  }
});

it('reuses a bound source manifest on resume and rewind, and falls back to indexing when reuse returns null', async () => {
  const { spec, file, signal } = setup();
  const manifest = '{"bound":true}';
  const fingerprint = createHash('sha256').update(manifest).digest('hex');
  const source = {
    fingerprint, root: spec.source.path, overview: 'main', files: ['main.ts'], context: async () => 'main',
  };
  {
    using db = open(file);
    const writer = claim(db, spec);
    const rev = await repository(spec).git.initial();
    await repository(spec).git.pin(rev);
    recordSource(writer, { fingerprint, baseline: null, manifest });
    const step = startStep(writer, { stage: 0, kind: 'init', name: 'init', base: rev });
    completeStep(writer, step.id, { result: rev });
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev, stepId: step.id });
    finish(writer, 'paused');
  }
  const reuseSpy = vi.spyOn(knowledge, 'reuseSource').mockResolvedValue(source);
  const indexSpy = vi.spyOn(knowledge, 'indexSource').mockResolvedValue(source);
  const manifestSpy = vi.spyOn(knowledge, 'sourceManifest').mockReturnValue(manifest);
  const releaseSpy = vi.spyOn(knowledge, 'releaseSource').mockResolvedValue();

  const resumed = await migrate(spec, 'resume', 'init', signal);
  expect(resumed.name).toBe('init');
  expect(reuseSpy).toHaveBeenCalledWith(spec, { fingerprint, manifest }, signal);
  expect(indexSpy).not.toHaveBeenCalled();
  expect(releaseSpy).toHaveBeenCalledWith(source);

  const rewound = await migrate(spec, { rewind: 'init' }, 'init', signal);
  expect(rewound.name).toBe('init');
  expect(reuseSpy).toHaveBeenCalledTimes(2);
  expect(indexSpy).not.toHaveBeenCalled();

  reuseSpy.mockResolvedValueOnce(null);
  await migrate(spec, 'resume', 'init', signal);
  expect(indexSpy).toHaveBeenCalledTimes(1);
  expect(manifestSpy).toHaveBeenCalledWith(source);

  const customIndex = vi.fn(async () => source);
  await migrate(spec, 'resume', 'init', signal, { index: customIndex });
  expect(reuseSpy).toHaveBeenCalledTimes(3);
  expect(customIndex).toHaveBeenCalledTimes(1);

  reuseSpy.mockRejectedValueOnce(new Error('Source identity changed'));
  await expect(migrate(spec, 'resume', 'init', signal)).rejects.toThrow(/Source identity changed/);
  {
    using db = open(file, true);
    expect(runIdentity(db)?.owner).toBeNull();
    const outcomes = [...readFacts(db).sessions].sort((a, b) => a.started - b.started).map(row => row.outcome);
    expect(outcomes.at(-1)).toBe('failed');
  }
});

it('falls back to indexing when a bound run has no stored manifest', async () => {
  const { spec, file, signal } = setup();
  const source = {
    fingerprint: 'source', root: spec.source.path, overview: 'main', files: ['main.ts'], context: async () => 'main',
  };
  {
    using db = open(file);
    const writer = claim(db, spec);
    const rev = await repository(spec).git.initial();
    await repository(spec).git.pin(rev);
    recordSource(writer, { fingerprint: 'source', baseline: null });
    const step = startStep(writer, { stage: 0, kind: 'init', name: 'init', base: rev });
    completeStep(writer, step.id, { result: rev });
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev, stepId: step.id });
    finish(writer, 'paused');
  }
  const reuseSpy = vi.spyOn(knowledge, 'reuseSource');
  const indexSpy = vi.spyOn(knowledge, 'indexSource').mockResolvedValue(source);
  vi.spyOn(knowledge, 'releaseSource').mockResolvedValue();

  await migrate(spec, 'resume', 'init', signal);
  expect(reuseSpy).not.toHaveBeenCalled();
  expect(indexSpy).toHaveBeenCalledTimes(1);
});
