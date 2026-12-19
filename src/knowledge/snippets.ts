import { sourceRange, type SourceRange } from '../contracts.ts';
import { includeReferences, type sourceReferences } from '../policy/source-references.ts';

export async function assignedSnippets(requested: readonly string[], ranges: readonly SourceRange[] | undefined,
  lines: ReadonlyMap<string, number>, read: (file: string) => Promise<string>, references?: ReturnType<typeof sourceReferences>) {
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
  const referenced = Map.groupBy(references?.ranges ?? [], range => range.path);
  const context = [];
  for (const file of new Set([...paths, ...referenced.keys()])) {
    const count = lines.get(file);
    if (count === undefined) throw new Error(`Unknown indexed source: ${file}`);
    let assigned = assignments.get(file);
    if (paths.has(file) && ranges?.length && !assigned) throw new Error(`Missing assigned range: ${file}`);
    const extra = referenced.get(file);
    if (extra && (assigned || !paths.has(file))) assigned = includeReferences(assigned ?? [], extra);
    const source = await read(file);
    let text = source;
    if (assigned && !(assigned.length === 1 && assigned[0].start === 1 && assigned[0].end === count)) {
      const parts = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      text = assigned.map(({ start, end }) => parts.slice(start - 1, end).join('')).join('');
    }
    context.push({ file, lines: count, ranges: assigned ?? [{ path: file, start: 1, end: count }], text });
  }
  return JSON.stringify([...context, ...references?.errors ?? []]);
}
