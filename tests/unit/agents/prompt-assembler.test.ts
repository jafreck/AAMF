import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { assemblePrompt, PromptAssembler, type PromptRequest } from '../../../src/agents/prompt-assembler.ts';
import { agentContext } from '../../../src/agents/role-context.ts';
import type { Assignment } from '../../../src/contracts.ts';
import { contextBudget } from '../../../src/policy/context.ts';
import { canonical } from '../../../src/spec.ts';

const assignment: Assignment = {
  role: 'implementer', job: 'task', stage: 3, contextScope: { kind: 'unit', unitId: 'math' },
  workId: 'task-one', attempt: 1, source: 'source', plan: 'plan', target: 'tree-one', scope: ['lib/a.ts'],
  obligations: ['signed'], contract: 'contract', architecture: 'architecture',
  instructions: canonical({ contracts: [{ id: 'math', root: 'lib', contract: 'math contract' }],
    task: { id: 'one', description: 'first' }, mappings: { 'old.ts': 'lib/a.ts' } }),
  context: 'source snippet', findings: [],
};

function request(overrides: Partial<Assignment> = {}, changes: Partial<PromptRequest> = {}): PromptRequest {
  const work = { ...assignment, ...overrides };
  return {
    role: work.role, job: work.job, assignment: work, context: agentContext(work.role, work.job),
    system: 'system\n', project: canonical({ guidance: ['pattern'],
      requirements: [{ id: 'compatibility', description: 'Preserve compatibility' }] }),
    schema: '{}', architecture: work.architecture, readInputs: 'read inputs', ...changes,
  };
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

it('uses cumulative rendered bytes at every boundary, including the unit JSON fragment', () => {
  const output = new PromptAssembler().assemble(request());
  const roleEnd = output.prefix.indexOf('\nWorkspace context:');
  const unitStart = output.prefix.indexOf('\nFrozen architecture:');
  const header = 'Assignment JSON:\n';
  const unitField = '{"unit":{"contracts":[{"contract":"math contract","id":"math","root":"lib"}]}';
  const taskStart = output.suffix.indexOf(',"context":');
  const attemptStart = output.suffix.indexOf(',"attempt":');
  const role = output.prefix.slice(0, roleEnd);
  const workspace = output.prefix.slice(roleEnd + 1, unitStart);
  const unit = output.prefix.slice(unitStart + 1) + unitField;
  const task = output.suffix.slice(unitField.length, attemptStart);
  const attempt = output.suffix.slice(attemptStart);
  expect(output.suffix.startsWith(unitField)).toBe(true);
  expect(taskStart).toBe(unitField.length);
  expect(output.segments.role).toEqual({ sha256: hash(role), bytes: Buffer.byteLength(role) });
  expect(output.segments.workspace).toEqual({ sha256: hash(`${role}\n${workspace}`), bytes: Buffer.byteLength(`${role}\n${workspace}`) });
  expect(output.segments.unit).toEqual({ sha256: hash(`${role}\n${workspace}\n${unit}`), bytes: Buffer.byteLength(`${role}\n${workspace}\n${unit}`) });
  expect(output.segments.task).toEqual({
    sha256: hash(`${role}\n${workspace}\n${unit}${task}`), bytes: Buffer.byteLength(`${role}\n${workspace}\n${unit}${task}`),
  });
  expect(output.segments.attempt).toEqual({
    sha256: hash(`${role}\n${workspace}\n${unit}${task}${attempt}`), bytes: Buffer.byteLength(output.prefix + output.suffix),
  });
  expect(output.segments.attempt.sha256).toBe(hash(output.prefix + output.suffix));
  expect(JSON.parse(output.suffix).unit.contracts).toEqual([{ id: 'math', root: 'lib', contract: 'math contract' }]);
  expect(JSON.parse(output.suffix).instructions).not.toContain('math contract');
  expect(output.prefix.endsWith(header)).toBe(true);
});

it('reuses role, workspace, unit and task boundaries while volatile retry values change only attempt', () => {
  const first = assemblePrompt(request());
  const retry = assemblePrompt(request({
    attempt: 2, workId: 'task-two', target: 'tree-two', evidence: 'current diagnostic',
    previous: { error: 'failed', patch: { base: 'base', tree: 'edited', diff: '+new' } },
  }, { recovery: { digest: 'edited', edits: ['lib/a.ts'], error: 'wrong trailer' } }));
  for (const name of ['role', 'workspace', 'unit', 'task'] as const) expect(retry.segments[name]).toEqual(first.segments[name]);
  expect(retry.segments.attempt).not.toEqual(first.segments.attempt);
  expect(retry.prefix).toBe(first.prefix);
  expect(retry.suffix).toContain('wrong trailer');
  expect(retry.prefix).not.toContain('wrong trailer');
  expect(retry.locators).toContain('tree:tree-two:lib/a.ts');
});

it('changes unit boundaries for different contracts and task boundaries for different task facts', () => {
  const first = assemblePrompt(request());
  const sameUnit = assemblePrompt(request({
    instructions: canonical({ contracts: [{ id: 'math', root: 'lib', contract: 'math contract' }],
      task: { id: 'two', description: 'second' } }),
  }));
  const otherUnit = assemblePrompt(request({
    contextScope: { kind: 'unit', unitId: 'other' },
    instructions: canonical({ contracts: [{ id: 'other', root: 'lib', contract: 'other contract' }],
      task: { id: 'one', description: 'first' } }),
  }));
  expect(sameUnit.segments.unit).toEqual(first.segments.unit);
  expect(sameUnit.segments.task).not.toEqual(first.segments.task);
  expect(otherUnit.segments.unit).not.toEqual(first.segments.unit);
  expect(otherUnit.prefix).toBe(first.prefix);
  expect(otherUnit.prefix).not.toContain('other contract');
});

it('keeps inline and attached task context stable when a retry needs a large rejected patch', () => {
  const previous = { error: 'rejected', patch: { base: 'old', tree: 'new', diff: '例'.repeat(40_000) } };
  for (const context of ['x'.repeat(3000), 'x'.repeat(110_000)]) {
    const initial = assemblePrompt(request({ context }));
    const retry = assemblePrompt(request({ context, previous, attempt: 2 }));
    expect(retry.segments.task).toEqual(initial.segments.task);
    expect(retry.segments.attempt.sha256).toBe(hash(retry.prefix + retry.suffix));
    const locator = JSON.parse(retry.suffix).inputFiles.attempt;
    const file = retry.files.find(file => file.name === locator.name);
    expect(JSON.parse(file!.content)).toMatchObject({ attempt: 2, previous });
  }
});

it('never reuses a locator for a different project with the same workspace guidance', () => {
  const assembler = new PromptAssembler();
  const project = (name: string) => canonical({ name, guidance: ['same'],
    requirements: [{ id: 'large', description: 'x'.repeat(40_000) }] });
  assembler.assemble(request({}, { project: project('first') }));
  const next = assembler.assemble(request({}, { project: project('second') }));
  const fresh = new PromptAssembler().assemble(request({}, { project: project('second') }));
  expect(next.prefix).toBe(fresh.prefix);
  expect(next.segments).toEqual(fresh.segments);
});

it('omits empty sections without adding separators and keeps global material before role-specific material', () => {
  const output = assemblePrompt(request({
    architecture: '', instructions: '', context: '', evidence: undefined, previous: undefined,
  }, { project: canonical({}), architecture: '' }));
  expect(output.segments.workspace).toEqual(output.segments.role);
  expect(output.segments.unit).toEqual(output.segments.workspace);
  expect(output.omitted).toEqual(expect.arrayContaining(['workspace', 'unit', 'evidence', 'previous', 'recovery']));
  expect(output.selected).toEqual(expect.arrayContaining(['role', 'task', 'attempt']));
  expect(output.prefix.indexOf('Project constraints:')).toBeLessThan(output.prefix.indexOf('AAMF role:'));
});

it('replaces oversized source context with ranges and keeps remaining attachments in valid assignment JSON', () => {
  const ranges = [{ path: 'old.ts', start: 2, end: 9 }];
  const context = JSON.stringify([{ file: 'old.ts', ranges, text: '例'.repeat(18_000) }]);
  const evidence = '診断'.repeat(9_000);
  const instructions = '説明'.repeat(9_000);
  const output = assemblePrompt(request({ ranges, context, evidence, instructions }));
  const suffix = JSON.parse(output.suffix);
  expect(suffix.ranges).toEqual(ranges);
  expect(JSON.parse(suffix.context)).toEqual([{ file: 'old.ts', ranges }]);
  expect(suffix.inputFiles.evidence).toEqual(expect.objectContaining({ sha256: hash(evidence) }));
  expect(suffix.inputFiles.context).toBeUndefined();
  expect(output.files.some(file => file.content === context)).toBe(false);
  expect(output.omitted).toContain('context:ranges');
  expect(suffix.inputFiles.instructions).toBeUndefined();
  expect(suffix.instructions).toBe(instructions);
  for (const [field, content] of Object.entries({ evidence })) {
    const file = output.files.find(file => file.name === suffix.inputFiles[field].name);
    expect(file?.content).toBe(content);
    expect(Object.isFrozen(file)).toBe(true);
    expect(output.locators).toContain(file?.name);
  }
  expect(output.segments.attempt.sha256).toBe(hash(output.prefix + output.suffix));
  expect(Buffer.byteLength(output.suffix)).toBeLessThanOrEqual(96 * 1024);
  expect(Buffer.byteLength(output.prefix) + Buffer.byteLength(output.suffix)).toBeLessThan(128 * 1024);
});

it('uses range-only source context before attaching oversized evidence', () => {
  expect(contextBudget({ role: 'implementer', job: 'task', stage: 3 })).toBe(192 * 1024);
  expect(contextBudget({ role: 'implementer', job: 'task' })).toBe(192 * 1024);
  expect(contextBudget({ role: 'resolver', job: 'repair', stage: 5 })).toBe(96 * 1024);
  const output = assemblePrompt(request({ context: '例'.repeat(40_000) }));
  expect(JSON.parse(output.suffix).inputFiles.context.sha256).toBe(hash('例'.repeat(40_000)));
  expect(Buffer.byteLength(output.suffix)).toBeLessThan(96 * 1024);
  const ranges = [{ path: 'old.ts', start: 1, end: 2 }];
  const source = JSON.stringify([{ file: 'old.ts', ranges, text: '例'.repeat(40_000) }]);
  const retrieval = assemblePrompt(request({
    role: 'auditor', job: 'audit', stage: 5, context: source, ranges,
  }));
  expect(JSON.parse(JSON.parse(retrieval.suffix).context)).toEqual([{ file: 'old.ts', ranges }]);
  expect(JSON.parse(retrieval.suffix).inputFiles?.context).toBeUndefined();
  expect(retrieval.files.some(file => file.content === source)).toBe(false);
  expect(retrieval.omitted).toContain('context:ranges');
  expect(retrieval.locators).toContain('source:source:old.ts:1-2');
  const evidence = 'x'.repeat(193 * 1024);
  const required = assemblePrompt(request({ evidence }));
  expect(required.omitted).toContain('evidence:budget');
  expect(required.files.find(file => file.name === JSON.parse(required.suffix).inputFiles.evidence.name)?.content).toBe(evidence);
});

it('content-addresses stable rendered segments and explicitly invalidates the compiler cache', () => {
  const assembler = new PromptAssembler();
  const first = assembler.assemble(request());
  const second = assembler.assemble(request({ workId: 'other', attempt: 2 }));
  expect(second.segments.role).toBe(first.segments.role);
  expect(second.segments.workspace).toBe(first.segments.workspace);
  expect(second.segments.unit).toBe(first.segments.unit);
  expect(Object.isFrozen(first.segments.role)).toBe(true);
  assembler.invalidate();
  const refreshed = assembler.assemble(request());
  expect(refreshed.segments.role).toEqual(first.segments.role);
  expect(refreshed.segments.role).not.toBe(first.segments.role);
});

it('preserves nested parity instructions in the attempt segment without moving stable task facts', () => {
  const parity = (sourceParity: Record<string, string>) => request({
    role: 'auditor', job: 'discovery', stage: 5, contextScope: { kind: 'workspace' },
    instructions: canonical({ shard: 'workspace', sourceParity, contracts: [{ id: 'math' }] }),
    obligations: [], scope: ['lib/a.ts'],
  });
  const first = assemblePrompt(parity({ obligation: 'lib/a.ts' }));
  const next = assemblePrompt(parity({ obligation: 'lib/b.ts' }));
  expect(JSON.parse(first.suffix)).not.toHaveProperty('sourceParity');
  expect(JSON.parse(first.suffix).instructions).toBe(canonical({
    shard: 'workspace', sourceParity: { obligation: 'lib/a.ts' },
  }));
  expect(JSON.parse(first.suffix).taskContext).toEqual({ contracts: [{ id: 'math' }] });
  expect(first.segments.task).toEqual(next.segments.task);
  expect(first.segments.attempt).not.toEqual(next.segments.attempt);
  const empty = assemblePrompt(parity({}));
  expect(JSON.parse(JSON.parse(empty.suffix).instructions)).toEqual({
    shard: 'workspace', sourceParity: {},
  });
  const unit = (contract: string) => assemblePrompt(request({
    role: 'auditor', job: 'discovery', stage: 5, contextScope: { kind: 'unit', unitId: 'math' },
    instructions: canonical({ contracts: [{ id: 'math', contract }], requirements: [{ id: 'same' }], sourceParity: {} }),
  }));
  expect(unit('first').segments.unit).not.toEqual(unit('second').segments.unit);
  expect(JSON.parse(unit('first').suffix).unit.contracts).toEqual([{ id: 'math', contract: 'first' }]);
  expect(JSON.parse(unit('first').suffix).taskContext).toEqual({ requirements: [{ id: 'same' }] });

  const retiredItem = { path: 'jvm/Platform.java', reason: 'JVM-only' };
  const withRetired = assemblePrompt(request({
    role: 'auditor', job: 'verdict', stage: 5, contextScope: { kind: 'workspace' },
    instructions: canonical({ shard: 'workspace', sourceParity: {}, retiredSources: [retiredItem], contracts: [{ id: 'math' }] }),
    obligations: [], scope: ['src/index.js'],
  }));
  const sibling = assemblePrompt(request({
    role: 'auditor', job: 'verdict', stage: 5, contextScope: { kind: 'workspace' },
    instructions: canonical({ shard: 'workspace:2', sourceParity: {}, contracts: [{ id: 'math' }] }),
    obligations: [], scope: ['src/other.js'],
  }));
  expect(JSON.parse(JSON.parse(withRetired.suffix).instructions)).toEqual({
    shard: 'workspace', sourceParity: {}, retiredSources: [retiredItem],
  });
  expect(JSON.parse(withRetired.suffix).taskContext).toEqual({ contracts: [{ id: 'math' }] });
  expect(withRetired.segments.task).toEqual(sibling.segments.task);
  expect(withRetired.locators).toContain('source:source:jvm/Platform.java');

  const retiredSym = { path: 'jvm/Mixed.java', symbolId: 'abc123def456', reason: 'JVM-only method' };
  const withRetiredSym = assemblePrompt(request({
    role: 'auditor', job: 'verdict', stage: 5, contextScope: { kind: 'unit', unitId: 'math' },
    instructions: canonical({ shard: 'unit:math', sourceParity: {}, retiredSources: [retiredSym], contracts: [{ id: 'math' }] }),
    obligations: [], scope: ['src/index.js'],
  }));
  expect(withRetiredSym.locators).toContain('source:source:jvm/Mixed.java#abc123def456');
});

it('keeps recovery context in the attempt without changing the stable role prefix', () => {
  const initial = assemblePrompt(request());
  const corrected = assemblePrompt(request({}, { recovery: { digest: 'edited', edits: [] } }));
  expect(corrected.segments.role).toEqual(initial.segments.role);
  expect(corrected.segments.task).toEqual(initial.segments.task);
  expect(JSON.parse(corrected.suffix)).toMatchObject({ recoverySubject: { digest: 'edited', edits: [] } });
  const fallback = assemblePrompt(request({
    scope: Array.from({ length: 10_000 }, (_, index) => `file-${index}.txt`),
  }, { recovery: { digest: 'edited', edits: [] } }));
  const suffix = JSON.parse(fallback.suffix);
  const attachment = fallback.files.find(file => file.name === suffix.inputFiles.assignment.name);
  expect(JSON.parse(attachment!.content)).toMatchObject({ recoverySubject: { digest: 'edited', edits: [] } });
});

it('offloads non-source context before small required instructions and diagnostics', () => {
  const output = assemblePrompt(request({
    context: '例'.repeat(40_000), evidence: 'diagnostic', instructions: 'contract',
  }));
  const suffix = JSON.parse(output.suffix);
  expect(suffix.inputFiles.context).toBeDefined();
  expect(suffix.inputFiles.evidence).toBeUndefined();
  expect(suffix.inputFiles.instructions).toBeUndefined();
  expect(suffix.evidence).toBe('diagnostic');
  expect(suffix.instructions).toBe('contract');
});
