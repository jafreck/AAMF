import { expect, it } from 'vitest';
import { proposal } from '../../src/contracts.ts';
import { jobContext, resolveContextScope, reviewSelection, taskSelection } from '../../src/policy/context.ts';
import { schema } from '../../src/spec.ts';

const spec = schema.parse({
  projectName: 'brief', source: { path: 'source', language: 'typescript' },
  target: { outputPath: 'target', language: 'javascript' },
});
const plan = proposal.parse({
  architecture: 'architecture', units: [
    { id: 'math', root: 'lib', contract: 'math', mode: 'serial', tasks: [
      { id: 'one', description: 'one', sources: ['old.ts'], paths: ['lib/a.ts'], obligations: ['signed'] },
      { id: 'two', description: 'two', sources: ['old.ts'], paths: ['lib/b.ts'] },
    ] },
  ],
  obligations: [{ id: 'signed', description: 'signed values' }],
  finalization: { tests: ['test.js'], documentation: ['README.md'] },
});

it('renders proposal facts in the job builder and preserves assigned source coverage', () => {
  const proposalBrief = jobContext('proposal', 'overview', { proposal: { testPatterns: ['*.test.js'] } }, { scope: [], findings: [] }, spec);
  expect(proposalBrief.instructions).toContain('*.test.js');
  expect(proposalBrief.sources).toEqual([]);
  const selected = jobContext('serial', 'assigned', { design: plan, selection: taskSelection(plan.units[0].tasks[0]) }, { scope: ['lib/a.ts'], findings: [] }, spec);
  expect(selected.sources).toEqual(['old.ts']);
  expect(selected.obligations).toEqual(['signed']);
  expect(JSON.parse(selected.instructions)).toMatchObject({ task: { id: 'one' }, contracts: [{ id: 'math' }] });
});

it('derives explicit unit scope from unit facts or selected tasks, not a sole-unit heuristic', () => {
  expect(resolveContextScope({ design: plan, unit: plan.units[0] }, 'implementer', 'serial', 3)).toEqual({ kind: 'unit', unitId: 'math' });
  expect(resolveContextScope({ design: plan, selection: taskSelection(plan.units[0].tasks[1]) }, 'implementer', 'serial', 3))
    .toEqual({ kind: 'unit', unitId: 'math' });
  expect(resolveContextScope({ design: plan }, 'implementer', 'serial', 3, ['lib/a.ts'])).toEqual({ kind: 'unit', unitId: 'math' });
  expect(() => resolveContextScope({ design: plan }, 'implementer', 'serial', 3, [])).toThrow('Missing context unit');
  expect(resolveContextScope({ design: plan }, 'resolver', 'repair', 5, ['.'])).toEqual({ kind: 'workspace' });
});

it('keeps review and task facts typed without leaking sibling units', () => {
  const review = reviewSelection([plan.units[0]]);
  expect(review.details?.units?.[0]).toMatchObject({ id: 'math', tasks: [{ id: 'one' }, { id: 'two' }] });
  const selected = jobContext('audit', 'assigned', { design: plan, selection: review }, { scope: ['lib'], findings: [] }, spec);
  expect(JSON.parse(selected.instructions).contracts).toEqual([{ contract: 'math', id: 'math', root: 'lib' }]);
});

it('builds spine and integration briefs from the selected unit review without obligations on spine', () => {
  const review = reviewSelection([{ ...plan.units[0], spine: ['lib/index.js'] }]);
  const spine = jobContext('spine', 'assigned', {
    design: plan,
    selection: { tasks: [], paths: ['lib/index.js'], obligations: [], details: { units: review.details?.units } },
  }, { scope: ['lib/index.js'], findings: [] }, spec);
  expect(spine.obligations).toEqual([]);
  expect(spine.sources).toEqual([]);
  expect(JSON.parse(spine.instructions)).toMatchObject({
    contracts: [{ id: 'math', root: 'lib' }],
    units: [{ id: 'math', spine: ['lib/index.js'] }],
  });
  const integration = jobContext('integration', 'assigned', { design: plan, selection: review },
    { scope: ['lib'], findings: [] }, spec);
  expect(integration.obligations).toEqual(['signed']);
  expect(JSON.parse(integration.instructions)).toMatchObject({
    units: [{ id: 'math', spine: ['lib/index.js'] }],
  });
});
