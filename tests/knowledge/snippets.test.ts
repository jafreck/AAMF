import '../helpers/memory-workspace-fs.ts';
import { expect, it } from 'vitest';
import { spec, work } from '../helpers/agent.ts';
import { materialize } from '../../src/agents/roles.ts';
import { assignedSnippets } from '../../src/knowledge/snippets.ts';

it.each([6000, 50000])('delivers complete assigned snippets with %i multibyte characters and no neighbors', async size => {
  const large = `${'例'.repeat(size)}\r\n`;
  const ranges = [{ path: 'a', start: 2, end: 2 }, { path: 'a', start: 4, end: 4 }, { path: 'b', start: 1, end: 1 }];
  const lines = new Map([['a', 4], ['b', 1], ['neighbor', 1]]);
  const reads: string[] = [];
  const context = await assignedSnippets(['a', 'b'], ranges, lines, async file => {
    reads.push(file);
    return file === 'a' ? `unassigned\n${large}unassigned\nend` : 'second file';
  });
  expect(reads).toEqual(['a', 'b']);
  const request = materialize(spec, [], { ...work, ranges, context });
  const suffix = JSON.parse(request.suffix);
  const delivered = suffix.inputFiles ? request.files.find(file => file.name === suffix.inputFiles.context.name)?.content : suffix.context;
  expect(JSON.parse(delivered)).toEqual([
    { file: 'a', lines: 4, ranges: ranges.slice(0, 2), text: `${large}end` },
    { file: 'b', lines: 1, ranges: ranges.slice(2), text: 'second file' },
  ]);
});

it('refuses invalid assignments instead of falling back to a wider source selection', async () => {
  const lines = new Map([['a', 2], ['b', 1]]);
  const read = async () => 'first\nlast';
  const range = { path: 'a', start: 1, end: 2 };
  await expect(assignedSnippets(['b'], [range], lines, read)).rejects.toThrow('outside assigned source');
  await expect(assignedSnippets(['a'], [{ ...range, end: 3 }], lines, read)).rejects.toThrow('outside assigned source');
  await expect(assignedSnippets(['a', 'b'], [range], lines, read)).rejects.toThrow('Missing assigned range');
});
