import { expect, it } from 'vitest';
import { buildPrompt } from '../../../src/agents/prompt.ts';
import { assignedSnippets } from '../../../src/knowledge/snippets.ts';
import { makeSpec } from '../../shared/fixtures.ts';

it('delivers complete assigned snippets without unrelated neighbors', async () => {
  const ranges = [{ path: 'a', start: 2, end: 2 }, { path: 'a', start: 4, end: 4 }, { path: 'b', start: 1, end: 1 }];
  const lines = new Map([['a', 4], ['b', 1], ['neighbor', 1]]);
  const reads: string[] = [];
  const context = await assignedSnippets(['a', 'b'], ranges, lines, async file => {
    reads.push(file);
    return file === 'a' ? 'unassigned\nkept\nunassigned\nend' : 'second file';
  });
  expect(reads).toEqual(['a', 'b']);
  expect(JSON.parse(context)).toEqual([
    { file: 'a', lines: 4, ranges: ranges.slice(0, 2), text: 'kept\nend' },
    { file: 'b', lines: 1, ranges: ranges.slice(2), text: 'second file' },
  ]);
});

it('spills oversized assigned snippets into prompt attachments', async () => {
  const spec = makeSpec('/tmp/snippets-test');
  const ranges = [{ path: 'a', start: 1, end: 2 }, { path: 'b', start: 1, end: 1 }];
  const lines = new Map([['a', 2], ['b', 1]]);
  const context = await assignedSnippets(['a', 'b'], ranges, lines, async file => (
    file === 'a' ? 'x'.repeat(70_000) : 'second file'
  ));
  const built = buildPrompt(spec, {
    role: 'worker',
    job: 'task',
    workId: 'task:t1',
    attempt: 1,
    architecture: 'arch',
    scope: ['out.js'],
    guidance: [],
    sourceContext: context,
  });
  expect(built.attachments).toHaveLength(1);
  expect(built.attachments[0].content).toBe(context);
});

it('refuses invalid assignments and treats files omitted from ranges as whole files', async () => {
  const lines = new Map([['a', 2], ['b', 1]]);
  const read = async (file: string) => (file === 'a' ? 'first\nlast' : 'only');
  const range = { path: 'a', start: 1, end: 1 };
  await expect(assignedSnippets(['b'], [range], lines, read)).rejects.toThrow('outside assigned source');
  await expect(assignedSnippets(['a'], [{ ...range, end: 3 }], lines, read)).rejects.toThrow('outside assigned source');
  const mixed = JSON.parse(await assignedSnippets(['a', 'b'], [range], lines, read));
  expect(mixed).toEqual([
    { file: 'a', lines: 2, ranges: [range], text: 'first\n' },
    { file: 'b', lines: 1, ranges: [{ path: 'b', start: 1, end: 1 }], text: 'only' },
  ]);
});

it('handles 0-line empty files without emitting invalid ranges', async () => {
  const lines = new Map([['empty.ts', 0], ['nonempty.ts', 2]]);
  const read = async (file: string) => (file === 'empty.ts' ? '' : 'line1\nline2\n');

  const emptyOnly = JSON.parse(await assignedSnippets(['empty.ts'], undefined, lines, read));
  expect(emptyOnly).toEqual([
    { file: 'empty.ts', lines: 0, ranges: [], text: '' },
  ]);

  const mixed = JSON.parse(
    await assignedSnippets(['empty.ts', 'nonempty.ts'], [{ path: 'nonempty.ts', start: 1, end: 1 }], lines, read),
  );
  expect(mixed).toEqual([
    { file: 'empty.ts', lines: 0, ranges: [], text: '' },
    { file: 'nonempty.ts', lines: 2, ranges: [{ path: 'nonempty.ts', start: 1, end: 1 }], text: 'line1\n' },
  ]);

  await expect(
    assignedSnippets(['empty.ts'], [{ path: 'empty.ts', start: 1, end: 1 }], lines, read),
  ).rejects.toThrow('outside assigned source');
});
