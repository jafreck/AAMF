/** Deterministic mechanics only; callers decide which entries conflict. */
export function connectedRepairComponents<T>(
  items: readonly T[],
  options: {
    readonly keys?: (item: T) => readonly string[];
    readonly overlaps?: (a: T, b: T) => boolean;
  },
): T[][] {
  const parent = items.map((_, i) => i);
  const root = (index: number): number => {
    let current = index;
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]!]!;
      current = parent[current]!;
    }
    return current;
  };
  const union = (a: number, b: number): void => {
    const ra = root(a);
    const rb = root(b);
    if (ra !== rb) parent[rb] = ra;
  };
  const ownerByKey = new Map<string, number>();
  for (let i = 0; i < items.length; i++) {
    for (const key of options.keys?.(items[i]!) ?? []) {
      const owner = ownerByKey.get(key);
      if (owner === undefined) ownerByKey.set(key, i);
      else union(owner, i);
    }
    if (options.overlaps) {
      for (let j = 0; j < i; j++) {
        if (options.overlaps(items[j]!, items[i]!)) union(j, i);
      }
    }
  }
  const components = new Map<number, T[]>();
  for (let i = 0; i < items.length; i++) {
    const id = root(i);
    const component = components.get(id);
    if (component) component.push(items[i]!);
    else components.set(id, [items[i]!]);
  }
  return [...components.values()];
}

/** Lightest bucket wins; equal weights prefer affinity, then original bucket order. */
export function packRepairComponents<T>(
  components: readonly T[],
  options: {
    readonly count: number;
    readonly weight: (component: T) => number;
    readonly affinity?: (component: T, bucket: readonly T[]) => number;
  },
): T[][] {
  const buckets: T[][] = Array.from({ length: Math.max(0, options.count) }, () => []);
  if (buckets.length === 0) return buckets;
  const weights = buckets.map(() => 0);
  for (const component of components) {
    let best = 0;
    let bestAffinity = -1;
    for (let i = 0; i < buckets.length; i++) {
      if (weights[i]! > weights[best]!) continue;
      const affinity = options.affinity?.(component, buckets[i]!) ?? 0;
      if (weights[i]! < weights[best]! || affinity > bestAffinity) {
        best = i;
        bestAffinity = affinity;
      }
    }
    buckets[best]!.push(component);
    weights[best] = weights[best]! + options.weight(component);
  }
  return buckets;
}
