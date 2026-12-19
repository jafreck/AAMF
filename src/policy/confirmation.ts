import type { Issue } from '../contracts.ts';

export function confirmationFindings(pending: readonly { key: number; finding: Issue }[],
  causal: readonly { key: number; path: string }[]): Issue[] {
  const edits = Map.groupBy(causal, edit => edit.key);
  return pending.map(({ key, finding }) => ({
    ...finding, paths: (edits.get(key) ?? []).map(edit => edit.path).sort(),
  }));
}
