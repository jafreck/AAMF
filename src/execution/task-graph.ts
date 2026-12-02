/**
 * @module execution/task-graph
 *
 * Pure DAG traversal, SCC preprocessing, metrics, and non-overlapping
 * file-batching utilities shared across Phase 4, Phase 7, and preflight.
 *
 * Traversal semantics:
 * - **Deterministic ordering:** nodes within each topological layer preserve
 *   their input order.
 * - **Duplicate IDs:** always rejected with an explicit error listing every
 *   duplicate node ID.
 * - **Missing dependencies:** controlled explicitly by `missingDependencyPolicy`
 *   (`'error'` by default; `'ignore'` only for intentional subgraph slicing).
 * - **Cycles (including self-dependencies):** always rejected with an explicit
 *   error listing unscheduled node IDs. SCC contraction is an intentional
 *   preprocessing step via {@link stripSccInternalDependencies}, never silent
 *   cycle tolerance.
 */

export interface DagNode {
  readonly id: string;
  readonly dependencies: readonly string[];
}

export type MissingDependencyPolicy = 'error' | 'ignore';

export interface DagTraversalOptions {
  /**
   * How to handle dependency IDs that do not appear in the input node set.
   * - `'error'` (default): throw listing all unknown dependency edges.
   * - `'ignore'`: drop edges targeting nodes outside the input subset (for
   *   example when layering tasks belonging to a single epoch).
   */
  missingDependencyPolicy?: MissingDependencyPolicy;
}

export interface DagMetrics {
  taskCount: number;
  dependencyEdgeCount: number;
  criticalPathDepth: number;
  maxParallelism: number;
}

export interface DagTraversalResult<T extends DagNode> {
  layers: T[][];
  sorted: T[];
  metrics: DagMetrics;
}

/**
 * Strip intra-SCC dependencies from nodes as an intentional preprocessing step
 * before DAG traversal. Cross-SCC dependencies are preserved intact.
 */
export function stripSccInternalDependencies<T extends DagNode>(
  nodes: readonly T[],
  sccs: readonly (readonly string[])[],
): T[] {
  if (sccs.length === 0) return [...nodes];

  const sccMembership = new Map<string, Set<string>>();
  for (const scc of sccs) {
    const memberSet = new Set(scc);
    for (const id of scc) {
      sccMembership.set(id, memberSet);
    }
  }

  return nodes.map(node => {
    const members = sccMembership.get(node.id);
    if (!members) return node;
    const filtered = node.dependencies.filter(dep => !members.has(dep));
    if (filtered.length === node.dependencies.length) return node;
    return { ...node, dependencies: filtered };
  });
}

/**
 * Perform a single deterministic Kahn's-algorithm traversal over a DAG,
 * returning topological layers, flattened topological order, and DAG metrics.
 *
 * @throws {Error} on duplicate node IDs, unknown dependencies (when
 *   `missingDependencyPolicy` is `'error'`), or cycles.
 */
export function traverseDag<T extends DagNode>(
  nodes: readonly T[],
  options: DagTraversalOptions = {},
): DagTraversalResult<T> {
  if (nodes.length === 0) {
    return {
      layers: [],
      sorted: [],
      metrics: {
        taskCount: 0,
        dependencyEdgeCount: 0,
        criticalPathDepth: 0,
        maxParallelism: 0,
      },
    };
  }

  const missingPolicy: MissingDependencyPolicy = options.missingDependencyPolicy ?? 'error';
  const nodeMap = new Map<string, T>();
  const inputOrder = new Map<string, number>();
  const duplicateIds: string[] = [];

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (nodeMap.has(node.id)) {
      duplicateIds.push(node.id);
      continue;
    }
    nodeMap.set(node.id, node);
    inputOrder.set(node.id, i);
  }

  if (duplicateIds.length > 0) {
    const uniqueDuplicates = [...new Set(duplicateIds)];
    throw new Error(`Duplicate DAG node ID(s): ${uniqueDuplicates.join(', ')}`);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const missingEdges: string[] = [];
  let dependencyEdgeCount = 0;

  for (const node of nodes) {
    inDegree.set(node.id, 0);
    dependents.set(node.id, []);
  }

  for (const node of nodes) {
    const seenDeps = new Set<string>();
    for (const dep of node.dependencies) {
      if (!nodeMap.has(dep)) {
        if (missingPolicy === 'error') {
          missingEdges.push(`${node.id} -> ${dep}`);
        }
        continue;
      }
      if (seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      dependencyEdgeCount++;
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
      dependents.get(dep)!.push(node.id);
    }
  }

  if (missingEdges.length > 0) {
    throw new Error(`Unknown task dependencies: ${missingEdges.join(', ')}`);
  }

  const layers: T[][] = [];
  let ready: T[] = nodes.filter(node => (inDegree.get(node.id) ?? 0) === 0);
  let scheduledCount = 0;
  let maxParallelism = 0;

  while (ready.length > 0) {
    layers.push(ready);
    scheduledCount += ready.length;
    if (ready.length > maxParallelism) {
      maxParallelism = ready.length;
    }

    const nextReadyIds: string[] = [];
    for (const node of ready) {
      for (const dependentId of dependents.get(node.id) ?? []) {
        const nextDeg = (inDegree.get(dependentId) ?? 1) - 1;
        inDegree.set(dependentId, nextDeg);
        if (nextDeg === 0) {
          nextReadyIds.push(dependentId);
        }
      }
    }

    nextReadyIds.sort((a, b) => inputOrder.get(a)! - inputOrder.get(b)!);
    ready = nextReadyIds.map(id => nodeMap.get(id)!);
  }

  if (scheduledCount !== nodes.length) {
    const scheduled = new Set(layers.flat().map(node => node.id));
    const unscheduled = nodes.filter(node => !scheduled.has(node.id));
    const sample = unscheduled.map(node => node.id).slice(0, 20);
    throw new Error(
      `Circular dependency detected: scheduled ${scheduledCount}/${nodes.length} node(s). ` +
      `Unscheduled cyclic node(s): [${sample.join(', ')}]`,
    );
  }

  return {
    layers,
    sorted: layers.flat(),
    metrics: {
      taskCount: nodes.length,
      dependencyEdgeCount,
      criticalPathDepth: layers.length,
      maxParallelism,
    },
  };
}

/** Compute deterministic topological layers (waves) via {@link traverseDag}. */
export function computeTopologicalLayers<T extends DagNode>(
  nodes: readonly T[],
  options?: DagTraversalOptions,
): T[][] {
  return traverseDag(nodes, options).layers;
}

/** Return nodes in deterministic topological order via {@link traverseDag}. */
export function topologicalSort<T extends DagNode>(
  nodes: readonly T[],
  options?: DagTraversalOptions,
): T[] {
  return traverseDag(nodes, options).sorted;
}

/** Compute DAG critical-path depth and max parallelism via {@link traverseDag}. */
export function computeDagMetrics<T extends DagNode>(
  nodes: readonly T[],
  options?: DagTraversalOptions,
): DagMetrics {
  return traverseDag(nodes, options).metrics;
}

/**
 * Greedily select a batch of items whose declared file sets are mutually
 * disjoint, preserving input order.
 */
export function selectNonOverlappingBatch<T>(
  items: readonly T[],
  getFiles: (item: T) => readonly string[],
  maxBatchSize: number = items.length,
): T[] {
  const batch: T[] = [];
  const claimedFiles = new Set<string>();

  for (const item of items) {
    if (batch.length >= maxBatchSize) break;
    const files = getFiles(item);
    if (files.some(file => claimedFiles.has(file))) continue;
    batch.push(item);
    for (const file of files) claimedFiles.add(file);
  }

  return batch;
}

/**
 * Partition items into sequential non-overlapping batches so no two items in
 * the same batch claim a shared file.
 */
export function splitIntoNonOverlappingBatches<T>(
  items: readonly T[],
  getFiles: (item: T) => readonly string[],
): T[][] {
  const pending = [...items];
  const batches: T[][] = [];

  while (pending.length > 0) {
    const batch = selectNonOverlappingBatch(pending, getFiles, pending.length);
    if (batch.length === 0) {
      throw new Error('Failed to build a non-overlapping batch');
    }
    batches.push(batch);
    const chosen = new Set(batch);
    for (let i = pending.length - 1; i >= 0; i--) {
      if (chosen.has(pending[i]!)) pending.splice(i, 1);
    }
  }

  return batches;
}
