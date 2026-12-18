// Only exact, fully qualified ref names are accepted, not revision expressions or patterns.
export function validateRefName(ref: string): void {
  for (let i = 0; i < ref.length; i++) {
    const char = ref.charCodeAt(i);
    if (char <= 32 || char === 127) throw new Error(`Invalid Git ref name: ${JSON.stringify(ref)}`);
  }
  if (!ref.startsWith('refs/') || ref.endsWith('.') || ref.includes('..') || ref.includes('@{')
    || /[~^:?*\\]/u.test(ref) || ref.includes('[')
    || ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    throw new Error(`Invalid Git ref name: ${JSON.stringify(ref)}`);
  }
}

export async function readRefs(
  runGit: (args: readonly string[]) => Promise<string>,
  refs: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const wanted = new Set(refs);
  for (const ref of wanted) validateRefName(ref);
  if (wanted.size === 0) return new Map();
  // objecttype makes Git verify that the referenced object exists. The caller treats
  // stderr as an error: for-each-ref can otherwise silently skip broken loose refs.
  const raw = await runGit(['for-each-ref', '--format=%(refname)%09%(objectname)%09%(objecttype)', '--', ...wanted]);
  const found = new Map<string, string>();
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [ref, oid, type] = line.split('\t');
    if (!ref || !oid || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) || !type) {
      throw new Error(`Malformed Git ref snapshot for ${[...wanted].join(', ')}`);
    }
    // for-each-ref literal patterns also match descendants at path boundaries.
    if (wanted.has(ref)) found.set(ref, oid);
  }
  return found;
}
