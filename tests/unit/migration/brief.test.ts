import { expect, it } from 'vitest';
import { materialize } from '../../../src/agents/roles.ts';
import { proposal } from '../../../src/contracts.ts';
import { language } from '../../../src/languages/index.ts';
import { jobContext, resolveContextScope, reviewSelection, taskSelection } from '../../../src/policy/context.ts';
import { schema } from '../../../src/spec.ts';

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

it('derives scaffold workspace dependency capability, offline flag, pack defaults, and merged commands', () => {
  const workspaceSpec = schema.parse({
    projectName: 'workspace-app',
    source: { path: 'source', language: 'typescript' },
    target: { outputPath: 'target', language: 'rust', commands: { build: 'custom build' } },
    verification: { offlineVerify: true },
  });
  const rustPack = language(workspaceSpec, 'rust');
  const workspaceBrief = jobContext('scaffold', 'assigned', {
    design: plan,
    selection: { details: { scaffold: { mode: 'initial', deliverables: ['assets/schema.proto'] } } },
  }, { scope: ['.'], findings: [] }, workspaceSpec);
  expect(JSON.parse(workspaceBrief.instructions)).toMatchObject({
    commands: { ...rustPack.commands, build: 'custom build' },
    scaffold: {
      mode: 'initial',
      deliverables: ['assets/schema.proto'],
      gitignore: rustPack.gitignore,
      lockfiles: rustPack.lockfiles,
      workspaceDependencies: true,
      offlineVerify: true,
    },
  });

  const replanSpec = schema.parse({
    projectName: 'workspace-app',
    source: { path: 'source', language: 'typescript' },
    target: { outputPath: 'target', language: 'rust', commands: { lint: 'custom-lint -p {unit}' } },
  });
  const replanBrief = jobContext('scaffold', 'assigned', {
    design: plan,
    selection: { details: { scaffold: { mode: 'replan', addedUnits: ['new'], preservedUnits: ['math'] } } },
  }, { scope: ['.'], findings: [] }, replanSpec);
  const replanInstructions = JSON.parse(replanBrief.instructions);
  expect(replanInstructions.commands.lint).toBeUndefined();
  expect(replanInstructions.scaffold).toMatchObject({
    mode: 'replan',
    addedUnits: ['new'],
    preservedUnits: ['math'],
    gitignore: rustPack.gitignore,
    lockfiles: rustPack.lockfiles,
    workspaceDependencies: true,
    offlineVerify: false,
  });

  const standaloneSpec = schema.parse({
    projectName: 'standalone-app',
    source: { path: 'source', language: 'typescript' },
    target: { outputPath: 'target', language: 'zig' },
  });
  const zigPack = language(standaloneSpec, 'zig');
  const standaloneBrief = jobContext('scaffold', 'assigned', {
    design: plan,
    selection: { details: { scaffold: { mode: 'replan', addedUnits: ['new'] } } },
  }, { scope: ['.'], findings: [] }, standaloneSpec);
  expect(JSON.parse(standaloneBrief.instructions)).toMatchObject({
    commands: zigPack.commands,
    scaffold: {
      mode: 'replan',
      addedUnits: ['new'],
      gitignore: zigPack.gitignore,
      lockfiles: zigPack.lockfiles,
      workspaceDependencies: false,
      offlineVerify: false,
    },
  });

  const materialized = materialize(workspaceSpec, {
    role: 'implementer',
    job: 'scaffold',
    stage: 2,
    workId: 'skeleton',
    attempt: 1,
    source: 'source',
    plan: 'plan',
    target: 'tree',
    scope: ['.'],
    ownedPaths: ['.'],
    obligations: [],
    contract: 'contract',
    architecture: plan.architecture,
    instructions: workspaceBrief.instructions,
    context: '',
    findings: [],
  });
  expect(materialized.prompt).toContain('scaffold.mode "replan"');
  expect(materialized.prompt).toContain('scaffold.lockfiles');
  expect(materialized.prompt).toContain('verification runs offline');
});
