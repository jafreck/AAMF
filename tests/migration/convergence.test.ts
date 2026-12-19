import { fixture, finding } from '../helpers/scripted-migration.ts';
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { result } from '../../src/contracts.ts';
import * as knowledge from '../../src/knowledge/index.ts';
import { accepted, required } from '../../src/state/facts.ts';
import * as roundsState from '../../src/state/rounds.ts';

it('bounds large parity shards without losing a deletion, splitting a patch, or repeating completed discovery', async () => {
  const f = await fixture();
  f.plan.units[0].publicBoundary = true;
  f.spec.target.commands.unitBoundaryCheck = 'check-api';
  const deleted = 'src/index.js';
  const changes = new Map(Array.from({ length: 4 }, (_, i) =>
    [`src/new-${i}.js`, `// ${'界'.repeat(15_000)} end ${i}\n`] as const));
  const checks: string[] = [];
  f.hooks.workspace = async subject => {
    expect(subject.units).toMatchObject([{ id: 'lib', publicBoundary: true }]);
    checks.push(subject.scope);
    const passed = !existsSync(join(subject.cwd, deleted));
    return [{ name: 'behavior', passed, diagnostics: '', durationMs: 1, findings: passed ? [] : [finding('src')] }];
  };
  f.hooks.resolver = async (_, env) => {
    await rm(join(env.cwd, deleted));
    for (const [file, text] of changes) await writeFile(join(env.cwd, file), text);
    return result.parse({ status: 'pass', summary: 'replaced module', outputFiles: [deleted, ...changes.keys()] });
  };
  const paths: string[] = [];
  let interrupt = true;
  f.hooks.shard = async a => {
    const { shard, sourceParity } = JSON.parse(a.instructions) as { shard: string; sourceParity: Record<string, string> };
    expect(Buffer.byteLength(JSON.stringify(a))).toBeLessThan(120 * 1024);
    if (shard.startsWith('workspace') && a.job === 'discovery') {
      const [entries, ...patches] = a.evidence!.split('\n');
      expect(JSON.parse(entries).map(([file]: [string]) => file)).toEqual(a.scope);
      for (const item of patches) {
        const { key, patch, delta } = JSON.parse(item);
        expect(sourceParity[key]).toBe(delta.path);
        expect(a.scope).toContain(delta.path);
        if (delta.path === deleted) {
          expect(delta.after).toBeNull();
          expect(patch).toContain('-implementer:src/index.js');
        } else expect(patch).toContain(`+${changes.get(delta.path)}`);
        paths.push(delta.path);
      }
    }
    if (interrupt && a.job === 'verdict' && shard.startsWith('workspace') && a.scope.includes('src/new-3.js')) {
      return result.parse({ status: 'pass', summary: 'skipped file', checkedFiles: [] });
    }
    return result.parse({ status: 'pass', summary: 'checked', checkedFiles: a.scope, witnessed: a.obligations,
      citations: a.obligations.map(id => ({ id, path: sourceParity[id] ?? a.scope[0], reason: 'Reviewed patch' })) });
  };
  await expect(f.run('verified')).rejects.toThrow(/Invalid verdict coverage/);
  interrupt = false;
  const verified = await f.run('verified', 'resume');
  expect(paths.sort()).toEqual([deleted, ...changes.keys()].sort());
  expect(checks).toContain('workspace');
  expect(checks).toContain('cold');
  using db = f.db();
  const owners = db.prepare(`SELECT obligation,shard FROM shard_settlements WHERE attempt=? AND kind='review'`)
    .all(verified.attempt);
  expect(new Set(owners.map(row => row.obligation)).size).toBe(paths.length);
  expect(new Set(owners.map(row => row.shard)).size).toBeGreaterThan(1);
});

it('preserves confirmed repairs but rejects wrong-shard claims and citations against a different deliverable', async () => {
  const f = await fixture();
  const { source } = f.spec;
  source.assets.push({ path: 'original.bin', targetPath: 'fixture.bin', kind: 'binary', role: 'deliverable' });
  vi.spyOn(knowledge, 'readBoundFile').mockImplementation(async (_, file) => {
    expect(file).toBe('original.bin');
    return { bytes: Buffer.from([0, 255, 17]), executable: false };
  });
  let wrongOwner = true;
  f.hooks.shard = async (a, env) => {
    const { shard, sourceParity } = JSON.parse(a.instructions) as { shard: string; sourceParity: Record<string, string> };
    const repaired = existsSync(join(env.cwd, 'left'));
    const answer = { status: 'pass', summary: 'inspected', checkedFiles: a.scope };
    if (!repaired && shard === 'unit:lib') {
      return result.parse({ ...answer, status: 'failed', findings: [{ ...finding('left'), obligations: ['behavior'] }] });
    }
    if (repaired && shard === 'workspace' && a.job === 'discovery' && wrongOwner) {
      return result.parse({ ...answer, witnessed: ['behavior'] });
    }
    const wrongPath = repaired && shard === 'workspace' && a.job === 'verdict' && !wrongOwner;
    return result.parse({ ...answer, witnessed: a.obligations, citations: a.obligations.map(id => ({
      id, path: wrongPath ? 'left' : sourceParity[id] ?? a.scope[0], reason: 'Inspected parity',
    })) });
  };
  await expect(f.run('verified')).rejects.toThrow(/Invalid discovery ownership for workspace/);
  {
    using db = f.db();
    expect(required(db).name).toBe('parity:1');
    expect(accepted(db, 'verified')).toBeUndefined();
    expect(db.prepare('SELECT shard,blockers FROM shard_reviews WHERE blockers>0').all()).toEqual([{ shard: 'unit:lib', blockers: 1 }]);
  }
  wrongOwner = false;
  await expect(f.run('verified', 'resume')).rejects.toThrow(/Missing checked citation/);
  delete f.hooks.shard;
  const verified = await f.run('verified', 'resume');
  expect(f.logs.filter(line => line === 'repair:left')).toHaveLength(1);
  using db = f.db();
  expect(db.prepare(`SELECT count(*) n FROM shard_settlements
    WHERE attempt=? AND shard='workspace' AND kind='review' AND status='satisfied'`).get(verified.attempt)?.n).toBe(2);
});

it('regroups only authorized scope requests, stops after two stalled rounds and resumes the pending group', async () => {
  const f = await fixture(8, 1);
  f.options.workspace = true;
  f.hooks.resolver = async a => {
    if (a.scope.length > 1) return result.parse({ status: 'pass', summary: 'incorrect output', outputFiles: ['a'] });
    return result.parse({
      status: 'failed', summary: 'needs another file',
      scopeRequests: [{ id: a.findings[0].id, paths: [a.scope[0] === 'a' ? 'b' : 'outside'], reason: 'shared invariant' }],
    });
  };
  await expect(f.run('oracle')).rejects.toThrow(/two rounds without progress/);
  {
    using db = f.db();
    expect(db.prepare('SELECT approved FROM repair_scopes ORDER BY approved').all()).toEqual([{ approved: 0 }, { approved: 1 }]);
    expect(db.prepare('SELECT conclusion FROM workspace_failures ORDER BY round').all().map(row => row.conclusion))
      .toEqual(['expanded', 'stalled', 'stalled', null]);
    expect(required(db).name).toBe('publish:lib');
  }
  f.hooks.resolver = async (a, env) => {
    expect(a.scope).toEqual(['a', 'b']);
    for (const file of a.scope) await writeFile(join(env.cwd, file), 'repaired');
    return result.parse({ status: 'pass', summary: 'paired repair', outputFiles: a.scope });
  };
  expect((await f.run('oracle', 'resume')).name).toBe('oracle');
});

it('stops after four edited comparisons despite changes in diagnostic text and gate order', async () => {
  const f = await fixture(8);
  let attempt = 0;
  f.hooks.workspace = async () => {
    const checks = ['behavior', 'compatibility'].map(name => ({
      name, passed: false, exitCode: 1, durationMs: attempt, diagnostics: `Failure at ${attempt}`,
      findings: [{ ...finding('a'), severity: 'major' as const, category: 'mismatch', message: `Mismatch ${attempt}` }],
    }));
    return attempt % 2 ? checks.reverse() : checks;
  };
  f.hooks.resolver = async (_, env) => {
    await writeFile(join(env.cwd, 'a'), `attempt ${++attempt}`);
    return result.parse({ status: 'pass', summary: 'changed', outputFiles: ['a'] });
  };
  await expect(f.run('oracle')).rejects.toThrow(/four unchanged failures after edits/);
  using db = f.db();
  expect(attempt).toBe(4);
  expect(db.prepare('SELECT count(DISTINCT signature) n FROM workspace_failures').get()?.n).toBe(1);
  expect(accepted(db, 'oracle')).toBeUndefined();
});

it('recovers a pinned resolver edit interrupted before its round link without repeating the writer', async () => {
  const f = await fixture(3, 1);
  f.options.workspace = true;
  const link = vi.spyOn(roundsState, 'recordResolution').mockImplementationOnce(() => {
    throw new Error('interrupted before round link');
  });
  try {
    await expect(f.run('oracle')).rejects.toThrow(/interrupted before round link/);
  } finally {
    link.mockRestore();
  }
  expect((await f.run('oracle', 'resume')).name).toBe('oracle');
  using db = f.db();
  expect(f.logs.filter(line => line === 'resolver:a')).toHaveLength(1);
  expect(db.prepare('SELECT count(*) n FROM package_history WHERE acceptance IS NOT NULL').get()?.n).toBe(2);
});

it('retains admitted red-baseline progress without granting oracle after a later regression', async () => {
  const f = await fixture(2);
  f.options.workspace = f.options.regress = true;
  await expect(f.run('oracle')).rejects.toThrow(/exhausted/);
  {
    using db = f.db();
    expect(required(db).name).toMatch(/^progress:/);
    expect(accepted(db, 'oracle')).toBeUndefined();
    expect(db.prepare('SELECT admitted FROM workspace_admissions ORDER BY attempt').all())
      .toEqual([{ admitted: 1 }, { admitted: 0 }]);
  }
  f.options.regress = false;
  expect((await f.run('oracle', 'resume')).name).toBe('oracle');
  expect(f.logs.filter(line => line === 'resolver:a')).toHaveLength(1);
  const verified = await f.run('verified', 'resume');
  using db = f.db();
  expect(db.prepare(`SELECT count(*) n FROM shard_settlements
    WHERE attempt=? AND kind='review' AND shard='workspace' AND status='satisfied'`).get(verified.attempt)?.n).toBe(2);
});

it.each([true, false])('does not infer grants from diagnostics or spend a nonexistent repair round (opaque=%s)', async opaque => {
  const f = await fixture(opaque ? 3 : 1);
  f.options.workspace = true;
  f.options.opaque = opaque;
  await expect(f.run('oracle')).rejects.toThrow(opaque ? /authorized repair paths/ : /limit of 1/);
  expect(f.logs.some(line => line.startsWith('resolver:'))).toBe(false);
});

it('rejects combined-only failures without blaming either individual package', async () => {
  const f = await fixture(2);
  f.options.combined = true;
  await expect(f.run('verified')).rejects.toThrow(/exhausted/);
  using db = f.db();
  expect(required(db).name).toBe('oracle');
  expect(db.prepare("SELECT count(*) n FROM repair_probes WHERE kind LIKE 'isolated:%'").get()?.n).toBe(2);
  expect(db.prepare('SELECT count(*) n FROM repair_exclusions').get()?.n).toBe(0);
});

it('does not let a passing oracle or broad review certify undeclared binary changes', async () => {
  const f = await fixture();
  f.options.workspace = f.options.binary = true;
  await expect(f.run('verified')).rejects.toThrow(/opaque deliverable provenance/);
  using db = f.db();
  expect(required(db).name).toBe('oracle');
  expect(accepted(db, 'verified')).toBeUndefined();
});

it('requires every shard and certifies an unchanged final tree without a new commit', async () => {
  const f = await fixture();
  f.options.failShard = f.options.noEdit = true;
  await expect(f.run('verified')).rejects.toThrow(/coverage/);
  f.options.failShard = false;
  const verified = await f.run('verified', 'resume');
  const final = await f.run('final', 'resume');
  expect(final.name).toBe('final');
  expect(final.commit).toBe(verified.commit);
});

it('rejects a resolver replacing the independently reproduced test and leaves verified head intact', async () => {
  const f = await fixture();
  f.options.reproduce = f.options.replaceTest = true;
  await expect(f.run('final')).rejects.toThrow(/reproducer|protected/);
  using db = f.db();
  expect(required(db).name).toBe('verified');
  expect(db.prepare("SELECT count(*) n FROM repair_probes WHERE kind='reproduction' AND ended IS NOT NULL").get()?.n).toBe(1);
  expect(accepted(db, 'final')).toBeUndefined();
});
