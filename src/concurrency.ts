export const DEFAULT_IO_CONCURRENCY = 32;

export async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (!items.length) return;
  const requested = concurrency === Number.POSITIVE_INFINITY
    ? items.length
    : Number.isFinite(concurrency)
      ? Math.trunc(concurrency)
      : 1;
  const limit = Math.max(1, Math.min(requested, items.length));
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;
  const lanes = Array.from({ length: limit }, async () => {
    while (!failed) {
      try {
        controller.signal.throwIfAborted();
        const index = nextIndex++;
        if (index >= items.length) return;
        await worker(items[index]!, controller.signal);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
          controller.abort(error);
        }
        return;
      }
    }
  });
  try {
    await Promise.all(lanes);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  if (failed) throw firstError;
}

export async function traverseBounded<T>(
  initial: readonly T[],
  concurrency: number,
  worker: (item: T, enqueue: (next: T) => void, signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  let frontier: readonly T[] = initial;
  while (frontier.length) {
    const next: T[] = [];
    await runBounded(frontier, concurrency, (item, laneSignal) => worker(item, value => {
      next.push(value);
    }, laneSignal), signal);
    frontier = next;
  }
}
