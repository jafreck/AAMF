import { expect, it } from 'vitest';
import { materialize } from '../src/agents/roles.ts';
import { role, type Role } from '../src/contracts.ts';
import { schema } from '../src/spec.ts';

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
  return materialize(spec, [], {
    role: name, workId: 'math/sum', attempt: 1, source: 'revision', plan: name === 'architect' ? null : 'frozen',
    target: 'candidate', scope: [path], obligations: ['signed'], contract: 'Add numbers',
    architecture: 'Pure functions', instructions: 'Check signs', context: 'return a + b;', findings: [],
  });
}

it.each(role.options)('accepts authorized %s result', name => {
  const job = request(name);
  const fields = name === 'architect' ? { plan } : name === 'auditor'
    ? { checkedFiles: [path], witnessed: ['signed'], citations: [{ id: 'signed', path, line: 1, reason: 'No sign conversion' }] }
    : { outputFiles: [path] };
  const shell = ['implementer', 'resolver', 'e2e-tester'].includes(name);
  expect(job.grants).toEqual({ read: true, write: 'outputFiles' in fields, shell, delegate: false });
  expect(materialize(spec, [], job.work, { digest: 'candidate', edits: [] }).grants).toMatchObject({ write: false, shell: false });
  expect(job.parse({ status: 'pass', summary: 'Signed addition', ...fields })).toMatchObject(fields);
});

it.each(role.options)('rejects unauthorized %s result', name => {
  const job = request(name);
  const claim = name === 'architect' ? { plan, outputFiles: [path] } : name === 'auditor'
    ? { witnessed: ['overflow'], checkedFiles: [path], citations: [{ id: 'overflow', path, reason: 'not assigned' }] }
    : { outputFiles: [`${path}.bak`] };
  expect(() => job.parse({ status: 'pass', summary: 'Extra work', ...claim })).toThrow(
    name === 'architect' ? /outputFiles/ : /outside assignment/i,
  );
});
