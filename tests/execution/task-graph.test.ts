import { describe, it, expect } from 'vitest';
import {
  computeDagMetrics,
  computeTopologicalLayers,
  selectNonOverlappingBatch,
  splitIntoNonOverlappingBatches,
  stripSccInternalDependencies,
  topologicalSort,
  traverseDag,
} from '../../src/execution/task-graph.js';
import { makeTask } from '../helpers/mocks.js';

describe('execution/task-graph', () => {
  describe('traverseDag / computeTopologicalLayers / topologicalSort / computeDagMetrics', () => {
    it('handles an empty graph', () => {
      expect(traverseDag([])).toEqual({
        layers: [],
        sorted: [],
        metrics: {
          taskCount: 0,
          dependencyEdgeCount: 0,
          criticalPathDepth: 0,
          maxParallelism: 0,
        },
      });
    });

    it('preserves deterministic input order within each layer', () => {
      const tasks = [
        makeTask('d', ['b', 'a']),
        makeTask('c', ['a']),
        makeTask('b', []),
        makeTask('a', []),
        makeTask('e', ['b']),
      ];

      const { layers, sorted, metrics } = traverseDag(tasks);
      expect(layers.map(l => l.map(t => t.id))).toEqual([
        ['b', 'a'],
        ['d', 'c', 'e'],
      ]);
      expect(sorted.map(t => t.id)).toEqual(['b', 'a', 'd', 'c', 'e']);
      expect(metrics).toEqual({
        taskCount: 5,
        dependencyEdgeCount: 4,
        criticalPathDepth: 2,
        maxParallelism: 3,
      });
    });

    it('rejects duplicate node IDs explicitly', () => {
      const tasks = [makeTask('t1'), makeTask('t2'), makeTask('t1')];
      expect(() => topologicalSort(tasks)).toThrow(/Duplicate DAG node ID\(s\): t1/);
    });

    it('rejects missing dependencies by default and allows explicit ignore policy', () => {
      const tasks = [makeTask('t1', ['external-dep']), makeTask('t2', ['t1'])];
      expect(() => topologicalSort(tasks)).toThrow(/Unknown task dependencies: t1 -> external-dep/);

      const layers = computeTopologicalLayers(tasks, { missingDependencyPolicy: 'ignore' });
      expect(layers.map(l => l.map(t => t.id))).toEqual([['t1'], ['t2']]);
    });

    it('rejects self-dependencies and multi-node cycles without silent fallback', () => {
      expect(() => topologicalSort([makeTask('self', ['self'])])).toThrow(/Circular dependency/);
      const cyclic = [makeTask('a', ['b']), makeTask('b', ['a'])];
      expect(() => computeDagMetrics(cyclic)).toThrow(/Circular dependency.*a.*b/);
    });

    it('supports intentional SCC preprocessing without tolerating other cycles', () => {
      const tasks = [
        makeTask('root'),
        makeTask('scc-a', ['root', 'scc-b']),
        makeTask('scc-b', ['root', 'scc-a']),
        makeTask('leaf', ['scc-a', 'scc-b']),
      ];

      expect(() => topologicalSort(tasks)).toThrow(/Circular dependency/);

      const preprocessed = stripSccInternalDependencies(tasks, [['scc-a', 'scc-b']]);
      const result = traverseDag(preprocessed);
      expect(result.layers.map(l => l.map(t => t.id))).toEqual([
        ['root'],
        ['scc-a', 'scc-b'],
        ['leaf'],
      ]);
      expect(result.metrics).toEqual({
        taskCount: 4,
        dependencyEdgeCount: 4,
        criticalPathDepth: 3,
        maxParallelism: 2,
      });
    });
  });

  describe('non-overlapping file batching', () => {
    it('selects and partitions tasks with disjoint target files preserving order', () => {
      const t1 = { ...makeTask('t1', []), targetFiles: ['a.ts', 'shared.ts'] };
      const t2 = { ...makeTask('t2', []), targetFiles: ['b.ts'] };
      const t3 = { ...makeTask('t3', []), targetFiles: ['shared.ts', 'c.ts'] };
      const t4 = { ...makeTask('t4', []), targetFiles: ['c.ts'] };

      expect(selectNonOverlappingBatch([t1, t2, t3, t4], t => t.targetFiles, 2).map(t => t.id))
        .toEqual(['t1', 't2']);

      expect(splitIntoNonOverlappingBatches([t1, t2, t3, t4], t => t.targetFiles)
        .map(b => b.map(t => t.id)))
        .toEqual([['t1', 't2', 't4'], ['t3']]);
    });
  });
});
