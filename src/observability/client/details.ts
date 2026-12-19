import { maxAttempts, type AttemptDetail } from '../model.ts';

// Private attempt text, fetched on demand from the live server and never part of
// the snapshot. Closed attempts do not change, so they are fetched once.
export class Details {
  private cache = new Map<number, AttemptDetail>();
  private failed = false;
  readonly available: boolean;

  constructor(available: boolean) {
    this.available = available;
  }

  get(id: number) {
    return this.cache.get(id);
  }

  get broken() {
    return this.failed;
  }

  // Resolves true when anything new arrived. `open` lists attempts that may still change.
  async load(ids: readonly number[], open: ReadonlySet<number>): Promise<boolean> {
    if (!this.available) return false;
    const want = ids.filter(id => !this.cache.has(id) || open.has(id));
    let changed = false;
    for (let i = 0; i < want.length; i += maxAttempts) {
      try {
        const response = await fetch(`/api/attempts?ids=${want.slice(i, i + maxAttempts).join(',')}`);
        if (!response.ok) throw new Error(String(response.status));
        const rows = await response.json() as AttemptDetail[];
        for (const row of rows) this.cache.set(row.id, row);
        this.failed = false;
        changed = true;
      } catch {
        this.failed = true;
        return changed;
      }
    }
    return changed;
  }
}
