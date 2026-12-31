import { describe, expect, it } from 'vitest';
import {
  findOverlappingPaths,
  lineRangeCoveredBy,
  path as pathSchema,
  type CommunityResolution,
  type Plan,
  type Source,
} from '../../../src/contracts.ts';
import { mergePlanPatch, validate, validateUnitTasks } from '../../../src/knowledge/plan.ts';
import { makeMultiUnitPlan, makeSource, makeSpec } from '../../shared/fixtures.ts';

function makeSplitMegaFileSource(root: string): {
  readonly source: Source;
  readonly commA: string;
  readonly commB: string;
  readonly commHelper: string;
} {
  const commA = 'c-aaaaaaaaaaaa';
  const commB = 'c-bbbbbbbbbbbb';
  const commHelper = 'c-cccccccccccc';
  const godLines = Array.from({ length: 20 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n';
  const helperLines = 'export const helper = 1;\nexport const helper2 = 2;\n';
  const communities = new Map<string, CommunityResolution>([
    [commA, {
      id: commA,
      parentId: null,
      label: 'god.ts:order',
      kind: 'symbol_slice',
      level: 0,
      fileCount: 1,
      symbolCount: 1,
      totalLines: 10,
      hubSymbols: ['order'],
      sampleFiles: ['src/god.ts'],
      canDrillDown: false,
      wholeFiles: [],
      partialFiles: [{
        filePath: 'src/god.ts',
        totalLines: 20,
        ownedLines: 10,
        ranges: [{ start: 1, end: 10 }],
      }],
      symbols: [{ id: 'sym-order', filePath: 'src/god.ts', name: 'order', kind: 'function', signature: null, startLine: 1, endLine: 10 }],
      truncatedSymbols: false,
    }],
    [commB, {
      id: commB,
      parentId: null,
      label: 'god.ts:auth',
      kind: 'symbol_slice',
      level: 0,
      fileCount: 1,
      symbolCount: 1,
      totalLines: 10,
      hubSymbols: ['auth'],
      sampleFiles: ['src/god.ts'],
      canDrillDown: false,
      wholeFiles: [],
      partialFiles: [{
        filePath: 'src/god.ts',
        totalLines: 20,
        ownedLines: 10,
        ranges: [{ start: 11, end: 20 }],
      }],
      symbols: [{ id: 'sym-auth', filePath: 'src/god.ts', name: 'auth', kind: 'function', signature: null, startLine: 11, endLine: 20 }],
      truncatedSymbols: false,
    }],
    [commHelper, {
      id: commHelper,
      parentId: null,
      label: 'helper.ts',
      kind: 'file',
      level: 0,
      fileCount: 1,
      symbolCount: 1,
      totalLines: 2,
      hubSymbols: ['helper'],
      sampleFiles: ['src/helper.ts'],
      canDrillDown: false,
      wholeFiles: ['src/helper.ts'],
      partialFiles: [],
      symbols: [{ id: 'sym-helper', filePath: 'src/helper.ts', name: 'helper', kind: 'function', signature: null, startLine: 1, endLine: 2 }],
      truncatedSymbols: false,
    }],
  ]);

  const source = makeSource(
    root,
    { 'src/god.ts': godLines, 'src/helper.ts': helperLines },
    {
      communities,
      fileGraph: [{ sourceFile: 'src/god.ts', targetFile: 'src/helper.ts', weight: 1, kinds: { call: 1 } }],
      symbolEdges: [
        {
          fromFile: 'src/god.ts',
          fromLine: 15,
          toFile: 'src/god.ts',
          toSymbolId: 'sym-order',
          toStartLine: 1,
          toEndLine: 10,
          kind: 'call',
          name: 'order',
        },
        {
          fromFile: 'src/god.ts',
          fromLine: 5,
          toFile: 'src/helper.ts',
          toSymbolId: 'sym-helper',
          toStartLine: 1,
          toEndLine: 2,
          kind: 'call',
          name: 'helper',
        },
      ],
    },
  );
  return { source, commA, commB, commHelper };
}

describe('plan validator, Lore deps, and unit task validation', () => {
  const spec = makeSpec('/tmp/plan-test');
  const source = makeSource('/tmp/plan-test', {
    'a.ts': 'export const a = 1;\n',
    'b.ts': 'export const b = 2;\n',
    'c.ts': 'export const c = 3;\n',
    'main.ts': 'export const main = 4;\n',
  });

  it('accepts a valid multi-unit plan with complete source accounting and normalized scope', () => {
    const plan = makeMultiUnitPlan();
    const validated = validate(spec, source, plan);
    expect(validated.units.map(u => ({ id: u.id, sources: u.sources, sourceLines: u.sourceLines }))).toEqual([
      { id: 'alpha', sources: ['a.ts', 'b.ts'], sourceLines: 2 },
      { id: 'beta', sources: ['c.ts'], sourceLines: 1 },
      { id: 'app', sources: ['main.ts'], sourceLines: 1 },
    ]);
  });

  it('rejects concurrent tasks with overlapping target paths', () => {
    const plan = makeMultiUnitPlan();
    plan.units[0].tasks[1].paths = ['src/alpha/a.js'];
    expect(() => validate(spec, source, plan)).toThrow(/overlapping paths/i);
  });

  it('allows overlapping target paths when ordered by dependsOn', () => {
    const plan = makeMultiUnitPlan();
    plan.units[0].tasks[1].paths = ['src/alpha/a.js'];
    plan.units[0].tasks[1].dependsOn = ['alpha-a'];
    expect(validate(spec, source, plan).units[0].tasks[1].dependsOn).toEqual(['alpha-a']);
  });

  it('rejects uncovered source files unless listed in skippedSources', () => {
    const plan = makeMultiUnitPlan();
    plan.units = plan.units.filter(u => u.id !== 'beta');
    plan.units[1].dependsOn = ['alpha'];
    expect(() => validate(spec, source, plan)).toThrow(/Uncovered source files: c\.ts/);

    plan.skippedSources = [{ path: 'c.ts', reason: 'Replaced by runtime built-in' }];
    expect(validate(spec, source, plan).skippedSources).toHaveLength(1);
  });

  it('splits a mega-file across units via Lore symbol communities and derives symbol-level dependencies', () => {
    const { source: splitSource, commA, commB, commHelper } = makeSplitMegaFileSource('/tmp/split-test');
    const plan: Plan = {
      architecture: 'Split god.ts into order and auth units atop helper',
      skippedSources: [],
      units: [
        { id: 'helper', root: 'out/helper', contract: 'Helper utilities', dependsOn: [], clusters: [commHelper], tasks: [] },
        { id: 'order', root: 'out/order', contract: 'Order logic', dependsOn: [], clusters: [commA], tasks: [] },
        { id: 'auth', root: 'out/auth', contract: 'Auth logic', dependsOn: [], clusters: [commB], tasks: [] },
      ],
    };

    const validated = validate(spec, splitSource, plan);
    const helper = validated.units.find(u => u.id === 'helper')!;
    const order = validated.units.find(u => u.id === 'order')!;
    const auth = validated.units.find(u => u.id === 'auth')!;
    expect(helper.dependsOn).toEqual([]);
    expect(order.dependsOn).toEqual(['helper']);
    expect(auth.dependsOn).toEqual(['order']);
    expect(order.ranges).toEqual([{ path: 'src/god.ts', start: 1, end: 10 }]);
    expect(auth.ranges).toEqual([{ path: 'src/god.ts', start: 11, end: 20 }]);
    expect(order.sourceLines).toBe(10);
    expect(auth.sourceLines).toBe(10);

    expect(() => validate(spec, splitSource, {
      ...plan,
      units: [
        { id: 'helper', root: 'out/helper', contract: 'Helper', dependsOn: [], sources: ['src/helper.ts'], tasks: [] },
        { id: 'order', root: 'out/order', contract: 'Order', dependsOn: [], ranges: [{ path: 'src/god.ts', start: 1, end: 12 }], tasks: [] },
        { id: 'auth', root: 'out/auth', contract: 'Auth', dependsOn: [], ranges: [{ path: 'src/god.ts', start: 11, end: 20 }], tasks: [] },
      ],
    })).toThrow(/Overlapping source ranges on src\/god\.ts/);

    expect(() => validateUnitTasks(
      spec,
      splitSource,
      validated,
      auth,
      {
        tasks: [{
          id: 'auth-t1',
          description: 'Touches order lines',
          sources: ['src/god.ts'],
          paths: ['out/auth/auth.js'],
          dependsOn: [],
          ranges: [{ path: 'src/god.ts', start: 5, end: 20 }],
        }],
      },
      new Set(['helper', 'order', 'auth']),
    )).toThrow(/outside unit auth ownership/);

    const validUnitTasks = validateUnitTasks(
      spec,
      splitSource,
      validated,
      auth,
      {
        tasks: [{
          id: 'auth-t1',
          description: 'Implement auth slice',
          sources: ['src/god.ts'],
          paths: ['out/auth/auth.js'],
          dependsOn: [],
          ranges: [{ path: 'src/god.ts', start: 11, end: 20 }],
        }],
      },
      new Set(['helper', 'order', 'auth']),
    );
    expect(validUnitTasks.tasks).toHaveLength(1);
  });

  it('never mutates dependsOn of locked done units during Lore dependency derivation', () => {
    const depSource = makeSource(
      '/tmp/locked-test',
      { 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' },
      { fileGraph: [{ sourceFile: 'a.ts', targetFile: 'b.ts', weight: 3, kinds: { call: 3 } }] },
    );
    const plan: Plan = {
      architecture: 'Two units where done unit alpha has Lore edge to replanned beta',
      skippedSources: [],
      units: [
        { id: 'alpha', root: 'out/alpha', contract: 'Done alpha', dependsOn: [], sources: ['a.ts'], tasks: [] },
        { id: 'beta', root: 'out/beta', contract: 'Replanned beta', dependsOn: [], sources: ['b.ts'], tasks: [] },
      ],
    };

    const unlocked = validate(spec, depSource, plan);
    expect(unlocked.units.find(u => u.id === 'alpha')?.dependsOn).toEqual(['beta']);

    const locked = validate(spec, depSource, plan, undefined, { lockedUnitIds: new Set(['alpha']) });
    expect(locked.units.find(u => u.id === 'alpha')?.dependsOn).toEqual([]);
  });

  it('enforces inbound-reference skip protection uniformly in Stage 1 plan and Stage 3 plan-unit', () => {
    const refSource = makeSource(
      '/tmp/skip-ref-test',
      { 'app.ts': 'import "./lib.ts";\n', 'lib.ts': 'export const x = 1;\n', 'dead.ts': 'export const d = 0;\n' },
      { fileGraph: [{ sourceFile: 'app.ts', targetFile: 'lib.ts', weight: 1, kinds: { call: 1 } }] },
    );

    expect(() => validate(spec, refSource, {
      architecture: 'Skip referenced lib',
      skippedSources: [{ path: 'lib.ts', reason: 'Unneeded' }, { path: 'dead.ts', reason: 'Unused' }],
      units: [{ id: 'app', root: 'out/app', contract: 'App', dependsOn: [], sources: ['app.ts'], tasks: [] }],
    })).toThrow(/Cannot skip lib\.ts: referenced by non-skipped source app\.ts/);

    const validPlan = validate(spec, refSource, {
      architecture: 'Keep lib, skip dead in JIT',
      skippedSources: [],
      units: [
        { id: 'lib', root: 'out/lib', contract: 'Lib', dependsOn: [], sources: ['lib.ts', 'dead.ts'], tasks: [] },
        { id: 'app', root: 'out/app', contract: 'App', dependsOn: [], sources: ['app.ts'], tasks: [] },
      ],
    });
    const libUnit = validPlan.units.find(u => u.id === 'lib')!;
    expect(() => validateUnitTasks(
      spec,
      refSource,
      validPlan,
      libUnit,
      {
        tasks: [{ id: 'lib-t1', description: 'Only dead', sources: ['dead.ts'], paths: ['out/lib/d.js'], dependsOn: [] }],
        skippedSources: [{ path: 'lib.ts', reason: 'Skip lib' }],
      },
      new Set(['lib', 'app']),
    )).toThrow(/Cannot skip lib\.ts: referenced by non-skipped source app\.ts/);

    const allowed = validateUnitTasks(
      spec,
      refSource,
      validPlan,
      libUnit,
      {
        tasks: [{ id: 'lib-t1', description: 'Implement lib', sources: ['lib.ts'], paths: ['out/lib/l.js'], dependsOn: [] }],
        skippedSources: [{ path: 'dead.ts', reason: 'Unreferenced helper' }],
      },
      new Set(['lib', 'app']),
    );
    expect(allowed.skippedSources).toEqual([{ path: 'dead.ts', reason: 'Unreferenced helper' }]);
  });

  it('enforces maxUnitFiles and maxUnitLines on multi-file units with directory rollup', () => {
    const tightSpec = makeSpec('/tmp/budget-test', { planning: { maxUnitFiles: 2, maxUnitLines: 10 } });
    const manyFiles = makeSource('/tmp/budget-test', {
      'src/a/f1.ts': 'export const a = 1;\n',
      'src/a/f2.ts': 'export const b = 2;\n',
      'src/b/f3.ts': 'export const c = 3;\n',
    });
    expect(() => validate(tightSpec, manyFiles, {
      architecture: 'Oversized single unit',
      skippedSources: [],
      units: [{ id: 'mono', root: 'out/mono', contract: 'All', dependsOn: [], sources: ['src/**'], tasks: [] }],
    })).toThrow(/exceeds maxUnitFiles \(3 > 2\).*src\/a/);
  });

  it('rejects unknown or zero-match skippedSources and replaces unit scope cleanly in mergePlanPatch', () => {
    const current = validate(spec, source, makeMultiUnitPlan());
    expect(() => mergePlanPatch(current, {
      units: [],
      removeUnits: [],
      skippedSources: [{ path: 'nonexistent/**', reason: 'Zero match glob' }],
      removeSkippedSources: [],
    }, source)).toThrow(/matched zero files/i);

    expect(() => mergePlanPatch(current, {
      units: [],
      removeUnits: [],
      skippedSources: [{ path: 'missing.ts', reason: 'Unknown exact path' }],
      removeSkippedSources: [],
    }, source)).toThrow(/Unknown skipped source: missing\.ts/);

    const patched = mergePlanPatch(current, {
      units: [
        { id: 'alpha', root: 'src/alpha', contract: 'Only a.ts now', dependsOn: [], sources: ['a.ts'], tasks: [] },
        { id: 'beta', root: 'src/beta', contract: 'Now owns b.ts and c.ts', dependsOn: [], sources: ['b.ts', 'c.ts'], tasks: [] },
      ],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: [],
    }, source);
    const validated = validate(spec, source, patched);
    expect(validated.units.find(u => u.id === 'alpha')?.sources).toEqual(['a.ts']);
    expect(validated.units.find(u => u.id === 'beta')?.sources).toEqual(['b.ts', 'c.ts']);
  });

  it('rejects a unit present in both removeUnits and units', () => {
    const current = makeMultiUnitPlan();
    expect(() => mergePlanPatch(current, {
      units: [structuredClone(current.units[1])],
      removeUnits: ['beta'],
      skippedSources: [],
      removeSkippedSources: [],
    }, source)).toThrow(/both removed and updated: beta/);
  });

  it('rejects unknown or conflicting removeSkippedSources paths', () => {
    const current = makeMultiUnitPlan();
    expect(() => mergePlanPatch(current, {
      units: [],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: ['missing.ts'],
    }, source)).toThrow(/unknown skipped source: missing\.ts/i);

    const withSkipped = {
      ...current,
      skippedSources: [{ path: 'c.ts', reason: 'Unused' }],
    };
    expect(() => mergePlanPatch(withSkipped, {
      units: [],
      removeUnits: [],
      skippedSources: [{ path: 'c.ts', reason: 'Updated reason' }],
      removeSkippedSources: ['c.ts'],
    }, source)).toThrow(/both removed and updated: c\.ts/);
  });

  it('rejects partial task ranges on a whole-owned file when lines or symbols remain uncovered', () => {
    const spec = makeSpec('/tmp/plan-whole-partial-task');
    const source = makeSource('/tmp/plan-whole-partial-task', {
      'src/big.ts': 'export function a() {}\nexport function b() {}\nexport function c() {}\nexport function d() {}\n',
    });
    const incomplete: Plan = {
      architecture: 'Incomplete intra-unit task ranges',
      skippedSources: [],
      units: [{
        id: 'u1',
        root: 'out/u1',
        contract: 'Big',
        dependsOn: [],
        sources: ['src/big.ts'],
        tasks: [{
          id: 't1',
          description: 'Only first half',
          sources: ['src/big.ts'],
          paths: ['out/u1/part1.js'],
          dependsOn: [],
          ranges: [{ path: 'src/big.ts', start: 1, end: 2 }],
        }],
      }],
    };
    expect(() => validate(spec, source, incomplete)).toThrow(/does not cover all lines \(1-4\) of owned source src\/big\.ts/);

    const complete: Plan = {
      architecture: 'Complete intra-unit task ranges',
      skippedSources: [],
      units: [{
        id: 'u1',
        root: 'out/u1',
        contract: 'Big',
        dependsOn: [],
        sources: ['src/big.ts'],
        tasks: [
          {
            id: 't1',
            description: 'First half',
            sources: ['src/big.ts'],
            paths: ['out/u1/part1.js'],
            dependsOn: [],
            ranges: [{ path: 'src/big.ts', start: 1, end: 2 }],
          },
          {
            id: 't2',
            description: 'Second half',
            sources: ['src/big.ts'],
            paths: ['out/u1/part2.js'],
            dependsOn: [],
            ranges: [{ path: 'src/big.ts', start: 3, end: 4 }],
          },
        ],
      }],
    };
    expect(validate(spec, source, complete).units[0]!.sources).toEqual(['src/big.ts']);
  });

  it('validates split-file symbol coverage allowing inter-symbol gaps and rejecting uncovered symbols', () => {
    const spec = makeSpec('/tmp/plan-symbol-gaps');
    const source = makeSource(
      '/tmp/plan-symbol-gaps',
      { 'src/mega.ts': `${'line\n'.repeat(30)}` },
      {
        declarationsByFile: {
          'src/mega.ts': [
            { id: 's1', name: 'firstFn', kind: 'function', signature: null, startLine: 3, endLine: 10 },
            { id: 's2', name: 'secondFn', kind: 'function', signature: null, startLine: 15, endLine: 25 },
          ],
        },
      },
    );

    const validWithGaps: Plan = {
      architecture: 'Split with inter-symbol comment gaps',
      skippedSources: [],
      units: [
        { id: 'u1', root: 'out/u1', contract: 'First', dependsOn: [], ranges: [{ path: 'src/mega.ts', start: 3, end: 10 }], tasks: [] },
        { id: 'u2', root: 'out/u2', contract: 'Second', dependsOn: [], ranges: [{ path: 'src/mega.ts', start: 15, end: 25 }], tasks: [] },
      ],
    };
    expect(validate(spec, source, validWithGaps).units).toHaveLength(2);

    const missingSecond: Plan = {
      architecture: 'Missing secondFn',
      skippedSources: [],
      units: [
        { id: 'u1', root: 'out/u1', contract: 'First', dependsOn: [], ranges: [{ path: 'src/mega.ts', start: 3, end: 10 }], tasks: [] },
        { id: 'u2', root: 'out/u2', contract: 'Partial second', dependsOn: [], ranges: [{ path: 'src/mega.ts', start: 15, end: 20 }], tasks: [] },
      ],
    };
    expect(() => validate(spec, source, missingSecond)).toThrow(/Uncovered symbol secondFn \(15-25\)/);
  });

  it('rethrows fatal resolveCommunity errors, enforces maxUnitLines, rejects bare excludeSources, and merges cluster+range slices', () => {
    const spec = makeSpec('/tmp/plan-misc', { planning: { maxUnitLines: 5 } });
    const { source, commA, commB, commHelper } = makeSplitMegaFileSource('/tmp/plan-misc');

    const brokenSource: Source = {
      ...source,
      resolveCommunity() {
        throw new Error('Source snapshot released');
      },
    };
    expect(() => validate(spec, brokenSource, {
      architecture: 'Broken source',
      skippedSources: [],
      units: [{ id: 'u1', root: 'out/u1', contract: 'U1', dependsOn: [], clusters: [commA], tasks: [] }],
    })).toThrow(/Source snapshot released/);

    expect(() => validate(spec, source, {
      architecture: 'Exceeds maxUnitLines across multiple files',
      skippedSources: [],
      units: [{
        id: 'u-all',
        root: 'out/all',
        contract: 'All',
        dependsOn: [],
        clusters: [commA, commB, commHelper],
        tasks: [],
      }],
    })).toThrow(/exceeds maxUnitLines \(22 > 5\)/);

    expect(() => validate(makeSpec('/tmp/plan-misc'), source, {
      architecture: 'Bare excludeSources without explicit scope',
      skippedSources: [],
      units: [{
        id: 'u1',
        root: 'out/u1',
        contract: 'U1',
        dependsOn: [],
        excludeSources: ['src/helper.ts'],
        tasks: [{ id: 't1', description: 'All', sources: ['src/god.ts', 'src/helper.ts'], paths: ['out/u1/a.js'], dependsOn: [] }],
      }],
    })).toThrow(/excludeSources without clusters, sources, or ranges/);

    const mergedRangesPlan = validate(makeSpec('/tmp/plan-misc'), source, {
      architecture: 'Merge cluster partial range with explicit range',
      skippedSources: [],
      units: [
        {
          id: 'u-merged',
          root: 'out/merged',
          contract: 'Merged god slices',
          dependsOn: [],
          clusters: [commA],
          ranges: [{ path: 'src/god.ts', start: 11, end: 20 }],
          tasks: [],
        },
        {
          id: 'u-helper',
          root: 'out/helper',
          contract: 'Helper',
          dependsOn: [],
          clusters: [commHelper],
          tasks: [],
        },
      ],
    });
    expect(mergedRangesPlan.units.find(u => u.id === 'u-merged')?.ranges).toEqual([
      { path: 'src/god.ts', start: 1, end: 20 },
    ]);
  });

  it('accepts literal bracketed POSIX filenames in path schema, unit sources, and skippedSources', () => {
    expect(pathSchema.parse('src/routes/[id]/page.ts')).toBe('src/routes/[id]/page.ts');
    expect(pathSchema.parse('src/routes/{slug}.ts')).toBe('src/routes/{slug}.ts');
    expect(() => pathSchema.parse('src/routes/*.ts')).toThrow(/Expected a relative POSIX path/);

    const source = makeSource('/tmp/bracket-paths', {
      'src/routes/[id]/page.ts': 'export const page = 1;\n',
      'src/routes/[slug].ts': 'export const unused = 2;\n',
    });
    const validated = validate(makeSpec('/tmp/bracket-paths'), source, {
      architecture: 'Bracketed route files',
      skippedSources: [{ path: 'src/routes/[slug].ts', reason: 'Unused dynamic route' }],
      units: [{
        id: 'routes',
        root: 'out/routes',
        contract: 'Routes',
        dependsOn: [],
        sources: ['src/routes/[id]/page.ts'],
        tasks: [{
          id: 't-route',
          description: 'Migrate dynamic route',
          sources: ['src/routes/[id]/page.ts'],
          paths: ['out/routes/page.js'],
          dependsOn: [],
        }],
      }],
    });
    expect(validated.units[0]?.sources).toEqual(['src/routes/[id]/page.ts']);
    expect(validated.skippedSources).toEqual([{ path: 'src/routes/[slug].ts', reason: 'Unused dynamic route' }]);
  });

  it('promotes single-owner inline-task ranges to whole-file ownership and normalizes unmerged covering ranges', () => {
    expect(lineRangeCoveredBy({ start: 3, end: 8 }, [{ start: 1, end: 5 }, { start: 6, end: 10 }])).toBe(true);
    expect(lineRangeCoveredBy({ start: 3, end: 11 }, [{ start: 1, end: 5 }, { start: 6, end: 10 }])).toBe(false);

    const { source } = makeSplitMegaFileSource('/tmp/single-owner-ranges');
    const validated = validate(makeSpec('/tmp/single-owner-ranges'), source, {
      architecture: 'Single owner inline task ranges',
      skippedSources: [],
      units: [{
        id: 'u-all',
        root: 'out/all',
        contract: 'All',
        dependsOn: [],
        tasks: [
          {
            id: 't-order',
            description: 'Order slice',
            sources: ['src/god.ts'],
            ranges: [{ path: 'src/god.ts', start: 1, end: 10 }],
            paths: ['out/all/order.js'],
            dependsOn: [],
          },
          {
            id: 't-auth',
            description: 'Auth slice',
            sources: ['src/god.ts', 'src/helper.ts'],
            ranges: [{ path: 'src/god.ts', start: 11, end: 20 }],
            paths: ['out/all/auth.js'],
            dependsOn: [],
          },
        ],
      }],
    });
    expect(validated.units[0]?.sources).toEqual(['src/god.ts', 'src/helper.ts']);
    expect(validated.units[0]?.ranges).toBeUndefined();
    expect(validated.units[0]?.sourceLines).toBe(22);
  });

  it('detects overlapping paths across ASCII separator ordering, root dot, and duplicates', () => {
    expect(findOverlappingPaths(['pkg', 'pkg-core', 'pkg/sub'])).toEqual(['pkg/sub']);
    expect(findOverlappingPaths(['pkg', 'pkg.ts', 'pkg/sub'])).toEqual(['pkg/sub']);
    expect(findOverlappingPaths(['-misc', '.'])).toEqual(['-misc']);
    expect(findOverlappingPaths(['pkg/a', 'pkg/b', 'pkg/a'])).toEqual(['pkg/a']);
    expect(findOverlappingPaths(['.', '.'])).toEqual(['.']);
    expect(findOverlappingPaths(['pkg', 'pkg-core', 'pkg.ts', '-misc'])).toEqual([]);

    const threeFiles = makeSource('/tmp/overlap-roots', {
      'a.ts': 'export const a = 1;\n',
      'b.ts': 'export const b = 2;\n',
      'c.ts': 'export const c = 3;\n',
    });
    const planWithRoots = (roots: readonly [string, string, string]): Plan => ({
      architecture: 'Root overlap check',
      skippedSources: [],
      units: [
        { id: 'u1', root: roots[0], contract: 'U1', dependsOn: [], sources: ['a.ts'], tasks: [] },
        { id: 'u2', root: roots[1], contract: 'U2', dependsOn: [], sources: ['b.ts'], tasks: [] },
        { id: 'u3', root: roots[2], contract: 'U3', dependsOn: [], sources: ['c.ts'], tasks: [] },
      ],
    });

    expect(() => validate(spec, threeFiles, planWithRoots(['pkg', 'pkg-core', 'pkg/sub']))).toThrow(
      /Overlapping unit root: pkg\/sub/,
    );
    expect(() => validate(spec, threeFiles, planWithRoots(['pkg', 'pkg.ts', 'pkg/sub']))).toThrow(
      /Overlapping unit root: pkg\/sub/,
    );
    expect(() => validate(spec, threeFiles, planWithRoots(['-misc', '.', 'other']))).toThrow(
      /Overlapping unit root: -misc/,
    );
    expect(() => validate(spec, threeFiles, planWithRoots(['pkg/a', 'pkg/b', 'pkg/a']))).toThrow(
      /Overlapping unit root: pkg\/a/,
    );
    expect(validate(spec, threeFiles, planWithRoots(['pkg', 'pkg-core', 'pkg.ts'])).units).toHaveLength(3);
  });

  it('maintains transitive reachability incrementally when deriving Lore dependencies without creating cycles', () => {
    const chainSource = makeSource(
      '/tmp/lore-reachability',
      {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'd.ts': 'export const d = 4;\n',
      },
      {
        fileGraph: [
          { sourceFile: 'a.ts', targetFile: 'b.ts', weight: 10, kinds: { call: 10 } },
          { sourceFile: 'b.ts', targetFile: 'c.ts', weight: 9, kinds: { call: 9 } },
          { sourceFile: 'c.ts', targetFile: 'd.ts', weight: 8, kinds: { call: 8 } },
          { sourceFile: 'd.ts', targetFile: 'a.ts', weight: 7, kinds: { call: 7 } },
          { sourceFile: 'd.ts', targetFile: 'b.ts', weight: 6, kinds: { call: 6 } },
          { sourceFile: 'a.ts', targetFile: 'd.ts', weight: 5, kinds: { call: 5 } },
        ],
      },
    );
    const validated = validate(spec, chainSource, {
      architecture: 'Incremental reachability test',
      skippedSources: [],
      units: [
        { id: 'ua', root: 'out/a', contract: 'A', dependsOn: [], sources: ['a.ts'], tasks: [] },
        { id: 'ub', root: 'out/b', contract: 'B', dependsOn: [], sources: ['b.ts'], tasks: [] },
        { id: 'uc', root: 'out/c', contract: 'C', dependsOn: [], sources: ['c.ts'], tasks: [] },
        { id: 'ud', root: 'out/d', contract: 'D', dependsOn: [], sources: ['d.ts'], tasks: [] },
      ],
    });
    expect(validated.units.find(u => u.id === 'ua')?.dependsOn).toEqual(['ub', 'ud']);
    expect(validated.units.find(u => u.id === 'ub')?.dependsOn).toEqual(['uc']);
    expect(validated.units.find(u => u.id === 'uc')?.dependsOn).toEqual(['ud']);
    expect(validated.units.find(u => u.id === 'ud')?.dependsOn).toEqual([]);

    const manualEdgeSource = makeSource(
      '/tmp/lore-reachability-manual',
      {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
      },
      {
        fileGraph: [
          { sourceFile: 'a.ts', targetFile: 'b.ts', weight: 10, kinds: { call: 10 } },
          { sourceFile: 'b.ts', targetFile: 'c.ts', weight: 5, kinds: { call: 5 } },
        ],
      },
    );
    const withManual = validate(spec, manualEdgeSource, {
      architecture: 'Manual edge combined with incremental Lore edge',
      skippedSources: [],
      units: [
        { id: 'ua', root: 'out/a', contract: 'A', dependsOn: [], sources: ['a.ts'], tasks: [] },
        { id: 'ub', root: 'out/b', contract: 'B', dependsOn: [], sources: ['b.ts'], tasks: [] },
        { id: 'uc', root: 'out/c', contract: 'C', dependsOn: ['ua'], sources: ['c.ts'], tasks: [] },
      ],
    });
    expect(withManual.units.find(u => u.id === 'ua')?.dependsOn).toEqual(['ub']);
    expect(withManual.units.find(u => u.id === 'ub')?.dependsOn).toEqual([]);
    expect(withManual.units.find(u => u.id === 'uc')?.dependsOn).toEqual(['ua']);
  });
});
