import { readFile } from 'node:fs/promises';
import { join } from 'node:path/posix';
import { ResponseCorrection, type Result } from '../contracts.ts';

export async function validateCitationLines(root: string, value: Pick<Result, 'citations'>) {
  const counts = new Map<string, number | null>();
  for (const citation of value.citations ?? []) {
    if (citation.line === undefined) continue;
    let count = counts.get(citation.path);
    if (count === undefined) {
      try {
        const text = await readFile(join(root, citation.path), 'utf8');
        count = text.split('\n').length - Number(text.endsWith('\n'));
      } catch {
        count = null;
      }
      counts.set(citation.path, count);
    }
    if (count === null) throw new ResponseCorrection(`Citation for ${citation.id} names a missing file: ${citation.path}`);
    if (citation.line > count) {
      throw new ResponseCorrection(`Citation line ${citation.line} is beyond the ${count} lines of ${citation.path}`);
    }
  }
}
