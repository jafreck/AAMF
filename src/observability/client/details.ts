import { detailHeaders, maxAttempts, type BoundedStepDetail, type DetailMarker } from '../model.ts';

const capacity = 256;

export class Details {
  private cache = new Map<number, BoundedStepDetail>();
  private stale = new Set<number>();
  private pending = new Map<number, symbol>();
  private marker: DetailMarker | null = null;
  private failed = false;
  readonly available: boolean;

  constructor(available: boolean) {
    this.available = available;
  }

  bind(marker: DetailMarker) {
    if (!marker.runId || !Number.isSafeInteger(marker.revision) || marker.revision < 0) throw new Error('Invalid run marker');
    const next = { runId: marker.runId, revision: marker.revision };
    if (next.runId === this.marker?.runId && next.revision === this.marker.revision) return;
    if (next.runId !== this.marker?.runId) {
      this.cache.clear();
      this.stale.clear();
    }
    this.marker = next;
    this.pending.clear();
    this.failed = false;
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
    if (!this.available || !this.marker) return false;
    const marker = this.marker;
    const want = ids.filter(id => !this.pending.has(id) && (!this.cache.has(id) || this.stale.has(id) || open.has(id)));
    let changed = false;
    for (let i = 0; i < want.length; i += maxAttempts) {
      const batch = want.slice(i, i + maxAttempts);
      const token = Symbol();
      for (const id of batch) this.pending.set(id, token);
      try {
        const scope = batch.join(',');
        const cursor = { ...marker, view: 'inspector', scope, ordering: 'id', offset: 0, limit: 100 };
        const response = await fetch(`/api/attempts?${new URLSearchParams({ ids: scope, cursor: JSON.stringify(cursor) })}`);
        if (marker !== this.marker || response.status === 409) return changed;
        if (!response.ok) throw new Error(String(response.status));
        const returned = responseMarker(response);
        if (returned.runId !== marker.runId || returned.revision !== marker.revision) return changed;
        const rows = await response.json() as BoundedStepDetail[];
        if (marker !== this.marker) return changed;
        for (const row of rows) {
          const stepId = row.step.id;
          this.cache.delete(stepId);
          this.cache.set(stepId, row);
          if (open.has(stepId)) this.stale.add(stepId);
          else this.stale.delete(stepId);
        }
        for (const id of this.cache.keys()) {
          if (this.cache.size <= capacity) break;
          this.cache.delete(id);
          this.stale.delete(id);
        }
        this.failed = false;
        changed = true;
      } catch {
        if (marker !== this.marker) return changed;
        this.failed = true;
        return changed;
      } finally {
        for (const id of batch) if (this.pending.get(id) === token) this.pending.delete(id);
      }
    }
    return changed;
  }
}

function responseMarker(response: Response): DetailMarker {
  const runId = response.headers.get(detailHeaders.runId);
  const revision = response.headers.get(detailHeaders.revision);
  if (!runId || revision === null || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) {
    throw new Error('Invalid detail marker');
  }
  return { runId, revision: Number(revision) };
}
