import { sourceRange, type SourceRange } from '../contracts.ts';

export function completeSourceRanges(
  files: readonly string[],
  ranges: readonly SourceRange[] | undefined,
  lines: ReadonlyMap<string, number>,
): readonly SourceRange[] | undefined {
  if (!ranges?.length) return undefined;
  const covered = new Set(ranges.map(range => range.path));
  const completed: SourceRange[] = [...ranges];
  for (const file of files) {
    if (covered.has(file)) continue;
    covered.add(file);
    const count = lines.get(file) ?? 0;
    if (count > 0) completed.push({ path: file, start: 1, end: count });
  }
  return completed;
}

export async function assignedSnippets(
  requested: readonly string[],
  ranges: readonly SourceRange[] | undefined,
  lines: ReadonlyMap<string, number>,
  read: (file: string) => Promise<string>,
) {
  const paths = new Set(requested);
  const assignments = new Map<string, SourceRange[]>();
  for (const range of ranges ?? []) {
    sourceRange.parse(range);
    if (!paths.has(range.path) || range.end > (lines.get(range.path) ?? 0)) {
      throw new Error(`Range outside assigned source: ${range.path}`);
    }
    const assigned = assignments.get(range.path) ?? [];
    assigned.push(range);
    assignments.set(range.path, assigned);
  }
  const context = [];
  for (const file of paths) {
    const count = lines.get(file);
    if (count === undefined) throw new Error(`Unknown indexed source: ${file}`);
    const assigned = assignments.get(file);
    if (ranges?.length && !assigned && count > 0) throw new Error(`Missing assigned range: ${file}`);
    const source = await read(file);
    let text = source;
    if (assigned && !(assigned.length === 1 && assigned[0].start === 1 && assigned[0].end === count)) {
      const parts = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      text = assigned.map(({ start, end }) => parts.slice(start - 1, end).join('')).join('');
    }
    const resolvedRanges = assigned ?? (count > 0 ? [{ path: file, start: 1, end: count }] : []);
    context.push({ file, lines: count, ranges: resolvedRanges, text });
  }
  return JSON.stringify(context);
}
