import '../../shared/memory-workspace-fs.ts';
import { spec, work } from '../../shared/agent.ts';
import { expect, it } from 'vitest';
import { materialize } from '../../../src/agents/roles.ts';
import { auditGateEvidence, causalEvidence } from '../../../src/policy/context.ts';
import { targetEvidence } from '../../../src/policy/prompt.ts';
import type { Assignment } from '../../../src/contracts.ts';

it('carries structured dependency policy exceptions without treating an open policy as an allowlist', () => {
  spec.policy.prohibitedDependencies = ['blocked'];
  spec.policy.allowedDependencies = ['permitted'];
  const policyFile = (target: typeof spec) => {
    const req = materialize(target, work);
    const jsonLine = req.prefix.split('\n').find(line => line.includes('"policy":'));
    if (jsonLine) return JSON.parse(jsonLine.slice(jsonLine.indexOf('{'))) as { policy: typeof spec.policy; dependencyGuidance?: string };
    return JSON.parse(req.files.find(f => f.name.startsWith('workspace-'))!.content) as { policy: typeof spec.policy; dependencyGuidance?: string };
  };
  const openPolicy = policyFile(spec);
  expect(openPolicy.policy).toMatchObject({
    allowExternalDependencies: true, allowedDependencies: ['permitted'], prohibitedDependencies: ['blocked'],
  });
  expect(typeof openPolicy.dependencyGuidance).toBe('string');
  spec.policy.allowExternalDependencies = false;
  const restricted = policyFile(spec);
  expect(restricted.policy).toMatchObject({
    allowExternalDependencies: false, allowedDependencies: ['permitted'], prohibitedDependencies: ['blocked'],
  });
  expect(restricted.dependencyGuidance).not.toBe(openPolicy.dependencyGuidance);
  spec.policy.allowedDependencies = [];
  const emptyAllowlist = policyFile(spec);
  expect(emptyAllowlist.policy).toMatchObject({
    allowExternalDependencies: false, allowedDependencies: [], prohibitedDependencies: ['blocked'],
  });
  expect(emptyAllowlist.dependencyGuidance).not.toBe(restricted.dependencyGuidance);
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

it('pins complete planner constraints, overview, prior answer and unbounded assignment lists without truncation', () => {
  const large = '例'.repeat(50000);
  const assignment = { ...work, role: 'planner' as const, architecture: `design ${large}`,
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
  const make = (changes: Partial<Assignment>) => materialize(spec, { ...work, job: 'task', ...changes });
  const initial = make({});
  const attached = make({ attempt: 2, context: '例'.repeat(50000), target: 'other-tree' });
  const recovery = materialize(spec, initial.work, { digest: 'edited', edits: [], error: 'wrong files' });
  for (const request of [make({ attempt: 2 }), attached, recovery]) {
    expect(request.prefix).toBe(initial.prefix);
    expect(request.prefixHash).toBe(initial.prefixHash);
    expect(request.promptHash).not.toBe(initial.promptHash);
  }
  expect(JSON.parse(attached.suffix).inputFiles).toBeDefined();
  const discovery = make({ role: 'auditor', job: 'discovery' });
  const verdict = make({ role: 'auditor', job: 'verdict' });
  const schemaStart = discovery.prefix.indexOf('Output schema:');
  expect(schemaStart).toBeGreaterThan(0);
  expect(verdict.prefix.startsWith(discovery.prefix.slice(0, schemaStart))).toBe(true);
  const planner = make({ role: 'planner', job: 'proposal', architecture: '' });
  const differentProject = materialize({ ...spec, projectName: 'different' }, work);
  for (const request of [planner, discovery, verdict, differentProject]) {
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
  const design = { ...work, role: 'planner' as const };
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

it('provides planning guidance only to the planner and requirements to every role', () => {
  const constrained = { ...spec, guidance: ['Use one crate per worker role.'],
    requirements: [{ id: 'latency', description: 'Keep p99 latency bounded.' }] };
  const planner = materialize(constrained, { ...work, role: 'planner' });
  const implementer = materialize(constrained, work);
  expect(planner.prompt).toContain('Use one crate per worker role.');
  expect(planner.prompt).toContain('"maxApiEvolutionsPerUnit":2');
  expect(implementer.prompt).not.toContain('Use one crate per worker role.');
  expect(implementer.prompt).not.toContain('"maxApiEvolutionsPerUnit":2');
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

it('builds deterministic auditor gate evidence without wall-clock timings and marks skipped gates', () => {
  const first = auditGateEvidence('tree-a', [
    { name: 'manifest-policy', passed: true, skipped: true, diagnostics: 'Skipped: no manifest or lockfile modified', durationMs: 1 },
    { name: 'unit-build', passed: true, diagnostics: 'ok', durationMs: 5 },
  ]);
  const second = auditGateEvidence('tree-a', [
    { name: 'manifest-policy', passed: true, skipped: true, diagnostics: 'Skipped: no manifest or lockfile modified', durationMs: 99 },
    { name: 'unit-build', passed: true, diagnostics: 'ok', durationMs: 420 },
  ]);
  expect(first.content).toBe(second.content);
  expect(JSON.parse(first.content)).toEqual({
    gates: [
      { gate: 'manifest-policy', passed: true, skipped: true },
      { gate: 'unit-build', passed: true },
    ],
  });
  const causal = causalEvidence('tree-a', [], [], [], [
    { name: 'unit-test', passed: true, diagnostics: '1 passed', durationMs: 123 },
  ]);
  expect(JSON.parse(causal.content)).toMatchObject({
    gates: [{ gate: 'unit-test', passed: true }],
  });
  expect(causal.content).not.toContain('durationMs');
});
