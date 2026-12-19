import { maxAttempts, type AttemptDetail } from '../model.ts';

const capacity = 256;

export class Details {
  private cache = new Map<number, AttemptDetail>();
  private stale = new Set<number>();
  private pending = new Set<number>();
  private run: string | null = null;
  private failed = false;
  readonly available: boolean;

  constructor(available: boolean) {
    this.available = available;
  }

  bind(run: string) {
    if (run === this.run) return;
    this.run = run;
    this.cache.clear();
    this.stale.clear();
  }

  get(id: number) {
    const detail = this.cache.get(id);
    if (detail) {
      this.cache.delete(id);
      this.cache.set(id, detail);
    }
    return detail;
  }

  get broken() {
    return this.failed;
  }

  provisional(id: number) {
    return this.stale.has(id);
  }

  async load(ids: readonly number[], open: ReadonlySet<number>): Promise<boolean> {
    if (!this.available) return false;
    const run = this.run;
    const want = ids.filter(id => !this.pending.has(id) && (!this.cache.has(id) || this.stale.has(id) || open.has(id)));
    let changed = false;
    for (let i = 0; i < want.length; i += maxAttempts) {
      const batch = want.slice(i, i + maxAttempts);
      for (const id of batch) this.pending.add(id);
      try {
        const response = await fetch(`/api/attempts?ids=${batch.join(',')}`);
        if (!response.ok) throw new Error(String(response.status));
        const rows = await response.json() as AttemptDetail[];
        if (run !== this.run) return changed;
        for (const row of rows) {
          this.cache.delete(row.id);
          this.cache.set(row.id, row);
          if (open.has(row.id)) this.stale.add(row.id);
          else this.stale.delete(row.id);
        }
        for (const id of this.cache.keys()) {
          if (this.cache.size <= capacity) break;
          this.cache.delete(id);
          this.stale.delete(id);
        }
        this.failed = false;
        changed = true;
      } catch {
        this.failed = true;
        return changed;
      } finally {
        for (const id of batch) this.pending.delete(id);
      }
    }
    return changed;
  }
}
