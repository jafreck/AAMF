import { describe, expect, it } from 'vitest';
import type { ArchitecturePlan, CrossFileEdge, SourceDeclaration } from '../../../src/contracts.ts';
import { validateAndSpliceSplit } from '../../../src/knowledge/plan-split.ts';
import {
  expandSkippedScopes,
  expandUnitScopes,
  isOversizedUnit,
  leafDeclarations,
  mergePlanPatch,
  validate,
  validateUnitPartition,
  validateUnitTasks,
} from '../../../src/knowledge/plan.ts';
import { makeMultiUnitPlan, makeSource, makeSpec } from '../../shared/fixtures.ts';

function decl(
  id: string,
  name: string,
  kind: string,
  startLine: number,
  endLine: number,
  parentId: string | null = null,
  qualifiedName?: string,
): SourceDeclaration {
  return { id, name, ...(qualifiedName ? { qualifiedName } : {}), kind, signature: null, startLine, endLine, parentId };
}

describe('hierarchical plan, symbol coverage, and edge audit validator', () => {
  const spec = makeSpec('/tmp/plan-test');
  const source = makeSource('/tmp/plan-test', {
    'a.ts': 'export const a = 1;\n',
    'b.ts': 'export const b = 2;\n',
    'c.ts': 'export const c = 3;\n',
    'main.ts': 'export const main = 4;\n',
  });

  it('accepts a valid multi-unit plan with complete source accounting and rejects overlapping concurrent task paths', async () => {
    const plan = makeMultiUnitPlan();
    expect(await validate(spec, source, plan)).toEqual(plan);

    plan.units[0]!.tasks[1]!.paths = ['src/alpha/a.js'];
    await expect(validate(spec, source, plan)).rejects.toThrow(/overlapping paths/i);

    plan.units[0]!.tasks[1]!.dependsOn = ['alpha-a'];
    expect((await validate(spec, source, plan)).units[0]!.tasks[1]!.dependsOn).toEqual(['alpha-a']);

    plan.units = plan.units.filter(u => u.id !== 'beta');
    plan.units[1]!.dependsOn = ['alpha'];
    await expect(validate(spec, source, plan)).rejects.toThrow(/Uncovered source files: c\.ts/);
    plan.skippedSources = [{ path: 'c.ts', reason: 'Replaced by runtime built-in' }];
    expect((await validate(spec, source, plan)).skippedSources).toHaveLength(1);
  });

  it('expands POSIX sourceScopes and skippedScopes cleanly', () => {
    const files = ['pkg/a.ts', 'pkg/b.ts', 'pkg/.hidden.ts', 'pkg/sub/c.ts', 'pkg2/d.ts'];
    expect(expandUnitScopes(files, [{ include: ['pkg/**'], exclude: ['pkg/b.ts'] }]))
      .toEqual(['pkg/a.ts', 'pkg/sub/c.ts']);
    expect(expandUnitScopes(files, [{ include: ['pkg/a.ts', 'pkg2/d.ts'], exclude: [] }]))
      .toEqual(['pkg/a.ts', 'pkg2/d.ts']);

    const skipped = expandSkippedScopes(files, [
      { pattern: 'pkg/b.ts', reason: 'Literal skip' },
      { pattern: 'pkg2/**', reason: 'Glob skip' },
    ]);
    expect([...skipped.byFile.keys()].sort()).toEqual(['pkg/b.ts', 'pkg2/d.ts']);
    expect(skipped.unmatched).toEqual([]);
  });

  it('enforces disjoint whole-file unit ownership and full leaf-declaration coverage across task ranges', async () => {
    const bigLines = Array.from({ length: 100 }, (_, i) => `const l${i + 1} = ${i + 1};`).join('\n') + '\n';
    const sharedSource = makeSource(
      '/tmp/shared-split',
      { 'service.ts': bigLines, 'entry.ts': 'export function main() {}\n' },
      {
        entryPoints: ['entry.ts'],
        declarations: {
          'service.ts': [
            decl('cls', 'MegaService', 'class', 1, 90, null, 'MegaService'),
            decl('m1', 'read', 'method', 5, 30, 'cls', 'MegaService.read'),
            decl('v1', 'tmp', 'variable', 10, 10, 'm1', 'MegaService.read.tmp'),
            decl('m2', 'write', 'method', 35, 60, 'cls', 'MegaService.write'),
            decl('m3', 'legacyCleanup', 'method', 65, 85, 'cls', 'MegaService.legacyCleanup'),
            decl('fn', 'standalone', 'function', 92, 98, null, 'standalone'),
          ],
          'entry.ts': [decl('main', 'main', 'function', 1, 1, null, 'main')],
        },
      },
    );
    const sharedSpec = makeSpec('/tmp/shared-split', {
      source: { path: '/tmp/shared-split/source', languages: ['typescript'], entryPoints: ['entry.ts'] },
    });

    expect(leafDeclarations(await sharedSource.declarationsFor(['service.ts']).then(m => m.get('service.ts')!)).map(d => d.name))
      .toEqual(['read', 'write', 'legacyCleanup', 'standalone']);

    await expect(validateUnitPartition(sharedSpec, sharedSource, {
      architecture: 'Reject duplicate file ownership',
      units: [
        { id: 'reader', root: 'src/reader', contract: 'Reads', dependsOn: [], sourceScopes: [{ include: ['service.ts'], exclude: [] }] },
        { id: 'writer', root: 'src/writer', contract: 'Writes', dependsOn: [], sourceScopes: [{ include: ['service.ts', 'entry.ts'], exclude: [] }] },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    })).rejects.toThrow(/Source service\.ts is assigned to multiple units: reader and writer/);

    const { plan: singleUnitPlan } = await validateUnitPartition(sharedSpec, sharedSource, {
      architecture: 'Single service unit with task-level range splitting',
      units: [
        { id: 'service', root: 'src/service', contract: 'Owns service.ts', dependsOn: [], sourceScopes: [{ include: ['service.ts'], exclude: [] }] },
        { id: 'entry', root: 'src/entry', contract: 'Owns entry.ts', dependsOn: ['service'], sourceScopes: [{ include: ['entry.ts'], exclude: [] }] },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    });
    const serviceUnit = singleUnitPlan.units.find(u => u.id === 'service')!;

    await expect(validateUnitTasks(sharedSpec, sharedSource, singleUnitPlan, serviceUnit, {
      tasks: [
        { id: 'svc-read', description: 'Port read', sources: ['service.ts'], paths: ['src/service/read.js'], dependsOn: [], ranges: [{ path: 'service.ts', start: 5, end: 30 }] },
        { id: 'svc-write', description: 'Port write and standalone', sources: ['service.ts'], paths: ['src/service/write.js'], dependsOn: [], ranges: [{ path: 'service.ts', start: 35, end: 70 }, { path: 'service.ts', start: 91, end: 98 }] },
      ],
      skippedSources: [],
      skippedSymbols: [],
    })).rejects.toThrow(/do not cover symbol MegaService\.legacyCleanup/);

    const validTasks = await validateUnitTasks(sharedSpec, sharedSource, singleUnitPlan, serviceUnit, {
      tasks: [
        { id: 'svc-read', description: 'Port read', sources: ['service.ts'], paths: ['src/service/read.js'], dependsOn: [], ranges: [{ path: 'service.ts', start: 5, end: 30 }] },
        { id: 'svc-write', description: 'Port write and standalone', sources: ['service.ts'], paths: ['src/service/write.js'], dependsOn: [], ranges: [{ path: 'service.ts', start: 35, end: 70 }, { path: 'service.ts', start: 91, end: 98 }] },
      ],
      skippedSources: [],
      skippedSymbols: [{ path: 'service.ts', symbol: 'MegaService.legacyCleanup', reason: 'Deprecated hook' }],
    });
    expect(validTasks.tasks).toHaveLength(2);

    await expect(validateUnitTasks(sharedSpec, sharedSource, singleUnitPlan, serviceUnit, {
      tasks: validTasks.tasks,
      skippedSources: [],
      skippedSymbols: [{ path: 'service.ts', symbol: 'read', reason: 'Conflicting skip' }],
    })).rejects.toThrow(/both covered by tasks and listed in skippedSymbols/);

    await expect(validateUnitPartition(sharedSpec, sharedSource, {
      architecture: 'Cannot skip entry point symbol',
      units: [
        { id: 'service', root: 'src/service', contract: 'Svc', dependsOn: [], sourceScopes: [{ include: ['service.ts'], exclude: [] }] },
        { id: 'entry', root: 'src/entry', contract: 'Entry', dependsOn: [], sourceScopes: [{ include: ['entry.ts'], exclude: [] }] },
      ],
      skippedScopes: [],
      skippedSymbols: [{ path: 'entry.ts', symbol: 'main', reason: 'Bad' }],
      dependencyBreaks: [],
    })).rejects.toThrow(/Entry point symbol cannot be skipped/);
  });

  it('audits cross-unit Lore edges, requires dependencyBreaks, and ignores edges from skipped symbols', async () => {
    const fiftyLines = Array.from({ length: 50 }, (_, i) => `export const l${i + 1} = ${i + 1};`).join('\n') + '\n';
    const cyclicSource = makeSource(
      '/tmp/cycle-test',
      { 'a.ts': fiftyLines, 'b.ts': 'export function b() {}\n' },
      {
        declarations: {
          'a.ts': [
            decl('f1', 'liveFn', 'function', 1, 15, null, 'liveFn'),
            decl('f2', 'deadFn', 'function', 20, 30, null, 'deadFn'),
          ],
          'b.ts': [decl('b1', 'b', 'function', 1, 1, null, 'b')],
        },
        edges: [
          { from: 'a.ts', to: 'b.ts', kind: 'call', name: 'b', line: 25, targetId: 'b1' },
          { from: 'b.ts', to: 'a.ts', kind: 'call', name: 'liveFn', line: 1, targetId: 'f1' },
        ],
      },
    );
    const arch: ArchitecturePlan = {
      architecture: 'Acyclic target breaking legacy a<->b cycle',
      units: [
        { id: 'unit-a', root: 'src/a', contract: 'A', dependsOn: [], sourceScopes: [{ include: ['a.ts'], exclude: [] }] },
        { id: 'unit-b', root: 'src/b', contract: 'B', dependsOn: ['unit-a'], sourceScopes: [{ include: ['b.ts'], exclude: [] }] },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    };
    await expect(validateUnitPartition(spec, cyclicSource, arch))
      .rejects.toThrow(/Unacknowledged cross-unit Lore edges.*unit-a->unit-b/);

    const withBreak = await validateUnitPartition(spec, cyclicSource, {
      ...arch,
      dependencyBreaks: [{ fromUnit: 'unit-a', toUnit: 'unit-b', reason: 'Callback inversion' }],
    });
    expect(withBreak.plan.dependencyBreaks).toHaveLength(1);

    const withSkippedCaller = await validateUnitPartition(spec, cyclicSource, {
      ...arch,
      skippedSymbols: [{ path: 'a.ts', symbol: 'deadFn', reason: 'Unused legacy caller' }],
    });
    expect(withSkippedCaller.plan.skippedSymbols).toHaveLength(1);
  });

  it('accepts inline tasks on right-sized or single-file units and rejects inline tasks on multi-file oversized units', async () => {
    const tightSpec = makeSpec('/tmp/inline-test', { budgets: { maxUnitFiles: 1, maxUnitLines: 5 } });
    const longFile = Array.from({ length: 30 }, (_, i) => `export const x${i} = ${i};`).join('\n') + '\n';
    const twoFileSource = makeSource('/tmp/inline-test', { 'a.ts': longFile, 'b.ts': 'export const b = 2;\n' });

    expect(isOversizedUnit(tightSpec.budgets, { id: 'solo', sources: ['a.ts'], sourceLines: 30 })).toBe(false);
    expect(isOversizedUnit(tightSpec.budgets, { id: 'pair', sources: ['a.ts', 'b.ts'], sourceLines: 30 })).toBe(true);
    expect(isOversizedUnit(tightSpec.budgets, { id: 'pair', sources: ['a.ts', 'b.ts'], sourceLines: 30 }, new Set(['pair']))).toBe(false);

    await expect(validateUnitPartition(tightSpec, twoFileSource, {
      architecture: 'Oversized unit attempting inline tasks',
      units: [{
        id: 'big',
        root: 'src/big',
        contract: 'Big',
        dependsOn: [],
        sourceScopes: [{ include: ['*.ts'], exclude: [] }],
        tasks: [{ id: 'big-t', description: 'All', sources: ['a.ts', 'b.ts'], paths: ['src/big/all.js'], dependsOn: [] }],
      }],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    })).rejects.toThrow(/Oversized unit big.*cannot include inline tasks/);

    const { plan } = await validateUnitPartition(tightSpec, twoFileSource, {
      architecture: 'Two single-file units with inline tasks',
      units: [
        { id: 'u-a', root: 'src/a', contract: 'A', dependsOn: [], sourceScopes: [{ include: ['a.ts'], exclude: [] }], tasks: [{ id: 't-a', description: 'A', sources: ['a.ts'], paths: ['src/a/a.js'], dependsOn: [] }] },
        { id: 'u-b', root: 'src/b', contract: 'B', dependsOn: [], sourceScopes: [{ include: ['b.ts'], exclude: [] }], tasks: [{ id: 't-b', description: 'B', sources: ['b.ts'], paths: ['src/b/b.js'], dependsOn: [] }] },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    });
    expect(plan.units.every(u => u.tasks.length === 1)).toBe(true);
  });

  it('splices splits in memory, preserves transitive dependencies, and remaps double-endpoint dependencyBreaks', async () => {
    const tightSpec = makeSpec('/tmp/transitive-split', { budgets: { maxUnitFiles: 1, maxUnitLines: 50 } });
    const splitSource = makeSource(
      '/tmp/transitive-split',
      {
        'core/a.ts': 'export function a() {}\n',
        'core/b.ts': 'export function b() {}\n',
        'core/dead.ts': 'export function dead() {}\n',
        'mid/m.ts': 'export function m() { a(); }\n',
        'app/main.ts': 'export function main() { m(); b(); }\n',
      },
      {
        edges: [
          { from: 'mid/m.ts', to: 'core/a.ts', kind: 'call', name: 'a', line: 1 },
          { from: 'app/main.ts', to: 'mid/m.ts', kind: 'call', name: 'm', line: 1 },
          { from: 'app/main.ts', to: 'core/b.ts', kind: 'call', name: 'b', line: 1 },
          { from: 'core/a.ts', to: 'app/main.ts', kind: 'call', name: 'main', line: 1 },
        ],
      },
    );

    const { plan: coarsePlan } = await validateUnitPartition(tightSpec, splitSource, {
      architecture: 'app -> mid -> core with break core->app',
      units: [
        { id: 'core', root: 'src/core', contract: 'Core', dependsOn: [], sourceScopes: [{ include: ['core/a.ts', 'core/b.ts'], exclude: [] }] },
        { id: 'mid', root: 'src/mid', contract: 'Mid', dependsOn: ['core'], sourceScopes: [{ include: ['mid/**'], exclude: [] }] },
        { id: 'app', root: 'src/app', contract: 'App', dependsOn: ['mid'], sourceScopes: [{ include: ['app/**'], exclude: [] }] },
      ],
      skippedScopes: [{ pattern: 'core/dead.ts', reason: 'Removed dead module' }],
      skippedSymbols: [],
      dependencyBreaks: [{ fromUnit: 'core', toUnit: 'app', reason: 'Callback boundary' }],
    });

    const spliced = await validateAndSpliceSplit(tightSpec, splitSource, coarsePlan, 'core', {
      units: [
        { id: 'core-a', root: 'src/core/a', contract: 'Core A', dependsOn: [], sourceScopes: [{ include: ['core/a.ts'], exclude: [] }] },
        { id: 'core-b', root: 'src/core/b', contract: 'Core B', dependsOn: [], sourceScopes: [{ include: ['core/b.ts'], exclude: [] }] },
      ],
      skippedScopes: [],
      dependencyBreaks: [],
    });

    expect(spliced.children.map(c => c.id)).toEqual(['core-a', 'core-b']);
    expect(spliced.nextPlan.units.find(u => u.id === 'mid')?.dependsOn).toEqual(['core-a']);
    expect(spliced.nextPlan.units.find(u => u.id === 'app')?.dependsOn).toEqual(['core-b', 'mid']);
    expect(spliced.nextPlan.dependencyBreaks).toEqual([
      { fromUnit: 'core-a', toUnit: 'app', reason: 'Callback boundary' },
    ]);
  });

  it('blocks unit-local skips referenced by another unit, disambiguates symbols by qualifiedName/targetId, and ignores skipped callers', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `export const l${i + 1} = ${i + 1};`).join('\n') + '\n';
    const refSource = makeSource(
      '/tmp/ref-guard',
      { 'lib.ts': lines, 'dead_caller.ts': lines, 'live_caller.ts': lines },
      {
        declarations: {
          'lib.ts': [
            decl('a_init', 'init', 'method', 2, 10, null, 'ClassA.init'),
            decl('b_init', 'init', 'method', 15, 25, null, 'ClassB.init'),
          ],
          'dead_caller.ts': [decl('d1', 'deadFn', 'function', 1, 10)],
          'live_caller.ts': [decl('l1', 'liveFn', 'function', 1, 10)],
        },
        edges: [
          { from: 'dead_caller.ts', to: 'lib.ts', kind: 'call', name: 'init', line: 5, targetId: 'b_init' },
          { from: 'live_caller.ts', to: 'lib.ts', kind: 'call', name: 'init', line: 5, targetId: 'a_init' },
        ],
      },
    );
    const { plan } = await validateUnitPartition(spec, refSource, {
      architecture: 'Lib and callers',
      units: [
        { id: 'lib', root: 'src/lib', contract: 'Lib', dependsOn: [], sourceScopes: [{ include: ['lib.ts'], exclude: [] }] },
        { id: 'app', root: 'src/app', contract: 'App', dependsOn: ['lib'], sourceScopes: [{ include: ['live_caller.ts'], exclude: [] }] },
      ],
      skippedScopes: [{ pattern: 'dead_caller.ts', reason: 'Dead module' }],
      skippedSymbols: [],
      dependencyBreaks: [],
    });
    const libUnit = plan.units.find(u => u.id === 'lib')!;

    await expect(validateUnitTasks(spec, refSource, plan, libUnit, {
      tasks: [{ id: 'lib-t1', description: 'Only B', sources: ['lib.ts'], paths: ['src/lib/lib.js'], dependsOn: [], ranges: [{ path: 'lib.ts', start: 15, end: 25 }] }],
      skippedSources: [],
      skippedSymbols: [{ path: 'lib.ts', symbol: 'ClassA.init', reason: 'Try skipping referenced' }],
    })).rejects.toThrow(/cannot skip symbol ClassA\.init in lib\.ts: referenced by unit app/);

    await expect(validateUnitTasks(spec, refSource, plan, libUnit, {
      tasks: [{ id: 'lib-t1', description: 'Only A', sources: ['lib.ts'], paths: ['src/lib/lib.js'], dependsOn: [], ranges: [{ path: 'lib.ts', start: 2, end: 10 }] }],
      skippedSources: [],
      skippedSymbols: [{ path: 'lib.ts', symbol: 'init', reason: 'Ambiguous' }],
    })).rejects.toThrow(/Ambiguous symbol "init" in lib\.ts.*ClassA\.init \(a_init\).*ClassB\.init \(b_init\)/);

    const ok = await validateUnitTasks(spec, refSource, plan, libUnit, {
      tasks: [{ id: 'lib-t1', description: 'Only A', sources: ['lib.ts'], paths: ['src/lib/lib.js'], dependsOn: [], ranges: [{ path: 'lib.ts', start: 2, end: 10 }] }],
      skippedSources: [],
      skippedSymbols: [{ path: 'lib.ts', symbol: 'ClassB.init', reason: 'Unused' }],
    });
    expect(ok.skippedSymbols).toHaveLength(1);
  });

  it('merges planPatch with sourceScopes, skippedSymbols, and dependencyBreaks cleanly and rejects conflicts', async () => {
    const basePlan = {
      ...makeMultiUnitPlan(),
      skippedSymbols: [{ path: 'a.ts', symbol: 'oldHelper', reason: 'Initially dropped' }],
      dependencyBreaks: [{ fromUnit: 'alpha', toUnit: 'beta', reason: 'Temporary inversion' }],
    };

    const unskipped = mergePlanPatch(basePlan, {
      units: [{ id: 'beta', root: 'src/beta', contract: 'Updated', dependsOn: [], sourceScopes: [{ include: ['c.ts'], exclude: [] }], tasks: [] }],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: [],
      skippedSymbols: [],
      removeSkippedSymbols: [{ path: 'a.ts', symbol: 'oldHelper' }],
      dependencyBreaks: [],
      removeDependencyBreaks: [{ fromUnit: 'alpha', toUnit: 'beta' }],
    }, { allFiles: source.files, fileLines: source.lines });

    expect(unskipped.skippedSymbols).toEqual([]);
    expect(unskipped.dependencyBreaks).toEqual([]);
    expect(unskipped.units.find(u => u.id === 'beta')?.tasks).toEqual([]);
    expect(unskipped.units.find(u => u.id === 'beta')?.sources).toEqual(['c.ts']);
    await expect(validate(spec, source, unskipped)).resolves.toBeDefined();

    expect(() => mergePlanPatch(basePlan, {
      units: [{ id: 'beta', root: 'src/beta', contract: 'C', dependsOn: [], tasks: [] }],
      removeUnits: ['beta'],
      skippedSources: [],
      removeSkippedSources: [],
      skippedSymbols: [],
      removeSkippedSymbols: [],
      dependencyBreaks: [],
      removeDependencyBreaks: [],
    })).toThrow(/both removed and updated: beta/);

    expect(() => mergePlanPatch(basePlan, {
      units: [],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: ['missing.ts'],
      skippedSymbols: [],
      removeSkippedSymbols: [],
      dependencyBreaks: [],
      removeDependencyBreaks: [],
    })).toThrow(/unknown skipped source/i);

    expect(() => mergePlanPatch(basePlan, {
      units: [],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: [],
      skippedSymbols: [],
      removeSkippedSymbols: [{ path: 'a.ts', symbol: 'missing' }],
      dependencyBreaks: [],
      removeDependencyBreaks: [],
    })).toThrow(/unknown skipped symbol/i);

    expect(() => mergePlanPatch(basePlan, {
      units: [],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: [],
      skippedSymbols: [],
      removeSkippedSymbols: [],
      dependencyBreaks: [],
      removeDependencyBreaks: [{ fromUnit: 'beta', toUnit: 'alpha' }],
    })).toThrow(/unknown dependencyBreak/i);
  });

  it('validates a synthetic 10,000-file partition quickly with directory-rolled-up uncovered errors', async () => {
    const files: Record<string, string> = {};
    const edges: CrossFileEdge[] = [];
    for (let u = 0; u < 100; u++) {
      const dir = `pkg${String(u).padStart(3, '0')}`;
      for (let f = 0; f < 100; f++) {
        files[`${dir}/f${String(f).padStart(3, '0')}.ts`] = 'export const v = 1;\n';
      }
      if (u > 0) {
        const prevDir = `pkg${String(u - 1).padStart(3, '0')}`;
        edges.push({ from: `${dir}/f000.ts`, to: `${prevDir}/f000.ts`, kind: 'call', name: 'v', line: 1 });
      }
    }
    const bigSource = makeSource('/tmp/scale-10k', files, { edges });
    const arch: ArchitecturePlan = {
      architecture: '100-package layered architecture',
      units: Array.from({ length: 100 }, (_, u) => ({
        id: `unit-${u}`,
        root: `out/pkg${String(u).padStart(3, '0')}`,
        contract: `Unit ${u}`,
        dependsOn: u > 0 ? [`unit-${u - 1}`] : [],
        sourceScopes: [{ include: [`pkg${String(u).padStart(3, '0')}/**`], exclude: [] }],
      })),
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    };
    const { plan } = await validateUnitPartition(spec, bigSource, arch);
    expect(plan.units).toHaveLength(100);
    expect(plan.units.every(u => u.sources.length === 100 && u.tasks.length === 0)).toBe(true);

    await expect(validateUnitPartition(spec, bigSource, { ...arch, units: arch.units.slice(0, 99) }))
      .rejects.toThrow(/Uncovered source files \(100 total\): pkg099 \(100 files\)/);
  });
});
