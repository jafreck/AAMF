import { sourceRange, type SourceRange } from '../contracts.ts';

type Declaration = { name: string; start_line: number; end_line: number };

export function sourceReferences(references: readonly string[], lines: ReadonlyMap<string, number>,
  declarations: (path: string) => readonly Declaration[]) {
  const ranges: SourceRange[] = [];
  const errors: { sourceRef: string; error: string }[] = [];
  for (const sourceRef of new Set(references)) {
    const match = /^([^:]+)(?:::(.+)|:(\d+)(?:-(\d+))?)?$/.exec(sourceRef);
    const count = match && lines.get(match[1]);
    if (!match || !count) {
      errors.push({ sourceRef, error: 'Unknown source path or invalid reference' });
      continue;
    }
    const [, path, symbol, first, last] = match;
    let start = first ? Number(first) : 1;
    let end = first ? Number(last ?? first) : count;
    if (symbol) {
      const candidates = declarations(path).filter(item => item.name === symbol);
      if (candidates.length !== 1) {
        errors.push({ sourceRef, error: candidates.length ? 'Ambiguous source symbol' : 'Unknown source symbol' });
        continue;
      }
      start = candidates[0].start_line;
      end = candidates[0].end_line;
    }
    const parsed = sourceRange.safeParse({ path, start, end });
    if (!parsed.success || end > count) errors.push({ sourceRef, error: 'Invalid source range' });
    else ranges.push(parsed.data);
  }
  return { ranges, errors };
}

export function includeReferences(assigned: readonly SourceRange[], references: readonly SourceRange[]) {
  const ranges: SourceRange[] = [];
  for (const range of [...assigned, ...references].sort((a, b) => a.start - b.start)) {
    const prior = ranges.at(-1);
    if (prior && prior.end >= range.start) prior.end = Math.max(prior.end, range.end);
    else ranges.push({ ...range });
  }
  return ranges;
}
