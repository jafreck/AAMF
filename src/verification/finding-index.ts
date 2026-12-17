import type { GateFinding } from '../spec/contracts.js';
import { normalizeRepoRelativePath } from '../workspace/paths.js';

export interface FindingIndexEntry<T> {
  readonly id: string;
  readonly gateName?: string;
  readonly aliases?: readonly (string | undefined)[];
  readonly value: T;
}

/** A transient identity index: canonical IDs win over aliases; ambiguous aliases never pick a finding. */
export class FindingIndex<T> {
  private readonly entries = new Map<string, FindingIndexEntry<T>>();
  private readonly byKey = new Map<string, Set<string>>();

  add(entry: FindingIndexEntry<T>): void {
    const key = `${entry.gateName ?? ''}\0${entry.id}`;
    const existing = this.entries.get(key);
    const aliases = [...new Set([...(existing?.aliases ?? []), ...(entry.aliases ?? [])])];
    this.entries.set(key, { ...entry, aliases });
    for (const alias of [entry.id, ...aliases]) {
      if (!alias) continue;
      const keys = this.byKey.get(alias);
      if (keys) keys.add(key);
      else this.byKey.set(alias, new Set([key]));
    }
  }

  get(id: string, gateName?: string): FindingIndexEntry<T> | undefined {
    const keys = this.byKey.get(id);
    if (!keys) return undefined;
    const candidates = [...keys].map((key) => this.entries.get(key)!)
      .filter((entry) => gateName === undefined || entry.gateName === undefined || entry.gateName === gateName);
    const canonical = candidates.filter((entry) => entry.id === id);
    const matches = canonical.length > 0 ? canonical : candidates;
    if (matches.length === 1) return matches[0];
    if (gateName !== undefined) {
      const scoped = matches.filter((entry) => entry.gateName === gateName);
      if (scoped.length === 1) return scoped[0];
    }
    return undefined;
  }
}

/** Stable Stage 5 duplicate identity; do not include message or repairs in this key. */
export function findingIdentityKey(finding: Pick<GateFinding, 'id' | 'filePath' | 'line' | 'category'>): string {
  const file = finding.filePath ? normalizeRepoRelativePath(finding.filePath) : undefined;
  return `${finding.id}\0${file ?? ''}\0${finding.line ?? ''}\0${finding.category}`;
}

/** Qualify collisions using the existing shard/regression owner and numeric suffix convention. */
export function uniqueFindingId(id: string, owner: string, used: Set<string>): string {
  let result = id;
  if (used.has(result)) {
    result = `${owner}:${id}`;
    let suffix = 2;
    while (used.has(result)) result = `${owner}:${id}:${suffix++}`;
  }
  used.add(result);
  return result;
}
