import '../../shared/memory-workspace-fs.ts';
import { work } from '../../shared/agent.ts';
import { expect, it } from 'vitest';
import { materialize } from '../../../src/agents/roles.ts';
import { role, type Role } from '../../../src/contracts.ts';
import { schema } from '../../../src/spec.ts';

const spec = schema.parse({
  projectName: 'addition', source: { path: 'source', language: 'typescript' },
  target: { outputPath: 'target', language: 'javascript' },
});
const path = 'lib/add.js';
const plan = {
  architecture: 'Pure functions', units: [{
    id: 'math', root: 'lib', contract: 'Add numbers',
    tasks: [{ id: 'sum', description: 'Implement sum', sources: ['add.ts'], paths: [path], obligations: ['signed'] }],
  }],
  obligations: [{ id: 'signed', description: 'Accept negative values' }],
  finalization: { tests: ['test.js'], documentation: ['README.md'] },
};

function request(name: Role) {
  return materialize(spec, {
    role: name, workId: 'math/sum', attempt: 1, source: 'revision', plan: name === 'planner' ? null : 'frozen',
    target: 'candidate', scope: [path], obligations: ['signed'], contract: 'Add numbers',
    architecture: 'Pure functions', instructions: 'Check signs', context: 'return a + b;', findings: [],
  });
}

it.each(role.options)('accepts authorized %s result', name => {
  const job = request(name);
  const fields = name === 'planner' ? { plan } : name === 'auditor'
    ? { witnessed: ['signed'], citations: [{ id: 'signed', path, line: 1, reason: 'No sign conversion' }] }
    : { outputFiles: [path] };
  const shell = ['resolver', 'finalizer'].includes(name);
  expect(job.grants).toEqual({ read: true, write: 'outputFiles' in fields, shell, delegate: false });
  expect(materialize(spec, job.work, { digest: 'candidate', edits: [] }).grants).toMatchObject({ write: false, shell: false });
  expect(job.parse({ status: 'pass', summary: 'Signed addition', ...fields })).toMatchObject(fields);
});

it('rejects malformed or cross-role fields', () => {
  expect(() => request('planner').parse({ status: 'pass', summary: 'Extra', plan, outputFiles: [path] })).toThrow(/outputFiles/);
  expect(() => request('auditor').parse({ status: 'pass', summary: 'Extra', outputFiles: [path] })).toThrow(/outputFiles/);
  expect(() => request('auditor').parse({
    status: 'pass', summary: 'Dup findings',
    findings: [
      { id: 'f1', message: 'a', paths: [path], obligations: [] },
      { id: 'f1', message: 'b', paths: [path], obligations: [] },
    ],
  })).toThrow(/Duplicate finding/);
  expect(() => request('auditor').parse({
    status: 'pass', summary: 'Bad defer',
    findings: [{ id: 'f1', message: 'a', paths: [path], obligations: [], severity: 'major', deferredToStage: 4 }],
  })).toThrow(/deferredToStage/);
});

it('accepts structured audit findings with repairGroup, deferredToStage, and spilloverReview', () => {
  const auditJob = materialize(spec, { ...work, scope: ['lib/main.rs'], role: 'auditor', job: 'parity' });
  const parsed = auditJob.parse({
    status: 'failed',
    summary: 'found parity gap',
    findings: [
      { id: 'f1', message: 'missing branch', paths: ['lib/main.rs'], obligations: ['roundtrip'], severity: 'major', repairGroup: 'framing' },
      { id: 'f2', message: 'unused pub fn', paths: ['lib/main.rs'], obligations: [], severity: 'minor', deferredToStage: 4 },
    ],
    spilloverReview: [{ path: 'lib/mod.rs', approved: true, note: 'registers module' }],
  });
  expect(parsed.findings).toHaveLength(2);
  expect(parsed.findings[0].repairGroup).toBe('framing');
  expect(parsed.findings[1].deferredToStage).toBe(4);
  expect(parsed.spilloverReview).toEqual([{ path: 'lib/mod.rs', approved: true, note: 'registers module' }]);
});

it('accepts justified outOfScopeEdits and replanRequest on implementer and resolver jobs', () => {
  const taskJob = materialize(spec, { ...work, role: 'implementer', job: 'task' });
  expect(taskJob.parse({
    status: 'pass',
    summary: 'implemented with barrel export',
    outOfScopeEdits: [{ path: 'lib/mod.rs', reason: 'export new submodule' }],
  })).toMatchObject({ outOfScopeEdits: [{ path: 'lib/mod.rs', reason: 'export new submodule' }] });

  expect(() => taskJob.parse({
    status: 'pass',
    summary: 'dup spillover',
    outOfScopeEdits: [
      { path: 'lib/mod.rs', reason: 'one' },
      { path: 'lib/mod.rs', reason: 'two' },
    ],
  })).toThrow(/Duplicate out-of-scope edit/);

  const replanRequest = { reason: 'unit should be split' };
  expect(taskJob.parse({ status: 'failed', summary: 'need split', replanRequest })).toMatchObject({ replanRequest });

  const repairJob = materialize(spec, {
    ...work, role: 'resolver', job: 'parity',
    findings: [{ id: 'missing', message: 'export', paths: ['lib'], obligations: [] }],
  });
  expect(repairJob.parse({
    status: 'pass',
    summary: 'repaired',
    outOfScopeEdits: [{ path: 'helper.rs', reason: 'update shared signature' }],
  })).toMatchObject({ outOfScopeEdits: [{ path: 'helper.rs', reason: 'update shared signature' }] });

  const replanJob = materialize(spec, { ...work, role: 'planner', job: 'replan', scope: [] });
  const planPatch = { units: plan.units };
  expect(replanJob.parse({ status: 'pass', summary: 'patched', planPatch })).toMatchObject({ planPatch });
  const proposalJob = materialize(spec, { ...work, role: 'planner', job: 'proposal', plan: null, scope: [] });
  expect(() => proposalJob.parse({ status: 'pass', summary: 'patched', plan, planPatch })).toThrow('planPatch');
  expect(() => taskJob.parse({ status: 'pass', summary: 'patched', outputFiles: ['lib/a.rs'], planPatch })).toThrow('planPatch');
});
