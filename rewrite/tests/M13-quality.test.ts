import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { accept, invalidate } from '../src/state/accept.ts';
import { begin, fail, recordCandidate, required, verifyEnd, verifyStart } from '../src/state/facts.ts';
import { claim, open } from '../src/state/schema.ts';
import { binary, implementation, mutation, unitTest } from './qualification/fixture.ts';
import { checkExport } from './qualification/oracle.ts';

function checkout() {
  const cwd = mkdtempSync(resolve('.quality-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'src'));
  mkdirSync(join(cwd, 'data'));
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
  writeFileSync(join(cwd, 'src/index.js'), implementation);
  writeFileSync(join(cwd, 'twice.test.js'), unitTest);
  writeFileSync(join(cwd, 'data/fixture.bin'), binary);
  return cwd;
}

it('rejects a compiling mutation that passes generated tests and detects corrupted binary assets', () => {
  const cwd = checkout();
  checkExport(cwd);
  writeFileSync(join(cwd, 'data/fixture.bin'), 'corrupt');
  expect(() => checkExport(cwd)).toThrow(/Binary asset changed/);
  writeFileSync(join(cwd, 'data/fixture.bin'), binary);
  writeFileSync(join(cwd, 'src/index.js'), mutation);
  execFileSync(process.execPath, ['--check', 'src/index.js'], { cwd });
  execFileSync(process.execPath, ['--test'], { cwd });
  expect(() => checkExport(cwd)).toThrow(/External behavior mismatch/);
});

it('distinguishes a defective test from a missing public symbol', () => {
  const cwd = checkout();
  writeFileSync(join(cwd, 'twice.test.js'), unitTest.replace('18', '17'));
  const defective = spawnSync(process.execPath, ['--test'], { cwd, encoding: 'utf8' });
  expect(defective.status).toBe(1);
  expect(defective.stdout).toContain('18');
  checkExport(cwd);
  writeFileSync(join(cwd, 'src/index.js'), implementation.replace('twice', 'renamed'));
  execFileSync(process.execPath, ['--check', 'src/index.js'], { cwd });
  expect(() => checkExport(cwd)).toThrow(/does not provide an export named 'twice'/);
});

function* orders(actions: string[]): Generator<string[]> {
  if (!actions.length) yield [];
  for (const action of new Set(actions)) {
    const remaining = actions.slice();
    remaining.splice(remaining.indexOf(action), 1);
    for (const suffix of orders(remaining)) yield [action, ...suffix];
  }
}

it('matches a first-writer model across every ordering of duplicate, competing, rejected and retired work', () => {
  for (const sequence of orders(['left', 'left', 'right', 'reject-left', 'rewind'])) {
    using db = open(':memory:');
    const original = claim(db, {});
    const first = begin(original, {
      name: 'init', stage: 0, stream: 'head', policy: 'init', scope: [], dependencies: [],
    });
    const initial = { tree: 'empty', commit: 'initial' };
    recordCandidate(original, first, initial, initial);
    const base = accept(original, first, {
      disposition: 'administrative', boundary: 'init', source: { fingerprint: 'source', baseline: null },
    });
    const fork = (name: string) => {
      const job = begin(original, { name, base, stage: 4, policy: 'workspace', stream: 'head', scope: ['.'], dependencies: [] });
      const revision = { tree: name, commit: name };
      recordCandidate(original, job, revision, revision);
      const check = verifyStart(original, job, 'workspace', revision, revision);
      verifyEnd(original, check, [{ name: 'behavior', passed: true, diagnostics: '', durationMs: 0 }]);
      return job;
    };
    const left = fork('left'), right = fork('right');
    let winner: string | undefined;
    let retired = false, rejected = false;
    for (const action of sequence) {
      if (action === 'rewind') {
        invalidate(original, { rewind: 'init' });
        retired = true;
      } else if (action === 'reject-left') {
        const reject = () => fail(original, left, 'rejected');
        if (retired || winner === 'left') expect(reject).toThrow();
        else { reject(); rejected = true; }
      } else {
        const publish = () => accept(original, action === 'left' ? left : right, { disposition: 'publish' });
        if (retired || (action === 'left' && rejected) || (winner && winner !== action)) expect(publish).toThrow();
        else { publish(); winner = action; }
      }
      expect(required(db).name, sequence.join(',')).toBe(retired ? 'init' : winner ?? 'init');
      expect(db.prepare('SELECT count(*) n FROM receipts').get()?.n).toBe(winner ? 2 : 1);
    }
  }
}, 15_000);
