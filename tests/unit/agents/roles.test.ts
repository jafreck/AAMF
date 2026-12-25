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
    id: 'math', root: 'lib', contract: 'Add numbers', mode: 'serial',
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
    ? { checkedFiles: [path], witnessed: ['signed'], citations: [{ id: 'signed', path, line: 1, reason: 'No sign conversion' }] }
    : { outputFiles: [path] };
  const shell = ['implementer', 'resolver', 'finalizer'].includes(name);
  expect(job.grants).toEqual({ read: true, write: 'outputFiles' in fields, shell, delegate: false });
  expect(materialize(spec, job.work, { digest: 'candidate', edits: [] }).grants).toMatchObject({ write: false, shell: false });
  expect(job.parse({ status: 'pass', summary: 'Signed addition', ...fields })).toMatchObject(fields);
});

it.each(role.options)('rejects unauthorized %s result', name => {
  const job = request(name);
  const claim = name === 'planner' ? { plan, outputFiles: [path] } : name === 'auditor'
    ? { witnessed: ['overflow'], checkedFiles: [path], citations: [{ id: 'overflow', path, reason: 'not assigned' }] }
    : { outputFiles: [`${path}.bak`] };
  expect(() => job.parse({ status: 'pass', summary: 'Extra work', ...claim })).toThrow(
    name === 'planner' ? /outputFiles/ : /outside assignment/i,
  );
});

it('requires audit evidence tied to assigned ids and checked paths, not self-attestation', () => {
  const request = materialize(spec, { ...work, scope: ['lib/main.rs'], role: 'auditor', job: 'confirmation',
    findings: [{ id: 'defect', message: 'bad output', paths: ['lib/main.rs'], obligations: [] }] });
  const witness = { id: 'roundtrip', path: 'lib/main.rs', reason: 'Inverse operations' };
  const result = { status: 'pass', summary: 'checked', witnessed: ['roundtrip'], confirmed: ['defect'],
    checkedFiles: [witness.path], citations: [witness, { ...witness, id: 'defect', reason: 'No longer loses bits' }] };
  expect(request.parse(result)).toMatchObject(result);
  expect(() => request.parse({ ...result, citations: [witness] })).toThrow('citation');
  expect(() => request.parse({ ...result, confirmed: ['unrelated'] })).toThrow('outside assignment');
  expect(() => request.parse({ ...result, checkedFiles: [] })).toThrow('citation');
  expect(() => request.parse({ ...result, outputFiles: [] })).toThrow('outputFiles');
  expect(() => request.parse({ ...result, checkedFiles: undefined })).toThrow('checkedFiles');
  expect(() => request.parse({ ...result, confirmed: [], citations: [witness] })).toThrow('Missing finding confirmation');
  const verdict = materialize(spec, { ...work, role: 'auditor', job: 'verdict', scope: [witness.path] });
  expect(() => verdict.parse({ ...result, confirmed: [], witnessed: [], citations: [] })).toThrow('Missing obligation verdict');
});

it('keeps failed API and repair scope requests separate from edited or unrelated work', () => {
  const failed = { status: 'failed', summary: 'more authority needed' };
  const apiChangeRequest = { unit: 'core', reason: 'missing export' };
  expect(materialize(spec, work).parse({ ...failed, apiChangeRequest })).toMatchObject({ apiChangeRequest });
  const repair = materialize(spec, { ...work, role: 'resolver', job: 'repair',
    findings: [{ id: 'missing', message: 'export', paths: ['lib'], obligations: [] }] });
  const request = { id: 'missing', paths: ['helper.rs'], reason: 'must re-export' };
  expect(repair.parse({ ...failed, scopeRequests: [request] })).toMatchObject({ scopeRequests: [request] });
  const report = { id: 'gap', message: 'missing branch', paths: ['lib'], sourceRef: 'old.ts::branch' };
  expect(repair.parse({ ...failed, findings: [report] }).findings).toMatchObject([report]);
  expect(() => repair.parse({ ...failed, findings: [{ ...report, rawId: 'forged' }] })).toThrow('rawId');
  expect(() => repair.parse({ ...failed, apiChangeRequest })).toThrow('apiChangeRequest');
  expect(() => repair.parse({ ...failed, scopeRequests: [{ ...request, id: 'other' }] })).toThrow('outside assignment');
  expect(() => repair.parse({ ...failed, scopeRequests: [request], outputFiles: ['lib/a.rs'] })).toThrow('edits');
  const replanRequest = { reason: 'unit should be split' };
  expect(materialize(spec, work).parse({ ...failed, replanRequest })).toMatchObject({ replanRequest });
  expect(() => materialize(spec, work).parse({ ...failed, replanRequest, outputFiles: ['lib/a.rs'] })).toThrow('edits');
  expect(() => repair.parse({ ...failed, replanRequest })).toThrow('replanRequest');
  const replanJob = materialize(spec, { ...work, role: 'planner', job: 'replan', scope: [] });
  const planPatch = { units: plan.units };
  expect(replanJob.parse({ status: 'pass', summary: 'patched', planPatch })).toMatchObject({ planPatch });
  const proposalJob = materialize(spec, { ...work, role: 'planner', job: 'proposal', plan: null, scope: [] });
  expect(() => proposalJob.parse({ status: 'pass', summary: 'patched', plan, planPatch })).toThrow('planPatch');
  expect(() => materialize(spec, work).parse({ status: 'pass', summary: 'patched', outputFiles: ['lib/a.rs'], planPatch })).toThrow('planPatch');
});

it('aligns planner prompt guidance on root units and sources with plan validation', () => {
  const { prompt } = materialize(spec, request('planner').work);
  expect(prompt).not.toMatch(/use a unit\s+rooted at "\."/);
  expect(prompt).toContain('strictly disjoint unit roots');
  expect(prompt).toContain('do not create a "."-rooted unit alongside subdirectory units');
  expect(prompt).toContain('every task must map at least one source file');
  expect(prompt).toContain('Stage 2 scaffolding');
});
