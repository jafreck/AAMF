import { expect, it } from 'vitest';
import { packIds } from '../behavior-corpus.ts';
import { qualify } from '../capabilities.ts';

it('keeps the independent pack catalog and unique requirements in the qualification report', () => {
  const report = qualify({ success: true, testResults: [] });
  const ids = report.entries.map(row => row.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids.filter(id => id.startsWith('pack:'))).toEqual(expect.arrayContaining(packIds.map(id => `pack:${id}`)));
  expect(report.passed).toBe(false);
  expect(report.missing).toEqual(ids);
});

it('does not count skipped, ambiguous or missing tests as passing capability evidence', () => {
  const positive = { fullName: 'CLI: ready', status: 'passed' };
  const negative = { fullName: 'CLI: absent source', status: 'passed' };
  function check(...assertionResults: typeof positive[]) {
    return qualify({
      success: true,
      testResults: [{ name: 'tests/e2e/comparison.slow.test.ts', assertionResults }],
    }).missing.includes('cli:preflight');
  }
  expect(check(positive, negative)).toBe(false);
  expect(check(positive, { ...negative, status: 'skipped' })).toBe(true);
  expect(check(negative)).toBe(true);
  expect(check(positive, positive, negative)).toBe(true);
});
