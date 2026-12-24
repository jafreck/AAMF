import { onTestFinished } from 'vitest';
import { accept, type Effects } from '../../src/state/accept.ts';
import { required } from '../../src/state/identity.ts';
import { claim, open } from '../../src/state/schema.ts';
import { verifyEnd, verifyStart } from '../../src/state/verification.ts';
import { begin, recordCandidate } from '../../src/state/work.ts';

export function fixture(file = ':memory:', config: unknown = {}) {
  const db = open(file);
  onTestFinished(() => db.close());
  const writer = claim(db, config);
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
export const publish: Effects = { disposition: 'publish', boundary: 'oracle' };
