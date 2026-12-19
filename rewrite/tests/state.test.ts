import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, onTestFinished } from 'vitest';
import { accept, Conflict, invalidate, type Effects } from '../src/state/accept.ts';
import { accepted, begin, recordCandidate, required, verifyEnd, verifyStart } from '../src/state/facts.ts';
import { claim, open, write } from '../src/state/schema.ts';

function fixture() {
  const db = open(':memory:');
  onTestFinished(() => db.close());
  const writer = claim(db, {});
  const base = { commit: 'init', tree: 'original' };
  const job = begin(writer, { name: 'init', stage: 0, stream: 'head', policy: 'init', scope: [], dependencies: [] });
  recordCandidate(writer, job, base, base);
  const init = accept(writer, job, {
    disposition: 'administrative', boundary: 'init', source: { fingerprint: 'source', baseline: null },
  });
  const rev = () => db.prepare('SELECT revision FROM run').get()?.revision;
  function candidate(name: string, wired = false, dependencies: string[] = []) {
    const input = begin(writer, {
      name, policy: 'workspace', stage: 4, stream: 'head', base: required(db), scope: ['.'], dependencies,
    });
    const pure = { commit: name, tree: `${name}-tree` };
    const actual = wired ? { commit: 'wire', tree: 'temporary' } : pure;
    recordCandidate(writer, input, pure, actual);
    return {
      input, check(subject = pure, pass = true) {
        const id = verifyStart(writer, input, 'workspace', subject, actual);
        verifyEnd(writer, id, [{ name: 'test', passed: pass, diagnostics: '', durationMs: 1 }]);
      },
    };
  }
  return { writer, db, rev, init, candidate };
}
const publish: Effects = { disposition: 'publish', boundary: 'oracle' };

it('compares the expected head, emits one revision, and never replays partial or conflicting effects', () => {
  const { writer, db, rev, candidate } = fixture();
  const a = candidate('first'), b = candidate('second');
  a.check();
  b.check();
  const before = Number(rev());
  const decision = accept(writer, a.input, publish);
  expect(accept(writer, a.input, publish)).toEqual(decision);
  expect(() => accept(writer, a.input, { ...publish, boundary: 'different' })).toThrow(Conflict);
  expect(() => accept(writer, b.input, publish)).toThrow(Conflict);
  expect(accepted(db, 'second')).toBeUndefined();
  expect(rev()).toBe(before + 1);
});

it('rejects temporary wiring, an unrelated tree, a failed gate and implicit certification', () => {
  const { writer, db, init, candidate } = fixture();
  const wired = candidate('wired', true);
  wired.check();
  expect(() => accept(writer, wired.input, publish)).toThrow(/wiring/);
  const other = candidate('other');
  other.check(init);
  other.check(undefined, false);
  expect(() => accept(writer, other.input, publish)).toThrow(/evidence/);
  expect(() => accept(writer, other.input, { disposition: 'administrative' })).toThrow(/bypass/);
  expect(required(db)).toEqual(init);
});

it('rolls back the entire acceptance on a late write failure and fences writers across both transitions', () => {
  const { writer, db, rev, init, candidate } = fixture();
  const a = candidate('candidate');
  a.check();
  db.exec("CREATE TEMP TRIGGER interrupt BEFORE INSERT ON members BEGIN SELECT RAISE(ABORT,'late failure'); END");
  const before = rev();
  expect(() => accept(writer, a.input, publish)).toThrow(/late failure/);
  expect(rev()).toBe(before);
  expect(required(db)).toEqual(init);
  db.exec('DROP TRIGGER interrupt');
  accept(writer, a.input, publish);
  const fresh = invalidate(writer, { rewind: 'init' });
  expect(() => accept(writer, a.input, publish)).toThrow(/generation/);
  expect(required(db)).toEqual(init);
  expect(db.prepare('SELECT count(*) n FROM decisions').get()?.n).toBe(2);
  claim(db, {});
  expect(() => write(fresh, () => db.exec('DELETE FROM applicable'))).toThrow(/session/);
});

it('rejects incompatible and altered schemas for readers and writers without upgrading them', () => {
  const root = mkdtempSync(join(tmpdir(), 'schema-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'run.db');
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE old(value TEXT); INSERT INTO old VALUES('intact')");
  for (const version of [0, 12, 100]) {
    db.exec(`PRAGMA user_version=${version}`);
    for (const readOnly of [false, true]) expect(() => open(file, readOnly)).toThrow(/Incompatible/);
    expect(db.prepare('SELECT value FROM old').get()?.value).toBe('intact');
  }
  db.close();
});
