import { expect, expectTypeOf, it, vi } from 'vitest';
import { AgentContextService } from '../../../src/agents/context.ts';
import { agentContext } from '../../../src/agents/role-context.ts';
import { proposal, type Brief, type Plan } from '../../../src/contracts.ts';
import { retiredSourceObligationId } from '../../../src/knowledge/plan.ts';
import { schema } from '../../../src/spec.ts';

const spec = schema.parse({
  projectName: 'context', source: { path: 'source', language: 'typescript' },
  target: { outputPath: 'target', language: 'javascript' },
});
const plan = proposal.parse({
  architecture: 'architecture',
  units: [
    { id: 'math', root: 'lib', contract: 'math contract', tasks: [
      { id: 'one', description: 'first', sources: ['old.ts'], paths: ['lib/a.ts'], ranges: [{ path: 'old.ts', start: 1, end: 2 }], obligations: ['signed'] },
      { id: 'two', description: 'second', sources: ['other.ts'], paths: ['lib/b.ts'], obligations: ['signed'] },
    ] },
    { id: 'other', root: 'other', contract: 'other contract', tasks: [
      { id: 'third', description: 'third', sources: ['third.ts'], paths: ['other/a.ts'] },
    ] },
  ],
  obligations: [{ id: 'signed', description: 'signed values' }],
  finalization: { tests: ['test.js'], documentation: ['README.md'] },
});
const target = { commit: 'commit', tree: 'tree' };

function fixture() {
  const source = { fingerprint: 'source', overview: 'overview', context: vi.fn(async (files: readonly string[]) => files.join(',')) };
  const git = { diff: vi.fn(async () => 'scoped diff') };
  const service = new AgentContextService({ source, git, role: agentContext });
  const bind = (value: Plan | undefined = plan, current = spec) => service.bindPlan(value, { spec: current });
  return { service, source, git, bind };
}

function brief(selection: Brief['selection'] = { tasks: [plan.units[0].tasks[0]] }): Brief {
  return { design: plan, selection };
}

it('binds plan context once and memoizes identical source requests by content', async () => {
  const { service, source, bind } = fixture();
  expectTypeOf<Parameters<typeof service.build<'task'>>[2]['role']>().toEqualTypeOf<'implementer'>();
  bind();
  const input = { role: 'implementer' as const, brief: brief(), target, scope: ['lib/a.ts'] };
  const first = await service.build('task', { kind: 'unit', unitId: 'math' }, input);
  const rehydrated = structuredClone(plan);
  bind(rehydrated);
  const second = await service.build('task', { kind: 'unit', unitId: 'math' }, {
    ...input, brief: { design: rehydrated, selection: { tasks: [rehydrated.units[0].tasks[0]] } },
  });
  expect(second).toEqual(first);
  expect(source.context).toHaveBeenCalledTimes(1);
  expect(first).toMatchObject({ sources: ['old.ts'], ranges: [{ path: 'old.ts', start: 1, end: 2 }], obligations: ['signed'] });
  expect(JSON.parse(first.instructions)).toMatchObject({ contracts: [{ id: 'math', contract: 'math contract' }] });
  bind(plan, { ...spec, requirements: [{ id: 'memory', description: 'Bound memory' }] });
  await service.build('task', { kind: 'unit', unitId: 'math' }, input);
  expect(source.context).toHaveBeenCalledTimes(2);
});

it('requires a resolvable explicit unit and selects run/workspace jobs without a unit', async () => {
  const { service, source, bind } = fixture();
  bind();
  await expect(service.build('task', { kind: 'unit', unitId: 'missing' }, {
    role: 'implementer', brief: brief(), target, scope: ['lib/a.ts'],
  })).rejects.toThrow('Missing context unit: missing');
  bind(undefined);
  const result = await service.build('proposal', { kind: 'run' }, {
    role: 'planner', brief: { proposal: { testPatterns: ['*.test.js'] } }, target, scope: [],
  });
  expect(result.instructions).toContain('*.test.js');
  expect(result.instructions).toContain('retiredSources');
  expect(result.context).toBe('overview');
  expect(source.context).not.toHaveBeenCalled();
});

it('surfaces retiredSources in replan and parity shard briefs without polluting task briefs', async () => {
  const { service, bind } = fixture();
  const retired = [{ path: 'unsafe.java', reason: 'JVM Unsafe not used in target.' }];
  const withRetired = { ...plan, retiredSources: retired };
  bind(withRetired);

  const taskBrief = await service.build('task', { kind: 'unit', unitId: 'math' }, {
    role: 'implementer', brief: { design: withRetired, selection: { tasks: [withRetired.units[0].tasks[0]] } },
    target, scope: ['lib/a.ts'],
  });
  expect(JSON.parse(taskBrief.instructions)).not.toHaveProperty('retiredSources');

  const replanBrief = await service.build('replan', { kind: 'unit', unitId: 'math' }, {
    role: 'planner',
    brief: {
      design: withRetired,
      selection: {
        details: {
          replan: { triggerUnit: 'math', reason: 'update', revision: 1, unitStates: [], upstreamFiles: [] },
        },
      },
    },
    target, scope: [],
  });
  expect(JSON.parse(replanBrief.instructions)).toMatchObject({ retiredSources: retired });

  const retiredObligation = retiredSourceObligationId('unsafe.java');
  const shardBrief = await service.build('verdict', { kind: 'workspace' }, {
    role: 'auditor',
    brief: {
      design: withRetired,
      evidence: { kind: 'parity', tree: target.tree, content: 'entries' },
      selection: {
        paths: ['lib/a.ts'],
        obligations: [retiredObligation],
        details: { shard: 'workspace', sourceParity: {} },
      },
    },
    target, scope: ['lib/a.ts'],
  });
  expect(JSON.parse(shardBrief.instructions)).toMatchObject({ retiredSources: retired });

  const siblingShardBrief = await service.build('verdict', { kind: 'workspace' }, {
    role: 'auditor',
    brief: {
      design: withRetired,
      evidence: { kind: 'parity', tree: target.tree, content: 'entries' },
      selection: { paths: ['lib/a.ts'], obligations: [], details: { shard: 'workspace:2', sourceParity: {} } },
    },
    target, scope: ['lib/a.ts'],
  });
  expect(JSON.parse(siblingShardBrief.instructions)).not.toHaveProperty('retiredSources');

  const unitShardBrief = await service.build('verdict', { kind: 'unit', unitId: 'math' }, {
    role: 'auditor',
    brief: {
      design: withRetired,
      evidence: { kind: 'parity', tree: target.tree, content: 'entries' },
      selection: { paths: ['lib/a.ts'], details: { shard: 'unit:math', sourceParity: {} } },
    },
    target, scope: ['lib/a.ts'],
  });
  expect(JSON.parse(unitShardBrief.instructions)).not.toHaveProperty('retiredSources');

  const retiredSymbol = { path: 'old.ts', symbolId: 'sym-jvm', reason: 'JVM-only helper.' };
  const retiredSymObligation = retiredSourceObligationId(retiredSymbol.path, retiredSymbol.symbolId);
  const withRetiredSym = { ...plan, retiredSources: [retiredSymbol] };
  bind(withRetiredSym);

  const symTaskBrief = await service.build('task', { kind: 'unit', unitId: 'math' }, {
    role: 'implementer', brief: { design: withRetiredSym, selection: { tasks: [withRetiredSym.units[0].tasks[0]] } },
    target, scope: ['lib/a.ts'],
  });
  expect(JSON.parse(symTaskBrief.instructions)).toMatchObject({ retiredSources: [retiredSymbol] });

  const symShardBrief = await service.build('verdict', { kind: 'unit', unitId: 'math' }, {
    role: 'auditor',
    brief: {
      design: withRetiredSym,
      evidence: { kind: 'parity', tree: target.tree, content: 'entries' },
      selection: { paths: ['lib/a.ts'], obligations: [retiredSymObligation], details: { shard: 'unit:math', sourceParity: {} } },
    },
    target, scope: ['lib/a.ts'],
  });
  expect(JSON.parse(symShardBrief.instructions)).toMatchObject({ retiredSources: [retiredSymbol] });

  const siblingUnitShardBrief = await service.build('verdict', { kind: 'unit', unitId: 'math' }, {
    role: 'auditor',
    brief: {
      design: withRetiredSym,
      evidence: { kind: 'parity', tree: target.tree, content: 'entries' },
      selection: { paths: ['lib/a.ts'], obligations: [], details: { shard: 'unit:math:2', sourceParity: {} } },
    },
    target, scope: ['lib/a.ts'],
  });
  expect(JSON.parse(siblingUnitShardBrief.instructions)).toMatchObject({ retiredSources: [retiredSymbol] });

  const symWorkspaceShardBrief = await service.build('verdict', { kind: 'workspace' }, {
    role: 'auditor',
    brief: {
      design: withRetiredSym,
      evidence: { kind: 'parity', tree: target.tree, content: 'entries' },
      selection: { paths: ['lib/a.ts'], obligations: [], details: { shard: 'workspace', sourceParity: {} } },
    },
    target, scope: ['lib/a.ts'],
  });
  expect(JSON.parse(symWorkspaceShardBrief.instructions)).not.toHaveProperty('retiredSources');

  const consumerTaskBrief = await service.build('task', { kind: 'unit', unitId: 'math' }, {
    role: 'implementer',
    brief: { design: withRetiredSym, selection: { tasks: [withRetiredSym.units[0].tasks[1]], obligations: [retiredSymObligation] } },
    target, scope: ['lib/b.ts'],
  });
  expect(JSON.parse(consumerTaskBrief.instructions)).toMatchObject({ retiredSources: [retiredSymbol] });

  bind(withRetired);
  const consumerWholeRetiredBrief = await service.build('task', { kind: 'unit', unitId: 'math' }, {
    role: 'implementer',
    brief: { design: withRetired, selection: { tasks: [withRetired.units[0].tasks[0]], obligations: [retiredObligation] } },
    target, scope: ['lib/a.ts'],
  });
  expect(JSON.parse(consumerWholeRetiredBrief.instructions)).toMatchObject({ retiredSources: retired });
  bind(withRetiredSym);

  const unrelatedTaskBrief = await service.build('task', { kind: 'unit', unitId: 'math' }, {
    role: 'implementer', brief: { design: withRetiredSym, selection: { tasks: [withRetiredSym.units[0].tasks[1]] } },
    target, scope: ['lib/b.ts'],
  });
  expect(JSON.parse(unrelatedTaskBrief.instructions)).not.toHaveProperty('retiredSources');
});

it('narrows repair source context to sources mapped from the failed target paths', async () => {
  const { service, source, bind } = fixture();
  const mapped = structuredClone(plan);
  mapped.fileMappings = { 'old.ts': 'lib/a.ts', 'other.ts': 'lib/b.ts', 'third.ts': 'other/a.ts' };
  bind(mapped);
  const result = await service.build('repair', { kind: 'unit', unitId: 'math' }, {
    role: 'resolver', target, scope: ['lib/a.ts'],
    brief: { design: mapped, evidence: { kind: 'repair', tree: target.tree, content: 'evidence' } },
    findings: [{ id: 'bad', message: 'broken', paths: ['lib/a.ts'], obligations: [] }],
  });
  expect(result.sources).toEqual(['old.ts']);
  expect(result.ranges).toEqual([{ path: 'old.ts', start: 1, end: 2 }]);
  expect(source.context).toHaveBeenCalledWith(['old.ts'], [{ path: 'old.ts', start: 1, end: 2 }]);
});

it('keeps retry evidence independent of finding source references and memoizes exact Git diffs', async () => {
  const { service, source, git, bind } = fixture();
  bind();
  const base = { commit: 'base', tree: 'base-tree' };
  const edited = { commit: 'edited', tree: 'edited-tree' };
  const finding = { id: 'bad', message: 'broken', paths: ['lib/a.ts'], obligations: ['signed'], sourceRef: 'old.ts::entry' };
  const input = {
    role: 'resolver' as const, brief: { design: plan, evidence: { kind: 'repair' as const, tree: target.tree, content: 'evidence' } },
    target, scope: ['lib/a.ts'], findings: [finding], retry: { base, edited },
  };
  const first = await service.build('repair', { kind: 'unit', unitId: 'math' }, input);
  const second = await service.build('repair', { kind: 'unit', unitId: 'math' }, {
    ...input, findings: [{ ...finding, sourceRef: 'old.ts:2-2', severity: 'minor' }],
  });
  expect(second).toEqual(first);
  expect(source.context).toHaveBeenCalledTimes(1);
  expect(first.patch).toEqual({ base: base.tree, tree: edited.tree, diff: 'scoped diff' });
  expect(git.diff).toHaveBeenCalledTimes(1);
  expect(git.diff).toHaveBeenCalledWith(base, edited, ['lib/a.ts']);
});

it('rejects stale or missing tree evidence and keeps workspace finalization facts separate', async () => {
  const { service, bind } = fixture();
  bind();
  const input = { role: 'auditor' as const, brief: { design: plan, selection: { paths: ['lib/a.ts'] } }, target, scope: ['lib/a.ts'] };
  await expect(service.build('discovery', { kind: 'workspace' }, input)).rejects.toThrow('Missing parity evidence');
  await expect(service.build('discovery', { kind: 'workspace' }, {
    ...input, brief: { ...input.brief, evidence: { kind: 'parity', tree: 'old', content: 'old excerpt' } },
  })).rejects.toThrow('Stale parity evidence');
  const finalization = await service.build('test', { kind: 'workspace' }, {
    role: 'finalizer', brief: { design: plan, finalization: { files: new Map([['package-lock.json', true]]), scenarios: ['negative'] } },
    target, scope: ['test.js'],
  });
  expect(JSON.parse(finalization.instructions)).toMatchObject({
    entryPoints: [], owners: [{ obligations: ['signed'], paths: ['lib/a.ts'] }, { obligations: ['signed'], paths: ['lib/b.ts'] }],
  });
});
