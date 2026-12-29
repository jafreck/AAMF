import '../helpers/memory-workspace-fs.ts';
import { spec, work } from '../helpers/agent.ts';
import { expect, it } from 'vitest';
import { materialize } from '../../src/agents/roles.ts';
import { targetEvidence } from '../../src/policy/prompt.ts';
import type { Assignment } from '../../src/contracts.ts';

it('explains dependency exceptions without treating an open policy as an allowlist', () => {
  spec.policy.prohibitedDependencies = ['blocked'];
  spec.policy.allowedDependencies = ['permitted'];
  const constraints = () => JSON.parse(materialize(spec, work).prompt.split('\n')[0].slice('Project constraints: '.length));
  expect(constraints().dependencyGuidance).toContain('allowedDependencies is not a restriction');
  spec.policy.allowExternalDependencies = false;
  const restricted = constraints();
  expect(restricted.policy).toMatchObject({
    allowExternalDependencies: false, allowedDependencies: ['permitted'], prohibitedDependencies: ['blocked'],
  });
  expect(restricted.dependencyGuidance).toContain('Only external dependencies named in allowedDependencies');
  expect(restricted.dependencyGuidance).toContain('not workspace-local dependencies');
  expect(restricted.dependencyGuidance).toContain('prohibitedDependencies always takes precedence');
  spec.policy.allowedDependencies = [];
  expect(constraints().dependencyGuidance).toContain('No external dependencies are permitted');
});

it('explains ffi policy guidance for forbid, allow-internal, and allow', () => {
  const constraints = (ffi: 'forbid' | 'allow-internal' | 'allow') =>
    JSON.parse(materialize({ ...spec, policy: { ...spec.policy, ffi } }, work).prompt.split('\n')[0].slice('Project constraints: '.length));
  expect(constraints('forbid').ffiGuidance).toContain('forbidden across all first-party');
  expect(constraints('allow-internal').ffiGuidance).toContain('narrowly isolated inside dedicated internal platform');
  expect(constraints('allow-internal').ffiGuidance).toContain('Prohibited dependencies remain forbidden');
  expect(constraints('allow').ffiGuidance).toContain('permitted subject to prohibitedDependencies');
});

it('freezes input and tool grants when oversized source context becomes range-only', () => {
  const ranges = [{ path: 'a.c', start: 2, end: 9 }, { path: 'a.c', start: 12, end: 14 }];
  const context = JSON.stringify([{ file: 'a.c', ranges, text: '例'.repeat(50000), symbols: ['optional'] }]);
  const request = materialize(spec, { ...work, ranges, context });
  ranges[0].end = 100;
  const suffix = JSON.parse(request.suffix);
  expect(JSON.parse(suffix.context)).toEqual([{ file: 'a.c', ranges: request.work.ranges }]);
  expect(suffix.ranges.map((r: { end: number }) => r.end)).toEqual([9, 14]);
  expect(Object.isFrozen(request.work.ranges![0])).toBe(true);
  expect(Object.isFrozen(request.grants)).toBe(true);
  expect(request.files).toEqual([]);
  expect(suffix.inputFiles).toBeUndefined();
});

it('pins complete architect constraints, overview, prior answer and unbounded assignment lists without truncation', () => {
  const large = '例'.repeat(50000);
  const assignment = { ...work, role: 'architect' as const, architecture: `design ${large}`,
    context: `overview ${large}`, instructions: `previous answer ${large}` };
  const request = materialize({ ...spec, guidance: [large] }, assignment);
  const suffix = JSON.parse(request.suffix);
  expect(Buffer.byteLength(request.prefix)).toBeLessThan(120 * 1024);
  expect(Buffer.byteLength(request.suffix)).toBeLessThan(120 * 1024);
  for (const key of ['context', 'instructions'] as const) {
    expect(request.files.find(f => f.name === suffix.inputFiles[key].name)?.content).toBe(assignment[key]);
  }
  expect(request.files.find(f => f.name.startsWith('architecture-'))?.content).toBe(assignment.architecture);
  expect(JSON.parse(request.files.find(f => f.name.startsWith('workspace-'))!.content).guidance).toEqual([large]);
  const scope = Array.from({ length: 10000 }, (_, i) => `file-${i}.txt`);
  const fallback = materialize(spec, { ...work, scope });
  expect(fallback.files.filter(file => file.name.endsWith('.txt'))).toHaveLength(1);
  expect(JSON.parse(fallback.files[0].content).scope).toEqual(scope);
  expect(JSON.parse(fallback.suffix).inputFiles.assignment.sha256).toBe(fallback.files[0].sha256);
});

it('shares a stable system prefix across roles and a longer role prefix across attempts and attachments', () => {
  const make = (changes: Partial<Assignment>) => materialize(spec, { ...work, job: 'serial', ...changes });
  const initial = make({});
  const attached = make({ attempt: 2, context: '例'.repeat(50000), target: 'other-tree' });
  const recovery = materialize(spec, initial.work, { digest: 'edited', edits: [], error: 'wrong files' });
  for (const request of [make({ attempt: 2 }), attached, recovery]) {
    expect(request.prefix).toBe(initial.prefix);
    expect(request.prefixHash).toBe(initial.prefixHash);
    expect(request.promptHash).not.toBe(initial.promptHash);
  }
  expect(attached.prefix).toContain('Read every inputFile');
  const discovery = make({ role: 'auditor', job: 'discovery' });
  const verdict = make({ role: 'auditor', job: 'verdict' });
  const schemaStart = discovery.prefix.indexOf('Output schema:');
  expect(schemaStart).toBeGreaterThan(0);
  expect(verdict.prefix.startsWith(discovery.prefix.slice(0, schemaStart))).toBe(true);
  const architect = make({ role: 'architect', job: 'proposal', architecture: '' });
  const differentProject = materialize({ ...spec, projectName: 'different' }, work);
  for (const request of [architect, discovery, verdict, differentProject]) {
    expect(request.system).toBe(initial.system);
    expect(request.prefix.startsWith(initial.system)).toBe(true);
  }
  for (const field of [work.workId, work.target, work.source, work.instructions, 'wrong files', 'other-tree']) {
    expect(initial.prefix).not.toContain(field);
  }
});

it('canonicalizes unordered constraints without changing guidance or commands', () => {
  spec.guidance = ['second', 'first'];
  spec.target.commands.build = 'compile z && compile a';
  spec.source.languages = ['c', 'zig', 'cpp'];
  spec.source.buildProfiles = [{ name: 'release', defines: ['ZZ', 'AA'] }];
  spec.policy.allowedDependencies = ['z', 'a'];
  spec.policy.prohibitedDependencies = ['y', 'b'];
  const design = { ...work, role: 'architect' as const };
  const first = materialize(spec, design);
  spec.source.languages.reverse();
  spec.source.buildProfiles[0].defines.reverse();
  spec.policy.allowedDependencies.reverse();
  spec.policy.prohibitedDependencies.reverse();
  expect(materialize(spec, design).prompt).toBe(first.prompt);
  expect(first.prefix).toContain('compile z && compile a');
  spec.guidance.reverse();
  expect(materialize(spec, design).prefix).not.toBe(first.prefix);
});

it('provides planning guidance only to the architect and requirements to every role', () => {
  const constrained = { ...spec, guidance: ['Use one crate per worker role.'],
    requirements: [{ id: 'latency', description: 'Keep p99 latency bounded.' }] };
  const architect = materialize(constrained, { ...work, role: 'architect' });
  const implementer = materialize(constrained, work);
  expect(architect.prompt).toContain('Use one crate per worker role.');
  expect(architect.prompt).toContain('"maxApiEvolutionsPerUnit":1');
  expect(implementer.prompt).not.toContain('Use one crate per worker role.');
  expect(implementer.prompt).not.toContain('"maxApiEvolutionsPerUnit":1');
  expect(implementer.prompt).toContain('Keep p99 latency bounded.');
});

it('rejects evidence from a different tree and never carries it in the shared prefix', () => {
  const old = { tree: 'old-tree', kind: 'parity' as const, content: 'obsolete excerpt' };
  const make = (target: string, snapshot: typeof old) => materialize(spec, {
    ...work, role: 'auditor', job: 'verdict', target, evidence: targetEvidence('parity', target, snapshot),
  });
  const original = make(old.tree, old);
  expect(() => make('new-tree', old)).toThrow('Stale parity evidence');
  const next = make('new-tree', { ...old, tree: 'new-tree', content: 'current excerpt' });
  expect(next.prefix).toBe(original.prefix);
  expect(next.prompt).not.toContain(old.content);
  expect(JSON.parse(next.suffix)).toMatchObject({ target: 'new-tree', evidence: 'current excerpt' });
});
