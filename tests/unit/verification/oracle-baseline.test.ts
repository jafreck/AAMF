import { expect, it } from 'vitest';
import { baselineScenarios } from '../../../src/verification/oracle.ts';

it('reads scenario ids from a baseline manifest instead of exposing baseline file names', () => {
  const manifest = Buffer.from(JSON.stringify({ cases: [{ id: 'worker-first' }, { id: 'worker-second' }] })).toString('base64');
  const baseline = JSON.stringify([['manifest.json', manifest], ['cases/worker-first/transcript.json', 'e30=']]);
  expect(baselineScenarios(baseline)).toEqual(['worker-first', 'worker-second']);
  expect(baselineScenarios(JSON.stringify([['other.json', 'e30=']]))).toEqual([]);
});
