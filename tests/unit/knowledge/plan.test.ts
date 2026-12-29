import { describe, expect, it } from 'vitest';
import type { ArchitecturePlan, CrossFileEdge, SourceDeclaration } from '../../../src/contracts.ts';
import {
  expandUnitScopes,
  leafDeclarations,
  mergePlanPatch,
  validate,
  validateAndSpliceSplit,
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
): SourceDeclaration {
  return { id, name, kind, signature: null, startLine, endLine, parentId };
}

describe('hierarchical plan, symbol coverage, and edge audit validator', () => {
  const spec = makeSpec('/tmp/plan-test');
  const source = makeSource('/tmp/plan-test', {
    'a.ts': 'export const a = 1;\n',
    'b.ts': 'export const b = 2;\n',
    'c.ts': 'export const c = 3;\n',
    'main.ts': 'export const main = 4;\n',
  });

  it('accepts a valid multi-unit plan with complete source accounting', async () => {
    const plan = makeMultiUnitPlan();
    expect(await validate(spec, source, plan)).toEqual(plan);
  });

  it('rejects concurrent tasks with overlapping target paths and allows ordered ones', async () => {
    const plan = makeMultiUnitPlan();
    plan.units[0]!.tasks[1]!.paths = ['src/alpha/a.js'];
    await expect(validate(spec, source, plan)).rejects.toThrow(/overlapping paths/i);

    plan.units[0]!.tasks[1]!.dependsOn = ['alpha-a'];
    expect((await validate(spec, source, plan)).units[0]!.tasks[1]!.dependsOn).toEqual(['alpha-a']);
  });

  it('rejects uncovered source files unless listed in skippedSources', async () => {
    const plan = makeMultiUnitPlan();
    plan.units = plan.units.filter(u => u.id !== 'beta');
    plan.units[1]!.dependsOn = ['alpha'];
    await expect(validate(spec, source, plan)).rejects.toThrow(/Uncovered source files: c\.ts/);

    plan.skippedSources = [{ path: 'c.ts', reason: 'Replaced by runtime built-in' }];
    expect((await validate(spec, source, plan)).skippedSources).toHaveLength(1);
  });

  it('merges planPatch cleanly and rejects conflicting or unknown removals', async () => {
    const current = makeMultiUnitPlan();
    const patched = mergePlanPatch(current, {
      units: [{
        id: 'beta',
        root: 'src/beta',
        contract: 'Updated beta contract',
        dependsOn: [],
        sources: ['c.ts'],
        sourceLines: 1,
        planState: 'planned',
        tasks: [{ id: 'beta-v2', description: 'New beta', sources: ['c.ts'], paths: ['src/beta/c2.js'], dependsOn: [] }],
      }],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: [],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    });
    expect(patched.units.find(u => u.id === 'beta')?.tasks[0]?.id).toBe('beta-v2');
    expect((await validate(spec, source, patched)).units).toHaveLength(3);

    expect(() => mergePlanPatch(current, {
      units: [structuredClone(current.units[1]!)],
      removeUnits: ['beta'],
      skippedSources: [],
      removeSkippedSources: [],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    })).toThrow(/both removed and updated: beta/);

    expect(() => mergePlanPatch(current, {
      units: [],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: ['missing.ts'],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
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
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    })).toThrow(/both removed and updated: c\.ts/);
  });

  it('expands POSIX sourceScopes with include and exclude patterns', () => {
    const files = ['src/a/one.ts', 'src/a/legacy.ts', 'src/b/two.ts'];
    expect(expandUnitScopes(files, [{ include: ['src/a/**'], exclude: ['src/a/legacy.ts'] }])).toEqual([
      'src/a/one.ts',
    ]);
  });

  it('enforces leaf-declaration coverage (including nested class methods) when splitting shared files via sourceRanges', async () => {
    const bigLines = Array.from({ length: 100 }, (_, i) => `const l${i + 1} = ${i + 1};`).join('\n') + '\n';
    const sharedSource = makeSource(
      '/tmp/shared-split',
      { 'service.ts': bigLines, 'entry.ts': 'export function main() {}\n' },
      {
        entryPoints: ['entry.ts'],
        declarations: {
          'service.ts': [
            decl('cls', 'MegaService', 'class', 1, 90, null),
            decl('m1', 'read', 'method', 5, 30, 'cls'),
            decl('v1', 'tmp', 'variable', 10, 10, 'm1'),
            decl('m2', 'write', 'method', 35, 60, 'cls'),
            decl('m3', 'legacyCleanup', 'method', 65, 85, 'cls'),
            decl('fn', 'standalone', 'function', 92, 98, null),
          ],
          'entry.ts': [decl('main', 'main', 'function', 1, 1, null)],
        },
      },
    );
    const sharedSpec = makeSpec('/tmp/shared-split', {
      source: { path: '/tmp/shared-split/source', languages: ['typescript'], entryPoints: ['entry.ts'] },
    });

    expect(leafDeclarations(await sharedSource.declarationsFor(['service.ts']).then(m => m.get('service.ts')!)).map(d => d.name))
      .toEqual(['read', 'write', 'legacyCleanup', 'standalone']);

    const missingRange: ArchitecturePlan = {
      architecture: 'Split MegaService across reader and writer units',
      units: [
        {
          id: 'reader',
          root: 'src/reader',
          contract: 'Reads',
          dependsOn: [],
          sourceScopes: [{ include: ['service.ts'], exclude: [] }],
          sourceRanges: [{ path: 'service.ts', start: 5, end: 30 }],
        },
        {
          id: 'writer',
          root: 'src/writer',
          contract: 'Writes',
          dependsOn: [],
          sourceScopes: [{ include: ['service.ts', 'entry.ts'], exclude: [] }],
        },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    };
    await expect(validateUnitPartition(sharedSpec, sharedSource, missingRange))
      .rejects.toThrow(/requires explicit sourceRanges on unit writer/);

    const uncoveredMethod: ArchitecturePlan = {
      ...missingRange,
      units: [
        missingRange.units[0]!,
        {
          ...missingRange.units[1]!,
          sourceRanges: [{ path: 'service.ts', start: 35, end: 60 }, { path: 'service.ts', start: 92, end: 98 }],
        },
      ],
    };
    await expect(validateUnitPartition(sharedSpec, sharedSource, uncoveredMethod))
      .rejects.toThrow(/Uncovered symbol legacyCleanup/);

    const validSplit: ArchitecturePlan = {
      ...uncoveredMethod,
      skippedSymbols: [{
        path: 'service.ts',
        name: 'legacyCleanup',
        startLine: 65,
        endLine: 85,
        reason: 'Deprecated migration hook dropped in target',
      }],
    };
    const plan = await validateUnitPartition(sharedSpec, sharedSource, validSplit);
    expect(plan.units).toHaveLength(2);
    expect(plan.units[0]!.sourceLines).toBe(26);

    const bothMappedAndSkipped: ArchitecturePlan = {
      ...validSplit,
      skippedSymbols: [{
        path: 'service.ts',
        name: 'read',
        startLine: 5,
        endLine: 30,
        reason: 'Conflicting skip',
      }],
    };
    await expect(validateUnitPartition(sharedSpec, sharedSource, bothMappedAndSkipped))
      .rejects.toThrow(/both mapped to a unit and listed in skippedSymbols/);

    const skipEntrySymbol: ArchitecturePlan = {
      ...validSplit,
      skippedSymbols: [
        ...validSplit.skippedSymbols,
        { path: 'entry.ts', name: 'main', startLine: 1, endLine: 1, reason: 'Bad' },
      ],
    };
    await expect(validateUnitPartition(sharedSpec, sharedSource, skipEntrySymbol))
      .rejects.toThrow(/Entry point symbol cannot be skipped/);
  });

  it('audits cross-unit Lore edges and requires explicit dependencyBreaks for unaligned dependencies', async () => {
    const cyclicSource = makeSource(
      '/tmp/cycle-test',
      {
        'a.ts': 'export function a() {}\n',
        'b.ts': 'export function b() {}\n',
      },
      {
        edges: [
          { from: 'a.ts', to: 'b.ts', kind: 'call', name: 'b', line: 1 },
          { from: 'b.ts', to: 'a.ts', kind: 'call', name: 'a', line: 1 },
        ],
      },
    );
    const arch: ArchitecturePlan = {
      architecture: 'Acyclic target breaking legacy a<->b cycle via trait inversion',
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

    const withBreak: ArchitecturePlan = {
      ...arch,
      dependencyBreaks: [{ fromUnit: 'unit-a', toUnit: 'unit-b', reason: 'Invert via callback trait in unit-a' }],
    };
    const validated = await validateUnitPartition(spec, cyclicSource, withBreak);
    expect(validated.dependencyBreaks).toHaveLength(1);
  });

  it('accepts inline tasks on right-sized units and rejects inline tasks on oversized units', async () => {
    const tightSpec = makeSpec('/tmp/inline-test', { budgets: { maxUnitFiles: 1, maxUnitLines: 50 } });
    const twoFileSource = makeSource('/tmp/inline-test', {
      'a.ts': 'export const a = 1;\n',
      'b.ts': 'export const b = 2;\n',
    });

    const oversizedInline: ArchitecturePlan = {
      architecture: 'Single oversized unit attempting inline tasks',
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
    };
    await expect(validateUnitPartition(tightSpec, twoFileSource, oversizedInline))
      .rejects.toThrow(/Oversized unit big.*cannot include inline tasks/);

    const rightSizedInline: ArchitecturePlan = {
      architecture: 'Two right-sized units with inline tasks',
      units: [
        {
          id: 'u-a',
          root: 'src/a',
          contract: 'A',
          dependsOn: [],
          sourceScopes: [{ include: ['a.ts'], exclude: [] }],
          tasks: [{ id: 't-a', description: 'A', sources: ['a.ts'], paths: ['src/a/a.js'], dependsOn: [] }],
        },
        {
          id: 'u-b',
          root: 'src/b',
          contract: 'B',
          dependsOn: [],
          sourceScopes: [{ include: ['b.ts'], exclude: [] }],
          tasks: [{ id: 't-b', description: 'B', sources: ['b.ts'], paths: ['src/b/b.js'], dependsOn: [] }],
        },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    };
    const planned = await validateUnitPartition(tightSpec, twoFileSource, rightSizedInline);
    expect(planned.units.every(u => u.planState === 'planned')).toBe(true);
  });

  it('validates and splices recursive unit splits while preserving global acyclicity and narrowing downstream deps', async () => {
    const tightSpec = makeSpec('/tmp/split-test', { budgets: { maxUnitFiles: 1, maxUnitLines: 50 } });
    const splitSource = makeSource(
      '/tmp/split-test',
      {
        'core/a.ts': 'export const a = 1;\n',
        'core/b.ts': 'export const b = 2;\n',
        'app/main.ts': 'export const main = 3;\n',
      },
      {
        edges: [
          { from: 'core/b.ts', to: 'core/a.ts', kind: 'call', name: 'a', line: 1 },
          { from: 'app/main.ts', to: 'core/b.ts', kind: 'call', name: 'b', line: 1 },
        ],
      },
    );

    const coarsePlan = await validateUnitPartition(tightSpec, splitSource, {
      architecture: 'Coarse core + app',
      units: [
        { id: 'core', root: 'src/core', contract: 'Core', dependsOn: [], sourceScopes: [{ include: ['core/**'], exclude: [] }] },
        { id: 'app', root: 'src/app', contract: 'App', dependsOn: ['core'], sourceScopes: [{ include: ['app/**'], exclude: [] }] },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    });
    expect(coarsePlan.units.find(u => u.id === 'core')?.planState).toBe('coarse');

    const spliced = await validateAndSpliceSplit(tightSpec, splitSource, coarsePlan, 'core', {
      units: [
        { id: 'core-a', root: 'src/core/a', contract: 'A', dependsOn: [], sourceScopes: [{ include: ['core/a.ts'], exclude: [] }] },
        { id: 'core-b', root: 'src/core/b', contract: 'B', dependsOn: ['core-a'], sourceScopes: [{ include: ['core/b.ts'], exclude: [] }] },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    });

    expect(spliced.children.map(c => c.id)).toEqual(['core-a', 'core-b']);
    expect(spliced.rewiredDeps.get('app')).toEqual(['core-b']);
    expect(spliced.nextPlan.units.map(u => u.id)).toEqual(['core-a', 'core-b', 'app']);
  });

  it('blocks unit-local skippedSources and skippedSymbols that have inbound Lore references from another unit', async () => {
    const refSource = makeSource(
      '/tmp/ref-guard',
      {
        'lib.ts': 'export function used() {}\nexport function unused() {}\n',
        'app.ts': 'import { used } from "./lib.ts";\nused();\n',
      },
      {
        declarations: {
          'lib.ts': [
            decl('s1', 'used', 'function', 1, 1),
            decl('s2', 'unused', 'function', 2, 2),
          ],
          'app.ts': [decl('s3', 'run', 'function', 2, 2)],
        },
        edges: [
          { from: 'app.ts', to: 'lib.ts', kind: 'call', name: 'used', line: 2, targetId: 's1' },
        ],
      },
    );
    const plan = await validateUnitPartition(spec, refSource, {
      architecture: 'Lib and app',
      units: [
        { id: 'lib', root: 'src/lib', contract: 'Lib', dependsOn: [], sourceScopes: [{ include: ['lib.ts'], exclude: [] }] },
        { id: 'app', root: 'src/app', contract: 'App', dependsOn: ['lib'], sourceScopes: [{ include: ['app.ts'], exclude: [] }] },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    });
    const libUnit = plan.units.find(u => u.id === 'lib')!;

    await expect(validateUnitTasks(spec, refSource, plan, libUnit, {
      tasks: [{
        id: 'lib-t1',
        description: 'Only unused',
        sources: ['lib.ts'],
        paths: ['src/lib/lib.js'],
        dependsOn: [],
        ranges: [{ path: 'lib.ts', start: 2, end: 2 }],
      }],
      skippedSources: [],
      skippedSymbols: [{ path: 'lib.ts', name: 'used', startLine: 1, endLine: 1, reason: 'Try skipping' }],
    })).rejects.toThrow(/cannot skip symbol used in lib\.ts: referenced by unit app/);

    const ok = await validateUnitTasks(spec, refSource, plan, libUnit, {
      tasks: [{
        id: 'lib-t1',
        description: 'Port used',
        sources: ['lib.ts'],
        paths: ['src/lib/lib.js'],
        dependsOn: [],
        ranges: [{ path: 'lib.ts', start: 1, end: 1 }],
      }],
      skippedSources: [],
      skippedSymbols: [{ path: 'lib.ts', name: 'unused', startLine: 2, endLine: 2, reason: 'Dead code' }],
    });
    expect(ok.skippedSymbols).toHaveLength(1);
  });

  it('validates a synthetic 10,000-file partition quickly with directory-rolled-up errors', async () => {
    const files: Record<string, string> = {};
    const edges: CrossFileEdge[] = [];
    for (let u = 0; u < 100; u++) {
      const dir = `pkg${String(u).padStart(3, '0')}`;
      for (let f = 0; f < 100; f++) {
        const file = `${dir}/f${String(f).padStart(3, '0')}.ts`;
        files[file] = 'export const v = 1;\n';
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
    const validated = await validateUnitPartition(spec, bigSource, arch);
    expect(validated.units).toHaveLength(100);
    expect(validated.units.every(u => u.sources.length === 100 && u.planState === 'leaf')).toBe(true);

    const missingLast: ArchitecturePlan = {
      ...arch,
      units: arch.units.slice(0, 99),
    };
    await expect(validateUnitPartition(spec, bigSource, missingLast))
      .rejects.toThrow(/Uncovered source files \(100 total\): pkg099 \(100 files\)/);
  });

  it('validates single-owner partial drops, parent-sliced recursive splits, and double-endpoint dependencyBreak remapping', async () => {
    const bigLines = Array.from({ length: 100 }, (_, i) => `export const l${i + 1} = ${i + 1};`).join('\n') + '\n';
    const splitSource = makeSource(
      '/tmp/sliced-split',
      {
        'mega.ts': bigLines,
        'p1.ts': 'export const p1 = 1;\n',
        'p2.ts': 'export const p2 = 2;\n',
        'other1.ts': 'export const o1 = 1;\n',
        'other2.ts': 'export const o2 = 2;\n',
      },
      {
        declarations: {
          'mega.ts': [
            decl('cls', 'Mega', 'class', 1, 95, null),
            decl('m1', 'alpha', 'method', 2, 20, 'cls'),
            decl('m2', 'beta', 'method', 21, 40, 'cls'),
            decl('m3', 'dropMe', 'method', 45, 55, 'cls'),
            decl('m4', 'gamma', 'method', 60, 90, 'cls'),
          ],
          'p1.ts': [decl('p1', 'p1', 'constant', 1, 1)],
          'p2.ts': [decl('p2', 'p2', 'constant', 1, 1)],
          'other1.ts': [decl('o1', 'o1', 'constant', 1, 1)],
          'other2.ts': [decl('o2', 'o2', 'constant', 1, 1)],
        },
        edges: [
          { from: 'p1.ts', to: 'other2.ts', kind: 'call', name: 'o2', line: 1, targetId: 'o2' },
        ],
      },
    );
    const tightSpec = makeSpec('/tmp/sliced-split', { budgets: { maxUnitFiles: 2, maxUnitLines: 500 } });

    const singleOwnerPartial = await validateUnitPartition(tightSpec, splitSource, {
      architecture: 'Single owner with partial drop on mega.ts',
      units: [
        {
          id: 'u1',
          root: 'src/u1',
          contract: 'U1',
          dependsOn: [],
          sourceScopes: [{ include: ['mega.ts', 'p1.ts', 'p2.ts'], exclude: [] }],
          sourceRanges: [{ path: 'mega.ts', start: 2, end: 40 }],
        },
        {
          id: 'u2',
          root: 'src/u2',
          contract: 'U2',
          dependsOn: [],
          sourceScopes: [{ include: ['mega.ts', 'other1.ts', 'other2.ts'], exclude: [] }],
          sourceRanges: [{ path: 'mega.ts', start: 60, end: 90 }],
        },
      ],
      skippedScopes: [],
      skippedSymbols: [{ path: 'mega.ts', name: 'dropMe', startLine: 45, endLine: 55, reason: 'Legacy' }],
      dependencyBreaks: [{ fromUnit: 'u1', toUnit: 'u2', reason: 'Callback boundary' }],
    });

    await expect(validateAndSpliceSplit(tightSpec, splitSource, singleOwnerPartial, 'u1', {
      units: [
        {
          id: 'u1-a',
          root: 'src/u1/a',
          contract: 'U1A',
          dependsOn: [],
          sourceScopes: [{ include: ['mega.ts', 'p1.ts'], exclude: [] }],
          sourceRanges: [{ path: 'mega.ts', start: 2, end: 70 }],
        },
        {
          id: 'u1-b',
          root: 'src/u1/b',
          contract: 'U1B',
          dependsOn: [],
          sourceScopes: [{ include: ['p2.ts'], exclude: [] }],
        },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    })).rejects.toThrow(/exceeds parent u1 sourceRanges/);

    await expect(validateAndSpliceSplit(tightSpec, splitSource, singleOwnerPartial, 'u1', {
      units: [
        {
          id: 'u1-a',
          root: 'src/u1/a',
          contract: 'U1A',
          dependsOn: [],
          sourceScopes: [{ include: ['p1.ts'], exclude: [] }],
        },
        {
          id: 'u1-b',
          root: 'src/u1/b',
          contract: 'U1B',
          dependsOn: [],
          sourceScopes: [{ include: ['p2.ts'], exclude: [] }],
        },
      ],
      skippedScopes: [{ pattern: 'mega.ts', reason: 'Try skipping shared file' }],
      skippedSymbols: [],
      dependencyBreaks: [],
    })).rejects.toThrow(/also owned by another unit and cannot be skipped/);

    await expect(validateAndSpliceSplit(tightSpec, splitSource, singleOwnerPartial, 'u1', {
      units: [
        {
          id: 'u1-a',
          root: 'src/u1/a',
          contract: 'U1A',
          dependsOn: [],
          sourceScopes: [{ include: ['mega.ts', 'p1.ts'], exclude: [] }],
          sourceRanges: [{ path: 'mega.ts', start: 2, end: 20 }],
        },
        {
          id: 'u1-b',
          root: 'src/u1/b',
          contract: 'U1B',
          dependsOn: [],
          sourceScopes: [{ include: ['mega.ts', 'p2.ts'], exclude: [] }],
          sourceRanges: [{ path: 'mega.ts', start: 21, end: 40 }],
        },
      ],
      skippedScopes: [],
      skippedSymbols: [{ path: 'other1.ts', name: 'o1', startLine: 1, endLine: 1, reason: 'Out of parent' }],
      dependencyBreaks: [],
    })).rejects.toThrow(/Unknown file in skippedSymbols: other1\.ts/);

    const afterU1Split = await validateAndSpliceSplit(tightSpec, splitSource, singleOwnerPartial, 'u1', {
      units: [
        {
          id: 'u1-a',
          root: 'src/u1/a',
          contract: 'U1A',
          dependsOn: [],
          sourceScopes: [{ include: ['mega.ts', 'p1.ts'], exclude: [] }],
          sourceRanges: [{ path: 'mega.ts', start: 2, end: 20 }],
        },
        {
          id: 'u1-b',
          root: 'src/u1/b',
          contract: 'U1B',
          dependsOn: [],
          sourceScopes: [{ include: ['mega.ts', 'p2.ts'], exclude: [] }],
          sourceRanges: [{ path: 'mega.ts', start: 21, end: 40 }],
        },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    });
    expect(afterU1Split.nextPlan.dependencyBreaks).toEqual([
      { fromUnit: 'u1-a', toUnit: 'u2', reason: 'Callback boundary' },
    ]);

    const afterU2Split = await validateAndSpliceSplit(tightSpec, splitSource, afterU1Split.nextPlan, 'u2', {
      units: [
        {
          id: 'u2-a',
          root: 'src/u2/a',
          contract: 'U2A',
          dependsOn: [],
          sourceScopes: [{ include: ['mega.ts', 'other1.ts'], exclude: [] }],
          sourceRanges: [{ path: 'mega.ts', start: 60, end: 90 }],
        },
        {
          id: 'u2-b',
          root: 'src/u2/b',
          contract: 'U2B',
          dependsOn: [],
          sourceScopes: [{ include: ['other2.ts'], exclude: [] }],
        },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    });
    expect(afterU2Split.nextPlan.dependencyBreaks).toEqual([
      { fromUnit: 'u1-a', toUnit: 'u2-b', reason: 'Callback boundary' },
    ]);
  });

  it('ignores inbound references from skipped files or symbols and distinguishes same-name symbols by targetId', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `export const l${i + 1} = ${i + 1};`).join('\n') + '\n';
    const refSource = makeSource(
      '/tmp/skip-precision',
      { 'lib.ts': lines, 'dead_caller.ts': lines, 'live_caller.ts': lines },
      {
        declarations: {
          'lib.ts': [
            decl('a_init', 'init', 'method', 2, 10),
            decl('b_init', 'init', 'method', 15, 25),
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
    const plan = await validateUnitPartition(spec, refSource, {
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

    const result = await validateUnitTasks(spec, refSource, plan, libUnit, {
      tasks: [{
        id: 'lib-t1',
        description: 'Port ClassA.init',
        sources: ['lib.ts'],
        paths: ['src/lib/lib.js'],
        dependsOn: [],
        ranges: [{ path: 'lib.ts', start: 2, end: 10 }],
      }],
      skippedSources: [],
      skippedSymbols: [{ path: 'lib.ts', name: 'init', startLine: 15, endLine: 25, reason: 'Unused ClassB.init' }],
    });
    expect(result.skippedSymbols).toHaveLength(1);

    const slicedPlan = await validateUnitPartition(spec, refSource, {
      architecture: 'Sliced lib',
      units: [
        {
          id: 'lib-a',
          root: 'src/lib-a',
          contract: 'LibA',
          dependsOn: [],
          sourceScopes: [{ include: ['lib.ts'], exclude: [] }],
          sourceRanges: [{ path: 'lib.ts', start: 2, end: 10 }],
        },
        {
          id: 'lib-b',
          root: 'src/lib-b',
          contract: 'LibB',
          dependsOn: [],
          sourceScopes: [{ include: ['lib.ts', 'live_caller.ts'], exclude: [] }],
          sourceRanges: [{ path: 'lib.ts', start: 15, end: 25 }],
        },
      ],
      skippedScopes: [{ pattern: 'dead_caller.ts', reason: 'Dead' }],
      skippedSymbols: [],
      dependencyBreaks: [{ fromUnit: 'lib-b', toUnit: 'lib-a', reason: 'Decoupled' }],
    });
    const libA = slicedPlan.units.find(u => u.id === 'lib-a')!;
    await expect(validateUnitTasks(spec, refSource, slicedPlan, libA, {
      tasks: [{
        id: 'lib-a-t1',
        description: 'Out of range',
        sources: ['lib.ts'],
        paths: ['src/lib-a/a.js'],
        dependsOn: [],
        ranges: [{ path: 'lib.ts', start: 2, end: 20 }],
      }],
      skippedSources: [],
      skippedSymbols: [],
    })).rejects.toThrow(/exceeds unit lib-a sourceRanges/);

    await expect(validateUnitTasks(spec, refSource, slicedPlan, libA, {
      tasks: [{
        id: 'lib-a-t1',
        description: 'Valid',
        sources: ['lib.ts'],
        paths: ['src/lib-a/a.js'],
        dependsOn: [],
        ranges: [{ path: 'lib.ts', start: 2, end: 10 }],
      }],
      skippedSources: [],
      skippedSymbols: [{ path: 'lib.ts', name: 'init', startLine: 15, endLine: 25, reason: 'Sibling slice' }],
    })).rejects.toThrow(/exceeds unit lib-a sourceRanges/);
  });

  it('preserves leaf planState on empty-task planPatch, prunes removed dependencyBreaks, and validates effective planned task ownership', async () => {
    const plan = await validateUnitPartition(spec, source, {
      architecture: 'Leaf units',
      units: [
        { id: 'u1', root: 'src/u1', contract: 'U1', dependsOn: [], sourceScopes: [{ include: ['a.ts', 'b.ts'], exclude: [] }] },
        { id: 'u2', root: 'src/u2', contract: 'U2', dependsOn: [], sourceScopes: [{ include: ['c.ts', 'main.ts'], exclude: [] }] },
      ],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [{ fromUnit: 'u1', toUnit: 'u2', reason: 'Temporary break' }],
    });

    const patchedLeaf = mergePlanPatch(plan, {
      units: [{
        id: 'u1',
        root: 'src/u1-v2',
        contract: 'U1 revised',
        dependsOn: [],
        sources: ['a.ts', 'b.ts'],
        sourceLines: 0,
        planState: 'planned',
        tasks: [],
      }],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: [],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    });
    expect(patchedLeaf.units.find(u => u.id === 'u1')?.planState).toBe('leaf');
    const validatedLeaf = await validate(spec, source, patchedLeaf);
    expect(validatedLeaf.units.find(u => u.id === 'u1')?.sourceLines).toBe(2);

    const removedBreak = mergePlanPatch(plan, {
      units: [{
        id: 'u2-new',
        root: 'src/u2-new',
        contract: 'U2 new',
        dependsOn: [],
        sources: ['c.ts', 'main.ts'],
        sourceLines: 0,
        planState: 'leaf',
        tasks: [],
      }],
      removeUnits: ['u2'],
      skippedSources: [],
      removeSkippedSources: [],
      skippedScopes: [],
      skippedSymbols: [],
      dependencyBreaks: [],
    });
    expect(removedBreak.dependencyBreaks).toEqual([]);
    await expect(validate(spec, source, removedBreak)).resolves.toBeDefined();

    await expect(validate(spec, source, {
      ...plan,
      units: [
        { ...plan.units[0]!, planState: 'planned', tasks: [] },
        plan.units[1]!,
      ],
    })).rejects.toThrow(/marked planned but has zero tasks/);

    const plannedWithSkippedFile = {
      ...plan,
      skippedSources: [{ path: 'b.ts', reason: 'Unit-local skip' }],
      units: [
        {
          ...plan.units[0]!,
          planState: 'planned' as const,
          tasks: [{ id: 'u1-a', description: 'Port a', sources: ['a.ts'], paths: ['src/u1/a.js'], dependsOn: [] }],
        },
        plan.units[1]!,
      ],
    };
    await expect(validate(spec, source, plannedWithSkippedFile)).resolves.toBeDefined();
  });
});
