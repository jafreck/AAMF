import { describe, expect, it } from 'vitest';
import { mergePlanPatch, validate, validateUnitTasks } from '../../../src/knowledge/plan.ts';
import { makeMultiUnitPlan, makeSource, makeSpec } from '../../shared/fixtures.ts';

describe('plan validator and glob expansion', () => {
  const spec = makeSpec('/tmp/plan-test');
  const source = makeSource('/tmp/plan-test', {
    'a.ts': 'export const a = 1;\n',
    'b.ts': 'export const b = 2;\n',
    'c.ts': 'export const c = 3;\n',
    'main.ts': 'export const main = 4;\n',
  });

  it('accepts a valid multi-unit plan with complete source accounting and populates sources/sourceLines', async () => {
    const plan = makeMultiUnitPlan();
    const validated = await validate(spec, source, plan);
    expect(validated.units.map(u => ({ id: u.id, sources: u.sources, sourceLines: u.sourceLines }))).toEqual([
      { id: 'alpha', sources: ['a.ts', 'b.ts'], sourceLines: 2 },
      { id: 'beta', sources: ['c.ts'], sourceLines: 1 },
      { id: 'app', sources: ['main.ts'], sourceLines: 1 },
    ]);
  });

  it('rejects concurrent tasks with overlapping target paths', async () => {
    const plan = makeMultiUnitPlan();
    plan.units[0]!.tasks[1]!.paths = ['src/alpha/a.js'];
    await expect(validate(spec, source, plan)).rejects.toThrow(/overlapping paths/i);
  });

  it('allows overlapping target paths when ordered by dependsOn', async () => {
    const plan = makeMultiUnitPlan();
    plan.units[0]!.tasks[1]!.paths = ['src/alpha/a.js'];
    plan.units[0]!.tasks[1]!.dependsOn = ['alpha-a'];
    const validated = await validate(spec, source, plan);
    expect(validated.units[0]!.tasks[1]!.dependsOn).toEqual(['alpha-a']);
  });

  it('rejects uncovered source files unless listed in skippedSources', async () => {
    const plan = makeMultiUnitPlan();
    plan.units = plan.units.filter(u => u.id !== 'beta');
    plan.units[1]!.dependsOn = ['alpha'];
    await expect(validate(spec, source, plan)).rejects.toThrow(/Uncovered source files: c\.ts/);

    plan.skippedSources = [{ path: 'c.ts', reason: 'Replaced by runtime built-in' }];
    const validated = await validate(spec, source, plan);
    expect(validated.skippedSources).toHaveLength(1);
  });

  it('expands POSIX glob unit sources, excludeSources, and skippedSources for JIT units', async () => {
    const globSource = makeSource('/tmp/plan-glob', {
      'core/a.ts': 'export const a = 1;\n',
      'core/b.ts': 'export const b = 2;\n',
      'core/legacy/old.ts': 'export const old = 0;\n',
      'app/main.ts': 'export const main = 3;\n',
    });
    const validated = await validate(spec, globSource, {
      architecture: 'Glob-partitioned JIT units',
      skippedSources: [{ path: 'core/legacy/**', reason: 'Legacy dead code' }],
      units: [
        {
          id: 'core',
          root: 'src/core',
          contract: 'Core',
          dependsOn: [],
          sources: ['core/**'],
          excludeSources: ['core/legacy/**'],
          tasks: [],
        },
        {
          id: 'app',
          root: 'src/app',
          contract: 'App',
          dependsOn: ['core'],
          sources: ['app/**'],
          tasks: [],
        },
      ],
    });
    expect(validated.units[0]!.sources).toEqual(['core/a.ts', 'core/b.ts']);
    expect(validated.units[0]!.tasks).toEqual([]);
    expect(validated.units[0]!.excludeSources).toBeUndefined();
    expect(validated.skippedSources).toEqual([{ path: 'core/legacy/old.ts', reason: 'Legacy dead code' }]);
  });

  it('expands semantic symbol-graph cluster IDs on flat-directory repos and rejects unknown cluster IDs', async () => {
    const flatSource = makeSource(
      '/tmp/plan-clusters',
      {
        'flat/tar_read.ts': 'export const tarRead = 1;\n',
        'flat/tar_hdr.ts': 'export const tarHdr = 2;\n',
        'flat/tar_util.ts': 'export const tarUtil = 3;\n',
        'flat/zip_read.ts': 'export const zipRead = 4;\n',
        'flat/zip_cen.ts': 'export const zipCen = 5;\n',
        'flat/zip_crc.ts': 'export const zipCrc = 6;\n',
      },
      {
        declarations: {
          'flat/tar_read.ts': [{ id: 'tr', name: 'tarRead', kind: 'function', signature: null, startLine: 1, endLine: 1, parentId: null }],
          'flat/tar_hdr.ts': [{ id: 'th', name: 'tarHdr', kind: 'function', signature: null, startLine: 1, endLine: 1, parentId: null }],
          'flat/tar_util.ts': [{ id: 'tu', name: 'tarUtil', kind: 'function', signature: null, startLine: 1, endLine: 1, parentId: null }],
          'flat/zip_read.ts': [{ id: 'zr', name: 'zipRead', kind: 'function', signature: null, startLine: 1, endLine: 1, parentId: null }],
          'flat/zip_cen.ts': [{ id: 'zc', name: 'zipCen', kind: 'function', signature: null, startLine: 1, endLine: 1, parentId: null }],
          'flat/zip_crc.ts': [{ id: 'zk', name: 'zipCrc', kind: 'function', signature: null, startLine: 1, endLine: 1, parentId: null }],
        },
        edges: [
          { from: 'flat/tar_read.ts', to: 'flat/tar_hdr.ts', kind: 'call', name: 'tarHdr', line: 1, sourceId: 'tr', targetId: 'th' },
          { from: 'flat/tar_read.ts', to: 'flat/tar_util.ts', kind: 'call', name: 'tarUtil', line: 1, sourceId: 'tr', targetId: 'tu' },
          { from: 'flat/tar_hdr.ts', to: 'flat/tar_util.ts', kind: 'call', name: 'tarUtil', line: 1, sourceId: 'th', targetId: 'tu' },
          { from: 'flat/zip_read.ts', to: 'flat/zip_cen.ts', kind: 'call', name: 'zipCen', line: 1, sourceId: 'zr', targetId: 'zc' },
          { from: 'flat/zip_read.ts', to: 'flat/zip_crc.ts', kind: 'call', name: 'zipCrc', line: 1, sourceId: 'zr', targetId: 'zk' },
          { from: 'flat/zip_cen.ts', to: 'flat/zip_crc.ts', kind: 'call', name: 'zipCrc', line: 1, sourceId: 'zc', targetId: 'zk' },
        ],
      },
    );
    const graph = await flatSource.clusterGraph();
    expect(graph.clusters).toHaveLength(2);
    const tarCluster = graph.clusters.find(c => c.sampleFiles.includes('flat/tar_read.ts'))!;
    const zipCluster = graph.clusters.find(c => c.sampleFiles.includes('flat/zip_read.ts'))!;

    const validated = await validate(spec, flatSource, {
      architecture: 'Partition flat repo purely by symbol-graph community IDs',
      skippedSources: [],
      units: [
        { id: 'tar', root: 'src/tar', contract: 'Tar', dependsOn: [], clusters: [tarCluster.id], tasks: [] },
        { id: 'zip', root: 'src/zip', contract: 'Zip', dependsOn: [], clusters: [zipCluster.id], tasks: [] },
      ],
    });
    expect(validated.units.find(u => u.id === 'tar')?.sources).toEqual(['flat/tar_hdr.ts', 'flat/tar_read.ts', 'flat/tar_util.ts']);
    expect(validated.units.find(u => u.id === 'zip')?.sources).toEqual(['flat/zip_cen.ts', 'flat/zip_crc.ts', 'flat/zip_read.ts']);
    expect(validated.units.every(u => u.clusters === undefined)).toBe(true);

    await expect(validate(spec, flatSource, {
      architecture: 'Bad cluster ID',
      skippedSources: [],
      units: [{ id: 'tar', root: 'src/tar', contract: 'Tar', dependsOn: [], clusters: ['c-missing'], tasks: [] }],
    })).rejects.toThrow(/Unknown cluster ID in unit tar: c-missing/);
  });

  it('deterministically derives missing acyclic Lore unit dependencies while respecting cycles and inversions', async () => {
    const graphSource = makeSource(
      '/tmp/plan-deps',
      {
        'core/a.ts': 'export const a = 1;\n',
        'mid/b.ts': 'export const b = 2;\n',
        'app/main.ts': 'export const main = 3;\n',
        'cyc1/x.ts': 'export const x = 4;\n',
        'cyc2/y.ts': 'export const y = 5;\n',
      },
      {
        edges: [
          { from: 'mid/b.ts', to: 'core/a.ts', kind: 'call', name: 'a', line: 1 },
          { from: 'app/main.ts', to: 'mid/b.ts', kind: 'call', name: 'b', line: 1 },
          { from: 'cyc1/x.ts', to: 'cyc2/y.ts', kind: 'call', name: 'y', line: 1 },
          { from: 'cyc2/y.ts', to: 'cyc1/x.ts', kind: 'call', name: 'x', line: 1 },
        ],
      },
    );

    const augmented = await validate(spec, graphSource, {
      architecture: 'Auto-derive acyclic edges, keep cyclic order chosen by planner',
      skippedSources: [],
      units: [
        { id: 'core', root: 'src/core', contract: 'Core', dependsOn: [], sources: ['core/**'], tasks: [] },
        { id: 'mid', root: 'src/mid', contract: 'Mid', dependsOn: [], sources: ['mid/**'], tasks: [] },
        { id: 'app', root: 'src/app', contract: 'App', dependsOn: [], sources: ['app/**'], tasks: [] },
        { id: 'cyc1', root: 'src/cyc1', contract: 'Cyc1', dependsOn: [], sources: ['cyc1/**'], tasks: [] },
        { id: 'cyc2', root: 'src/cyc2', contract: 'Cyc2', dependsOn: ['cyc1'], sources: ['cyc2/**'], tasks: [] },
      ],
    });
    expect(augmented.units.find(u => u.id === 'mid')?.dependsOn).toEqual(['core']);
    expect(augmented.units.find(u => u.id === 'app')?.dependsOn).toEqual(['mid']);
    expect(augmented.units.find(u => u.id === 'cyc1')?.dependsOn).toEqual([]);
    expect(augmented.units.find(u => u.id === 'cyc2')?.dependsOn).toEqual(['cyc1']);

    const inverted = await validate(spec, graphSource, {
      architecture: 'Intentional inversion core depends on mid',
      skippedSources: [],
      units: [
        { id: 'core', root: 'src/core', contract: 'Core', dependsOn: ['mid'], sources: ['core/**'], tasks: [] },
        { id: 'mid', root: 'src/mid', contract: 'Mid', dependsOn: [], sources: ['mid/**'], tasks: [] },
        { id: 'app', root: 'src/app', contract: 'App', dependsOn: [], sources: ['app/**'], tasks: [] },
        { id: 'cyc1', root: 'src/cyc1', contract: 'Cyc1', dependsOn: [], sources: ['cyc1/**'], tasks: [] },
        { id: 'cyc2', root: 'src/cyc2', contract: 'Cyc2', dependsOn: ['cyc1'], sources: ['cyc2/**'], tasks: [] },
      ],
    });
    expect(inverted.units.find(u => u.id === 'core')?.dependsOn).toEqual(['mid']);
    expect(inverted.units.find(u => u.id === 'mid')?.dependsOn).toEqual([]);
  });

  it('rejects multi-file units exceeding maxUnitFiles or maxUnitLines with directory rollup', async () => {
    const tightSpec = makeSpec('/tmp/plan-tight', { budgets: { maxUnitFiles: 2, maxUnitLines: 50 } });
    await expect(validate(tightSpec, source, {
      architecture: 'Oversized single unit',
      skippedSources: [],
      units: [{
        id: 'monolith',
        root: 'src/monolith',
        contract: 'All files',
        dependsOn: [],
        sources: ['**'],
        tasks: [],
      }],
    })).rejects.toThrow(/exceeds budget.*4 files/i);
  });

  it('validates JIT unit tasks and blocks skipping files referenced by other units', async () => {
    const refSource = makeSource(
      '/tmp/plan-jit',
      {
        'core/used.ts': 'export const used = 1;\n',
        'core/dead.ts': 'export const dead = 2;\n',
        'app/main.ts': 'export const main = 3;\n',
      },
      {
        edges: [{ from: 'app/main.ts', to: 'core/used.ts', kind: 'call', name: 'used', line: 1 }],
      },
    );
    const plan = await validate(spec, refSource, {
      architecture: 'Core and app',
      skippedSources: [],
      units: [
        { id: 'core', root: 'src/core', contract: 'Core', dependsOn: [], sources: ['core/**'], tasks: [] },
        { id: 'app', root: 'src/app', contract: 'App', dependsOn: ['core'], sources: ['app/**'], tasks: [] },
      ],
    });
    const core = plan.units[0]!;

    await expect(validateUnitTasks(spec, refSource, plan, core, {
      tasks: [{ id: 'core-dead', description: 'Only dead', sources: ['core/dead.ts'], paths: ['src/core/dead.js'], dependsOn: [] }],
      skippedSources: [{ path: 'core/used.ts', reason: 'Try skipping referenced file' }],
    })).rejects.toThrow(/cannot skip core\/used\.ts: referenced by unit app/i);

    const valid = await validateUnitTasks(spec, refSource, plan, core, {
      tasks: [{ id: 'core-used', description: 'Port used', sources: ['core/used.ts'], paths: ['src/core/used.js'], dependsOn: [] }],
      skippedSources: [{ path: 'core/dead.ts', reason: 'Unused helper' }],
    });
    expect(valid.skippedSources).toEqual([{ path: 'core/dead.ts', reason: 'Unused helper' }]);
  });

  it('merges planPatch cleanly with glob sources and skippedSources', async () => {
    const current = makeMultiUnitPlan();
    const patched = mergePlanPatch(current, {
      units: [{
        id: 'beta',
        root: 'src/beta',
        contract: 'Updated beta contract',
        dependsOn: [],
        sources: ['c.*'],
        tasks: [],
      }],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: [],
    }, { allFiles: source.files, fileLines: source.lines });
    expect(patched.units.find(u => u.id === 'beta')?.sources).toEqual(['c.ts']);
    expect(patched.units.find(u => u.id === 'beta')?.tasks).toEqual([]);
    expect((await validate(spec, source, patched)).units).toHaveLength(3);
  });

  it('rejects a unit present in both removeUnits and units', () => {
    const current = makeMultiUnitPlan();
    expect(() => mergePlanPatch(current, {
      units: [structuredClone(current.units[1]!)],
      removeUnits: ['beta'],
      skippedSources: [],
      removeSkippedSources: [],
    })).toThrow(/both removed and updated: beta/);
  });

  it('rejects unknown or conflicting removeSkippedSources paths', () => {
    const current = makeMultiUnitPlan();
    expect(() => mergePlanPatch(current, {
      units: [],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: ['missing.ts'],
    })).toThrow(/unknown skipped source: missing\.ts/i);

    const withSkipped = {
      ...current,
      skippedSources: [{ path: 'c.ts', reason: 'Unused' }],
    };
    expect(() => mergePlanPatch(withSkipped, {
      units: [],
      removeUnits: [],
      skippedSources: [{ path: 'c.ts', reason: 'Updated reason' }],
      removeSkippedSources: ['c.ts'],
    })).toThrow(/both removed and updated: c\.ts/);
  });
});
