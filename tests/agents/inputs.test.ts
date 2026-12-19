import '../helpers/memory-workspace-fs.ts';
import { spec, work } from '../helpers/agent.ts';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { materialize } from '../../src/agents/roles.ts';

it('freezes input and tool grants, retaining all inclusive source ranges ahead of optional Lore context', () => {
  const ranges = [{ path: 'a.c', start: 2, end: 9 }, { path: 'a.c', start: 12, end: 14 }];
  const context = JSON.stringify([{ file: 'a.c', ranges, text: '例'.repeat(50000), symbols: ['optional'] }]);
  const request = materialize(spec, [], { ...work, ranges, context });
  ranges[0].end = 100;
  const suffix = JSON.parse(request.suffix);
  expect(JSON.parse(suffix.context)).toEqual([{ file: 'a.c', ranges: request.work.ranges }]);
  expect(suffix.ranges.map((r: { end: number }) => r.end)).toEqual([9, 14]);
  expect(Object.isFrozen(request.work.ranges![0])).toBe(true);
  expect(Object.isFrozen(request.grants)).toBe(true);
  expect(request.files[0].content).toBe(context);
  expect(Object.isFrozen(request.files[0])).toBe(true);
  expect(suffix.inputFiles.context.sha256).toBe(createHash('sha256').update(context).digest('hex'));
});

it('pins complete architect constraints, overview, prior answer and unbounded assignment lists without truncation', () => {
  const large = '例'.repeat(50000);
  const assignment = { ...work, role: 'architect' as const, architecture: `design ${large}`,
    context: `overview ${large}`, instructions: `previous answer ${large}` };
  const request = materialize(spec, [large], assignment);
  const suffix = JSON.parse(request.suffix);
  expect(Buffer.byteLength(request.prefix)).toBeLessThan(120 * 1024);
  expect(Buffer.byteLength(request.suffix)).toBeLessThan(120 * 1024);
  for (const key of ['context', 'instructions'] as const) {
    expect(request.files.find(f => f.name === suffix.inputFiles[key].name)?.content).toBe(assignment[key]);
  }
  expect(request.files.find(f => f.name.startsWith('architecture-'))?.content).toBe(assignment.architecture);
  expect(JSON.parse(request.files.find(f => f.name.startsWith('project-'))!.content).hints).toEqual([large]);
  const scope = Array.from({ length: 10000 }, (_, i) => `file-${i}.txt`);
  const fallback = materialize(spec, [], { ...work, scope });
  expect(fallback.files.filter(file => file.name.endsWith('.txt'))).toHaveLength(1);
  expect(JSON.parse(fallback.files[0].content).scope).toEqual(scope);
  expect(JSON.parse(fallback.suffix).inputFiles.assignment.sha256).toBe(fallback.files[0].sha256);
});
