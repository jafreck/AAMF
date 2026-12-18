export interface TargetContextSection {
  readonly path: string;
  readonly firstLine: number;
  readonly lines: readonly string[];
  readonly kind: 'source' | 'indexed signature';
}

const omitted = '\n\n[Additional target context omitted.]';

/** Present excerpts without normalizing source text or inferring declarations. */
export function renderTargetContext(treeOid: string, sections: Iterable<TargetContextSection>, maxBytes: number): string | undefined {
  const intro = `Target tree ${treeOid}. Selected context only; not a complete API inventory.`;
  let output = intro;
  let truncated = false;
  for (const section of sections) {
    if (!section.lines.length) continue;
    const header = `\n\n${JSON.stringify(section.path)}:${section.firstLine} (${section.kind})`;
    const rows = section.lines.map((line, i) => section.kind === 'source' ? `\n    ${section.firstLine + i}: ${line}` : `\n    ${line}`);
    const before = output.length;
    for (const row of rows) {
      const next = output.length === before ? header + row : row;
      if (Buffer.byteLength(output + next + omitted, 'utf8') > maxBytes) {
        truncated = true;
        break;
      }
      output += next;
    }
  }
  if (output === intro) return undefined;
  return truncated ? output + omitted : output;
}
