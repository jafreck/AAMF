import '../shared/migration.ts';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { proposal, result, type Plan, type Source } from '../../src/contracts.ts';
import { scriptCommands } from '../shared/sandbox.ts';
import { source } from '../shared/knowledge.ts';
import { symbolId, validate } from '../../src/knowledge/plan.ts';
import { database, migrate } from '../../src/run.ts';
import { accepted } from '../../src/state/identity.ts';
import { readAttemptDetails, readFacts } from '../../src/state/read-facts.ts';
import { open } from '../../src/state/schema.ts';
import { schema, type Spec } from '../../src/spec.ts';

it('starts a new plan attempt with the rejected proposal after semantic validation failure', async () => {
  const dir = join(tmpdir(), `aamf-plan-validation-${randomUUID()}`);
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const spec = schema.parse({
    projectName: 'plan-validation', source: { path: `${dir}/source`, language: 'js' },
    target: { language: 'js', outputPath: `${dir}/target` },
    pipeline: { stateDir: `${dir}/state` },
  });
  spec.agents.runtime = 'claude-code';
  spec.pipeline.confinement.enabled = false;
  const snapshot = { ...source, root: spec.source.path, files: ['api.js'] };
  const validatePlan = (spec: Spec, input: Source, plan: Plan) => validate(spec, input, plan, {
    lines: new Map([['api.js', 1]]), declarations: new Map(), edges: [],
  });
  const plan = (sourcePath: string) => result.parse({
    status: 'pass', summary: 'port', plan: {
      architecture: 'library', finalization: { tests: ['value.test.js'], documentation: ['README.md'] },
      obligations: [{ id: 'value', description: 'same result' }],
      units: [{ id: 'math', root: '.', contract: 'math', tasks: [{
        id: 'compute', paths: ['src/index.js'], sources: [sourcePath],
        description: 'compute', obligations: ['value'],
      }] }],
    },
  });
  let calls = 0;
  const prompts: string[] = [];
  const commands = scriptCommands(async request => {
    const output = plan(calls++ === 0 ? 'wrong.js' : 'api.js');
    prompts.push(request.args?.[request.args.indexOf('-p') + 1] ?? '');
    return { stdout: JSON.stringify({ result: JSON.stringify(output), usage: { input_tokens: 1, output_tokens: 1 } }) };
  });
  const signal = new AbortController().signal;
  try {
    await migrate(spec, 'run', 'init', signal, { index: async () => snapshot, validatePlan });
    await migrate(spec, 'resume', 'plan', signal, { index: async () => snapshot, validatePlan });
  } finally {
    commands.mockRestore();
  }

  expect(calls).toBe(2);
  expect(prompts[1]).toContain('wrong.js');
  using db = open(database(spec), true);
  expect(accepted(db, 'plan')).toBeDefined();
  const facts = readFacts(db);
  const planAttempts = facts.attempts.filter(item => item.name === 'plan').sort((a, b) => a.id - b.id);
  expect(planAttempts).toHaveLength(2);
  const details = readAttemptDetails(db, planAttempts.map(item => item.id));
  const firstFeedback = details.attempts.find(item => item.id === planAttempts[0].id)?.feedback ?? '';
  expect(firstFeedback).toContain('wrong.js');
});

it('converges a large synthetic seam graph with aggregated semantic repair', async () => {
  const dir = join(tmpdir(), `aamf-plan-validation-${randomUUID()}`);
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const spec = schema.parse({
    projectName: 'plan-validation-large', source: { path: `${dir}/source`, language: 'js' },
    target: { language: 'js', outputPath: `${dir}/target` },
    pipeline: { stateDir: `${dir}/state` },
  });
  spec.agents.runtime = 'claude-code';
  spec.pipeline.confinement.enabled = false;
  const files = Array.from({ length: 60 }, (_, index) => `unit-${String(index).padStart(2, '0')}.js`);
  const snapshot = { ...source, root: spec.source.path, files };
  const evidence = {
    lines: new Map(files.map(file => [file, 2])),
    declarations: new Map(files.map(file => [file, [{
      id: symbolId(file, { kind: 'function', name: 'entry', signature: null, startLine: 1 }),
      name: 'entry', kind: 'function', signature: null, startLine: 1, endLine: 2,
    }]])),
    edges: Array.from({ length: files.length - 1 }, (_, index) => [
      { kind: 'call', from: files[index], to: files[index + 1], name: `read${index}`, line: 1 },
      { kind: 'call', from: files[index], to: files[index + 1], name: `write${index}`, line: 2 },
      { kind: 'type', from: files[index], to: files[index + 1], name: `Value${index}`, line: 2 },
    ]).flat(),
  };
  const validatePlan = (spec: Spec, _source: Source, plan: Plan) => validate(spec, _source, plan, evidence);
  const base: Plan = proposal.parse({
    architecture: 'linear', finalization: { tests: ['value.test.js'], documentation: ['README.md'] },
    obligations: [{ id: 'value', description: 'same result' }],
    units: files.map((file, index) => ({
      id: `u${index}`, root: `pkg/u${index}`, contract: `unit ${index}`,
      tasks: [{ id: `t${index}`, description: 'port', paths: [`pkg/u${index}/index.js`], sources: [file], obligations: ['value'] }],
    })),
  });
  const invalid = structuredClone(base);
  invalid.seamBreaks = [
    { from: 'u0', to: 'u1', obligation: 'value', seams: ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'] },
    { from: 'missing-unit', to: 'u1', obligation: 'value', seams: ['cccccccccccc'] },
    { from: 'u2', to: 'u3', obligation: 'value', seams: ['dddddddddddd'] },
  ];
  const replies = [invalid, base].map(plan => result.parse({ status: 'pass', summary: 'port', plan }));
  let calls = 0;
  const prompts: string[] = [];
  const commands = scriptCommands(async request => {
    const reply = replies[calls++];
    prompts.push(request.args?.[request.args.indexOf('-p') + 1] ?? '');
    return { stdout: JSON.stringify({ result: JSON.stringify(reply), usage: { input_tokens: 1, output_tokens: 1 } }) };
  });
  const signal = new AbortController().signal;
  try {
    await migrate(spec, 'run', 'init', signal, { index: async () => snapshot, validatePlan });
    await migrate(spec, 'resume', 'plan', signal, { index: async () => snapshot, validatePlan });
  } finally {
    commands.mockRestore();
  }
  expect(calls).toBe(2);
  expect(prompts[1]).toContain('aaaaaaaaaaaa');
  using db = open(database(spec), true);
  expect(accepted(db, 'plan')).toBeDefined();
  const facts = readFacts(db);
  const planAttempts = facts.attempts.filter(item => item.name === 'plan').sort((a, b) => a.id - b.id);
  expect(planAttempts).toHaveLength(2);
  const details = readAttemptDetails(db, planAttempts.map(item => item.id));
  const firstFeedback = details.attempts.find(item => item.id === planAttempts[0].id)?.feedback ?? '';
  expect(firstFeedback).toContain('aaaaaaaaaaaa');
  expect(firstFeedback).toContain('bbbbbbbbbbbb');
  expect(firstFeedback).toContain('Unknown seam break units: missing-unit:u1');
  expect(firstFeedback).toContain('Duplicate seam obligation: value');
});

it('grants a fresh plan attempt budget and applies updated planner routing on resume without rewind', async () => {
  const dir = join(tmpdir(), `aamf-plan-resume-${randomUUID()}`);
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const spec = schema.parse({
    projectName: 'plan-resume', source: { path: `${dir}/source`, language: 'js' },
    target: { language: 'js', outputPath: `${dir}/target` },
    pipeline: { stateDir: `${dir}/state` },
    verification: { maxUnitRetries: 1 },
    agents: { runtime: 'claude-code', schemaRetries: 0, byRole: { planner: { model: 'model-a' } } },
  });
  spec.pipeline.confinement.enabled = false;
  const snapshot = { ...source, root: spec.source.path, files: ['api.js'] };
  const validatePlan = (config: Spec, input: Source, inputPlan: Plan) => validate(config, input, inputPlan, {
    lines: new Map([['api.js', 1]]), declarations: new Map(), edges: [],
  });
  const reply = (sourcePath: string) => result.parse({
    status: 'pass', summary: 'port', plan: {
      architecture: 'library', finalization: { tests: ['value.test.js'], documentation: ['README.md'] },
      obligations: [{ id: 'value', description: 'same result' }],
      units: [{ id: 'math', root: '.', contract: 'math', tasks: [{
        id: 'compute', paths: ['src/index.js'], sources: [sourcePath],
        description: 'compute', obligations: ['value'],
      }] }],
    },
  });
  let calls = 0;
  let succeedAt = Infinity;
  const models: string[] = [];
  const commands = scriptCommands(async request => {
    const args = request.args ?? [];
    models.push(args[args.indexOf('--model') + 1] ?? '');
    const output = reply(calls++ >= succeedAt ? 'api.js' : 'wrong.js');
    return { stdout: JSON.stringify({ result: JSON.stringify(output), usage: { input_tokens: 1, output_tokens: 1 } }) };
  });
  const signal = new AbortController().signal;
  try {
    await migrate(spec, 'run', 'init', signal, { index: async () => snapshot, validatePlan });
    await expect(migrate(spec, 'resume', 'plan', signal, { index: async () => snapshot, validatePlan }))
      .rejects.toThrow(/No valid plan:.*wrong\.js/);
    expect(calls).toBe(2);
    expect(models).toEqual(['model-a', 'model-a']);

    const updated = structuredClone(spec);
    updated.agents.byRole.planner = { model: 'model-b' };
    await expect(migrate(updated, 'resume', 'plan', signal, { index: async () => snapshot, validatePlan }))
      .rejects.toThrow(/No valid plan:.*wrong\.js/);
    expect(calls).toBe(4);
    expect(models).toEqual(['model-a', 'model-a', 'model-b', 'model-b']);

    succeedAt = 4;
    const head = await migrate(updated, 'resume', 'plan', signal, { index: async () => snapshot, validatePlan });
    expect(head.name).toBe('plan');
    expect(calls).toBe(5);
    expect(models).toEqual(['model-a', 'model-a', 'model-b', 'model-b', 'model-b']);
  } finally {
    commands.mockRestore();
  }
  using db = open(database(spec), true);
  expect(accepted(db, 'plan')).toBeDefined();
  const facts = readFacts(db);
  expect(facts.invocations.map(row => row.model)).toEqual(['model-a', 'model-a', 'model-b', 'model-b', 'model-b']);
  expect(facts.attempts.filter(item => item.name === 'plan')).toHaveLength(5);
});
