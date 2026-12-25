import { expect, it } from 'vitest';
import { liveMatches, liveModeBlocked } from '../shared/live-policy.ts';

it('blocks live mode when CI is set to a truthy value', () => {
  expect(liveModeBlocked({ CI: 'true' })).toBe(true);
  expect(liveModeBlocked({ CI: '1' })).toBe(true);
  expect(liveModeBlocked({ CI: '' })).toBe(false);
  expect(liveModeBlocked({ CI: undefined })).toBe(false);
  expect(liveModeBlocked({})).toBe(false);
});

it('matches any work when the selector is undefined or empty', () => {
  const work = { role: 'implementer' as const, scope: [] };
  expect(liveMatches(undefined, work)).toBe(true);
  expect(liveMatches({}, work)).toBe(true);
});

it('filters by role, job, and stage', () => {
  const work = { role: 'implementer' as const, job: 'task' as const, stage: 3, scope: ['src/a.ts'] };
  expect(liveMatches({ role: 'implementer' }, work)).toBe(true);
  expect(liveMatches({ role: 'planner' }, work)).toBe(false);
  expect(liveMatches({ job: 'task' }, work)).toBe(true);
  expect(liveMatches({ job: 'scaffold' }, work)).toBe(false);
  expect(liveMatches({ job: 'task' }, { role: 'implementer', scope: ['src/a.ts'] })).toBe(false);
  expect(liveMatches({ stage: 3 }, work)).toBe(true);
  expect(liveMatches({ stage: 4 }, work)).toBe(false);
  expect(liveMatches({ stage: 3 }, { role: 'implementer', scope: ['src/a.ts'] })).toBe(false);
  expect(liveMatches({ role: 'implementer', job: 'task', stage: 3 }, work)).toBe(true);
  expect(liveMatches({ role: 'implementer', job: 'task', stage: 4 }, work)).toBe(false);
});

it('matches scope containment in either direction without prefix false positives', () => {
  expect(liveMatches({ scope: 'src/foundations/dates.js' }, {
    role: 'implementer', scope: ['src/foundations/dates.js'],
  })).toBe(true);
  expect(liveMatches({ scope: 'src/foundations/dates.js' }, {
    role: 'implementer', scope: ['src/foundations'],
  })).toBe(true);
  expect(liveMatches({ scope: 'src/foundations' }, {
    role: 'implementer', scope: ['src/foundations/dates.js'],
  })).toBe(true);
  expect(liveMatches({ scope: 'src/foundations/dates.js' }, {
    role: 'implementer', scope: ['.'],
  })).toBe(true);
  expect(liveMatches({ scope: '.' }, {
    role: 'implementer', scope: ['src/foundations/dates.js'],
  })).toBe(true);
  expect(liveMatches({ scope: 'src/foundations' }, {
    role: 'implementer', scope: ['src/other.js', 'src/foundations/dates.js'],
  })).toBe(true);
  expect(liveMatches({ scope: 'src/foundations' }, {
    role: 'implementer', scope: ['src/foundations-extra/dates.js'],
  })).toBe(false);
  expect(liveMatches({ scope: 'src/foundations' }, {
    role: 'implementer', scope: ['src/other'],
  })).toBe(false);
  expect(liveMatches({ scope: 'src/foundations' }, {
    role: 'implementer', scope: [],
  })).toBe(false);
});
